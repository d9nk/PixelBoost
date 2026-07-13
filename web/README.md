# PixelBoost (браузерная библиотека)

Улучшение фотографий целиком на устройстве пользователя: компактная CNN подбирает
яркость/контраст/цветность по миниатюре, WebGL2/CPU применяет их к полному кадру.
Файлы не покидают браузер. Форматы: JPG, PNG, BMP, HEIC; площадь до 15 Мпк.

## Подключение через script-тег

Положите рядом файлы `pixelboost.umd.js`, `pixelboost.worker.js`, `model.json`,
`model.bin`, `libheif.js`, `libheif.wasm` (всё лежит в `dist/`):

```html
<script src="pixelboost.umd.js"></script>
<script>
  const enhancer = new PixelBoost.ImageEnhancer();
  const id = enhancer.createTask(file);                       // File/Blob/URL/ImageData/…
  enhancer.addEventListener('taskstatuschange', (e) => console.log(e.detail));
  const { blob } = await enhancer.getResult(id);
  enhancer.releaseTask(id);                                   // освободить результат
</script>
```

## Подключение из npm/бандлера

```js
import { ImageEnhancer, CancelledError } from 'pixelboost';

const enhancer = new ImageEnhancer({
  // каталог с model.json/model.bin/libheif*/pixelboost.worker.js
  assetsBaseUrl: '/assets/pixelboost/',
  // или явный URL внешнего воркера (важно для строгого CSP без blob:)
  workerUrl: '/assets/pixelboost/pixelboost.worker.js',
});
```

Скопируйте в статику приложения содержимое `dist/` без `*.esm/umd/cjs` — модель,
воркер и libheif загружаются в рантайме по `assetsBaseUrl`.

## Исполнение и CSP

Порядок исполнителей: внешний `pixelboost.worker.js` → inline blob-воркер →
чанкованный главный поток. Под строгим CSP достаточно `worker-src 'self'`
(blob: не требуется). Текущий исполнитель виден в `enhancer.getDiagnostics()`.

## Основные опции

| Опция | По умолчанию | Смысл |
|---|---|---|
| `maxConcurrency` | 2 | одновременных задач |
| `maxPixels` | 16 700 000 | лимит площади входа (проверяется до аллокаций) |
| `maxInputBytes` | 128 МиБ | лимит размера закодированного входа |
| `taskTimeoutMs` | 30 000 | лимит активной обработки; 0 — выключить |
| `disableWorkers` / `disableWebGL` | false | отладочные пути |

Некорректные значения опций и параметров задач — синхронная ошибка, ничего не
приводится «тихо». Полный справочник методов и событий — `docs/API.md` в репозитории.

HEIC декодируется через [libheif](https://github.com/strukturag/libheif) —
библиотека загружается отдельным файлом только при обработке HEIC.
