export type TaskStatus =
  | 'queued'
  | 'decoding'
  | 'analyzing'
  | 'enhancing'
  | 'encoding'
  | 'done'
  | 'error'
  | 'cancelled';

// параметры коррекции; 1.0 = без изменений. диапазон модели: [1/3, 3]
export interface EnhanceParams {
  brightness: number;
  contrast: number;
  saturation: number;
}

export interface TaskTimings {
  // ожидание в очереди: от createTask до начала обработки
  queueMs?: number;
  // нормализация источника (копии/битмапы) до передачи исполнителю
  normalizeMs?: number;
  decodeMs?: number;
  analyzeMs?: number;
  applyMs?: number;
  encodeMs?: number;
  // чистое время конвейера decode→encode у исполнителя
  pipelineMs?: number;
  // полный wall-clock: от createTask до терминального статуса
  totalMs?: number;
}

export interface TaskSnapshot {
  taskId: string;
  status: TaskStatus;
  // последняя достигнутая стадия конвейера; на терминальных статусах сохраняется
  // (после error видно, на какой стадии задача упала)
  stage: TaskStatus;
  // интегральный прогресс 0..1, монотонно неубывающий
  progress: number;
  // подобранные (или заданные) параметры — появляются после стадии analyzing
  params?: EnhanceParams;
  error?: string;
  timings?: TaskTimings;
  fileName?: string;
}

export interface EnhanceResult {
  taskId: string;
  blob: Blob;
  width: number;
  height: number;
  outputType: string;
  params: EnhanceParams;
  timings: TaskTimings;
}

export type ImageSource =
  | Blob
  | ArrayBuffer
  | Uint8Array
  | ImageData
  | ImageBitmap
  | HTMLImageElement
  | HTMLCanvasElement
  | string; // URL

export type OutputType = 'auto' | 'image/jpeg' | 'image/png' | 'image/webp';

export interface TaskOptions {
  outputType?: OutputType;
  // качество кодирования JPEG/WebP, 0..1 (по умолчанию 0.92)
  quality?: number;
  // сила коррекции: 0 — без изменений, 1 — как предсказано, до 2
  strength?: number;
  // явные параметры: пропустить анализ и применить их (метод applyParams)
  params?: EnhanceParams;
  // только анализ без применения (метод analyze)
  analyzeOnly?: boolean;
  signal?: AbortSignal;
  fileName?: string;
  onProgress?: (snapshot: TaskSnapshot) => void;
}

export interface EnhancerOptions {
  // база для model.json / model.bin / heic-декодера; по умолчанию — рядом со скриптом
  assetsBaseUrl?: string;
  // одновременно обрабатываемых задач (по умолчанию 2)
  maxConcurrency?: number;
  // запретить Web Workers (отладка/CSP) — всё в главном потоке с чанкованием
  disableWorkers?: boolean;
  // запретить WebGL-применение (отладка) — CPU-путь
  disableWebGL?: boolean;
  // максимальная площадь входного изображения; по умолчанию 16.7 Мпк
  maxPixels?: number;
  // максимальный размер закодированного входа; по умолчанию 128 МиБ
  maxInputBytes?: number;
  // явный URL внешнего файла воркера; по умолчанию pixelboost.worker.js рядом с ассетами
  workerUrl?: string;
  // отключить демпфирование коррекции на экстремальных (почти чёрных/белых/
  // бесструктурных) кадрах; по умолчанию гейт включён
  disableSafetyGate?: boolean;
  // лимит активной обработки одной задачи в мс (по умолчанию 30 000); 0 — без лимита
  taskTimeoutMs?: number;
  onStatusChange?: (snapshot: TaskSnapshot) => void;
}

// способ исполнения задач: внешний worker → blob-worker → главный поток
export type ExecutionKind = 'worker-external' | 'worker-blob' | 'main' | 'none';

export interface EnhancerDiagnostics {
  // каким исполнителем обслуживаются задачи; 'none' — исполнитель ещё не поднимался
  execution: ExecutionKind;
  // воркеры недоступны (CSP/сбой) — работаем в главном потоке
  workersBroken: boolean;
  version: string;
}

// внутреннее представление изображения (без DOM-типов — работает и в Node)
export interface RawImage {
  data: Uint8ClampedArray; // RGBA
  width: number;
  height: number;
}

// статистики миниатюры, подаваемые в сеть
export interface ThumbStats {
  thumb: Float32Array; // 224*224*3, RGB channels-last, [0..1]
  features: Float32Array; // 169
  mu0: number;
}

// протокол main <-> worker

// источник задачи после нормализации: ровно одно из полей blob/bytes/pixels/bitmap/url
export interface WorkerSrc {
  blob?: Blob;
  bytes?: Uint8Array;
  pixels?: RawImage;
  bitmap?: ImageBitmap;
  url?: string;
  mime?: string;
}

export interface WorkOpts {
  outputType: OutputType;
  quality: number;
  strength: number;
  mode: 'enhance' | 'analyze' | 'apply';
  params?: EnhanceParams;
  disableWebGL?: boolean;
  disableSafetyGate?: boolean;
  maxPixels: number;
  maxInputBytes: number;
}

export interface AssetUrls {
  modelJsonUrl: string;
  modelBinUrl: string;
  heicJsUrl: string;
  heicWasmUrl: string;
}

export type MainToWorker =
  | { t: 'init'; assets: AssetUrls }
  | { t: 'task'; id: string; src: WorkerSrc; opts: WorkOpts }
  | { t: 'cancel'; id: string }
  | { t: 'rpc:res'; rpc: number; ok: boolean; data?: unknown; err?: string };

export type WorkerToMain =
  | { t: 'ready'; caps: WorkerCaps }
  | { t: 'progress'; id: string; status: TaskStatus; progress: number }
  | { t: 'analyzed'; id: string; params: EnhanceParams }
  | {
      t: 'done';
      id: string;
      blob: Blob | null;
      pixels?: { buf: ArrayBuffer; width: number; height: number };
      width: number;
      height: number;
      params: EnhanceParams;
      timings: TaskTimings;
      outputType: string;
    }
  | { t: 'fail'; id: string; code: 'cancelled' | 'error'; message?: string }
  | { t: 'rpc:req'; rpc: number; op: 'decodeBlob' | 'encodePixels'; data: unknown };

export interface WorkerCaps {
  decode: boolean; // createImageBitmap(Blob) в воркере
  offscreen2d: boolean;
  webgl2: boolean;
  encode: boolean; // OffscreenCanvas.convertToBlob
}

export class CancelledError extends Error {
  constructor(msg = 'Task was cancelled') {
    super(msg);
    this.name = 'CancelledError';
  }
}
