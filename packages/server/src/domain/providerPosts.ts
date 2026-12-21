import { canonicalRepositoryIdentity, fingerprintJson } from '@bridge/shared';
import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import type { Db } from '../db';
import { providerPosts, repositoryBindings, teamIntegrations, teams, workExternalRefs, workItems } from '../db/schema';
import type { Env } from '../env';
import { commentOnAdoPull, matchesAdoPull, parseAdoLocator } from '../lib/azureDevops';
import { commentOnIssue, matchesGithubPull, normalizeRepo } from '../lib/github';
import { getLinearIssue, parseLinearIssueRef, postLinearComment } from '../lib/linear';
import { effectiveLimits } from '../lib/entitlements';
import { teamForUser } from './access';
import { deliveryStamps } from './deliveryStamp';
import { integrationFor } from './integrations';
import { linearConnection } from './linearSync';
import { humanPrincipal } from './workTypes';

type Target = {
  id: string; provider: string; connection: string; name: string; remoteId: string;
  repository?: string; connectionVersion: number;
};

export async function providerTargets(db: Db, teamId: string, projectId: string, workId: string) {
  const targets: Target[] = [];
  const repos = await db.select({ binding: repositoryBindings, updatedAt: teamIntegrations.updatedAt })
    .from(repositoryBindings).innerJoin(teamIntegrations, and(eq(repositoryBindings.connectionId, teamIntegrations.id),
      eq(teamIntegrations.teamId, teamId), eq(teamIntegrations.provider, repositoryBindings.provider)))
    .where(and(eq(repositoryBindings.projectId, projectId), eq(repositoryBindings.teamId, teamId), isNotNull(repositoryBindings.verifiedAt)));
  for (const { binding: b, updatedAt } of repos) {
    const repo = b.provider === 'github' ? normalizeRepo(b.fullName) : undefined;
    const ado = b.provider === 'azure-devops' ? parseAdoLocator(b.fullName) : undefined;
    const repository = repo ? 'github.com/' + repo.toLowerCase() : ado ?
      canonicalRepositoryIdentity(`https://dev.azure.com/${ado.organization}/${ado.project}/_git/${ado.repo}`) : null;
    if (repository) targets.push({ id: b.id, provider: b.provider, connection: b.connectionId, name: b.fullName,
      remoteId: b.repositoryId, repository, connectionVersion: updatedAt.getTime() });
  }
  const [linear] = await db.select({ ref: workExternalRefs, updatedAt: teamIntegrations.updatedAt }).from(workExternalRefs)
    .innerJoin(teamIntegrations, and(eq(teamIntegrations.id, workExternalRefs.connectionId), eq(teamIntegrations.teamId, teamId),
      eq(teamIntegrations.provider, 'linear')))
    .where(and(eq(workExternalRefs.workId, workId), eq(workExternalRefs.projectId, projectId), eq(workExternalRefs.teamId, teamId),
      eq(workExternalRefs.provider, 'linear'), isNull(workExternalRefs.detachedAt)));
  if (linear?.ref.connectionId && linear.ref.remoteUrl) {
    const parsed = parseLinearIssueRef(linear.ref.remoteUrl);
    if (parsed?.urlKey === linear.ref.connectionLocator) targets.push({ provider: 'linear', id: linear.ref.id,
      name: parsed.urlKey + '/' + parsed.identifier, connection: linear.ref.connectionId,
      remoteId: linear.ref.remoteId, connectionVersion: linear.updatedAt.getTime() });
  }
  const recent = await db.select({ provider: providerPosts.provider, status: providerPosts.status,
    target: providerPosts.target, at: providerPosts.createdAt }).from(providerPosts)
    .where(eq(providerPosts.workId, workId)).orderBy(desc(providerPosts.createdAt)).limit(5);
  return { targets, recent };
}

export function statusComment(key: string, revision: number, state: string) {
  const text = `STMA · ${key} · revision ${revision} · ${state.replaceAll('_', ' ')}`;
  return { body: text, digest: fingerprintJson(text) };
}

export async function sendProviderPost(db: Db, env: Env, userId: string, projectId: string, workId: string, input: {
  version: string; digest: string; targetId: string; connectionVersion: string; number: string; confirmed: boolean;
}) {
  if (!input.confirmed) return 'confirmation_required';
  const [work] = await db.select().from(workItems).where(and(eq(workItems.id, workId), eq(workItems.projectId, projectId)));
  if (!work || work.archivedAt || String(work.version) !== input.version) return 'stale_work';
  const [team] = await db.select({ slug: teams.slug }).from(teams).where(eq(teams.id, work.teamId));
  const owner = team && await teamForUser(db, userId, team.slug);
  if (!owner || owner.role !== 'owner' || (await effectiveLimits(db, owner.team, env.hosted)).readOnly) return 'not_authorized';
  const targets = await providerTargets(db, work.teamId, projectId, workId);
  const target = targets.targets.find((row) => row.id === input.targetId && String(row.connectionVersion) === input.connectionVersion);
  if (!target) return 'target_changed';
  const status = statusComment(work.displayKey, work.specRevision, work.state);
  const stamp = (await deliveryStamps(db, humanPrincipal(userId), projectId, workId))
    .find((stamp) => stamp.digest === input.digest && stamp.workVersion === input.version);
  const text = stamp?.body ?? (input.digest === status.digest && target.provider === 'linear' ? status.body : undefined);
  if (!text) return 'stale_preview';
  let send: () => Promise<boolean>;
  const number = Number(input.number);
  if (target.provider === 'linear') {
    const conn = await linearConnection(db, work.teamId);
    if (conn?.id !== target.connection) return 'target_changed';
    const issue = await getLinearIssue(env, conn.config, target.remoteId);
    if (!issue.ok || issue.value.id !== target.remoteId || target.name !== conn.config.urlKey + '/' + issue.value.identifier) return 'issue_changed';
    send = () => postLinearComment(env, conn.config, target.remoteId, text);
  } else {
    if (!stamp || stamp.repository !== target.repository || !/^[1-9]\d{0,8}$/.test(input.number)) return 'invalid_pull_request';
    const provider = target.provider === 'github' ? 'github' : 'azure-devops';
    const conn = await integrationFor(db, work.teamId, provider, target.name, projectId);
    if (conn?.id !== target.connection) return 'target_changed';
    if (provider === 'github') {
      const repo = normalizeRepo(conn.repo);
      if (!repo) return 'unverified_repository';
      const config = { repo, token: conn.token };
      if (!await matchesGithubPull(env, config, target.remoteId, number, stamp.sha)) return 'unverified_head';
      send = async () => (await commentOnIssue(env, config, number, text)).ok;
    } else {
      const ado = parseAdoLocator(conn.repo);
      if (!ado) return 'unverified_repository';
      const config = { ...ado, token: conn.token };
      if (!await matchesAdoPull(env, config, target.remoteId, number, stamp.sha)) return 'unverified_head';
      send = () => commentOnAdoPull(env, config, target.remoteId, number, text);
    }
  }
  // Reserve before any remote write. An ambiguous timeout stays visible and
  // cannot trigger a second post when a browser retries the same approval.
  const reserved = await db.transaction(async (transaction) => {
    const tx = transaction as unknown as Db;
    const [locked] = await tx.select().from(workItems).where(eq(workItems.id, workId)).for('update');
    if (!locked || locked.version !== work.version || locked.evidenceEpoch !== work.evidenceEpoch) return;
    const viewer = await teamForUser(tx, userId, team.slug);
    if (viewer?.team.id !== work.teamId || viewer.role !== 'owner') return;
    if (stamp && !(await deliveryStamps(tx, humanPrincipal(userId), projectId, workId)).some((entry) => entry.digest === stamp.digest)) return;
    const active = await providerTargets(tx, work.teamId, projectId, workId);
    if (!active.targets.some((candidate) => fingerprintJson(candidate) === fingerprintJson(target))) return;
    const [post] = await tx.insert(providerPosts).values({ actorId: userId, workId, connectionId: target.connection,
      provider: target.provider, target: target.name + (target.repository ? '#' + number : ''), digest: input.digest })
      .onConflictDoNothing().returning();
    return post;
  });
  if (!reserved) return 'already_reserved_or_stale';
  const ok = await send().catch(() => false);
  await db.update(providerPosts).set({ status: ok ? 'sent' : 'unconfirmed' }).where(eq(providerPosts.id, reserved.id));
  return ok ? 'sent' : 'unconfirmed';
}
