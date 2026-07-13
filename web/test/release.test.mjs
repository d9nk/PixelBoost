// независимая проверка релизного архива: состав по allowlist и бюджет размера
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const zipPath = path.join(repoRoot, 'pixelboost-site.zip');

const REQUIRED = [
  'index.html', 'app.js', 'style.css',
  'pixelboost.esm.js', 'pixelboost.umd.js', 'pixelboost.cjs', 'pixelboost.worker.js',
  'model.json', 'model.bin', 'libheif.js', 'libheif.wasm',
  'TZ.html', 'API.html', 'quality_report.html', 'size-report.json',
  'samples/manifest.json',
];

// данные (не код): не входят в бюджет 10 МБ
const DATA_PREFIXES = ['samples/'];

const FORBIDDEN_PATTERNS = [
  /^csp/, /\.d\.ts$/, /\.map$/, /\.spec\./, /\.test\./,
  /node_modules\//, /^test\//, /^src\//, /\.pt$/, /^worker\//,
  /^reports?\//, /^data\//, /^\.git/,
];

function listZip(dir) {
  const out = [];
  const walk = (d, prefix) => {
    for (const entry of execFileSync('ls', ['-A', d], { encoding: 'utf8' }).split('\n').filter(Boolean)) {
      const full = path.join(d, entry);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (statSync(full).isDirectory()) walk(full, rel);
      else out.push(rel);
    }
  };
  walk(dir, '');
  return out.sort();
}

test('релизный архив: состав и бюджет', { skip: !existsSync(zipPath) && 'pixelboost-site.zip не создан — запускается из package_release.sh' }, () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pixelboost-release-'));
  try {
    execFileSync('unzip', ['-q', zipPath, '-d', tmp]);
    const files = listZip(tmp);

    for (const f of REQUIRED) {
      assert.ok(files.includes(f), `в архиве нет обязательного файла: ${f}`);
    }
    const samples = files.filter((f) => f.startsWith('samples/') && f !== 'samples/manifest.json');
    assert.equal(samples.length, 7, `ожидалось 7 примеров, найдено ${samples.length}`);

    const forbidden = files.filter((f) => FORBIDDEN_PATTERNS.some((re) => re.test(f)));
    assert.deepEqual(forbidden, [], `в архив попало лишнее: ${forbidden.join(', ')}`);

    // независимый пересчёт клиентского кода (всё, кроме образцов-данных)
    let codeBytes = 0;
    for (const f of files) {
      if (DATA_PREFIXES.some((p) => f.startsWith(p))) continue;
      codeBytes += statSync(path.join(tmp, f)).size;
    }
    assert.ok(
      codeBytes < 10 * 1024 * 1024,
      `клиентский код ${(codeBytes / 1048576).toFixed(2)} МБ ≥ бюджета 10 МБ`,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
