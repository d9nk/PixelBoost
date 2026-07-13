// node test/run_reference.mjs [chromium|firefox|webkit] [--run-id <id>]
// Прогон эталонного пула через реальный браузер. Результаты неизменяемы:
// reports/runs/<run-id>/<browser>/{results.json, enhanced/*.png};
// метаданные привязывают прогон к модели, пулу, браузеру, платформе и коммиту.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { safeResolve } from './safe-path.mjs';

const args = process.argv.slice(2);
const browserName = args.find((a) => !a.startsWith('--')) ?? 'chromium';
const runIdFlag = args.indexOf('--run-id');
const pw = await import('playwright-core').catch(() => import('@playwright/test'));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.join(root, '..');
const site = path.join(root, 'site');
const pool = path.join(repoRoot, 'reference', 'pool');

const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const modelBinSha = sha256(path.join(site, 'model.bin'));
const modelJsonSha = sha256(path.join(site, 'model.json'));
const poolManifestSha = sha256(path.join(pool, 'pool.json'));

const runId =
  runIdFlag >= 0
    ? args[runIdFlag + 1]
    : `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}Z-${modelBinSha.slice(0, 12)}`;
if (!runId || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) {
  console.error(`некорректный --run-id: ${runId}`);
  process.exit(2);
}

const outBase = path.join(repoRoot, 'reports', 'runs', runId, browserName);
if (existsSync(outBase)) {
  console.error(`отказ: ${outBase} уже существует — прогоны неизменяемы, выберите новый --run-id`);
  process.exit(2);
}
const outDir = path.join(outBase, 'enhanced');
mkdirSync(outDir, { recursive: true });

let gitCommit = null;
try {
  gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
} catch (e) {
  console.warn('git commit недоступен:', e.message);
}

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.bmp': 'image/bmp', '.heic': 'image/heic',
};

// два изолированных корня (site и pool), канонич. сдерживание путей, только loopback
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const inPool = url.pathname.startsWith('/pool/');
    const rootDir = inPool ? pool : site;
    const rel = inPool ? url.pathname.slice(5) : url.pathname === '/' ? '/index.html' : url.pathname;
    const fp = await safeResolve(rootDir, rel);
    if (!fp || statSync(fp).isDirectory()) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(fp)] ?? 'application/octet-stream' });
    createReadStream(fp).pipe(res);
  } catch (e) {
    console.error('reference server:', e);
    res.writeHead(500, { 'content-type': 'text/plain' }).end('server error');
  }
});
await new Promise((r) => server.listen(8931, '127.0.0.1', r));

const manifest = JSON.parse(readFileSync(path.join(pool, 'pool.json'), 'utf8'));
console.log(`run ${runId}: пул ${manifest.length} кейсов, браузер ${browserName}`);

const browser = await pw[browserName].launch();
const page = await (await browser.newContext()).newPage();
page.on('pageerror', (e) => console.error('PAGE ERROR:', e.message));
await page.goto('http://127.0.0.1:8931/');
await page.waitForFunction(() => typeof PixelBoost !== 'undefined');

const userAgent = await page.evaluate(() => navigator.userAgent);
await page.evaluate(async () => {
  window.__enh = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './', maxConcurrency: 1 });
  await window.__enh.preload();
});

const results = [];
for (const [i, item] of manifest.entries()) {
  const r = await page.evaluate(async ({ degraded }) => {
    const blob = await (await fetch('/pool/' + degraded)).blob();
    const t0 = performance.now();
    const id = window.__enh.createTask(blob, { outputType: 'image/png' });
    const res = await window.__enh.getResult(id);
    // base64 через FileReader — на порядки быстрее сериализации массива чисел
    const b64 = await new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result.split(',')[1]);
      fr.readAsDataURL(res.blob);
    });
    window.__enh.releaseTask(id); // Blob результата не удерживается между кейсами
    return {
      params: res.params,
      timings: res.timings,
      totalMs: performance.now() - t0,
      width: res.width,
      height: res.height,
      png: b64,
    };
  }, item);
  const outName = item.id + '.png';
  writeFileSync(path.join(outDir, outName), Buffer.from(r.png, 'base64'));
  r.png = null; // не копим base64 в памяти Node
  results.push({
    id: item.id,
    kind: item.kind,
    original: item.original,
    degraded: item.degraded,
    enhanced: 'enhanced/' + outName,
    deg_params: item.deg_params,
    pred_params: r.params,
    timings: r.timings,
    totalMs: r.totalMs,
    mpx: (r.width * r.height) / 1e6,
  });
  if ((i + 1) % 10 === 0 || i === manifest.length - 1) {
    console.log(`  ${i + 1}/${manifest.length} обработано`);
  }
}

const metadata = {
  run_id: runId,
  generated_at: new Date().toISOString(),
  command: `node test/run_reference.mjs ${browserName} --run-id ${runId}`,
  browser: browserName,
  browser_version: browser.version(),
  user_agent: userAgent,
  platform: `${os.platform()} ${os.release()} ${os.arch()}`,
  hardware: os.cpus()[0]?.model ?? 'unknown',
  model_bin_sha256: modelBinSha,
  model_json_sha256: modelJsonSha,
  pool_manifest_sha256: poolManifestSha,
  git_commit: gitCommit,
  case_count: results.length,
};
writeFileSync(
  path.join(outBase, 'results.json'),
  JSON.stringify({ metadata, results }, null, 1),
);
const times = results.map((r) => r.totalMs);
const avg = times.reduce((a, b) => a + b, 0) / times.length;
console.log(
  `готово → ${path.relative(repoRoot, outBase)}: среднее ${(avg / 1000).toFixed(2)} с, максимум ${(Math.max(...times) / 1000).toFixed(2)} с`,
);
await browser.close();
server.close();
