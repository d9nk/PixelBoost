# One-shot data preparation: unzip, quality-filter COCO, resize to 512px JPEG
# into ml/data/{train,val} (~4k/250 images); reference-pool originals are copied
# to reference/pool_src/. Deletes zips and raw extractions (20GB disk budget).
import shutil
import zipfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image

PROJECT = Path(__file__).resolve().parents[2]

ROOT = PROJECT / "ml/data"
DL = ROOT / "downloads"
RAW = ROOT / "raw"
REF_SRC = PROJECT / "reference/pool_src"

MAX_SIDE = 512
COCO_TRAIN_CAP = 3200
COCO_VAL_CAP = 160


def unzip_all():
    for name in ["DIV2K_train_HR.zip", "DIV2K_valid_HR.zip", "coco_val2017.zip"]:
        z = DL / name
        marker = RAW / f".{name}.done"
        if marker.exists():
            continue
        print(f"unzip {name} ...", flush=True)
        with zipfile.ZipFile(z) as f:
            f.extractall(RAW)
        marker.touch()


def quality_stats(path: Path):
    try:
        img = Image.open(path).convert("RGB")
    except Exception:
        return None
    w, h = img.size
    if min(w, h) < 400:
        return None
    small = img.resize((160, 160), Image.BOX)
    a = np.asarray(small, dtype=np.float32) / 255.0
    y = 0.299 * a[..., 0] + 0.587 * a[..., 1] + 0.114 * a[..., 2]
    mean_y, std_y = float(y.mean()), float(y.std())
    sat = float((a.max(-1) - a.min(-1)).mean())
    gy = np.abs(np.diff(y, axis=0)).mean() + np.abs(np.diff(y, axis=1)).mean()
    if not (0.18 <= mean_y <= 0.85):
        return None
    if std_y < 0.12 or sat < 0.04 or gy < 0.02:
        return None
    return path, gy


def resize_save(src: Path, dst: Path):
    img = Image.open(src).convert("RGB")
    w, h = img.size
    if max(w, h) > MAX_SIDE:
        if w >= h:
            img = img.resize((MAX_SIDE, max(1, round(h * MAX_SIDE / w))), Image.BOX)
        else:
            img = img.resize((max(1, round(w * MAX_SIDE / h)), MAX_SIDE), Image.BOX)
    img.save(dst, format="JPEG", quality=95)


def main():
    RAW.mkdir(exist_ok=True)
    (ROOT / "train").mkdir(exist_ok=True)
    (ROOT / "val").mkdir(exist_ok=True)
    REF_SRC.mkdir(parents=True, exist_ok=True)
    unzip_all()

    div2k_train = sorted((RAW / "DIV2K_train_HR").glob("*.png"))
    div2k_val = sorted((RAW / "DIV2K_valid_HR").glob("*.png"))
    coco_all = sorted((RAW / "val2017").glob("*.jpg"))
    print(f"raw: div2k {len(div2k_train)}/{len(div2k_val)}, coco {len(coco_all)}", flush=True)

    print("filtering coco ...", flush=True)
    with ProcessPoolExecutor(40) as ex:
        stats = [s for s in ex.map(quality_stats, coco_all, chunksize=32) if s]
    stats.sort(key=lambda t: -t[1])  # sharpest first
    coco_keep = [p for p, _ in stats[: COCO_TRAIN_CAP + COCO_VAL_CAP]]
    coco_val = coco_keep[::20][:COCO_VAL_CAP]
    coco_train = [p for p in coco_keep if p not in set(coco_val)][:COCO_TRAIN_CAP]
    print(f"coco kept: train {len(coco_train)} val {len(coco_val)}", flush=True)

    jobs = []
    for p in div2k_train:
        jobs.append((p, ROOT / "train" / f"div2k_{p.stem}.jpg"))
    for p in div2k_val[:88]:
        jobs.append((p, ROOT / "val" / f"div2k_{p.stem}.jpg"))
    for p in coco_train:
        jobs.append((p, ROOT / "train" / f"coco_{p.stem}.jpg"))
    for p in coco_val:
        jobs.append((p, ROOT / "val" / f"coco_{p.stem}.jpg"))
    print(f"resizing {len(jobs)} images ...", flush=True)
    with ProcessPoolExecutor(40) as ex:
        list(ex.map(resize_save, *zip(*jobs), chunksize=16))

    # Reference pool sources: full-res originals kept OUT of train/val
    for p in div2k_val[88:]:  # 12 held-out DIV2K valid originals
        shutil.copy(p, REF_SRC / f"div2k_{p.name}")
    # material for the 15MP collage (also in train; used only for perf timing)
    for p in div2k_train[:6]:
        shutil.copy(p, REF_SRC / f"collage_{p.name}")
    for p in sorted((DL / "kodak").glob("*.png")):
        shutil.copy(p, REF_SRC / p.name)

    n_train = len(list((ROOT / "train").glob("*.jpg")))
    n_val = len(list((ROOT / "val").glob("*.jpg")))
    print(f"DONE train={n_train} val={n_val} ref_src={len(list(REF_SRC.iterdir()))}", flush=True)

    shutil.rmtree(RAW)
    for z in DL.glob("*.zip"):
        z.unlink()
    print("cleaned raw + zips", flush=True)


if __name__ == "__main__":
    main()
