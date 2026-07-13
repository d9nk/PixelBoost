// точка входа воркера; собирается как classic worker (iife) — importScripts доступен для HEIC-декодера

import { tinyPngBytes } from '../shared-const';
import type {
  AssetUrls,
  MainToWorker,
  RawImage,
  WorkOpts,
  WorkerCaps,
  WorkerSrc,
  WorkerToMain,
} from '../types';
import { CancelledError } from '../types';
import { responseToLimitedBlob } from '../validation';
import { bitmapToRaw } from './decode';
import { decodeHeicFactory } from './heic';
import { NNModel, type ModelManifest } from './nn';
import { runPipeline } from './pipeline';
import { webglAvailable } from './webgl';

const ctx = self as unknown as Worker & typeof globalThis;

const post = (msg: WorkerToMain, transfer?: Transferable[]) =>
  (ctx as any).postMessage(msg, transfer ?? []);

const TINY_PNG = tinyPngBytes();

async function detectCaps(): Promise<WorkerCaps> {
  let offscreen2d = false;
  let encode = false;
  try {
    const c = new OffscreenCanvas(2, 2);
    offscreen2d = c.getContext('2d') != null;
    encode = offscreen2d && typeof (c as any).convertToBlob === 'function';
  } catch {
    // нет OffscreenCanvas
  }
  let decode = false;
  if (typeof createImageBitmap === 'function' && offscreen2d) {
    try {
      const bmp = await createImageBitmap(new Blob([TINY_PNG as BlobPart], { type: 'image/png' }));
      decode = bmp.width === 1;
      bmp.close();
    } catch {
      decode = false;
    }
  }
  return { decode, offscreen2d, webgl2: webglAvailable(), encode };
}

let rpcSeq = 0;
interface RpcPendingEntry {
  taskId: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}
const rpcPending = new Map<number, RpcPendingEntry>();

function rpcCall<T>(
  taskId: string,
  op: 'decodeBlob' | 'encodePixels',
  data: unknown,
  transfer?: Transferable[],
): Promise<T> {
  const rpc = ++rpcSeq;
  return new Promise<T>((resolve, reject) => {
    rpcPending.set(rpc, { taskId, resolve: resolve as (v: unknown) => void, reject });
    post({ t: 'rpc:req', rpc, op, data } as WorkerToMain, transfer);
  });
}

// отмена задачи прерывает и её RPC-ожидания; поздние ответы будут отброшены
function rejectPendingRpcs(taskId: string): void {
  for (const [rpc, entry] of rpcPending) {
    if (entry.taskId === taskId) {
      rpcPending.delete(rpc);
      entry.reject(new CancelledError());
    }
  }
}

let assets: AssetUrls | null = null;
let modelPromise: Promise<NNModel> | null = null;
const cancelled = new Set<string>();
const controllers = new Map<string, AbortController>();

function loadModel(): Promise<NNModel> {
  if (!modelPromise) {
    if (!assets) throw new Error('Воркер не инициализирован (нет init)');
    const a = assets;
    modelPromise = (async () => {
      const [mResp, bResp] = await Promise.all([fetch(a.modelJsonUrl), fetch(a.modelBinUrl)]);
      if (!mResp.ok || !bResp.ok) {
        throw new Error(
          `Не удалось загрузить модель (${mResp.status}/${bResp.status}) — проверьте assetsBaseUrl`,
        );
      }
      const manifest = (await mResp.json()) as ModelManifest;
      const bin = await bResp.arrayBuffer();
      return new NNModel(manifest, bin);
    })().catch((e) => {
      modelPromise = null; // не кэшируем неудачу
      throw e;
    });
  }
  return modelPromise;
}

const yieldNow = () =>
  new Promise<void>((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => resolve();
    ch.port2.postMessage(0);
  });

async function handleTask(id: string, src: WorkerSrc, opts: WorkOpts, caps: WorkerCaps) {
  const ac = new AbortController();
  controllers.set(id, ac);
  try {
    const result = await runPipeline(src, opts, {
      caps,
      maxPixels: opts.maxPixels,
      cpuChunkPx: 2_000_000,
      loadModel,
      decodeHeic: assets
        ? decodeHeicFactory(assets.heicJsUrl, assets.heicWasmUrl, opts.maxPixels)
        : () => Promise.reject(new Error('нет init')),
      rpcDecode: async (data) => {
        const r = await rpcCall<{ buf: ArrayBuffer; width: number; height: number }>(
          id,
          'decodeBlob',
          data,
          data.buf ? [data.buf] : [],
        );
        return {
          data: new Uint8ClampedArray(r.buf),
          width: r.width,
          height: r.height,
        } as RawImage;
      },
      rpcEncode: async (raw, type, quality) => {
        // transfer без копии: кодирование — последняя стадия, при ошибке RPC пайплайн завершается и буфер не переиспользуется
        const buf =
          raw.data.byteOffset === 0 && raw.data.byteLength === raw.data.buffer.byteLength
            ? (raw.data.buffer as ArrayBuffer)
            : raw.data.buffer.slice(
                raw.data.byteOffset,
                raw.data.byteOffset + raw.data.byteLength,
              );
        return rpcCall<{ blob: Blob; type: string }>(
          id,
          'encodePixels',
          { buf, width: raw.width, height: raw.height, type, quality },
          [buf],
        );
      },
      bitmapToRaw: (bmp) => bitmapToRaw(bmp, opts.maxPixels),
      fetchUrl: async (url) => {
        const resp = await fetch(url, { signal: ac.signal });
        if (!resp.ok) throw new Error(`HTTP ${resp.status} при загрузке ${url}`);
        return responseToLimitedBlob(resp, opts.maxInputBytes, 'URL-источник');
      },
      isCancelled: () => cancelled.has(id),
      yieldNow,
      report: (status, progress, params) => {
        post({ t: 'progress', id, status, progress });
        if (params) post({ t: 'analyzed', id, params });
      },
    });
    if (cancelled.has(id)) throw new CancelledError();
    post({
      t: 'done',
      id,
      blob: result.blob,
      width: result.width,
      height: result.height,
      params: result.params,
      timings: result.timings,
      outputType: result.outputType,
    });
  } catch (e) {
    if (e instanceof CancelledError || cancelled.has(id)) {
      post({ t: 'fail', id, code: 'cancelled' });
    } else {
      post({
        t: 'fail',
        id,
        code: 'error',
        message: e instanceof Error ? e.message : String(e),
      });
    }
  } finally {
    cancelled.delete(id);
    controllers.delete(id);
    try {
      (src as { bitmap?: ImageBitmap }).bitmap?.close(); // повторный close — no-op
    } catch {}
  }
}

const capsPromise = detectCaps();

ctx.onmessage = async (ev: MessageEvent<MainToWorker>) => {
  const msg = ev.data;
  switch (msg.t) {
    case 'init':
      assets = msg.assets;
      break;
    case 'task': {
      const caps = await capsPromise;
      void handleTask(msg.id, msg.src as WorkerSrc, msg.opts, caps);
      break;
    }
    case 'cancel':
      // добавляем безусловно: cancel может прийти раньше task (гонка сообщений)
      cancelled.add(msg.id);
      controllers.get(msg.id)?.abort();
      rejectPendingRpcs(msg.id);
      // если задача так и не начнётся (cancel после done) — подчистка от утечки
      setTimeout(() => {
        if (!controllers.has(msg.id)) cancelled.delete(msg.id);
      }, 60_000);
      break;
    case 'rpc:res': {
      const p = rpcPending.get(msg.rpc);
      if (p) {
        rpcPending.delete(msg.rpc);
        if (msg.ok) p.resolve(msg.data);
        else p.reject(new Error(msg.err ?? 'RPC error'));
      }
      break;
    }
  }
};

void capsPromise.then((caps) => post({ t: 'ready', caps }));
