import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBrowserViteConfig } from '../../build/vite.js';
import { localProviderPlugins } from '../../server/providers/local.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VOICE_LOG = path.join(ROOT, '.gev-logs', 'realtime-conversations.jsonl');
const LOG_MARKER = 'placeholder-voice-log-line';
const CLIENT_SECRET_MARKER = 'placeholder-client-secret';
const PLACE_MARKER = 'Placeholder Place';
const HUD_MARKER = 'alpha beta gamma delta epsilon';

/**
 * Provider routes mounted by the dev server. Each one is registered from
 * configureServer before Vite's host check, and none of them apply the
 * Provider Settings host/origin gate.
 */
const REBIND_ROUTES = [
  { method: 'GET', path: '/api/realtime/token' },
  { method: 'POST', path: '/api/realtime/token', json: {} },
  { method: 'POST', path: '/api/openai/hud-summary', json: { place: 'placeholder' } },
  { method: 'POST', path: '/api/realtime/debug-log', json: { event: 'placeholder-probe' } },
  { method: 'GET', path: '/api/google/nearby-places?lat=1&lon=2' },
  { method: 'GET', path: '/api/google/text-search?q=hall&lat=1&lon=2' },
  { method: 'GET', path: '/api/tomtom/status' },
  { method: 'GET', path: '/api/tomtom/flow/8/0/0.pbf' },
  { method: 'GET', path: '/api/firms' },
  { method: 'GET', path: '/api/firms/status' },
  { method: 'GET', path: '/api/opensky' },
  { method: 'GET', path: '/api/launches' },
  { method: 'GET', path: '/api/ais-live' },
  { method: 'GET', path: '/api/celestrak' },
  { method: 'GET', path: '/api/adsblol/mil' },
  { method: 'GET', path: '/api/adsbdb?icao=abc123' },
  { method: 'GET', path: '/api/opensky-track?icao24=abc123' },
  { method: 'GET', path: '/api/adsblol/trace?icao=abc123' },
  { method: 'GET', path: '/api/weather-effects?latitude=1&longitude=2' },
  { method: 'GET', path: '/api/regional-brief?latitude=1&longitude=2' },
  { method: 'GET', path: '/api/cctv' },
  { method: 'GET', path: '/api/gbfs' },
  { method: 'GET', path: '/api/overpass' },
  { method: 'GET', path: '/api/terrain/heights' },
  { method: 'GET', path: '/api/military-installations?latitude=1&longitude=2' },
  { method: 'GET', path: '/api/route' },
  { method: 'GET', path: '/api/radio/stations' },
];

const PLACEHOLDER_KEYS = {
  OPENAI_API_KEY: 'placeholder-not-a-secret',
  GOOGLE_MAPS_SERVER_API_KEY: 'placeholder-not-a-secret',
  GOOGLE_MAPS_API_KEY: 'placeholder-not-a-secret',
  TOMTOM_API_KEY: 'placeholder-not-a-secret',
  FIRMS_MAP_KEY: 'placeholder-not-a-secret',
  LL2_API_TOKEN: 'placeholder-not-a-secret',
  OPENSKY_CLIENT_ID: 'placeholder-not-a-secret',
  OPENSKY_CLIENT_SECRET: 'placeholder-not-a-secret',
};

function withPlaceholderKeys(fn) {
  const previous = new Map();
  for (const name of Object.keys(PLACEHOLDER_KEYS)) {
    previous.set(name, process.env[name]);
    process.env[name] = PLACEHOLDER_KEYS[name];
  }
  const cleared = ['AISSTREAM_API_KEY', 'GEV_RATELIMIT_OPENAI_PER_MIN', 'GEV_RATELIMIT_GOOGLE_PER_MIN'];
  for (const name of cleared) {
    previous.set(name, process.env[name]);
    delete process.env[name];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
}

function installNetworkStandIn(calls) {
  const originalFetch = globalThis.fetch;
  const originalRequest = https.request;
  const originalLookup = dns.lookup;
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    calls.push(String(url));
    const href = String(url);
    if (href.includes('/v1/realtime/client_secrets')) {
      return new Response(JSON.stringify({ value: CLIENT_SECRET_MARKER }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (href.includes('/v1/responses')) {
      return new Response(JSON.stringify({ output_text: HUD_MARKER }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (href.includes('places.googleapis.com')) {
      return new Response(JSON.stringify({
        places: [{
          id: 'placeholder-place',
          displayName: { text: PLACE_MARKER },
          location: { latitude: 1, longitude: 2 },
        }],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  https.request = (url, _options, callback) => {
    calls.push(String(url?.href || url));
    const req = new PassThrough();
    req.setTimeout = () => req;
    req.end = () => {
      const res = new PassThrough();
      res.statusCode = 200;
      res.statusMessage = 'OK';
      res.headers = { 'content-type': 'application/json' };
      if (typeof callback === 'function') callback(res);
      res.end('{}');
      return req;
    };
    return req;
  };
  dns.lookup = async () => {
    calls.push('dns');
    return [{ address: '203.0.113.50', family: 4 }];
  };
  return () => {
    globalThis.fetch = originalFetch;
    https.request = originalRequest;
    dns.lookup = originalLookup;
  };
}

function requestOnce({ port, method, requestPath, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: requestPath,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.setTimeout(8000, () => {
      req.destroy(new Error(`timed out ${method} ${requestPath}`));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function rebindHeaders(port, { method, json, originHost }) {
  const host = `${originHost}:${port}`;
  const headers = { host };
  if (json !== undefined) {
    const payload = JSON.stringify(json);
    headers['content-type'] = 'application/json';
    headers['content-length'] = Buffer.byteLength(payload);
    headers.origin = `http://${host}`;
    return { headers, body: payload };
  }
  if (method === 'GET') headers.origin = `http://${host}`;
  return { headers, body: undefined };
}

async function listenOn(host) {
  const { createServer } = await import('vite');
  const browserConfig = createBrowserViteConfig({
    host,
    port: 4173,
    plugins: localProviderPlugins(),
  });
  const server = await createServer({
    ...browserConfig,
    configFile: false,
    envFile: false,
    logLevel: 'silent',
    root: ROOT,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: {
      ...browserConfig.server,
      host,
      port: 0,
      strictPort: false,
      hmr: false,
      watch: null,
    },
  });
  await server.listen();
  const address = server.httpServer.address();
  return {
    server,
    port: address.port,
    allowedHosts: server.config.server.allowedHosts,
  };
}

test('binding every interface keeps a host allowlist', () => {
  for (const host of ['0.0.0.0', '::']) {
    const { allowedHosts } = createBrowserViteConfig({ host, port: 4173 }).server;
    assert.notEqual(allowedHosts, true, `${host} must not disable the host check`);
    assert.ok(
      Array.isArray(allowedHosts) || typeof allowedHosts === 'function',
      `${host} allowlist must name the hosts it accepts`,
    );
  }
  const loopback = createBrowserViteConfig({ host: 'localhost' }).server.allowedHosts;
  assert.notEqual(loopback, true);
});

test('a rebound public name cannot read credential proxies or voice logs', async () => {
  await withPlaceholderKeys(async () => {
    const calls = [];
    let restoreFetch = () => {};
    fs.mkdirSync(path.dirname(VOICE_LOG), { recursive: true });
    const previousLog = fs.existsSync(VOICE_LOG) ? fs.readFileSync(VOICE_LOG) : null;
    fs.writeFileSync(VOICE_LOG, `${JSON.stringify({ note: LOG_MARKER })}\n`);
    let server;
    try {
      const started = await listenOn('0.0.0.0');
      server = started.server;
      restoreFetch = installNetworkStandIn(calls);
      const { port } = started;

      const failures = [];
      for (const route of REBIND_ROUTES) {
        calls.length = 0;
        const { headers, body } = rebindHeaders(port, {
          method: route.method,
          json: route.json,
          originHost: 'rebind.attacker.test',
        });
        let response;
        try {
          response = await requestOnce({
            port,
            method: route.method,
            requestPath: route.path,
            headers,
            body,
          });
        } catch (error) {
          failures.push(`${route.method} ${route.path} -> ${error.message}`);
          continue;
        }
        const leaked = response.body.includes(CLIENT_SECRET_MARKER)
          || response.body.includes(PLACE_MARKER)
          || response.body.includes(HUD_MARKER)
          || response.body.includes(LOG_MARKER);
        if (response.statusCode !== 403 || calls.length > 0 || leaked) {
          failures.push(
            `${route.method} ${route.path} -> ${response.statusCode}, upstream=${calls.length}, leaked=${leaked}, acao=${response.headers['access-control-allow-origin'] || ''}`,
          );
        }
      }

      const logAfterRebind = fs.readFileSync(VOICE_LOG, 'utf8');
      if (logAfterRebind.includes('placeholder-probe') || logAfterRebind.trim().split('\n').length !== 1) {
        failures.push('POST /api/realtime/debug-log appended a voice log before refusal');
      }

      calls.length = 0;
      const missingOrigin = await requestOnce({
        port,
        method: 'GET',
        requestPath: '/api/realtime/token',
        headers: { host: `rebind.attacker.test:${port}` },
      });
      if (missingOrigin.statusCode !== 403 || calls.length > 0 || missingOrigin.body.includes(CLIENT_SECRET_MARKER)) {
        failures.push(
          `GET /api/realtime/token without Origin -> ${missingOrigin.statusCode}, upstream=${calls.length}`,
        );
      }

      const logUrl = `/@fs${VOICE_LOG.split(path.sep).join('/')}`;
      const logRead = await requestOnce({
        port,
        method: 'GET',
        requestPath: logUrl,
        headers: {
          host: `rebind.attacker.test:${port}`,
          origin: `http://rebind.attacker.test:${port}`,
        },
      });
      if (logRead.statusCode !== 403 || logRead.body.includes(LOG_MARKER)) {
        failures.push(`GET voice log via dev server -> ${logRead.statusCode}`);
      }

      const document = await requestOnce({
        port,
        method: 'GET',
        requestPath: '/',
        headers: {
          host: `rebind.attacker.test:${port}`,
          origin: `http://rebind.attacker.test:${port}`,
        },
      });
      if (document.statusCode !== 403) {
        failures.push(`GET / -> ${document.statusCode}`);
      }

      for (const rawHost of ['203.0.113.10', '[2001:db8::1]']) {
        const probed = await requestOnce({
          port,
          method: 'GET',
          requestPath: '/api/realtime/token',
          headers: {
            host: `${rawHost}:${port}`,
            origin: `http://${rawHost}:${port}`,
          },
        });
        if (probed.statusCode !== 403 || probed.body.includes(CLIENT_SECRET_MARKER)) {
          failures.push(`GET /api/realtime/token Host ${rawHost} -> ${probed.statusCode}`);
        }
      }

      assert.deepEqual(failures, [], `rebound requests were served:\n${failures.join('\n')}`);

      calls.length = 0;
      const allowed = await requestOnce({
        port,
        method: 'GET',
        requestPath: '/api/realtime/token',
        headers: {
          host: `localhost:${port}`,
          origin: `http://localhost:${port}`,
        },
      });
      assert.equal(allowed.statusCode, 200);
      assert.equal(allowed.body.includes(CLIENT_SECRET_MARKER), true);
      assert.ok(calls.some((url) => url.includes('/v1/realtime/client_secrets')));

      calls.length = 0;
      const lan = await requestOnce({
        port,
        method: 'GET',
        requestPath: '/api/realtime/token',
        headers: {
          host: `192.168.1.50:${port}`,
          origin: `http://192.168.1.50:${port}`,
        },
      });
      assert.equal(lan.statusCode, 200, 'a private LAN host remains inside the documented LAN trust');
      assert.equal(lan.body.includes(CLIENT_SECRET_MARKER), true);

      const localName = await requestOnce({
        port,
        method: 'GET',
        requestPath: '/',
        headers: { host: `studio.local:${port}` },
      });
      assert.notEqual(localName.statusCode, 403, '.local names stay allowed');

      const settings = await requestOnce({
        port,
        method: 'GET',
        requestPath: '/api/setup/status',
        headers: {
          host: `rebind.attacker.test:${port}`,
          origin: `http://rebind.attacker.test:${port}`,
        },
      });
      assert.equal(settings.statusCode, 403);
      const localSettings = await requestOnce({
        port,
        method: 'GET',
        requestPath: '/api/setup/status',
        headers: {
          host: `localhost:${port}`,
          origin: `http://localhost:${port}`,
        },
      });
      assert.equal(localSettings.statusCode, 200);
    } finally {
      restoreFetch();
      if (server) await server.close();
      if (previousLog === null) fs.rmSync(VOICE_LOG, { force: true });
      else fs.writeFileSync(VOICE_LOG, previousLog);
    }
  });
});

test('the loopback dev server also refuses a rebound host on the token route', async () => {
  await withPlaceholderKeys(async () => {
    const calls = [];
    let restoreFetch = () => {};
    let started;
    try {
      started = await listenOn('127.0.0.1');
      restoreFetch = installNetworkStandIn(calls);
      calls.length = 0;
      const response = await requestOnce({
        port: started.port,
        method: 'GET',
        requestPath: '/api/realtime/token',
        headers: {
          host: `rebind.attacker.test:${started.port}`,
          origin: `http://rebind.attacker.test:${started.port}`,
        },
      });
      assert.equal(
        response.statusCode,
        403,
        `loopback token status ${response.statusCode} upstream=${calls.length} secret=${response.body.includes(CLIENT_SECRET_MARKER)} allowedHosts=${JSON.stringify(started.allowedHosts)}`,
      );
      assert.equal(calls.length, 0);
      assert.equal(response.body.includes(CLIENT_SECRET_MARKER), false);
    } finally {
      restoreFetch();
      if (started) await started.server.close();
    }
  });
});

test('the same rebound request is rejected by the preview server', async () => {
  await withPlaceholderKeys(async () => {
    const calls = [];
    let restoreFetch = () => {};
    const previewRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-preview-'));
    fs.writeFileSync(path.join(previewRoot, 'index.html'), '<!doctype html><title>placeholder</title>');
    let server;
    try {
      const { preview } = await import('vite');
      const browserConfig = createBrowserViteConfig({
        host: '0.0.0.0',
        port: 4173,
        plugins: localProviderPlugins(),
      });
      server = await preview({
        ...browserConfig,
        configFile: false,
        envFile: false,
        logLevel: 'silent',
        root: previewRoot,
        build: { outDir: previewRoot },
        preview: { host: '0.0.0.0', port: 0, strictPort: false },
        optimizeDeps: { noDiscovery: true, include: [] },
      });
      if (server.httpServer.listening === false) {
        await once(server.httpServer, 'listening');
      }
      const { port } = server.httpServer.address();
      restoreFetch = installNetworkStandIn(calls);
      calls.length = 0;
      const response = await requestOnce({
        port,
        method: 'GET',
        requestPath: '/api/realtime/token',
        headers: {
          host: `rebind.attacker.test:${port}`,
          origin: `http://rebind.attacker.test:${port}`,
        },
      });
      assert.equal(
        response.statusCode,
        403,
        `preview token status ${response.statusCode} upstream=${calls.length} secret=${response.body.includes(CLIENT_SECRET_MARKER)}`,
      );
      assert.equal(calls.length, 0);
      assert.equal(response.body.includes(CLIENT_SECRET_MARKER), false);

      calls.length = 0;
      const allowed = await requestOnce({
        port,
        method: 'GET',
        requestPath: '/api/realtime/token',
        headers: {
          host: `localhost:${port}`,
          origin: `http://localhost:${port}`,
        },
      });
      assert.equal(allowed.statusCode, 200);
      assert.equal(allowed.body.includes(CLIENT_SECRET_MARKER), true);
    } finally {
      restoreFetch();
      if (server) await server.close();
      fs.rmSync(previewRoot, { recursive: true, force: true });
    }
  });
});
