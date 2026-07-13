# Synthetic degradation pipeline: (degraded, clean) pairs, per-image (3,H,W)
# on CPU in DataLoader workers. Deliberately includes effects the 3-parameter
# correction can NOT invert (gamma, cast, noise, JPEG) — best-effort robustness.
import io
import math
import random
from dataclasses import dataclass

import torch
from PIL import Image

LUMA_W = torch.tensor([0.299, 0.587, 0.114]).view(3, 1, 1)


@dataclass
class DegradeConfig:
    p_clean: float = 0.10          # fully untouched sample (teach no-op)
    p_each_bcs: float = 0.85       # prob each of b/c/s is perturbed
    log_b: tuple = (-1.05, 0.75)   # brightness multiplier exp-range
    log_c: tuple = (-1.00, 0.55)   # contrast
    log_s: tuple = (-1.20, 0.60)   # saturation
    p_gamma: float = 0.40
    log_gamma: tuple = (-0.20, 0.20)
    p_cast: float = 0.30
    cast_range: tuple = (0.92, 1.08)
    p_noise: float = 0.25
    noise_sigma: tuple = (0.002, 0.010)
    p_jpeg: float = 0.50
    jpeg_q: tuple = (55, 95)


def _luma(x: torch.Tensor) -> torch.Tensor:
    return (x * LUMA_W).sum(dim=0, keepdim=True)


def _brightness(x, f):
    return x * f


def _contrast(x, f):
    mu = _luma(x).mean()
    return mu + f * (x - mu)


def _saturation(x, f):
    yl = _luma(x)
    return yl + f * (x - yl)


def _jpeg_roundtrip(x: torch.Tensor, quality: int) -> torch.Tensor:
    img = Image.fromarray(
        (x.clamp(0, 1) * 255.0 + 0.5).to(torch.uint8).permute(1, 2, 0).numpy()
    )
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=quality)
    buf.seek(0)
    out = torch.frombuffer(
        bytearray(Image.open(buf).convert("RGB").tobytes()), dtype=torch.uint8
    ).reshape(x.shape[1], x.shape[2], 3)
    return out.permute(2, 0, 1).float() / 255.0


def degrade(x: torch.Tensor, cfg: DegradeConfig, rng: random.Random) -> tuple[torch.Tensor, bool]:
    # x: (3,H,W) clean image in [0,1]. Returns (degraded, is_clean).
    if rng.random() < cfg.p_clean:
        return x.clone(), True

    ops = []
    if rng.random() < cfg.p_each_bcs:
        ops.append(("b", math.exp(rng.uniform(*cfg.log_b))))
    if rng.random() < cfg.p_each_bcs:
        ops.append(("c", math.exp(rng.uniform(*cfg.log_c))))
    if rng.random() < cfg.p_each_bcs:
        ops.append(("s", math.exp(rng.uniform(*cfg.log_s))))
    rng.shuffle(ops)

    y = x
    for kind, f in ops:
        y = {"b": _brightness, "c": _contrast, "s": _saturation}[kind](y, f)
    y = y.clamp(0.0, 1.0)

    extras = 0
    if rng.random() < cfg.p_gamma:
        g = math.exp(rng.uniform(*cfg.log_gamma))
        y = y.clamp(min=1e-6) ** g
        extras += 1
    if rng.random() < cfg.p_cast:
        gains = torch.tensor(
            [rng.uniform(*cfg.cast_range) for _ in range(3)]
        ).view(3, 1, 1)
        y = (y * gains).clamp(0.0, 1.0)
        extras += 1
    if rng.random() < cfg.p_noise:
        sigma = rng.uniform(*cfg.noise_sigma)
        # генератор от сэмплового rng — детерминизм валидации
        gen = torch.Generator().manual_seed(rng.randrange(2**31))
        y = (y + torch.randn(y.shape, generator=gen) * sigma).clamp(0.0, 1.0)
        extras += 1
    if rng.random() < cfg.p_jpeg:
        y = _jpeg_roundtrip(y, rng.randint(*cfg.jpeg_q))
        extras += 1

    return y, len(ops) == 0 and extras == 0
