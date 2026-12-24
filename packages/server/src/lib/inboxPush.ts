import { Resolver } from 'node:dns/promises';
import { generateRequestDetails, type PushSubscription, type VapidKeys } from 'web-push';
import { z } from 'zod/v3';
import { routableIPv4, sendPinned } from './eventCallback';

// Permit the browser services by exact HTTPS authority and path shape.
// Never allow user-selected hosts, redirect targets or a second DNS lookup.
export function pushEndpoint(value: string) {
  try {
    const url = new URL(value);
    if (value.length > 2048 || value !== url.href || url.protocol !== 'https:' || url.port || url.username ||
      url.password || /[?#\\]/.test(value) || !/^\/[A-Za-z0-9_~./:=-]{12,2048}$/.test(url.pathname)) return false;
    const host = url.hostname;
    return (host === 'fcm.googleapis.com' && /^\/(?:fcm\/send|wp)\//.test(url.pathname)) ||
      (host === 'updates.push.services.mozilla.com' && /^\/wpush\/v[12]\//.test(url.pathname)) ||
      host === 'web.push.apple.com' || /^[a-z0-9-]+\.web\.push\.apple\.com$/.test(host);
  } catch { return false; }
}

export const subscription = z.strictObject({
  endpoint: z.string().max(2048).refine(pushEndpoint),
  expirationTime: z.number().int().positive().nullable().optional(),
  keys: z.strictObject({ auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
    p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}$/).refine(key => Buffer.from(key, 'base64url')[0] === 4) }),
});

export function encryptedAlert(device: PushSubscription, origin: string, keys: VapidKeys, payload: string) {
  if (!pushEndpoint(device.endpoint)) throw Error('Invalid push service');
  return generateRequestDetails(device, payload, { TTL: 120, urgency: 'normal',
    contentEncoding: 'aes128gcm', vapidDetails: { ...keys, subject: origin.replace(/^http:/, 'https:') + '/' } });
}

export async function deliverAlert(device: PushSubscription, origin: string, keys: VapidKeys, payload: string) {
  const request = encryptedAlert(device, origin, keys, payload);
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  const addresses = await resolver.resolve4(new URL(device.endpoint).hostname);
  if (!addresses.length || !addresses.every(routableIPv4)) throw Error('Invalid push service');
  return sendPinned(device.endpoint, addresses[0]!, request.headers, request.body);
}
