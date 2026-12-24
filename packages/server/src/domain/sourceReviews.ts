import type { KnowledgeKind } from '@bridge/shared';
import { alias } from 'drizzle-orm/pg-core';
import { and, desc, eq, gt, gte, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { agentQuestions as questions, debugSessions, knowledgeAudienceProjects as audiences, knowledgeItems as items,
  knowledgeVersions as versions, memberships, messages, projectWorkLog as logs, projects, responsePolicies as policy, sourceReviews as reviews, teams, users } from '../db/schema';
import { isCanonicalUuid } from '../lib/ids';
import { authorizeSecurity, criticalAudit, membershipUser } from '../lib/securityHooks';
import { activeConnection, questionState, type Question } from './agentQuestions';
import { answerContext } from './answerContext';
import { lockExecutionWorkspace } from './execution';
import { proposeKnowledge, publishKnowledge, type KnowledgeCapacityLimits } from './knowledge';
import { currentKnowledgeFor } from './knowledgeAccess';
import { currentWorkReport } from './projectWorkLog';
import { sourceClaims } from './sourceClaims';
import { inspectResponder } from './responsePolicy';

const device = alias(policy, 'responder_policy');
function visible(db: Db, user: string, ref?: string) {
  return db.select({ review: reviews, team: teams.slug, project: projects.slug, q: questions, question: messages.body })
    .from(reviews).innerJoin(teams, eq(teams.id, reviews.teamId))
    .innerJoin(memberships, and(eq(memberships.teamId, teams.id), membershipUser(user), eq(memberships.role, 'owner')))
    .innerJoin(projects, and(eq(projects.id, reviews.projectId), eq(projects.teamId, teams.id)))
    .innerJoin(questions, and(eq(questions.id, reviews.questionId), eq(questions.teamId, teams.id), eq(questions.projectId, projects.id)))
    // Discard obsolete grants before limiting the candidate list.
    // Authority and the evidence are re-evaluated again on every action.
    .innerJoin(policy, and(eq(policy.projectId, projects.id), eq(policy.subject, 'project'),
      eq(policy.enabled, true), gte(questions.createdAt, policy.updatedAt)))
    .innerJoin(device, and(eq(device.projectId, projects.id), eq(device.subject, sql`${questions.target}::text`),
      eq(device.enabled, true), gte(questions.createdAt, device.updatedAt)))
    .innerJoin(debugSessions, and(eq(debugSessions.id, questions.sessionId), eq(debugSessions.status, 'open'),
      eq(debugSessions.teamId, teams.id), eq(debugSessions.projectId, projects.id)))
    .innerJoin(messages, and(eq(messages.id, questions.id), eq(messages.sessionId, questions.sessionId)))
    .innerJoin(logs, and(eq(logs.id, reviews.workRevisionId), eq(logs.teamId, teams.id), eq(logs.projectId, projects.id)))
    .innerJoin(versions, and(eq(versions.id, reviews.knowledgeVersionId), eq(versions.teamId, teams.id)))
    .innerJoin(items, and(eq(items.id, versions.itemId), eq(items.currentVersionId, versions.id), eq(items.teamId, teams.id)))
    .where(and(ref ? eq(reviews.id, ref) : undefined, isNull(reviews.decidedAt),
      isNotNull(questions.escalatedAt), isNull(questions.answeredAt), isNull(questions.cancelledAt),
      or(isNull(questions.expiresAt), gt(questions.expiresAt, sql`clock_timestamp()`)),
      currentWorkReport(db), isNull(items.restrictedAt), eq(items.state, 'active'),
      or(isNull(versions.validUntil), gt(versions.validUntil, sql`clock_timestamp()`))))
    .orderBy(desc(reviews.createdAt), reviews.id).limit(ref ? 1 : 16);
}

// Rebuild the original responder's live authority. This principal is scoped
// to a read-only recheck. The owner's browser always authorizes the write.
async function reviewedPair(db: Db, q: Question, question: string, key: string) {
  if (!await activeConnection(db, q, q.senderUser, q.sender)) return;
  return inspectResponder(db, q, q.targetUser, q.target, async (actor, auth) => {
    if (!auth?.work || !auth.knowledge || q.createdAt < auth.since || questionState(q) !== 'needs_human') return;
    for (const tool of ['inbox', 'post_message']) {
      if (await authorizeSecurity(db, 'tool', { tool, session_id: q.sessionId })) return;
    }
    const result = await answerContext(db, actor, auth, question);
    return result?.unresolved.find(pair => pair.sourceHash === key);
  });
}

async function inspect(tx: Db, row: Awaited<ReturnType<typeof visible>>[number]) {
  const { q, question, review, team, project } = row;
  const { teamId, projectId } = q;
  if (await authorizeSecurity(tx, 'browser', { team_id: teamId, project_id: projectId }) ||
      await authorizeSecurity(tx, 'project_plan', { team_id: teamId })) return;
  const pair = await reviewedPair(tx, q, question, review.sourceHash);
  if (!pair || pair.work.revision !== review.workRevisionId || pair.knowledge.revision !== review.knowledgeVersionId) return;
  const [work] = await tx.select().from(logs).where(and(eq(logs.id, pair.work.revision),
    eq(logs.teamId, teamId), eq(logs.projectId, projectId), currentWorkReport(tx)));
  const [linked] = await tx.select({ item: items, version: versions, author: users.username })
    .from(items).innerJoin(versions, and(eq(versions.itemId, items.id), eq(versions.id, items.currentVersionId)))
    .leftJoin(users, eq(versions.authorId, users.id)).where(and(eq(versions.id, pair.knowledge.revision),
      eq(versions.teamId, teamId), ...currentKnowledgeFor(teamId, projectId, true, null)));
  if (!work || !linked) return;
  const { item, version, author } = linked;
  const recipients = await tx.select({ project: audiences.projectId }).from(audiences)
    .where(eq(audiences.versionId, version.id)).limit(2);
  // Never replace a document with a selected excerpt. Scope changes,
  // imports, open drafts and multi-fact edits go through the full editor.
  const publishable = version.sourceType === 'native' && !item.draftVersionId && !version.conflictsWithVersionId &&
    recipients.length === 1 && recipients[0]!.project === projectId && work.status === 'completed' &&
    pair.work.text === work.summary && sourceClaims(version.title).size === 0 &&
    (pair.knowledge.text === version.body || pair.knowledge.text === version.title + ' · ' + version.body) &&
    [work.summary, version.body].every(s => !/[.!?。]\s|\n| · /.test(s));
  return { review, team, project, question, work, item, version, author, pair, publishable };
}

export async function ownerReviews(db: Db, userId: string) {
  const result = [];
  for (const row of await visible(db, userId)) {
    const item = await inspect(db, row);
    if (item) result.push({ id: item.review.id, team: item.team, project: item.project, at: item.review.createdAt });
  }
  return result;
}

export async function sourceDetail(db: Db, userId: string, ref: string) {
  if (!isCanonicalUuid(ref)) return;
  const [row] = await visible(db, userId, ref);
  if (row) return inspect(db, row);
}

const stale = new Error('Source decision expired');
export async function decideSource(db: Db, userId: string, ref: string, snapshot: string, choice: string,
  confirm: boolean, limits: KnowledgeCapacityLimits | null) {
  if (!isCanonicalUuid(ref) || !['work_log', 'knowledge', 'publish', 'undecided', 'separate'].includes(choice)) return false;
  const [initial] = await visible(db, userId, ref);
  if (!initial || initial.review.sourceHash !== snapshot) return false;
  try {
    return await db.transaction(async transaction => {
      const tx = transaction as unknown as Db;
      const { teamId, projectId, sessionId, id } = initial.q;
      await lockExecutionWorkspace(tx, teamId);
      // Match Knowledge's lock order and the shared answer/cancellation fence.
      await tx.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).for('update');
      await tx.select({ id: debugSessions.id }).from(debugSessions).where(eq(debugSessions.id, sessionId)).for('no key update');
      await tx.select({ id: questions.id }).from(questions).where(eq(questions.id, id)).for('no key update');
      const data = await sourceDetail(tx, userId, ref);
      if (!data || data.review.sourceHash !== snapshot || data.review.questionId !== id) return false;
      let publishedVersionId: string | null = null;
      if (choice === 'publish') {
        if (!confirm || !data.publishable) return false;
        const { team, project, item, version, work } = data;
        const proposal = await proposeKnowledge(tx, userId, { team, stableKey: item.stableKey,
          title: version.title, kind: version.kind as KnowledgeKind, source: { type: 'native' }, body: work.summary,
          audience: { type: 'selected_projects', projects: [project] },
          validUntil: version.validUntil?.toISOString(), reviewAfter: version.reviewAfter?.toISOString(),
        }, undefined, limits);
        if ('error' in proposal || proposal.draft.expectedCurrentVersionId !== version.id) throw stale;
        const result = await publishKnowledge(tx, userId, { team, itemId: item.id, draftVersionId: proposal.draft.versionId,
          expectedCurrentVersionId: version.id, expectedHash: proposal.draft.hash }, limits);
        if ('error' in result || result.published.supersedesVersionId !== version.id) throw stale;
        publishedVersionId = result.published.versionId;
      }
      const [changed] = await tx.update(reviews).set({ reviewer: userId, choice: choice === 'publish' ? 'work_log' : choice,
        decidedAt: choice === 'undecided' ? null : new Date(), publishedVersionId })
        .where(and(eq(reviews.id, ref), eq(reviews.projectId, projectId), eq(reviews.sourceHash, snapshot),
          isNull(reviews.decidedAt))).returning({ id: reviews.id });
      if (!changed) throw stale;
      await criticalAudit(tx, { actorId: userId, teamId, action: 'response_source_decided',
        subjectId: projectId + '/' + ref + '/' + choice });
      return true;
    });
  } catch (e) {
    if (e === stale) return false;
    throw e;
  }
}
