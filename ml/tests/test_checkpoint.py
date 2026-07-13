# Чекпойнт: полнота состояния, атомарность, точный resume через CLI-smoke.
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import torch  # noqa: E402

from checkpoint import (  # noqa: E402
    SCHEMA_VERSION,
    collect_rng_state,
    load_checkpoint,
    restore_rng_state,
    save_checkpoint,
)

ML_ROOT = Path(__file__).resolve().parents[1]


def _payload(update: int = 7) -> dict:
    return {
        "schema_version": SCHEMA_VERSION,
        "arch": "a",
        "state": {"w": torch.ones(2, 2)},
        "optimizer": {"state": {}, "param_groups": []},
        "update": update,
        "epoch": 1,
        "best_metrics": {"gain_mean": 5.0},
        "config": {"arch": "a"},
        "rng_state": collect_rng_state(),
        "data_manifest_sha256": "d" * 64,
        "parent_checkpoint_sha256": None,
        "environment": {"python": "3.12"},
    }


class CheckpointTests(unittest.TestCase):
    def test_round_trip_contains_complete_resume_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "last.pt"
            save_checkpoint(path, _payload())
            loaded = load_checkpoint(path)
        self.assertEqual(loaded["schema_version"], 2)
        self.assertEqual(loaded["update"], 7)
        self.assertIn("optimizer", loaded)
        self.assertIn("rng_state", loaded)
        self.assertIn("data_manifest_sha256", loaded)
        self.assertIn("parent_checkpoint_sha256", loaded)

    def test_save_is_atomic_and_rejects_incomplete_payload(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "last.pt"
            save_checkpoint(path, _payload())
            self.assertFalse(path.with_name("last.pt.tmp").exists())
            broken = _payload()
            del broken["rng_state"]
            with self.assertRaisesRegex(ValueError, "rng_state"):
                save_checkpoint(path, broken)

    def test_rng_round_trip_restores_sequences(self):
        import random

        import numpy as np

        random.seed(5)
        np.random.seed(5)
        torch.manual_seed(5)
        saved = collect_rng_state()
        expected = (random.random(), float(np.random.rand()), torch.rand(1).item())
        restore_rng_state(saved)
        actual = (random.random(), float(np.random.rand()), torch.rand(1).item())
        self.assertEqual(expected, actual)

    def test_legacy_schema_is_refused_with_hint(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "old.pt"
            torch.save({"arch": "c", "state": {}}, path)
            with self.assertRaisesRegex(ValueError, "init-from"):
                load_checkpoint(path)


class TrainResumeSmokeTests(unittest.TestCase):
    # CPU-smoke: 2 update, resume до 3; каждый update в логе ровно один раз.

    @classmethod
    def setUpClass(cls):
        from PIL import Image

        cls._tmp = tempfile.TemporaryDirectory()
        base = Path(cls._tmp.name)
        for split, count in (("train", 6), ("val", 3)):
            (base / "data" / split).mkdir(parents=True)
            for i in range(count):
                img = Image.new("RGB", (40, 40))
                px = img.load()
                for y in range(40):
                    for x in range(40):
                        px[x, y] = ((x * 6 + i) % 256, (y * 5 + i * 3) % 256, (x + y) % 256)
                img.save(base / "data" / split / f"{split}_{i}.png")
        cfg = {
            "arch": "a", "loss": "rel", "steps": 2, "batch_size": 3, "grad_accum": 2,
            "learning_rate": 0.0003, "weight_decay": 0.0001, "warmup_steps": 0,
            "eval_every": 1, "workers": 0, "seed": 42, "amp": "off",
            "deterministic": True, "prior": 0.02, "p_clean": 0.1, "chroma": 0.0,
            "tag": "smoke",
        }
        cls.cfg_path = base / "smoke.json"
        cls.cfg_path.write_text(json.dumps(cfg), "utf-8")
        cls.data = base / "data"
        cls.out = base / "runs"

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def _run(self, *extra):
        cmd = [
            sys.executable,
            str(ML_ROOT / "src" / "train.py"),
            "--config", str(self.cfg_path),
            "--data", str(self.data),
            "--out", str(self.out),
            "--device", "cpu",
            *extra,
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, cwd=ML_ROOT)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        return proc.stdout

    def test_smoke_then_exact_resume(self):
        self._run()
        run_dir = self.out / "a_smoke"
        last = load_checkpoint(run_dir / "last.pt")
        self.assertEqual(last["update"], 2)
        self.assertTrue((run_dir / "best.pt").exists())
        self.assertTrue((run_dir / "config.json").exists())

        # продление того же run до 3 updates: только update 3 доучивается
        out = self._run("--steps", "3", "--resume", str(run_dir / "last.pt"))
        self.assertIn("resume: update=2", out)
        last = load_checkpoint(run_dir / "last.pt")
        self.assertEqual(last["update"], 3)
        updates = [
            json.loads(line)["update"]
            for line in (run_dir / "log.jsonl").read_text("utf-8").splitlines()
        ]
        self.assertEqual(updates, [1, 2, 3])  # каждый update оценён ровно один раз

        # изменение identity-поля (learning_rate) при resume — отказ
        proc = subprocess.run(
            [
                sys.executable, str(ML_ROOT / "src" / "train.py"),
                "--config", str(self.cfg_path),
                "--data", str(self.data),
                "--out", str(self.out),
                "--device", "cpu",
                "--resume", str(run_dir / "last.pt"),
                "--grad-accum", "1",
            ],
            capture_output=True, text=True, cwd=ML_ROOT,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("resume отклонён", proc.stderr + proc.stdout)

    def test_resume_refuses_changed_dataset_and_dirty_run_dir(self):
        self._run("--tag", "smoke2")
        run_dir = self.out / "a_smoke2"

        # свежий запуск поверх существующего run-каталога — отказ
        proc = subprocess.run(
            [
                sys.executable, str(ML_ROOT / "src" / "train.py"),
                "--config", str(self.cfg_path),
                "--data", str(self.data),
                "--out", str(self.out),
                "--device", "cpu",
                "--tag", "smoke2",
            ],
            capture_output=True, text=True, cwd=ML_ROOT,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("уже содержит прогон", proc.stderr + proc.stdout)

        extra = self.data / "train" / "extra.png"
        from PIL import Image

        Image.new("RGB", (40, 40), (1, 2, 3)).save(extra)
        try:
            proc = subprocess.run(
                [
                    sys.executable, str(ML_ROOT / "src" / "train.py"),
                    "--config", str(self.cfg_path),
                    "--data", str(self.data),
                    "--out", str(self.out),
                    "--device", "cpu",
                    "--tag", "smoke2",
                    "--resume", str(run_dir / "last.pt"),
                ],
                capture_output=True, text=True, cwd=ML_ROOT,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("датасета изменился", proc.stderr + proc.stdout)
        finally:
            extra.unlink()


if __name__ == "__main__":
    unittest.main()
