// безопасность тестовых статических серверов: сдерживание путей и loopback-bind
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { safeResolve } from './safe-path.mjs';
import { startStaticServer } from './server.mjs';

function makeFixtureTree() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pixelboost-server-'));
  const root = path.join(base, 'site');
  mkdirSync(root);
  writeFileSync(path.join(root, 'index.html'), '<h1>ok</h1>');
  writeFileSync(path.join(root, 'app.js'), 'console.log(1)');
  // sibling-prefix ловушка: /…/site-secret рядом с /…/site
  mkdirSync(path.join(base, 'site-secret'));
  writeFileSync(path.join(base, 'site-secret', 'secret.txt'), 'top secret');
  writeFileSync(path.join(base, 'outside.txt'), 'outside');
  // симлинк из корня наружу
  symlinkSync(path.join(base, 'outside.txt'), path.join(root, 'escape-link.txt'));
  return { base, root };
}

test('safeResolve: обычные файлы отдаются, все виды побегов — null', async () => {
  const { base, root } = makeFixtureTree();
  try {
    // realpath: на macOS /var — симлинк на /private/var
    const realRoot = realpathSync(root);
    assert.equal(await safeResolve(root, '/index.html'), path.join(realRoot, 'index.html'));
    assert.equal(await safeResolve(root, '/'), realRoot);
    // классический traversal
    assert.equal(await safeResolve(root, '/../outside.txt'), null);
    assert.equal(await safeResolve(root, '/%2e%2e/outside.txt'), null);
    // sibling-prefix: root + '-secret' начинался бы с root при startsWith-проверке
    assert.equal(await safeResolve(root, '/../site-secret/secret.txt'), null);
    // симлинк, ведущий за корень
    assert.equal(await safeResolve(root, '/escape-link.txt'), null);
    // мусор
    assert.equal(await safeResolve(root, '/%zz'), null);
    assert.equal(await safeResolve(root, '/a%00b'), null);
    assert.equal(await safeResolve(root, '/no-such-file'), null);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('сервер слушает только loopback и не отдаёт файлы за корнем', async () => {
  const { base, root } = makeFixtureTree();
  const { server, address } = await startStaticServer(root);
  try {
    assert.equal(address.address, '127.0.0.1');
    const origin = `http://127.0.0.1:${address.port}`;

    const ok = await fetch(`${origin}/app.js`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'console.log(1)');

    const index = await fetch(`${origin}/`);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /ok/);

    // сырой HTTP-запрос: fetch нормализует ../ ещё на клиенте
    const raw = await new Promise((resolve, reject) => {
      import('node:net').then(({ connect }) => {
        const sock = connect(address.port, '127.0.0.1', () => {
          sock.write('GET /../site-secret/secret.txt HTTP/1.0\r\n\r\n');
        });
        let data = '';
        sock.on('data', (c) => { data += c; });
        sock.on('end', () => resolve(data));
        sock.on('error', reject);
      });
    });
    assert.match(raw, /404/);
    assert.doesNotMatch(raw, /top secret/);

    const encoded = await fetch(`${origin}/%2e%2e/site-secret/secret.txt`);
    assert.equal(encoded.status, 404);

    const symlink = await fetch(`${origin}/escape-link.txt`);
    assert.equal(symlink.status, 404);
  } finally {
    server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('тела ошибок generic: без стека и абсолютных путей', async () => {
  const { base, root } = makeFixtureTree();
  const { server, address } = await startStaticServer(root);
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/no-such-file`);
    assert.equal(res.status, 404);
    const body = await res.text();
    assert.equal(body, 'not found');
    assert.ok(!body.includes(root));
  } finally {
    server.close();
    rmSync(base, { recursive: true, force: true });
  }
});
