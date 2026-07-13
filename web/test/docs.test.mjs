// консистентность документации: контрактные термины присутствуют и не расходятся
// между Markdown-источниками, сгенерированным HTML и собранным сайтом
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.join(webRoot, '..');
const read = (p) => readFileSync(path.join(repoRoot, p), 'utf8');

test('API.md документирует весь публичный контракт', () => {
  const api = read('docs/API.md');
  for (const term of [
    'createTask', 'getStatus', 'cancelTask', 'getResult', 'releaseTask',
    'getDiagnostics', 'dispose', 'analyze', 'applyParams', 'preload', 'listTasks',
    'taskstatuschange', 'stage', 'CancelledError',
    'workerUrl', 'taskTimeoutMs', 'maxPixels', 'maxInputBytes', 'maxConcurrency',
    'queueMs', 'pipelineMs', 'totalMs',
    'image/jpeg', 'image/png',
  ]) {
    assert.ok(api.includes(term), `docs/API.md: нет ${term}`);
  }
});

test('ТЗ покрывает требования задания и согласовано с API', () => {
  const tz = read('docs/TZ.md');
  for (const term of ['15 Мпк', '10 МБ', 'JPG', 'PNG', 'HEIC', 'BMP']) {
    assert.ok(tz.includes(term), `docs/TZ.md: нет ${term}`);
  }
  for (const term of [
    'createTask', 'getStatus', 'cancelTask', 'getResult', 'taskstatuschange',
    'preload', 'releaseTask', 'getDiagnostics',
  ]) {
    assert.ok(tz.includes(term), `docs/TZ.md: нет ${term}`);
  }
});

test('README описывает проект и его ключевые ограничения', () => {
  const readme = read('README.md');
  for (const term of ['15 Мпк', '10 МБ', 'JPG', 'PNG', 'HEIC', 'BMP', 'libheif']) {
    assert.ok(readme.includes(term), `README.md: нет ${term}`);
  }
});

test('числа результатов совпадают в ТЗ, README и отчёте о качестве', () => {
  const tz = read('docs/TZ.md');
  const readme = read('README.md');
  const report = read('web/demo/quality_report.html');
  for (const value of ['+9.63', '72/72', '97%']) {
    for (const [doc, name] of [[tz, 'docs/TZ.md'], [readme, 'README.md'], [report, 'quality_report.html']]) {
      assert.ok(doc.includes(value), `${name}: нет ${value}`);
    }
  }
});

test('сгенерированные HTML-страницы синхронизированы с Markdown', () => {
  const tzHtml = read('web/demo/TZ.html');
  const apiHtml = read('web/demo/API.html');
  assert.ok(tzHtml.includes('Техническое задание'));
  for (const term of ['releaseTask', 'workerUrl', 'stage', 'getDiagnostics']) {
    assert.ok(apiHtml.includes(term), `web/demo/API.html отстал от docs/API.md: нет ${term} — запустите ml/src/docs_to_html.py`);
  }
});

test('относительные ссылки собранного сайта резолвятся', () => {
  const site = path.join(webRoot, 'site');
  if (!existsSync(site)) {
    assert.fail('site/ не собран — npm run build перед тестами');
  }
  for (const page of readdirSync(site).filter((f) => f.endsWith('.html'))) {
    const html = readFileSync(path.join(site, page), 'utf8');
    for (const [, href] of html.matchAll(/href="([^"#]+)"/g)) {
      if (/^(https?:|data:|mailto:)/.test(href)) continue;
      const target = href === './' ? 'index.html' : href;
      assert.ok(
        existsSync(path.join(site, target)),
        `${page}: битая ссылка ${href}`,
      );
    }
  }
});
