import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { and, count, desc, eq, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { agentInstallations, connectionChecks, projects, serverSecrets, tokens } from '../db/schema';
import { isCanonicalUuid } from '../lib/ids';
import { LOCAL_ADAPTER_CAPABILITY } from './companions';

export const CHECK_MINUTES = 15;

interface CheckTarget {
  key: string;
  server: string;
  installationId: string;
  projectId: string;
  tokenHash: string;
}

// Like an access preview, a browser check must work on another replica. The
// signing key is private to the server, independent of the agent's credential.
export async function connectionCheckKey(db: Db) {
  const name = 'connection_check_key';
  const read = async () => (await db.select({ value: serverSecrets.value }).from(serverSecrets)
    .where(eq(serverSecrets.name, name)))[0]?.value;
  const prior = await read();
  if (prior) return prior;
  await db.insert(serverSecrets).values({ name, value: randomBytes(32).toString('hex') }).onConflictDoNothing();
  const key = await read();
  if (!key) throw new Error('Connection check signing key unavailable.');
  return key;
}

// The reference is public and confers no rights. Rotating the credential
// invalidates unused references. No per-check state until a successful call.
function signature(target: CheckTarget, id: string, at: number) {
  return createHmac('sha256', target.key)
    .update(JSON.stringify(['connection-check-v1', target.server, target.tokenHash, target.installationId, target.projectId, id, at]))
    .digest('base64url');
}

export function issueCheck(target: CheckTarget, at = Date.now()) {
  const id = randomUUID();
  return { id, check: [id, at, signature(target, id, at)].join('.'), expires: at + CHECK_MINUTES * 60_000 };
}

export function readCheck(target: CheckTarget, check: string, now = Date.now()) {
  const [id, time, mac, ...extra] = check.split('.');
  if (!isCanonicalUuid(id) || !time || !mac || extra.length) return null;
  const at = Number(time);
  if (!Number.isSafeInteger(at) || time !== String(at) || at > now || now - at >= CHECK_MINUTES * 60_000) return null;
  const expected = Buffer.from(signature(target, id, at));
  const actual = Buffer.from(mac);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? { id, at } : null;
}

/** One row per installation and project. Retrying the same check, even after a
 * more recent one, must not make the connection appear newly checked. */
export async function rememberCheck(
  db: Db, installationId: string, projectId: string, reference: { id: string; at: number }, policyHash: string,
) {
  const now = new Date();
  const [saved] = await db.insert(connectionChecks).values({
    installationId, projectId, firstAt: now, lastAt: now, checkId: reference.id, policyHash,
  }).onConflictDoUpdate({
    target: [connectionChecks.installationId, connectionChecks.projectId],
    set: { lastAt: now, checkId: reference.id, policyHash },
    setWhere: and(ne(connectionChecks.checkId, reference.id), lt(connectionChecks.lastAt, new Date(reference.at))),
  }).returning();
  if (saved) return { row: saved, replayed: false };
  const [prior] = await db.select().from(connectionChecks).where(and(
    eq(connectionChecks.installationId, installationId), eq(connectionChecks.projectId, projectId),
    eq(connectionChecks.checkId, reference.id), eq(connectionChecks.policyHash, policyHash),
  ));
  return prior ? { row: prior, replayed: true } : null;
}

export function checkDurations(firstAt: Date, projectAt: Date, connectionAt: Date) {
  return {
    fromProjectSeconds: Math.max(0, Math.floor((firstAt.getTime() - projectAt.getTime()) / 1000)),
    fromConnectionSeconds: Math.max(0, Math.floor((firstAt.getTime() - connectionAt.getTime()) / 1000)),
  };
}

/** This server can see the caller's registrations in this workspace. A count
 * does not assume that they are on the device currently displaying the page. */
export async function existingClients(db: Db, userId: string, teamId: string, projectId?: string) {
  const elsewhere = projectId
    ? sql`count(*) filter (where ${tokens.scope} = 'project' and ${tokens.projectId} <> ${projectId})`.mapWith(Number)
    : sql`0`.mapWith(Number);
  return db.select({ client: agentInstallations.clientType, elsewhere, total: count() })
    .from(agentInstallations)
    .innerJoin(tokens, eq(tokens.id, agentInstallations.tokenId))
    .where(and(
      eq(tokens.userId, userId), eq(agentInstallations.userId, userId),
      or(eq(tokens.teamId, teamId), eq(tokens.scope, 'personal')),
      inArray(agentInstallations.clientType, ['codex', 'claude-code']),
      isNull(tokens.revokedAt), isNull(agentInstallations.revokedAt), eq(tokens.accessMode, 'standard'),
      sql`not (${agentInstallations.capabilities} @> ${JSON.stringify([LOCAL_ADAPTER_CAPABILITY])}::jsonb)`,
    ))
    .groupBy(agentInstallations.clientType);
}

/** Browser targets come only from the current person's visible tokens. */
export async function connectionCheckTargets(db: Db, userId: string, projectId: string, tokenIds: string[], server: string) {
  if (!tokenIds.length) return [];
  const targets = await db.select({
    tokenHash: tokens.tokenHash,
    tokenId: tokens.id,
    connectionAt: agentInstallations.createdAt,
    installationId: agentInstallations.id,
    name: agentInstallations.name,
    device: agentInstallations.deviceLabel,
    client: agentInstallations.clientType,
    projectAt: projects.createdAt,
    receipt: connectionChecks,
  }).from(agentInstallations)
    .innerJoin(tokens, eq(tokens.id, agentInstallations.tokenId))
    .innerJoin(projects, eq(projects.id, projectId))
    .leftJoin(connectionChecks, and(
      eq(connectionChecks.installationId, agentInstallations.id), eq(connectionChecks.projectId, projects.id),
    ))
    .where(and(
      inArray(tokens.id, tokenIds), eq(tokens.userId, userId), eq(agentInstallations.userId, userId),
      isNull(tokens.revokedAt), isNull(agentInstallations.revokedAt), eq(tokens.accessMode, 'standard'),
    ))
    .orderBy(desc(agentInstallations.createdAt));
  if (!targets.length) return [];
  const key = await connectionCheckKey(db);
  return targets.map(({ tokenHash, ...row }) => ({
    ...row, ref: issueCheck({ key, server, tokenHash, installationId: row.installationId, projectId }),
  }));
}
