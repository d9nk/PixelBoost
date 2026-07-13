// запасной BMP-парсер: 8bpp (палитра), 24bpp, 32bpp; BI_RGB и BI_BITFIELDS; bottom-up и top-down; заголовки 40/52/56/108/124

import type { RawImage } from '../types';
import { assertPixelLimit } from '../validation';

const FILE_HEADER_BYTES = 14;
const MIN_INFO_HEADER_BYTES = 40;
const MIN_FILE_BYTES = FILE_HEADER_BYTES + MIN_INFO_HEADER_BYTES;

export function isBmp(b: Uint8Array): boolean {
  return b.length > MIN_FILE_BYTES && b[0] === 0x42 && b[1] === 0x4d;
}

export function decodeBmp(bytes: Uint8Array, maxPixels: number): RawImage {
  if (bytes.length < MIN_FILE_BYTES) throw new Error('BMP: файл повреждён или обрезан');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dataOff = dv.getUint32(10, true);
  const hdrSize = dv.getUint32(14, true);
  if (hdrSize < MIN_INFO_HEADER_BYTES) throw new Error('BMP: unsupported header');
  const width = dv.getInt32(18, true);
  const rawHeight = dv.getInt32(22, true);
  const topDown = rawHeight < 0;
  const height = Math.abs(rawHeight);
  if (width <= 0 || height <= 0) {
    throw new Error(`BMP: некорректные размеры ${width}×${rawHeight}`);
  }
  // лимит площади — до палитры и до выходного RGBA-буфера
  assertPixelLimit(width, height, maxPixels);
  const bpp = dv.getUint16(28, true);
  const comp = dv.getUint32(30, true);
  if (!(bpp === 8 || bpp === 24 || bpp === 32) || (comp !== 0 && comp !== 3)) {
    throw new Error(`BMP: unsupported bpp=${bpp} compression=${comp}`);
  }
  if (dataOff < MIN_FILE_BYTES || dataOff > bytes.length) {
    throw new Error('BMP: файл повреждён или обрезан');
  }

  // маски каналов для BITFIELDS
  let mR = 0x00ff0000;
  let mG = 0x0000ff00;
  let mB = 0x000000ff;
  let mA = 0;
  if (comp === 3) {
    const maskEnd = hdrSize >= 56 ? 70 : 66;
    if (bytes.length < maskEnd) throw new Error('BMP: файл повреждён или обрезан');
    mR = dv.getUint32(54, true);
    mG = dv.getUint32(58, true);
    mB = dv.getUint32(62, true);
    if (hdrSize >= 56) mA = dv.getUint32(66, true);
  } else if (bpp === 32) {
    mA = 0xff000000;
  }
  const shift = (m: number) => (m === 0 ? 0 : Math.log2(m & -m));
  const scale = (m: number) => (m === 0 ? 0 : 255 / (m >>> shift(m)));
  const sR = shift(mR);
  const sG = shift(mG);
  const sB = shift(mB);
  const sA = shift(mA);
  const fR = scale(mR);
  const fG = scale(mG);
  const fB = scale(mB);
  const fA = scale(mA);

  // палитра для 8bpp
  let palette: Uint8Array | null = null;
  if (bpp === 8) {
    let n = dv.getUint32(46, true);
    if (n === 0) n = 256;
    if (n > 256) throw new Error(`BMP: палитра из ${n} цветов недопустима (максимум 256)`);
    const palOff = FILE_HEADER_BYTES + hdrSize;
    if (palOff + n * 4 > bytes.length) {
      throw new Error('BMP: палитра выходит за пределы файла');
    }
    palette = new Uint8Array(n * 4);
    for (let i = 0; i < n; i++) {
      palette[i * 4] = bytes[palOff + i * 4 + 2]; // R
      palette[i * 4 + 1] = bytes[palOff + i * 4 + 1]; // G
      palette[i * 4 + 2] = bytes[palOff + i * 4]; // B
      palette[i * 4 + 3] = 255;
    }
  }

  // float-арифметика: width*bpp при 32-битных сдвигах переполнялся бы уже на ~67 Мпк
  const stride = Math.ceil((width * bpp) / 32) * 4;
  if (dataOff + stride * height > bytes.length) {
    throw new Error('BMP: файл повреждён или обрезан');
  }

  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcRow = dataOff + (topDown ? y : height - 1 - y) * stride;
    let o = y * width * 4;
    if (bpp === 8 && palette) {
      for (let x = 0; x < width; x++, o += 4) {
        const idx = bytes[srcRow + x] * 4;
        out[o] = palette[idx];
        out[o + 1] = palette[idx + 1];
        out[o + 2] = palette[idx + 2];
        out[o + 3] = 255;
      }
    } else if (bpp === 24) {
      for (let x = 0; x < width; x++, o += 4) {
        const i = srcRow + x * 3;
        out[o] = bytes[i + 2];
        out[o + 1] = bytes[i + 1];
        out[o + 2] = bytes[i];
        out[o + 3] = 255;
      }
    } else {
      for (let x = 0; x < width; x++, o += 4) {
        const v = dv.getUint32(srcRow + x * 4, true);
        out[o] = ((v & mR) >>> sR) * fR;
        out[o + 1] = ((v & mG) >>> sG) * fG;
        out[o + 2] = ((v & mB) >>> sB) * fB;
        out[o + 3] = mA === 0 ? 255 : ((v & mA) >>> sA) * fA;
      }
    }
  }

  // у классических 32bpp BI_RGB четвёртый байт зарезервирован: сплошная нулевая альфа означает «альфы нет», а не прозрачный кадр
  if (bpp === 32 && comp === 0) {
    let allZero = true;
    for (let i = 3; i < out.length; i += 4) {
      if (out[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      for (let i = 3; i < out.length; i += 4) out[i] = 255;
    }
  }

  return { data: out, width, height };
}
