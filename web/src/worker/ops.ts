// зеркало ml/src/ops.py: менять только синхронно с Python-версией и перепрогоном тестов паритета

import type { EnhanceParams } from '../types';

export const LUMA_R = 0.299;
export const LUMA_G = 0.587;
export const LUMA_B = 0.114;
export const PARAM_LOG_RANGE = Math.log(3.0);

// сырой выход сети t -> параметры exp(tanh(t)·ln3) ∈ [1/3, 3]
export function rawToParams(t: Float32Array | number[]): EnhanceParams {
  const map = (v: number) => Math.exp(Math.tanh(v) * PARAM_LOG_RANGE);
  return { brightness: map(t[0]), contrast: map(t[1]), saturation: map(t[2]) };
}

// сила коррекции: масштабирование в лог-пространстве (p^strength)
export function scaleParams(p: EnhanceParams, strength: number): EnhanceParams {
  if (strength === 1) return p;
  const s = Number.isFinite(strength) ? Math.max(0, Math.min(2, strength)) : 1;
  return {
    brightness: Math.pow(p.brightness, s),
    contrast: Math.pow(p.contrast, s),
    saturation: Math.pow(p.saturation, s),
  };
}

// ---- safety gate: демпфирование коррекции на экстремальных кадрах ----------
// Почти чёрные/белые и бесструктурные миниатюры почти не несут сигнала для сети —
// предсказанные там множители недостоверны. Вес w∈[floor,1] сжимает параметры к
// identity: p' = p^w. Пороги подобраны на отдельном наборе экстремальных кадров;
// формулы зеркалят ml/src/ops.py.

const SAFETY_DARK_LO = 0.015;
const SAFETY_DARK_HI = 0.06;
const SAFETY_BRIGHT_LO = 0.94;
const SAFETY_BRIGHT_HI = 0.985;
const SAFETY_FLAT_LO = 0.006;
const SAFETY_FLAT_HI = 0.035;
const SAFETY_FLOOR = 0.3;

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

// вес демпфирования по meanY/stdY миниатюры; 1 — обычный кадр, floor — экстремальный
export function safetyWeight(meanY: number, stdY: number): number {
  const wDark = smoothstep(SAFETY_DARK_LO, SAFETY_DARK_HI, meanY);
  const wBright = 1 - smoothstep(SAFETY_BRIGHT_LO, SAFETY_BRIGHT_HI, meanY);
  const wTexture = smoothstep(SAFETY_FLAT_LO, SAFETY_FLAT_HI, stdY);
  const w = Math.min(wDark, wBright, wTexture);
  return SAFETY_FLOOR + (1 - SAFETY_FLOOR) * w;
}

// аффинные коэффициенты стадий яркость+контраст: v' = A·v + B (на канал одинаково)
export function affineCoeffs(p: EnhanceParams, mu0: number): { A: number; B: number; mu: number } {
  const mu = Math.min(1, Math.max(0, mu0 * p.brightness));
  return { A: p.contrast * p.brightness, B: mu * (1 - p.contrast), mu };
}

// применение коррекции к фрагменту RGBA-буфера in-place; [startPx, endPx) — индексы пикселей, альфа не меняется.
// семантика идентична apply_enhancement(): y1=b·x; y2=mu+c·(y1−mu), mu=clamp(b·mu0); y3=Y+s·(y2−Y); clamp;
// все вычисления во float, квантование один раз на выходе
export function applyChunk(
  data: Uint8ClampedArray,
  startPx: number,
  endPx: number,
  p: EnhanceParams,
  mu0: number,
): void {
  const { A, B } = affineCoeffs(p, mu0);
  const s = p.saturation;
  const inv = 1 / 255;
  for (let i = startPx * 4, e = endPx * 4; i < e; i += 4) {
    const r = data[i] * inv * A + B;
    const g = data[i + 1] * inv * A + B;
    const b = data[i + 2] * inv * A + B;
    const y = LUMA_R * r + LUMA_G * g + LUMA_B * b;
    // Uint8ClampedArray сам ограничивает [0,255] и округляет к ближайшему
    data[i] = (y + s * (r - y)) * 255;
    data[i + 1] = (y + s * (g - y)) * 255;
    data[i + 2] = (y + s * (b - y)) * 255;
  }
}

// точная float-версия для тестов паритета (без квантования)
export function applyFloat(
  rgb: Float32Array,
  p: EnhanceParams,
  mu0: number,
): Float32Array {
  const { A, B } = affineCoeffs(p, mu0);
  const s = p.saturation;
  const out = new Float32Array(rgb.length);
  for (let i = 0; i < rgb.length; i += 3) {
    const r = rgb[i] * A + B;
    const g = rgb[i + 1] * A + B;
    const b = rgb[i + 2] * A + B;
    const y = LUMA_R * r + LUMA_G * g + LUMA_B * b;
    out[i] = Math.min(1, Math.max(0, y + s * (r - y)));
    out[i + 1] = Math.min(1, Math.max(0, y + s * (g - y)));
    out[i + 2] = Math.min(1, Math.max(0, y + s * (b - y)));
  }
  return out;
}
