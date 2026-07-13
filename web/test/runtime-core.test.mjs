import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_MAX_INPUT_BYTES,
  DEFAULT_MAX_PIXELS,
  assertInputByteLength,
  assertPixelLimit,
  assertRawImage,
  decodeBmp,
  decodeBytes,
  decodeHeicWithLibrary,
  makeThumb,
  normalizeEnhancerOptions,
  normalizeTaskOptions,
  responseToLimitedBlob,
  safetyWeight,
  thumbnailIntermediateFloats,
} from '../build/core-node.mjs';

function makeBmpHeader({
  width,
  height,
  bpp = 24,
  compression = 0,
  paletteCount = 0,
  dataOffset = 54,
  payloadBytes = 0,
}) {
  const bytes = new Uint8Array(Math.max(54, dataOffset + payloadBytes));
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x42;
  bytes[1] = 0x4d;
  view.setUint32(2, bytes.length, true);
  view.setUint32(10, dataOffset, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, bpp, true);
  view.setUint32(30, compression, true);
  view.setUint32(46, paletteCount, true);
  return bytes;
}

function makePngHeader(width, height) {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
}

test('pixel and raw-image limits reject unsafe dimensions and malformed RGBA', () => {
  assert.equal(assertPixelLimit(4000, 3750, DEFAULT_MAX_PIXELS), 15_000_000);
  assert.throws(() => assertPixelLimit(4200, 4200, DEFAULT_MAX_PIXELS), /17\.6 Мпк/);
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => assertPixelLimit(invalid, 10, DEFAULT_MAX_PIXELS), /размер/i);
  }
  assert.throws(
    () => assertRawImage({ data: new Uint8ClampedArray(4), width: 2, height: 2 }, DEFAULT_MAX_PIXELS),
    /RGBA-буфер.*16/i,
  );
  assert.throws(
    () => assertRawImage({ data: new Uint8Array(16), width: 2, height: 2 }, DEFAULT_MAX_PIXELS),
    /Uint8ClampedArray/,
  );
});

test('task options reject invalid values instead of silently clamping', () => {
  assert.deepEqual(normalizeTaskOptions({}), {
    outputType: 'auto',
    quality: 0.92,
    strength: 1,
  });
  assert.throws(() => normalizeTaskOptions({ outputType: 'image/gif' }), /outputType/);
  assert.throws(() => normalizeTaskOptions({ quality: -0.01 }), /quality/);
  assert.throws(() => normalizeTaskOptions({ quality: Number.NaN }), /quality/);
  assert.throws(() => normalizeTaskOptions({ strength: 2.01 }), /strength/);
  assert.throws(
    () =>
      normalizeTaskOptions({
        params: { brightness: Number.POSITIVE_INFINITY, contrast: 1, saturation: 1 },
      }),
    /brightness/,
  );
  assert.throws(
    () => normalizeTaskOptions({ params: { brightness: 0, contrast: 1, saturation: 1 } }),
    /brightness/,
  );
});

test('enhancer options provide defaults and require positive safe integer limits', () => {
  assert.deepEqual(normalizeEnhancerOptions({}), {
    maxConcurrency: 2,
    disableWorkers: false,
    disableWebGL: false,
    disableSafetyGate: false,
    maxPixels: DEFAULT_MAX_PIXELS,
    maxInputBytes: DEFAULT_MAX_INPUT_BYTES,
    taskTimeoutMs: 30_000,
  });
  assert.throws(() => normalizeEnhancerOptions({ taskTimeoutMs: -1 }), /taskTimeoutMs/);
  assert.throws(() => normalizeEnhancerOptions({ taskTimeoutMs: 1.5 }), /taskTimeoutMs/);
  assert.throws(() => normalizeEnhancerOptions({ workerUrl: 5 }), /workerUrl/);
  for (const maxConcurrency of [0, 1.5, Number.POSITIVE_INFINITY]) {
    assert.throws(() => normalizeEnhancerOptions({ maxConcurrency }), /maxConcurrency/);
  }
  for (const maxPixels of [0, 1.5, Number.POSITIVE_INFINITY]) {
    assert.throws(() => normalizeEnhancerOptions({ maxPixels }), /maxPixels/);
  }
  for (const maxInputBytes of [-1, 1.5, Number.POSITIVE_INFINITY]) {
    assert.throws(() => normalizeEnhancerOptions({ maxInputBytes }), /maxInputBytes/);
  }
});

test('byte limits are checked before copies and while streaming a response', async () => {
  assert.equal(assertInputByteLength(4, 4), 4);
  assert.throws(() => assertInputByteLength(5, 4), /5.*4.*байт/i);
  assert.throws(() => assertInputByteLength(-1, 4), /размер/i);

  const declared = new Response(new Uint8Array(2), {
    headers: { 'content-length': '5', 'content-type': 'image/png' },
  });
  await assert.rejects(responseToLimitedBlob(declared, 4, 'fixture'), /5.*4.*байт/i);

  const actual = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5, 6]));
        controller.close();
      },
    }),
    { headers: { 'content-type': 'image/png' } },
  );
  await assert.rejects(responseToLimitedBlob(actual, 4, 'fixture'), /6.*4.*байт/i);
});

test('PNG dimensions are rejected before any native or RPC decode', async () => {
  const head = makePngHeader(5000, 4000);
  let attemptedDecode = false;
  await assert.rejects(
    decodeBytes(head, async () => head, new Blob([head], { type: 'image/png' }), 'image/png', {
      caps: { decode: false, offscreen2d: false, webgl2: false, encode: false },
      maxPixels: DEFAULT_MAX_PIXELS,
      decodeHeic: async () => {
        attemptedDecode = true;
        throw new Error('unexpected HEIC decode');
      },
      rpcDecode: async () => {
        attemptedDecode = true;
        throw new Error('unexpected RPC decode');
      },
    }),
    /20\.0 Мпк/,
  );
  assert.equal(attemptedDecode, false);
});

test('BMP dimensions, palette and payload ranges are validated before allocation', () => {
  const oversized = makeBmpHeader({ width: 5000, height: 4000 });
  assert.throws(() => decodeBmp(oversized, DEFAULT_MAX_PIXELS), /20\.0 Мпк/);

  const negativeWidth = makeBmpHeader({ width: -2, height: 2 });
  assert.throws(() => decodeBmp(negativeWidth, DEFAULT_MAX_PIXELS), /размер|dimensions/i);

  const paletteTooLarge = makeBmpHeader({
    width: 1,
    height: 1,
    bpp: 8,
    paletteCount: 257,
    dataOffset: 54 + 257 * 4,
    payloadBytes: 4,
  });
  assert.throws(() => decodeBmp(paletteTooLarge, DEFAULT_MAX_PIXELS), /палитр|palette/i);

  const truncated = makeBmpHeader({ width: 2, height: 2, dataOffset: 54, payloadBytes: 1 });
  assert.throws(() => decodeBmp(truncated, DEFAULT_MAX_PIXELS), /обрезан|поврежд/i);
});

test('BMP parser still decodes a valid bottom-up 24-bit image', () => {
  const bytes = makeBmpHeader({ width: 1, height: 1, dataOffset: 54, payloadBytes: 4 });
  bytes.set([7, 11, 13, 0], 54);
  const raw = decodeBmp(bytes, DEFAULT_MAX_PIXELS);
  assert.deepEqual([...raw.data], [13, 11, 7, 255]);
  assert.equal(raw.width, 1);
  assert.equal(raw.height, 1);
});

test('BMP 8bpp: палитра, bottom-up порядок строк', () => {
  // 2×2, палитра из двух цветов; stride = 4
  const dataOffset = 54 + 2 * 4;
  const bytes = makeBmpHeader({
    width: 2,
    height: 2,
    bpp: 8,
    paletteCount: 2,
    dataOffset,
    payloadBytes: 8,
  });
  bytes.set([0, 0, 255, 0], 54); // палитра[0]: BGR → красный
  bytes.set([0, 255, 0, 0], 58); // палитра[1]: BGR → зелёный
  bytes.set([0, 1, 0, 0], dataOffset); // нижняя строка файла = нижняя строка изображения
  bytes.set([1, 0, 0, 0], dataOffset + 4); // верхняя строка изображения
  const raw = decodeBmp(bytes, DEFAULT_MAX_PIXELS);
  assert.equal(raw.width, 2);
  assert.equal(raw.height, 2);
  // верхняя строка: зелёный, красный; нижняя: красный, зелёный
  assert.deepEqual([...raw.data.subarray(0, 8)], [0, 255, 0, 255, 255, 0, 0, 255]);
  assert.deepEqual([...raw.data.subarray(8, 16)], [255, 0, 0, 255, 0, 255, 0, 255]);
});

test('BMP 32bpp BITFIELDS (V4): нестандартные маски и альфа, top-down', () => {
  const hdrSize = 108;
  const dataOffset = 14 + hdrSize;
  const bytes = new Uint8Array(dataOffset + 4);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x42;
  bytes[1] = 0x4d;
  view.setUint32(2, bytes.length, true);
  view.setUint32(10, dataOffset, true);
  view.setUint32(14, hdrSize, true);
  view.setInt32(18, 1, true);
  view.setInt32(22, -1, true); // top-down
  view.setUint16(26, 1, true);
  view.setUint16(28, 32, true);
  view.setUint32(30, 3, true); // BI_BITFIELDS
  view.setUint32(54, 0x000000ff, true); // R — младший байт
  view.setUint32(58, 0x0000ff00, true); // G
  view.setUint32(62, 0x00ff0000, true); // B
  view.setUint32(66, 0xff000000, true); // A
  view.setUint32(dataOffset, 0x80c06040, true); // A=0x80 B=0xc0 G=0x60 R=0x40
  const raw = decodeBmp(bytes, DEFAULT_MAX_PIXELS);
  assert.deepEqual([...raw.data], [0x40, 0x60, 0xc0, 0x80]);
});

test('BMP 32bpp BI_RGB с нулевой альфой трактуется как непрозрачный', () => {
  const bytes = makeBmpHeader({ width: 1, height: 1, bpp: 32, dataOffset: 54, payloadBytes: 4 });
  bytes.set([10, 20, 30, 0], 54); // BGRA, «зарезервированный» нулевой четвёртый байт
  const raw = decodeBmp(bytes, DEFAULT_MAX_PIXELS);
  assert.deepEqual([...raw.data], [30, 20, 10, 255]);
});

function gradientRaw(width, height) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = (x * 7 + y * 13) % 256;
      data[i + 1] = (x * 3 + y * 5) % 256;
      data[i + 2] = (x * 11 + y * 2) % 256;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

// прямой double-эталон area-average: интеграл по точному прямоугольнику источника.
function slowAreaAverage(raw, size) {
  const { data, width: W, height: H } = raw;
  const out = new Float64Array(size * size * 3);
  const sx = W / size;
  const sy = H / size;
  for (let t = 0; t < size; t++) {
    const y0 = t * sy;
    const y1 = (t + 1) * sy;
    for (let u = 0; u < size; u++) {
      const x0 = u * sx;
      const x1 = (u + 1) * sx;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let y = Math.floor(y0); y < Math.min(H, Math.ceil(y1)); y++) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        for (let x = Math.floor(x0); x < Math.min(W, Math.ceil(x1)); x++) {
          const wx = Math.min(x + 1, x1) - Math.max(x, x0);
          const i = (y * W + x) * 4;
          const w = wx * wy;
          r += data[i] * w;
          g += data[i + 1] * w;
          b += data[i + 2] * w;
        }
      }
      const area = (x1 - x0) * (y1 - y0);
      const o = (t * size + u) * 3;
      out[o] = r / area / 255;
      out[o + 1] = g / area / 255;
      out[o + 2] = b / area / 255;
    }
  }
  return out;
}

function maxAbsDiff(a, b) {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

test('thumbnail chooses an intermediate bounded by the shorter dimension', () => {
  assert.equal(thumbnailIntermediateFloats(1, 15_000_000, 224), 1 * 224 * 3);
  assert.equal(thumbnailIntermediateFloats(15_000_000, 1, 224), 1 * 224 * 3);
  assert.equal(thumbnailIntermediateFloats(4000, 3000, 224), 3000 * 224 * 3);
  assert.equal(thumbnailIntermediateFloats(3000, 4000, 224), 3000 * 224 * 3);
});

test('portrait and landscape thumbnails match the double-precision reference', () => {
  const portrait = gradientRaw(37, 911);
  assert.ok(maxAbsDiff(makeThumb(portrait, 31), slowAreaAverage(portrait, 31)) < 1e-5);
  const landscape = gradientRaw(911, 37);
  assert.ok(maxAbsDiff(makeThumb(landscape, 31), slowAreaAverage(landscape, 31)) < 1e-5);
  const square = gradientRaw(64, 64);
  assert.ok(maxAbsDiff(makeThumb(square, 16), slowAreaAverage(square, 16)) < 1e-5);
});

test('extreme aspect ratios stay decodable without a giant intermediate', () => {
  const tall = gradientRaw(3, 4096);
  const thumb = makeThumb(tall, 8);
  assert.equal(thumb.length, 8 * 8 * 3);
  for (const v of thumb.subarray(0, 12)) assert.ok(v >= 0 && v <= 1);
});

test('safetyWeight бит-в-бит совпадает с Python-зеркалом (ml/src/ops.py)', () => {
  // опорные значения вычислены ml/src/ops.py::safety_weight — контракт-паритет
  const REFERENCE = [
    [0.005, 0.001, 0.3],
    [0.03, 0.01, 0.33627865021116077],
    [0.5, 0.2, 1.0],
    [0.97, 0.25, 0.4814814814814815],
    [0.999, 0.3, 0.3],
    [0.5, 0.001, 0.3],
    [0.04, 0.02, 0.6319037270900816],
    [0.2, 0.15, 1.0],
  ];
  for (const [meanY, stdY, expected] of REFERENCE) {
    assert.ok(
      Math.abs(safetyWeight(meanY, stdY) - expected) < 1e-12,
      `safetyWeight(${meanY}, ${stdY}) = ${safetyWeight(meanY, stdY)}, ожидалось ${expected}`,
    );
  }
});

test('HEIC picks the primary image, validates before display and frees handles/context', async () => {
  const calls = [];
  const context = { id: 'context' };
  const makeImage = (name, primary, width, height, value) => ({
    get_width: () => width,
    get_height: () => height,
    is_primary: () => primary,
    display(target, done) {
      calls.push(`display:${name}`);
      target.data.fill(value);
      done(target);
    },
    free() {
      calls.push(`free:${name}`);
    },
  });
  class Decoder {
    decoder = context;

    decode() {
      return [makeImage('first', false, 1, 1, 3), makeImage('primary', true, 2, 1, 9)];
    }
  }
  const lib = {
    HeifDecoder: Decoder,
    heif_context_free(value) {
      assert.equal(value, context);
      calls.push('free:context');
    },
  };

  const raw = await decodeHeicWithLibrary(lib, new Uint8Array([1]), DEFAULT_MAX_PIXELS);
  assert.equal(raw.width, 2);
  assert.equal(raw.data[0], 9);
  assert.deepEqual(calls, [
    'display:primary',
    'free:first',
    'free:primary',
    'free:context',
  ]);
});

test('HEIC oversized primary is rejected before display and still cleaned up', async () => {
  let displayCalled = false;
  let imageFreed = false;
  let contextFreed = false;
  const context = {};
  class Decoder {
    decoder = context;

    decode() {
      return [
        {
          get_width: () => 5000,
          get_height: () => 4000,
          is_primary: () => true,
          display() {
            displayCalled = true;
          },
          free() {
            imageFreed = true;
          },
        },
      ];
    }
  }
  await assert.rejects(
    decodeHeicWithLibrary(
      {
        HeifDecoder: Decoder,
        heif_context_free() {
          contextFreed = true;
        },
      },
      new Uint8Array([1]),
      DEFAULT_MAX_PIXELS,
    ),
    /20\.0 Мпк/,
  );
  assert.equal(displayCalled, false);
  assert.equal(imageFreed, true);
  assert.equal(contextFreed, true);
});
