import { DEFAULT_MAX_INPUT_BYTES, DEFAULT_MAX_PIXELS } from './shared-const';
import type {
  EnhanceParams,
  EnhancerOptions,
  OutputType,
  RawImage,
  TaskOptions,
} from './types';

export type NormalizedTaskOptions = TaskOptions &
  Required<Pick<TaskOptions, 'outputType' | 'quality' | 'strength'>>;

export type NormalizedEnhancerOptions = EnhancerOptions &
  Required<
    Pick<
      EnhancerOptions,
      | 'maxConcurrency'
      | 'disableWorkers'
      | 'disableWebGL'
      | 'disableSafetyGate'
      | 'maxPixels'
      | 'maxInputBytes'
      | 'taskTimeoutMs'
    >
  >;

const OUTPUT_TYPES: ReadonlySet<string> = new Set<OutputType>([
  'auto',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

// нарушение лимита площади/байтов — отличимо от сбоя декодера по name (переживает бандлинг)
export class LimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LimitError';
  }
}

export function isLimitError(e: unknown): boolean {
  return e instanceof Error && e.name === 'LimitError';
}

function assertPositiveSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} должен быть положительным безопасным целым числом`);
  }
  return value;
}

function assertBoolean(value: unknown, name: string): void {
  if (typeof value !== 'boolean') throw new TypeError(`${name} должен быть boolean`);
}

function assertOptionalFunction(value: unknown, name: string): void {
  if (value !== undefined && typeof value !== 'function') {
    throw new TypeError(`${name} должен быть функцией`);
  }
}

function normalizeParams(value: EnhanceParams): EnhanceParams {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('params должен содержать brightness, contrast и saturation');
  }
  const params = value as EnhanceParams;
  for (const key of ['brightness', 'contrast', 'saturation'] as const) {
    const channel = params[key];
    if (!Number.isFinite(channel) || channel < 1 / 3 || channel > 3) {
      throw new RangeError(`params.${key} должен быть конечным числом в диапазоне [1/3, 3]`);
    }
  }
  return {
    brightness: params.brightness,
    contrast: params.contrast,
    saturation: params.saturation,
  };
}

function assertAbortSignal(value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('signal должен быть AbortSignal');
  }
  const candidate = value as { aborted?: unknown; addEventListener?: unknown };
  if (typeof candidate.aborted !== 'boolean' || typeof candidate.addEventListener !== 'function') {
    throw new TypeError('signal должен быть AbortSignal');
  }
}

export function assertPixelLimit(width: number, height: number, maxPixels: number): number {
  assertPositiveSafeInteger(maxPixels, 'maxPixels');
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw new LimitError(`Некорректные размеры изображения: ${width}×${height}`);
  }
  const pixels = width * height;
  if (!Number.isSafeInteger(pixels) || !Number.isSafeInteger(pixels * 4)) {
    throw new LimitError(`Некорректные размеры изображения: ${width}×${height}`);
  }
  if (pixels > maxPixels) {
    throw new LimitError(
      `Изображение ${width}×${height} (${(pixels / 1e6).toFixed(1)} Мпк) больше поддерживаемых ` +
        `${(maxPixels / 1e6).toFixed(1)} Мпк`,
    );
  }
  return pixels;
}

export function assertRawImage(raw: RawImage, maxPixels: number): void {
  if (!(raw.data instanceof Uint8ClampedArray)) {
    throw new TypeError('RGBA-буфер должен быть Uint8ClampedArray');
  }
  const pixels = assertPixelLimit(raw.width, raw.height, maxPixels);
  const expectedBytes = pixels * 4;
  if (raw.data.byteLength !== expectedBytes) {
    throw new Error(
      `RGBA-буфер имеет неверную длину: ${raw.data.byteLength}, ожидалось ${expectedBytes}`,
    );
  }
}

export function assertInputByteLength(
  byteLength: number,
  maxInputBytes: number,
  label = 'Входное изображение',
): number {
  assertPositiveSafeInteger(maxInputBytes, 'maxInputBytes');
  if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
    throw new LimitError(`${label}: некорректный размер ${byteLength} байт`);
  }
  if (byteLength > maxInputBytes) {
    throw new LimitError(
      `${label}: размер ${byteLength} байт превышает лимит ${maxInputBytes} байт`,
    );
  }
  return byteLength;
}

export function normalizeTaskOptions(options: TaskOptions = {}): NormalizedTaskOptions {
  const outputType = options.outputType ?? 'auto';
  if (!OUTPUT_TYPES.has(outputType)) {
    throw new RangeError(`outputType не поддерживается: ${String(outputType)}`);
  }

  const quality = options.quality ?? 0.92;
  if (!Number.isFinite(quality) || quality < 0 || quality > 1) {
    throw new RangeError('quality должен быть конечным числом в диапазоне [0, 1]');
  }

  const strength = options.strength ?? 1;
  if (!Number.isFinite(strength) || strength < 0 || strength > 2) {
    throw new RangeError('strength должен быть конечным числом в диапазоне [0, 2]');
  }

  if (options.analyzeOnly !== undefined) assertBoolean(options.analyzeOnly, 'analyzeOnly');
  if (options.fileName !== undefined && typeof options.fileName !== 'string') {
    throw new TypeError('fileName должен быть строкой');
  }
  assertOptionalFunction(options.onProgress, 'onProgress');
  assertAbortSignal(options.signal);

  return {
    ...options,
    ...(options.params === undefined ? {} : { params: normalizeParams(options.params) }),
    outputType: outputType as OutputType,
    quality,
    strength,
  };
}

export function normalizeEnhancerOptions(
  options: EnhancerOptions = {},
): NormalizedEnhancerOptions {
  if (options.assetsBaseUrl !== undefined && typeof options.assetsBaseUrl !== 'string') {
    throw new TypeError('assetsBaseUrl должен быть строкой');
  }
  if (options.workerUrl !== undefined && typeof options.workerUrl !== 'string') {
    throw new TypeError('workerUrl должен быть строкой');
  }
  const maxConcurrency = assertPositiveSafeInteger(
    options.maxConcurrency ?? 2,
    'maxConcurrency',
  );
  const maxPixels = assertPositiveSafeInteger(options.maxPixels ?? DEFAULT_MAX_PIXELS, 'maxPixels');
  const maxInputBytes = assertPositiveSafeInteger(
    options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES,
    'maxInputBytes',
  );
  const taskTimeoutMs = options.taskTimeoutMs ?? 30_000;
  if (!Number.isSafeInteger(taskTimeoutMs) || taskTimeoutMs < 0) {
    throw new RangeError('taskTimeoutMs должен быть неотрицательным целым числом миллисекунд');
  }
  const disableWorkers = options.disableWorkers ?? false;
  const disableWebGL = options.disableWebGL ?? false;
  const disableSafetyGate = options.disableSafetyGate ?? false;
  assertBoolean(disableWorkers, 'disableWorkers');
  assertBoolean(disableWebGL, 'disableWebGL');
  assertBoolean(disableSafetyGate, 'disableSafetyGate');
  assertOptionalFunction(options.onStatusChange, 'onStatusChange');

  return {
    ...options,
    maxConcurrency,
    disableWorkers,
    disableWebGL,
    disableSafetyGate,
    maxPixels,
    maxInputBytes,
    taskTimeoutMs,
  };
}

export async function responseToLimitedBlob(
  response: Response,
  maxInputBytes: number,
  label = 'URL-источник',
): Promise<Blob> {
  const declaredHeader = response.headers.get('content-length')?.trim();
  if (declaredHeader && /^\d+$/.test(declaredHeader)) {
    const declared = Number(declaredHeader);
    assertInputByteLength(declared, maxInputBytes, label);
  }

  if (!response.body) {
    const blob = await response.blob();
    assertInputByteLength(blob.size, maxInputBytes, label);
    return blob;
  }

  const chunks: BlobPart[] = [];
  const reader = response.body.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      try {
        assertInputByteLength(total, maxInputBytes, label);
      } catch (limitError) {
        try {
          await reader.cancel(limitError);
        } catch (cleanupError) {
          console.warn('PixelBoost: не удалось остановить загрузку слишком большого файла', cleanupError);
        }
        throw limitError;
      }
      chunks.push(value as Uint8Array<ArrayBuffer>);
    }
  } finally {
    reader.releaseLock();
  }
  const blob = new Blob(chunks, {
    type: response.headers.get('content-type') ?? '',
  });
  assertInputByteLength(blob.size, maxInputBytes, label);
  return blob;
}
