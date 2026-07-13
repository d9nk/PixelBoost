import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(root, '..');
const dist = path.join(root, 'dist');
const site = path.join(root, 'site');
const buildDir = path.join(root, 'build');
// чистая пересборка: устаревшие файлы не должны копиться ни в dist, ни в site
rmSync(dist, { recursive: true, force: true });
rmSync(site, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
mkdirSync(buildDir, { recursive: true });

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const banner = `/* PixelBoost v${pkg.version} */`;

await build({
  entryPoints: [path.join(root, 'src/worker/worker.ts')],
  bundle: true,
  format: 'iife', // classic worker: importScripts доступен
  target: ['chrome90', 'firefox105', 'safari15.4'],
  minify: true,
  outfile: path.join(buildDir, 'worker.js'),
  banner: { js: banner },
  logLevel: 'warning',
});
copyFileSync(path.join(buildDir, 'worker.js'), path.join(buildDir, 'worker-inline.txt'));

const common = {
  entryPoints: [path.join(root, 'src/index.ts')],
  bundle: true,
  target: ['chrome90', 'firefox105', 'safari15.4'],
  minify: true,
  loader: { '.txt': 'text' },
  banner: { js: banner },
  logLevel: 'warning',
};
await build({
  ...common,
  format: 'esm',
  outfile: path.join(dist, 'pixelboost.esm.js'),
});
await build({
  ...common,
  format: 'iife',
  globalName: 'PixelBoost',
  outfile: path.join(dist, 'pixelboost.umd.js'),
});
await build({
  ...common,
  format: 'cjs',
  platform: 'neutral',
  outfile: path.join(dist, 'pixelboost.cjs'),
});
// отдельный файл воркера — основной путь исполнения и обязательный для строгого CSP
copyFileSync(path.join(buildDir, 'worker.js'), path.join(dist, 'pixelboost.worker.js'));

// декларации типов: dist/index.d.ts + соседние модули
execFileSync(
  'npx',
  ['tsc', '-p', 'tsconfig.json', '--declaration', '--emitDeclarationOnly', '--noEmit', 'false', '--outDir', dist],
  { cwd: root, stdio: 'inherit' },
);

// ядро для Node-тестов (паритет с PyTorch)
await build({
  entryPoints: [path.join(root, 'src/core-node.ts')],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  outfile: path.join(buildDir, 'core-node.mjs'),
  logLevel: 'warning',
});

function findLibheif() {
  const pkgDir = path.join(root, 'node_modules', 'libheif-js');
  const candidates = [
    // split-вариант: 80К glue + 1МБ wasm (bundle-вариант дублирует wasm внутри js)
    ['libheif-wasm/libheif.js', 'libheif-wasm/libheif.wasm'],
    ['libheif-wasm/libheif-bundle.js', null],
    ['libheif/libheif.js', null],
  ];
  for (const [js, wasm] of candidates) {
    const jsPath = path.join(pkgDir, js);
    if (existsSync(jsPath) && (!wasm || existsSync(path.join(pkgDir, wasm)))) {
      return { jsPath, wasmPath: wasm ? path.join(pkgDir, wasm) : null };
    }
  }
  throw new Error('libheif-js: не найден подходящий бандл — проверьте node_modules');
}
const heif = findLibheif();
copyFileSync(heif.jsPath, path.join(dist, 'libheif.js'));
if (heif.wasmPath) copyFileSync(heif.wasmPath, path.join(dist, 'libheif.wasm'));

const exported = path.join(repoRoot, 'ml', 'exported');
for (const f of ['model.json', 'model.bin']) {
  const src = path.join(exported, f);
  if (!existsSync(src)) {
    throw new Error(`${src} не найден — сначала экспортируйте модель (ml/src/export_weights.py)`);
  }
  copyFileSync(src, path.join(dist, f));
}

mkdirSync(site, { recursive: true });
mkdirSync(path.join(site, 'samples'), { recursive: true });
const demoDir = path.join(root, 'demo');
const demoCode = ['index.html', 'style.css', 'app.js'];
for (const f of demoCode) copyFileSync(path.join(demoDir, f), path.join(site, f));
copyTree(dist, site);
const samplesDir = path.join(demoDir, 'samples');
if (existsSync(samplesDir)) {
  for (const f of readdirSync(samplesDir)) {
    copyFileSync(path.join(samplesDir, f), path.join(site, 'samples', f));
  }
}
for (const f of ['TZ.html', 'API.html', 'quality_report.html']) {
  const src = path.join(demoDir, f);
  if (existsSync(src)) copyFileSync(src, path.join(site, f));
}
// CSP-стенды для e2e: в dev-site есть, в релизный zip не попадают
for (const f of ['csp.html', 'csp-noworker.html']) {
  copyFileSync(path.join(root, 'test', f), path.join(site, f));
}

function copyTree(from, to) {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      mkdirSync(dst, { recursive: true });
      copyTree(src, dst);
    } else {
      copyFileSync(src, dst);
    }
  }
}

function walkFiles(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkFiles(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}

// все заявленные в package.json артефакты обязаны существовать
const REQUIRED_OUTPUTS = [
  'pixelboost.esm.js',
  'pixelboost.umd.js',
  'pixelboost.cjs',
  'pixelboost.worker.js',
  'index.d.ts',
  'model.json',
  'model.bin',
  'libheif.js',
  'libheif.wasm',
];
const missing = REQUIRED_OUTPUTS.filter((f) => !existsSync(path.join(dist, f)));
if (missing.length) {
  console.error(`СБОРКА НЕПОЛНА, отсутствуют: ${missing.join(', ')}`);
  process.exit(1);
}

// «суммарный объём кода» (ТЗ 8.1): библиотека+воркер+типы+модель+libheif+демо;
// образцы изображений — данные, в бюджет не входят
let total = 0;
const rows = [];
for (const f of walkFiles(dist)) {
  const s = statSync(path.join(dist, f)).size;
  total += s;
  rows.push(`${(s / 1024).toFixed(1).padStart(9)} KB  ${f}`);
}
for (const f of demoCode) {
  const s = statSync(path.join(demoDir, f)).size;
  total += s;
  rows.push(`${(s / 1024).toFixed(1).padStart(9)} KB  demo/${f}`);
}
console.log(rows.join('\n'));
console.log(`${'-'.repeat(34)}\n${(total / 1024 / 1024).toFixed(2).padStart(9)} MB  ИТОГО кода (бюджет: 10 МБ)`);
writeFileSync(
  path.join(site, 'size-report.json'),
  JSON.stringify(
    {
      totalBytes: total,
      budgetBytes: 10 * 1024 * 1024,
      note: 'код: библиотека+воркер+типы+модель+libheif+демо; примеры-изображения не входят',
      generatedAt: new Date().toISOString(),
    },
    null,
    2,
  ),
);
if (total > 10 * 1024 * 1024) {
  console.error('ПРЕВЫШЕН БЮДЖЕТ РАЗМЕРА 10 МБ');
  process.exit(1);
}
