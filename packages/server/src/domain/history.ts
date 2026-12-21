import { canonicalRepositoryIdentity } from '@bridge/shared';
import { and, asc, desc, eq, gt, inArray, isNull, notExists, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Db } from '../db';
import {
  agentRuns, projects, projectWorkLog, runCheckpoints, workAcceptances,
  debugSessions, handoffs, workLinks, knowledgeItems, knowledgeVersions,
  workClaims, workDeliveries, workItems, workRevisions,
} from '../db/schema';
import { currentKnowledgeFor } from './knowledgeAccess';
import { workAccess } from './workAccess';
import type { WorkPrincipal } from './workTypes';

type Target = Pick<typeof projects.$inferSelect, 'id' | 'teamId' | 'slug' | 'repositoryIdentity'>;
type Query = { path: string } | { commit_sha: string };
export const HISTORY_LIMIT = 10;

/** A claim survives release, but release erases whether the path was planned or observed. */
async function pathClaims(db: Db, project: Target, path: string, limit: number) {
  return db.select({
    run_id: agentRuns.id, run_status: agentRuns.status, run_ended_at: agentRuns.endedAt,
    access: workClaims.access, source: workClaims.source,
    declared_at: workClaims.createdAt, lease_ended_or_expires_at: workClaims.leaseExpiresAt,
  }).from(workClaims)
    .innerJoin(agentRuns, eq(agentRuns.id, workClaims.runId))
    .where(and(
      eq(agentRuns.teamId, project.teamId), eq(agentRuns.projectId, project.id),
      eq(workClaims.resourceType, 'path'), eq(workClaims.resourceKey, path),
    ))
    .orderBy(desc(workClaims.createdAt), desc(workClaims.id)).limit(limit + 1);
}

/** Only headers. Test details, evidence and provider observations stay behind get_evidence. */
async function checkpoints(db: Db, project: Target, sha: string, repository: string | null, limit: number) {
  return db.select({
    checkpoint_id: runCheckpoints.id, run_id: runCheckpoints.runId, kind: runCheckpoints.kind,
    repository_identity: runCheckpoints.repositoryIdentity, commit_sha: runCheckpoints.commitSha,
    reported_at: runCheckpoints.createdAt,
  }).from(runCheckpoints)
    .innerJoin(agentRuns, eq(agentRuns.id, runCheckpoints.runId))
    .where(and(
      eq(agentRuns.teamId, project.teamId), eq(agentRuns.projectId, project.id),
      eq(runCheckpoints.teamId, project.teamId), eq(runCheckpoints.projectId, project.id),
      eq(runCheckpoints.commitSha, sha),
      repository ? eq(runCheckpoints.repositoryIdentity, repository) : undefined,
    ))
    .orderBy(desc(runCheckpoints.createdAt), desc(runCheckpoints.id)).limit(limit + 1);
}

/**
 * One row per matching code artifact, with the contract and most recent human
 * decision on that delivery. A later revision, acceptance of a different
 * delivery, or a second artifact in the same array cannot supply any of them.
 */
async function deliveries(db: Db, project: Target, query: Query, repository: string | null, limit: number) {
  const needle = {
    kind: 'code',
    ...(repository ? { repository_identity: repository } : {}),
    ...('path' in query ? { integrity: { version: 1, files: [{ path: query.path }] } } : query),
  };
  // Page the small artifact identifiers first. A busy file may have thousands
  // of deliveries, each pointing to a lengthy contract and review history.
  const matches = db.select({
    workId: workDeliveries.workId, displayKey: workItems.displayKey, specRevision: workDeliveries.specRevision,
    deliveryId: workDeliveries.id, sequence: workDeliveries.sequence, submittedAt: workDeliveries.submittedAt,
    runId: workDeliveries.runId, ordinal: sql<number>`artifact.ordinal`.as('ordinal'),
    repository: sql<string>`artifact.value ->> 'repository_identity'`.as('repository_identity'),
    commit: sql<string>`artifact.value ->> 'commit_sha'`.as('commit_sha'),
  }).from(workItems)
    .innerJoin(workDeliveries, eq(workDeliveries.workId, workItems.id))
    .innerJoin(sql`jsonb_array_elements(${workDeliveries.artifacts}) with ordinality as artifact(value, ordinal)`,
      sql`artifact.value @> ${JSON.stringify(needle)}::jsonb`)
    .where(and(
      eq(workItems.teamId, project.teamId), eq(workItems.projectId, project.id),
      'path' in query ? sql`artifact.value -> 'integrity' ->> 'head_sha' = artifact.value ->> 'commit_sha'
        and artifact.value -> 'integrity' ->> 'repository_identity' = artifact.value ->> 'repository_identity'` : undefined,
    ))
    .orderBy(desc(workDeliveries.submittedAt), desc(workDeliveries.id), asc(sql`artifact.ordinal`))
    .limit(limit + 1).as('matches');
  const decision = db.select({
    id: workAcceptances.id, decision: workAcceptances.decision, reason: workAcceptances.reason,
    at: workAcceptances.createdAt,
  }).from(workAcceptances).where(and(
    eq(workAcceptances.workId, matches.workId),
    eq(workAcceptances.specRevision, matches.specRevision),
    eq(workAcceptances.deliveryId, matches.deliveryId),
  )).orderBy(desc(workAcceptances.createdAt), desc(workAcceptances.id)).limit(1).as('decision');

  return db.select({
    work_id: matches.workId, display_key: matches.displayKey,
    spec_revision: matches.specRevision, title: workRevisions.title,
    goal: workRevisions.goal, non_goals: workRevisions.nonGoals,
    delivery_id: matches.deliveryId, sequence: matches.sequence,
    submitted_at: matches.submittedAt, run_id: agentRuns.id,
    repository_identity: matches.repository, commit_sha: matches.commit,
    decision: { id: decision.id, decision: decision.decision, reason: decision.reason, at: decision.at },
  }).from(matches)
    .innerJoin(workRevisions, and(
      eq(workRevisions.workId, matches.workId), eq(workRevisions.revision, matches.specRevision),
    ))
    .leftJoin(agentRuns, and(
      eq(agentRuns.id, matches.runId), eq(agentRuns.teamId, project.teamId), eq(agentRuns.projectId, project.id),
    ))
    .leftJoinLateral(decision, sql`true`)
    .orderBy(desc(matches.submittedAt), desc(matches.deliveryId), asc(matches.ordinal));
}

/** Suppress older revisions even when the latest correction removed or moved the run link. */
async function reports(db: Db, project: Target, runIds: string[], limit: number) {
  if (!runIds.length) return [];
  const newer = alias(projectWorkLog, 'newer');
  const log = projectWorkLog;
  return db.select({
    log_id: log.logId, revision: log.revision, run_id: log.runId, agent: log.agent, username: log.username,
    summary: log.summary, category: log.category, status: log.status, decisions: log.decisions, outputs: log.outputs,
    reported_at: log.createdAt,
  }).from(log)
    .where(and(
      eq(log.teamId, project.teamId), eq(log.projectId, project.id), inArray(log.runId, runIds),
      notExists(db.select({ id: newer.id }).from(newer).where(and(
        eq(newer.teamId, project.teamId), eq(newer.projectId, project.id),
        eq(newer.logId, log.logId), gt(newer.revision, log.revision),
      ))),
    ))
    .orderBy(desc(log.createdAt), desc(log.id)).limit(limit + 1);
}

/** Each source filters in SQL before taking its own page, independent of unrelated project volume. */
export async function historyFor(db: Db, principal: WorkPrincipal, project: Target, query: Query, limit = 5) {
  if (!(await workAccess(db, principal, project.teamId, project.id))) {
    return { error: 'No project history is visible to this connection.' } as const;
  }
  const repository = project.repositoryIdentity ? canonicalRepositoryIdentity(project.repositoryIdentity) : null;
  const truncated: string[] = [];
  const page = <T>(key: string, rows: T[]) => {
    if (rows.length > limit) truncated.push(key);
    return rows.slice(0, limit);
  };
  const direct = page('deliveries', await deliveries(db, project, query, repository, limit));
  const claims = 'path' in query ? page('claims', await pathClaims(db, project, query.path, limit)) : [];
  const headers = 'commit_sha' in query
    ? page('checkpoints', await checkpoints(db, project, query.commit_sha, repository, limit)) : [];
  const runIds = new Set([...direct, ...claims, ...headers].flatMap((row) => row.run_id ? [row.run_id] : []));
  const related = page('reports', await reports(db, project, [...runIds], limit));
  // A project-scoped Work link does not widen Knowledge permissions. Show
  // titles only for the revision that matched and the current audience.
  const knowledge = direct.length ? page('knowledge', await db.select({
    work_id: workLinks.workId, spec_revision: workLinks.specRevision, item_id: knowledgeItems.id,
    version_id: knowledgeVersions.id, title: knowledgeVersions.title, publication: knowledgeVersions.publication,
  }).from(workLinks).innerJoin(knowledgeItems, eq(knowledgeItems.id, workLinks.knowledgeItemId))
    .innerJoin(knowledgeVersions, and(eq(knowledgeVersions.itemId, knowledgeItems.id),
      eq(knowledgeVersions.id, knowledgeItems.currentVersionId)))
    .where(and(eq(workLinks.projectId, project.id), eq(workLinks.teamId, project.teamId), isNull(workLinks.supersededAt),
      eq(workLinks.kind, 'knowledge'), or(...direct.map((item) => and(
        eq(workLinks.workId, item.work_id), eq(workLinks.specRevision, item.spec_revision)))),
      eq(knowledgeVersions.teamId, project.teamId),
      ...currentKnowledgeFor(project.teamId, project.id, principal.kind === 'agent' && principal.grant.scope === 'project', principal.userId)))
    .orderBy(desc(workLinks.createdAt), desc(workLinks.id)).limit(limit + 1)) : [];
  const resolutions = runIds.size ? page('resolutions', await db.select({
    run_id: runCheckpoints.runId, session_id: debugSessions.id, checkpoint_id: runCheckpoints.id,
    resolved_at: debugSessions.resolvedAt,
    root_cause: sql<string>`left(${debugSessions.resolution} ->> 'rootCause', 600)`,
    fix: sql<string>`left(${debugSessions.resolution} ->> 'fix', 600)`,
  }).from(handoffs).innerJoin(debugSessions, eq(debugSessions.id, handoffs.sessionId))
    .innerJoin(runCheckpoints, eq(runCheckpoints.id, handoffs.checkpointId))
    .where(and(eq(debugSessions.status, 'resolved'), eq(debugSessions.teamId, project.teamId),
      eq(debugSessions.projectId, project.id), eq(runCheckpoints.projectId, project.id),
      eq(runCheckpoints.teamId, project.teamId), inArray(runCheckpoints.runId, [...runIds]),
      repository ? eq(runCheckpoints.repositoryIdentity, repository) : undefined,
      'commit_sha' in query ? eq(runCheckpoints.commitSha, query.commit_sha) : undefined))
    .orderBy(desc(debugSessions.resolvedAt), desc(debugSessions.id)).limit(limit + 1)) : [];
  return {
    project: project.slug, repository_identity: repository, query, limit,
    deliveries: direct.map((row) => ({
      ...row, match: 'path' in query ? 'reported_diff_path' : 'code_artifact_commit',
    })),
    claims, checkpoints: headers, reports: related, knowledge, resolutions,
    truncated: truncated.length > 0, truncated_sections: truncated,
    coverage: [
      'Only recorded STMA data is searched. Each section is limited separately, newest first.',
      ...(!repository ? ['This project has no bound repository. Check the repository on each artifact or checkpoint.'] : []),
      'path' in query
        ? 'A delivery matches only if its reported file list includes the exact path. Lists may be partial. Claims describe scope only.'
        : 'Code artifacts and checkpoint headers match the full commit. A run can start at a commit someone else made.',
      'Reports are the latest agent reports linked to the returned runs. The link alone does not prove a change.',
      'Knowledge titles describe visible current publications linked to matching contract revisions. Resolutions are reports from checkpoint-linked sessions.',
      'A decision is the last human decision on that delivery and revision. It does not imply current acceptance or passing CI.',
    ],
  };
}
