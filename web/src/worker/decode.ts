// декодирование в RawImage; иерархия путей: нативный (createImageBitmap) → WASM (HEIC) → BMP-парсер → RPC в главный поток

import type { RawImage, WorkerCaps } from '../types';
import { assertPixelLimit, isLimitError } from '../validation';
import { decodeBmp, isBmp } from './bmp';

export type SniffedFormat = 'jpeg' | 'png' | 'bmp' | 'heic' | 'gif' | 'webp' | 'unknown';

const HEIC_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1'];

export function sniffFormat(b: Uint8Array): SniffedFormat {
  if (b.length < 12) return 'unknown';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'bmp';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
  if (b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]).toLowerCase();
    if (HEIC_BRANDS.includes(brand)) return 'heic';
  }
  return 'unknown';
}

// best-effort размеры из заголовка — до какого-либо декодирования; null, если формат их так не отдаёт (JPEG требует обхода сегментов)
export function sniffDimensions(
  head: Uint8Array,
  fmt: SniffedFormat,
): { width: number; height: number } | null {
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  if (fmt === 'png' && head.length >= 24) {
    return { width: dv.getUint32(16, false), height: dv.getUint32(20, false) };
  }
  if (fmt === 'gif' && head.length >= 10) {
    return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
  }
  if (fmt === 'bmp' && head.length >= 26) {
    const w = dv.getInt32(18, true);
    const h = Math.abs(dv.getInt32(22, true));
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  return null;
}

export interface DecodeEnv {
  caps: WorkerCaps;
  maxPixels: number;
  decodeHeic(bytes: Uint8Array): Promise<RawImage>;
  rpcDecode(data: { blob?: Blob; buf?: ArrayBuffer; mime?: string }): Promise<RawImage>;
}

export function bitmapToRaw(bmp: ImageBitmap, maxPixels: number): RawImage {
  try {
    assertPixelLimit(bmp.width, bmp.height, maxPixels);
  } catch (e) {
    bmp.close(); // не удерживаем гигантский битмап до GC
    throw e;
  }
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = c.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
  if (!ctx) throw new Error('OffscreenCanvas 2D недоступен');
  ctx.drawImage(bmp, 0, 0);
  const id = ctx.getImageData(0, 0, bmp.width, bmp.height);
  bmp.close();
  // сбрасываем размер canvas, чтобы браузер отдал память
  c.width = 1;
  c.height = 1;
  return { data: id.data, width: id.width, height: id.height };
}

async function nativeDecode(blob: Blob, maxPixels: number): Promise<RawImage> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(blob, {
      imageOrientation: 'from-image',
      colorSpaceConversion: 'default',
    });
  } catch {
    // старые движки не знают опций либо не приняли их значения
    bmp = await createImageBitmap(blob);
  }
  return bitmapToRaw(bmp, maxPixels);
}

// главная точка: bytes обязательны для sniff, blob — если уже есть (без копии)
export async function decodeBytes(
  head: Uint8Array,
  getFull: () => Promise<Uint8Array>,
  blob: Blob | null,
  mime: string | undefined,
  env: DecodeEnv,
): Promise<{ raw: RawImage; format: SniffedFormat }> {
  const fmt = sniffFormat(head);
  // отсечь заведомо негабаритные PNG/GIF/BMP до любого декодера и до RPC-копий
  const dims = sniffDimensions(head, fmt);
  if (dims) assertPixelLimit(dims.width, dims.height, env.maxPixels);
  const asBlob = async (): Promise<Blob> =>
    blob ?? new Blob([(await getFull()) as BlobPart], { type: mime || '' });

  if (fmt === 'heic') {
    // Safari умеет HEIC нативно — пробуем; остальные движки сразу на WASM
    if (env.caps.decode && env.caps.offscreen2d) {
      try {
        return { raw: await nativeDecode(await asBlob(), env.maxPixels), format: fmt };
      } catch {
        // переходим на WASM
      }
    }
    const raw = await env.decodeHeic(await getFull());
    assertPixelLimit(raw.width, raw.height, env.maxPixels);
    return { raw, format: fmt };
  }

  if (env.caps.decode && env.caps.offscreen2d) {
    try {
      return { raw: await nativeDecode(await asBlob(), env.maxPixels), format: fmt };
    } catch (e) {
      if (fmt === 'bmp') {
        const full = await getFull();
        if (isBmp(full)) {
          try {
            const raw = decodeBmp(full, env.maxPixels);
            return { raw, format: fmt };
          } catch (bmpErr) {
            if (isLimitError(bmpErr)) throw bmpErr;
            // экзотика (RLE, 1/4/16 bpp) — пусть попробует главный поток
          }
        }
      }
      if (isLimitError(e)) throw e;
      // последний шанс — главный поток
      const raw = await env.rpcDecode(blob ? { blob, mime } : { buf: (await getFull()).slice().buffer, mime });
      assertPixelLimit(raw.width, raw.height, env.maxPixels);
      return { raw, format: fmt };
    }
  }

  if (fmt === 'bmp') {
    const full = await getFull();
    try {
      const raw = decodeBmp(full, env.maxPixels);
      return { raw, format: fmt };
    } catch (e) {
      if (isLimitError(e)) throw e;
      // парсер покрывает не все варианты BMP — добиваем через главный поток
    }
  }

  const raw = await env.rpcDecode(blob ? { blob, mime } : { buf: (await getFull()).slice().buffer, mime });
  assertPixelLimit(raw.width, raw.height, env.maxPixels);
  return { raw, format: fmt };
}

// есть ли реальная полупрозрачность (для выбора выходного формата)
export function scanHasAlpha(raw: RawImage): boolean {
  const d = raw.data;
  for (let i = 3; i < d.length; i += 4) {
    if (d[i] !== 255) return true;
  }
  return false;
}
