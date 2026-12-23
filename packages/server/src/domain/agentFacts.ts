import { canonicalRepositoryIdentity, snapshotSchema } from '@bridge/shared';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { providerObservations as observations, repositoryBindings as bindings, snapshots } from '../db/schema';
import { authorizeSecurity } from '../lib/securityHooks';
import { bindingRepositoryIdentities } from './workEvidence';
import { workAccess } from './workAccess';
import type { WorkPrincipal } from './workTypes';

const freshness = z.number().int().min(1).max(1440).optional();
export const ciQuery = z.strictObject({
  kind: z.literal('ci'), provider: z.enum(['github', 'azure-devops']),
  repository_identity: z.string().trim().min(1).max(500),
  commit_sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),
  check: z.string().trim().min(1).max(200), max_age_minutes: freshness,
});
export const factQuery = z.discriminatedUnion('kind', [ciQuery, z.strictObject({
  kind: z.literal('environment'), max_age_minutes: freshness,
})]);
export type FactQuery = z.infer<typeof factQuery>;
type Scope = { teamId: string; projectId: string };

/** Select only observations made through a currently verified binding in
 * the same project. Resolve attempt order before time order. A tied result,
 * two definitions with one name, or a truncated scan cannot answer. */
export async function currentCheck(db: Db, scope: Scope, query: z.infer<typeof ciQuery>, now = Date.now()) {
  const sha = query.commit_sha.toLowerCase();
  const repository = canonicalRepositoryIdentity(query.repository_identity);
  const rows = await db.select({ fact: observations, fullName: bindings.fullName })
    .from(observations).innerJoin(bindings, eq(observations.bindingId, bindings.id))
    .where(and(eq(bindings.teamId, scope.teamId), eq(bindings.projectId, scope.projectId),
      eq(observations.projectId, scope.projectId), eq(bindings.provider, query.provider),
      isNotNull(bindings.verifiedAt), eq(observations.kind, 'workflow'), eq(observations.commitSha, sha)))
    .orderBy(desc(observations.attempt), desc(observations.observedAt)).limit(201);
  if (rows.length > 200) return;
  const matching = rows.filter(r => bindingRepositoryIdentities(query.provider, r.fullName).includes(repository));
  const named = matching.filter(({ fact }) => fact.subjectName === query.check);
  if (!named.length || new Set(named.map(({ fact }) =>
    JSON.stringify([fact.bindingId, fact.subjectDefinition, fact.subjectDefinition ? null : fact.subjectId]))).size !== 1) return;
  const { bindingId, subjectDefinition, subjectId } = named[0]!.fact;
  const runs = new Set(named.map(r => r.fact.subjectId));
  const highest = new Map<string, number>();
  const heads = matching.filter(({ fact }) => {
    if (fact.bindingId !== bindingId || !(runs.has(fact.subjectId) ||
        (subjectDefinition && fact.subjectDefinition === subjectDefinition))) return false;
    if (!highest.has(fact.subjectId)) highest.set(fact.subjectId, fact.attempt);
    return highest.get(fact.subjectId) === fact.attempt;
  }).map(r => r.fact).sort((a, b) => b.observedAt.getTime() - a.observedAt.getTime());
  const top = heads[0];
  if (!top || !['success', 'failure'].includes(top.state) || top.subjectName !== query.check ||
      (!subjectDefinition && top.subjectId !== subjectId) || top.subjectDefinition !== subjectDefinition) return;
  const at = top.observedAt.getTime();
  if (at > now || now - at > (query.max_age_minutes ?? 60) * 60_000 ||
    heads.some(f => f.observedAt.getTime() === at && (f.state !== top.state || f.subjectName !== top.subjectName ||
      f.subjectDefinition !== top.subjectDefinition || f.subjectId !== top.subjectId))) return;
  return { source: 'provider_observed' as const, provider: query.provider, repository_identity: repository,
    commit_sha: sha, check: query.check, state: top.state, observation_id: top.id, observed_at: top.observedAt,
    run: top.subjectId, definition: top.subjectDefinition, attempt: top.attempt,
    meaning: 'This exact workflow only. Other checks and human acceptance are separate.' };
}

export async function lookupFact(db: Db, scope: Scope, actor: WorkPrincipal, query: FactQuery,
  target: { installationId: string; ownerId: string }) {
  if (!(await workAccess(db, actor, scope.teamId, scope.projectId))) return;
  if (query.kind === 'ci') {
    if (await authorizeSecurity(db, 'tool', { tool: 'get_evidence', team_id: scope.teamId, project_id: scope.projectId })) return;
    return currentCheck(db, scope, query);
  }
  if (await authorizeSecurity(db, 'tool', { tool: 'get_snapshot', team_id: scope.teamId, project_id: scope.projectId })) return;
  const [row] = await db.select().from(snapshots).where(and(eq(snapshots.teamId, scope.teamId),
    eq(snapshots.projectId, scope.projectId), eq(snapshots.userId, target.ownerId), eq(snapshots.deviceId, target.installationId)))
    .orderBy(desc(snapshots.createdAt)).limit(1);
  if (!row) return;
  const parsed = snapshotSchema.safeParse(row.data);
  if (!parsed.success) return;
  // No shell, path, variable names or values. Device data is self-reported.
  const { os, runtimes, collectedAt } = parsed.data;
  const measured = collectedAt ? Date.parse(collectedAt) : row.createdAt.getTime();
  const age = Date.now() - Math.min(measured, row.createdAt.getTime());
  if (!Number.isFinite(measured) || measured > Date.now() || age < 0 || age > (query.max_age_minutes ?? 60) * 60_000) return;
  const versions = Object.fromEntries(Object.entries(runtimes).filter(([name, v]) =>
    ['node', 'python', 'java', 'go', 'rustc', 'dotnet'].includes(name) && /^v?\d+(?:\.\d+){0,3}$/.test(v)));
  if (!/^[a-z0-9_-]{1,25}$/i.test(os.platform) || !/^[a-z0-9_-]{1,25}$/i.test(os.arch)) return;
  return { source: 'agent_reported' as const, snapshot_id: row.id, received_at: row.createdAt,
    collected_at: collectedAt ?? null, age_minutes: Math.floor(age / 60000), platform: os.platform, arch: os.arch,
    runtimes: versions, meaning: 'Most recent matching snapshot. Current machine state has not been verified.' };
}
