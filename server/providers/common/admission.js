import { admitProviderSpendRequest } from '../../../src/keySetupCore.mjs';

/**
 * Refuse a request to a credential-spending proxy unless it comes from the
 * app's own page on this machine. Must run before any upstream call, cache
 * read/write, or catalog refresh the route performs.
 *
 * @returns {boolean} True when the request may proceed; false once a refusal was sent.
 */
export function admitProviderSpend(req, res) {
  const admission = admitProviderSpendRequest({
    method: req.method,
    remoteAddress: req.socket?.remoteAddress,
    hostHeader: req.headers?.host,
    protocol: req.socket?.encrypted ? 'https:' : 'http:',
    origin: req.headers?.origin,
    fetchSite: req.headers?.['sec-fetch-site'],
    contentType: req.headers?.['content-type'],
    proxyHeaders: req.headers || {},
  });
  if (admission.ok) return true;
  res.statusCode = admission.status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify({ error: admission.error }));
  return false;
}
