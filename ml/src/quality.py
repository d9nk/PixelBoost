# Хвостовые метрики качества и жёсткий гейт отбора чекпойнтов.
# Единая реализация квантили (линейная интерполяция): средние значения
# не должны прятать хвост no-op. Кандидат, нарушивший жёсткое
# ограничение, не может победить в отборе.
from __future__ import annotations

import math
from typing import Mapping, Sequence

# жёсткие внутренние ограничения отбора чекпойнтов (строже исходного ТЗ):
# no-op ≥ 40 дБ и «не ухудшено» (gain > −0.3 дБ на каждом деградированном кейсе)
QUALITY_LIMITS: dict[str, float] = {
    "min_gain": -0.3,
    "worse_frac_at_minus_0_3": 0.0,
    "noop_mean": 40.0,
    "noop_p10": 40.0,
    "noop_min": 40.0,
}


def quantile(values: Sequence[float], q: float) -> float:
    # Линейно-интерполированная квантиль (как numpy.quantile по умолчанию)
    if not values:
        return math.nan
    if not 0.0 <= q <= 1.0:
        raise ValueError(f"квантиль q={q} вне [0, 1]")
    ordered = sorted(float(v) for v in values)
    pos = q * (len(ordered) - 1)
    lo = math.floor(pos)
    hi = math.ceil(pos)
    if lo == hi:
        return ordered[lo]
    frac = pos - lo
    return ordered[lo] * (1.0 - frac) + ordered[hi] * frac


def _mean(values: Sequence[float]) -> float:
    return sum(values) / len(values) if values else math.nan


def summarize_quality(
    degraded_gains: Sequence[float],
    noop_psnr: Sequence[float],
) -> dict[str, float | int]:
    # Сводка по приростам на деградированных кейсах и PSNR уже чистых кадров
    gains = [float(v) for v in degraded_gains]
    noops = [float(v) for v in noop_psnr]
    return {
        "gain_mean": _mean(gains),
        "gain_median": quantile(gains, 0.5),
        "gain_p10": quantile(gains, 0.10),
        "gain_min": min(gains) if gains else math.nan,
        "worse_frac_at_minus_0_3": (
            sum(1 for g in gains if g < QUALITY_LIMITS["min_gain"]) / len(gains)
            if gains
            else math.nan
        ),
        "noop_mean": _mean(noops),
        "noop_median": quantile(noops, 0.5),
        "noop_p10": quantile(noops, 0.10),
        "noop_min": min(noops) if noops else math.nan,
        "noop_below_40": sum(1 for v in noops if v < 40.0),
        "noop_below_30": sum(1 for v in noops if v < 30.0),
        "n_degraded": len(gains),
        "n_noop": len(noops),
    }


def passes_quality_gate(
    metrics: Mapping[str, float | int],
    baseline: Mapping[str, float | int] | None = None,
) -> tuple[bool, list[str]]:
    # Жёсткие ограничения + (опционально) отсутствие регресса к baseline
    reasons: list[str] = []

    def check(name: str, value: float, limit: float, direction: str) -> None:
        if value != value:  # NaN — метрика не посчитана, гейт не пройден
            reasons.append(f"{name}: значение не посчитано (NaN)")
        elif direction == ">=" and value < limit:
            reasons.append(f"{name}: {value:.3f} < допустимого минимума {limit:.3f}")
        elif direction == "<=" and value > limit:
            reasons.append(f"{name}: {value:.3f} > допустимого максимума {limit:.3f}")

    check("gain_min", float(metrics.get("gain_min", math.nan)), QUALITY_LIMITS["min_gain"], ">=")
    check(
        "worse_frac_at_minus_0_3",
        float(metrics.get("worse_frac_at_minus_0_3", math.nan)),
        QUALITY_LIMITS["worse_frac_at_minus_0_3"],
        "<=",
    )
    for name in ("noop_mean", "noop_p10", "noop_min"):
        check(name, float(metrics.get(name, math.nan)), QUALITY_LIMITS[name], ">=")

    if baseline is not None:
        for name, tolerance in (("gain_p10", 0.05), ("noop_min", 0.05)):
            value = float(metrics.get(name, math.nan))
            ref = float(baseline.get(name, math.nan))
            if ref == ref and value == value and value < ref - tolerance:
                reasons.append(f"{name}: {value:.3f} хуже baseline {ref:.3f}")

    return (not reasons, reasons)


def selection_key(metrics: Mapping[str, float | int]) -> tuple[int, float, float]:
    # Порядок отбора: сначала прохождение жёсткого гейта, затем gain_p10, затем gain_mean
    passed, _ = passes_quality_gate(metrics)
    return (
        1 if passed else 0,
        float(metrics.get("gain_p10", -math.inf)),
        float(metrics.get("gain_mean", -math.inf)),
    )
