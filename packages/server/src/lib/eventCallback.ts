import { createHmac } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP, isIPv4 } from 'node:net';
import { isPrivateAddress } from './notify';
import { authSecretsAvailable } from './secretStore';

// An operator verifies each exact URL out of band. Never accept a caller's
// origin, port, query string, credentials, redirect or wildcard as authority.
export function callbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return raw.length <= 512 && url.href === raw && url.protocol === 'https:' && !url.port &&
      !url.username && !url.password && !isIP(url.hostname) && !isPrivateAddress(url.hostname) &&
      /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,63}$/.test(url.hostname) &&
      /^\/[a-zA-Z0-9_./~-]*$/.test(url.pathname) && !/[?#]/.test(raw);
  } catch { return false; }
}
export function callbacksFor(project: string | null | undefined) {
  if (!project || !process.env.STMA_EVENT_WEBHOOKS || !authSecretsAvailable()) return [];
  try {
    const entries: unknown = JSON.parse(process.env.STMA_EVENT_WEBHOOKS)[project];
    return Array.isArray(entries) ? entries.filter((s): s is string => typeof s === 'string' && callbackUrl(s)).slice(0, 8) : [];
  } catch { return []; }
}

export function signingSecret(s: string) {
  if (!/^whsec_[A-Za-z0-9+/]{32,88}={0,2}$/.test(s)) return false;
  const key = Buffer.from(s.slice(6), 'base64');
  return key.length >= 24 && key.length <= 64 && key.toString('base64') === s.slice(6);
}

export function signedHeaders(keys: string[], id: string, sub: string, body: string, time = Math.floor(Date.now() / 1000)) {
  if (!keys.length || !keys.every(signingSecret)) throw new Error('Invalid signing key.');
  const signatures = keys.map(key => 'v1,' + createHmac('sha256', Buffer.from(key.slice(6), 'base64'))
    .update(id + '.' + time + '.' + body).digest('base64'));
  return { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)), 'webhook-id': id,
    'webhook-timestamp': String(time), 'webhook-signature': signatures.join(' '), 'X-MCP-Subscription-Id': sub };
}

// A-only transport. There is no second resolution or IPv6 fallback after
// validation. Exclude non-unicast, test, metadata and Azure platform ranges.
export function routableIPv4(ip: string) {
  return isIPv4(ip) && !isPrivateAddress(ip) && parseInt(ip, 10) < 224 && ip !== '168.63.129.16' &&
    !/^(?:192\.(?:0|88\.99)\.|198\.(?:18|19|51\.100)\.|203\.0\.113\.)/.test(ip);
}
export async function callbackAddress(url: string) {
  if (!callbackUrl(url)) return;
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  const ips = await resolver.resolve4(new URL(url).hostname);
  if (ips.length && ips.every(routableIPv4)) return ips[0];
}

/** No redirects, proxy agent or reuse of sockets from another resolution.
 * Connect to the validated IP and retain the verified name for Host and TLS.
 * Only the status code is used. Never load or log a response body. */
export function sendCallback(raw: string, address: string, headers: ReturnType<typeof signedHeaders>, body: string) {
  if (!callbackUrl(raw) || !routableIPv4(address)) throw new Error('Callback refused.');
  return sendPinned(raw, address, headers, body);
}

export function sendPinned(raw: string, address: string, headers: Record<string, string | number>, body: string | Buffer) {
  const url = new URL(raw);
  if (!routableIPv4(address) || url.protocol !== 'https:' || url.port || url.username || url.password)
    throw new Error('Delivery refused.');
  return new Promise<number>((resolve, reject) => {
    const req = request({ hostname: address, port: 443, method: 'POST', path: url.pathname, agent: false,
      servername: url.hostname, rejectUnauthorized: true, minVersion: 'TLSv1.2', signal: AbortSignal.timeout(5000),
      headers: { ...headers, Host: url.hostname }, maxHeaderSize: 8192 }, response => {
      resolve(response.statusCode ?? 500);
      response.destroy();
    });
    req.on('error', reject);
    req.end(body);
  });
}
