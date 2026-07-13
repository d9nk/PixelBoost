// паритет PyTorch ↔ JS; фикстуры создаёт ml/src/export_weights.py; запуск: node --test test/parity.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  NNModel,
  applyChunk,
  applyFloat,
  computeFeatures,
  makeThumb,
  rawToParams,
} from '../build/core-node.mjs';

const EXPORTED = fileURLToPath(new URL('../../ml/exported', import.meta.url));
const manifest = JSON.parse(readFileSync(`${EXPORTED}/model.json`, 'utf8'));
const bin = readFileSync(`${EXPORTED}/model.bin`);
const fxIdx = JSON.parse(readFileSync(`${EXPORTED}/fixtures.json`, 'utf8'));
const fxBin = readFileSync(`${EXPORTED}/fixtures.bin`);
const fxFloats = new Float32Array(fxBin.buffer, fxBin.byteOffset, fxBin.byteLength / 4);

function tensor(name) {
  const { off, shape } = fxIdx[name];
  const n = shape.reduce((a, b) => a * b, 1);
  return { data: fxFloats.subarray(off, off + n), shape };
}

// CHW (torch) -> HWC (наш рантайм)
function chwToHwc(chw, C, H, W) {
  const out = new Float32Array(C * H * W);
  for (let c = 0; c < C; c++) {
    for (let i = 0; i < H * W; i++) out[i * C + c] = chw[c * H * W + i];
  }
  return out;
}

const model = new NNModel(manifest, bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));
const thumbs = tensor('thumbs');
const feats = tensor('feats');
const rawOut = tensor('rawOut');
const paramsFx = tensor('params');
const mu0Fx = tensor('mu0');
const [N, C, H, W] = thumbs.shape;

test('манифест согласован с весами, копия в dist идентична exported', () => {
  assert.equal(manifest.format, 'pixelboost-v1');
  assert.equal(bin.byteLength, manifest.totalFloats * 2, 'model.bin не соответствует totalFloats');
  // рабочая копия в dist обязана быть байт-в-байт той же моделью
  const distBin = readFileSync(fileURLToPath(new URL('../dist/model.bin', import.meta.url)));
  assert.ok(distBin.equals(bin), 'dist/model.bin отличается от ml/exported/model.bin');
  const distManifest = readFileSync(fileURLToPath(new URL('../dist/model.json', import.meta.url)), 'utf8');
  assert.equal(distManifest, readFileSync(`${EXPORTED}/model.json`, 'utf8'));
});

test('признаки (гистограммы+статистики) совпадают с PyTorch', () => {
  for (let i = 0; i < N; i++) {
    const hwc = chwToHwc(thumbs.data.subarray(i * C * H * W, (i + 1) * C * H * W), C, H, W);
    const { features, mu0 } = computeFeatures(hwc);
    const ref = feats.data.subarray(i * features.length, (i + 1) * features.length);
    let maxErr = 0;
    for (let j = 0; j < features.length; j++) {
      maxErr = Math.max(maxErr, Math.abs(features[j] - ref[j]));
    }
    assert.ok(maxErr < 1e-4, `fixture ${i}: max err признаков ${maxErr}`);
    assert.ok(Math.abs(mu0 - mu0Fx.data[i]) < 1e-5, `fixture ${i}: mu0 ${mu0} vs ${mu0Fx.data[i]}`);
  }
});

test('инференс сети совпадает с PyTorch (fold+fp16)', () => {
  let worst = 0;
  for (let i = 0; i < N; i++) {
    const hwc = chwToHwc(thumbs.data.subarray(i * C * H * W, (i + 1) * C * H * W), C, H, W);
    const t0 = performance.now();
    const out = model.predictRaw(hwc, feats.data.subarray(i * 169, (i + 1) * 169));
    const dt = performance.now() - t0;
    for (let k = 0; k < 3; k++) {
      worst = Math.max(worst, Math.abs(out[k] - rawOut.data[i * 3 + k]));
    }
    const p = rawToParams(out);
    const ref = paramsFx.data.subarray(i * 3, (i + 1) * 3);
    assert.ok(Math.abs(p.brightness - ref[0]) < 5e-3, `b: ${p.brightness} vs ${ref[0]}`);
    assert.ok(Math.abs(p.contrast - ref[1]) < 5e-3, `c: ${p.contrast} vs ${ref[1]}`);
    assert.ok(Math.abs(p.saturation - ref[2]) < 5e-3, `s: ${p.saturation} vs ${ref[2]}`);
    if (i === 0) console.log(`    inference: ${dt.toFixed(1)}ms, params=[${p.brightness.toFixed(3)}, ${p.contrast.toFixed(3)}, ${p.saturation.toFixed(3)}]`);
  }
  console.log(`    max raw err: ${worst.toExponential(2)}`);
  assert.ok(worst < 5e-3, `raw-выход разошёлся: ${worst}`);
});

test('float-применение коррекции совпадает с PyTorch', () => {
  const inp = tensor('applyInput');
  const outRef = tensor('applyOutput');
  const [n, c, h, w] = inp.shape;
  for (let i = 0; i < n; i++) {
    const hwc = chwToHwc(inp.data.subarray(i * c * h * w, (i + 1) * c * h * w), c, h, w);
    const p = {
      brightness: paramsFx.data[i * 3],
      contrast: paramsFx.data[i * 3 + 1],
      saturation: paramsFx.data[i * 3 + 2],
    };
    const got = applyFloat(hwc, p, mu0Fx.data[i]);
    const refHwc = chwToHwc(outRef.data.subarray(i * c * h * w, (i + 1) * c * h * w), c, h, w);
    let maxErr = 0;
    for (let j = 0; j < got.length; j++) {
      maxErr = Math.max(maxErr, Math.abs(got[j] - refHwc[j]));
    }
    assert.ok(maxErr < 2e-6, `fixture ${i}: применение разошлось на ${maxErr}`);
  }
});

test('uint8-применение (applyChunk) отклоняется от float-эталона не более чем на 1 LSB', () => {
  const rng = (seed) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const rand = rng(42);
  const w = 64;
  const h = 48;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < rgba.length; i++) rgba[i] = Math.floor(rand() * 256);
  const p = { brightness: 1.35, contrast: 1.2, saturation: 0.8 };
  const mu0 = 0.41;

  const rgbFloat = new Float32Array(w * h * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgbFloat[j] = rgba[i] / 255;
    rgbFloat[j + 1] = rgba[i + 1] / 255;
    rgbFloat[j + 2] = rgba[i + 2] / 255;
  }
  const alphaBefore = new Uint8ClampedArray(w * h);
  for (let i = 0; i < w * h; i++) alphaBefore[i] = rgba[i * 4 + 3];
  const ref = applyFloat(rgbFloat, p, mu0);
  applyChunk(rgba, 0, w * h, p, mu0);
  let maxErr = 0;
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    for (let k = 0; k < 3; k++) {
      maxErr = Math.max(maxErr, Math.abs(rgba[i + k] - ref[j + k] * 255));
    }
    assert.equal(rgba[i + 3], alphaBefore[i / 4], 'альфа не должна меняться');
  }
  assert.ok(maxErr <= 1.0 + 1e-6, `квантование разошлось: ${maxErr}`);
});

test('area-average миниатюра: аналитический случай 2:1', () => {
  const w = 448;
  const h = 448;
  const img = { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
  // шахматка 2×2: каждый бокс 2×2 усредняется в (a+b+c+d)/4
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = (x % 2 === 0) === (y % 2 === 0) ? 200 : 100;
      const i = (y * w + x) * 4;
      img.data[i] = v;
      img.data[i + 1] = v;
      img.data[i + 2] = v;
      img.data[i + 3] = 255;
    }
  }
  const thumb = makeThumb(img);
  for (let i = 0; i < thumb.length; i++) {
    assert.ok(Math.abs(thumb[i] - 150 / 255) < 1e-5, `пиксель ${i}: ${thumb[i]}`);
  }
});
