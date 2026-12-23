import { randomUUID } from 'node:crypto';
import { and, count, eq, gt, inArray, lte } from 'drizzle-orm';
import type { Db } from '../db';
import { eventWebhooks as hooks, tokens } from '../db/schema';
import { fingerprintJson } from '../lib/canonical';
import { callbackAddress, callbacksFor, sendCallback, signedHeaders, signingSecret } from '../lib/eventCallback';
import { protectIntegrationSecret, revealIntegrationSecret } from '../lib/secretStore';
import { eventAccess, type EventAccess } from './eventDelivery';
import { eventFields, pollProjectEvents, type ProjectEventName, type Subscription } from './projectEvents';

type Source = EventAccess & Subscription;
type Hook = typeof hooks.$inferSelect;
type Delivery = { url: string; secret?: string };
const retryLimit = 4;
const context = (id: string) => 'mcp-events:v1:' + id;
const subKey = (s: Source, url: string, args: object) =>
  'sub_' + fingerprintJson([[s.tokenId, s.installationId, s.projectId], url, s.name, args]);
const maxSubscriptions = 32;

export async function unsubscribe(db: Db, s: Source, url: string, args: object) {
  const [removed] = await db.delete(hooks).where(and(eq(hooks.id, subKey(s, url, args)),
    eq(hooks.tokenId, s.tokenId), eq(hooks.installationId, s.installationId))).returning({ id: hooks.id });
  return !!removed;
}

/** Short, renewable grants. A live refresh never rewinds a retry queue and
 * never uses a caller-supplied cursor to skip unacknowledged events. */
export async function subscribe(db: Db, s: Source, input: Delivery, args: object, ttl?: number | null) {
  const { url, secret } = input;
  if (!secret || !signingSecret(secret) || !callbacksFor(s.projectId).includes(url)) return;
  const id = subKey(s, url, args);
  const sealed = await protectIntegrationSecret(secret, context(id));
  if (!sealed.startsWith('enc:v1:')) return;
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const [token] = await tx.select({ revoked: tokens.revokedAt, expires: tokens.expiresAt }).from(tokens)
      .where(and(eq(tokens.id, s.tokenId), eq(tokens.userId, s.userId))).for('no key update');
    const now = new Date();
    if (!token || token.revoked || (token.expires && token.expires <= now)) return;
    const expiresAt = new Date(Math.min(now.getTime() + Math.min(300_000, Math.max(10_000, ttl ?? 300_000)),
      token.expires?.getTime() ?? Infinity));
    const [existing] = await tx.select().from(hooks).where(eq(hooks.id, id)).for('no key update');
    const live = existing && existing.expiresAt > now ? existing : undefined;
    if (!live) {
      const [used] = await tx.select({ n: count() }).from(hooks)
        .where(and(eq(hooks.tokenId, s.tokenId), gt(hooks.expiresAt, now)));
      if (used!.n >= maxSubscriptions) return { exhausted: maxSubscriptions } as const;
    }
    const start = await pollProjectEvents(tx, { ...s, cursor: live?.cursor ?? s.cursor,
      maxAgeMs: live ? undefined : s.maxAgeMs, maxEvents: 1 }, true);
    const result = { id, refreshBefore: expiresAt.toISOString(), truncated: start.truncated,
      cursor: live?.messageId ? live.cursor : start.cursor };
    if (!live) {
      if (existing) await tx.delete(hooks).where(eq(hooks.id, id));
      await tx.insert(hooks).values({ id, tokenId: s.tokenId, teamId: s.teamId, projectId: s.projectId,
        userId: s.userId, installationId: s.installationId, name: s.name, url, secret: sealed, cursor: start.cursor,
        expiresAt, readyAt: now });
      return result;
    }
    let rotated = false;
    try { rotated = secret !== await revealIntegrationSecret(live.secret, context(id)); } catch { return; }
    const paused = live.failures >= retryLimit;
    await tx.update(hooks).set({ secret: rotated ? sealed : live.secret, expiresAt, cursor: result.cursor,
      ...(rotated ? { priorSecret: live.secret, priorUntil: new Date(+now + 30_000) } : {}),
      ...(paused ? { failures: 0, readyAt: now } : {}),
    }).where(eq(hooks.id, id));
    return { ...result, deliveryStatus: { active: !paused, lastDeliveryAt: live.lastSuccess?.toISOString(),
      lastError: live.lastFailure ?? undefined } };
  });
}

const fence = (h: Hook) => and(eq(hooks.id, h.id), eq(hooks.lease, h.lease!));
const enabled = (h: Hook) => h.expiresAt > new Date() && Object.hasOwn(eventFields, h.name) &&
  callbacksFor(h.projectId).includes(h.url);

async function claim(db: Db, limit: number) {
  return db.transaction(async tx => {
    const now = new Date();
    const due = await tx.select({ id: hooks.id }).from(hooks)
      .where(and(lte(hooks.readyAt, now), gt(hooks.expiresAt, now)))
      .orderBy(hooks.readyAt).limit(limit).for('update', { skipLocked: true });
    if (!due.length) return [];
    return tx.update(hooks).set({ lease: randomUUID(), readyAt: new Date(+now + 30_000) })
      .where(inArray(hooks.id, due.map(d => d.id))).returning();
  });
}

async function retry(db: Db, h: Hook, reason: string) {
  const failures = h.failures + 1;
  await db.update(hooks).set({ lease: null, failures, lastFailure: reason,
    readyAt: failures >= retryLimit ? new Date('9999-01-01T00:00:00Z') : new Date(Date.now() + 2000 * 2 ** (failures - 1)),
  }).where(fence(h));
}

async function deliver(db: Db, h: Hook, baseUrl: string) {
  const revoke = () => db.delete(hooks).where(fence(h));
  const source = { ...h, name: h.name as ProjectEventName, maxEvents: 1 };
  if (!enabled(h) || !await eventAccess(db, source, baseUrl, ['claim.released', 'project.activity'].includes(h.name)))
    return void await revoke();
  const page = await pollProjectEvents(db, source);
  const event = page.events[0];
  if (!event && !page.truncated) {
    await db.update(hooks).set({ lease: null, cursor: page.cursor, readyAt: new Date(Date.now() + 3000) }).where(fence(h));
    return;
  }
  const cursor = event?.cursor ?? page.cursor;
  const messageId = h.messageId && h.pendingCursor === cursor ? h.messageId :
    (event ? 'msg_' : 'msg_gap_') + randomUUID();
  const body = JSON.stringify(event ?? { type: 'gap', cursor });
  const [assigned] = await db.update(hooks).set({ messageId, pendingCursor: cursor })
    .where(fence(h)).returning({ id: hooks.id });
  if (!assigned) return;
  const address = await callbackAddress(h.url);
  if (!address) return void await revoke();
  // A subscription may be removed, rotated or revoked during DNS lookup.
  // Do not hold a database transaction across remote I/O.
  const [current] = await db.select().from(hooks).where(fence(h));
  if (!current) return;
  if (!enabled(current) || !await eventAccess(db, source, baseUrl)) return void await revoke();
  const open = (key: string) => revealIntegrationSecret(key, context(current.id));
  const keys = [await open(current.secret)];
  if (current.priorSecret && current.priorUntil && current.priorUntil > new Date())
    keys.push(await open(current.priorSecret));
  const status = await sendCallback(current.url, address, signedHeaders(keys, messageId, h.id, body), body);
  const ok = status >= 200 && status < 300;
  if (!ok && status !== 410 && status !== 413)
    return retry(db, h, status >= 500 ? 'http_5xx' : 'http_4xx');
  // 410 and 413 abandon this delivery only. Each subscription drains in
  // order, so the next cursor is safe even if the process exits mid-retry.
  await db.update(hooks).set({ cursor, lease: null, messageId: null, pendingCursor: null, failures: 0,
    lastFailure: ok ? null : 'http_4xx', readyAt: new Date(), ...(ok ? { lastSuccess: new Date() } : {}),
    ...(current.priorUntil && current.priorUntil <= new Date() ? { priorSecret: null, priorUntil: null } : {}),
  }).where(fence(h));
}

export async function dispatchWebhooks(db: Db, baseUrl: string) {
  await db.delete(hooks).where(lte(hooks.expiresAt, new Date()));
  const batch = await claim(db, 8);
  await Promise.all(batch.map(async h => {
    try { await deliver(db, h, baseUrl); }
    catch (error) {
      const code = (error as { code?: string })?.code ?? '';
      await retry(db, h, code === 'ABORT_ERR' || code === 'ETIMEDOUT' ? 'timeout' :
        /TLS|CERT/.test(code) ? 'tls_error' : 'connection_refused');
    }
  }));
  return batch.length;
}

export function startWebhooks(db: Db, env: { nodeEnv?: string; baseUrl: string }) {
  if (env.nodeEnv === 'test' || !process.env.STMA_EVENT_WEBHOOKS) return;
  let busy: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    if (!busy) busy = dispatchWebhooks(db, env.baseUrl).catch(() => console.error('[stma] event delivery failed'))
      .finally(() => { busy = undefined; });
  }, 1000);
  timer.unref();
  return async () => { clearInterval(timer); await busy; };
}
