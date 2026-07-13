# Сводная оценка прогона: требования задания и согласованность движков.
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import make_report  # noqa: E402
from make_report import build_release_evaluation, completed_case_count  # noqa: E402

RUN_ID = "run-test"


def quality(browser: str, *, avg_time: float = 0.12, max_time: float = 0.55,
            not_worsened: float = 1.0) -> dict:
    rows = []
    for i in range(4):
        rows.append({"id": f"case_{i}", "kind": "random"})
    return {
        "metadata": {
            "run_id": RUN_ID,
            "browser": browser,
            "browser_version": "test",
            "case_count": 4,
        },
        "summary": {
            "browser": browser,
            "browser_version": "test",
            "n_cases": 4,
            "n_degraded": 3,
            "mean_psnr_gain": 9.63,
            "median_psnr_gain": 9.85,
            "mean_ssim_gain": 0.135,
            "improved_frac": 0.97,
            "not_worsened_frac": not_worsened,
            "avg_time_s": avg_time,
            "max_time_s": max_time,
            "perf_15mpx_s": max_time,
        },
        "rows": rows,
    }


def final_data(**kwargs) -> dict[str, dict]:
    return {name: quality(name, **kwargs) for name in ("chromium", "firefox", "webkit")}


class ReleaseEvaluationTests(unittest.TestCase):
    def test_run_within_limits_passes(self):
        result = build_release_evaluation(final_data(), RUN_ID)
        self.assertEqual(result["status"], "passed")
        self.assertEqual(result["runId"], RUN_ID)
        self.assertEqual(result["evidence"]["testedEngines"], ["chromium", "firefox", "webkit"])
        self.assertEqual(result["evidence"]["totalCases"], 4)
        self.assertEqual(result["evidence"]["targetCases"], 3)
        self.assertTrue(all(item["confirmed"] for item in result["requirements"].values()))
        self.assertEqual(result["metrics"]["meanPsnrGainDb"], 9.63)

    def test_slow_average_requires_review(self):
        result = build_release_evaluation(final_data(avg_time=6.0), RUN_ID)
        self.assertEqual(result["status"], "review-required")
        self.assertFalse(result["requirements"]["averageTimeWithinFiveSeconds"]["confirmed"])

    def test_regression_on_target_cases_requires_review(self):
        result = build_release_evaluation(final_data(not_worsened=0.9), RUN_ID)
        self.assertEqual(result["status"], "review-required")
        self.assertFalse(
            result["requirements"]["targetCasesCompletedWithoutRegression"]["confirmed"]
        )

    def test_missing_engine_is_rejected(self):
        data = final_data()
        del data["webkit"]
        with self.assertRaisesRegex(ValueError, "webkit"):
            build_release_evaluation(data, RUN_ID)

    def test_foreign_run_id_is_rejected(self):
        data = final_data()
        data["firefox"]["metadata"]["run_id"] = "another-run"
        with self.assertRaisesRegex(ValueError, r"firefox\.metadata\.run_id"):
            build_release_evaluation(data, RUN_ID)

    def test_case_count_mismatch_is_rejected(self):
        data = final_data()
        data["firefox"]["summary"]["n_cases"] = 5
        with self.assertRaisesRegex(ValueError, r"firefox\.summary\.n_cases"):
            build_release_evaluation(data, RUN_ID)

    def test_browser_relabeling_is_rejected(self):
        data = final_data()
        data["firefox"]["metadata"]["browser"] = "webkit"
        with self.assertRaisesRegex(ValueError, r"firefox\.metadata\.browser"):
            build_release_evaluation(data, RUN_ID)

    def test_duplicate_row_ids_are_rejected(self):
        data = final_data()
        data["chromium"]["rows"][-1]["id"] = data["chromium"]["rows"][0]["id"]
        with self.assertRaisesRegex(ValueError, r"chromium\.rows.*уникальн"):
            build_release_evaluation(data, RUN_ID)


class HelperTests(unittest.TestCase):
    def test_completed_case_count_never_rounds_partial_to_full(self):
        self.assertEqual(completed_case_count(72, 1.0), 72)
        self.assertEqual(completed_case_count(72, 0.999), 71)
        with self.assertRaises(ValueError):
            completed_case_count(72, 1.5)

    def test_escape_html_neutralizes_markup(self):
        payload = '<script data-value="quoted">\'payload\' & more</script>'
        escaped = make_report.escape_html(payload)
        self.assertNotIn(payload, escaped)
        self.assertNotIn(payload, make_report.kind_chip(payload))


if __name__ == "__main__":
    unittest.main()
