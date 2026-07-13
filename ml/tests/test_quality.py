# Тесты хвостовых метрик и quality gate отбора чекпойнтов.
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from quality import (  # noqa: E402
    QUALITY_LIMITS,
    passes_quality_gate,
    quantile,
    selection_key,
    summarize_quality,
)


class QuantileTests(unittest.TestCase):
    def test_linear_interpolation(self):
        self.assertAlmostEqual(quantile([1.0, 2.0, 3.0, 4.0], 0.5), 2.5)
        self.assertAlmostEqual(quantile([19.0, 26.0] + [120.0] * 8, 0.10), 25.3)
        self.assertEqual(quantile([7.0], 0.10), 7.0)

    def test_rejects_bad_q(self):
        with self.assertRaises(ValueError):
            quantile([1.0], 1.5)


class QualityTests(unittest.TestCase):
    def test_high_mean_cannot_hide_bad_noop_tail(self):
        metrics = summarize_quality(
            degraded_gains=[8.0, 9.0, 10.0],
            noop_psnr=[120.0] * 8 + [26.0, 19.0],
        )
        passed, reasons = passes_quality_gate(metrics)
        self.assertFalse(passed)
        self.assertEqual(metrics["noop_below_40"], 2)
        self.assertLess(metrics["noop_p10"], 40.0)
        self.assertTrue(any("noop_min" in reason for reason in reasons))

    def test_gate_uses_minus_point_three_worse_threshold(self):
        metrics = summarize_quality([-0.31, 7.0, 8.0], [50.0, 55.0, 60.0])
        self.assertAlmostEqual(metrics["worse_frac_at_minus_0_3"], 1 / 3)
        passed, reasons = passes_quality_gate(metrics)
        self.assertFalse(passed)
        self.assertTrue(any("worse_frac" in r or "gain_min" in r for r in reasons))

    def test_clean_candidate_passes(self):
        metrics = summarize_quality([5.0, 9.0, 12.0], [55.0, 60.0, 90.0])
        passed, reasons = passes_quality_gate(metrics)
        self.assertTrue(passed, reasons)

    def test_baseline_regression_is_reported(self):
        baseline = summarize_quality([6.0, 8.0, 10.0], [60.0, 70.0, 80.0])
        candidate = summarize_quality([1.0, 1.2, 1.4], [60.0, 70.0, 80.0])
        passed, reasons = passes_quality_gate(candidate, baseline)
        self.assertFalse(passed)
        self.assertTrue(any("gain_p10" in reason for reason in reasons))

    def test_selection_prefers_gate_then_tail_then_mean(self):
        failing_high_mean = summarize_quality([20.0, 20.0, -1.0], [90.0] * 5)
        passing_modest = summarize_quality([4.0, 5.0, 6.0], [60.0] * 5)
        passing_better_tail = summarize_quality([5.0, 5.5, 6.0], [60.0] * 5)
        ranked = sorted(
            [failing_high_mean, passing_modest, passing_better_tail], key=selection_key
        )
        self.assertIs(ranked[0], failing_high_mean)
        self.assertIs(ranked[-1], passing_better_tail)

    def test_limits_are_documented_and_stable(self):
        self.assertEqual(
            set(QUALITY_LIMITS),
            {"min_gain", "worse_frac_at_minus_0_3", "noop_mean", "noop_p10", "noop_min"},
        )


if __name__ == "__main__":
    unittest.main()
