# SHA-256 файлов, инвентаризация датасета и снимок окружения.
#
# Инвентаризация зависит только от относительных путей и содержимого файлов
# (mtime/порядок обхода не влияют); скрытые файлы (.DS_Store и т.п.) пропускаются.
from __future__ import annotations

import hashlib
import platform
import sys
from pathlib import Path
from typing import Any


def sha256_file(path: str | Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def dataset_inventory(root: str | Path, only: tuple[str, ...] | None = None) -> dict[str, Any]:
    # Подкаталоги первого уровня → число файлов; sha256 — сводный контент-хеш.
    # only: ограничить подкаталогами первого уровня (например, ("train", "val") —
    # downloads и кэши не входят в отпечаток обучающих данных).
    root = Path(root)
    entries: list[tuple[str, str]] = []
    counts: dict[str, int] = {}
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.name.startswith("."):
            continue
        rel = path.relative_to(root)
        top = rel.parts[0] if len(rel.parts) > 1 else "."
        if only is not None and top not in only:
            continue
        entries.append((rel.as_posix(), sha256_file(path)))
        counts[top] = counts.get(top, 0) + 1
    combined = hashlib.sha256()
    for rel, digest in sorted(entries):
        combined.update(f"{rel}\t{digest}\n".encode("utf-8"))
    return {"sha256": combined.hexdigest(), "counts": counts, "files": len(entries)}


def _package_version(name: str) -> str | None:
    try:
        from importlib.metadata import version

        return version(name)
    except Exception:
        return None


def environment_snapshot() -> dict[str, Any]:
    packages = {
        name: version
        for name in ("torch", "numpy", "pillow")
        if (version := _package_version(name)) is not None
    }
    snapshot: dict[str, Any] = {
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "machine": platform.machine(),
        "packages": packages,
    }
    try:
        import torch

        snapshot["torch_cuda"] = torch.version.cuda
        snapshot["cuda_available"] = torch.cuda.is_available()
        if torch.cuda.is_available():
            snapshot["gpu"] = torch.cuda.get_device_name(0)
    except ImportError:
        snapshot["torch_cuda"] = None
        snapshot["cuda_available"] = False
    return snapshot
