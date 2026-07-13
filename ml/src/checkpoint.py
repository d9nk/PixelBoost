# Полные чекпойнты с атомарной записью и точным resume.
#
# Схема v2: модель, optimizer, счётчик updates/epoch, лучшие метрики, конфиг,
# состояния RNG, хеши данных/родителя и снимок окружения. Запись — во временный
# файл с fsync и os.replace: оборванный процесс не оставляет битого last.pt.
# Состояния RNG хранятся как builtins/тензоры, поэтому загрузка идёт со строгим
# weights_only=True (unpickle произвольных объектов запрещён).
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import numpy as np
import torch

SCHEMA_VERSION = 2

REQUIRED_FIELDS = (
    "schema_version",
    "arch",
    "state",
    "optimizer",
    "update",
    "epoch",
    "best_metrics",
    "config",
    "rng_state",
    "data_manifest_sha256",
    "parent_checkpoint_sha256",
    "environment",
)


def _python_state_to_builtins(state: Any) -> list[Any]:
    # random.getstate(): (int, tuple[int, ...], float|None) → JSON-подобные builtins
    version, internal, gauss = state
    return [version, list(internal), gauss]


def _python_state_from_builtins(data: Any) -> tuple[Any, ...]:
    version, internal, gauss = data
    return (version, tuple(internal), gauss)


def collect_rng_state() -> dict[str, Any]:
    import random

    np_state = np.random.get_state()
    state: dict[str, Any] = {
        "python": _python_state_to_builtins(random.getstate()),
        # ndarray → list: чекпойнт остаётся weights_only-совместимым
        "numpy": [np_state[0], np_state[1].tolist(), int(np_state[2]), int(np_state[3]), float(np_state[4])],
        "torch_cpu": torch.get_rng_state(),
    }
    if torch.cuda.is_available():
        state["torch_cuda"] = torch.cuda.get_rng_state_all()
    return state


def restore_rng_state(state: dict[str, Any]) -> None:
    import random

    random.setstate(_python_state_from_builtins(state["python"]))
    name, keys, pos, has_gauss, cached = state["numpy"]
    np.random.set_state((name, np.array(keys, dtype=np.uint32), pos, has_gauss, cached))
    torch.set_rng_state(state["torch_cpu"])
    if torch.cuda.is_available() and "torch_cuda" in state:
        torch.cuda.set_rng_state_all(state["torch_cuda"])


def save_checkpoint(path: str | Path, payload: dict[str, Any]) -> None:
    missing = [field for field in REQUIRED_FIELDS if field not in payload]
    if missing:
        raise ValueError(f"checkpoint payload не содержит: {', '.join(missing)}")
    if payload["schema_version"] != SCHEMA_VERSION:
        raise ValueError(
            f"checkpoint schema_version={payload['schema_version']}, ожидается {SCHEMA_VERSION}"
        )
    path = Path(path)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "wb") as fh:
        torch.save(payload, fh)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)


def load_checkpoint(path: str | Path) -> dict[str, Any]:
    # weights_only=True: чекпойнт содержит только тензоры и builtins
    payload = torch.load(path, map_location="cpu", weights_only=True)
    if not isinstance(payload, dict):
        raise ValueError(f"{path}: чекпойнт не является словарём")
    version = payload.get("schema_version")
    if version != SCHEMA_VERSION:
        raise ValueError(
            f"{path}: schema_version={version!r}, поддерживается только {SCHEMA_VERSION}; "
            "старые чекпойнты подключайте через --init-from (только веса)"
        )
    missing = [field for field in REQUIRED_FIELDS if field not in payload]
    if missing:
        raise ValueError(f"{path}: отсутствуют поля {', '.join(missing)}")
    return payload


def load_legacy_weights(path: str | Path) -> dict[str, Any]:
    # Старый формат {arch, state, metrics}: только веса для --init-from.
    # Исторические файлы писались до schema v2 и содержат лишь тензоры/словари,
    # поэтому строгий weights_only применим и к ним.
    payload = torch.load(path, map_location="cpu", weights_only=True)
    if not isinstance(payload, dict) or "state" not in payload:
        raise ValueError(f"{path}: не похоже на чекпойнт PixelBoost (нет поля state)")
    return payload
