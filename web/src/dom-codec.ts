import type { RawImage } from './types';
import { assertPixelLimit } from './validation';

export async function blobToRaw(blob: Blob, maxPixels: number): Promise<RawImage> {
  let w = 0;
  let h = 0;
  let bmpRef: ImageBitmap | null = null;
  let draw: (ctx: CanvasRenderingContext2D) => void;

  if (typeof createImageBitmap === 'function') {
    let bmp: ImageBitmap;
    try {
      bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    } catch {
      bmp = await createImageBitmap(blob);
    }
    bmpRef = bmp;
    w = bmp.width;
    h = bmp.height;
    draw = (ctx) => {
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
    };
  } else {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.decoding = 'async';
      img.src = url;
      if (img.decode) {
        await img.decode();
      } else {
        await new Promise<void>((res, rej) => {
          img.onload = () => res();
          img.onerror = () => rej(new Error('Не удалось декодировать изображение'));
        });
      }
      w = img.naturalWidth;
      h = img.naturalHeight;
      draw = (ctx) => ctx.drawImage(img, 0, 0);
    } finally {
      // revoke после отрисовки — ниже; здесь только при ошибке до draw
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }
  }

  try {
    assertPixelLimit(w, h, maxPixels);
  } catch (e) {
    bmpRef?.close();
    throw e;
  }

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    bmpRef?.close();
    throw new Error('Canvas 2D недоступен');
  }
  draw(ctx);
  const id = ctx.getImageData(0, 0, w, h);
  canvas.width = 1;
  canvas.height = 1;
  return { data: id.data, width: id.width, height: id.height };
}

export function rawToBlob(
  raw: RawImage,
  type: string,
  quality: number,
): Promise<{ blob: Blob; type: string }> {
  const canvas = document.createElement('canvas');
  canvas.width = raw.width;
  canvas.height = raw.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.reject(new Error('Canvas 2D недоступен'));
  const id = ctx.createImageData(raw.width, raw.height);
  id.data.set(raw.data);
  ctx.putImageData(id, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        canvas.width = 1;
        canvas.height = 1;
        if (blob) resolve({ blob, type: blob.type || type });
        else reject(new Error(`Кодирование в ${type} не удалось`));
      },
      type,
      quality,
    );
  });
}
