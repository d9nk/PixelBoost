// стенд — собранная демо-страница (/index.html); библиотека доступна глобально как PixelBoost
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

async function processInPage(page, url, taskOpts = {}, ctorOpts = {}) {
  return page.evaluate(
    async ({ url, taskOpts, ctorOpts }) => {
      const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './', ...ctorOpts });
      const events = [];
      enhancer.addEventListener('taskstatuschange', (e) => {
        events.push({ status: e.detail.status, progress: e.detail.progress });
      });
      const blob = await (await fetch(url)).blob();
      const file = new File([blob], url.split('/').pop(), { type: blob.type });
      const t0 = performance.now();
      const id = enhancer.createTask(file, taskOpts);
      const statusAfterCreate = enhancer.getStatus(id)?.status;
      const res = await enhancer.getResult(id);
      const totalMs = performance.now() - t0;

      async function meanLuma(b) {
        const bmp = await createImageBitmap(b);
        const c = document.createElement('canvas');
        const scale = Math.min(1, 256 / Math.max(bmp.width, bmp.height));
        c.width = Math.max(1, Math.round(bmp.width * scale));
        c.height = Math.max(1, Math.round(bmp.height * scale));
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bmp, 0, 0, c.width, c.height);
        bmp.close();
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        let s = 0;
        let alphaMin = 255;
        for (let i = 0; i < d.length; i += 4) {
          s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          alphaMin = Math.min(alphaMin, d[i + 3]);
        }
        return { luma: s / (d.length / 4) / 255, alphaMin };
      }
      const before = await meanLuma(blob).catch(() => null); // HEIC вне Safari не декодируется
      const after = await meanLuma(res.blob);
      enhancer.dispose();
      return {
        statusAfterCreate,
        events,
        params: res.params,
        outputType: res.outputType,
        width: res.width,
        height: res.height,
        blobSize: res.blob.size,
        timings: res.timings,
        totalMs,
        before,
        after,
      };
    },
    { url, taskOpts, ctorOpts },
  );
}

test.beforeEach(async ({ page }) => {
  page.on('pageerror', (e) => console.log('PAGE ERROR:', e.message));
  await page.goto('/');
  await page.waitForFunction(() => typeof PixelBoost !== 'undefined');
});

test('JPEG (тёмный кадр): полный цикл, статусы, осветление', async ({ page }) => {
  const r = await processInPage(page, '/samples/sample_1_dark.jpg');
  expect(r.statusAfterCreate).toBe('queued');
  expect(r.blobSize).toBeGreaterThan(1000);
  expect(r.outputType).toBe('image/jpeg');
  const order = ['queued', 'decoding', 'analyzing', 'enhancing', 'encoding', 'done'];
  const seen = r.events.map((e) => e.status).filter((s, i, a) => a.indexOf(s) === i);
  expect(seen).toEqual(order.filter((s) => seen.includes(s)));
  expect(seen).toContain('done');
  for (let i = 1; i < r.events.length; i++) {
    expect(r.events[i].progress + 1e-9).toBeGreaterThanOrEqual(r.events[i - 1].progress);
  }
  expect(r.params.brightness).toBeGreaterThan(1.05);
  expect(r.after.luma).toBeGreaterThan(r.before.luma + 0.03);
});

test('BMP: декодирование и обработка', async ({ page }) => {
  const r = await processInPage(page, '/samples/sample_5_mixed.bmp');
  expect(r.blobSize).toBeGreaterThan(1000);
  expect(r.width).toBeGreaterThan(100);
});

test('HEIC: декодирование (WASM или нативно) и обработка', async ({ page }) => {
  const r = await processInPage(page, '/samples/sample_6_heic.heic');
  expect(r.blobSize).toBeGreaterThan(1000);
  expect(r.outputType).toBe('image/jpeg');
  expect(r.params.brightness).toBeGreaterThan(1.05); // профиль dark
});

test('PNG с альфой: прозрачность сохраняется, выход PNG', async ({ page }) => {
  const r = await processInPage(page, '/samples/sample_7_alpha.png');
  expect(r.outputType).toBe('image/png');
  expect(r.after.alphaMin).toBe(0); // скруглённые углы остались прозрачными
});

test('EXIF-ориентация JPEG учитывается: кадр с Orientation=6 поворачивается', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const orig = await (await fetch('/samples/sample_1_dark.jpg')).blob();
    const bytes = new Uint8Array(await orig.arrayBuffer());
    // минимальный APP1/EXIF: Orientation (0x0112) = 6 (поворот на 90° по часовой)
    const app1 = new Uint8Array([
      0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
      0x01, 0x00,
      0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00,
    ]);
    const withExif = new Uint8Array(bytes.length + app1.length);
    withExif.set(bytes.subarray(0, 2), 0); // SOI
    withExif.set(app1, 2);
    withExif.set(bytes.subarray(2), 2 + app1.length);

    const baseBmp = await createImageBitmap(orig);
    const base = { w: baseBmp.width, h: baseBmp.height };
    baseBmp.close();

    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    const id = enhancer.createTask(new Blob([withExif], { type: 'image/jpeg' }));
    const res = await enhancer.getResult(id);
    enhancer.dispose();
    return { base, width: res.width, height: res.height, size: res.blob.size };
  });
  expect(r.width).toBe(r.base.h);
  expect(r.height).toBe(r.base.w);
  expect(r.size).toBeGreaterThan(1000);
});

test('Параллельная очередь: 5 задач при maxConcurrency=2', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './', maxConcurrency: 2 });
    const files = (await (await fetch('/samples/manifest.json')).json()).files
      .filter((f) => !f.endsWith('.heic'))
      .slice(0, 5);
    const blobs = await Promise.all(
      files.map(async (f) => (await fetch('/samples/' + f)).blob()),
    );
    const ids = blobs.map((b) => enhancer.createTask(b));
    const statuses = ids.map((id) => enhancer.getStatus(id).status);
    const results = await Promise.all(ids.map((id) => enhancer.getResult(id)));
    const all = enhancer.listTasks();
    enhancer.dispose();
    return {
      okCount: results.filter((x) => x.blob.size > 500).length,
      queuedAtStart: statuses.every((s) => s === 'queued'),
      doneCount: all.filter((t) => t.status === 'done').length,
      distinctIds: new Set(ids).size,
    };
  });
  expect(r.okCount).toBe(5);
  expect(r.queuedAtStart).toBe(true);
  expect(r.doneCount).toBeGreaterThanOrEqual(5);
  expect(r.distinctIds).toBe(5);
});

test('Источник-URL: строка с адресом изображения', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    const id = enhancer.createTask('/samples/sample_2_flat.jpg');
    const res = await enhancer.getResult(id);
    enhancer.dispose();
    return { size: res.blob.size, w: res.width };
  });
  expect(r.size).toBeGreaterThan(1000);
  expect(r.w).toBe(768);
});

test('Источник-ImageData: пиксели без кодирования', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 320;
    c.height = 200;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#345';
    ctx.fillRect(0, 0, 320, 200);
    ctx.fillStyle = '#fa0';
    ctx.fillRect(40, 40, 240, 120);
    const imageData = ctx.getImageData(0, 0, 320, 200);
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    const res = await enhancer.getResult(enhancer.createTask(imageData));
    const untouched = imageData.data[0]; // источник пользователя не испорчен
    enhancer.dispose();
    return { size: res.blob.size, w: res.width, h: res.height, untouched };
  });
  expect(r.w).toBe(320);
  expect(r.h).toBe(200);
  expect(r.size).toBeGreaterThan(500);
});

test('Отмена задачи в процессе', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    const c = document.createElement('canvas');
    c.width = 3200;
    c.height = 2400;
    const ctx = c.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, c.width, c.height);
    g.addColorStop(0, '#123');
    g.addColorStop(1, '#fed');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));

    // отменяем по первому событию стадии декодирования — не зависит от скорости машины
    let cancelled = null;
    const id = enhancer.createTask(blob);
    enhancer.addEventListener('taskstatuschange', (e) => {
      if (e.detail.taskId === id && e.detail.status === 'decoding' && cancelled === null) {
        cancelled = enhancer.cancelTask(id);
      }
    });
    let rejected = false;
    let errName = '';
    try {
      await enhancer.getResult(id);
    } catch (e) {
      rejected = true;
      errName = e.name;
    }
    const status = enhancer.getStatus(id)?.status;
    enhancer.dispose();
    return { cancelled, rejected, errName, status };
  });
  expect(r.cancelled).toBe(true);
  expect(r.rejected).toBe(true);
  expect(r.status).toBe('cancelled');
  expect(r.errName).toBe('CancelledError');
});

// отмена по первому событию стадии: детерминированно — событие эмитится до await этой стадии
async function cancelOnStage(page, stage, ctorOpts = {}) {
  return page.evaluate(
    async ({ stage, ctorOpts }) => {
      const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './', ...ctorOpts });
      const c = document.createElement('canvas');
      c.width = 2400;
      c.height = 1800;
      const ctx = c.getContext('2d');
      const g = ctx.createLinearGradient(0, 0, c.width, c.height);
      g.addColorStop(0, '#123');
      g.addColorStop(1, '#fed');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, c.width, c.height);
      const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
      c.width = 1;
      c.height = 1;

      let cancelReturned = null;
      const id = enhancer.createTask(blob);
      enhancer.addEventListener('taskstatuschange', (e) => {
        if (e.detail.taskId === id && e.detail.status === stage && cancelReturned === null) {
          cancelReturned = enhancer.cancelTask(id);
        }
      });
      let errorName = '';
      try {
        await enhancer.getResult(id);
      } catch (e) {
        errorName = e.name;
      }
      const status = enhancer.getStatus(id)?.status;
      enhancer.dispose();
      return { cancelReturned, status, errorName };
    },
    { stage, ctorOpts },
  );
}

test('Отмена на стадии encoding (локальный режим) не может завершиться done', async ({ page }) => {
  const r = await cancelOnStage(page, 'encoding', { disableWorkers: true });
  expect(r.cancelReturned).toBe(true);
  expect(r.status).toBe('cancelled');
  expect(r.errorName).toBe('CancelledError');
});

test('Отмена на стадии encoding (воркерный режим) не может завершиться done', async ({ page }) => {
  const r = await cancelOnStage(page, 'encoding', {});
  expect(r.cancelReturned).toBe(true);
  expect(r.status).toBe('cancelled');
  expect(r.errorName).toBe('CancelledError');
});

test('По умолчанию задачи исполняет внешний worker (диагностика)', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    await enhancer.preload();
    const diag = enhancer.getDiagnostics();
    enhancer.dispose();
    return diag;
  });
  expect(r.execution).toBe('worker-external');
  expect(r.workersBroken).toBe(false);
});

test('Строгий CSP (worker-src self, без blob): работает внешний worker', async ({ page }) => {
  await page.goto('/csp.html');
  await page.waitForFunction(() => typeof PixelBoost !== 'undefined');
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    const blob = await (await fetch('/samples/sample_1_dark.jpg')).blob();
    const id = enhancer.createTask(blob);
    let size = 0;
    let error = '';
    try {
      size = (await enhancer.getResult(id)).blob.size;
    } catch (e) {
      error = e.message;
    }
    const status = enhancer.getStatus(id)?.status;
    const diag = enhancer.getDiagnostics();
    enhancer.dispose();
    return { status, size, error, execution: diag.execution };
  });
  expect(r.error).toBe('');
  expect(r.status).toBe('done');
  expect(r.size).toBeGreaterThan(1000);
  expect(r.execution).toBe('worker-external');
});

test('CSP без воркеров вообще: локальный fallback остаётся работоспособным', async ({ page }) => {
  await page.goto('/csp-noworker.html');
  await page.waitForFunction(() => typeof PixelBoost !== 'undefined');
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    const blob = await (await fetch('/samples/sample_2_flat.jpg')).blob();
    const id = enhancer.createTask(blob);
    let size = 0;
    let error = '';
    try {
      size = (await enhancer.getResult(id)).blob.size;
    } catch (e) {
      error = e.message;
    }
    const status = enhancer.getStatus(id)?.status;
    const diag = enhancer.getDiagnostics();
    enhancer.dispose();
    return { status, size, error, execution: diag.execution };
  });
  expect(r.error).toBe('');
  expect(r.status).toBe('done');
  expect(r.size).toBeGreaterThan(1000);
  expect(r.execution).toBe('main');
});

test('taskTimeoutMs: превышение лимита — статус error с понятным сообщением, не cancelled', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './', taskTimeoutMs: 1 });
    const blob = await (await fetch('/samples/sample_4_overexposed.jpg')).blob();
    const id = enhancer.createTask(blob);
    let errName = '';
    let message = '';
    try {
      await enhancer.getResult(id);
    } catch (e) {
      errName = e.name;
      message = e.message;
    }
    const status = enhancer.getStatus(id)?.status;
    enhancer.dispose();
    return { errName, message, status };
  });
  expect(r.status).toBe('error');
  expect(r.errName).toBe('Error');
  expect(r.message).toContain('лимит');
});

test('applyParams: ручные параметры без анализа', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    const blob = await (await fetch('/samples/sample_2_flat.jpg')).blob();
    const res = await enhancer.applyParams(blob, { brightness: 1.2, contrast: 1.3, saturation: 1.1 });
    enhancer.dispose();
    return { params: res.params, size: res.blob.size };
  });
  expect(r.size).toBeGreaterThan(1000);
  expect(r.params.contrast).toBeCloseTo(1.3, 2);
});

test('Локальный режим (disableWorkers): работоспособность фолбэка', async ({ page }) => {
  const r = await processInPage(page, '/samples/sample_3_faded.jpg', {}, { disableWorkers: true });
  expect(r.blobSize).toBeGreaterThan(1000);
  expect(r.params.saturation).toBeGreaterThan(1.05); // профиль faded → поднять цветность
});

test('15 Мпк: полный цикл укладывается в 30 с', async ({ page }) => {
  test.setTimeout(240_000);
  const r = await page.evaluate(async () => {
    // коллаж 4752×3168 (15.05 Мпк) из примера
    const blob0 = await (await fetch('/samples/sample_4_overexposed.jpg')).blob();
    const bmp = await createImageBitmap(blob0);
    const W = 4752;
    const H = 3168;
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const ctx = c.getContext('2d');
    for (let r0 = 0; r0 < 2; r0++) {
      for (let c0 = 0; c0 < 3; c0++) {
        ctx.drawImage(bmp, (c0 * W) / 3, (r0 * H) / 2, W / 3, H / 2);
      }
    }
    bmp.close();
    const big = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
    c.width = 1;
    c.height = 1;

    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    await enhancer.preload();
    const longTasks = [];
    if ('PerformanceObserver' in window) {
      try {
        new PerformanceObserver((list) =>
          longTasks.push(...list.getEntries().map((e) => e.duration)),
        ).observe({ entryTypes: ['longtask'] });
      } catch {
        // нет longtask API
      }
    }
    const t0 = performance.now();
    const id = enhancer.createTask(big);
    const res = await enhancer.getResult(id);
    const totalMs = performance.now() - t0;
    enhancer.dispose();
    return {
      totalMs,
      timings: res.timings,
      mpx: (res.width * res.height) / 1e6,
      blobSize: res.blob.size,
      maxLongTask: longTasks.length ? Math.max(...longTasks) : 0,
    };
  });
  console.log(
    `    15Mpx: total=${(r.totalMs / 1000).toFixed(2)}s`,
    JSON.stringify(r.timings),
    `maxLongTask=${r.maxLongTask.toFixed(0)}ms`,
  );
  expect(r.mpx).toBeGreaterThan(14.9);
  expect(r.blobSize).toBeGreaterThan(100_000);
  expect(r.totalMs).toBeLessThan(30_000);
  if (r.maxLongTask) expect(r.maxLongTask).toBeLessThan(500);
});

test('Safety gate: почти чёрный кадр не получает агрессивную коррекцию', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 640;
    c.height = 480;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#020202';
    ctx.fillRect(0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, 'image/png'));

    async function paramsWith(disableSafetyGate) {
      const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './', disableSafetyGate });
      try {
        return await enhancer.analyze(blob);
      } finally {
        enhancer.dispose();
      }
    }
    return { gated: await paramsWith(false), raw: await paramsWith(true) };
  });
  const dist = (p) =>
    Math.abs(Math.log(p.brightness)) + Math.abs(Math.log(p.contrast)) + Math.abs(Math.log(p.saturation));
  // с гейтом параметры строго ближе к identity, чем без него
  expect(dist(r.gated)).toBeLessThan(dist(r.raw) * 0.45);
  expect(r.gated.brightness).toBeLessThan(1.6);
});

test('stage: терминальный снапшот сохраняет последнюю стадию конвейера', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    const blob = await (await fetch('/samples/sample_1_dark.jpg')).blob();
    const okId = enhancer.createTask(blob);
    await enhancer.getResult(okId);
    const doneSnap = enhancer.getStatus(okId);

    const badId = enhancer.createTask(new Blob([new Uint8Array(64)], { type: 'image/jpeg' }));
    let failedSnap = null;
    try {
      await enhancer.getResult(badId);
    } catch {
      failedSnap = enhancer.getStatus(badId);
    }
    enhancer.dispose();
    return {
      done: { status: doneSnap.status, stage: doneSnap.stage },
      failed: failedSnap ? { status: failedSnap.status, stage: failedSnap.stage } : null,
    };
  });
  expect(r.done.status).toBe('done');
  expect(r.done.stage).toBe('encoding'); // последняя стадия перед завершением
  expect(r.failed.status).toBe('error');
  expect(r.failed.stage).toBe('decoding'); // видно, где упало
});

test('Событие queued приходит после возврата createTask (id уже известен)', async ({ page }) => {
  const result = await page.evaluate(async () => {
    let returned = false;
    let callbackAfterReturn = false;
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    const blob = await (await fetch('/samples/sample_1_dark.jpg')).blob();
    const id = enhancer.createTask(blob, {
      onProgress: (snapshot) => {
        if (snapshot.status === 'queued') {
          callbackAfterReturn = returned && snapshot.taskId === id;
        }
      },
    });
    returned = true;
    await enhancer.getResult(id);
    enhancer.dispose();
    return callbackAfterReturn;
  });
  expect(result).toBe(true);
});

test('releaseTask освобождает запись, dispose очищает все задачи', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    const blob = await (await fetch('/samples/sample_1_dark.jpg')).blob();
    const id1 = enhancer.createTask(blob);
    await enhancer.getResult(id1);
    const releasedRunning = enhancer.releaseTask('нет-такой-задачи');
    const released = enhancer.releaseTask(id1);
    const statusAfterRelease = enhancer.getStatus(id1) ?? null;
    const id2 = enhancer.createTask(blob);
    await enhancer.getResult(id2);
    enhancer.dispose();
    const tasksAfterDispose = enhancer.listTasks();
    return { released, releasedRunning, statusAfterRelease, tasksAfterDispose };
  });
  expect(r.released).toBe(true);
  expect(r.releasedRunning).toBe(false);
  expect(r.statusAfterRelease).toBeNull();
  expect(r.tasksAfterDispose).toHaveLength(0);
});

test('Снапшоты глубокие: мутация возвращённых params/timings не влияет на состояние', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    const blob = await (await fetch('/samples/sample_1_dark.jpg')).blob();
    const id = enhancer.createTask(blob);
    await enhancer.getResult(id);
    const first = enhancer.getStatus(id);
    first.params.brightness = 999;
    first.timings.totalMs = -1;
    const second = enhancer.getStatus(id);
    enhancer.dispose();
    return {
      brightness: second.params.brightness,
      totalMs: second.timings.totalMs,
    };
  });
  expect(r.brightness).toBeLessThan(3.01);
  expect(r.totalMs).toBeGreaterThan(0);
});

test('Тайминги: queueMs/normalizeMs/pipelineMs присутствуют, totalMs — wall-clock задачи', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    const blob = await (await fetch('/samples/sample_2_flat.jpg')).blob();
    const t0 = performance.now();
    const id = enhancer.createTask(blob);
    const res = await enhancer.getResult(id);
    const externalMs = performance.now() - t0;
    enhancer.dispose();
    return { timings: res.timings, externalMs };
  });
  const t = r.timings;
  expect(t.queueMs).toBeGreaterThanOrEqual(0);
  expect(t.normalizeMs).toBeGreaterThanOrEqual(0);
  expect(t.pipelineMs).toBeGreaterThan(0);
  expect(t.totalMs).toBeGreaterThanOrEqual(t.pipelineMs);
  // wall-clock библиотеки не может превышать замер вызывающего кода
  expect(t.totalMs).toBeLessThanOrEqual(r.externalMs + 5);
});

test('Демо-UI: карточки, viewer, пресеты коррекции', async ({ page }) => {
  test.setTimeout(120_000);
  await page.click('#btn-samples');
  await page.waitForFunction(
    () => document.querySelectorAll('.chip.done').length >= 5,
    null,
    { timeout: 90_000 },
  );
  await page.locator('.act-open').first().click();
  await expect(page.locator('#viewer')).toBeVisible();
  const before = await page.locator('#params-readout').textContent();
  await page.click('.preset[data-preset="vivid"]');
  await page.waitForFunction(
    (prev) => document.getElementById('params-readout').textContent !== prev,
    before,
    { timeout: 30_000 },
  );
  await expect(page.locator('.preset[data-preset="vivid"]')).toHaveClass(/active/);
  // скорборд заполнился и позеленел
  await expect(page.locator('#sc-avg')).toHaveClass(/pass/);
  // доступность: прогресс — настоящий progressbar, viewer — диалог, Esc закрывает и возвращает фокус
  const bar = page.locator('.task .progress').first();
  await expect(bar).toHaveAttribute('role', 'progressbar');
  await expect(bar).toHaveAttribute('aria-valuenow', /\d+/);
  await expect(page.locator('#viewer')).toHaveAttribute('role', 'dialog');
  await page.keyboard.press('Escape');
  await expect(page.locator('#viewer')).toBeHidden();
});

test('Демо-UI: загрузка пользовательских файлов через выбор и drag&drop', async ({ page }) => {
  test.setTimeout(120_000);
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // путь пользователя №1: выбор файлов через <input type=file> (сразу несколько)
  await page.setInputFiles('#file-input', [
    fileURLToPath(new URL('../site/samples/sample_1_dark.jpg', import.meta.url)),
    fileURLToPath(new URL('../site/samples/sample_7_alpha.png', import.meta.url)),
  ]);

  // путь пользователя №2: drag&drop файла в окно
  const dataTransfer = await page.evaluateHandle(async () => {
    const dt = new DataTransfer();
    const blob = await (await fetch('samples/sample_2_flat.jpg')).blob();
    dt.items.add(new File([blob], 'перетянутое_фото.jpg', { type: 'image/jpeg' }));
    return dt;
  });
  await page.dispatchEvent('body', 'drop', { dataTransfer });

  // все три задачи получают карточки с настоящими именами файлов и доходят до done
  await page.waitForFunction(
    () => document.querySelectorAll('.chip.done').length >= 3,
    null,
    { timeout: 90_000 },
  );
  const names = await page.locator('.task-name').allTextContents();
  expect(names).toEqual(
    expect.arrayContaining(['sample_1_dark.jpg', 'sample_7_alpha.png', 'перетянутое_фото.jpg']),
  );
  expect(pageErrors).toEqual([]);
});

test('Оценка среднего времени на примерах (информативно)', async ({ page }) => {
  test.setTimeout(240_000);
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    await enhancer.preload();
    const files = (await (await fetch('/samples/manifest.json')).json()).files;
    const times = [];
    for (const f of files) {
      const blob = await (await fetch('/samples/' + f)).blob();
      const t0 = performance.now();
      const id = enhancer.createTask(new File([blob], f, { type: blob.type }));
      await enhancer.getResult(id);
      times.push(performance.now() - t0);
    }
    enhancer.dispose();
    return { times };
  });
  const avg = r.times.reduce((a, b) => a + b, 0) / r.times.length / 1000;
  console.log(`    среднее время по ${r.times.length} примерам: ${avg.toFixed(2)} с`);
  expect(avg).toBeLessThan(5);
});

test('Ошибки: битый файл, пустой файл, несуществующий URL → статус error', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    async function run(source) {
      const id = enhancer.createTask(source);
      try {
        await enhancer.getResult(id);
        return { status: 'done' };
      } catch (e) {
        const snap = enhancer.getStatus(id);
        return { status: snap.status, error: snap.error, errName: e.name };
      }
    }
    const garbage = await run(new Blob([new Uint8Array(4096).fill(0x5a)], { type: 'image/jpeg' }));
    const empty = await run(new Blob([], { type: 'image/png' }));
    const missing = await run('/samples/no_such_file.jpg');
    enhancer.dispose();
    return { garbage, empty, missing };
  });
  for (const c of [r.garbage, r.empty, r.missing]) {
    expect(c.status).toBe('error');
    expect(c.errName).toBe('Error');
    expect(c.error).toBeTruthy();
  }
});

test('Ошибка: изображение больше лимита 16.7 Мпк отклоняется с понятным сообщением', async ({ page }) => {
  const r = await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 5000;
    c.height = 3500; // 17.5 Мпк — выше потолка
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#778';
    ctx.fillRect(0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.8));
    c.width = 1;
    c.height = 1;
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    const id = enhancer.createTask(blob);
    let message = '';
    try {
      await enhancer.getResult(id);
    } catch (e) {
      message = e.message;
    }
    const status = enhancer.getStatus(id)?.status;
    enhancer.dispose();
    return { status, message };
  });
  expect(r.status).toBe('error');
  expect(r.message).toContain('Мпк');
});

test('Валидация API: некорректные опции отклоняются синхронно без silent clamp', async ({ page }) => {
  const messages = await page.evaluate(() => {
    const capture = (fn) => {
      try {
        fn();
        return '';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    const source = new ImageData(1, 1);
    return {
      concurrency: capture(() => new PixelBoost.ImageEnhancer({ maxConcurrency: Infinity })),
      pixels: capture(() => new PixelBoost.ImageEnhancer({ maxPixels: 1.5 })),
      bytes: capture(() => new PixelBoost.ImageEnhancer({ maxInputBytes: 0 })),
      outputType: capture(() => {
        const enhancer = new PixelBoost.ImageEnhancer();
        try {
          enhancer.createTask(source, { outputType: 'image/gif' });
        } finally {
          enhancer.dispose();
        }
      }),
      quality: capture(() => {
        const enhancer = new PixelBoost.ImageEnhancer();
        try {
          enhancer.createTask(source, { quality: -0.01 });
        } finally {
          enhancer.dispose();
        }
      }),
    };
  });
  expect(messages.concurrency).toContain('maxConcurrency');
  expect(messages.pixels).toContain('maxPixels');
  expect(messages.bytes).toContain('maxInputBytes');
  expect(messages.outputType).toContain('outputType');
  expect(messages.quality).toContain('quality');
});

test('Лимит пикселей применяется до копирования ImageData, Canvas и ImageBitmap', async ({ page }) => {
  const results = await page.evaluate(async () => {
    async function run(source) {
      const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './', maxPixels: 100 });
      const id = enhancer.createTask(source);
      try {
        await enhancer.getResult(id);
        return { status: 'done', message: '' };
      } catch (error) {
        return {
          status: enhancer.getStatus(id)?.status,
          message: error instanceof Error ? error.message : String(error),
        };
      } finally {
        enhancer.dispose();
      }
    }

    const imageData = new ImageData(11, 10);
    const canvas = document.createElement('canvas');
    canvas.width = 11;
    canvas.height = 10;
    const bitmap = await createImageBitmap(canvas);
    return {
      imageData: await run(imageData),
      canvas: await run(canvas),
      bitmap: await run(bitmap),
    };
  });
  for (const result of Object.values(results)) {
    expect(result.status).toBe('error');
    expect(result.message).toContain('Мпк');
  }
});

test('Лимит входных байтов применяется к Blob, ArrayBuffer, Uint8Array и URL', async ({ page }) => {
  const results = await page.evaluate(async () => {
    async function run(source) {
      const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './', maxInputBytes: 4 });
      const id = enhancer.createTask(source);
      try {
        await enhancer.getResult(id);
        return { status: 'done', message: '' };
      } catch (error) {
        return {
          status: enhancer.getStatus(id)?.status,
          message: error instanceof Error ? error.message : String(error),
        };
      } finally {
        enhancer.dispose();
      }
    }

    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    return {
      blob: await run(new Blob([bytes], { type: 'image/png' })),
      buffer: await run(bytes.buffer),
      view: await run(bytes),
      url: await run('/samples/sample_1_dark.jpg'),
    };
  });
  for (const result of Object.values(results)) {
    expect(result.status).toBe('error');
    expect(result.message).toMatch(/байт/i);
  }
});

test('CPU-троттлинг ×4 (слабое устройство): лимиты времени сохраняются', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'эмуляция троттлинга — только CDP/Chromium');
  test.setTimeout(300_000);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const r = await page.evaluate(async () => {
    const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
    await enhancer.preload();

    const files = (await (await fetch('/samples/manifest.json')).json()).files;
    const times = [];
    for (const f of files) {
      const blob = await (await fetch('/samples/' + f)).blob();
      const t0 = performance.now();
      await enhancer.getResult(enhancer.createTask(new File([blob], f, { type: blob.type })));
      times.push(performance.now() - t0);
    }

    const blob0 = await (await fetch('/samples/sample_4_overexposed.jpg')).blob();
    const bmp = await createImageBitmap(blob0);
    const W = 4752;
    const H = 3168;
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const ctx = c.getContext('2d');
    for (let r0 = 0; r0 < 2; r0++) {
      for (let c0 = 0; c0 < 3; c0++) {
        ctx.drawImage(bmp, (c0 * W) / 3, (r0 * H) / 2, W / 3, H / 2);
      }
    }
    bmp.close();
    const big = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
    c.width = 1;
    c.height = 1;
    const t0 = performance.now();
    await enhancer.getResult(enhancer.createTask(big));
    const bigMs = performance.now() - t0;

    enhancer.dispose();
    return { times, bigMs };
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const avg = r.times.reduce((a, b) => a + b, 0) / r.times.length / 1000;
  console.log(
    `    троттлинг ×4: среднее по примерам ${avg.toFixed(2)} с, 15 Мпк ${(r.bigMs / 1000).toFixed(2)} с`,
  );
  expect(avg).toBeLessThan(5);
  expect(r.bigMs).toBeLessThan(30_000);
});
