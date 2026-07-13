import type { RawImage, WorkerCaps } from '../types';

export interface EncodeEnv {
  caps: WorkerCaps;
  rpcEncode(raw: RawImage, type: string, quality: number): Promise<{ blob: Blob; type: string }>;
}

export async function encodeRaw(
  raw: RawImage,
  type: string,
  quality: number,
  env: EncodeEnv,
): Promise<{ blob: Blob; type: string }> {
  if (env.caps.encode) {
    const c = new OffscreenCanvas(raw.width, raw.height);
    const ctx = c.getContext('2d') as OffscreenCanvasRenderingContext2D | null;
    if (ctx) {
      let id: ImageData;
      try {
        // без копии: ImageData поверх готового буфера (−60 МБ пика на 15 Мпк)
        id = new ImageData(
          raw.data as Uint8ClampedArray<ArrayBuffer>,
          raw.width,
          raw.height,
        );
      } catch {
        id = ctx.createImageData(raw.width, raw.height);
        id.data.set(raw.data);
      }
      ctx.putImageData(id, 0, 0);
      const blob = await c.convertToBlob({ type, quality });
      c.width = 1;
      c.height = 1;
      // браузер мог тихо откатиться на png, если тип не поддержан
      return { blob, type: blob.type || type };
    }
  }
  return env.rpcEncode(raw, type, quality);
}

// выбор выходного формата по политике 'auto' (см. ТЗ 6.4)
export function resolveOutputType(
  requested: string,
  srcFormat: string,
  hasAlpha: boolean,
): string {
  if (requested !== 'auto') return requested;
  if (hasAlpha || srcFormat === 'png') return 'image/png';
  return 'image/jpeg';
}
