import { blobToRaw, rawToBlob } from './dom-codec';
import { VERSION, tinyPngBytes } from './shared-const';
import type {
  AssetUrls,
  EnhanceParams,
  EnhanceResult,
  EnhancerDiagnostics,
  EnhancerOptions,
  ExecutionKind,
  ImageSource,
  MainToWorker,
  RawImage,
  TaskOptions,
  TaskSnapshot,
  TaskStatus,
  TaskTimings,
  WorkOpts,
  WorkerCaps,
  WorkerSrc,
  WorkerToMain,
} from './types';
import { CancelledError } from './types';
import {
  assertInputByteLength,
  assertPixelLimit,
  normalizeEnhancerOptions,
  normalizeTaskOptions,
  responseToLimitedBlob,
  type NormalizedEnhancerOptions,
  type NormalizedTaskOptions,
} from './validation';
import { decodeHeicFactory } from './worker/heic';
import { NNModel, type ModelManifest } from './worker/nn';
import { runPipeline } from './worker/pipeline';

// текст бандла воркера подставляется на этапе сборки (esbuild text loader)
// @ts-ignore
import workerSource from '../build/worker-inline.txt';

export { CancelledError, VERSION };
export type {
  EnhanceParams,
  EnhanceResult,
  EnhancerDiagnostics,
  EnhancerOptions,
  ExecutionKind,
  ImageSource,
  TaskOptions,
  TaskSnapshot,
  TaskStatus,
  TaskTimings,
};

const TERMINAL: ReadonlySet<TaskStatus> = new Set(['done', 'error', 'cancelled']);

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => undefined); // не считать unhandled, если результат не ждут
  return { promise, resolve, reject };
}

interface TaskRecord {
  snapshot: TaskSnapshot;
  source: ImageSource | null; // освобождается на терминальном статусе
  opts: NormalizedTaskOptions & { mode: WorkOpts['mode'] };
  result: Deferred<EnhanceResult>;
  cancelRequested: boolean;
  // истёк taskTimeoutMs — терминальный статус error, а не cancelled
  timedOut: boolean;
  slot: WorkerSlot | null;
  createdAt: number; // performance.now() в момент createTask — база wall-clock тайминга
  queueMs?: number;
  normalizeMs?: number;
  onProgress?: (s: TaskSnapshot) => void;
}

// глубокая копия снапшота: вложенные params/timings не делятся с внутренним состоянием
function snapshotCopy(s: TaskSnapshot): TaskSnapshot {
  return {
    ...s,
    params: s.params ? { ...s.params } : undefined,
    timings: s.timings ? { ...s.timings } : undefined,
  };
}

interface WorkerSlot {
  worker: Worker;
  kind: Extract<ExecutionKind, 'worker-external' | 'worker-blob'>;
  caps: WorkerCaps | null;
  ready: Promise<WorkerCaps>;
  busy: string | null;
  dead: boolean;
}

let idCounter = 0;
function genId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `task-${Date.now().toString(36)}-${++idCounter}`;
  }
}

function detectScriptBase(): string | null {
  try {
    if (typeof document !== 'undefined') {
      const cur = document.currentScript as HTMLScriptElement | null;
      if (cur?.src) return new URL('.', cur.src).href;
    }
  } catch {}
  try {
    // в ESM-сборке esbuild сохраняет import.meta.url; в UMD это пустой объект
    const metaUrl = (import.meta as { url?: string } | undefined)?.url;
    if (metaUrl && !metaUrl.startsWith('blob:')) return new URL('.', metaUrl).href;
  } catch {}
  return null;
}

// document.currentScript валиден только во время выполнения скрипта — фиксируем базу
// в момент загрузки модуля, а не при создании ImageEnhancer
const SCRIPT_BASE = detectScriptBase();

function assetBase(baseUrl?: string): (p: string) => string {
  const docBase =
    typeof document !== 'undefined' ? document.baseURI : self.location.href;
  let base = baseUrl ?? SCRIPT_BASE ?? './';
  if (!base.endsWith('/')) base += '/';
  return (p: string) => new URL(p, new URL(base, docBase)).href;
}

function resolveAssets(baseUrl?: string): AssetUrls {
  const abs = assetBase(baseUrl);
  return {
    modelJsonUrl: abs('model.json'),
    modelBinUrl: abs('model.bin'),
    heicJsUrl: abs('libheif.js'),
    heicWasmUrl: abs('libheif.wasm'),
  };
}

// главный класс библиотеки; событие: 'taskstatuschange' (CustomEvent<TaskSnapshot>)
export class ImageEnhancer extends EventTarget {
  private readonly options: NormalizedEnhancerOptions;
  private readonly assets: AssetUrls;
  private readonly workerScriptUrl: string;
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly queue: string[] = [];
  private readonly slots: WorkerSlot[] = [];
  private runningCount = 0;
  private externalWorkerBroken = false; // внешний pixelboost.worker.js не поднялся до ready
  private workersBroken = false; // и внешний, и blob-воркер недоступны — главный поток
  private localModel: Promise<NNModel> | null = null;
  private disposed = false;

  constructor(options: EnhancerOptions = {}) {
    super();
    this.options = normalizeEnhancerOptions(options); // некорректные опции — синхронная ошибка
    this.assets = resolveAssets(this.options.assetsBaseUrl);
    this.workerScriptUrl = this.options.workerUrl
      ? new URL(
          this.options.workerUrl,
          typeof document !== 'undefined' ? document.baseURI : undefined,
        ).href
      : assetBase(this.options.assetsBaseUrl)('pixelboost.worker.js');
  }

  // каким исполнителем обслуживаются задачи; для тестов, демо и диагностики
  getDiagnostics(): EnhancerDiagnostics {
    const live =
      this.slots.find((s) => !s.dead && s.caps !== null) ?? this.slots.find((s) => !s.dead);
    const workersOff = this.options.disableWorkers || this.workersBroken;
    const execution: ExecutionKind = live ? live.kind : workersOff ? 'main' : 'none';
    return { execution, workersBroken: workersOff, version: VERSION };
  }

  // ставит задачу в очередь; синхронно возвращает её идентификатор. Некорректные опции — синхронная ошибка
  createTask(source: ImageSource, opts: TaskOptions = {}): string {
    if (this.disposed) throw new Error('ImageEnhancer уже освобождён (dispose)');
    const normalized = normalizeTaskOptions(opts);
    const id = genId();
    const mode: WorkOpts['mode'] = normalized.analyzeOnly
      ? 'analyze'
      : normalized.params
        ? 'apply'
        : 'enhance';
    const rec: TaskRecord = {
      snapshot: {
        taskId: id,
        status: 'queued',
        stage: 'queued',
        progress: 0,
        fileName: normalized.fileName ?? (source instanceof File ? source.name : undefined),
      },
      source,
      opts: { ...normalized, mode },
      result: deferred<EnhanceResult>(),
      cancelRequested: false,
      timedOut: false,
      slot: null,
      createdAt: performance.now(),
      onProgress: normalized.onProgress,
    };
    this.tasks.set(id, rec);
    this.queue.push(id);
    if (normalized.signal) {
      if (normalized.signal.aborted) {
        this.cancelTask(id);
        return id;
      }
      normalized.signal.addEventListener('abort', () => this.cancelTask(id), { once: true });
    }
    // первое событие queued приходит после возврата createTask — вызывающий уже знает id
    queueMicrotask(() => {
      if (rec.snapshot.status === 'queued') this.emit(rec);
      this.pump();
    });
    return id;
  }

  getStatus(taskId: string): TaskSnapshot | undefined {
    const rec = this.tasks.get(taskId);
    return rec ? snapshotCopy(rec.snapshot) : undefined;
  }

  listTasks(): TaskSnapshot[] {
    return [...this.tasks.values()].map((r) => snapshotCopy(r.snapshot));
  }

  // true — задача существовала и была остановлена
  cancelTask(taskId: string): boolean {
    const rec = this.tasks.get(taskId);
    if (!rec || TERMINAL.has(rec.snapshot.status)) return false;
    rec.cancelRequested = true;
    const qIdx = this.queue.indexOf(taskId);
    if (qIdx >= 0) {
      this.queue.splice(qIdx, 1);
      this.finishCancel(rec);
      return true;
    }
    if (rec.slot) {
      const msg: MainToWorker = { t: 'cancel', id: taskId };
      rec.slot.worker.postMessage(msg);
    }
    // локальный исполнитель проверяет rec.cancelRequested сам
    return true;
  }

  getResult(taskId: string): Promise<EnhanceResult> {
    const rec = this.tasks.get(taskId);
    if (!rec) return Promise.reject(new Error(`Неизвестная задача: ${taskId}`));
    return rec.result.promise;
  }

  // только подбор параметров (без применения и кодирования)
  async analyze(source: ImageSource, opts: TaskOptions = {}): Promise<EnhanceParams> {
    const id = this.createTask(source, { ...opts, analyzeOnly: true });
    const res = await this.getResult(id);
    return res.params;
  }

  // применить заданные параметры (ручная докрутка без повторного анализа)
  applyParams(
    source: ImageSource,
    params: EnhanceParams,
    opts: TaskOptions = {},
  ): Promise<EnhanceResult> {
    const id = this.createTask(source, { ...opts, params, analyzeOnly: false });
    return this.getResult(id);
  }

  // прогрев: воркер + модель + JIT (первая задача становится быстрее)
  async preload(): Promise<void> {
    const blob = new Blob([tinyPngBytes() as BlobPart], { type: 'image/png' });
    await this.analyze(blob);
  }

  // удалить запись задачи (снапшот и результат) — освобождение памяти
  releaseTask(taskId: string): boolean {
    const rec = this.tasks.get(taskId);
    if (!rec || !TERMINAL.has(rec.snapshot.status)) return false;
    this.tasks.delete(taskId);
    return true;
  }

  // освободить воркеры, отклонить незавершённые задачи и удалить все записи
  dispose(): void {
    this.disposed = true;
    for (const id of [...this.queue]) this.cancelTask(id);
    for (const rec of this.tasks.values()) {
      if (!TERMINAL.has(rec.snapshot.status)) {
        rec.cancelRequested = true; // локальный пайплайн увидит и остановится
        this.finishCancel(rec);
      }
    }
    for (const slot of this.slots) {
      slot.dead = true;
      slot.worker.terminate();
    }
    this.slots.length = 0;
    this.queue.length = 0;
    this.tasks.clear(); // терминальные записи и их Blob-результаты не удерживаются
  }

  private pump(): void {
    while (this.runningCount < this.options.maxConcurrency && this.queue.length > 0) {
      const id = this.queue.shift()!;
      const rec = this.tasks.get(id);
      if (!rec || rec.cancelRequested) continue;
      this.runningCount++;
      void this.execute(rec).finally(() => {
        this.runningCount--;
        this.pump();
      });
    }
  }

  private async execute(rec: TaskRecord): Promise<void> {
    let slot: WorkerSlot | null = null;
    const timeoutMs = this.options.taskTimeoutMs;
    // дедлайн активной обработки стартует при выходе из очереди
    const timer =
      timeoutMs > 0 ? setTimeout(() => this.timeoutTask(rec, timeoutMs), timeoutMs) : null;
    rec.queueMs = performance.now() - rec.createdAt;
    try {
      slot = this.options.disableWorkers || this.workersBroken
        ? null
        : await this.acquireSlot(rec.snapshot.taskId);
      if (rec.cancelRequested || rec.timedOut || rec.source == null) {
        this.finishCancel(rec); // при timedOut статус уже error — вызов no-op
        return;
      }
      const tNorm = performance.now();
      const { src, transfer } = await this.normalizeSource(rec.source, slot?.caps ?? null);
      rec.normalizeMs = performance.now() - tNorm;
      if (rec.cancelRequested || rec.timedOut) {
        this.finishCancel(rec);
        return;
      }
      if (slot) {
        await this.runOnWorker(rec, slot, src, transfer);
        slot = null; // busy снят обработчиком done/fail
      } else {
        await this.runLocally(rec, src);
      }
    } catch (e) {
      if (rec.cancelRequested || e instanceof CancelledError) this.finishCancel(rec);
      else this.finishError(rec, e instanceof Error ? e.message : String(e));
    } finally {
      if (timer) clearTimeout(timer);
      if (slot && slot.busy === rec.snapshot.taskId) slot.busy = null;
    }
  }

  // таймаут — это error с понятным сообщением, а не cancelled (отмену запрашивает пользователь)
  private timeoutTask(rec: TaskRecord, timeoutMs: number): void {
    if (TERMINAL.has(rec.snapshot.status)) return;
    rec.timedOut = true;
    if (rec.slot) {
      const msg: MainToWorker = { t: 'cancel', id: rec.snapshot.taskId };
      rec.slot.worker.postMessage(msg);
    }
    this.finishError(
      rec,
      `Задача не уложилась в лимит ${timeoutMs} мс активной обработки и была остановлена`,
    );
  }

  private async acquireSlot(taskId: string): Promise<WorkerSlot | null> {
    const free = this.slots.find((s) => s.busy === null && !s.dead);
    if (free) {
      free.busy = taskId; // резервируем синхронно, до любых await (иначе гонка)
      try {
        await free.ready;
        return free;
      } catch {
        free.busy = null; // слот изъят discardSlot-ом; ниже поднимем нового исполнителя
      }
    }
    // внешний worker → однократный retry с blob-воркером → локальный fallback
    while (!this.workersBroken && !this.disposed) {
      if (this.slots.length >= this.options.maxConcurrency) return null; // живые заняты
      const kind: WorkerSlot['kind'] = this.externalWorkerBroken
        ? 'worker-blob'
        : 'worker-external';
      const slot = this.spawnWorker(kind);
      if (!slot) {
        this.notePreReadyFailure(kind);
        continue;
      }
      slot.busy = taskId;
      try {
        await slot.ready;
        return slot;
      } catch {
        slot.busy = null;
        this.notePreReadyFailure(kind);
      }
    }
    return null;
  }

  // pre-ready сбой: после внешнего файла пробуем blob; после blob воркеров нет совсем
  private notePreReadyFailure(kind: WorkerSlot['kind']): void {
    if (kind === 'worker-external') this.externalWorkerBroken = true;
    else this.workersBroken = true;
  }

  private spawnWorker(kind: WorkerSlot['kind']): WorkerSlot | null {
    let worker: Worker;
    try {
      if (kind === 'worker-external') {
        worker = new Worker(this.workerScriptUrl);
      } else {
        const blob = new Blob([workerSource as string], { type: 'text/javascript' });
        const url = URL.createObjectURL(blob);
        try {
          worker = new Worker(url);
        } finally {
          // URL нужен только на время старта
          setTimeout(() => URL.revokeObjectURL(url), 10_000);
        }
      }
    } catch {
      return null; // синхронный запрет (CSP worker-src и т.п.)
    }
    const slot: WorkerSlot = {
      worker,
      kind,
      caps: null,
      busy: null,
      dead: false,
      ready: undefined as unknown as Promise<WorkerCaps>,
    };
    slot.ready = new Promise<WorkerCaps>((resolve, reject) => {
      const timer = setTimeout(() => onFatal('Воркер не ответил (ready timeout)'), 15_000);
      worker.addEventListener('message', (ev: MessageEvent<WorkerToMain>) => {
        if (ev.data?.t === 'ready') {
          clearTimeout(timer);
          slot.caps = ev.data.caps;
          resolve(ev.data.caps);
        } else {
          this.routeWorkerMessage(slot, ev.data);
        }
      });
      const onFatal = (msg: string) => {
        clearTimeout(timer);
        if (slot.caps === null) {
          // до ready: изъять слот молча — acquireSlot переиграет задачу на другом исполнителе
          reject(new Error(msg));
          this.discardSlot(slot);
        } else {
          this.failSlot(slot, msg); // после ready: только его активная задача завершается ошибкой
        }
      };
      worker.addEventListener('error', (e) =>
        onFatal(`Воркер аварийно завершился: ${e.message || 'ошибка'}`),
      );
      worker.addEventListener('messageerror', () =>
        onFatal('Воркер: ошибка десериализации сообщения'),
      );
    });
    const initMsg: MainToWorker = { t: 'init', assets: this.assets };
    worker.postMessage(initMsg);
    this.slots.push(slot);
    return slot;
  }

  // изъять слот из ротации и погасить воркер; задачи не трогает
  private discardSlot(slot: WorkerSlot): void {
    if (slot.dead) return;
    slot.dead = true;
    const idx = this.slots.indexOf(slot);
    if (idx >= 0) this.slots.splice(idx, 1);
    try {
      slot.worker.terminate();
    } catch {}
  }

  // воркер умер после ready: изъять слот, завершить его задачу ошибкой
  private failSlot(slot: WorkerSlot, message: string): void {
    if (slot.dead) return;
    const busyTask = slot.busy;
    slot.busy = null;
    this.discardSlot(slot);
    if (busyTask) {
      const rec = this.tasks.get(busyTask);
      if (rec) this.finishError(rec, message);
    }
  }

  private routeWorkerMessage(slot: WorkerSlot, msg: WorkerToMain): void {
    switch (msg.t) {
      case 'progress': {
        const rec = this.tasks.get(msg.id);
        if (rec && !TERMINAL.has(rec.snapshot.status)) {
          this.setStatus(rec, msg.status, msg.progress);
        }
        break;
      }
      case 'analyzed': {
        const rec = this.tasks.get(msg.id);
        if (rec && !TERMINAL.has(rec.snapshot.status)) {
          rec.snapshot.params = msg.params;
          this.emit(rec);
        }
        break;
      }
      case 'done': {
        const rec = this.tasks.get(msg.id);
        if (slot.busy === msg.id) slot.busy = null;
        if (rec) {
          // отмена уже обещана вызывающему — результат гонки отбрасываем
          if (rec.cancelRequested) {
            this.finishCancel(rec);
          } else {
            this.finishDone(rec, {
              taskId: msg.id,
              blob: msg.blob ?? new Blob([]),
              width: msg.width,
              height: msg.height,
              outputType: msg.outputType,
              params: msg.params,
              timings: msg.timings,
            });
          }
        }
        break;
      }
      case 'fail': {
        const rec = this.tasks.get(msg.id);
        if (slot.busy === msg.id) slot.busy = null;
        if (rec) {
          if (msg.code === 'cancelled') this.finishCancel(rec);
          else this.finishError(rec, msg.message ?? 'Неизвестная ошибка');
        }
        break;
      }
      case 'rpc:req':
        void this.handleRpc(slot, msg.rpc, msg.op, msg.data);
        break;
    }
  }

  private async handleRpc(
    slot: WorkerSlot,
    rpc: number,
    op: 'decodeBlob' | 'encodePixels',
    data: unknown,
  ): Promise<void> {
    let reply: MainToWorker;
    const transfer: Transferable[] = [];
    try {
      if (op === 'decodeBlob') {
        const d = data as { blob?: Blob; buf?: ArrayBuffer; mime?: string };
        const blob =
          d.blob ?? new Blob([d.buf! as BlobPart], { type: d.mime || '' });
        const raw = await blobToRaw(blob, this.options.maxPixels);
        const buf = raw.data.buffer as ArrayBuffer;
        reply = {
          t: 'rpc:res',
          rpc,
          ok: true,
          data: { buf, width: raw.width, height: raw.height },
        };
        transfer.push(buf);
      } else {
        const d = data as {
          buf: ArrayBuffer;
          width: number;
          height: number;
          type: string;
          quality: number;
        };
        const raw: RawImage = {
          data: new Uint8ClampedArray(d.buf),
          width: d.width,
          height: d.height,
        };
        const res = await rawToBlob(raw, d.type, d.quality);
        reply = { t: 'rpc:res', rpc, ok: true, data: res };
      }
    } catch (e) {
      reply = {
        t: 'rpc:res',
        rpc,
        ok: false,
        err: e instanceof Error ? e.message : String(e),
      };
    }
    slot.worker.postMessage(reply, transfer);
  }

  private async runOnWorker(
    rec: TaskRecord,
    slot: WorkerSlot,
    src: WorkerSrc,
    transfer: Transferable[],
  ): Promise<void> {
    rec.slot = slot; // busy зарезервирован в acquireSlot
    const msg: MainToWorker = {
      t: 'task',
      id: rec.snapshot.taskId,
      src: src as never,
      opts: this.workOpts(rec),
    };
    try {
      slot.worker.postMessage(msg, transfer);
    } catch (e) {
      if (slot.busy === rec.snapshot.taskId) slot.busy = null;
      rec.slot = null;
      throw e;
    }
    await rec.result.promise.catch(() => undefined);
    rec.slot = null;
  }

  private workOpts(rec: TaskRecord): WorkOpts {
    return {
      outputType: rec.opts.outputType,
      quality: rec.opts.quality,
      strength: rec.opts.strength,
      mode: rec.opts.mode,
      params: rec.opts.params,
      disableWebGL: this.options.disableWebGL,
      disableSafetyGate: this.options.disableSafetyGate,
      maxPixels: this.options.maxPixels,
      maxInputBytes: this.options.maxInputBytes,
    };
  }

  private loadModelLocal(): Promise<NNModel> {
    if (!this.localModel) {
      this.localModel = (async () => {
        const [mResp, bResp] = await Promise.all([
          fetch(this.assets.modelJsonUrl),
          fetch(this.assets.modelBinUrl),
        ]);
        if (!mResp.ok || !bResp.ok) {
          throw new Error(
            `Не удалось загрузить модель (${mResp.status}/${bResp.status})`,
          );
        }
        return new NNModel(
          (await mResp.json()) as ModelManifest,
          await bResp.arrayBuffer(),
        );
      })().catch((e) => {
        this.localModel = null;
        throw e;
      });
    }
    return this.localModel;
  }

  private async runLocally(rec: TaskRecord, src: WorkerSrc): Promise<void> {
    const id = rec.snapshot.taskId;
    try {
      const out = await runPipeline(src, this.workOpts(rec), {
        caps: { decode: false, offscreen2d: false, webgl2: false, encode: false },
        maxPixels: this.options.maxPixels,
        cpuChunkPx: 250_000,
        loadModel: () => this.loadModelLocal(),
        decodeHeic: decodeHeicFactory(
          this.assets.heicJsUrl,
          this.assets.heicWasmUrl,
          this.options.maxPixels,
        ),
        rpcDecode: async (d) => {
          const blob = d.blob ?? new Blob([d.buf! as BlobPart], { type: d.mime || '' });
          return blobToRaw(blob, this.options.maxPixels);
        },
        rpcEncode: (raw, type, quality) => rawToBlob(raw, type, quality),
        bitmapToRaw: (bmp) => {
          try {
            return this.drawableToRaw(bmp); // битмап в WorkerSrc — наш клон, источник пользователя не трогаем
          } finally {
            bmp.close();
          }
        },
        fetchUrl: async (url) => {
          const resp = await fetch(url);
          if (!resp.ok) throw new Error(`HTTP ${resp.status} при загрузке ${url}`);
          return responseToLimitedBlob(resp, this.options.maxInputBytes, 'URL-источник');
        },
        isCancelled: () => rec.cancelRequested || rec.timedOut,
        yieldNow: () => new Promise((r) => setTimeout(r, 0)),
        report: (status, progress, params) => {
          if (params) rec.snapshot.params = params;
          this.setStatus(rec, status, progress);
        },
      });
      if (rec.cancelRequested) {
        // отмена, пришедшая между последней проверкой пайплайна и завершением
        this.finishCancel(rec);
        return;
      }
      this.finishDone(rec, {
        taskId: id,
        blob: out.blob ?? new Blob([]),
        width: out.width,
        height: out.height,
        outputType: out.outputType,
        params: out.params,
        timings: out.timings,
      });
    } catch (e) {
      if (e instanceof CancelledError || rec.cancelRequested) this.finishCancel(rec);
      else this.finishError(rec, e instanceof Error ? e.message : String(e));
    }
  }

  // лимиты площади/байтов проверяются здесь — до копий буферов и до передачи в воркер
  private async normalizeSource(
    source: ImageSource,
    caps: WorkerCaps | null,
  ): Promise<{ src: WorkerSrc; transfer: Transferable[] }> {
    if (typeof source === 'string') {
      return {
        src: {
          url: new URL(
            source,
            typeof document !== 'undefined' ? document.baseURI : undefined,
          ).href,
        },
        transfer: [],
      };
    }
    if (source instanceof Blob) {
      assertInputByteLength(source.size, this.options.maxInputBytes);
      return { src: { blob: source, mime: source.type }, transfer: [] };
    }
    if (source instanceof ArrayBuffer) {
      assertInputByteLength(source.byteLength, this.options.maxInputBytes);
      const buf = source.slice(0); // не detach-им буфер пользователя
      return { src: { bytes: new Uint8Array(buf) }, transfer: [buf] };
    }
    if (ArrayBuffer.isView(source)) {
      const view = source as Uint8Array;
      assertInputByteLength(view.byteLength, this.options.maxInputBytes);
      const buf = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
      return { src: { bytes: new Uint8Array(buf) }, transfer: [buf as ArrayBuffer] };
    }
    if (typeof ImageData !== 'undefined' && source instanceof ImageData) {
      assertPixelLimit(source.width, source.height, this.options.maxPixels);
      const copy = new Uint8ClampedArray(source.data); // копия: не портим ImageData
      return {
        src: {
          pixels: { data: copy, width: source.width, height: source.height },
        },
        transfer: [copy.buffer],
      };
    }
    if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
      assertPixelLimit(source.width, source.height, this.options.maxPixels);
      if (caps?.offscreen2d) {
        const clone = await createImageBitmap(source); // не detach-им bitmap пользователя
        return { src: { bitmap: clone }, transfer: [clone] };
      }
      return { src: { pixels: this.drawableToRaw(source) }, transfer: [] };
    }
    if (
      typeof HTMLImageElement !== 'undefined' &&
      source instanceof HTMLImageElement
    ) {
      if (source.decode) await source.decode();
      assertPixelLimit(source.naturalWidth, source.naturalHeight, this.options.maxPixels);
      if (typeof createImageBitmap === 'function' && caps?.offscreen2d) {
        const bmp = await createImageBitmap(source);
        return { src: { bitmap: bmp }, transfer: [bmp] };
      }
      return { src: { pixels: this.drawableToRaw(source) }, transfer: [] };
    }
    if (
      typeof HTMLCanvasElement !== 'undefined' &&
      source instanceof HTMLCanvasElement
    ) {
      assertPixelLimit(source.width, source.height, this.options.maxPixels);
      const ctx = source.getContext('2d');
      if (!ctx) throw new Error('Canvas без 2D-контекста не поддерживается');
      // getImageData уже возвращает свежий буфер — вторая копия не нужна
      const im = ctx.getImageData(0, 0, source.width, source.height);
      return {
        src: { pixels: { data: im.data, width: im.width, height: im.height } },
        transfer: [im.data.buffer],
      };
    }
    throw new Error('Неподдерживаемый тип источника изображения');
  }

  private drawableToRaw(img: ImageBitmap | HTMLImageElement): RawImage {
    const w = 'naturalWidth' in img ? img.naturalWidth : img.width;
    const h = 'naturalHeight' in img ? img.naturalHeight : img.height;
    assertPixelLimit(w, h, this.options.maxPixels); // до аллокации canvas
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas 2D недоступен');
    ctx.drawImage(img, 0, 0);
    const im = ctx.getImageData(0, 0, w, h);
    canvas.width = 1;
    canvas.height = 1;
    return { data: im.data, width: im.width, height: im.height };
  }

  private setStatus(rec: TaskRecord, status: TaskStatus, progress: number): void {
    const s = rec.snapshot;
    if (TERMINAL.has(s.status)) return;
    const p = Math.max(s.progress, Math.min(1, progress));
    // дросселирование: шаг ≥1% или смена статуса
    if (status === s.status && p - s.progress < 0.01) return;
    s.status = status;
    s.stage = status; // сюда приходят только стадии конвейера — терминалы идут через finish*
    s.progress = p;
    this.emit(rec);
  }

  private finishDone(rec: TaskRecord, result: EnhanceResult): void {
    const s = rec.snapshot;
    if (TERMINAL.has(s.status)) return;
    const timings: TaskTimings = {
      ...result.timings,
      pipelineMs: result.timings.totalMs, // чистое время конвейера у исполнителя
      queueMs: rec.queueMs,
      normalizeMs: rec.normalizeMs,
      totalMs: performance.now() - rec.createdAt, // честный wall-clock задачи
    };
    result.timings = timings;
    s.status = 'done';
    s.progress = 1;
    s.params = { ...result.params }; // снапшот не делит объекты с результатом
    s.timings = { ...timings };
    rec.source = null; // не удерживаем исходник после завершения
    // сначала resolve, потом событие: бросивший колбэк не должен подвесить getResult
    rec.result.resolve(result);
    this.emit(rec);
  }

  private finishCancel(rec: TaskRecord): void {
    const s = rec.snapshot;
    if (TERMINAL.has(s.status)) return;
    s.status = 'cancelled';
    rec.source = null;
    rec.result.reject(new CancelledError());
    this.emit(rec);
  }

  private finishError(rec: TaskRecord, message: string): void {
    const s = rec.snapshot;
    if (TERMINAL.has(s.status)) return;
    s.status = 'error';
    s.error = message;
    rec.source = null;
    rec.result.reject(new Error(message));
    this.emit(rec);
  }

  private emit(rec: TaskRecord): void {
    const snapshot = snapshotCopy(rec.snapshot);
    this.dispatchEvent(new CustomEvent('taskstatuschange', { detail: snapshot }));
    try {
      this.options.onStatusChange?.(snapshot);
    } catch (e) {
      console.error('PixelBoost: исключение в onStatusChange', e);
    }
    try {
      rec.onProgress?.(snapshot);
    } catch (e) {
      console.error('PixelBoost: исключение в onProgress', e);
    }
  }
}

export default ImageEnhancer;
