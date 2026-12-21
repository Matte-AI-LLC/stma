import {
  ACTIVE_AGENT_RUN_STATUSES,
  areAttemptSiblings,
  detectClaimConflicts,
  isReadOverlap,
  type ConflictClaim,
} from '@bridge/shared';
import { and, eq, gt, inArray } from 'drizzle-orm';
import type { Db } from '../db';
import { agentInstallations, agentRuns, memberships, users, workClaims } from '../db/schema';

export interface BoardSignal {
  claims: number;
  overlap?: 'write' | 'read';
}

/** After listWork has authorized this project. Compare each linked run against
 * the whole project's current ground, including runs with no Work link. The
 * claim detector is pure: looking at the board never records a conflict. */
export async function boardSignals(db: Db, projectId: string, linkedRuns: string[]) {
  const signals = new Map<string, BoardSignal>();
  if (!linkedRuns.length) return signals;
  const rows = await db.select({
    runId: agentRuns.id,
    ownerId: agentInstallations.userId,
    owner: users.username,
    agentName: agentInstallations.name,
    taskKey: agentRuns.taskKey,
    attemptGroup: agentRuns.attemptGroup,
    worktree: agentRuns.worktree,
    resourceType: workClaims.resourceType,
    resourceKey: workClaims.resourceKey,
    access: workClaims.access,
    operation: workClaims.operation,
  }).from(workClaims)
    .innerJoin(agentRuns, eq(agentRuns.id, workClaims.runId))
    .innerJoin(agentInstallations, eq(agentInstallations.id, agentRuns.installationId))
    .innerJoin(users, eq(users.id, agentInstallations.userId))
    // Like conflictsForRun, ignore any remaining lease held by a former member.
    .innerJoin(memberships, and(eq(memberships.teamId, agentRuns.teamId), eq(memberships.userId, agentInstallations.userId)))
    .where(and(
      eq(agentRuns.projectId, projectId),
      inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES]),
      gt(workClaims.leaseExpiresAt, new Date()),
    ));
  // A path both planned and observed is one claim for this count.
  const claims = [...new Map(rows.map((r) => [
    JSON.stringify([r.runId, r.resourceType, r.resourceKey, r.access]),
    { ...r, operation: r.operation ?? undefined, resourceType: r.resourceType as ConflictClaim['resourceType'], access: r.access as ConflictClaim['access'] },
  ])).values()];
  for (const id of new Set(linkedRuns)) {
    const own = claims.filter((claim) => claim.runId === id);
    if (!own.length) continue;
    const others = claims.filter((claim) => claim.runId !== id && !areAttemptSiblings(own[0]!, claim));
    const conflicts = detectClaimConflicts(own, others);
    signals.set(id, {
      claims: own.length,
      overlap: conflicts.some((c) => !isReadOverlap(c)) ? 'write' : conflicts.length ? 'read' : undefined,
    });
  }
  return signals;
}
