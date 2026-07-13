# Демо-примеры для web/demo/samples: деградированные фото разных форматов.
# Каждый пример портится фиксированным профилем (seed) — модель должна их чинить.
import json
import random
from pathlib import Path

import pillow_heif
import torch
from PIL import Image, ImageDraw

from degrade import _brightness, _contrast, _saturation

PROJECT = Path(__file__).resolve().parents[2]

pillow_heif.register_heif_opener()

SRC = PROJECT / "reference/pool_src"
OUT = PROJECT / "web/demo/samples"
OUT.mkdir(parents=True, exist_ok=True)

PROFILES = {
    # имя: (b, c, s) — множители ДЕГРАДАЦИИ (модель должна их скомпенсировать)
    "dark": (0.45, 0.85, 0.9),
    "flat": (1.0, 0.45, 0.75),
    "faded": (1.15, 0.7, 0.35),
    "overexposed": (1.7, 0.8, 0.85),
    "mixed": (0.6, 0.55, 0.5),
}


def to_tensor(img):
    t = torch.frombuffer(bytearray(img.tobytes()), dtype=torch.uint8)
    return t.reshape(img.height, img.width, 3).permute(2, 0, 1).float() / 255.0


def to_pil(x):
    return Image.fromarray((x.clamp(0, 1) * 255 + 0.5).to(torch.uint8).permute(1, 2, 0).numpy())


def degrade_fixed(img, profile, order_seed=0):
    b, c, s = PROFILES[profile]
    x = to_tensor(img)
    ops = [("b", b), ("c", c), ("s", s)]
    random.Random(order_seed).shuffle(ops)
    for kind, f in ops:
        x = {"b": _brightness, "c": _contrast, "s": _saturation}[kind](x, f)
    return to_pil(x.clamp(0, 1))


def main():
    files = []
    kodak = sorted(SRC.glob("kodim*.png"))
    picks = [
        (kodak[22], "dark", "jpg"),        # маяк
        (kodak[14], "flat", "jpg"),        # девушка
        (kodak[2], "faded", "jpg"),        # шляпы
        (kodak[20], "overexposed", "jpg"), # маяк 2
        (kodak[5], "mixed", "bmp"),        # лодка
    ]
    for i, (path, profile, ext) in enumerate(picks):
        img = Image.open(path).convert("RGB")
        deg = degrade_fixed(img, profile, order_seed=i)
        name = f"sample_{i+1}_{profile}.{ext}"
        if ext == "jpg":
            deg.save(OUT / name, quality=88)
        else:
            deg.save(OUT / name)
        files.append(name)

    # HEIC: тоже Kodak — набор редистрибутируем без ограничений,
    # в отличие от DIV2K (только academic research)
    img = Image.open(kodak[7]).convert("RGB")
    img.thumbnail((1800, 1800), Image.LANCZOS)
    deg = degrade_fixed(img, "dark", order_seed=7)
    deg.save(OUT / "sample_6_heic.heic", quality=80)
    files.append("sample_6_heic.heic")

    # PNG с альфой (скруглённые углы) — проверка сохранения прозрачности
    img = Image.open(kodak[9]).convert("RGB")
    img.thumbnail((1200, 1200), Image.LANCZOS)
    deg = degrade_fixed(img, "faded", order_seed=3).convert("RGBA")
    mask = Image.new("L", deg.size, 0)
    d = ImageDraw.Draw(mask)
    d.rounded_rectangle([0, 0, deg.width - 1, deg.height - 1], radius=80, fill=255)
    deg.putalpha(mask)
    deg.save(OUT / "sample_7_alpha.png")
    files.append("sample_7_alpha.png")

    (OUT / "manifest.json").write_text(json.dumps({"files": files}, indent=1))
    total = sum((OUT / f).stat().st_size for f in files)
    print(f"samples: {len(files)} files, {total/1024:.0f} KB")


if __name__ == "__main__":
    main()
