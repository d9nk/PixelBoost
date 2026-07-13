# Эталонный пул (ТЗ п.9.2): reference/pool/{originals,degraded,pool.json} —
# эталоны (Kodak24 + отложенные DIV2K valid + краевые случаи) и их фиксированные
# деградации; их обрабатывает браузер (run_reference.mjs), метрики — compute_metrics.py.
import json
import math
import random
from pathlib import Path

import numpy as np
import torch
from PIL import Image

from degrade import _brightness, _contrast, _saturation

PROJECT = Path(__file__).resolve().parents[2]

SRC = PROJECT / "reference/pool_src"
POOL = PROJECT / "reference/pool"
ORIG = POOL / "originals"
DEG = POOL / "degraded"

PROFILES = {
    "dark": (0.45, 0.85, 0.9),
    "flat": (1.0, 0.45, 0.75),
    "faded": (1.15, 0.7, 0.35),
    "overexposed": (1.7, 0.8, 0.85),
    "mixed": (0.6, 0.55, 0.5),
}


def to_tensor(img):
    t = torch.frombuffer(bytearray(img.tobytes()), dtype=torch.uint8)
    return t.reshape(img.height, img.width, 3).permute(2, 0, 1).float() / 255.0


def to_pil(x):
    return Image.fromarray((x.clamp(0, 1) * 255 + 0.5).to(torch.uint8).permute(1, 2, 0).numpy())


def apply_deg(img: Image.Image, b, c, s, order_seed: int, extras_seed: int | None = None):
    x = to_tensor(img)
    ops = [("b", b), ("c", c), ("s", s)]
    random.Random(order_seed).shuffle(ops)
    for kind, f in ops:
        x = {"b": _brightness, "c": _contrast, "s": _saturation}[kind](x, f)
    x = x.clamp(0, 1)
    if extras_seed is not None:
        rng = np.random.default_rng(extras_seed)
        noise = torch.from_numpy(rng.normal(0, 0.006, x.shape).astype(np.float32))
        x = (x + noise).clamp(0, 1)
    return to_pil(x)


def synth_edge_cases():
    # Краевые случаи для проверки устойчивости (не для метрик прироста)
    cases = {}
    g = np.linspace(0, 1, 512, dtype=np.float32)
    grad = np.tile(g[None, :, None], (384, 1, 3))
    cases["edge_gradient"] = Image.fromarray((grad * 255).astype(np.uint8))
    dark = (np.ones((384, 512, 3), np.float32) * 0.04 +
            np.random.default_rng(1).normal(0, 0.01, (384, 512, 3))).clip(0, 1)
    cases["edge_neardark"] = Image.fromarray((dark * 255).astype(np.uint8))
    bright = (np.ones((384, 512, 3), np.float32) * 0.96 +
              np.random.default_rng(2).normal(0, 0.01, (384, 512, 3))).clip(0, 1)
    cases["edge_nearwhite"] = Image.fromarray((bright * 255).astype(np.uint8))
    return cases


def main():
    ORIG.mkdir(parents=True, exist_ok=True)
    DEG.mkdir(parents=True, exist_ok=True)
    manifest = []

    kodak = sorted(SRC.glob("kodim*.png"))
    div2k = sorted(SRC.glob("div2k_*.png"))
    originals = []
    for p in kodak:
        img = Image.open(p).convert("RGB")
        name = p.stem
        img.save(ORIG / f"{name}.png")
        originals.append((name, img))
    for p in div2k:
        img = Image.open(p).convert("RGB")
        name = p.stem.replace(".png", "")
        img.save(ORIG / f"{name}.png")
        originals.append((name, img))

    profile_names = list(PROFILES.keys())
    rng = random.Random(2026)
    for i, (name, img) in enumerate(originals):
        # именованный профиль (по кругу)
        prof = profile_names[i % len(profile_names)]
        b, c, s = PROFILES[prof]
        deg = apply_deg(img, b, c, s, order_seed=i)
        fn = f"{name}__{prof}.png"
        deg.save(DEG / fn)
        manifest.append({
            "id": fn[:-4], "original": f"originals/{name}.png",
            "degraded": f"degraded/{fn}", "kind": f"profile:{prof}",
            "deg_params": {"b": b, "c": c, "s": s},
        })
        # случайные параметры из обучающего распределения (чистые b/c/s)
        b2 = math.exp(rng.uniform(-1.0, 0.7))
        c2 = math.exp(rng.uniform(-0.95, 0.5))
        s2 = math.exp(rng.uniform(-1.1, 0.55))
        extras = rng.randrange(3) == 0
        deg2 = apply_deg(img, b2, c2, s2, order_seed=100 + i,
                         extras_seed=(1000 + i) if extras else None)
        fn2 = f"{name}__rand.png"
        deg2.save(DEG / fn2)
        manifest.append({
            "id": fn2[:-4], "original": f"originals/{name}.png",
            "degraded": f"degraded/{fn2}",
            "kind": "random+noise" if extras else "random",
            "deg_params": {"b": round(b2, 4), "c": round(c2, 4), "s": round(s2, 4)},
        })
        # no-op: модель не должна портить эталон
        fn3 = f"{name}__noop.png"
        img.save(DEG / fn3)
        manifest.append({
            "id": fn3[:-4], "original": f"originals/{name}.png",
            "degraded": f"degraded/{fn3}", "kind": "noop",
            "deg_params": {"b": 1, "c": 1, "s": 1},
        })

    for name, img in synth_edge_cases().items():
        img.save(ORIG / f"{name}.png")
        img.save(DEG / f"{name}__noop.png")
        manifest.append({
            "id": f"{name}__noop", "original": f"originals/{name}.png",
            "degraded": f"degraded/{name}__noop.png", "kind": "edge-noop",
            "deg_params": {"b": 1, "c": 1, "s": 1},
        })

    # перф-кейс ~15 Мпк: коллаж из полноразмерных DIV2K train (только тайминг)
    collage_srcs = sorted(SRC.glob("collage_*.png"))[:6]
    tiles = [Image.open(p).convert("RGB") for p in collage_srcs]
    tw, th = 2040, 1356
    W, H = tw * 2, th * 4  # 4080×5424 = 22.1 Мпк — многовато; возьмём 3 ряда
    H = th * 3  # 4080×4068 = 16.6 Мпк — чуть больше лимита; режем до 15.0
    canvas = Image.new("RGB", (W, H))
    k = 0
    for r in range(3):
        for c in range(2):
            t = tiles[k % len(tiles)].resize((tw, th), Image.BILINEAR)
            canvas.paste(t, (c * tw, r * th))
            k += 1
    canvas = canvas.crop((0, 0, 4080, 3675))  # 14.99 Мпк
    deg = apply_deg(canvas, 0.55, 0.7, 0.7, order_seed=555)
    deg.save(DEG / "perf_15mpx__mixed.jpg", quality=92)
    canvas.save(ORIG / "perf_15mpx.jpg", quality=92)
    manifest.append({
        "id": "perf_15mpx__mixed", "original": "originals/perf_15mpx.jpg",
        "degraded": "degraded/perf_15mpx__mixed.jpg", "kind": "perf",
        "deg_params": {"b": 0.55, "c": 0.7, "s": 0.7},
    })

    (POOL / "pool.json").write_text(json.dumps(manifest, indent=1, ensure_ascii=False))
    n_kinds = {}
    for m in manifest:
        n_kinds[m["kind"].split(":")[0]] = n_kinds.get(m["kind"].split(":")[0], 0) + 1
    print(f"pool: {len(manifest)} cases, kinds={n_kinds}")


if __name__ == "__main__":
    main()
