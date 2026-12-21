import { canonicalRepositoryIdentity, workArtifactSchema } from '@bridge/shared';
import { and, desc, eq, gt, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import type { Db } from '../db';
import { agentInstallations, memberships, projects, tokens, users, workDeliveries, workEvents, workPeerReviews } from '../db/schema';
import { takesWork } from './companions';
import { publishProjectEvent } from './projectEvents';
import { hasContractAuthority } from './workAccess';
import { humanPrincipal, type WorkItemRow } from './workTypes';

export async function deliveryFor(db: Db, work: WorkItemRow) {
  if (!work.currentDeliveryId) return;
  const [row] = await db.select({ delivery: workDeliveries, client: agentInstallations.clientType,
    author: agentInstallations.userId, repository: projects.repositoryIdentity })
    .from(workDeliveries).innerJoin(agentInstallations, and(
      eq(agentInstallations.id, workDeliveries.submittedById), eq(agentInstallations.userId, workDeliveries.submittedByUserId)))
    .innerJoin(projects, eq(projects.id, work.projectId))
    .where(and(eq(workDeliveries.workId, work.id), eq(workDeliveries.id, work.currentDeliveryId),
      eq(workDeliveries.specRevision, work.specRevision), eq(workDeliveries.submittedByKind, 'agent')));
  if (!row?.repository || !['claude-code', 'codex'].includes(row.client)) return;
  const repository = canonicalRepositoryIdentity(row.repository);
  const heads = new Set<string>();
  const comparisons = new Map<string, { base_sha: string; changed_files: number }>();
  for (const raw of Array.isArray(row.delivery.artifacts) ? row.delivery.artifacts : []) {
    const parsed = workArtifactSchema.safeParse(raw);
    if (parsed.success && parsed.data.kind === 'code' && canonicalRepositoryIdentity(parsed.data.repository_identity) === repository) {
      const { commit_sha, integrity } = parsed.data;
      heads.add(commit_sha);
      if (integrity && integrity.head_sha === commit_sha &&
          canonicalRepositoryIdentity(integrity.repository_identity) === repository)
        comparisons.set(commit_sha, { base_sha: integrity.base_sha, changed_files: integrity.total_paths });
    }
  }
  return { repository, heads: [...heads], comparisons, author: row.author, target: row.client === 'codex' ? 'claude-code' : 'codex' };
}

/**
 * Automatic routing requires a named, active installation scoped to this
 * project. A personal or workspace connection can be picked for one review
 * only. A setup token cannot receive the packet until it is activated.
 */
export async function eligibleReviewers(db: Db, work: WorkItemRow, named?: string) {
  return db.select({ installationId: agentInstallations.id, ownerId: agentInstallations.userId,
    owner: users.username, name: agentInstallations.name, client: agentInstallations.clientType,
    scope: tokens.scope, joined: memberships.createdAt })
    .from(agentInstallations).innerJoin(users, eq(users.id, agentInstallations.userId))
    .innerJoin(memberships, and(eq(memberships.teamId, work.teamId), eq(memberships.userId, users.id)))
    .innerJoin(tokens, and(eq(tokens.id, agentInstallations.tokenId), eq(tokens.userId, users.id)))
    .where(and(takesWork, isNull(agentInstallations.revokedAt), isNull(tokens.revokedAt),
      or(isNull(tokens.expiresAt), gt(tokens.expiresAt, new Date())),
      or(isNull(tokens.setupExpiresAt), isNotNull(tokens.activatedAt)),
      eq(tokens.accessMode, 'standard'), inArray(agentInstallations.clientType, ['codex', 'claude-code']),
      named ? eq(agentInstallations.id, named) : undefined,
      or(eq(tokens.scope, 'personal'), and(eq(tokens.teamId, work.teamId),
        or(eq(tokens.scope, 'team'), and(eq(tokens.scope, 'project'), eq(tokens.projectId, work.projectId)))))))
    .orderBy(desc(agentInstallations.lastSeenAt), agentInstallations.id).limit(200);
}

// Work events are durable, ordered under the same lock as the submission.
// The latest human choice expires on revision change, loss of authority or
// rejoining the team. A deleted or renamed installation is never substituted.
export async function reviewRoute(db: Db, work: WorkItemRow) {
  const [event] = await db.select({ payload: workEvents.payload, by: workEvents.actorUserId, at: workEvents.createdAt })
    .from(workEvents).where(and(eq(workEvents.workId, work.id), eq(workEvents.projectId, work.projectId),
      eq(workEvents.type, 'peer_review_routing'), eq(workEvents.actorKind, 'human')))
    .orderBy(desc(workEvents.projectSeq)).limit(1);
  const choice = event?.payload as { spec_revision: number; reviewer_id?: string; owner_id?: string; client?: string } | undefined;
  if (choice?.spec_revision !== work.specRevision || !choice.reviewer_id || !event?.by) return;
  const [authorizer] = await db.select().from(memberships)
    .where(and(eq(memberships.teamId, work.teamId), eq(memberships.userId, event.by)));
  const invalid = { status: 'unavailable' as const };
  if (!authorizer || authorizer.createdAt > event.at ||
      !hasContractAuthority(humanPrincipal(event.by), { role: authorizer.role === 'owner' ? 'owner' : 'member' }, work)) return invalid;
  const [agent] = await eligibleReviewers(db, work, choice.reviewer_id);
  if (!agent || agent.joined > event.at || agent.scope !== 'project' ||
      agent.ownerId !== choice.owner_id || agent.client !== choice.client) return invalid;
  return { status: 'active' as const, agent, by: event.by };
}

export async function routeSubmittedReview(tx: Db, work: WorkItemRow, deliveryId: string) {
  const route = await reviewRoute(tx, work);
  if (!route) return;
  if (route.status !== 'active') return { status: 'unavailable' as const };
  const code = await deliveryFor(tx, { ...work, currentDeliveryId: deliveryId });
  const { agent } = route;
  if (!code?.heads.length || code.target !== agent.client || code.author === agent.ownerId)
    return { status: 'no_match' as const };
  const rows = await tx.insert(workPeerReviews).values(code.heads.map((commitSha) => ({
    workId: work.id, deliveryId, specRevision: work.specRevision, commitSha, repository: code.repository,
    reviewerId: agent.installationId, reviewerUserId: agent.ownerId, reviewerClient: agent.client, requestedBy: route.by,
  }))).onConflictDoNothing().returning({ id: workPeerReviews.id });
  if (rows.length) await publishProjectEvent(tx, work.projectId, 'review.requested', work.id,
    { userId: agent.ownerId, installationId: agent.installationId });
  return { status: 'queued' as const, packets: rows.length };
}
