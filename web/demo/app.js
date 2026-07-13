// global PixelBoost
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const tasksEl = $('tasks');
  const state = new Map(); // taskId -> { card, source, name, result, baseParams, ... }
  let currentViewer = null;
  let maxLongTask = 0;
  // Long Tasks API есть только в Chromium: без него не рапортуем ложный «зачёт»
  let longTasksSupported = false;
  try {
    longTasksSupported =
      'PerformanceObserver' in window &&
      (PerformanceObserver.supportedEntryTypes ?? []).includes('longtask');
  } catch { longTasksSupported = false; }

  const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './', maxConcurrency: 2 });
  enhancer.addEventListener('taskstatuschange', (ev) => {
    renderTask(ev.detail);
    updateStats();
  });
  enhancer.preload().catch(() => {});

  // блокировки UI меряем только во время обработки (загрузка страницы/JIT не в счёт)
  let measuringUi = false;
  if ('PerformanceObserver' in window) {
    try {
      new PerformanceObserver((list) => {
        if (!measuringUi) return;
        for (const e of list.getEntries()) maxLongTask = Math.max(maxLongTask, e.duration);
        updateScorecard();
      }).observe({ entryTypes: ['longtask'] });
    } catch {} // нет longtask API (Firefox/Safari)
  }

  function setScore(id, value, pass, lim, notMeasured = false) {
    const el = $(id);
    el.classList.toggle('pass', !notMeasured && !!pass);
    el.classList.toggle('na', notMeasured); // «не измерено» — не зелёный зачёт
    const v = el.querySelector('.v');
    v.textContent = value;
    if (lim) {
      const limEl = document.createElement('span');
      limEl.className = 'lim';
      limEl.textContent = lim;
      v.appendChild(limEl);
    }
  }

  (() => {
    let gl = false;
    try { gl = !!document.createElement('canvas').getContext('webgl2'); } catch {}
    const workers = typeof Worker === 'function';
    setScore('sc-engine', `${workers ? 'Workers' : 'main'} + ${gl ? 'WebGL2' : 'CPU'}`, workers);
    fetch('size-report.json').then((r) => r.json()).then((j) => {
      const mb = (j.totalBytes / 1048576).toFixed(2) + ' МБ';
      setScore('sc-size', mb, j.totalBytes < 10485760, ' / 10 МБ');
    }).catch(() => setScore('sc-size', 'не измерено', false, '', true));
    updateScorecard();
  })();

  function updateScorecard() {
    const times = [...state.values()].map(processingSeconds).filter((v) => v != null);
    if (times.length) {
      const avg = times.reduce((a, b) => a + b, 0) / times.length;
      const max = Math.max(...times);
      setScore('sc-avg', avg.toFixed(2) + ' с', avg <= 5, ' / 5 с');
      setScore('sc-max', max.toFixed(2) + ' с', max <= 30, ' / 30 с');
    }
    if (longTasksSupported) {
      setScore(
        'sc-ui',
        maxLongTask === 0 ? 'Свободен' : `Пик ${Math.round(maxLongTask)} мс`,
        maxLongTask <= 50,
        maxLongTask === 0 ? '' : ' / 50 мс',
      );
    } else {
      setScore('sc-ui', 'не измерено', false, '', true);
    }
  }

  const dz = $('dropzone');
  const fileInput = $('file-input');
  dz.addEventListener('click', (e) => {
    if (e.target.closest('label') || e.target.closest('button')) return;
    fileInput.click();
  });
  dz.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') fileInput.click();
  });
  fileInput.addEventListener('change', () => {
    [...fileInput.files].forEach((f) => addFile(f));
    fileInput.value = '';
  });

  // drop-зона — вся страница, поэтому слушаем window и считаем вложенные dragenter/dragleave
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (++dragDepth === 1) document.body.classList.add('dragging');
    dz.classList.add('dragover');
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); dz.classList.remove('dragover'); }
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    dz.classList.remove('dragover');
    [...(e.dataTransfer?.files ?? [])].forEach((f) => addFile(f));
  });

  function addFile(file, forcedName) {
    measuringUi = true;
    const name = forcedName ?? file.name ?? 'изображение';
    const id = enhancer.createTask(file, { fileName: name });
    state.set(id, { source: file, name, previewUrl: null, result: null, lastSnapshot: null });
    $('tasks-section').hidden = false;
  }

  // одноразовая задача: запись библиотеки освобождается сразу после получения результата.
  async function runOnce(source, opts) {
    const taskId = enhancer.createTask(source, opts);
    try {
      return await enhancer.getResult(taskId);
    } finally {
      enhancer.releaseTask(taskId);
    }
  }

  async function fetchSample(f) {
    const blob = await (await fetch('samples/' + f)).blob();
    addFile(new File([blob], f, { type: blob.type }));
  }

  $('btn-samples').addEventListener('click', async () => {
    const btn = $('btn-samples');
    btn.disabled = true;
    try {
      const manifest = await (await fetch('samples/manifest.json')).json();
      for (const f of manifest.files) await fetchSample(f);
      $('tasks-section').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (e) {
      alert('Примеры недоступны: ' + e.message);
    } finally {
      btn.disabled = false;
    }
  });

  const FMT_SAMPLE = {
    jpg: 'sample_1_dark.jpg',
    png: 'sample_7_alpha.png',
    bmp: 'sample_5_mixed.bmp',
    heic: 'sample_6_heic.heic',
  };
  document.querySelectorAll('.fmt').forEach((b) =>
    b.addEventListener('click', () => fetchSample(FMT_SAMPLE[b.dataset.fmt])),
  );

  $('btn-perf').addEventListener('click', async () => {
    const btn = $('btn-perf');
    btn.disabled = true;
    btn.textContent = 'Собираю коллаж…';
    try {
      const blob = await (await fetch('samples/sample_4_overexposed.jpg')).blob();
      const bmp = await createImageBitmap(blob);
      const W = 4752;
      const H = 3168; // 15.05 Мпк
      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');
      for (let r = 0; r < 2; r++) {
        for (let c = 0; c < 3; c++) {
          ctx.save();
          ctx.filter = `hue-rotate(${(r * 3 + c) * 12}deg)`;
          ctx.drawImage(bmp, (c * W) / 3, (r * H) / 2, W / 3, H / 2);
          ctx.restore();
        }
      }
      bmp.close();
      const big = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.9));
      canvas.width = 1;
      canvas.height = 1;
      addFile(new File([big], 'stress-15mpx.jpg', { type: 'image/jpeg' }), 'stress-15mpx.jpg (15 Мпк)');
    } catch (e) {
      alert('Не удалось собрать коллаж: ' + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Стресс-тест 15 Мпк';
    }
  });

  const STATUS_RU = {
    queued: 'В очереди', decoding: 'Декодирование', analyzing: 'Анализ ИИ',
    enhancing: 'Улучшение', encoding: 'Кодирование', done: 'Готово',
    error: 'Ошибка', cancelled: 'Отменено',
  };
  const PLACEHOLDER =
    'data:image/svg+xml,' + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 78 58">' +
      '<rect width="78" height="58" fill="#12161f"/>' +
      '<circle cx="29" cy="21" r="5" fill="#2b3446"/>' +
      '<path d="M12 46 L30 29 L42 39 L52 31 L66 46 Z" fill="#2b3446"/></svg>');

  function renderTask(s) {
    const rec = state.get(s.taskId);
    if (!rec) return; // служебные задачи (preload, пресеты) не показываем
    rec.lastSnapshot = s; // статистика считается по своим снапшотам: запись библиотеки освобождается
    if (!rec.card) {
      rec.card = document.createElement('div');
      rec.card.className = 'task';
      rec.card.innerHTML = `
        <img class="task-thumb" alt="">
        <div>
          <div class="task-name"></div>
          <div class="task-meta num"></div>
          <div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div></div></div>
        </div>
        <div class="task-actions">
          <span class="chip queued">В очереди</span>
          <button class="btn btn-sm act-cancel">Отмена</button>
          <button class="btn btn-sm act-open" hidden>Сравнить</button>
          <button class="btn btn-sm btn-primary act-download" hidden>Скачать</button>
        </div>`;
      tasksEl.prepend(rec.card);
      rec.card.querySelector('.task-name').textContent = rec.name;
      rec.card.querySelector('.progress').setAttribute('aria-label', `Обработка: ${rec.name}`);
      if (rec.source instanceof Blob && !/heic|heif/i.test(rec.source.type + rec.name)) {
        rec.previewUrl = URL.createObjectURL(rec.source);
        rec.card.querySelector('.task-thumb').src = rec.previewUrl;
      } else {
        rec.card.querySelector('.task-thumb').src = PLACEHOLDER;
      }
      rec.card.querySelector('.act-cancel').addEventListener('click', () => enhancer.cancelTask(s.taskId));
      rec.card.querySelector('.act-open').addEventListener('click', () => openViewer(s.taskId));
      rec.card.querySelector('.act-download').addEventListener('click', () => download(s.taskId));
    }
    const card = rec.card;
    card.classList.toggle('done', s.status === 'done');
    const chip = card.querySelector('.chip');
    chip.className = 'chip ' + s.status;
    chip.textContent = STATUS_RU[s.status] ?? s.status;
    const pct = Math.round((s.status === 'done' ? 1 : s.progress) * 100);
    const bar = card.querySelector('.progress');
    bar.setAttribute('aria-valuenow', String(pct));
    bar.firstElementChild.style.width = `${pct}%`;
    const meta = [];
    if (s.params) {
      meta.push(`b ×${s.params.brightness.toFixed(2)} · c ×${s.params.contrast.toFixed(2)} · s ×${s.params.saturation.toFixed(2)}`);
    }
    if (s.timings?.totalMs != null) meta.push(`${(s.timings.totalMs / 1000).toFixed(2)} с`);
    if (s.error) meta.push(s.error);
    card.querySelector('.task-meta').textContent = meta.join('  ·  ');

    const terminal = ['done', 'error', 'cancelled'].includes(s.status);
    card.querySelector('.act-cancel').hidden = terminal;
    if (terminal) {
      $('task-live').textContent = `${rec.name}: ${STATUS_RU[s.status] ?? s.status}`;
    }
    if (s.status === 'done' && !rec.result) {
      enhancer.getResult(s.taskId).then((res) => {
        rec.result = res;
        rec.baseParams = res.params; // «как решил ИИ»
        enhancer.releaseTask(s.taskId); // результат скопирован — запись библиотеке не нужна
        card.querySelector('.act-open').hidden = false;
        card.querySelector('.act-download').hidden = false;
        updateStats();
        updateScorecard();
      }).catch(() => {
        enhancer.releaseTask(s.taskId);
      });
    } else if (terminal && s.status !== 'done') {
      enhancer.releaseTask(s.taskId); // ошибки и отмены тоже не копим
    }
  }

  // время обработки задачи без ожидания в очереди (очередь — свойство сессии, не изображения)
  function processingSeconds(rec) {
    const t = rec.result?.timings;
    if (!t?.totalMs) return null;
    return (t.totalMs - (t.queueMs ?? 0)) / 1000;
  }

  function updateStats() {
    const all = [...state.values()].filter((r) => r.lastSnapshot);
    const times = all.map(processingSeconds).filter((v) => v != null);
    const avg = times.length ? times.reduce((a, b) => a + b, 0) / times.length : 0;
    $('session-stats').textContent =
      `Задач: ${all.length} · Готово: ${times.length}` +
      (times.length ? ` · Среднее: ${avg.toFixed(2)} с` : '');
  }

  function download(taskId) {
    const rec = state.get(taskId);
    if (!rec?.result) return;
    const ext = rec.result.outputType.includes('png') ? 'png' : 'jpg';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(rec.result.blob);
    a.download = rec.name.replace(/\.[^.]+$/, '') + '_boosted.' + ext;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
  }

  const SLIDERS = { b: $('sl-b'), c: $('sl-c'), s: $('sl-s') };
  const OUTPUTS = { b: $('ov-b'), c: $('ov-c'), s: $('ov-s') };
  const clampP = (v, min, max) => Math.min(max, Math.max(min, v));

  let viewerReturnFocus = null;
  async function openViewer(taskId) {
    const rec = state.get(taskId);
    if (!rec?.result) return;
    currentViewer = taskId;
    viewerReturnFocus = document.activeElement;
    $('viewer').hidden = false;
    $('viewer-title').textContent = rec.name;
    $('viewer-close').focus();

    if (!rec.beforeUrl) {
      if (/heic|heif/i.test((rec.source.type ?? '') + rec.name)) {
        try {
          const r = await runOnce(rec.source, {
            params: { brightness: 1, contrast: 1, saturation: 1 },
            outputType: 'image/jpeg',
            quality: 0.9,
          });
          rec.beforeUrl = await displayUrl(r.blob, 'image/jpeg');
        } catch {
          rec.beforeUrl = rec.previewUrl ?? PLACEHOLDER;
        }
      } else {
        rec.beforeUrl = await displayUrl(rec.source, rec.source.type)
          .catch(() => rec.previewUrl ?? URL.createObjectURL(rec.source));
      }
    }
    $('img-before').src = rec.beforeUrl;
    await refreshAfter(rec);
    syncControls(rec.result.params, 'auto');
    renderReadout(rec);
    $('viewer').scrollIntoView({ behavior: 'smooth', block: 'start' });
    setDivider(50);
  }

  // вьюер работает с уменьшенной копией: полноразмерный кадр браузер перерисовывает
  // при каждом движении шторки, на многомегапиксельных фото это даёт вспышки фона
  const VIEW_MAX = 2048;
  async function displayUrl(blob, type) {
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, VIEW_MAX / Math.max(bmp.width, bmp.height));
    if (scale === 1) {
      bmp.close();
      return URL.createObjectURL(blob);
    }
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    const outType = /png/.test(type || '') ? 'image/png' : 'image/jpeg';
    const small = await new Promise((res) => c.toBlob(res, outType, 0.92));
    c.width = 1;
    c.height = 1;
    if (!small) throw new Error('toBlob failed');
    return URL.createObjectURL(small);
  }

  // декодируем новый кадр вне DOM и подменяем src атомарно —
  // иначе на время декодирования картинка пустеет и просвечивает фон
  let afterSeq = 0;
  async function refreshAfter(rec) {
    const seq = ++afterSeq;
    const url = await displayUrl(rec.result.blob, rec.result.outputType)
      .catch(() => URL.createObjectURL(rec.result.blob));
    const probe = new Image();
    probe.src = url;
    try { await probe.decode(); } catch {}
    if (seq !== afterSeq) { URL.revokeObjectURL(url); return; }
    const old = rec.afterUrl;
    rec.afterUrl = url;
    const img = $('img-after');
    img.src = url;
    img.style.filter = ''; // точный результат заменяет CSS-превью
    if (old && old !== url) setTimeout(() => URL.revokeObjectURL(old), 5000);
  }

  // мгновенный отклик на ползунки: приближение коррекции CSS-фильтрами
  // относительно уже показанного кадра; точный результат приходит следом
  function previewFilter(target) {
    const base = state.get(currentViewer)?.result?.params;
    if (!base) return;
    $('img-after').style.filter =
      `brightness(${(target.brightness / base.brightness).toFixed(3)}) ` +
      `contrast(${(target.contrast / base.contrast).toFixed(3)}) ` +
      `saturate(${(target.saturation / base.saturation).toFixed(3)})`;
  }

  function renderReadout(rec) {
    const p = rec.result.params;
    $('params-readout').innerHTML = `
      <span class="param-pill">Яркость <b>×${p.brightness.toFixed(2)}</b></span>
      <span class="param-pill">Контраст <b>×${p.contrast.toFixed(2)}</b></span>
      <span class="param-pill">Цветность <b>×${p.saturation.toFixed(2)}</b></span>
      <span class="param-pill">${rec.result.width}×${rec.result.height}
        (${(rec.result.width * rec.result.height / 1e6).toFixed(1)} Мпк)</span>`;
    const t = rec.result.timings;
    const fmt = (ms) => (ms == null ? '–' : (ms / 1000).toFixed(2) + ' с');
    $('timings-readout').textContent =
      `Декодирование ${fmt(t.decodeMs)} · Анализ ${fmt(t.analyzeMs)} · Применение ${fmt(t.applyMs)} · Кодирование ${fmt(t.encodeMs)} · Всего ${fmt(t.totalMs)}`;
  }

  function syncControls(p, presetName) {
    SLIDERS.b.value = clampP(p.brightness, 0.5, 2);
    SLIDERS.c.value = clampP(p.contrast, 0.5, 2.6);
    SLIDERS.s.value = clampP(p.saturation, 0.4, 2.6);
    for (const k of ['b', 'c', 's']) OUTPUTS[k].textContent = '×' + Number(SLIDERS[k].value).toFixed(2);
    document.querySelectorAll('.preset').forEach((el) =>
      el.classList.toggle('active', el.dataset.preset === presetName));
  }

  const PRESETS = {
    auto: (base) => base,
    soft: (base) => ({
      brightness: Math.pow(base.brightness, 0.7),
      contrast: Math.pow(base.contrast, 0.7),
      saturation: Math.pow(base.saturation, 0.7),
    }),
    strong: (base) => ({
      brightness: Math.pow(base.brightness, 1.25),
      contrast: Math.pow(base.contrast, 1.25),
      saturation: Math.pow(base.saturation, 1.25),
    }),
    vivid: (base) => ({
      brightness: base.brightness,
      contrast: clampP(base.contrast * 1.08, 0.34, 2.9),
      saturation: clampP(Math.max(base.saturation, 1) * 1.35, 0.34, 2.9),
    }),
  };

  let applySeq = 0;
  let activeApplyTaskId = null; // прошлый apply отменяется, а не доезжает впустую
  async function applyCustom(params, presetName) {
    const rec = state.get(currentViewer);
    if (!rec) return;
    const seq = ++applySeq;
    previewFilter(params);
    $('after-clip').classList.add('busy');
    if (activeApplyTaskId) enhancer.cancelTask(activeApplyTaskId);
    const taskId = enhancer.createTask(rec.source, {
      params,
      outputType: rec.result.outputType,
    });
    activeApplyTaskId = taskId;
    try {
      const res = await enhancer.getResult(taskId);
      if (seq !== applySeq) return; // пришёл более новый запрос — этот устарел
      rec.result = res;
      await refreshAfter(rec);
      renderReadout(rec);
      syncControls(res.params, presetName);
    } catch (e) {
      if (e.name !== 'CancelledError') console.warn('applyParams:', e.message);
      if (seq === applySeq) $('img-after').style.filter = '';
    } finally {
      enhancer.releaseTask(taskId);
      if (activeApplyTaskId === taskId) activeApplyTaskId = null;
      if (seq === applySeq) $('after-clip').classList.remove('busy');
    }
  }

  document.querySelectorAll('.preset').forEach((el) =>
    el.addEventListener('click', () => {
      const rec = state.get(currentViewer);
      if (!rec?.baseParams) return;
      applyCustom(PRESETS[el.dataset.preset](rec.baseParams), el.dataset.preset);
    }),
  );

  let sliderTimer = 0;
  for (const k of ['b', 'c', 's']) {
    SLIDERS[k].addEventListener('input', () => {
      OUTPUTS[k].textContent = '×' + Number(SLIDERS[k].value).toFixed(2);
      document.querySelectorAll('.preset').forEach((el) => el.classList.remove('active'));
      const target = {
        brightness: Number(SLIDERS.b.value),
        contrast: Number(SLIDERS.c.value),
        saturation: Number(SLIDERS.s.value),
      };
      previewFilter(target); // живой отклик прямо во время движения ползунка
      clearTimeout(sliderTimer);
      sliderTimer = setTimeout(() => applyCustom(target, ''), 250);
    });
  }

  $('btn-reset').addEventListener('click', () => {
    const rec = state.get(currentViewer);
    if (rec?.baseParams) applyCustom(rec.baseParams, 'auto');
  });
  function closeViewer() {
    $('viewer').hidden = true;
    if (viewerReturnFocus?.isConnected) viewerReturnFocus.focus();
    viewerReturnFocus = null;
  }
  $('viewer-close').addEventListener('click', closeViewer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('viewer').hidden) closeViewer();
  });
  $('btn-download').addEventListener('click', () => currentViewer && download(currentViewer));

  const compare = $('compare');
  let dividerPct = 50;
  function setDivider(pct) {
    dividerPct = Math.max(0, Math.min(100, pct));
    $('divider').style.left = dividerPct + '%';
    $('after-clip').style.clipPath = `inset(0 0 0 ${dividerPct}%)`;
    compare.setAttribute('aria-valuenow', String(Math.round(dividerPct)));
  }
  let dragging = false;
  compare.addEventListener('pointerdown', (e) => {
    dragging = true;
    compare.setPointerCapture(e.pointerId);
    moveDivider(e);
  });
  compare.addEventListener('pointermove', (e) => dragging && moveDivider(e));
  compare.addEventListener('pointerup', () => { dragging = false; });
  compare.addEventListener('dblclick', () => {
    setDivider(dividerPct < 25 ? 50 : dividerPct < 75 ? 100 : 0);
  });
  compare.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { setDivider(dividerPct - 5); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { setDivider(dividerPct + 5); e.preventDefault(); }
  });
  function moveDivider(e) {
    const r = compare.getBoundingClientRect();
    setDivider(((e.clientX - r.left) / r.width) * 100);
  }
})();
