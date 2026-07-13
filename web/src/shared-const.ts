// 1×1 непрозрачный PNG — проверка возможностей декодера и прогрев
export const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNoaGgAAAMEAYFL09IQAAAAAElFTkSuQmCC';

export function tinyPngBytes(): Uint8Array {
  return Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));
}

export const DEFAULT_MAX_PIXELS = 16_700_000; // iOS-потолок площади canvas
export const DEFAULT_MAX_INPUT_BYTES = 128 * 1024 * 1024;
export const VERSION = '1.0.0';
