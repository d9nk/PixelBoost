#!/usr/bin/env bash
# Релизная сборка: чистое дерево → npm ci → typecheck → build → unit → e2e →
# синхронность доков → zip по allowlist.
# SKIP_E2E=1 — только для девелоперского smoke; артефакт помечается НЕ релизным.
set -euo pipefail
cd "$(dirname "$0")"
REPO=$(cd .. && pwd)

echo "=== 0. Чистота исходников ==="
if ! git -C "$REPO" diff --quiet || ! git -C "$REPO" diff --cached --quiet; then
  echo "ОТКАЗ: в рабочем дереве незакоммиченные изменения — релиз только из чистого состояния" >&2
  git -C "$REPO" status --short >&2
  exit 1
fi

echo "=== 1. Удаление старых артефактов ==="
rm -f "$REPO/pixelboost-site.zip"
rm -rf dist site build node_modules/.cache

echo "=== 2. Зависимости и сборка ==="
npm ci --no-audit --no-fund
npm run typecheck
npm run build

echo "=== 3. Синхронность сгенерированных доков ==="
if [ -x "$REPO/ml/.venv/bin/python" ]; then
  "$REPO/ml/.venv/bin/python" "$REPO/ml/src/docs_to_html.py"
else
  echo "ОТКАЗ: нет $REPO/ml/.venv — выполните 'cd ml && uv sync' (docs_to_html нужен для проверки)" >&2
  exit 1
fi
if ! git -C "$REPO" diff --quiet -- web/demo/TZ.html web/demo/API.html; then
  echo "ОТКАЗ: web/demo/{TZ,API}.html рассинхронизированы с docs/*.md — закоммитьте регенерацию" >&2
  exit 1
fi
# пересобрать site с актуальными страницами
npm run build

echo "=== 4. Тесты ==="
npm run test:unit
if [ "${SKIP_E2E:-0}" = "1" ]; then
  echo "!!! SKIP_E2E=1: e2e пропущены — артефакт годен только для локальной проверки, НЕ для релиза"
else
  npm run test:e2e
fi

echo "=== 5. Архив по allowlist ==="
(
  cd site
  zip -q "$REPO/pixelboost-site.zip" \
    index.html app.js style.css \
    pixelboost.esm.js pixelboost.umd.js pixelboost.cjs pixelboost.worker.js \
    model.json model.bin libheif.js libheif.wasm \
    TZ.html API.html quality_report.html size-report.json \
    samples/*
)

echo "=== 6. Независимая проверка содержимого архива ==="
node --test test/release.test.mjs

echo
echo "site zip:    $(du -h "$REPO/pixelboost-site.zip" | cut -f1)  pixelboost-site.zip"
if [ "${SKIP_E2E:-0}" = "1" ]; then
  echo "СТАТУС: смоук-артефакт (SKIP_E2E) — перед публикацией прогнать полный гейт"
else
  echo "СТАТУС: все проверки зелёные — архив готов к публикации"
fi
