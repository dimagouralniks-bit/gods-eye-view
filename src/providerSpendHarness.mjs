/**
 * Shared driver for the provider-spend admission tests.
 *
 * Vite 6.4.3 (the version in package-lock.json) runs every plugin
 * `configureServer` hook before it mounts `cors` or `hostCheckMiddleware`
 * (`packages/vite/src/node/server/index.ts` around the configureServer loop,
 * then the cors and host-check `middlewares.use` calls). Connect 3.7.0, which
 * that Vite build dispatches with, only continues to the next middleware when
 * the current one calls `next`. These proxies end the response themselves, so
 * a request that matches them never reaches Vite's later checks. The prefix
 * trim below is the one in connect 3.7.0 `proto.handle`: the mount path is
 * removed and a leading slash is put back, including for a query string.
 */
import http from 'node:http';

export function installPluginRoutes(plugins, hook) {
  const routes = [];
  const middlewares = {
    use(mountPath, handler) {
      routes.push({ path: mountPath, handler });
    },
  };
  const server = { middlewares, httpServer: null };
  for (const plugin of plugins) {
    const install = plugin?.[hook];
    if (typeof install === 'function') install(server);
  }
  return routes;
}

function matchRoute(routes, pathname) {
  let matched = null;
  let matchedLength = -1;
  for (const route of routes) {
    const mount = route.path;
    if (!pathname.toLowerCase().startsWith(mount.toLowerCase())) continue;
    const border = pathname.length > mount.length ? pathname[mount.length] : '';
    if (border && border !== '/' && border !== '.') continue;
    if (mount.length > matchedLength) {
      matched = route;
      matchedLength = mount.length;
    }
  }
  return matched;
}

/** Strip a connect mount prefix the way connect 3.7.0 `proto.handle` does. */
export function stripMount(mount, originalUrl) {
  if (!mount || mount === '/') return originalUrl;
  let url = originalUrl.slice(mount.length);
  if (!url.startsWith('/')) url = `/${url}`;
  return url;
}

export function listen(routes) {
  const server = http.createServer((req, res) => {
    const originalUrl = req.url || '/';
    let pathname = originalUrl;
    try {
      pathname = new URL(originalUrl, 'http://127.0.0.1').pathname;
    } catch {
      res.statusCode = 400;
      res.end();
      return;
    }
    const route = matchRoute(routes, pathname);
    if (!route) {
      res.statusCode = 404;
      res.end();
      return;
    }
    req.originalUrl = originalUrl;
    req.url = stripMount(route.path, originalUrl);
    Promise.resolve(route.handler(req, res)).catch((error) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'text/plain');
        res.end(error?.message || 'handler failed');
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

export function request(server, { method = 'GET', path, headers = {}, body = null }) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (body == null) req.end();
    else req.end(body);
  });
}

export function hostOf(href) {
  try {
    return new URL(href).host;
  } catch {
    return 'unparsed-url';
  }
}

/**
 * Stand-in upstream. Records the host only. Response bodies are the minimum
 * each proxy accepts as a successful provider call; they contain no secrets.
 */
function credentialMarkers(href, options) {
  let queryKey = false;
  let pathKey = false;
  try {
    const parsed = new URL(href);
    queryKey = ['key', 'app_key', 'MAP_KEY'].some((name) => parsed.searchParams.has(name));
    pathKey = /\/csv\/[^/]+\//.test(parsed.pathname);
  } catch {
    queryKey = false;
    pathKey = false;
  }
  const headers = options?.headers || {};
  const authorization = headers.Authorization || headers.authorization || '';
  const googleKey = headers['X-Goog-Api-Key'] || headers['x-goog-api-key'] || '';
  const body = typeof options?.body === 'string' ? options.body : '';
  return {
    queryKey,
    pathKey,
    authorization: authorization.startsWith('Bearer ') || authorization.startsWith('Token ') || authorization.startsWith('Basic '),
    googleKey: googleKey.length > 0,
    openskyTokenGrant: body.includes('grant_type=client_credentials'),
  };
}

export function installFetchMock(calls) {
  globalThis.fetch = async (url, options = {}) => {
    const href = url instanceof URL ? url.href : String(url);
    const host = hostOf(href);
    // Host and credential *presence* only. The URL and header values can carry
    // the server key, so they are not retained on the recorded call.
    calls.push({ host, ...credentialMarkers(href, options) });
    if (host === 'maps.googleapis.com') {
      return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    }
    if (host === 'places.googleapis.com') return Response.json({ places: [] });
    if (host === 'api.openai.com' && href.includes('/v1/responses')) {
      return Response.json({ output_text: 'one two three four five' });
    }
    if (host === 'api.openai.com') return Response.json({ client_secret: { value: 'placeholder-ephemeral' } });
    if (host === 'api.tomtom.com') return new Response(Buffer.from([0x1a]), { status: 200 });
    if (host === 'firms.modaps.eosdis.nasa.gov' && href.includes('mapkey_status')) {
      return Response.json({ current_transactions: 1, transaction_limit: 5000 });
    }
    if (host === 'firms.modaps.eosdis.nasa.gov') {
      return new Response(
        'latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_ti5,frp,daynight\n',
        { status: 200, headers: { 'content-type': 'text/csv' } },
      );
    }
    if (host === 'auth.opensky-network.org') {
      return Response.json({ access_token: 'placeholder-opensky-access-token', expires_in: 1800 });
    }
    if (host === 'opensky-network.org') {
      return Response.json({ time: Math.floor(Date.now() / 1000), states: [] });
    }
    if (host === 'll.thespacedevs.com') return Response.json({ results: [] });
    return Response.json([]);
  };
}

export const LOCAL_HOST = '127.0.0.1:4173';
export const LOCAL_ORIGIN = 'http://127.0.0.1:4173';

export function localHeaders(extra = {}) {
  return { host: LOCAL_HOST, origin: LOCAL_ORIGIN, ...extra };
}
