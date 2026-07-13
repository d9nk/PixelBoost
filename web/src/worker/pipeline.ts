// конвейер decode → analyze → apply → encode; изоморфен — исполняется и в воркере, и в главном потоке

import type {
  EnhanceParams,
  RawImage,
  TaskStatus,
  TaskTimings,
  WorkOpts,
  WorkerCaps,
  WorkerSrc,
} from '../types';
import { CancelledError } from '../types';
import { assertInputByteLength, assertRawImage } from '../validation';
import { decodeBytes, scanHasAlpha, type SniffedFormat } from './decode';
import { encodeRaw, resolveOutputType } from './encode';
import type { NNModel } from './nn';
import { applyChunk, rawToParams, safetyWeight, scaleParams } from './ops';
import { N_FEATURES, thumbStats } from './thumb';
import { applyWebGL, webglAvailable } from './webgl';

export type { WorkerSrc } from '../types';

export interface PipelineEnv {
  caps: WorkerCaps;
  maxPixels: number;
  // размер CPU-чанка в пикселях: в воркере крупнее, в главном потоке мельче
  cpuChunkPx: number;
  loadModel(): Promise<NNModel>;
  decodeHeic(bytes: Uint8Array): Promise<RawImage>;
  rpcDecode(data: { blob?: Blob; buf?: ArrayBuffer; mime?: string }): Promise<RawImage>;
  rpcEncode(raw: RawImage, type: string, quality: number): Promise<{ blob: Blob; type: string }>;
  bitmapToRaw(bmp: ImageBitmap): RawImage;
  fetchUrl(url: string): Promise<Blob>;
  isCancelled(): boolean;
  yieldNow(): Promise<void>;
  report(status: TaskStatus, progress: number, params?: EnhanceParams): void;
}

export interface PipelineOutput {
  blob: Blob | null;
  width: number;
  height: number;
  params: EnhanceParams;
  timings: TaskTimings;
  outputType: string;
}

const IDENTITY: EnhanceParams = { brightness: 1, contrast: 1, saturation: 1 };

interface StagePlan {
  decode: number;
  analyze: number;
  apply: number;
  encode: number;
}

function stageWeights(mode: WorkOpts['mode']): StagePlan {
  if (mode === 'analyze') return { decode: 0.6, analyze: 0.4, apply: 0, encode: 0 };
  if (mode === 'apply') return { decode: 0.3, analyze: 0.1, apply: 0.4, encode: 0.2 };
  return { decode: 0.22, analyze: 0.13, apply: 0.45, encode: 0.2 };
}

export async function runPipeline(
  src: WorkerSrc,
  opts: WorkOpts,
  env: PipelineEnv,
): Promise<PipelineOutput> {
  const w = stageWeights(opts.mode);
  const timings: TaskTimings = {};
  const t0 = performance.now();
  let base = 0;
  const check = () => {
    if (env.isCancelled()) throw new CancelledError();
  };

  check();
  env.report('decoding', 0);
  const tDec = performance.now();
  let raw: RawImage;
  let format: SniffedFormat = 'unknown';

  if (src.pixels) {
    raw = src.pixels;
  } else if (src.bitmap) {
    raw = env.bitmapToRaw(src.bitmap);
  } else {
    let blob = src.blob ?? null;
    let bytes = src.bytes ?? null;
    if (blob) assertInputByteLength(blob.size, opts.maxInputBytes);
    if (bytes) assertInputByteLength(bytes.byteLength, opts.maxInputBytes);
    if (src.url) {
      blob = await env.fetchUrl(src.url);
      assertInputByteLength(blob.size, opts.maxInputBytes, 'URL-источник');
      check();
      env.report('decoding', w.decode * 0.35);
    }
    const head = bytes
      ? bytes.subarray(0, 32)
      : new Uint8Array(await blob!.slice(0, 32).arrayBuffer());
    const getFull = async () => {
      if (!bytes) bytes = new Uint8Array(await blob!.arrayBuffer());
      return bytes;
    };
    const res = await decodeBytes(head, getFull, blob, src.mime, {
      caps: env.caps,
      maxPixels: env.maxPixels,
      decodeHeic: env.decodeHeic,
      rpcDecode: env.rpcDecode,
    });
    raw = res.raw;
    format = res.format;
    bytes = null; // отпускаем исходные байты
  }
  assertRawImage(raw, env.maxPixels); // единая точка: любой источник/декодер обязан уложиться в контракт
  timings.decodeMs = performance.now() - tDec;
  base += w.decode;
  check();
  env.report('analyzing', base);

  const tAn = performance.now();
  const stats = thumbStats(raw);
  await env.yieldNow();
  check();
  let params: EnhanceParams;
  if (opts.mode === 'apply') {
    params = opts.params ?? IDENTITY; // явные параметры пользователя гейт не трогает
  } else {
    const model = await env.loadModel();
    check();
    const rawOut = model.predictRaw(stats.thumb, stats.features);
    params = rawToParams(rawOut);
    if (!opts.disableSafetyGate) {
      // скаляры признаков: meanY и stdY — первые два после гистограмм
      const meanY = stats.features[N_FEATURES - 9];
      const stdY = stats.features[N_FEATURES - 8];
      params = scaleParams(params, safetyWeight(meanY, stdY));
    }
  }
  params = scaleParams(params, opts.strength);
  timings.analyzeMs = performance.now() - tAn;
  base += w.analyze;
  env.report('analyzing', base, params);

  if (opts.mode === 'analyze') {
    timings.totalMs = performance.now() - t0;
    return {
      blob: null,
      width: raw.width,
      height: raw.height,
      params,
      timings,
      outputType: '',
    };
  }

  check();
  env.report('enhancing', base);
  const tAp = performance.now();
  const hasAlpha = format === 'jpeg' ? false : scanHasAlpha(raw);
  let done = false;
  if (!opts.disableWebGL && webglAvailable()) {
    done = await applyWebGL(
      raw,
      params,
      stats.mu0,
      (frac) => env.report('enhancing', base + w.apply * frac),
      env.yieldNow,
      env.isCancelled,
    );
  }
  if (!done) {
    const totalPx = raw.width * raw.height;
    for (let p = 0; p < totalPx; p += env.cpuChunkPx) {
      check();
      const end = Math.min(totalPx, p + env.cpuChunkPx);
      applyChunk(raw.data, p, end, params, stats.mu0);
      env.report('enhancing', base + (w.apply * end) / totalPx);
      await env.yieldNow();
    }
  }
  timings.applyMs = performance.now() - tAp;
  base += w.apply;
  check();

  env.report('encoding', base);
  const tEnc = performance.now();
  const outType = resolveOutputType(opts.outputType, format, hasAlpha);
  const { blob, type } = await encodeRaw(raw, outType, opts.quality, {
    caps: env.caps,
    rpcEncode: env.rpcEncode,
  });
  check(); // отмена, запрошенная во время кодирования, не должна завершиться done
  timings.encodeMs = performance.now() - tEnc;
  timings.totalMs = performance.now() - t0;
  return {
    blob,
    width: raw.width,
    height: raw.height,
    params,
    timings,
    outputType: type,
  };
}
