# Метрики качества по эталонному пулу: PSNR/SSIM до и после обработки браузером.
#
# Вход: reports/runs/<run-id>/<browser>/results.json (создаёт web/test/run_reference.mjs)
# и reference/pool/{originals,degraded}. Выход: quality.json рядом с results.json.
#
# Несовпадение метаданных, хешей, числа кейсов или размеров изображений — ошибка,
# а не SKIP: отчёт обязан описывать ровно эти веса и ровно этот пул.
import argparse
import json
from pathlib import Path

import torch
from PIL import Image
from pytorch_msssim import ssim as ssim_fn

from provenance import sha256_file
from quality import quantile

PROJECT = Path(__file__).resolve().parents[2]

REQUIRED_METADATA = {
    "run_id", "generated_at", "command", "browser", "browser_version",
    "user_agent", "platform", "model_bin_sha256", "model_json_sha256",
    "pool_manifest_sha256", "git_commit", "case_count",
}


def load(p: Path) -> torch.Tensor:
    img = Image.open(p).convert("RGB")
    t = torch.frombuffer(bytearray(img.tobytes()), dtype=torch.uint8)
    return (t.reshape(img.height, img.width, 3).permute(2, 0, 1).float() / 255.0).unsqueeze(0)


def psnr(a, b):
    mse = torch.mean((a - b) ** 2).clamp(min=1e-12)
    return float(-10.0 * torch.log10(mse))


def validate_metadata(metadata: dict, results: list, pool: Path, exported: Path) -> None:
    missing = REQUIRED_METADATA - metadata.keys()
    if missing:
        raise SystemExit(f"results.json: нет обязательных метаданных: {sorted(missing)}")
    if metadata["case_count"] != len(results):
        raise SystemExit(
            f"case_count={metadata['case_count']} не равен числу результатов {len(results)}"
        )
    pool_sha = sha256_file(pool / "pool.json")
    if metadata["pool_manifest_sha256"] != pool_sha:
        raise SystemExit(
            f"пул изменился после прогона: manifest {metadata['pool_manifest_sha256'][:12]}… "
            f"!= текущего {pool_sha[:12]}…"
        )
    model_sha = sha256_file(exported / "model.bin")
    if metadata["model_bin_sha256"] != model_sha:
        raise SystemExit(
            f"прогон сделан другой моделью: {metadata['model_bin_sha256'][:12]}… "
            f"!= канонической {model_sha[:12]}… (ml/exported/model.bin)"
        )


def compute_for_browser(run_dir: Path, pool: Path, exported: Path) -> dict:
    data = json.loads((run_dir / "results.json").read_text("utf-8"))
    metadata, results = data["metadata"], data["results"]
    validate_metadata(metadata, results, pool, exported)

    rows = []
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    for r in results:
        orig = load(pool / r["original"]).to(dev)
        deg = load(pool / r["degraded"]).to(dev)
        enh_path = run_dir / r["enhanced"]
        if not enh_path.is_file():
            raise SystemExit(f"{r['id']}: нет файла результата {enh_path}")
        enh = load(enh_path).to(dev)
        if deg.shape != orig.shape or enh.shape != orig.shape:
            raise SystemExit(
                f"{r['id']}: размеры не совпадают (orig {tuple(orig.shape)}, "
                f"deg {tuple(deg.shape)}, enh {tuple(enh.shape)})"
            )
        row = {
            **{k: r[k] for k in (
                "id", "kind", "original", "degraded", "enhanced",
                "deg_params", "pred_params", "totalMs", "mpx", "timings",
            )},
            "psnr_deg": psnr(deg, orig),
            "psnr_enh": psnr(enh, orig),
            "ssim_deg": float(ssim_fn(deg, orig, data_range=1.0)),
            "ssim_enh": float(ssim_fn(enh, orig, data_range=1.0)),
        }
        row["psnr_gain"] = row["psnr_enh"] - row["psnr_deg"]
        row["ssim_gain"] = row["ssim_enh"] - row["ssim_deg"]
        rows.append(row)

    deg_rows = [r for r in rows if r["kind"] not in ("noop", "edge-noop", "perf")]
    noop_rows = [r for r in rows if r["kind"] in ("noop", "edge-noop")]
    perf_rows = [r for r in rows if r["kind"] == "perf"]

    def mean(xs):
        return sum(xs) / max(len(xs), 1)

    summary = {
        "browser": metadata["browser"],
        "browser_version": metadata["browser_version"],
        "n_cases": len(rows),
        "n_degraded": len(deg_rows),
        "mean_psnr_gain": mean([r["psnr_gain"] for r in deg_rows]),
        "median_psnr_gain": sorted(r["psnr_gain"] for r in deg_rows)[len(deg_rows) // 2],
        "min_psnr_gain": min(r["psnr_gain"] for r in deg_rows),
        "mean_ssim_gain": mean([r["ssim_gain"] for r in deg_rows]),
        "improved_frac": mean([1.0 if r["psnr_gain"] > 0.5 else 0.0 for r in deg_rows]),
        "not_worsened_frac": mean([1.0 if r["psnr_gain"] > -0.3 else 0.0 for r in deg_rows]),
        # хвост no-op обязателен: средний PSNR прятал кейсы ниже 40 дБ
        "noop_psnr_min": min(r["psnr_enh"] for r in noop_rows),
        "noop_psnr_p10": quantile([r["psnr_enh"] for r in noop_rows], 0.10),
        "noop_psnr_mean": mean([r["psnr_enh"] for r in noop_rows]),
        "noop_below_40": sum(1 for r in noop_rows if r["psnr_enh"] < 40.0),
        "noop_below_30": sum(1 for r in noop_rows if r["psnr_enh"] < 30.0),
        "avg_time_s": mean([r["totalMs"] for r in rows]) / 1000,
        "max_time_s": max(r["totalMs"] for r in rows) / 1000,
        "perf_15mpx_s": perf_rows[0]["totalMs"] / 1000 if perf_rows else None,
    }
    checks = {
        "PSNR gain >= +6 dB (среднее, деградированные)": summary["mean_psnr_gain"] >= 6.0,
        "SSIM gain > 0 (среднее)": summary["mean_ssim_gain"] > 0,
        "Не ухудшено (gain > −0.3 дБ) = 100%": summary["not_worsened_frac"] >= 1.0,
        "Улучшено (gain > +0.5 дБ) >= 90%": summary["improved_frac"] >= 0.9,
        "No-op PSNR >= 40 dB (среднее)": summary["noop_psnr_mean"] >= 40.0,
        "No-op PSNR >= 40 dB (p10)": summary["noop_psnr_p10"] >= 40.0,
        "No-op PSNR >= 40 dB (минимум)": summary["noop_psnr_min"] >= 40.0,
        "Среднее время <= 5 c": summary["avg_time_s"] <= 5.0,
        "Максимальное время <= 30 c": summary["max_time_s"] <= 30.0,
    }
    out = {"metadata": metadata, "summary": summary, "checks": checks, "rows": rows}
    out_path = run_dir / "quality.json"
    out_path.write_text(json.dumps(out, indent=1, ensure_ascii=False), "utf-8")

    print(f"[{metadata['browser']}] → {out_path}")
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    print("Внутренние проверки:")
    for k, v in checks.items():
        print(f"  {'OK  ' if v else 'FAIL'} {k}")
    return out


def main():
    ap = argparse.ArgumentParser(description="PSNR/SSIM по эталонному пулу до и после обработки браузером")
    ap.add_argument("--run-id", required=True)
    ap.add_argument("--browser", default=None, help="конкретный движок; по умолчанию все в прогоне")
    ap.add_argument("--reports-root", default=str(PROJECT / "reports"))
    ap.add_argument("--pool", default=str(PROJECT / "reference/pool"))
    ap.add_argument("--exported", default=str(PROJECT / "ml/exported"))
    args = ap.parse_args()

    run_root = Path(args.reports_root) / "runs" / args.run_id
    if not run_root.is_dir():
        raise SystemExit(f"нет прогона {run_root}")
    browsers = (
        [args.browser]
        if args.browser
        else sorted(p.name for p in run_root.iterdir() if (p / "results.json").is_file())
    )
    if not browsers:
        raise SystemExit(f"в {run_root} нет ни одного results.json")
    for name in browsers:
        compute_for_browser(run_root / name, Path(args.pool), Path(args.exported))


if __name__ == "__main__":
    main()
