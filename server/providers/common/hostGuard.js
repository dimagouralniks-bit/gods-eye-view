/**
 * Host/Origin gate for every request the local dev and preview servers answer.
 *
 * A DNS-rebinding page reaches this server under the attacker's own hostname,
 * so the browser treats the responses as same-origin and can read them. The
 * Host header always carries the name the page used, so only names that cannot
 * come from public DNS are accepted: localhost, mDNS `.local` names, and
 * loopback, private and link-local IP literals (the documented LAN bind).
 */

function isTrustedIpv4(hostname) {
  const pieces = hostname.split('.');
  if (pieces.length !== 4 || pieces.some((piece) => !/^\d{1,3}$/.test(piece))) return false;
  const [a, b] = pieces.map(Number);
  return a === 127
    || a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254);
}

function isTrustedIpv6(literal) {
  const address = literal.slice(1, -1).toLowerCase();
  if (address === '::1') return true;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (mapped) return isTrustedIpv4(mapped[1]);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (hex) {
    const high = parseInt(hex[1], 16);
    const low = parseInt(hex[2], 16);
    return isTrustedIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  const first = parseInt(address.split(':')[0] || '0', 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

/** Parse a Host header into a normalized URL, or null when it is malformed. */
function parseAuthority(hostHeader, protocol = 'http:') {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw || /[\s/?#@\\]/.test(raw)) return null;
  try {
    return new URL(`${protocol}//${raw}`);
  } catch {
    return null;
  }
}

/** True when a Host header names this machine or the operator's private LAN. */
export function isTrustedLocalHost(hostHeader) {
  const parsed = parseAuthority(hostHeader);
  if (!parsed) return false;
  const hostname = parsed.hostname.replace(/\.$/, '');
  if (hostname.startsWith('[')) return isTrustedIpv6(hostname);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return isTrustedIpv4(hostname);
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  return hostname.endsWith('.local') && hostname.length > '.local'.length;
}

/**
 * Admit a request by its Host and, when the browser sent one, its Origin.
 * The Origin check is path-independent: connect matches routes
 * case-insensitively and accepts absolute-form request targets.
 * @returns {{ok: true} | {ok: false, error: string}}
 */
export function admitLocalRequest({ hostHeader, origin }) {
  if (!isTrustedLocalHost(hostHeader)) {
    return { ok: false, error: 'This server answers only local and private-network hostnames' };
  }
  if (origin === undefined || origin === '') return { ok: true };
  let parsedOrigin;
  try {
    parsedOrigin = new URL(String(origin));
  } catch {
    return { ok: false, error: 'Unrecognized Origin refused' };
  }
  if (!['http:', 'https:'].includes(parsedOrigin.protocol)) {
    return { ok: false, error: 'Cross-origin requests are refused' };
  }
  const authority = parseAuthority(hostHeader, parsedOrigin.protocol);
  if (!authority || parsedOrigin.host !== authority.host) {
    return { ok: false, error: 'Cross-origin requests are refused' };
  }
  return { ok: true };
}

function hostGuardMiddleware(req, res, next) {
  const verdict = admitLocalRequest({
    hostHeader: req.headers?.host,
    origin: req.headers?.origin,
  });
  if (verdict.ok) return next();
  res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: verdict.error }));
}

/** Install the gate ahead of every other middleware on dev and preview servers. */
export function localHostGuard() {
  const install = (server) => {
    server.middlewares.use(hostGuardMiddleware);
  };
  return {
    name: 'gev-local-host-guard',
    enforce: 'pre',
    configureServer: { order: 'pre', handler: install },
    configurePreviewServer: { order: 'pre', handler: install },
  };
}
