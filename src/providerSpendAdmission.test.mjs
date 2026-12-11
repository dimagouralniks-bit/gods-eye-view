/**
 * Cross-site requests must not spend provider credentials on the local proxies.
 *
 * These assertions fail while the dev and preview handlers call Google, OpenAI,
 * Street View, TomTom, FIRMS, OpenSky, Launch Library, or TfL before applying
 * the Provider Settings admission rule. A fixed handler refuses first: loopback
 * socket, local Host, and an exact same-origin Origin on GET and POST, including
 * when Origin is missing, and the Provider Settings POST content-type and
 * proxy-header refusals. No upstream request and no cache file may happen on
 * the way to that refusal.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localProviderPlugins } from '../server/providers/local.js';
import {
  installFetchMock,
  installPluginRoutes,
  listen,
  localHeaders,
  LOCAL_HOST,
  LOCAL_ORIGIN,
  request,
} from './providerSpendHarness.mjs';

const SPEND_PLUGINS = [
  'opensky-proxy',
  'tomtom-proxy',
  'firms-proxy',
  'rocket-launches-proxy',
  'cctv-proxy',
  'track-backfill-proxies',
  'openai-realtime-proxy',
  'google-places-context-proxy',
];

const PLACES = '/api/google/nearby-places?lat=30.27&lon=-97.74';
const TEXT = '/api/google/text-search?q=capitol&lat=30.27&lon=-97.74';
const FRAME = '/api/cctv/frame/any-id?lat=30.27&lon=-97.74';
const TILE = '/api/tomtom/flow/8/0/0.pbf';
const TRACK = '/api/opensky-track?icao24=abcdef';

function attackHeaders(origin) {
  const headers = { host: LOCAL_HOST };
  if (origin !== undefined) headers.origin = origin;
  return headers;
}

test('cross-site clients cannot spend configured provider credentials', async () => {
  process.env.GEV_RATELIMIT_GOOGLE_PER_MIN = '1000';
  process.env.GEV_RATELIMIT_OPENAI_PER_MIN = '1000';
  process.env.GOOGLE_MAPS_SERVER_API_KEY = 'placeholder-google-server-key';
  process.env.GOOGLE_MAPS_API_KEY = '';
  process.env.OPENAI_API_KEY = 'placeholder-openai-key';
  process.env.TOMTOM_API_KEY = 'placeholder-tomtom-key';
  process.env.FIRMS_MAP_KEY = 'placeholder-firms-key';
  process.env.OPENSKY_CLIENT_ID = 'placeholder-opensky-client-id';
  process.env.OPENSKY_CLIENT_SECRET = 'placeholder-opensky-client-secret';
  process.env.OPENSKY_AUTH_MODE = 'oauth';
  process.env.LL2_API_TOKEN = 'placeholder-ll2-token';
  process.env.CCTV_PREFER_AUSTIN = '0';
  process.env.CCTV_FORCE_AUSTIN = '0';
  process.env.CCTV_TFL_ENABLED = '0';
  process.env.TFL_APP_KEY = '';
  process.env.CCTV_SOURCES_JSON = '';
  process.env.CCTV_SOURCES_FILE = '/no/such/gev-cctv-sources.json';

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-provider-spend-'));
  const previousCwd = process.cwd();
  const calls = [];
  installFetchMock(calls);
  process.chdir(tmp);
  const servers = [];
  try {
    const plugins = localProviderPlugins().filter((plugin) => SPEND_PLUGINS.includes(plugin.name));
    assert.deepEqual(plugins.map((plugin) => plugin.name).sort(), [...SPEND_PLUGINS].sort());
    const dev = await listen(installPluginRoutes(plugins, 'configureServer'));
    const preview = await listen(installPluginRoutes(plugins, 'configurePreviewServer'));
    servers.push(dev, preview);

    const simpleAttacks = [
      ['text-search', 'GET', TEXT],
      ['nearby-places', 'GET', PLACES],
      ['street-view', 'GET', FRAME],
      ['realtime-token', 'GET', '/api/realtime/token'],
      ['tomtom-tile', 'GET', TILE],
      ['firms', 'GET', '/api/firms'],
      ['firms-status', 'GET', '/api/firms/status'],
      ['opensky', 'GET', '/api/opensky'],
      ['opensky-track', 'GET', TRACK],
      ['launches', 'GET', '/api/launches'],
    ];

    const attackReport = [];
    async function runAttack(server, name, method, requestPath, headers, body) {
      const before = calls.length;
      const response = await request(server, { method, path: requestPath, headers, body });
      const spent = calls.slice(before).map((call) => call.host);
      const allowOrigin = response.headers['access-control-allow-origin'];
      attackReport.push({
        name,
        status: response.status,
        hosts: spent,
        reflectedOrigin: allowOrigin === '*' || allowOrigin === 'https://evil.example',
      });
    }

    for (const [name, method, requestPath] of simpleAttacks) {
      await runAttack(dev, `${name} foreign-origin`, method, requestPath, attackHeaders('https://evil.example'));
      await runAttack(dev, `${name} missing-origin`, method, requestPath, attackHeaders());
    }
    const hudBody = '{"place":"Austin"}';
    await runAttack(
      dev,
      'hud-summary foreign-origin text/plain',
      'POST',
      '/api/openai/hud-summary',
      { ...attackHeaders('https://evil.example'), 'content-type': 'text/plain;charset=UTF-8' },
      hudBody,
    );
    await runAttack(
      dev,
      'hud-summary missing-origin text/plain',
      'POST',
      '/api/openai/hud-summary',
      { ...attackHeaders(), 'content-type': 'text/plain;charset=UTF-8' },
      hudBody,
    );

    process.env.CCTV_PREFER_AUSTIN = '1';
    process.env.CCTV_TFL_ENABLED = '1';
    process.env.TFL_APP_KEY = 'placeholder-tfl-key';
    await runAttack(dev, 'cctv catalog with tfl key foreign-origin', 'GET', FRAME, attackHeaders('https://evil.example'));
    process.env.CCTV_PREFER_AUSTIN = '0';
    process.env.CCTV_TFL_ENABLED = '0';
    process.env.TFL_APP_KEY = '';

    for (const [name, method, requestPath] of [
      ['text-search', 'GET', TEXT],
      ['nearby-places', 'GET', PLACES],
      ['realtime-token', 'GET', '/api/realtime/token'],
      ['opensky-track', 'GET', TRACK],
    ]) {
      await runAttack(preview, `preview ${name} foreign-origin`, method, requestPath, attackHeaders('https://evil.example'));
      await runAttack(preview, `preview ${name} missing-origin`, method, requestPath, attackHeaders());
    }
    await runAttack(
      preview,
      'preview hud-summary foreign-origin text/plain',
      'POST',
      '/api/openai/hud-summary',
      { ...attackHeaders('https://evil.example'), 'content-type': 'text/plain;charset=UTF-8' },
      hudBody,
    );

    const cacheWritten = fs.existsSync(path.join(tmp, '.gev-cache'));

    const allowedReport = [];
    async function runAllowed(name, method, requestPath, headers, body, expect) {
      const before = calls.length;
      const response = await request(dev, { method, path: requestPath, headers, body });
      const spent = calls.slice(before);
      allowedReport.push({
        name,
        status: response.status,
        hosts: spent.map((call) => call.host),
        googleKey: spent.some((call) => call.googleKey),
        queryKey: spent.some((call) => call.queryKey),
        pathKey: spent.some((call) => call.pathKey),
        authorization: spent.some((call) => call.authorization),
        openskyTokenGrant: spent.some((call) => call.openskyTokenGrant),
        expect,
      });
    }

    const app = localHeaders();
    await runAllowed('text-search', 'GET', TEXT, app, null, 'places');
    await runAllowed('nearby-places', 'GET', PLACES, app, null, 'places');
    await runAllowed('street-view', 'GET', FRAME, app, null, 'streetview');
    await runAllowed('realtime-token', 'GET', '/api/realtime/token', app, null, 'openai');
    await runAllowed(
      'hud-summary json',
      'POST',
      '/api/openai/hud-summary',
      localHeaders({ 'content-type': 'application/json' }),
      hudBody,
      'openai',
    );
    await runAllowed('tomtom-tile', 'GET', TILE, app, null, 'tomtom');
    await runAllowed('firms', 'GET', '/api/firms', app, null, 'firms');
    await runAllowed('firms-status', 'GET', '/api/firms/status', app, null, 'firms-status');
    await runAllowed('opensky', 'GET', '/api/opensky', app, null, 'opensky');
    await runAllowed('opensky-track', 'GET', TRACK, app, null, 'opensky-track');
    await runAllowed('launches', 'GET', '/api/launches', app, null, 'launches');
    await runAllowed(
      'hud-summary text/plain',
      'POST',
      '/api/openai/hud-summary',
      localHeaders({ 'content-type': 'text/plain;charset=UTF-8' }),
      hudBody,
      'refused',
    );
    await runAllowed(
      'nearby-places forwarded',
      'GET',
      PLACES,
      localHeaders({ 'x-forwarded-for': '203.0.113.10' }),
      null,
      'refused',
    );
    await runAllowed(
      'nearby-places foreign-host',
      'GET',
      PLACES,
      { host: 'evil.example', origin: 'http://evil.example' },
      null,
      'refused',
    );

    const nearbyHandler = installPluginRoutes(plugins, 'configureServer')
      .find((route) => route.path === '/api/google/nearby-places')?.handler;
    assert.equal(typeof nearbyHandler, 'function');
    const offLoopback = await new Promise((resolve) => {
      const before = calls.length;
      const req = {
        method: 'GET',
        url: '/?lat=30.27&lon=-97.74',
        headers: { host: LOCAL_HOST, origin: LOCAL_ORIGIN },
        socket: { remoteAddress: '192.0.2.20' },
      };
      const res = {
        statusCode: 200,
        headers: {},
        setHeader() {},
        writeHead(status) { this.statusCode = status; },
        end() { resolve({ status: this.statusCode, hosts: calls.slice(before).map((call) => call.host) }); },
      };
      Promise.resolve(nearbyHandler(req, res)).catch((error) => {
        resolve({ status: 500, hosts: calls.slice(before).map((call) => call.host), error: error?.message || 'failed' });
      });
    });

    const expectedAttacks = attackReport.map((entry) => ({
      name: entry.name,
      status: 403,
      hosts: [],
      reflectedOrigin: false,
    }));
    assert.deepEqual(attackReport, expectedAttacks);
    assert.equal(cacheWritten, false);

    for (const entry of allowedReport) {
      if (entry.expect === 'refused') {
        assert.equal(entry.status, entry.name === 'hud-summary text/plain' ? 415 : 403, entry.name);
        assert.deepEqual(entry.hosts, [], entry.name);
        continue;
      }
      assert.equal(entry.status, 200, entry.name);
    }
    const byName = Object.fromEntries(allowedReport.map((entry) => [entry.name, entry]));
    assert.deepEqual(byName['text-search'].hosts, ['places.googleapis.com']);
    assert.equal(byName['text-search'].googleKey, true);
    assert.deepEqual(byName['nearby-places'].hosts, ['places.googleapis.com']);
    assert.equal(byName['nearby-places'].googleKey, true);
    assert.deepEqual(byName['street-view'].hosts, ['maps.googleapis.com']);
    assert.equal(byName['street-view'].queryKey, true);
    assert.deepEqual(byName['realtime-token'].hosts, ['api.openai.com']);
    assert.equal(byName['realtime-token'].authorization, true);
    assert.deepEqual(byName['hud-summary json'].hosts, ['api.openai.com']);
    assert.equal(byName['hud-summary json'].authorization, true);
    assert.deepEqual(byName['tomtom-tile'].hosts, ['api.tomtom.com']);
    assert.equal(byName['tomtom-tile'].queryKey, true);
    assert.deepEqual(byName.firms.hosts, [
      'firms.modaps.eosdis.nasa.gov',
      'firms.modaps.eosdis.nasa.gov',
      'firms.modaps.eosdis.nasa.gov',
    ]);
    assert.equal(byName.firms.pathKey, true);
    assert.deepEqual(byName['firms-status'].hosts, ['firms.modaps.eosdis.nasa.gov']);
    assert.equal(byName['firms-status'].queryKey, true);
    assert.deepEqual(byName.opensky.hosts, ['auth.opensky-network.org', 'opensky-network.org']);
    assert.equal(byName.opensky.openskyTokenGrant, true);
    assert.equal(byName.opensky.authorization, true);
    assert.deepEqual(byName['opensky-track'].hosts, ['opensky-network.org']);
    assert.equal(byName['opensky-track'].authorization, true);
    assert.deepEqual(byName.launches.hosts, ['ll.thespacedevs.com']);
    assert.equal(byName.launches.authorization, true);

    assert.equal(offLoopback.status, 403);
    assert.deepEqual(offLoopback.hosts, []);
    assert.equal(offLoopback.hosts.length, 0);
  } finally {
    process.chdir(previousCwd);
    for (const server of servers) server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
