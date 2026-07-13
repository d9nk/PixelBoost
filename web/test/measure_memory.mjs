// node test/measure_memory.mjs --run-id <id> — пиковый RSS дерева процессов Chromium
// при обработке 15 Мпк; отчёт в reports/runs/<id>/memory.json (только Linux: /proc)
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const runIdFlag = process.argv.indexOf('--run-id');
const runId = runIdFlag >= 0 ? process.argv[runIdFlag + 1] : null;
if (!runId || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) {
  console.error('нужен --run-id <id> — память привязывается к конкретному прогону');
  process.exit(2);
}
if (!existsSync('/proc')) {
  console.error('замер RSS использует /proc — доступен только на Linux; на этой ОС пропустите шаг');
  process.exit(2);
}
const reportsDir = fileURLToPath(new URL(`../../reports/runs/${runId}`, import.meta.url));
mkdirSync(reportsDir, { recursive: true });

const server = spawn('node', ['test/server.mjs', '8127'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 800));

// все процессы установленного playwright-Chromium (окружение чистое — только наши)
function chromiumPids() {
  const out = [];
  for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (cmd.includes('ms-playwright') && cmd.includes('chrom')) out.push(Number(pid));
    } catch {
      // исчез
    }
  }
  return out;
}

function rssMB() {
  let kb = 0;
  for (const pid of chromiumPids()) {
    try {
      const m = readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+) kB/);
      if (m) kb += Number(m[1]);
    } catch {
      // исчез
    }
  }
  return kb / 1024;
}

const browser = await chromium.launch();
const page = await (await browser.newContext()).newPage();
await page.goto('http://localhost:8127/');
await page.waitForFunction(() => typeof PixelBoost !== 'undefined');
await page.evaluate(async () => {
  window.__enh = new PixelBoost.ImageEnhancer({ assetsBaseUrl: './' });
  await window.__enh.preload();
});
await new Promise((r) => setTimeout(r, 1200));
const baseline = rssMB();

// строим 15 Мпк вход
await page.evaluate(async () => {
  const blob = await (await fetch('/samples/sample_4_overexposed.jpg')).blob();
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas');
  c.width = 4752;
  c.height = 3168;
  const ctx = c.getContext('2d');
  for (let r = 0; r < 2; r++)
    for (let q = 0; q < 3; q++) ctx.drawImage(bmp, (q * 4752) / 3, (r * 3168) / 2, 4752 / 3, 3168 / 2);
  bmp.close();
  window.__big = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
  c.width = 1;
  c.height = 1;
});
await new Promise((r) => setTimeout(r, 800));
const afterInput = rssMB();

let peak = 0;
const poller = setInterval(() => {
  peak = Math.max(peak, rssMB());
}, 120);
const jsHeap = await page.evaluate(async () => {
  const heap = [];
  const t = setInterval(() => {
    if (performance.memory) heap.push(performance.memory.usedJSHeapSize);
  }, 120);
  const id = window.__enh.createTask(window.__big);
  const res = await window.__enh.getResult(id);
  clearInterval(t);
  const out = {
    peakMainHeapMB: heap.length ? Math.max(...heap) / 1048576 : null,
    outBytes: res.blob.size,
    timings: res.timings,
  };
  window.__enh.releaseTask(id); // результат замерен — Blob не удерживаем
  window.__big = null;
  return out;
});
clearInterval(poller);
await new Promise((r) => setTimeout(r, 300));

const result = {
  baselineMB: Math.round(baseline),
  peakMB: Math.round(peak),
  deltaMB: Math.round(peak - baseline),
  afterInputMB: Math.round(afterInput),
  peakMainThreadJsHeapMB: jsHeap.peakMainHeapMB ? Math.round(jsHeap.peakMainHeapMB) : null,
  imageMpx: 15.05,
  note: 'RSS всего дерева процессов Chromium (страница+воркеры+GPU) при обработке 15 Мпк JPEG',
  timings: jsHeap.timings,
};
writeFileSync(path.join(reportsDir, 'memory.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
await browser.close();
server.kill();
