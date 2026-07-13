# Training dataset: loads preprocessed photos, degrades on the fly. Yields
# thumb (3,224,224; RANDOM resample kernel — robust to browser resamplers),
# x_deg / x_clean (3,256,256), mu0 (browser-identical mean luma), is_clean.
#
# Каждый сэмпл полностью детерминирован тройкой (seed, epoch, index): один и
# тот же вызов бит-в-бит повторяем и не зависит от числа DataLoader-воркеров.
import hashlib
import random
from pathlib import Path

import torch
from PIL import Image
from torch.utils.data import Dataset

from degrade import DegradeConfig, degrade
from ops import THUMB_SIZE

WORK = 256
RESAMPLERS = [Image.BOX, Image.BILINEAR, Image.BICUBIC]


def sample_seed(seed: int, epoch: int, index: int) -> int:
    # Stateless-семя сэмпла: стабильно между процессами и платформами
    digest = hashlib.blake2b(
        f"pixelboost:{seed}:{epoch}:{index}".encode("ascii"),
        digest_size=8,
    ).digest()
    return int.from_bytes(digest, "little")


def _to_tensor(img: Image.Image) -> torch.Tensor:
    t = torch.frombuffer(bytearray(img.tobytes()), dtype=torch.uint8)
    return t.reshape(img.height, img.width, 3).permute(2, 0, 1).float() / 255.0


def _from_tensor(x: torch.Tensor) -> Image.Image:
    arr = (x.clamp(0, 1) * 255.0 + 0.5).to(torch.uint8).permute(1, 2, 0).numpy()
    return Image.fromarray(arr)


class EnhanceDataset(Dataset):
    def __init__(self, root: str, train: bool = True, seed: int = 0, p_clean: float | None = None):
        self.files = sorted(Path(root).glob("*.jpg")) + sorted(Path(root).glob("*.png"))
        if not self.files:
            raise FileNotFoundError(f"no images under {root}")
        self.train = train
        self.cfg = DegradeConfig()
        if p_clean is not None:
            self.cfg.p_clean = p_clean
        self.seed = seed
        # эпоха в shared-памяти: set_epoch виден и persistent DataLoader-воркерам
        self._epoch = torch.zeros(1, dtype=torch.int64)
        self._epoch.share_memory_()

    def set_epoch(self, epoch: int):
        self._epoch[0] = int(epoch)

    @property
    def epoch(self) -> int:
        return int(self._epoch[0])

    def __len__(self):
        return len(self.files)

    def __getitem__(self, idx: int):
        # валидация зафиксирована на «эпохе 0» — метрики сравнимы между шагами
        epoch = self.epoch if self.train else 0
        rng = random.Random(sample_seed(self.seed, epoch, idx))
        with Image.open(self.files[idx]) as source:
            img = source.convert("RGB")

        if self.train and rng.random() < 0.5:
            # RandomResizedCrop-style: big crop, mild aspect jitter
            scale = rng.uniform(0.4, 1.0)
            ratio = rng.uniform(0.75, 1.333)
            w, h = img.size
            area = w * h * scale
            cw = min(w, int(round((area * ratio) ** 0.5)))
            ch = min(h, int(round((area / ratio) ** 0.5)))
            x0 = rng.randint(0, w - cw)
            y0 = rng.randint(0, h - ch)
            img = img.crop((x0, y0, x0 + cw, y0 + ch))
        if self.train and rng.random() < 0.5:
            img = img.transpose(Image.FLIP_LEFT_RIGHT)

        # Stretch to square working size — same aspect distortion as browser thumbs
        clean = _to_tensor(img.resize((WORK, WORK), Image.BOX))
        deg, is_clean = degrade(clean, self.cfg, rng)

        resampler = rng.choice(RESAMPLERS) if self.train else Image.BOX
        thumb = _to_tensor(
            _from_tensor(deg).resize((THUMB_SIZE, THUMB_SIZE), resampler)
        )
        # редукция в double: порядок многопоточных сложений f32 зависит от числа
        # потоков процесса и ломал бит-экзактность между DataLoader-воркерами
        luma = 0.299 * thumb[0] + 0.587 * thumb[1] + 0.114 * thumb[2]
        mu0 = luma.double().mean().to(torch.float32)

        return {
            "thumb": thumb,
            "x_deg": deg,
            "x_clean": clean,
            "mu0": mu0,
            "is_clean": torch.tensor(1.0 if is_clean else 0.0),
        }
