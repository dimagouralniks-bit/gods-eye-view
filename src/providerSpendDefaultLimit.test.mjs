/**
 * With the rate-limit env vars unset, Google (Places and the CCTV Street View
 * fallback together) and OpenAI must stop spending before a short burst.
 * The launcher documents 120 Google and 30 OpenAI requests per minute; a
 * default at least that tight satisfies this. The assertions fail while an
 * unset GEV_RATELIMIT_* leaves those proxies unlimited, and while Street View
 * never consults the Google limiter.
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

test('unset rate-limit env vars still bound Google and OpenAI spend', async () => {
  delete process.env.GEV_RATELIMIT_GOOGLE_PER_MIN;
  delete process.env.GEV_RATELIMIT_OPENAI_PER_MIN;
  process.env.GOOGLE_MAPS_SERVER_API_KEY = 'placeholder-google-server-key';
  process.env.GOOGLE_MAPS_API_KEY = '';
  process.env.OPENAI_API_KEY = 'placeholder-openai-key';
  process.env.CCTV_PREFER_AUSTIN = '0';
  process.env.CCTV_FORCE_AUSTIN = '0';
  process.env.CCTV_TFL_ENABLED = '0';
  process.env.CCTV_SOURCES_JSON = '';
  process.env.CCTV_SOURCES_FILE = '/no/such/gev-cctv-sources.json';

  const calls = [];
  installFetchMock(calls);
  const plugins = localProviderPlugins().filter((plugin) => (
    plugin.name === 'google-places-context-proxy' || plugin.name === 'cctv-proxy' || plugin.name === 'openai-realtime-proxy'
  ));
  const server = await listen(installPluginRoutes(plugins, 'configureServer'));
  try {
    const headers = localHeaders();
    const frame = await request(server, {
      method: 'GET',
      path: '/api/cctv/frame/any-id?lat=30.27&lon=-97.74',
      headers,
    });
    assert.equal(frame.status, 200);
    let placesStatuses = [];
    for (let i = 0; i < 121; i += 1) {
      const response = await request(server, {
        method: 'GET',
        path: '/api/google/nearby-places?lat=30.27&lon=-97.74',
        headers,
      });
      placesStatuses.push(response.status);
    }
    let tokenStatuses = [];
    for (let i = 0; i < 31; i += 1) {
      const response = await request(server, {
        method: 'GET',
        path: '/api/realtime/token',
        headers,
      });
      tokenStatuses.push(response.status);
    }
    const googleHosts = calls.filter((call) => (
      call.host === 'places.googleapis.com' || call.host === 'maps.googleapis.com'
    ));
    const openaiHosts = calls.filter((call) => call.host === 'api.openai.com');
    assert.ok(googleHosts.length <= 120, `default Google cap exceeded (${googleHosts.length})`);
    assert.ok(placesStatuses.includes(429), 'Places burst was not limited');
    assert.equal(googleHosts.filter((call) => call.host === 'maps.googleapis.com').length <= 120, true);
    assert.ok(openaiHosts.length <= 30, `default OpenAI cap exceeded (${openaiHosts.length})`);
    assert.equal(tokenStatuses.at(-1), 429);
  } finally {
    server.close();
  }
});
