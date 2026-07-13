# Экспорт весов: корректный манифест и работа с обоими форматами чекпойнтов.
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import torch  # noqa: E402

from checkpoint import SCHEMA_VERSION, collect_rng_state, save_checkpoint  # noqa: E402
from model import build_model  # noqa: E402

ML_ROOT = Path(__file__).resolve().parents[1]

MANIFEST_KEYS = {
    "format", "arch", "thumb", "paramLogRange", "luma", "hist",
    "dtype", "cnn", "histMlp", "fuse", "head", "totalFloats",
}


def _save_v2(path: Path) -> None:
    model = build_model("a")
    save_checkpoint(
        path,
        {
            "schema_version": SCHEMA_VERSION,
            "arch": "a",
            "state": model.state_dict(),
            "optimizer": {"state": {}, "param_groups": []},
            "update": 3,
            "epoch": 0,
            "best_metrics": {},
            "metrics": {},
            "config": {"arch": "a", "seed": 42},
            "rng_state": collect_rng_state(),
            "data_manifest_sha256": "e" * 64,
            "parent_checkpoint_sha256": None,
            "environment": {"python": "3.12"},
        },
    )


def _run_export(ckpt: Path, out: Path):
    return subprocess.run(
        [
            sys.executable,
            str(ML_ROOT / "src" / "export_weights.py"),
            "--ckpt", str(ckpt),
            "--out", str(out),
        ],
        capture_output=True,
        text=True,
        cwd=ML_ROOT,
    )


class ExportManifestTests(unittest.TestCase):
    def test_v2_checkpoint_exports_architecture_manifest(self):
        with tempfile.TemporaryDirectory() as tmp:
            ckpt = Path(tmp) / "best.pt"
            out = Path(tmp) / "exported"
            _save_v2(ckpt)
            proc = _run_export(ckpt, out)
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            manifest = json.loads((out / "model.json").read_text("utf-8"))
            self.assertEqual(set(manifest), MANIFEST_KEYS)
            self.assertEqual(manifest["format"], "pixelboost-v1")
            bin_size = (out / "model.bin").stat().st_size
            self.assertEqual(bin_size, manifest["totalFloats"] * 2)  # fp16

    def test_legacy_checkpoint_exports_too(self):
        with tempfile.TemporaryDirectory() as tmp:
            ckpt = Path(tmp) / "legacy.pt"
            out = Path(tmp) / "exported"
            model = build_model("a")
            torch.save({"arch": "a", "state": model.state_dict()}, ckpt)
            proc = _run_export(ckpt, out)
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            manifest = json.loads((out / "model.json").read_text("utf-8"))
            self.assertEqual(set(manifest), MANIFEST_KEYS)
            self.assertTrue((out / "fixtures.bin").exists())
            self.assertTrue((out / "fixtures.json").exists())


if __name__ == "__main__":
    unittest.main()
