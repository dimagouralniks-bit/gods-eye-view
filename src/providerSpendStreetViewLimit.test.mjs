/**
 * A configured Google per-IP limit has to cover the CCTV Street View fallback.
 * One admitted Places call fills a cap of 1; the next same-origin frame must
 * be refused before maps.googleapis.com is contacted. This fails while the
 * frame handler never calls the Google limiter.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { localProviderPlugins } from '../server/providers/local.js';
import {
  installFetchMock,
  installPluginRoutes,
  listen,
  localHeaders,
  request,
} from './providerSpendHarness.mjs';

test('CCTV Street View fallback consumes the Google per-IP limit', async () => {
  process.env.GEV_RATELIMIT_GOOGLE_PER_MIN = '1';
  process.env.GOOGLE_MAPS_SERVER_API_KEY = 'placeholder-google-server-key';
  process.env.GOOGLE_MAPS_API_KEY = '';
  process.env.CCTV_PREFER_AUSTIN = '0';
  process.env.CCTV_FORCE_AUSTIN = '0';
  process.env.CCTV_TFL_ENABLED = '0';
  process.env.CCTV_SOURCES_JSON = '';
  process.env.CCTV_SOURCES_FILE = '/no/such/gev-cctv-sources.json';

  const calls = [];
  installFetchMock(calls);
  const plugins = localProviderPlugins().filter((plugin) => (
    plugin.name === 'google-places-context-proxy' || plugin.name === 'cctv-proxy'
  ));
  const server = await listen(installPluginRoutes(plugins, 'configureServer'));
  try {
    const headers = localHeaders();
    const places = await request(server, {
      method: 'GET',
      path: '/api/google/nearby-places?lat=30.27&lon=-97.74',
      headers,
    });
    const beforeFrame = calls.length;
    const frame = await request(server, {
      method: 'GET',
      path: '/api/cctv/frame/any-id?lat=30.27&lon=-97.74',
      headers,
    });
    const frameHosts = calls.slice(beforeFrame).map((call) => call.host);
    assert.equal(places.status, 200);
    assert.equal(frame.status, 429);
    assert.deepEqual(frameHosts, []);
  } finally {
    server.close();
  }
});
