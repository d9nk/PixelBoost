# Тесты строгой конфигурации и provenance-хешей.
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from config import TrainConfig, load_train_config  # noqa: E402
from provenance import dataset_inventory, environment_snapshot, sha256_file  # noqa: E402


class ConfigTests(unittest.TestCase):
    def test_defaults_reproduce_release_recipe(self):
        cfg = TrainConfig()
        self.assertEqual(cfg.arch, "c")
        self.assertEqual(cfg.steps, 9000)
        self.assertEqual(cfg.batch_size * cfg.grad_accum, 288)  # исторический глобальный батч
        self.assertEqual(cfg.amp, "bf16")
        self.assertTrue(cfg.deterministic)

    def test_rejects_unknown_config_keys(self):
        with self.assertRaisesRegex(ValueError, "unknown config keys"):
            TrainConfig.from_mapping({"arch": "c", "mystery": 3})

    def test_rejects_wrong_types_and_bool_as_int(self):
        with self.assertRaisesRegex(ValueError, "steps"):
            TrainConfig.from_mapping({"steps": "many"})
        with self.assertRaisesRegex(ValueError, "steps"):
            TrainConfig.from_mapping({"steps": True})
        with self.assertRaisesRegex(ValueError, "deterministic"):
            TrainConfig.from_mapping({"deterministic": 1})

    def test_rejects_out_of_range_values(self):
        with self.assertRaisesRegex(ValueError, "arch"):
            TrainConfig.from_mapping({"arch": "z"})
        with self.assertRaisesRegex(ValueError, "learning_rate"):
            TrainConfig.from_mapping({"learning_rate": 0})
        with self.assertRaisesRegex(ValueError, "p_clean"):
            TrainConfig.from_mapping({"p_clean": 1.5})
        with self.assertRaisesRegex(ValueError, "amp"):
            TrainConfig.from_mapping({"amp": "fp8"})

    def test_rejects_simultaneous_resume_and_init_from(self):
        with self.assertRaisesRegex(ValueError, "resume.*init_from|init_from.*resume"):
            TrainConfig.from_mapping({"resume": "a.pt", "init_from": "b.pt"})

    def test_load_applies_cli_overrides_over_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "cfg.json"
            path.write_text(json.dumps({"arch": "c", "steps": 100, "seed": 1}), "utf-8")
            cfg = load_train_config(path, {"seed": 7, "workers": 0})
            self.assertEqual(cfg.steps, 100)
            self.assertEqual(cfg.seed, 7)
            self.assertEqual(cfg.workers, 0)

    def test_config_json_round_trip(self):
        cfg = TrainConfig.from_mapping({"steps": 5, "workers": 0})
        again = TrainConfig.from_mapping(json.loads(cfg.to_json()))
        self.assertEqual(cfg, again)


class ProvenanceTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        (self.root / "train").mkdir()
        (self.root / "val").mkdir()
        (self.root / "train" / "a.jpg").write_bytes(b"aaa")
        (self.root / "train" / "b.jpg").write_bytes(b"bbb")
        (self.root / "val" / "c.jpg").write_bytes(b"ccc")
        (self.root / "train" / ".DS_Store").write_bytes(b"junk")

    def tearDown(self):
        self._tmp.cleanup()

    def test_sha256_file_known_vector(self):
        self.assertEqual(
            sha256_file(self.root / "train" / "a.jpg"),
            "9834876dcfb05cb167a5c24953eba58c4ac89b1adf57f28f2f9d09af107ee8f0",
        )

    def test_inventory_is_order_independent_and_skips_hidden(self):
        first = dataset_inventory(self.root)
        os.utime(self.root / "train" / "a.jpg", (1, 1))  # mtime не влияет
        second = dataset_inventory(self.root)
        self.assertEqual(first["sha256"], second["sha256"])
        self.assertEqual(first["counts"], {"train": 2, "val": 1})

    def test_inventory_changes_when_content_changes(self):
        before = dataset_inventory(self.root)["sha256"]
        (self.root / "train" / "a.jpg").write_bytes(b"AAA")
        self.assertNotEqual(before, dataset_inventory(self.root)["sha256"])

    def test_environment_snapshot_reports_python_and_platform(self):
        snap = environment_snapshot()
        self.assertIn("python", snap)
        self.assertIn("platform", snap)
        self.assertIn("packages", snap)


if __name__ == "__main__":
    unittest.main()
