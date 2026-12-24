import { randomUUID } from 'node:crypto';
import { and, asc, eq, gt, lte, notExists, or, sql } from 'drizzle-orm';
import { generateVAPIDKeys } from 'web-push';
import type { Db } from '../db';
import { inboxPushDevices as devices, inboxPushKeys as keys, inboxPushReceipts as receipts, users, webSessions } from '../db/schema';
import type { Env } from '../env';
import { sha256hex } from '../lib/crypto';
import { deliverAlert, encryptedAlert, subscription } from '../lib/inboxPush';
import { inboxDeviceContext, inboxKeyContext, integrationSecretKeyAvailable, openSealedIntegrationSecret, sealIntegrationSecret } from '../lib/secretStore';
import { authorizeSecurity, withSecurityPrincipal } from '../lib/securityHooks';
import { testAccountAvailable } from '../lib/testAccounts';
import { actionable, decisionCandidates, inboxDetail, type InboxActor } from './approvalInbox';
import { ownerReviews, sourceDetail } from './sourceReviews';

const day = 86400_000;
type Device = typeof devices.$inferSelect;
const proof = (actor: InboxActor) => and(eq(devices.userId, actor.userId), eq(devices.sessionProof, sha256hex(actor.sessionId)));
export const alertsAvailable = (env: Env) => integrationSecretKeyAvailable() && process.env.STMA_INBOX_PUSH !== 'off' &&
  (new URL(env.baseUrl).protocol === 'https:' || env.nodeEnv === 'test');

async function originKey(db: Db, origin: string, create: boolean) {
  const get = async () => (await db.select().from(keys).where(eq(keys.origin, origin)))[0];
  let row = await get();
  if (!row && create) {
    const { publicKey, privateKey } = generateVAPIDKeys();
    const sealedKey = await sealIntegrationSecret(privateKey, inboxKeyContext(origin));
    await db.insert(keys).values({ origin, publicKey, sealedKey }).onConflictDoNothing();
    row = await get();
  }
  if (row) return { publicKey: row.publicKey, privateKey: await openSealedIntegrationSecret(row.sealedKey, inboxKeyContext(origin)) };
}

const sessionDigest = sql`encode(sha256(convert_to(${webSessions.id}, 'UTF8')), 'hex')`;

// Run independently of key availability and the delivery kill switch.
export async function trimAlertDevices(db: Db, now: Date) {
  await db.delete(devices).where(or(lte(devices.expiresAt, now), notExists(
    db.select({ id: webSessions.id }).from(webSessions).where(and(
      eq(webSessions.userId, devices.userId), gt(webSessions.expiresAt, now), eq(devices.sessionProof, sessionDigest))))));
}

export async function alertState(db: Db, actor: InboxActor) {
  const [bound] = await db.select({ expires: devices.expiresAt }).from(devices)
    .where(and(proof(actor), gt(devices.expiresAt, new Date()))).limit(1);
  return bound?.expires;
}

export async function alertAction(db: Db, env: Env, actor: InboxActor, action: string, input: unknown) {
  if (action === 'alerts-off') {
    await db.delete(devices).where(proof(actor));
    return { ok: true };
  }
  if (!alertsAvailable(env) || await authorizeSecurity(db, 'browser')) return;
  const origin = new URL(env.baseUrl).origin;
  const pair = await originKey(db, origin, action === 'alerts-key');
  if (!pair) return;
  if (action === 'alerts-key') return { publicKey: pair.publicKey };
  if (action !== 'alerts-on') return;
  const result = subscription.safeParse(input);
  if (!result.success) return;
  const data = result.data;
  try { encryptedAlert(data, origin, pair, '{}'); } catch { return; }
  const { userId, sessionId } = actor;
  const id = randomUUID(), sessionProof = sha256hex(sessionId);
  const endpointHash = sha256hex(data.endpoint);
  const sealedSubscription = await sealIntegrationSecret(JSON.stringify(data), inboxDeviceContext(id, userId, sessionProof));
  return db.transaction(async tx => {
    const [session] = await tx.select({ end: webSessions.expiresAt }).from(webSessions)
      .where(and(eq(webSessions.id, sessionId), eq(webSessions.userId, userId))).for('update');
    const now = new Date();
    if (!session) return;
    const expiresAt = new Date(Math.min(+session.end, data.expirationTime ?? Infinity, +now + 30 * day));
    if (expiresAt <= now) return;
    const [old] = await tx.select({ endpoint: devices.endpointHash }).from(devices).where(proof(actor));
    if (old?.endpoint === endpointHash) return { ok: true };
    // Never transfer someone else's subscription between accounts.
    const [saved] = await tx.insert(devices).values({ id, userId, sessionProof, endpointHash,
      sealedSubscription, createdAt: now, expiresAt }).onConflictDoNothing().returning({ id: devices.id });
    if (!saved) return;
    await tx.delete(devices).where(and(proof(actor), sql`${devices.id} <> ${id}`));
    return { ok: true };
  });
}

async function nextAlert(db: Db, actor: InboxActor, device: Device, since: Date) {
  const [decisions, owners] = await Promise.all([decisionCandidates(db, actor.userId, since), ownerReviews(db, actor.userId)]);
  const rows = [...owners.filter(item => item.at >= since).map(item =>
    ({ kind: 'source' as const, at: item.at, ref: item.id, event: item.id })), ...decisions].sort((a, b) => +b.at - +a.at);
  for (const row of rows) {
    const digest = sha256hex(row.kind + '/' + row.event);
    const [existing] = await db.select({ digest: receipts.digest }).from(receipts)
      .where(and(eq(receipts.deviceId, device.id), eq(receipts.digest, digest)));
    if (existing) continue;
    // Evaluate the same live session, scope, evidence and user action as
    // the page. Never pass a title, author, project or decision to a device.
    if (row.kind === 'source') {
      if (!await sourceDetail(db, actor.userId, row.ref)) continue;
    } else {
      const item = await inboxDetail(db, actor, row.kind, row.ref);
      if (!item || !actionable(item) || (item.kind === 'delivery' && item.deliveryId !== row.event)) continue;
    }
    return { digest, body: JSON.stringify({ kind: row.kind, ref: row.ref }) };
  }
}

async function deliverOne(db: Db, origin: string, device: Device, send: typeof deliverAlert) {
  const remove = () => db.delete(devices).where(eq(devices.id, device.id));
  const [live] = await db.select({ user: users, sessionId: webSessions.id }).from(webSessions)
    .innerJoin(users, eq(users.id, webSessions.userId)).where(and(eq(webSessions.userId, device.userId),
      gt(webSessions.expiresAt, new Date()),
      sql`${sessionDigest} = ${device.sessionProof}`)).limit(1);
  if (!live || !(await testAccountAvailable(db, live.user))) { await remove(); return; }
  const actor = { userId: live.user.id, sessionId: live.sessionId };
  const since = new Date(Math.max(+device.createdAt, Date.now() - 30 * 60_000));
  const alert = await withSecurityPrincipal({ ...actor, path: '/app/inbox', method: 'GET' }, async () => {
    if (!await authorizeSecurity(db, 'browser')) return nextAlert(db, actor, device, since);
  });
  if (!alert) return;
  const pair = await originKey(db, origin, false);
  if (!pair) return;
  const target = subscription.parse(JSON.parse(await openSealedIntegrationSecret(device.sealedSubscription,
    inboxDeviceContext(device.id, device.userId, device.sessionProof))));
  const [current] = await db.select({ id: devices.id }).from(devices)
    .innerJoin(webSessions, and(eq(webSessions.id, actor.sessionId), eq(webSessions.userId, actor.userId)))
    .where(and(eq(devices.id, device.id), proof(actor), gt(devices.expiresAt, new Date()), gt(webSessions.expiresAt, new Date())));
  if (!current) return;
  const [claimed] = await db.insert(receipts).values({ deviceId: current.id, digest: alert.digest, sentAt: new Date() })
    .onConflictDoNothing().returning({ id: receipts.deviceId });
  if (!claimed) return;
  // An ambiguous delivery stays claimed. Retry only explicit throttling or
  // server errors while this decision is current, never a user action.
  const status = await send(target, origin, pair, alert.body);
  if (status === 404 || status === 410) await remove();
  else if (status === 429 || status >= 500) {
    await db.update(devices).set({ nextCheckAt: new Date(Date.now() + 120_000) }).where(eq(devices.id, device.id));
    await db.delete(receipts).where(and(eq(receipts.deviceId, device.id), eq(receipts.digest, alert.digest)));
  }
  return status >= 200 && status < 300;
}

// One bounded, fair batch per replica. No transaction spans a network call.
export async function flushAlerts(db: Db, env: Env, send = deliverAlert) {
  if (!alertsAvailable(env)) return 0;
  const origin = new URL(env.baseUrl).origin;
  const due = await db.transaction(async tx => {
    const batch = await tx.select().from(devices).where(and(lte(devices.nextCheckAt, sql`clock_timestamp()`),
      gt(devices.expiresAt, sql`clock_timestamp()`))).orderBy(asc(devices.nextCheckAt), devices.id)
      .limit(32).for('update', { skipLocked: true });
    if (batch.length) await tx.update(devices).set({ nextCheckAt: new Date(Date.now() + 25_000) })
      .where(sql`${devices.id} in (${sql.join(batch.map(b => sql`${b.id}`), sql`, `)})`);
    return batch;
  });
  let sent = 0;
  for (let i = 0; i < due.length; i += 4) {
    await Promise.all(due.slice(i, i + 4).map(async device => {
      try { if (await deliverOne(db, origin, device, send)) sent++; }
      catch { /* Do not log a credential, endpoint or provider response. */ }
    }));
  }
  return sent;
}
