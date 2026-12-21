import { createHmac, timingSafeEqual } from 'node:crypto';
import { fingerprintJson } from '@bridge/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { linearHooks, teamIntegrations, workExternalRefs, workItems } from '../db/schema';
import type { Env } from '../env';
import { isCanonicalUuid } from '../lib/ids';
import { getLinearIssue, parseLinearIssueRef, type LinearConfig } from '../lib/linear';
import { redactSecrets } from '../lib/redact';
import { linearHookContext, openSealedIntegrationSecret, sealIntegrationSecret } from '../lib/secretStore';
import { integrationFor } from './integrations';
import { mutateWorkInTransaction, runWorkCommand } from './work';
import { hasContractAuthority, workAccess } from './workAccess';
import { compareRemoteRevisions } from './workExternal';
import { humanPrincipal, refuse, workError } from './workTypes';

export async function linearConnection(db: Db, teamId: string) {
  const connection = await integrationFor(db, teamId, 'linear');
  if (!connection) return;
  const config: LinearConfig = { token: connection.token, urlKey: connection.repo,
    teamKey: (connection.config as { teamKey?: string } | null)?.teamKey ?? null };
  return { id: connection.id, updatedAt: connection.updatedAt, config };
}

type Connection = NonNullable<Awaited<ReturnType<typeof linearConnection>>>;
export async function configureLinearHook(db: Db, teamId: string, secret: string | null) {
  const connection = await linearConnection(db, teamId);
  if (!connection) return false;
  if (secret === null) {
    await db.delete(linearHooks).where(eq(linearHooks.connectionId, connection.id));
    return true;
  }
  if (secret.length < 16 || secret.length > 512) return false;
  const sealed = await sealIntegrationSecret(secret, linearHookContext(connection.id));
  await db.insert(linearHooks).values({ connectionId: connection.id, secret: sealed })
    .onConflictDoUpdate({ target: linearHooks.connectionId, set: { secret: sealed, updatedAt: new Date() } });
  return true;
}

async function observe(env: Env, connection: Connection, key: string) {
  const result = await getLinearIssue(env, connection.config, key);
  if (!result.ok) return;
  const issue = result.value;
  const parsed = parseLinearIssueRef(issue.url);
  if (!parsed || parsed.identifier !== issue.identifier || parsed.urlKey !== connection.config.urlKey ||
      !issue.id || !isCanonicalUuid(issue.id) || !issue.updatedAt || !Number.isFinite(Date.parse(issue.updatedAt)) ||
      (isCanonicalUuid(key) ? issue.id !== key : issue.identifier !== key)) return;
  const snapshot = {
    provider: 'linear', identifier: issue.identifier, title: redactSecrets(issue.title).slice(0, 500),
    title_truncated: issue.title.length > 500, state: redactSecrets(issue.state).slice(0, 100),
    updated_at: issue.updatedAt, labels: [], assignees: [], body: '', body_truncated: false,
  };
  return { remoteId: issue.id, remoteUrl: 'https://linear.app/' + parsed.urlKey + '/issue/' + parsed.identifier,
    remoteRevision: issue.updatedAt, lastObservedAt: new Date(), snapshot, snapshotHash: fingerprintJson(snapshot) };
}

async function unchanged(tx: Db, current: Connection, teamId: string) {
  const [connection] = await tx.select({ updatedAt: teamIntegrations.updatedAt }).from(teamIntegrations)
    .where(and(eq(teamIntegrations.id, current.id), eq(teamIntegrations.teamId, teamId),
      eq(teamIntegrations.provider, 'linear'))).for('share');
  return connection?.updatedAt.getTime() === current.updatedAt.getTime();
}

const command = z.strictObject({
  work_id: z.string().uuid(), request_id: z.string().uuid(), expected_version: z.string().regex(/^[1-9]\d{0,18}$/),
  action: z.enum(['link', 'refresh', 'detach']), identifier: z.string().trim().max(250).optional(), ref_id: z.string().uuid().optional(),
});

export async function changeLinearLink(db: Db, env: Env, userId: string, projectId: string, raw: unknown) {
  const parsed = command.safeParse(raw);
  if (!parsed.success) return { error: workError('INVALID_INPUT', 'Check the Linear issue or link.') };
  const input = parsed.data, principal = humanPrincipal(userId);
  const [item] = await db.select().from(workItems).where(and(eq(workItems.id, input.work_id), eq(workItems.projectId, projectId)));
  const access = item && await workAccess(db, principal, item.teamId, projectId);
  if (!item || !access || !hasContractAuthority(principal, access, item)) return { error: workError('NOT_FOUND', 'No work available.') };
  const connection = input.action === 'detach' ? undefined : await linearConnection(db, item.teamId);
  const issue = parseLinearIssueRef(input.identifier ?? '');
  if (issue?.urlKey && issue.urlKey !== connection?.config.urlKey) return { error: workError('INVALID_INPUT', 'Wrong Linear workspace.') };
  const [prior] = await db.select().from(workExternalRefs)
    .where(and(eq(workExternalRefs.workId, item.id), isNull(workExternalRefs.detachedAt))).limit(1);
  const key = input.action === 'link' ? issue?.identifier :
    prior?.provider === 'linear' && prior.id === input.ref_id && prior.connectionId === connection?.id ? prior.remoteId : undefined;
  const next = key && connection ? await observe(env, connection, key) : undefined;
  return runWorkCommand(db, principal, { teamId: item.teamId, projectId, workId: item.id, requestId: input.request_id,
    expectedVersion: BigInt(input.expected_version), operation: 'linear_' + input.action, hashInput: input }, async (tx, ctx) => {
    const work = ctx.work!;
    if (!hasContractAuthority(principal, ctx.access!, work) || work.archivedAt) throw refuse('FORBIDDEN', 'An active work owner or acceptor is required.');
    const [live] = await tx.select().from(workExternalRefs).where(and(eq(workExternalRefs.workId, item.id),
      isNull(workExternalRefs.detachedAt))).limit(1);
    let refId = live?.id;
    if (input.action !== 'link' && (!live || live.provider !== 'linear' || live.id !== input.ref_id)) {
      throw refuse('NOT_FOUND', 'No current Linear link.');
    }
    if (input.action === 'detach') {
      await tx.update(workExternalRefs).set({ detachedAt: ctx.now, syncState: 'detached' }).where(eq(workExternalRefs.id, live!.id));
    } else {
      if (!next || !connection || !await unchanged(tx, connection, item.teamId)) throw refuse('INVALID_INPUT', 'Check Linear access, team and issue.');
      if (input.action === 'link') {
        if (live) throw refuse('INVALID_INPUT', 'Detach the current reference first.');
        const [added] = await tx.insert(workExternalRefs).values({ teamId: item.teamId, projectId, workId: work.id,
          provider: 'linear', mode: 'reference', connectionId: connection.id, connectionLocator: connection.config.urlKey,
          ...next }).onConflictDoNothing().returning();
        if (!added) throw refuse('INVALID_INPUT', 'That issue already has an active link.');
        refId = added.id;
      } else {
        if (live!.connectionId !== connection.id || live!.remoteId !== next.remoteId ||
            compareRemoteRevisions(next.remoteRevision, live!.remoteRevision) !== 1) throw refuse('INVALID_INPUT', 'No newer Linear revision was observed.');
        await tx.update(workExternalRefs).set(next).where(eq(workExternalRefs.id, live!.id));
      }
    }
    return { events: [{ workId: work.id, type: 'linear_' + input.action, payload: { ref_id: refId } }], resultRef: refId };
  });
}

/** Signed callbacks are wake-ups. The current connection must still read
 * the immutable issue ID. No webhook text can rewrite the contract. */
export async function receiveLinear(db: Db, env: Env, connectionId: string, raw: Uint8Array, signature: string, now = Date.now()) {
  if (!isCanonicalUuid(connectionId) || !/^[a-f0-9]{64}$/i.test(signature) || raw.length > 512_000) return false;
  const [hook] = await db.select({ secret: linearHooks.secret, teamId: teamIntegrations.teamId })
    .from(linearHooks).innerJoin(teamIntegrations, eq(teamIntegrations.id, linearHooks.connectionId))
    .where(and(eq(linearHooks.connectionId, connectionId), eq(teamIntegrations.provider, 'linear')));
  if (!hook) return false;
  const secret = await openSealedIntegrationSecret(hook.secret, linearHookContext(connectionId));
  if (!timingSafeEqual(createHmac('sha256', secret).update(raw).digest(), Buffer.from(signature, 'hex'))) return false;
  let event;
  try { event = JSON.parse(Buffer.from(raw).toString('utf8')); } catch { return false; }
  if (!Number.isSafeInteger(event?.webhookTimestamp) || Math.abs(now - event.webhookTimestamp) > 60_000) return false;
  if (event.type !== 'Issue' || !['create', 'update'].includes(event.action)) return true;
  if (!isCanonicalUuid(event.data?.id)) return false;
  const [reference] = await db.select().from(workExternalRefs).where(and(eq(workExternalRefs.connectionId, connectionId),
    eq(workExternalRefs.provider, 'linear'), eq(workExternalRefs.teamId, hook.teamId),
    eq(workExternalRefs.remoteId, event.data.id), isNull(workExternalRefs.detachedAt)));
  if (!reference) return true;
  const conn = await linearConnection(db, hook.teamId);
  if (!conn || conn.id !== connectionId) return false;
  const observation = await observe(env, conn, reference.remoteId);
  if (!observation) return false;
  const result = await db.transaction(async (transaction) => mutateWorkInTransaction(transaction as unknown as Db,
    { teamId: hook.teamId, projectId: reference.projectId, workIds: [reference.workId], actor: { kind: 'system' } }, async (tx, ctx) => {
      const [live] = await tx.select().from(workExternalRefs).where(and(eq(workExternalRefs.id, reference.id),
        eq(workExternalRefs.connectionId, connectionId), isNull(workExternalRefs.detachedAt)));
      if (!live || ctx.work?.archivedAt || !await unchanged(tx, conn, hook.teamId) ||
          compareRemoteRevisions(observation.remoteRevision, live.remoteRevision) !== 1) return { events: [] };
      await tx.update(workExternalRefs).set(observation).where(eq(workExternalRefs.id, live.id));
      return { events: [{ workId: live.workId, type: 'linear_refresh', payload: { ref_id: live.id } }] };
    }));
  await result.afterCommit(db);
  return true;
}
