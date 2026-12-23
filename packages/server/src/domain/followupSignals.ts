import { canonicalRepositoryIdentity, workArtifactSchema } from '@bridge/shared';
import { and, desc, eq, gt, inArray, isNull, ne, or } from 'drizzle-orm';
import type { Db } from '../db';
import { executionAttempts, executionEvents, executionFollowups, executionJobs, executionQuestions,
  messages, projectEvents, workAcceptances, workDeliveries, workItems } from '../db/schema';
import { fingerprintJson } from '../lib/canonical';
import { currentCheck } from './agentFacts';
import type { ExecutionTargetRow } from './execution';
import { blockingState } from './workGraph';

export type FollowupRule = typeof executionFollowups.$inferSelect;
type Work = typeof workItems.$inferSelect;
type Signal = { event: string; at: Date; source: string; head: string | null; fingerprint: string };

/** Only the latest stopped attempt on the same assignment can be waiting.
 * Neither provider prompts nor prose in the session are authorization. */
async function answered(db: Db, rule: FollowupRule, running?: string) {
  const [job] = await db.select().from(executionJobs).where(and(eq(executionJobs.handoffId, rule.handoffId),
    running ? ne(executionJobs.id, running) : undefined)).orderBy(desc(executionJobs.createdAt), desc(executionJobs.id)).limit(1);
  if (!job || job.assignment.followup || job.state !== 'needs_input' || job.actorUserId !== rule.actorId ||
      job.principalKind !== 'human' || !job.actorSessionProof || job.grantVersion !== rule.grantVersion ||
      job.targetId !== rule.targetId || job.workId !== rule.workId || job.specRevision !== rule.specRevision ||
      job.sessionId !== rule.sessionId) return;
  const [attempt] = await db.select({ id: executionAttempts.id }).from(executionAttempts)
    .innerJoin(executionEvents, eq(executionEvents.attemptId, executionAttempts.id))
    .where(and(eq(executionAttempts.jobId, job.id), eq(executionAttempts.state, 'needs_input'),
      eq(executionAttempts.processStopped, true), eq(executionEvents.state, 'needs_input'),
      eq(executionEvents.reason, 'question_pending'))).limit(1);
  if (!attempt) return;
  const replies = await db.select({ id: executionQuestions.questionId, recipient: executionQuestions.recipient,
    reply: messages.id }).from(executionQuestions)
    .leftJoin(messages, and(eq(messages.inboxReplyTo, executionQuestions.questionId),
      eq(messages.sessionId, rule.sessionId), eq(messages.authorId, rule.actorId), eq(messages.kind, 'answer'),
      isNull(messages.tokenId)))
    .where(and(eq(executionQuestions.jobId, job.id), eq(executionQuestions.attemptId, attempt.id)));
  if (!replies.length || replies.some(r => !r.reply || r.recipient !== rule.actorId)) return;
  return replies.map(r => r.id);
}

async function currentDelivery(db: Db, work: Work, repo: string) {
  if (!work.currentDeliveryId) return;
  const [d] = await db.select().from(workDeliveries).where(and(eq(workDeliveries.id, work.currentDeliveryId),
    eq(workDeliveries.workId, work.id), eq(workDeliveries.specRevision, work.specRevision)));
  if (!d || !Array.isArray(d.artifacts)) return;
  const heads = new Set<string>();
  for (const raw of d.artifacts) {
    const parsed = workArtifactSchema.safeParse(raw);
    if (!parsed.success) return;
    if (parsed.data.kind !== 'code') continue;
    if (canonicalRepositoryIdentity(parsed.data.repository_identity) !== repo ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(parsed.data.commit_sha)) return;
    heads.add(parsed.data.commit_sha.toLowerCase());
  }
  if (heads.size === 1) return { id: d.id, head: [...heads][0]! };
}

/** Re-evaluate the durable condition, then require its committed, correctly
 * addressed event after consent. Never take a SHA, reason or command from
 * an event consumer. Repeat on every lease check and fenced child request. */
export async function followupSignal(db: Db, target: ExecutionTargetRow, rule: FollowupRule,
  work: Work, repository: string, running?: string): Promise<Signal | undefined> {
  if ((await blockingState(db, [work.id])).get(work.id)?.blocked) return;
  let subjects = [work.id];
  let head: string | null = null;
  let source: string | undefined;
  let identity: unknown;
  if (rule.trigger === 'ci.failed' || rule.trigger === 'delivery.changes_requested') {
    const delivery = await currentDelivery(db, work, repository);
    if (!delivery) return;
    head = delivery.head;
    if (rule.trigger === 'ci.failed') {
      if (work.state !== 'in_review' || !rule.provider || !rule.workflow) return;
      const fact = await currentCheck(db, target, { kind: 'ci', provider: rule.provider,
        repository_identity: repository, commit_sha: head, check: rule.workflow, max_age_minutes: 60 });
      if (!fact?.definition || fact.state !== 'failure' || fact.observed_at < rule.createdAt) return;
      subjects = [fact.observation_id];
      identity = [rule.trigger, fact.provider, fact.definition, head];
    } else {
      if (work.state !== 'in_progress') return;
      const [decision] = await db.select().from(workAcceptances)
        .where(and(eq(workAcceptances.workId, work.id), eq(workAcceptances.specRevision, work.specRevision),
          eq(workAcceptances.deliveryId, delivery.id))).orderBy(desc(workAcceptances.createdAt)).limit(1);
      if (!decision?.actorUserId || decision.decision !== 'request_changes' || decision.createdAt < rule.createdAt) return;
      source = decision.id;
      identity = [rule.trigger, decision.reason.trim().toLowerCase(), [...decision.criteria].sort()];
    }
  } else {
    if (!['ready', 'in_progress'].includes(work.state)) return;
    if (rule.trigger === 'question.answered') {
      const ids = await answered(db, rule, running);
      if (!ids) return;
      subjects = ids;
    }
    identity = [rule.trigger, rule.handoffId];
  }
  const [event] = await db.select({ id: projectEvents.id, subject: projectEvents.subject, at: projectEvents.at })
    .from(projectEvents).where(and(eq(projectEvents.projectId, target.projectId),
      gt(projectEvents.position, rule.afterPosition), eq(projectEvents.name, rule.trigger),
      inArray(projectEvents.subject, subjects), or(isNull(projectEvents.userId), eq(projectEvents.userId, rule.actorId)),
      or(isNull(projectEvents.installationId), eq(projectEvents.installationId, target.installationId))))
    .orderBy(desc(projectEvents.position)).limit(1);
  if (event) return { event: event.id, at: event.at, source: source ?? event.subject, head, fingerprint: fingerprintJson(identity) };
}
