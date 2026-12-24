import { WORK_LIMITS, type WorkArtifact, type WorkScope } from '@bridge/shared';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { recordInboxReply } from './agentQuestions';
import { agentQuestions, debugSessions, executionQuestions, executionJobs, executionTargets, handoffs, memberships, messages, projects,
  teams, users, workCriteria, workDeliveries, workItems, workRevisions } from '../db/schema';
import type { Env } from '../env';
import { fingerprintJson } from '../lib/canonical';
import { isCanonicalUuid } from '../lib/ids';
import { notifySessionActivity } from '../lib/notifications';
import { redactSecrets } from '../lib/redact';
import { authorizeSecurity, membershipUser, withSecurityPrincipal } from '../lib/securityHooks';
import { track } from '../lib/track';
import { dispatchExecution, readExecutionAssignment, RESERVED, reviewExecutionDispatch } from './execution';
import { changeReports } from './changeReports';
import { recordDecision } from './workAcceptance';
import { OPEN_HANDOFF_STATES } from './workAccess';
import { readEvidence, type EvidenceManifest, type Readiness } from './workEvidence';
import { needsDecisionSql } from './workRead';
import { humanPrincipal } from './workTypes';

export const INBOX_LIMIT = 20;
export type InboxKind = 'delivery' | 'dispatch' | 'question';
export function inboxKind(raw: unknown): raw is InboxKind {
  return raw === 'delivery' || raw === 'dispatch' || raw === 'question';
}

function deliveries(db: Db, user: string, ref?: string) {
  return db.select({ ref: workItems.id, title: workRevisions.title, key: workItems.displayKey,
    team: teams.slug, project: projects.slug, projectId: projects.id, teamId: teams.id,
    at: workItems.updatedAt, revision: workItems.specRevision, deliveryId: workItems.currentDeliveryId,
    version: workItems.version, epoch: workItems.evidenceEpoch })
    .from(workItems).innerJoin(teams, eq(teams.id, workItems.teamId))
    .innerJoin(memberships, and(eq(memberships.teamId, teams.id), membershipUser(user)))
    .innerJoin(projects, and(eq(projects.id, workItems.projectId), eq(projects.teamId, teams.id)))
    .innerJoin(workRevisions, and(eq(workRevisions.workId, workItems.id), eq(workRevisions.revision, workItems.specRevision)))
    .where(and(eq(workItems.acceptorUserId, user), needsDecisionSql(), isNull(workItems.archivedAt),
      ref ? eq(workItems.id, ref) : undefined))
    .orderBy(desc(workItems.updatedAt), desc(workItems.id)).limit(ref ? 1 : INBOX_LIMIT + 1);
}

function dispatches(db: Db, user: string, ref?: string) {
  return db.select({ ref: debugSessions.id, title: debugSessions.title, team: teams.slug, teamId: teams.id,
    project: projects.slug, projectId: projects.id, at: handoffs.updatedAt, state: handoffs.state, handoff: handoffs.id })
    .from(debugSessions).innerJoin(teams, eq(teams.id, debugSessions.teamId))
    .innerJoin(memberships, and(eq(memberships.teamId, teams.id), membershipUser(user)))
    .innerJoin(projects, and(eq(projects.id, debugSessions.projectId), eq(projects.teamId, teams.id)))
    .innerJoin(handoffs, eq(handoffs.sessionId, debugSessions.id))
    .innerJoin(executionTargets, and(eq(executionTargets.installationId, handoffs.targetInstallationId),
      eq(executionTargets.teamId, teams.id), eq(executionTargets.projectId, projects.id)))
    .leftJoin(executionJobs, and(eq(executionJobs.handoffId, handoffs.id), inArray(executionJobs.state, RESERVED)))
    .where(and(eq(handoffs.kind, 'assignment'), inArray(handoffs.state, [...OPEN_HANDOFF_STATES]),
      eq(debugSessions.status, 'open'), eq(executionTargets.enabled, true), eq(executionTargets.quarantined, false),
      isNull(executionJobs.id), ref ? eq(debugSessions.id, ref) : undefined))
    .orderBy(desc(handoffs.updatedAt), desc(handoffs.id)).limit(ref ? 1 : INBOX_LIMIT + 1);
}

function questions(db: Db, user: string, ref?: string) {
  return db.select({ ref: messages.id, session: debugSessions.id, title: debugSessions.title,
    body: messages.body, directed: sql<boolean>`${executionQuestions.recipient} is not null`, escalated: agentQuestions.escalatedAt, author: users.username, team: teams.slug, teamId: teams.id,
    project: projects.slug, projectId: debugSessions.projectId, at: messages.createdAt })
    .from(messages).innerJoin(debugSessions, eq(debugSessions.id, messages.sessionId))
    .innerJoin(teams, eq(teams.id, debugSessions.teamId))
    .innerJoin(memberships, and(eq(memberships.teamId, teams.id), membershipUser(user)))
    .innerJoin(users, eq(users.id, messages.authorId))
    .leftJoin(agentQuestions, eq(agentQuestions.id, messages.id))
    .leftJoin(executionQuestions, eq(executionQuestions.questionId, messages.id))
    .leftJoin(projects, and(eq(projects.id, debugSessions.projectId), eq(projects.teamId, teams.id)))
    .where(and(eq(debugSessions.status, 'open'), eq(debugSessions.kind, 'debug'),
      isNotNull(messages.tokenId), inArray(messages.kind, ['question', 'info-request']),
      ref ? eq(messages.id, ref) : undefined,
      sql`(${executionQuestions.questionId} is null or ${executionQuestions.recipient} = ${user})`,
      sql`(${agentQuestions.id} is null or (
        ${agentQuestions.targetUser} = ${user} and ${agentQuestions.expectsReply}
        and ${agentQuestions.cancelledAt} is null and ${agentQuestions.answeredAt} is null
        and (${agentQuestions.expiresAt} is null or ${agentQuestions.expiresAt} > clock_timestamp())))`,
      sql`not exists (select 1 from messages a where a.inbox_reply_to = ${messages.id})`))
    .orderBy(sql`${agentQuestions.escalatedAt} desc nulls last`, desc(messages.createdAt), desc(messages.id)).limit(ref ? 1 : INBOX_LIMIT + 1);
}

// Only explicit human waits qualify. A newly routed agent message, a normal
// thread and a dispatch someone could optionally start do not.
export async function decisionCandidates(db: Db, user: string, since: Date) {
  const [work, waiting] = await Promise.all([deliveries(db, user), questions(db, user)]);
  return [
    ...waiting.flatMap(q => {
      const at = q.escalated ?? (q.directed ? q.at : undefined);
      return at && at >= since ? [{ kind: 'question' as const, ref: q.ref, at, event: q.ref }] : [];
    }),
    ...work.flatMap(w => w.deliveryId && w.at >= since ?
      [{ kind: 'delivery' as const, ref: w.ref, at: w.at, event: w.deliveryId }] : []),
  ];
}

export type InboxActor = { userId: string; sessionId: string };
// Every action is authorized against the same target, path, membership filter
// and current session as the full console. Never convert a callback to a PAT.
async function asBrowser<T>(db: Db, actor: InboxActor, path: string, teamId: string,
  projectId: string | null, action: () => Promise<T>) {
  return withSecurityPrincipal({ ...actor, path, method: 'POST' }, async () => {
    if (await authorizeSecurity(db, 'browser', { team_id: teamId, project_id: projectId })) return;
    return action();
  });
}

export async function inboxList(db: Db, actor: InboxActor) {
  const [delivery, candidates, question] = await Promise.all([
    deliveries(db, actor.userId), dispatches(db, actor.userId), questions(db, actor.userId),
  ]);
  const dispatch: typeof candidates = [];
  for (const item of candidates.slice(0, INBOX_LIMIT)) {
    const result = await asBrowser(db, actor, '/app/sessions/' + item.ref + '/dispatch', item.teamId, item.projectId,
      () => reviewExecutionDispatch(db, humanPrincipal(actor.userId), item.ref));
    if (result && !('error' in result)) dispatch.push(item);
  }
  return { delivery, dispatch, question, moreDispatch: candidates.length > INBOX_LIMIT };
}

export async function inboxDetail(db: Db, actor: InboxActor, kind: InboxKind, ref: string) {
  if (!isCanonicalUuid(ref)) return;
  const principal = humanPrincipal(actor.userId);
  if (kind === 'delivery') {
    const [item] = await deliveries(db, actor.userId, ref);
    if (!item?.deliveryId) return;
    const url = '/app/teams/' + item.team + '/projects/' + encodeURIComponent(item.project) + '/work/' + encodeURIComponent(item.key);
    const path = url + '/decision';
    return asBrowser(db, actor, path, item.teamId, item.projectId, async () => {
      const e = await readEvidence(db, principal, ref);
      if ('error' in e || !e.may_decide || e.delivery_id !== item.deliveryId || e.spec_revision !== item.revision ||
          e.version !== String(item.version) || e.evidence_epoch !== String(item.epoch)) return;
      const criteria = await db.select({ id: workCriteria.criterionId, text: workCriteria.text }).from(workCriteria)
        .where(and(eq(workCriteria.workId, ref), eq(workCriteria.revision, item.revision))).orderBy(workCriteria.position);
      const [delivery] = await db.select({ artifacts: workDeliveries.artifacts, note: workDeliveries.note,
        scope: workRevisions.scope }).from(workDeliveries).innerJoin(workRevisions,
          and(eq(workRevisions.workId, workDeliveries.workId), eq(workRevisions.revision, workDeliveries.specRevision)))
        .where(and(eq(workDeliveries.workId, ref), eq(workDeliveries.id, item.deliveryId!),
          eq(workDeliveries.specRevision, item.revision)));
      if (!delivery) return;
      const decision = { expected_version: e.version, spec_revision: e.spec_revision,
        delivery_id: e.delivery_id, evidence_epoch: e.evidence_epoch, evidence_manifest_hash: e.evidence_manifest_hash };
      return { ...item, kind, path, url: url + '#delivery-review', decision, criteria,
        reviews: (e.manifest as EvidenceManifest).independent_reviews ?? [],
        reports: changeReports(delivery.artifacts as WorkArtifact[], delivery.scope as WorkScope).change_reports ?? [],
        artifacts: delivery.artifacts as WorkArtifact[], note: delivery.note, readiness: e.readiness as Readiness,
        snapshot: fingerprintJson([kind, ref, decision]) };
    });
  }
  if (kind === 'dispatch') {
    const [item] = await dispatches(db, actor.userId, ref);
    if (!item) return;
    const path = '/app/sessions/' + ref + '/dispatch';
    return asBrowser(db, actor, path, item.teamId, item.projectId, async () => {
      const review = await reviewExecutionDispatch(db, principal, ref);
      if ('error' in review) return;
      const assignment = await readExecutionAssignment(db, ref, item.title);
      const brief = fingerprintJson([assignment, item.handoff, item.state, review.budget?.review ?? null]);
      return { ...item, kind, path, url: path, ...review, assignment, brief,
        snapshot: fingerprintJson([kind, ref, brief, review.target.id, review.target.grant_version]) };
    });
  }
  const [item] = await questions(db, actor.userId, ref);
  if (!item) return;
  const url = '/app/sessions/' + item.session;
  const path = url + '/messages';
  return asBrowser(db, actor, path, item.teamId, item.projectId, async () =>
    ({ ...item, kind, path, url, snapshot: fingerprintJson([kind, ref, item.session, item.body, item.author]) }));
}

export type InboxDetail = NonNullable<Awaited<ReturnType<typeof inboxDetail>>>;
export function actionable(d: InboxDetail) {
  return d.kind !== 'delivery' || (d.readiness.ready_for_review &&
    !d.reviews.some(r => r.blocking > 0 || r.outcome === 'pending' || r.outcome === 'unable_to_verify'));
}

export async function applyInboxDecision(db: Db, env: Env, actor: InboxActor, d: InboxDetail,
  requestId: string, text: string, source: 'web' | 'slack' | 'teams') {
  if (!actionable(d) || !isCanonicalUuid(requestId)) return false;
  const { userId } = actor;
  const principal = humanPrincipal(userId);
  const content = redactSecrets(text.trim());
  return asBrowser(db, actor, d.path, d.teamId, d.projectId, async () => {
    if (d.kind === 'dispatch') {
      const result = await dispatchExecution(db, principal, {
        request_id: requestId, target_id: d.target.id, session_id: d.ref,
      }, d.target.grant_version, d.budget?.review, d.brief);
      return !('error' in result);
    }
    if (d.kind === 'delivery') {
      if (content.length > WORK_LIMITS.reasonChars) return false;
      const result = await recordDecision(db, principal, d.ref, { ...d.decision,
        request_id: requestId, decision: 'accept', reason: content, criteria: [], human_checks: [] });
      return !('error' in result);
    }
    if (!content || content.length > 4000 || content.includes('\0')) return false;
    const posted = await db.transaction(async tx => {
      const [session] = await tx.select({ id: debugSessions.id }).from(debugSessions)
        .where(and(eq(debugSessions.id, d.session), eq(debugSessions.status, 'open'))).for('no key update');
      if (!session || !(await questions(tx as unknown as Db, userId, d.ref)).length) return;
      const [answer] = await tx.insert(messages).values({
        sessionId: d.session, authorId: userId, kind: 'answer', body: content, via: source, inboxReplyTo: d.ref,
      }).onConflictDoNothing().returning({ at: messages.createdAt, id: messages.id });
      if (answer) await recordInboxReply(tx as unknown as Db, d.ref, answer.id, answer.at);
      return answer;
    });
    if (!posted) return false;
    await notifySessionActivity(db, env, { sessionId: d.session, teamId: d.teamId, actorId: userId,
      kind: 'session_reply', at: posted.at });
    await track(db, { teamId: d.teamId, projectId: d.projectId, userId, action: 'post_message', detail: 'Answered an agent question' });
    return true;
  });
}
