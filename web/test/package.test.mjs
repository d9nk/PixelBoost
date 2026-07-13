// поставка npm-пакета: все заявленные точки входа реально работают
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const dist = path.join(webRoot, 'dist');
const require = createRequire(import.meta.url);

test('ESM, CommonJS, browser-global и декларации существуют и экспортируют ImageEnhancer', async () => {
  const esm = await import(path.join(dist, 'pixelboost.esm.js'));
  assert.equal(typeof esm.ImageEnhancer, 'function');
  assert.equal(typeof esm.CancelledError, 'function');

  const cjs = require(path.join(dist, 'pixelboost.cjs'));
  assert.equal(typeof cjs.ImageEnhancer, 'function');

  const umd = readFileSync(path.join(dist, 'pixelboost.umd.js'), 'utf8');
  assert.ok(umd.includes('PixelBoost'), 'UMD не определяет глобальное имя PixelBoost');

  assert.ok(existsSync(path.join(dist, 'index.d.ts')), 'нет dist/index.d.ts');
  assert.ok(existsSync(path.join(dist, 'pixelboost.worker.js')), 'нет внешнего воркера');
});

test('package.json указывает на существующие файлы и корректные exports', () => {
  const pkg = JSON.parse(readFileSync(path.join(webRoot, 'package.json'), 'utf8'));
  for (const key of ['main', 'module', 'types', 'unpkg']) {
    assert.ok(existsSync(path.join(webRoot, pkg[key])), `${key}: ${pkg[key]} не существует`);
  }
  for (const [entry, target] of Object.entries(pkg.exports)) {
    const file = typeof target === 'string' ? target : target.import;
    assert.ok(existsSync(path.join(webRoot, file)), `exports[${entry}] → ${file} не существует`);
  }
  assert.equal(pkg.sideEffects, false);
});

test('строгий TypeScript-потребитель компилируется против index.d.ts', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pixelboost-consumer-'));
  try {
    const consumer = path.join(tmp, 'consumer.ts');
    const indexJs = path.join(dist, 'index.js'); // резолвится в index.d.ts
    writeFileSync(
      consumer,
      `import { CancelledError, ImageEnhancer } from ${JSON.stringify(indexJs)};
import type { EnhancerOptions, TaskSnapshot } from ${JSON.stringify(indexJs)};
const options: EnhancerOptions = { maxConcurrency: 2, taskTimeoutMs: 0 };
const enhancer = new ImageEnhancer(options);
const snapshot: TaskSnapshot | undefined = enhancer.getStatus('id');
if (snapshot?.status === 'error') console.log(snapshot.error);
const diag = enhancer.getDiagnostics();
const execution: 'worker-external' | 'worker-blob' | 'main' | 'none' = diag.execution;
console.log(execution, CancelledError.name);
`,
    );
    execFileSync(
      'npx',
      [
        'tsc', '--strict', '--noEmit', '--skipLibCheck',
        '--target', 'es2020', '--module', 'esnext', '--moduleResolution', 'bundler',
        '--lib', 'es2020,dom',
        consumer,
      ],
      { cwd: webRoot, stdio: 'pipe' },
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('npm pack: только dist и README, без демо/тестов/датасетов', () => {
  const json = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: webRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  const [info] = JSON.parse(json);
  const files = info.files.map((f) => f.path);
  assert.ok(files.includes('dist/pixelboost.esm.js'));
  assert.ok(files.includes('dist/index.d.ts'));
  assert.ok(files.includes('README.md'));
  const forbidden = files.filter((f) =>
    /^(demo|site|test|build|node_modules)\//.test(f) || /\.spec\.|samples\//.test(f),
  );
  assert.deepEqual(forbidden, [], `в пакет попало лишнее: ${forbidden.join(', ')}`);
});
