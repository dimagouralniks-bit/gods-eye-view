/**
 * Spec for the voice debug-log disk-exhaustion hole.
 *
 * These tests fail while /api/realtime/debug-log accepts a cross-origin
 * text/plain POST (a browser simple request / no-cors POST) and appends it to
 * .gev-logs without a directory cap. They pass once that route uses the
 * Provider Settings admission check and the on-disk log cannot grow past
 * 8 MiB, and once Vite will not serve .gev-logs as a static file.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { openAiRealtimeProxy } from '../server/providers/local.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOG_DIR = path.join(ROOT, '.gev-logs');
const STASH = path.join(os.tmpdir(), `gev-logs-stash-${process.pid}`);
const FILE_CAP_BYTES = 8 * 1024 * 1024;
const PROBE = 'gev-disk-exhaustion';

let chain = Promise.resolve();
let devServer;
let previewServer;

function serial(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(
    () => {},
    () => {},
  );
  return run;
}

function resetLog() {
  fs.rmSync(LOG_DIR, { recursive: true, force: true });
}

function treeBytes(dir = LOG_DIR) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) total += treeBytes(child);
    else if (entry.isFile()) total += fs.statSync(child).size;
  }
  return total;
}

function payload(padLength) {
  return JSON.stringify({ probe: PROBE, pad: 'A'.repeat(padLength) });
}

function payloadUnderRequestCap() {
  const overhead = Buffer.byteLength(payload(0));
  const body = payload(FILE_CAP_BYTES - 1024 - overhead);
  const size = Buffer.byteLength(body);
  assert.ok(
    size < FILE_CAP_BYTES,
    `probe body ${size} is not under the 8 MiB request cap`,
  );
  assert.ok(
    size > FILE_CAP_BYTES - 4096,
    `probe body ${size} is too small to exercise the request cap`,
  );
  return body;
}

function post(port, { host, origin, contentType, body, extraHeaders = {} }) {
  const headers = {
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  };
  if (host !== undefined) headers.Host = host;
  if (origin !== undefined) headers.Origin = origin;
  if (contentType !== undefined) headers['Content-Type'] = contentType;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/realtime/debug-log',
        method: 'POST',
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.setTimeout(30_000, () =>
      req.destroy(new Error('debug-log request timed out')),
    );
    req.on('error', reject);
    req.end(body);
  });
}

function localTarget(port) {
  return {
    host: `127.0.0.1:${port}`,
    origin: `http://127.0.0.1:${port}`,
  };
}

async function invokeDirect(handler, { headers, remoteAddress, body }) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.url = '/api/realtime/debug-log';
  req.headers = headers;
  req.socket = { remoteAddress, encrypted: false };
  req.destroy = () => {};
  let settled;
  const done = new Promise((resolve) => {
    settled = resolve;
  });
  const res = {
    statusCode: 0,
    setHeader() {},
    end() {
      settled();
    },
  };
  const pending = Promise.resolve(handler(req, res));
  req.emit('data', Buffer.from(body));
  req.emit('end');
  await Promise.race([pending.then(() => done), done]);
  return res.statusCode;
}

function captureHandler(hook) {
  let handler;
  openAiRealtimeProxy()[hook]({
    middlewares: {
      use(route, routeHandler) {
        if (route === '/api/realtime/debug-log') handler = routeHandler;
      },
    },
  });
  assert.equal(
    typeof handler,
    'function',
    `${hook} did not register /api/realtime/debug-log`,
  );
  return handler;
}

async function startDevServer() {
  const vite = await createViteServer({
    root: fs.mkdtempSync(path.join(os.tmpdir(), 'gev-debug-log-')),
    configFile: false,
    logLevel: 'error',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, host: '127.0.0.1' },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [openAiRealtimeProxy()],
  });
  const httpServer = http.createServer(vite.middlewares);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  return {
    port: httpServer.address().port,
    async close() {
      await new Promise((resolve, reject) =>
        httpServer.close((error) => (error ? reject(error) : resolve())),
      );
      await vite.close();
    },
  };
}

async function startPreviewServer() {
  const handler = captureHandler('configurePreviewServer');
  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname !== '/api/realtime/debug-log') {
      res.statusCode = 404;
      res.end();
      return;
    }
    Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.writableEnded) {
        res.statusCode = 500;
        res.end(error?.message || 'debug-log failed');
      }
    });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  return {
    port: httpServer.address().port,
    async close() {
      await new Promise((resolve, reject) =>
        httpServer.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

test.before(async () => {
  if (fs.existsSync(LOG_DIR)) fs.renameSync(LOG_DIR, STASH);
  devServer = await startDevServer();
  previewServer = await startPreviewServer();
});

test.after(async () => {
  await chain;
  await devServer?.close();
  await previewServer?.close();
  fs.rmSync(LOG_DIR, { recursive: true, force: true });
  if (fs.existsSync(STASH)) fs.renameSync(STASH, LOG_DIR);
});

function servers() {
  return [
    ['configureServer', devServer.port],
    ['configurePreviewServer', previewServer.port],
  ];
}

test('a cross-origin text/plain POST cannot append to the voice debug log', async () => {
  await serial(async () => {
    const nearCap = payloadUnderRequestCap();
    for (const [hook, port] of servers()) {
      resetLog();
      const local = localTarget(port);
      const first = await post(port, {
        host: local.host,
        origin: 'https://evil.example',
        contentType: 'text/plain;charset=UTF-8',
        body: payload(32),
      });
      assert.notEqual(
        first.status,
        204,
        `${hook} accepted a cross-origin simple POST`,
      );
      assert.ok(
        first.status === 403 || first.status === 415,
        `${hook} refused with ${first.status}, expected 403 or 415`,
      );
      assert.equal(
        fs.existsSync(LOG_DIR),
        false,
        `${hook} created ${LOG_DIR} while refusing`,
      );

      const opened = await post(port, {
        host: local.host,
        origin: local.origin,
        contentType: 'application/json',
        body: payload(16),
      });
      assert.equal(
        opened.status,
        204,
        `${hook} stopped the operator's own same-origin debug log`,
      );
      const before = treeBytes();
      assert.ok(before > 0, `${hook} did not persist an admitted debug record`);

      const burst = await post(port, {
        host: local.host,
        origin: 'https://evil.example',
        contentType: 'text/plain;charset=UTF-8',
        body: nearCap,
      });
      const repeated = await post(port, {
        host: local.host,
        origin: 'null',
        contentType: 'text/plain;charset=UTF-8',
        body: nearCap,
      });
      assert.notEqual(
        burst.status,
        204,
        `${hook} stored a near-cap cross-origin body`,
      );
      assert.notEqual(
        repeated.status,
        204,
        `${hook} stored a repeated Origin-null body`,
      );
      assert.equal(
        treeBytes(),
        before,
        `${hook} grew the debug log by ${treeBytes() - before} bytes after a refusal`,
      );
    }
  });
});

test('debug-log admission matches Provider Settings, including exact local Origin', async () => {
  await serial(async () => {
    const body = payload(24);
    for (const [hook, port] of servers()) {
      const local = localTarget(port);
      const cases = [
        {
          name: 'text/plain with an exact local Origin',
          host: local.host,
          origin: local.origin,
          contentType: 'text/plain;charset=UTF-8',
        },
        {
          name: 'application/json without Origin',
          host: local.host,
          contentType: 'application/json',
        },
        {
          name: 'foreign Host',
          host: 'evil.example',
          origin: 'https://evil.example',
          contentType: 'application/json',
        },
        {
          name: 'forwarded header',
          host: local.host,
          origin: local.origin,
          contentType: 'application/json',
          extraHeaders: { 'X-Forwarded-For': '203.0.113.9' },
        },
        {
          name: 'cross-port Origin',
          host: local.host,
          origin: `http://127.0.0.1:${port + 1}`,
          contentType: 'application/json',
        },
      ];
      for (const entry of cases) {
        resetLog();
        const response = await post(port, { ...entry, body });
        assert.notEqual(response.status, 204, `${hook} accepted ${entry.name}`);
        assert.equal(
          fs.existsSync(LOG_DIR),
          false,
          `${hook} wrote a log for ${entry.name}`,
        );
      }

      resetLog();
      const previous = process.env.PINOKIO_SHARE_CLOUDFLARE;
      process.env.PINOKIO_SHARE_CLOUDFLARE = 'true';
      try {
        const response = await post(port, {
          host: local.host,
          origin: local.origin,
          contentType: 'application/json',
          body,
        });
        assert.notEqual(
          response.status,
          204,
          `${hook} accepted a post while sharing is enabled`,
        );
        assert.equal(
          fs.existsSync(LOG_DIR),
          false,
          `${hook} wrote a log while sharing is enabled`,
        );
      } finally {
        if (previous === undefined) delete process.env.PINOKIO_SHARE_CLOUDFLARE;
        else process.env.PINOKIO_SHARE_CLOUDFLARE = previous;
      }

      resetLog();
      const handler = captureHandler(hook);
      const status = await invokeDirect(handler, {
        remoteAddress: '192.0.2.10',
        headers: {
          host: local.host,
          origin: local.origin,
          'content-type': 'application/json',
        },
        body,
      });
      assert.notEqual(status, 204, `${hook} accepted a non-loopback debug log`);
      assert.equal(
        fs.existsSync(LOG_DIR),
        false,
        `${hook} wrote a log for a non-loopback caller`,
      );
    }
  });
});

test('admitted debug-log writes cannot grow the log past 8 MiB', async () => {
  await serial(async () => {
    const chunk = payload(3 * 1024 * 1024);
    for (const [hook, port] of servers()) {
      resetLog();
      const local = localTarget(port);
      for (let i = 0; i < 3; i += 1) {
        const response = await post(port, {
          host: local.host,
          origin: local.origin,
          contentType: 'application/json',
          body: chunk,
        });
        assert.ok(
          response.status === 204 || response.status === 413,
          `${hook} write ${i} returned ${response.status}`,
        );
      }
      const used = treeBytes();
      assert.ok(
        used <= FILE_CAP_BYTES,
        `${hook} left ${used} bytes under .gev-logs; cap is ${FILE_CAP_BYTES}`,
      );
      const response = await post(port, {
        host: local.host,
        origin: local.origin,
        contentType: 'application/json',
        body: chunk,
      });
      assert.ok(response.status === 204 || response.status === 413);
      assert.ok(
        treeBytes() <= FILE_CAP_BYTES,
        `${hook} grew past the cap on another admitted write (${treeBytes()} bytes)`,
      );
    }
  });
});

test('Vite does not serve the voice debug log directory', () => {
  const source = fs.readFileSync(path.join(ROOT, 'build/vite.js'), 'utf8');
  assert.match(
    source,
    /deny:\s*\[[^\]]*'[^']*\.gev-logs[^']*'/,
    'build/vite.js server.fs.deny must name .gev-logs',
  );
  assert.match(
    source,
    /'\*\*\/\.gev-logs\/\*\*'/,
    'the deny pattern must be **/.gev-logs/** so Vite matches files inside the directory',
  );
});
