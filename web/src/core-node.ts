// сборочная точка для Node-тестов: только DOM-независимое ядро
export { decodeBmp, isBmp } from './worker/bmp';
export { decodeBytes, sniffFormat } from './worker/decode';
export { decodeHeicWithLibrary } from './worker/heic';
export { DEFAULT_MAX_INPUT_BYTES, DEFAULT_MAX_PIXELS } from './shared-const';
export {
  assertInputByteLength,
  assertPixelLimit,
  assertRawImage,
  normalizeEnhancerOptions,
  normalizeTaskOptions,
  responseToLimitedBlob,
} from './validation';
export { decodeF16, NNModel } from './worker/nn';
export type { ModelManifest } from './worker/nn';
export {
  affineCoeffs,
  applyChunk,
  applyFloat,
  rawToParams,
  safetyWeight,
  scaleParams,
  LUMA_B,
  LUMA_G,
  LUMA_R,
  PARAM_LOG_RANGE,
} from './worker/ops';
export {
  computeFeatures,
  makeThumb,
  thumbnailIntermediateFloats,
  thumbStats,
  N_FEATURES,
  THUMB,
} from './worker/thumb';
