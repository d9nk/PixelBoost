// детерминированная area-average миниатюра 224×224 (без сохранения пропорций) + признаки; зеркало ops.py::compute_features / mean_luma

import type { RawImage, ThumbStats } from '../types';
import { LUMA_B, LUMA_G, LUMA_R } from './ops';

export const THUMB = 224;
const LUMA_BINS = 64;
const RGB_BINS = 32;
export const N_FEATURES = LUMA_BINS + 3 * RGB_BINS + 9; // 169

interface Spans {
  start: Int32Array; // первый исходный индекс для каждого целевого
  count: Int32Array;
  weight: Float32Array; // веса подряд, нормированные (сумма = 1 на целевой)
  maxCount: number;
}

// покрытие целевой ячейки tx исходными пикселями: [tx·S/T, (tx+1)·S/T)
function buildSpans(srcSize: number, dstSize: number): Spans {
  const start = new Int32Array(dstSize);
  const count = new Int32Array(dstSize);
  const weights: number[] = [];
  const scale = srcSize / dstSize;
  for (let t = 0; t < dstSize; t++) {
    const x0 = t * scale;
    const x1 = (t + 1) * scale;
    const i0 = Math.floor(x0);
    const i1 = Math.min(srcSize, Math.ceil(x1));
    start[t] = i0;
    count[t] = i1 - i0;
    const span = x1 - x0;
    for (let i = i0; i < i1; i++) {
      const w = Math.min(i + 1, x1) - Math.max(i, x0);
      weights.push(w / span);
    }
  }
  let off = 0;
  let maxCount = 0;
  for (let t = 0; t < dstSize; t++) {
    maxCount = Math.max(maxCount, count[t]);
    off += count[t];
  }
  return { start, count, weight: new Float32Array(weights), maxCount };
}

// размер промежуточного float-буфера ресайза: порядок проходов выбирается по меньшему
export function thumbnailIntermediateFloats(width: number, height: number, size = THUMB): number {
  return Math.min(height * size * 3, width * size * 3);
}

// RGBA uint8 (W×H) -> RGB float32 (224×224), значения [0..1]
export function makeThumb(img: RawImage, size = THUMB): Float32Array {
  // экстремально вытянутый портрет (1×15e6) при horizontal-first потребовал бы
  // гигабайтного tmp (H×size×3); для H>W порядок проходов меняется на обратный
  return img.height <= img.width ? thumbHorizontalFirst(img, size) : thumbVerticalFirst(img, size);
}

function thumbHorizontalFirst(img: RawImage, size: number): Float32Array {
  const { data, width: W, height: H } = img;
  const sx = buildSpans(W, size);
  const sy = buildSpans(H, size);

  // горизонтальный проход; tmp: H × size × 3
  const tmp = new Float32Array(H * size * 3);
  for (let y = 0; y < H; y++) {
    const rowOff = y * W * 4;
    const outOff = y * size * 3;
    let wOff = 0;
    for (let t = 0; t < size; t++) {
      let r = 0;
      let g = 0;
      let b = 0;
      const st = sx.start[t];
      const cn = sx.count[t];
      for (let k = 0; k < cn; k++) {
        const w = sx.weight[wOff + k];
        const i = rowOff + (st + k) * 4;
        r += data[i] * w;
        g += data[i + 1] * w;
        b += data[i + 2] * w;
      }
      wOff += cn;
      const o = outOff + t * 3;
      tmp[o] = r;
      tmp[o + 1] = g;
      tmp[o + 2] = b;
    }
  }

  // вертикальный проход + нормировка в [0..1]
  const out = new Float32Array(size * size * 3);
  const inv255 = 1 / 255;
  let wOff = 0;
  for (let t = 0; t < size; t++) {
    const st = sy.start[t];
    const cn = sy.count[t];
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < cn; k++) {
        const w = sy.weight[wOff + k];
        const i = ((st + k) * size + x) * 3;
        r += tmp[i] * w;
        g += tmp[i + 1] * w;
        b += tmp[i + 2] * w;
      }
      const o = (t * size + x) * 3;
      out[o] = r * inv255;
      out[o + 1] = g * inv255;
      out[o + 2] = b * inv255;
    }
    wOff += cn;
  }
  return out;
}

function thumbVerticalFirst(img: RawImage, size: number): Float32Array {
  const { data, width: W, height: H } = img;
  const sx = buildSpans(W, size);
  const sy = buildSpans(H, size);

  // вертикальный проход; tmp: size × W × 3
  const tmp = new Float32Array(size * W * 3);
  let wOffY = 0;
  for (let t = 0; t < size; t++) {
    const st = sy.start[t];
    const cn = sy.count[t];
    const outOff = t * W * 3;
    for (let x = 0; x < W; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < cn; k++) {
        const w = sy.weight[wOffY + k];
        const i = ((st + k) * W + x) * 4;
        r += data[i] * w;
        g += data[i + 1] * w;
        b += data[i + 2] * w;
      }
      const o = outOff + x * 3;
      tmp[o] = r;
      tmp[o + 1] = g;
      tmp[o + 2] = b;
    }
    wOffY += cn;
  }

  // горизонтальный проход + нормировка в [0..1]
  const out = new Float32Array(size * size * 3);
  const inv255 = 1 / 255;
  for (let y = 0; y < size; y++) {
    const rowOff = y * W * 3;
    let wOffX = 0;
    for (let t = 0; t < size; t++) {
      let r = 0;
      let g = 0;
      let b = 0;
      const st = sx.start[t];
      const cn = sx.count[t];
      for (let k = 0; k < cn; k++) {
        const w = sx.weight[wOffX + k];
        const i = rowOff + (st + k) * 3;
        r += tmp[i] * w;
        g += tmp[i + 1] * w;
        b += tmp[i + 2] * w;
      }
      wOffX += cn;
      const o = (y * size + t) * 3;
      out[o] = r * inv255;
      out[o + 1] = g * inv255;
      out[o + 2] = b * inv255;
    }
  }
  return out;
}

// признаки: luma-гистограмма(64) + R/G/B(по 32) + 9 скаляров; порядок фиксирован
export function computeFeatures(thumb: Float32Array): { features: Float32Array; mu0: number } {
  const n = thumb.length / 3;
  const f = new Float32Array(N_FEATURES);
  const OFF_R = LUMA_BINS;
  const OFF_G = LUMA_BINS + RGB_BINS;
  const OFF_B = LUMA_BINS + 2 * RGB_BINS;
  let sumY = 0;
  let sumY2 = 0;
  let sR = 0;
  let sG = 0;
  let sB = 0;
  let s2R = 0;
  let s2G = 0;
  let s2B = 0;
  let sSat = 0;
  for (let i = 0; i < thumb.length; i += 3) {
    const r = thumb[i];
    const g = thumb[i + 1];
    const b = thumb[i + 2];
    const y = LUMA_R * r + LUMA_G * g + LUMA_B * b;
    f[Math.min(LUMA_BINS - 1, (y * LUMA_BINS) | 0)] += 1;
    f[OFF_R + Math.min(RGB_BINS - 1, (r * RGB_BINS) | 0)] += 1;
    f[OFF_G + Math.min(RGB_BINS - 1, (g * RGB_BINS) | 0)] += 1;
    f[OFF_B + Math.min(RGB_BINS - 1, (b * RGB_BINS) | 0)] += 1;
    sumY += y;
    sumY2 += y * y;
    sR += r;
    sG += g;
    sB += b;
    s2R += r * r;
    s2G += g * g;
    s2B += b * b;
    const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
    const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
    sSat += mx - mn;
  }
  for (let i = 0; i < LUMA_BINS + 3 * RGB_BINS; i++) f[i] /= n;
  const S = LUMA_BINS + 3 * RGB_BINS;
  const meanY = sumY / n;
  const std = (s2: number, s1: number) =>
    Math.sqrt(Math.max(0, s2 / n - (s1 / n) * (s1 / n)));
  f[S] = meanY;
  f[S + 1] = std(sumY2, sumY);
  f[S + 2] = sR / n;
  f[S + 3] = sG / n;
  f[S + 4] = sB / n;
  f[S + 5] = std(s2R, sR);
  f[S + 6] = std(s2G, sG);
  f[S + 7] = std(s2B, sB);
  f[S + 8] = sSat / n;
  return { features: f, mu0: meanY };
}

export function thumbStats(img: RawImage): ThumbStats {
  const thumb = makeThumb(img);
  const { features, mu0 } = computeFeatures(thumb);
  return { thumb, features, mu0 };
}
