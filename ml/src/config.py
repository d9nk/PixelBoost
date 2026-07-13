# Строгая иммутабельная конфигурация обучения.
#
# Неизвестные ключи, неверные типы (включая bool на месте int) и значения вне
# диапазона — ValueError с именем поля. Разрешённая форма запуска фиксируется в
# run_dir/config.json до создания датасетов и CUDA-состояния (см. train.py).
from __future__ import annotations

import dataclasses
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping

ARCHS = ("a", "b", "c")
LOSSES = ("abs", "rel")
AMP_MODES = ("off", "bf16")
_TAG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")


@dataclass(frozen=True)
class TrainConfig:
    arch: str = "c"
    loss: str = "rel"
    steps: int = 9000
    batch_size: int = 96
    grad_accum: int = 3  # 96 × 3 = исторический глобальный батч 288 на одной GPU
    learning_rate: float = 3e-4
    weight_decay: float = 1e-4
    warmup_steps: int = 300
    eval_every: int = 500
    workers: int = 8
    seed: int = 42
    amp: str = "bf16"
    deterministic: bool = True
    prior: float = 0.02
    p_clean: float = 0.10
    # вес хрома-члена лосса; у исторического final2 значение не записано —
    # новые прогоны обязаны задавать его явно в конфиге
    chroma: float = 0.0
    tag: str = "run"
    resume: str | None = None
    init_from: str | None = None

    @classmethod
    def from_mapping(cls, mapping: Mapping[str, Any]) -> "TrainConfig":
        known = {f.name for f in dataclasses.fields(cls)}
        unknown = sorted(set(mapping) - known)
        if unknown:
            raise ValueError(f"unknown config keys: {', '.join(unknown)}")
        cfg = cls(**{k: v for k, v in mapping.items() if k in known})
        cfg._validate()
        return cfg

    def _validate(self) -> None:
        def fail(field: str, why: str) -> None:
            raise ValueError(f"config field {field!r}: {why}")

        def require_int(field: str, value: Any, minimum: int) -> None:
            if isinstance(value, bool) or not isinstance(value, int):
                fail(field, f"ожидается целое число, получено {value!r}")
            if value < minimum:
                fail(field, f"минимум {minimum}, получено {value}")

        def require_float(
            field: str,
            value: Any,
            *,
            gt: float | None = None,
            ge: float | None = None,
            lt: float | None = None,
        ) -> None:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                fail(field, f"ожидается число, получено {value!r}")
            v = float(value)
            if v != v or v in (float("inf"), float("-inf")):
                fail(field, "значение должно быть конечным")
            if gt is not None and not v > gt:
                fail(field, f"должно быть > {gt}")
            if ge is not None and not v >= ge:
                fail(field, f"должно быть >= {ge}")
            if lt is not None and not v < lt:
                fail(field, f"должно быть < {lt}")

        if self.arch not in ARCHS:
            fail("arch", f"допустимо {ARCHS}, получено {self.arch!r}")
        if self.loss not in LOSSES:
            fail("loss", f"допустимо {LOSSES}, получено {self.loss!r}")
        if self.amp not in AMP_MODES:
            fail("amp", f"допустимо {AMP_MODES}, получено {self.amp!r}")
        require_int("steps", self.steps, 1)
        require_int("batch_size", self.batch_size, 1)
        require_int("grad_accum", self.grad_accum, 1)
        require_int("warmup_steps", self.warmup_steps, 0)
        require_int("eval_every", self.eval_every, 1)
        require_int("workers", self.workers, 0)
        require_int("seed", self.seed, 0)
        require_float("learning_rate", self.learning_rate, gt=0.0)
        require_float("weight_decay", self.weight_decay, ge=0.0)
        require_float("prior", self.prior, gt=0.0)
        require_float("p_clean", self.p_clean, ge=0.0, lt=1.0)
        require_float("chroma", self.chroma, ge=0.0)
        if not isinstance(self.deterministic, bool):
            fail("deterministic", f"ожидается bool, получено {self.deterministic!r}")
        if not isinstance(self.tag, str) or not _TAG_RE.match(self.tag):
            fail("tag", f"имя запуска должно совпадать с {_TAG_RE.pattern}")
        for field in ("resume", "init_from"):
            value = getattr(self, field)
            if value is not None and (not isinstance(value, str) or not value):
                fail(field, "ожидается непустая строка-путь или null")
        if self.resume is not None and self.init_from is not None:
            raise ValueError(
                "config: resume и init_from взаимоисключающие — "
                "resume продолжает тот же run, init_from начинает новую линию от весов"
            )

    def to_json(self) -> str:
        return json.dumps(dataclasses.asdict(self), ensure_ascii=False, indent=2, sort_keys=True)


def load_train_config(path: str | Path, cli_overrides: Mapping[str, Any] | None = None) -> TrainConfig:
    # JSON-файл + переопределения CLI (только известные поля; None игнорируется)
    raw = json.loads(Path(path).read_text("utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"config {path}: ожидается JSON-объект")
    merged: dict[str, Any] = dict(raw)
    for key, value in (cli_overrides or {}).items():
        if value is not None:
            merged[key] = value
    return TrainConfig.from_mapping(merged)
