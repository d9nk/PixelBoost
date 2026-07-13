// применение коррекции через WebGL2 с тайлингом по строкам; математика идентична ops.ts::applyChunk

import type { EnhanceParams, RawImage } from '../types';
import { CancelledError } from '../types';
import { affineCoeffs } from './ops';

const VS = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
uniform sampler2D u_img;
uniform float u_A;
uniform float u_B;
uniform float u_s;
in vec2 v_uv;
out vec4 o_color;
void main() {
  vec4 px = texture(u_img, v_uv);
  vec3 v = px.rgb * u_A + vec3(u_B);
  float y = dot(v, vec3(0.299, 0.587, 0.114));
  vec3 res = vec3(y) + u_s * (v - vec3(y));
  o_color = vec4(clamp(res, 0.0, 1.0), px.a);
}`;

interface GLState {
  gl: WebGL2RenderingContext;
  prog: WebGLProgram;
  tex: WebGLTexture;
  fboTex: WebGLTexture;
  fbo: WebGLFramebuffer;
  uA: WebGLUniformLocation;
  uB: WebGLUniformLocation;
  uS: WebGLUniformLocation;
  maxTex: number;
}

let cached: GLState | null | undefined;

function init(): GLState | null {
  try {
    // в воркере — OffscreenCanvas; в главном потоке (локальный fallback) — <canvas>
    let canvas: OffscreenCanvas | HTMLCanvasElement;
    if (typeof OffscreenCanvas !== 'undefined') {
      canvas = new OffscreenCanvas(4, 4);
    } else if (typeof document !== 'undefined') {
      canvas = document.createElement('canvas');
    } else {
      return null;
    }
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    }) as WebGL2RenderingContext | null;
    if (!gl) return null;

    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(String(gl.getShaderInfoLog(sh)));
      }
      return sh;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(String(gl.getProgramInfoLog(prog)));
    }
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 3, -1, -1, 3]), // один "оверсайз"-треугольник
      gl.STATIC_DRAW,
    );
    const loc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    const mkTex = () => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    const tex = mkTex();
    const fboTex = mkTex();
    const fbo = gl.createFramebuffer()!;

    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);

    return {
      gl,
      prog,
      tex,
      fboTex,
      fbo,
      uA: gl.getUniformLocation(prog, 'u_A')!,
      uB: gl.getUniformLocation(prog, 'u_B')!,
      uS: gl.getUniformLocation(prog, 'u_s')!,
      maxTex: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
    };
  } catch {
    return null;
  }
}

export function webglAvailable(): boolean {
  if (cached === undefined) cached = init();
  return cached !== null;
}

// применяет коррекцию in-place к raw.data; false — WebGL-путь невозможен/сломался, вызывающий уходит на CPU;
// onTile — прогресс 0..1; между тайлами передаёт управление (yieldNow) и проверяет отмену
export async function applyWebGL(
  raw: RawImage,
  params: EnhanceParams,
  mu0: number,
  onTile?: (frac: number) => void,
  yieldNow?: () => Promise<void>,
  isCancelled?: () => boolean,
): Promise<boolean> {
  if (cached === undefined) cached = init();
  const st = cached;
  if (!st) return false;
  const { gl } = st;
  const { width: W, height: H } = raw;
  if (W > st.maxTex) return false;

  try {
    gl.getError(); // сброс возможного «залежавшегося» флага ошибки
    const { A, B } = affineCoeffs(params, mu0);
    gl.useProgram(st.prog);
    gl.uniform1f(st.uA, A);
    gl.uniform1f(st.uB, B);
    gl.uniform1f(st.uS, params.saturation);

    // тайл по строкам: ограничение и по высоте текстуры, и по памяти (< ~64МБ на тайл);
    // результат в отдельный буфер — иначе при сбое CPU-фолбэк применил бы коррекцию к частично обработанным данным
    const tileH = Math.max(1, Math.min(H, st.maxTex, Math.floor(16_000_000 / W)));
    const src = new Uint8Array(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength);
    const dst = new Uint8Array(raw.data.byteLength);

    for (let y0 = 0; y0 < H; y0 += tileH) {
      if (isCancelled?.()) throw new CancelledError();
      const h = Math.min(tileH, H - y0);
      const inView = src.subarray(y0 * W * 4, (y0 + h) * W * 4);
      const outView = dst.subarray(y0 * W * 4, (y0 + h) * W * 4);

      gl.bindTexture(gl.TEXTURE_2D, st.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, W, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, inView);
      gl.bindTexture(gl.TEXTURE_2D, st.fboTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, W, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, st.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, st.fboTex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return false;

      gl.viewport(0, 0, W, h);
      gl.bindTexture(gl.TEXTURE_2D, st.tex);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.readPixels(0, 0, W, h, gl.RGBA, gl.UNSIGNED_BYTE, outView);
      onTile?.(Math.min(1, (y0 + h) / H));
      // между тайлами воркер должен успевать принять cancel-сообщение
      if (yieldNow && y0 + tileH < H) await yieldNow();
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) return false;
    raw.data.set(dst);
    return true;
  } catch (e) {
    if (e instanceof CancelledError) throw e;
    return false;
  }
}
