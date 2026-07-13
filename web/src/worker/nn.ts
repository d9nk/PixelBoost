// инференс CNN без внешних библиотек; модель: model.json + model.bin (fp16 LE, см. export_weights.py); раскладки: изображения HWC, conv-веса HWIO, dense/pw — IO

interface ConvSpec { op: 'conv'; cin: number; cout: number; k: number; s: number; w: number; b: number }
interface DwSpec { op: 'dw'; c: number; k: number; s: number; w: number; b: number }
interface PwSpec { op: 'pw'; cin: number; cout: number; w: number; b: number }
interface DenseSpec { op: 'dense'; cin: number; cout: number; w: number; b: number; act?: string }
type CnnLayer = ConvSpec | DwSpec | PwSpec;

export interface ModelManifest {
  format: string;
  arch: string;
  thumb: number;
  paramLogRange: number;
  luma: [number, number, number];
  hist: { lumaBins: number; rgbBins: number; nFeatures: number };
  dtype: string;
  cnn: CnnLayer[];
  histMlp: DenseSpec[];
  fuse: DenseSpec[];
  head: DenseSpec[];
  totalFloats: number;
}

// fp16 -> fp32 (Float16Array ещё не во всех браузерах)
export function decodeF16(u16: Uint16Array): Float32Array {
  const out = new Float32Array(u16.length);
  const buf = new ArrayBuffer(4);
  const dv = new DataView(buf);
  for (let i = 0; i < u16.length; i++) {
    const h = u16[i];
    const sign = (h & 0x8000) << 16;
    const exp = (h & 0x7c00) >> 10;
    const frac = h & 0x03ff;
    let bits: number;
    if (exp === 0) {
      if (frac === 0) {
        bits = sign;
      } else {
        // субнормали: value = frac * 2^-24
        let e = 127 - 15 - 10;
        let f = frac;
        while ((f & 0x400) === 0) {
          f <<= 1;
          e--;
        }
        bits = sign | ((e + 10 + 1) << 23) | ((f & 0x3ff) << 13);
      }
    } else if (exp === 0x1f) {
      bits = sign | 0x7f800000 | (frac << 13);
    } else {
      bits = sign | ((exp - 15 + 127) << 23) | (frac << 13);
    }
    dv.setUint32(0, bits >>> 0);
    out[i] = dv.getFloat32(0);
  }
  return out;
}

export class NNModel {
  private w: Float32Array;
  readonly m: ModelManifest;

  constructor(manifest: ModelManifest, bin: ArrayBuffer) {
    if (manifest.format !== 'pixelboost-v1') {
      throw new Error(`Unsupported model format: ${manifest.format}`);
    }
    // защита от дрейфа контракта: рантайм захардкожен под эти константы
    if (
      manifest.thumb !== 224 ||
      Math.abs(manifest.paramLogRange - Math.log(3)) > 1e-9 ||
      manifest.hist.lumaBins !== 64 ||
      manifest.hist.rgbBins !== 32 ||
      Math.abs(manifest.luma[0] - 0.299) > 1e-9
    ) {
      throw new Error('model.json несовместим с константами рантайма — пересоберите');
    }
    this.m = manifest;
    this.w = decodeF16(new Uint16Array(bin));
    if (this.w.length !== manifest.totalFloats) {
      throw new Error(`model.bin size mismatch: ${this.w.length} != ${manifest.totalFloats}`);
    }
  }

  // thumb: RGB float32 HWC (thumb×thumb×3, [0..1]); features: (nFeatures)
  predictRaw(thumb: Float32Array, features: Float32Array): Float32Array {
    const w = this.w;
    let x = thumb;
    let H = this.m.thumb;
    let W = this.m.thumb;
    let C = 3;

    for (const L of this.m.cnn) {
      if (L.op === 'conv' || L.op === 'dw') {
        const k = L.k;
        const s = L.s;
        const p = k >> 1;
        const OH = Math.floor((H + 2 * p - k) / s) + 1;
        const OW = Math.floor((W + 2 * p - k) / s) + 1;
        const Cout = L.op === 'conv' ? L.cout : L.c;
        const Cin = L.op === 'conv' ? L.cin : L.c;
        const out = new Float32Array(OH * OW * Cout);
        const wOffBase = L.w;
        const bOff = L.b;
        if (L.op === 'conv') {
          const acc = new Float32Array(Cout);
          for (let oy = 0; oy < OH; oy++) {
            const iy0 = oy * s - p;
            for (let ox = 0; ox < OW; ox++) {
              const ix0 = ox * s - p;
              for (let co = 0; co < Cout; co++) acc[co] = w[bOff + co];
              for (let ky = 0; ky < k; ky++) {
                const y = iy0 + ky;
                if (y < 0 || y >= H) continue;
                for (let kx = 0; kx < k; kx++) {
                  const xx = ix0 + kx;
                  if (xx < 0 || xx >= W) continue;
                  const inOff = (y * W + xx) * Cin;
                  const wRow = wOffBase + (ky * k + kx) * Cin * Cout;
                  for (let ci = 0; ci < Cin; ci++) {
                    const v = x[inOff + ci];
                    if (v === 0) continue;
                    const wr = wRow + ci * Cout;
                    for (let co = 0; co < Cout; co++) acc[co] += v * w[wr + co];
                  }
                }
              }
              const o = (oy * OW + ox) * Cout;
              for (let co = 0; co < Cout; co++) out[o + co] = acc[co] > 0 ? acc[co] : 0;
            }
          }
        } else {
          for (let oy = 0; oy < OH; oy++) {
            const iy0 = oy * s - p;
            for (let ox = 0; ox < OW; ox++) {
              const ix0 = ox * s - p;
              const o = (oy * OW + ox) * C;
              for (let c = 0; c < C; c++) out[o + c] = w[bOff + c];
              for (let ky = 0; ky < k; ky++) {
                const y = iy0 + ky;
                if (y < 0 || y >= H) continue;
                for (let kx = 0; kx < k; kx++) {
                  const xx = ix0 + kx;
                  if (xx < 0 || xx >= W) continue;
                  const inOff = (y * W + xx) * C;
                  const wr = wOffBase + (ky * k + kx) * C;
                  for (let c = 0; c < C; c++) out[o + c] += x[inOff + c] * w[wr + c];
                }
              }
              for (let c = 0; c < C; c++) if (out[o + c] < 0) out[o + c] = 0;
            }
          }
        }
        x = out;
        H = OH;
        W = OW;
        C = Cout;
      } else {
        // pointwise 1x1
        const Cout = L.cout;
        const Cin = L.cin;
        const out = new Float32Array(H * W * Cout);
        const wOffBase = L.w;
        const bOff = L.b;
        const npx = H * W;
        for (let i = 0; i < npx; i++) {
          const inOff = i * Cin;
          const o = i * Cout;
          for (let co = 0; co < Cout; co++) out[o + co] = w[bOff + co];
          for (let ci = 0; ci < Cin; ci++) {
            const v = x[inOff + ci];
            if (v === 0) continue;
            const wr = wOffBase + ci * Cout;
            for (let co = 0; co < Cout; co++) out[o + co] += v * w[wr + co];
          }
          for (let co = 0; co < Cout; co++) if (out[o + co] < 0) out[o + co] = 0;
        }
        x = out;
        C = Cout;
      }
    }

    const dense = (v: Float32Array, L: DenseSpec): Float32Array => {
      const out = new Float32Array(L.cout);
      for (let co = 0; co < L.cout; co++) out[co] = w[L.b + co];
      for (let ci = 0; ci < L.cin; ci++) {
        const s = v[ci];
        if (s === 0) continue;
        const wr = L.w + ci * L.cout;
        for (let co = 0; co < L.cout; co++) out[co] += s * w[wr + co];
      }
      if ((L.act ?? 'relu') === 'relu') {
        for (let co = 0; co < L.cout; co++) if (out[co] < 0) out[co] = 0;
      }
      return out;
    };

    let h = features;
    for (const L of this.m.histMlp) h = dense(h, L);

    let v: Float32Array;
    if (this.m.cnn.length > 0) {
      // GlobalAvgMax: [avg(C), max(C)] + hist-ветка
      const npx = H * W;
      const pooled = new Float32Array(2 * C + h.length);
      for (let c = 0; c < C; c++) {
        let sum = 0;
        let mx = -Infinity;
        for (let i = c; i < npx * C; i += C) {
          const val = x[i];
          sum += val;
          if (val > mx) mx = val;
        }
        pooled[c] = sum / npx;
        pooled[C + c] = mx;
      }
      pooled.set(h, 2 * C);
      v = pooled;
    } else {
      v = h;
    }
    for (const L of this.m.fuse) v = dense(v, L);
    for (const L of this.m.head) v = dense(v, L);
    return v;
  }
}
