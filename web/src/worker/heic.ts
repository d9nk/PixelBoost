// ленивая загрузка libheif (поставляется отдельными файлами): в воркере importScripts, в главном потоке script-тег

import type { RawImage } from '../types';
import { assertPixelLimit } from '../validation';

declare function importScripts(...urls: string[]): void;

// используемая поверхность libheif-js; upstream не поставляет типы
export interface HeifImage {
  get_width(): number;
  get_height(): number;
  is_primary?(): boolean;
  display(
    target: { data: Uint8ClampedArray; width: number; height: number },
    done: (value: unknown) => void,
  ): void;
  free(): void;
}

export interface HeifDecoderInstance {
  // heif_context: wrapper выделяет его в decode() и сам никогда не освобождает
  decoder: unknown;
  decode(bytes: Uint8Array): HeifImage[];
}

export interface HeifLibrary {
  HeifDecoder: new () => HeifDecoderInstance;
  heif_context_free?(ctx: unknown): void;
}

type HeifModuleFactory = (opts: { locateFile(file: string): string }) => HeifLibrary | Promise<HeifLibrary>;

let heifLib: Promise<HeifLibrary> | null = null;

function loadScriptMain(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = url;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Не удалось загрузить ${url}`));
    document.head.appendChild(s);
  });
}

async function loadHeif(jsUrl: string, wasmUrl: string): Promise<HeifLibrary> {
  const g = globalThis as { libheif?: HeifLibrary | HeifModuleFactory };
  if (typeof g.libheif === 'undefined') {
    if (typeof importScripts === 'function') {
      importScripts(jsUrl);
    } else if (typeof document !== 'undefined') {
      await loadScriptMain(jsUrl);
    } else {
      throw new Error('HEIC: нет способа загрузить декодер');
    }
  }
  let candidate: HeifLibrary | HeifModuleFactory | Promise<HeifLibrary> | undefined = g.libheif;
  if (typeof candidate === 'function') {
    candidate = candidate({
      locateFile: (f: string) => (f.endsWith('.wasm') ? wasmUrl : f),
    });
  }
  const lib = (await candidate) as (HeifLibrary & { ready?: Promise<unknown> }) | undefined;
  if (lib?.ready && typeof lib.ready.then === 'function') await lib.ready;
  if (!lib || typeof lib.HeifDecoder !== 'function') {
    throw new Error('HEIC: декодер не инициализировался');
  }
  return lib;
}

let warnedNoPrimaryApi = false;

function isPrimaryImage(img: HeifImage): boolean {
  if (typeof img.is_primary !== 'function') return false;
  try {
    return img.is_primary() === true;
  } catch (probeError) {
    // wasm-сборка без экспорта heif_image_handle_is_primary_image: метод есть, вызов падает
    if (!warnedNoPrimaryApi) {
      warnedNoPrimaryApi = true;
      console.warn('PixelBoost: libheif не отдаёт primary-флаг, используется первый кадр', probeError);
    }
    return false;
  }
}

// декодирование primary-кадра с проверкой площади до аллокации RGBA; освобождает кадры и heif_context
export async function decodeHeicWithLibrary(
  lib: HeifLibrary,
  bytes: Uint8Array,
  maxPixels: number,
): Promise<RawImage> {
  const decoder = new lib.HeifDecoder();
  let images: HeifImage[] = [];
  try {
    images = decoder.decode(bytes) ?? [];
    if (images.length === 0) {
      throw new Error('HEIC: файл не содержит изображений или повреждён');
    }
    const primary = images.find(isPrimaryImage) ?? images[0];
    const width = primary.get_width();
    const height = primary.get_height();
    const pixels = assertPixelLimit(width, height, maxPixels);
    const data = new Uint8ClampedArray(pixels * 4);
    const ok = await new Promise<boolean>((resolve) => {
      primary.display({ data, width, height }, (res) => resolve(res != null));
    });
    if (!ok) throw new Error('HEIC: ошибка декодирования кадра');
    return { data, width, height };
  } finally {
    // подчистка не должна маскировать исходную ошибку декодирования
    for (const img of images) {
      try {
        img.free();
      } catch (cleanupError) {
        console.warn('PixelBoost: не удалось освободить HEIC-кадр', cleanupError);
      }
    }
    try {
      if (decoder.decoder != null) lib.heif_context_free?.(decoder.decoder);
    } catch (cleanupError) {
      console.warn('PixelBoost: не удалось освободить HEIC-контекст', cleanupError);
    }
  }
}

export function decodeHeicFactory(jsUrl: string, wasmUrl: string, maxPixels: number) {
  return async function decodeHeic(bytes: Uint8Array): Promise<RawImage> {
    if (!heifLib) {
      heifLib = loadHeif(jsUrl, wasmUrl).catch((e) => {
        heifLib = null; // не кэшируем неудачу
        throw e;
      });
    }
    const lib = await heifLib;
    return decodeHeicWithLibrary(lib, bytes, maxPixels);
  };
}
