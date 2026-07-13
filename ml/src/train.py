# Training entry point (одна GPU/CPU; DDP опционален).
#
# CPU-smoke:    uv run python src/train.py --config configs/cpu-smoke.json --data <tiny> --out <tmp>
# Продолжение:  ... --resume ../runs/<run>/last.pt
# DDP:          torchrun --nproc_per_node=N src/train.py --config ... --ddp
#
# Один логируемый update — один optimizer.step() (grad_accum микробатчей).
# Конфигурация фиксируется в run_dir/config.json до создания датасетов.
import argparse
import dataclasses
import json
import math
import os
import random
import time
from pathlib import Path

import numpy as np
import torch
import torch.distributed as dist
import torch.nn.functional as F
from torch.nn.parallel import DistributedDataParallel as DDP
from torch.utils.data import DataLoader, DistributedSampler

from checkpoint import (
    SCHEMA_VERSION,
    collect_rng_state,
    load_checkpoint,
    load_legacy_weights,
    restore_rng_state,
    save_checkpoint,
)
from config import TrainConfig, load_train_config
from dataset import EnhanceDataset
from model import build_model, count_params
from ops import apply_enhancement, compute_features, raw_to_params
from provenance import dataset_inventory, environment_snapshot, sha256_file
from quality import passes_quality_gate, selection_key, summarize_quality

PROJECT = Path(__file__).resolve().parents[2]

# поля, обязанные совпадать при --resume; steps/eval_every/workers — допустимые
# runtime-переопределения (продление обучения и настройка обвязки)
IDENTITY_FIELDS = (
    "arch", "loss", "batch_size", "grad_accum", "learning_rate",
    "weight_decay", "warmup_steps", "seed", "amp", "deterministic", "prior",
    "p_clean", "chroma", "tag",
)


def seed_everything(seed: int, deterministic: bool) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)
    torch.backends.cudnn.benchmark = not deterministic
    torch.use_deterministic_algorithms(deterministic, warn_only=False)
    if deterministic:
        # требование cuBLAS для детерминированных алгоритмов на CUDA
        os.environ.setdefault("CUBLAS_WORKSPACE_CONFIG", ":4096:8")


def psnr_per_sample(a, b):
    mse = F.mse_loss(a, b, reduction="none").mean(dim=(1, 2, 3)).clamp(min=1e-10)
    return -10.0 * torch.log10(mse)


def evaluate(model, loader, device):
    # Раздельные метрики: прирост PSNR на деградированных, no-op на чистых
    model.eval()
    gains, noops = [], []
    with torch.no_grad():
        for batch in loader:
            thumb = batch["thumb"].to(device, non_blocking=True)
            x_deg = batch["x_deg"].to(device, non_blocking=True)
            x_clean = batch["x_clean"].to(device, non_blocking=True)
            mu0 = batch["mu0"].to(device, non_blocking=True)
            is_clean = batch["is_clean"].to(device, non_blocking=True) > 0.5
            feats = compute_features(thumb)
            params = raw_to_params(model(thumb, feats))
            fixed = apply_enhancement(x_deg, params, mu0)
            p_deg = psnr_per_sample(x_deg, x_clean)
            p_fix = psnr_per_sample(fixed, x_clean)
            gains.append((p_fix - p_deg)[~is_clean].cpu())
            if is_clean.any():
                noops.append(p_fix[is_clean].cpu())
    model.train()
    g = torch.cat(gains)
    noop_list = torch.cat(noops).tolist() if noops else []
    # хвостовые метрики вместо одного среднего: средний no-op прятал провалы
    return summarize_quality(g.tolist(), noop_list)


def make_loader(cfg: TrainConfig, dataset, batch_size, shuffle, sampler, generator):
    kwargs = {
        "batch_size": batch_size,
        "shuffle": shuffle and sampler is None,
        "sampler": sampler,
        "num_workers": cfg.workers,
        "pin_memory": torch.cuda.is_available(),
        "drop_last": shuffle,
        "generator": generator,
    }
    if cfg.workers > 0:
        kwargs["persistent_workers"] = True
        kwargs["prefetch_factor"] = 4
    return DataLoader(dataset, **kwargs)


def loss_for_batch(cfg: TrainConfig, model, batch, device, autocast_enabled):
    thumb = batch["thumb"].to(device, non_blocking=True)
    x_deg = batch["x_deg"].to(device, non_blocking=True)
    x_clean = batch["x_clean"].to(device, non_blocking=True)
    mu0 = batch["mu0"].to(device, non_blocking=True)
    is_clean = batch["is_clean"].to(device, non_blocking=True)

    with torch.autocast("cuda", dtype=torch.bfloat16, enabled=autocast_enabled):
        feats = compute_features(thumb)
        t = model(thumb, feats)
        params = raw_to_params(t.float())
        y_raw = apply_enhancement(x_deg.float(), params, mu0, clamp_output=False)
        y = y_raw.clamp(0.0, 1.0)
        l1_i = (y - x_clean).abs().mean(dim=(1, 2, 3))
        if cfg.chroma > 0:
            # хрома-член: цветовая составляющая (x − Y) — недовзвешивает
            # восстановление насыщенности при чисто яркостном L1
            def _chroma(v):
                yl = 0.299 * v[:, 0:1] + 0.587 * v[:, 1:2] + 0.114 * v[:, 2:3]
                return v - yl

            l1_i = l1_i + cfg.chroma * (
                (_chroma(y) - _chroma(x_clean)).abs().mean(dim=(1, 2, 3))
            )
        if cfg.loss == "rel":
            # нормировка на «тяжесть» деградации: сильный штраф за порчу
            # почти чистых кадров, терпимость к неисправимо тяжёлым
            with torch.no_grad():
                l1_id = (x_deg - x_clean).abs().mean(dim=(1, 2, 3))
                w_i = (1.0 / (l1_id + 0.01)).clamp(0.5, 25.0)
            l_rec = (w_i * l1_i).sum() / w_i.sum()
        else:
            l_rec = l1_i.mean()
        l_range = (F.relu(y_raw - 1.0) ** 2 + F.relu(-y_raw) ** 2).mean()
        l_prior = (t.float().abs().mean(dim=1) * is_clean).mean()
        return l_rec + 0.05 * l_range + cfg.prior * l_prior


def main():
    ap = argparse.ArgumentParser(description="Training entry point (одна GPU/CPU; DDP опционален)")
    ap.add_argument("--config", required=True, help="JSON-конфиг (см. ml/configs)")
    ap.add_argument("--data", default=str(PROJECT / "ml/data"))
    ap.add_argument("--out", default=str(PROJECT / "ml/runs"))
    ap.add_argument("--device", default=None, help="cpu | cuda:N (по умолчанию cuda:0 при наличии)")
    ap.add_argument("--resume", default=None, help="last.pt того же run — точное продолжение")
    ap.add_argument("--init-from", dest="init_from", default=None,
                    help="чекпойнт-источник весов (legacy или v2) — новая линия")
    ap.add_argument("--seed", type=int, default=None)
    ap.add_argument("--grad-accum", dest="grad_accum", type=int, default=None)
    ap.add_argument("--steps", type=int, default=None, help="целевое число optimizer-updates")
    ap.add_argument("--workers", type=int, default=None)
    ap.add_argument("--tag", default=None)
    ap.add_argument("--max-evals-without-improvement", type=int, default=0,
                    help="стоп-правило: 0 — выключено")
    ap.add_argument("--ddp", action="store_true")
    args = ap.parse_args()

    overrides = {
        "seed": args.seed,
        "grad_accum": args.grad_accum,
        "steps": args.steps,
        "workers": args.workers,
        "tag": args.tag,
        "resume": args.resume,
        "init_from": args.init_from,
    }
    cfg = load_train_config(args.config, overrides)

    rank, world = 0, 1
    if args.ddp:
        dist.init_process_group("nccl")
        rank = dist.get_rank()
        world = dist.get_world_size()
        device = torch.device(f"cuda:{int(os.environ.get('LOCAL_RANK', rank))}")
        torch.cuda.set_device(device)
    else:
        device = torch.device(
            args.device or ("cuda:0" if torch.cuda.is_available() else "cpu")
        )
        if device.type == "cuda":
            torch.cuda.set_device(device)
    is_main = rank == 0

    seed_everything(cfg.seed + rank, cfg.deterministic)
    autocast_enabled = cfg.amp == "bf16" and device.type == "cuda"

    run_name = f"{cfg.arch}_{cfg.tag}"
    resume_payload = None
    if cfg.resume:
        resume_payload = load_checkpoint(cfg.resume)
        saved_cfg = resume_payload["config"]
        mismatched = [
            f for f in IDENTITY_FIELDS
            if saved_cfg.get(f) != getattr(cfg, f)
        ]
        if mismatched:
            raise SystemExit(
                f"--resume отклонён: поля {mismatched} отличаются от сохранённого run. "
                "Меняемые на лету параметры: data/out/device/workers/eval_every."
            )
        out_dir = Path(cfg.resume).resolve().parent
    else:
        out_dir = Path(args.out) / run_name
        if (out_dir / "last.pt").exists():
            raise SystemExit(
                f"{out_dir} уже содержит прогон: продолжайте через --resume {out_dir / 'last.pt'} "
                "или выберите другой --tag (лог и provenance не смешиваются)"
            )
        if is_main:
            out_dir.mkdir(parents=True, exist_ok=True)

    # отпечаток именно обучающих данных: downloads/кэши не входят
    data_manifest = dataset_inventory(args.data, only=("train", "val"))
    if resume_payload and resume_payload["data_manifest_sha256"] != data_manifest["sha256"]:
        raise SystemExit(
            "--resume отклонён: контент датасета изменился "
            f"({resume_payload['data_manifest_sha256'][:12]} → {data_manifest['sha256'][:12]})"
        )

    if is_main and not cfg.resume:
        # разрешённая конфигурация фиксируется до датасетов и обучения
        (out_dir / "config.json").write_text(
            json.dumps(
                {
                    "config": dataclasses.asdict(cfg),
                    "data_manifest_sha256": data_manifest["sha256"],
                    "data_counts": data_manifest["counts"],
                    "environment": environment_snapshot(),
                    "world_size": world,
                },
                ensure_ascii=False,
                indent=2,
            ),
            "utf-8",
        )

    train_ds = EnhanceDataset(f"{args.data}/train", train=True, seed=cfg.seed, p_clean=cfg.p_clean)
    val_ds = EnhanceDataset(f"{args.data}/val", train=False, seed=7)
    sampler = (
        DistributedSampler(train_ds, num_replicas=world, rank=rank, shuffle=True)
        if args.ddp
        else None
    )
    generator = torch.Generator().manual_seed(cfg.seed)
    train_dl = make_loader(cfg, train_ds, cfg.batch_size, True, sampler, generator)
    val_dl = make_loader(cfg, val_ds, 128, False, None, None)

    model = build_model(cfg.arch).to(device)
    parent_sha = None
    if cfg.init_from:
        source = load_legacy_weights(cfg.init_from)
        model.load_state_dict(source["state"])
        parent_sha = sha256_file(cfg.init_from)
        if is_main:
            print(f"[{run_name}] init from {cfg.init_from} ({parent_sha[:12]})", flush=True)
    if is_main:
        print(f"[{run_name}] params={count_params(model):,} device={device} world={world}", flush=True)
    if args.ddp:
        model = DDP(model, device_ids=[device.index])
    raw_model = model.module if args.ddp else model

    opt = torch.optim.AdamW(model.parameters(), lr=cfg.learning_rate, weight_decay=cfg.weight_decay)

    def lr_at(update: int) -> float:
        if cfg.warmup_steps and update < cfg.warmup_steps:
            return cfg.learning_rate * update / cfg.warmup_steps
        p = (update - cfg.warmup_steps) / max(1, cfg.steps - cfg.warmup_steps)
        return cfg.learning_rate * 0.5 * (1 + math.cos(math.pi * min(1.0, p)))

    update, epoch, best_key, best_metrics = 0, 0, None, None
    evals_without_improvement = 0
    if resume_payload:
        raw_model.load_state_dict(resume_payload["state"])
        opt.load_state_dict(resume_payload["optimizer"])
        update = resume_payload["update"]
        epoch = resume_payload["epoch"]
        best_metrics = resume_payload["best_metrics"]
        best_key = selection_key(best_metrics) if best_metrics else None
        parent_sha = resume_payload["parent_checkpoint_sha256"]
        restore_rng_state(resume_payload["rng_state"])
        if is_main:
            print(f"[{run_name}] resume: update={update} epoch={epoch}", flush=True)

    train_ds.set_epoch(epoch)
    if sampler is not None:
        sampler.set_epoch(epoch)

    def checkpoint_payload(metrics):
        return {
            "schema_version": SCHEMA_VERSION,
            "arch": cfg.arch,
            "state": raw_model.state_dict(),
            "optimizer": opt.state_dict(),
            "update": update,
            "epoch": epoch,
            "best_metrics": best_metrics,
            "metrics": metrics,
            "config": dataclasses.asdict(cfg),
            "rng_state": collect_rng_state(),
            "data_manifest_sha256": data_manifest["sha256"],
            "parent_checkpoint_sha256": parent_sha,
            "environment": environment_snapshot(),
        }

    log_path = out_dir / "log.jsonl"
    micro_per_update = cfg.grad_accum
    samples_window, t_window = 0, time.time()
    t0 = time.time()
    it = iter(train_dl)

    def next_batch():
        nonlocal it, epoch
        try:
            return next(it)
        except StopIteration:
            epoch += 1
            train_ds.set_epoch(epoch)
            if sampler is not None:
                sampler.set_epoch(epoch)
            it = iter(train_dl)
            return next(it)

    while update < cfg.steps:
        opt.zero_grad(set_to_none=True)
        micro_losses = []
        for _ in range(micro_per_update):
            batch = next_batch()
            loss = loss_for_batch(cfg, model, batch, device, autocast_enabled)
            if not torch.isfinite(loss):
                raise RuntimeError(
                    f"[{run_name}] нечисловой loss на update {update + 1}: {loss.item()!r} — "
                    "обучение остановлено, последний целый чекпойнт: last.pt"
                )
            (loss / micro_per_update).backward()
            micro_losses.append(loss.item())
            samples_window += batch["thumb"].shape[0]
        update += 1
        for g in opt.param_groups:
            g["lr"] = lr_at(update)
        grad_norm = torch.nn.utils.clip_grad_norm_(model.parameters(), 5.0)
        if not torch.isfinite(grad_norm):
            raise RuntimeError(f"[{run_name}] нечисловая норма градиента на update {update}")
        opt.step()

        if is_main and update % 50 == 0:
            dt = max(time.time() - t_window, 1e-6)
            vram = (
                f" vram={torch.cuda.max_memory_allocated() / 2**30:.2f}/"
                f"{torch.cuda.max_memory_reserved() / 2**30:.2f}GiB"
                if device.type == "cuda"
                else ""
            )
            print(
                f"[{run_name}] update {update}/{cfg.steps} "
                f"loss={sum(micro_losses) / len(micro_losses):.4f} "
                f"grad={float(grad_norm):.2f} {samples_window / dt:.0f} samples/s"
                f"{vram} {(time.time() - t0):.0f}s",
                flush=True,
            )
            samples_window, t_window = 0, time.time()

        if update % cfg.eval_every == 0 or update == cfg.steps:
            if args.ddp:
                dist.barrier()
            if is_main:
                m = evaluate(raw_model, val_dl, device)
                gate_passed, gate_reasons = passes_quality_gate(m)
                m.update({"update": update, "epoch": epoch, "wall_s": time.time() - t0})
                with open(log_path, "a") as f:
                    f.write(json.dumps(m) + "\n")
                print(f"[{run_name}] EVAL {json.dumps(m)}", flush=True)
                # constraint-first отбор: кандидат с нарушенным гейтом не может
                # победить прошедшего; среди равных — хвост gain_p10, затем среднее
                key = selection_key(m)
                if best_key is None or key > best_key:
                    best_key, best_metrics = key, m
                    evals_without_improvement = 0
                    save_checkpoint(
                        out_dir / "best.pt",
                        {
                            **checkpoint_payload(m),
                            "quality_gate": {"passed": gate_passed, "reasons": gate_reasons},
                        },
                    )
                else:
                    evals_without_improvement += 1
                save_checkpoint(out_dir / "last.pt", checkpoint_payload(m))
            if args.ddp:
                dist.barrier()
            if (
                args.max_evals_without_improvement > 0
                and evals_without_improvement >= args.max_evals_without_improvement
            ):
                if is_main:
                    print(
                        f"[{run_name}] STOP: {evals_without_improvement} eval подряд без "
                        "улучшения по constraint-first критерию",
                        flush=True,
                    )
                break

    if is_main:
        print(f"[{run_name}] DONE update={update} best_key={best_key}", flush=True)
    if args.ddp:
        dist.destroy_process_group()


if __name__ == "__main__":
    main()
