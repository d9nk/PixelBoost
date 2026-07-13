# Справочник API

Подключение через script-тег (UMD):
```html
<script src="pixelboost.umd.js"></script>
<script>
  const enhancer = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
</script>
```

Подключение из npm (ESM):
```js
import { ImageEnhancer, CancelledError } from 'pixelboost';
```

Рядом с ассетами должны лежать `model.json`, `model.bin`, `pixelboost.worker.js`,
`libheif.js` и `libheif.wasm`. Декодер libheif загружается только при подаче HEIC.
Если файлы лежат в другом месте, путь задаётся опцией `assetsBaseUrl`, а отдельный
адрес воркера — опцией `workerUrl`.

## Класс `ImageEnhancer`

```ts
new ImageEnhancer(options?: {
  assetsBaseUrl?: string;   // база ассетов; по умолчанию — рядом со скриптом
  workerUrl?: string;       // явный URL pixelboost.worker.js (строгий CSP, CDN)
  maxConcurrency?: number;  // одновременных задач (по умолчанию 2)
  maxPixels?: number;       // лимит площади входа (по умолчанию 16 700 000)
  maxInputBytes?: number;   // лимит размера закодированного входа (128 МиБ)
  taskTimeoutMs?: number;   // лимит времени задачи (30 000; 0 — выключить)
  disableWorkers?: boolean; // отладка: всё в главном потоке
  disableWebGL?: boolean;   // отладка: CPU-применение
  disableSafetyGate?: boolean; // отключить демпфер экстремальных кадров
  onStatusChange?: (s: TaskSnapshot) => void;
})
```

**Safety gate** включён по умолчанию. На почти чёрных, почти белых и
бесструктурных кадрах предсказание сети недостоверно, поэтому параметры плавно
сжимаются к тождественной коррекции. Гейт действует при анализе и не трогает
явные параметры в `applyParams`.

Некорректные значения опций дают **синхронную ошибку** (`TypeError` или
`RangeError`). Ничего не приводится «тихо». Лимиты площади и байтов проверяются
до копий и аллокаций для всех типов источников.

### Исполнители и CSP

Порядок выбора исполнителя: внешний `pixelboost.worker.js`, затем inline
blob-воркер, затем главный поток с чанкованием. Под строгим CSP достаточно
`worker-src 'self'`, разрешать `blob:` не требуется. Превышение `taskTimeoutMs`
даёт терминальный статус `error` с понятным сообщением.

### Основные методы

| Метод | Описание |
|---|---|
| `createTask(source, opts?) → string` | **Постановка задачи.** Источник: `File \| Blob \| ArrayBuffer \| Uint8Array \| ImageData \| ImageBitmap \| HTMLImageElement \| HTMLCanvasElement \| string(URL)`. Синхронно возвращает id, обработка стартует асинхронно. |
| `getStatus(id) → TaskSnapshot \| undefined` | **Статус задачи**: `{ taskId, status, stage, progress, params?, timings?, error?, fileName? }`. Возвращается копия, её можно менять безопасно. |
| `cancelTask(id) → boolean` | **Прерывание.** `true`, если задача существовала и остановлена. Из очереди — мгновенно, в работе — на ближайшей границе стадии или чанка. |
| `getResult(id) → Promise<EnhanceResult>` | **Получение готового изображения.** Ожидает завершения. Отклоняется при ошибке (`Error`) или отмене (`CancelledError`). |

`EnhanceResult`: `{ taskId, blob, width, height, outputType, params, timings }`.

### Статусы, стадия и прогресс

`queued → decoding → analyzing → enhancing → encoding → done`.
Терминальные статусы — `done`, `error` и `cancelled`. `progress` растёт от 0 до 1.
Поле `stage` хранит последнюю достигнутую стадию. После `error` по нему видно,
на какой стадии задача упала.

`timings` (мс): `queueMs` — ожидание в очереди, `decodeMs`, `analyzeMs`,
`applyMs`, `encodeMs` — стадии, `pipelineMs` — чистое время конвейера,
`totalMs` — полное время от `createTask` до терминального статуса.

### Событие

```js
enhancer.addEventListener('taskstatuschange', (e) => {
  const { taskId, status, stage, progress, params } = e.detail;
});
```

Возникает при каждой смене статуса или прогресса (шаг не меньше 1%). Первое
событие `queued` приходит после возврата `createTask`, поэтому id уже известен
подписчику. Дублируется колбэками `onStatusChange` (конструктор) и `onProgress`
(опция задачи).

### Дополнительные методы

| Метод | Описание |
|---|---|
| `analyze(source) → Promise<EnhanceParams>` | Только подбор параметров `{brightness, contrast, saturation}`. Множители, 1 — без изменений. |
| `applyParams(source, params, opts?) → Promise<EnhanceResult>` | Применить заданные параметры без анализа (ручная докрутка). |
| `preload() → Promise<void>` | Прогрев: воркер, модель и JIT. |
| `listTasks() → TaskSnapshot[]` | Снимки всех неосвобождённых задач. |
| `releaseTask(id) → boolean` | Удалить запись завершённой задачи вместе с Blob результата. Освобождает память. `false`, если задача ещё идёт или не существует. |
| `getDiagnostics() → EnhancerDiagnostics` | `{ execution: 'worker-external' \| 'worker-blob' \| 'main' \| 'none', workersBroken, version }`. Показывает, какой исполнитель обслуживает задачи. |
| `dispose()` | Остановить воркеры, отклонить незавершённые задачи, удалить все записи. |

### Опции задачи

```ts
createTask(source, {
  outputType?: 'auto' | 'image/jpeg' | 'image/png' | 'image/webp', // auto: PNG при альфе или PNG-входе, иначе JPEG
  quality?: number,     // 0..1, по умолчанию 0.92 (для JPEG/WebP)
  strength?: number,    // 0..2 — сила коррекции, по умолчанию 1
  params?: EnhanceParams,   // явные параметры (= applyParams), каждый в [1/3, 3]
  analyzeOnly?: boolean,    // только анализ (= analyze)
  signal?: AbortSignal,     // отмена через AbortController
  fileName?: string,
  onProgress?: (s: TaskSnapshot) => void,
})
```

Недопустимые `outputType`, `quality`, `strength` или `params` — синхронная ошибка.

## Пример: полный цикл с прогрессом и отменой

```js
const enhancer = new PixelBoost.ImageEnhancer();
enhancer.addEventListener('taskstatuschange', (e) => {
  progressBar.value = e.detail.progress;
  label.textContent = e.detail.status;
});

const id = enhancer.createTask(fileInput.files[0]);          // постановка задачи
cancelBtn.onclick = () => enhancer.cancelTask(id);           // прерывание по кнопке
try {
  const { blob, params, timings } = await enhancer.getResult(id); // готовый результат
  img.src = URL.createObjectURL(blob);
  console.log('коррекция:', params, 'время:', timings.totalMs, 'мс');
} catch (e) {
  if (e.name === 'CancelledError') console.log('отменено');
  else console.error(e);
} finally {
  enhancer.releaseTask(id);                                  // не копим Blob-результаты
}
```

## Замечания

- Все вычисления локальны, файлы не покидают устройство. EXIF-метаданные в
  результат не переносятся, ориентация применяется к пикселям.
- Выход — sRGB. Максимальная площадь по умолчанию 16.7 Мпк (по ТЗ гарантируется
  15 Мпк). Лимит настраивается опцией `maxPixels` и проверяется до аллокаций.
- HEIC: декодер libheif подгружается отдельным файлом только при необходимости.
  В Safari используется нативное декодирование.
- Формула коррекции (фиксированный порядок): яркость `y = b·x`, контраст
  `y = μ + c·(y − μ)` с `μ = clamp(b·μ₀)`, насыщенность `y = Y + s·(y − Y)`
  по Rec.601, затем clamp. Здесь `μ₀` — средняя яркость миниатюры 224×224.
