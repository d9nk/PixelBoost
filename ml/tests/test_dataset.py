# Детерминизм обучающих сэмплов: (seed, epoch, index) полностью задают сэмпл,
# число DataLoader-воркеров не влияет на данные.
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import torch  # noqa: E402
from PIL import Image  # noqa: E402
from torch.utils.data import DataLoader  # noqa: E402

from dataset import EnhanceDataset, sample_seed  # noqa: E402

SAMPLE_KEYS = ("thumb", "x_deg", "x_clean", "mu0", "is_clean")


def _make_images(root: Path, count: int) -> None:
    for i in range(count):
        img = Image.new("RGB", (48, 40))
        px = img.load()
        for y in range(40):
            for x in range(48):
                px[x, y] = ((x * 5 + i * 40) % 256, (y * 6 + i * 20) % 256, (x * y + i) % 256)
        img.save(root / f"img_{i}.png")


class DatasetDeterminismTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls._tmp.name)
        _make_images(cls.root, 3)

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def test_sample_seed_is_stable_and_distinct(self):
        self.assertEqual(sample_seed(17, 4, 0), sample_seed(17, 4, 0))
        self.assertNotEqual(sample_seed(17, 4, 0), sample_seed(17, 4, 1))
        self.assertNotEqual(sample_seed(17, 4, 0), sample_seed(17, 5, 0))
        self.assertNotEqual(sample_seed(17, 4, 0), sample_seed(18, 4, 0))

    def test_same_seed_epoch_index_is_bit_exact(self):
        ds = EnhanceDataset(str(self.root), train=True, seed=17)
        ds.set_epoch(4)
        first = ds[0]
        second = ds[0]
        for key in SAMPLE_KEYS:
            self.assertTrue(torch.equal(first[key], second[key]), key)

    def test_epoch_changes_training_sample(self):
        ds = EnhanceDataset(str(self.root), train=True, seed=17)
        ds.set_epoch(4)
        first = ds[0]["x_deg"]
        ds.set_epoch(5)
        second = ds[0]["x_deg"]
        self.assertFalse(torch.equal(first, second))

    def test_seed_changes_training_sample(self):
        a = EnhanceDataset(str(self.root), train=True, seed=17)
        b = EnhanceDataset(str(self.root), train=True, seed=18)
        self.assertFalse(torch.equal(a[0]["x_deg"], b[0]["x_deg"]))

    def test_validation_ignores_epoch(self):
        ds = EnhanceDataset(str(self.root), train=False, seed=7)
        first = ds[1]["x_deg"]
        ds.set_epoch(9)
        second = ds[1]["x_deg"]
        self.assertTrue(torch.equal(first, second))

    def test_worker_count_does_not_change_data(self):
        def batch_with(workers: int):
            ds = EnhanceDataset(str(self.root), train=True, seed=17)
            ds.set_epoch(2)
            dl = DataLoader(ds, batch_size=3, shuffle=False, num_workers=workers)
            return next(iter(dl))

        base = batch_with(0)
        parallel = batch_with(2)
        for key in SAMPLE_KEYS:
            self.assertTrue(torch.equal(base[key], parallel[key]), key)

    def test_epoch_reaches_persistent_workers(self):
        ds = EnhanceDataset(str(self.root), train=True, seed=17)
        dl = DataLoader(ds, batch_size=3, shuffle=False, num_workers=2, persistent_workers=True)
        ds.set_epoch(1)
        first = next(iter(dl))
        ds.set_epoch(2)
        second = next(iter(dl))  # те же воркеры (persistent), но новая эпоха видна
        self.assertFalse(torch.equal(first["x_deg"], second["x_deg"]))


if __name__ == "__main__":
    unittest.main()
