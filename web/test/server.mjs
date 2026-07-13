// node test/server.mjs [port] [rootDir] — статический сервер для демо и тестов.
// Только loopback; пути сдерживаются каноникализацией (см. safe-path.mjs);
// клиент получает generic-тела ошибок, детали — только в stderr.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { safeResolve } from './safe-path.mjs';

// CSP-стенды: политика присваивается сервером, страницы лежат рядом с site/
const CSP_PAGES = {
  '/csp.html': "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'",
  '/csp-noworker.html': "default-src 'none'; script-src 'self'; worker-src 'none'; connect-src 'self'",
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export function createStaticServer(root) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      let fp = await safeResolve(root, url.pathname);
      if (fp) {
        const info = await stat(fp);
        if (info.isDirectory()) fp = await safeResolve(root, path.posix.join(url.pathname, 'index.html'));
      }
      if (!fp) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
        return;
      }
      const info = await stat(fp);
      const headers = {
        'content-type': MIME[path.extname(fp).toLowerCase()] ?? 'application/octet-stream',
        'content-length': info.size,
        'cache-control': 'no-store',
      };
      const csp = CSP_PAGES[url.pathname];
      if (csp) headers['content-security-policy'] = csp;
      res.writeHead(200, headers);
      createReadStream(fp).pipe(res);
    } catch (e) {
      console.error('static server:', e); // детали не утекают клиенту
      res.writeHead(500, { 'content-type': 'text/plain' }).end('server error');
    }
  });
}

// для тестов: слушает только loopback, возвращает { server, address }.
export async function startStaticServer(root, port = 0) {
  const server = createStaticServer(root);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, address: server.address() };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const port = Number(process.argv[2] ?? 8080);
  const root = path.resolve(
    process.argv[3] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'site'),
  );
  createStaticServer(root).listen(port, '127.0.0.1', () =>
    console.log(`serving ${root} on http://127.0.0.1:${port}`),
  );
}
