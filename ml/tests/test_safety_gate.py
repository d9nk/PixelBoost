# Safety gate: формула весов (контракт с JS) и поведение демпфирования.
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import torch  # noqa: E402

from ops import SAFETY_FLOOR, apply_safety_gate, safety_weight  # noqa: E402

# та же таблица захардкожена в web/test/runtime-core.test.mjs — двусторонний контракт
REFERENCE = [
    (0.005, 0.001, 0.3),
    (0.03, 0.01, 0.33627865021116077),
    (0.5, 0.2, 1.0),
    (0.97, 0.25, 0.4814814814814815),
    (0.999, 0.3, 0.3),
    (0.5, 0.001, 0.3),
    (0.04, 0.02, 0.6319037270900816),
    (0.2, 0.15, 1.0),
]


class SafetyWeightTests(unittest.TestCase):
    def test_reference_vectors_match_js_contract(self):
        for mean_y, std_y, expected in REFERENCE:
            self.assertAlmostEqual(safety_weight(mean_y, std_y), expected, places=12)

    def test_weight_bounds(self):
        self.assertEqual(safety_weight(0.0, 0.0), SAFETY_FLOOR)
        self.assertEqual(safety_weight(1.0, 1.0), SAFETY_FLOOR)  # белый: bright-демпфер
        self.assertEqual(safety_weight(0.4, 0.2), 1.0)


class ApplySafetyGateTests(unittest.TestCase):
    def test_normal_frame_untouched_extreme_damped(self):
        params = torch.tensor([[2.5, 0.5, 2.0], [2.5, 0.5, 2.0]])
        normal = torch.rand(1, 3, 32, 32) * 0.6 + 0.2  # обычная статистика
        black = torch.full((1, 3, 32, 32), 0.003)      # почти чёрный
        thumbs = torch.cat([normal, black])
        gated = apply_safety_gate(params, thumbs)
        self.assertTrue(torch.allclose(gated[0], params[0], atol=1e-5))
        # экстремальный кадр сжат к identity: log-расстояние уменьшилось в w раз
        self.assertTrue(torch.all(gated[1].log().abs() < params[1].log().abs() * 0.35))
        self.assertTrue(torch.all(gated[1].log().abs() > 0))  # но не полное identity


if __name__ == "__main__":
    unittest.main()
