# Differentiable enhancement operators — the training<->browser contract.
# Mirrored exactly in web/src/worker/ops.ts and the WebGL fragment shader
# (docs/TZ.md sec. 4); any change requires re-export + parity re-test.
import math

import torch

LUMA_R, LUMA_G, LUMA_B = 0.299, 0.587, 0.114  # Rec.601
PARAM_LOG_RANGE = math.log(3.0)  # params in [1/3, 3]

THUMB_SIZE = 224
HIST_LUMA_BINS = 64
HIST_RGB_BINS = 32
N_FEATURES = HIST_LUMA_BINS + 3 * HIST_RGB_BINS + 9  # 169


def luma(x: torch.Tensor) -> torch.Tensor:
    # x: (B,3,H,W) -> (B,1,H,W), Rec.601 luma in sRGB space
    return LUMA_R * x[:, 0:1] + LUMA_G * x[:, 1:2] + LUMA_B * x[:, 2:3]


def raw_to_params(t: torch.Tensor) -> torch.Tensor:
    # Raw head output t:(B,3) -> params (b,c,s) in [1/3,3]; identity at t=0
    return torch.exp(torch.tanh(t) * PARAM_LOG_RANGE)


def apply_enhancement(
    x: torch.Tensor,
    params: torch.Tensor,
    mu0: torch.Tensor,
    clamp_output: bool = True,
) -> torch.Tensor:
    # Apply (brightness, contrast, saturation) in the fixed contract order.
    # x: (B,3,H,W) in [0,1]; params: (B,3); mu0: (B,) mean thumbnail luma of x.
    # Intermediates are NOT clamped (matches float pipeline in JS/WebGL).
    b = params[:, 0].view(-1, 1, 1, 1)
    c = params[:, 1].view(-1, 1, 1, 1)
    s = params[:, 2].view(-1, 1, 1, 1)
    y = x * b
    mu = (mu0.view(-1, 1, 1, 1) * b).clamp(0.0, 1.0)
    y = mu + c * (y - mu)
    yl = luma(y)
    y = yl + s * (y - yl)
    return y.clamp(0.0, 1.0) if clamp_output else y


def compute_features(thumb: torch.Tensor) -> torch.Tensor:
    # Histogram-branch features. thumb: (B,3,H,W) in [0,1] -> (B,169): 64-bin
    # luma hist + 3x32-bin RGB hists (normalized to sum 1) + 9 scalars (meanY, stdY,
    # meanRGB, stdRGB, meanSat); computed from the same float thumb as the browser.
    B = thumb.shape[0]
    npix = thumb.shape[2] * thumb.shape[3]
    y = luma(thumb).reshape(B, -1)

    def hist(v: torch.Tensor, bins: int) -> torch.Tensor:
        idx = (v * bins).long().clamp_(0, bins - 1)
        h = torch.zeros(B, bins, device=v.device, dtype=torch.float32)
        h.scatter_add_(1, idx, torch.ones_like(v, dtype=torch.float32))
        return h / npix

    feats = [hist(y, HIST_LUMA_BINS)]
    for ch in range(3):
        feats.append(hist(thumb[:, ch].reshape(B, -1), HIST_RGB_BINS))
    mean_y = y.mean(dim=1, keepdim=True)
    std_y = y.std(dim=1, unbiased=False, keepdim=True)
    mean_rgb = thumb.mean(dim=(2, 3))
    std_rgb = thumb.reshape(B, 3, -1).std(dim=2, unbiased=False)
    sat = (thumb.max(dim=1).values - thumb.min(dim=1).values).reshape(B, -1)
    mean_sat = sat.mean(dim=1, keepdim=True)
    feats += [mean_y, std_y, mean_rgb, std_rgb, mean_sat]
    return torch.cat(feats, dim=1)


def mean_luma(thumb: torch.Tensor) -> torch.Tensor:
    # mu0 as the browser computes it: mean Rec.601 luma over the thumbnail. (B,)
    return luma(thumb).mean(dim=(1, 2, 3))


# ---- safety gate: демпфирование коррекции на экстремальных кадрах -------------
# Почти чёрные/белые и бесструктурные миниатюры почти не несут сигнала для сети —
# предсказанные там множители недостоверны и портят no-op хвост. Вес w∈[floor,1]
# сжимает параметры к identity в лог-пространстве: p' = p^w. Пороги подобраны
# на отдельном наборе экстремальных кадров, не на эталонном пуле.
# Формулы зеркалятся в web/src/worker/ops.ts (JS-паритет).

SAFETY_DARK_LO, SAFETY_DARK_HI = 0.015, 0.06      # meanY: полное демпфирование ниже LO
SAFETY_BRIGHT_LO, SAFETY_BRIGHT_HI = 0.94, 0.985  # meanY: полное демпфирование выше HI
SAFETY_FLAT_LO, SAFETY_FLAT_HI = 0.006, 0.035     # stdY:  полное демпфирование ниже LO
SAFETY_FLOOR = 0.30                                # не опускаемся до полного identity


def _smoothstep(edge0: float, edge1: float, x: float) -> float:
    t = min(1.0, max(0.0, (x - edge0) / (edge1 - edge0)))
    return t * t * (3.0 - 2.0 * t)


def safety_weight(mean_y: float, std_y: float) -> float:
    # Вес демпфирования по статистикам миниатюры (те же meanY/stdY, что в признаках);
    # 1 — обычный кадр (без демпфирования), floor — экстремальный.
    w_dark = _smoothstep(SAFETY_DARK_LO, SAFETY_DARK_HI, mean_y)
    w_bright = 1.0 - _smoothstep(SAFETY_BRIGHT_LO, SAFETY_BRIGHT_HI, mean_y)
    w_texture = _smoothstep(SAFETY_FLAT_LO, SAFETY_FLAT_HI, std_y)
    w = min(w_dark, w_bright, w_texture)
    return SAFETY_FLOOR + (1.0 - SAFETY_FLOOR) * w


def apply_safety_gate(params: torch.Tensor, thumb: torch.Tensor) -> torch.Tensor:
    # params (B,3) → демпфированные; thumb (B,3,H,W) в [0,1]
    y = luma(thumb)
    mean_y = y.mean(dim=(1, 2, 3))
    std_y = y.reshape(y.shape[0], -1).std(dim=1, unbiased=False)
    weights = torch.tensor(
        [safety_weight(float(m), float(s)) for m, s in zip(mean_y, std_y)],
        dtype=params.dtype,
        device=params.device,
    ).view(-1, 1)
    return torch.exp(torch.log(params) * weights)
