import {
  ACTIVE_AGENT_RUN_STATUSES, areAttemptSiblings, pathClaimsOverlap, type WorkArtifact, type WorkScope,
} from '@bridge/shared';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne } from 'drizzle-orm';
import type { Db } from '../db';
import {
  agentInstallations, agentRuns, handoffs, workClaims, workCriteria, workDeliveries, workEvidence,
  workItems, workLinks, workRevisions,
} from '../db/schema';
import { OPEN_HANDOFF_STATES } from '../domain/workAccess';
import { blockingState } from '../domain/workGraph';
import { changeReports } from '../domain/changeReports';

type Job = { key: string; title: string; scope: WorkScope | null; hold?: string };
type Ground = { resourceType: string; resourceKey: string };
type Plan = { waves: Job[][]; held: { job: Job; reason: string }[]; incomplete: boolean };
const jobsLimit = 120;
const claimsLimit = 500;
const areas = (scope: WorkScope): Ground[] => [
  ...(scope.paths ?? []).map((resourceKey) => ({ resourceType: 'path', resourceKey })),
  ...(scope.contracts ?? []).map((resourceKey) => ({ resourceType: 'contract', resourceKey })),
  ...(scope.components ?? []).map((resourceKey) => ({ resourceType: 'component', resourceKey })),
];

/** First-fit in stable priority order. Later waves are suggestions to recompute
 * after earlier jobs finish. A missing scope or exhausted bound never wins. */
export function planWaves(jobs: Job[], live: Ground[]): Plan {
  const result: Plan = { waves: [], held: [], incomplete: jobs.length > jobsLimit || live.length > claimsLimit };
  if (live.length > claimsLimit) return result;
  const occupied: Ground[][] = [];
  let budget = 60_000;
  function overlaps(left: Ground[], right: Ground[]) {
    for (const a of left) for (const b of right) {
      if (a.resourceType !== b.resourceType) continue;
      if (--budget < 0) return true;
      if (a.resourceType === 'path') {
        if (/[*?\[]/.test(a.resourceKey + b.resourceKey)) {
          const stars = (a.resourceKey + b.resourceKey).split('**/').length - 1;
          budget -= 2 ** Math.min(stars, 16) * Math.ceil((a.resourceKey.length + 1) * (b.resourceKey.length + 1) / 100);
          if (budget < 0) return true;
        }
        if (pathClaimsOverlap(a.resourceKey, b.resourceKey)) return true;
      } else if (a.resourceKey.toLowerCase() === b.resourceKey.toLowerCase()) return true;
    }
    return false;
  }
  for (const job of jobs.slice(0, jobsLimit)) {
    const scope = job.scope;
    const claims = scope ? areas(scope) : [];
    let held = job.hold;
    if (!held && !scope?.paths?.length) held = 'Define file scope';
    if (!held && overlaps(claims, live)) held = 'Active claim';
    let index = 0;
    if (!held) while (index < occupied.length && overlaps(claims, occupied[index]!)) index++;
    if (budget < 0) {
      result.incomplete = true;
      break;
    }
    if (held) result.held.push({ job, reason: held });
    else {
      (occupied[index] ??= []).push(...claims);
      (result.waves[index] ??= []).push(job);
    }
  }
  return result;
}

/** Called only after listWork has authorized this exact project. Do not
 * derive availability from the current board page alone. */
export async function projectWaves(db: Db, projectId: string) {
  const ready = await db.select({ id: workItems.id, key: workItems.displayKey,
    title: workRevisions.title, scope: workRevisions.scope })
    .from(workItems).innerJoin(workRevisions, and(eq(workRevisions.workId, workItems.id),
      eq(workRevisions.revision, workItems.specRevision)))
    .where(and(eq(workItems.projectId, projectId), eq(workItems.state, 'ready'), isNull(workItems.archivedAt)))
    .orderBy(asc(workItems.priority), asc(workItems.number)).limit(jobsLimit + 1);
  if (!ready.length) return planWaves([], []);
  const ids = ready.map((row) => row.id);
  const blocked = await blockingState(db, ids);
  const assigned = await db.select({ id: workLinks.workId }).from(workLinks)
    .innerJoin(handoffs, eq(handoffs.id, workLinks.handoffId))
    .where(and(inArray(workLinks.workId, ids), isNull(workLinks.supersededAt),
      inArray(handoffs.state, [...OPEN_HANDOFF_STATES])));
  const linked = await db.select({ id: workLinks.workId }).from(workLinks)
    .innerJoin(agentRuns, eq(agentRuns.id, workLinks.runId))
    .where(and(inArray(workLinks.workId, ids), isNull(workLinks.supersededAt),
      inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES])));
  const busy = new Set([...assigned, ...linked].map((row) => row.id));
  const live = await db.select({ resourceType: workClaims.resourceType, resourceKey: workClaims.resourceKey })
    .from(workClaims).innerJoin(agentRuns, eq(agentRuns.id, workClaims.runId))
    .where(and(eq(agentRuns.projectId, projectId), ne(workClaims.source, 'released'),
      inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES]), gt(workClaims.leaseExpiresAt, new Date())))
    .limit(claimsLimit + 1);
  return planWaves(ready.map((row) => ({ key: row.key, title: row.title, scope: row.scope as WorkScope | null,
    hold: blocked.get(row.id)?.blocked ? 'Blocked' : busy.has(row.id) ? 'Already assigned' : undefined })), live);
}

/** Only sibling attempts under the same owner, Work item and pinned revision
 * qualify. Claims, personal worktree names and unrelated runs stay private. */
export async function compareAttempts(db: Db, projectId: string, workId: string, revision: number) {
  const runs = await db.select({
    runId: agentRuns.id, attemptGroup: agentRuns.attemptGroup, taskKey: agentRuns.taskKey,
    ownerId: agentInstallations.userId, agent: agentInstallations.name, worktree: agentRuns.worktree,
    status: agentRuns.status, cost: agentRuns.costCents, costSource: agentRuns.costSource,
  }).from(workLinks).innerJoin(agentRuns, eq(agentRuns.id, workLinks.runId))
    .innerJoin(agentInstallations, eq(agentInstallations.id, agentRuns.installationId))
    .where(and(eq(workLinks.workId, workId), eq(workLinks.specRevision, revision),
      eq(agentRuns.projectId, projectId), isNull(workLinks.supersededAt), isNotNull(agentRuns.attemptGroup)))
    .orderBy(desc(agentRuns.startedAt), desc(agentRuns.id)).limit(51);
  const siblings = runs.filter((r) => runs.some((other) => areAttemptSiblings(r, other)));
  if (!siblings.length) return { items: [], truncated: runs.length > 50 };
  const deliveries = await db.selectDistinctOn([workDeliveries.runId], {
    id: workDeliveries.id, runId: workDeliveries.runId, sequence: workDeliveries.sequence,
    artifacts: workDeliveries.artifacts, scope: workRevisions.scope,
  }).from(workDeliveries).innerJoin(workRevisions, and(eq(workRevisions.workId, workDeliveries.workId),
    eq(workRevisions.revision, workDeliveries.specRevision)))
    .where(and(eq(workDeliveries.workId, workId), eq(workDeliveries.specRevision, revision),
      inArray(workDeliveries.runId, siblings.map((r) => r.runId))))
    .orderBy(workDeliveries.runId, desc(workDeliveries.sequence));
  const criteria = await db.select({ id: workCriteria.criterionId }).from(workCriteria)
    .where(and(eq(workCriteria.workId, workId), eq(workCriteria.revision, revision))).orderBy(workCriteria.criterionId);
  const reports = deliveries.length ? await db.selectDistinctOn([workEvidence.deliveryId, workEvidence.criterionId], {
    delivery: workEvidence.deliveryId, criterion: workEvidence.criterionId, assertion: workEvidence.assertion,
  }).from(workEvidence).where(and(eq(workEvidence.workId, workId), eq(workEvidence.specRevision, revision),
    inArray(workEvidence.deliveryId, deliveries.map((d) => d.id)), isNull(workEvidence.withdrawnAt)))
    .orderBy(workEvidence.deliveryId, workEvidence.criterionId, desc(workEvidence.recordedAt), desc(workEvidence.id)) : [];
  const groups = new Map<string, number>();
  const items = siblings.slice(0, 50).map((run) => {
    const key = JSON.stringify([run.ownerId, run.attemptGroup!.trim()]);
    if (!groups.has(key)) groups.set(key, groups.size + 1);
    const delivery = deliveries.find((d) => d.runId === run.runId);
    const changes = delivery && changeReports(delivery.artifacts as WorkArtifact[], delivery.scope as WorkScope).change_reports;
    return { group: groups.get(key)!, runId: run.runId, agent: run.agent, status: run.status,
      cost: run.costSource === 'measured' ? run.cost : null, sequence: delivery?.sequence,
      changes: changes?.map((c) => ({ commit: c.head_sha, paths: c.total_paths, scanned: c.scanned,
        outside: c.scope_declared ? c.outside_scope.length : null, unknown: c.scope_unknown, flags: c.skips_added + c.assertions_removed + c.suppressions_added })),
      criteria: criteria.map(({ id }) => ({ id, report: reports.find((r) => r.delivery === delivery?.id && r.criterion === id)?.assertion })),
    };
  });
  return { items: items.sort((a,b) => a.group - b.group), truncated: runs.length > 50 };
}
export type AttemptComparison = Awaited<ReturnType<typeof compareAttempts>>;
export type WavePlan = ReturnType<typeof planWaves>;
