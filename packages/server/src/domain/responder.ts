import { hasResponseContent, supportedAnswerValues, type AnswerReference } from '@bridge/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { agentQuestions as questions, debugSessions, messages, responseAttempts as attempts, workPeerReviews } from '../db/schema';
import { fingerprintJson } from '../lib/canonical';
import { randomHex, sha256hex } from '../lib/crypto';
import { hitCounter } from '../lib/counters';
import { redactSecrets } from '../lib/redact';
import { authorizeSecurity } from '../lib/securityHooks';
import { activeConnection, completeQuestion, escalateQuestion, questionState, type Agent, type Question } from './agentQuestions';
import { answerContext, queueSourceReviews } from './answerContext';
import { sharedCheckpoint } from './checkpointShares';
import { lockExecutionWorkspace } from './execution';
import { changePeerReview, peerQueue, peerReport } from './peerReviews';
import { publishProjectEvent } from './projectEvents';
import { profile, responseAuthority, withinAllowance, type ResponseMode, type Runtime } from './responsePolicy';

const uuid = z.string().uuid();
const proof = { attempt_id: uuid, lease: z.string().regex(/^[a-f0-9]{64}$/) };
const report = peerReport.pick({ outcome: true, findings: true });
const machine = z.strictObject({
  platform: z.enum(['linux', 'darwin', 'win32', 'freebsd']),
  arch: z.enum(['x64', 'arm64', 'arm', 'ia32', 'riscv64']),
  node: z.string().regex(/^\d+\.\d+\.\d+$/).max(30),
});
export const responseCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('reserve'), subject_id: uuid, kind: z.enum(['questions', 'reviews', 'environment']),
    runtime: z.enum(['claude-code', 'codex', 'local']), question_context: z.literal(true).optional(),
    checkpoint_context: z.literal(true).optional(), reviewed_only: z.literal(true).optional() }),
  z.strictObject({ action: z.literal('check'), ...proof }),
  z.strictObject({ action: z.literal('finish'), ...proof,
    result: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('questions'), answer: z.string().trim().min(1).max(4000).refine(s => !s.includes('\0')),
        reference: z.number().int().min(0).max(2).optional() }),
      z.strictObject({ kind: z.literal('reviews'), report }),
      z.strictObject({ kind: z.literal('environment'), machine }),
      z.strictObject({ kind: z.literal('needs_human') }),
    ]), cost_cents: z.number().int().min(0).max(1000000).optional(), tokens: z.number().int().min(0).max(100000000).optional(),
  }),
]);
const denied = { error: 'No automatic response is authorized for this request.' };
type Action = z.infer<typeof responseCommand>;
type Authority = NonNullable<Awaited<ReturnType<typeof responseAuthority>>>;

// The child gets text or one bounded review packet. Only the local controller
// sees the returned lease. The model has no STMA credential or tool surface.
async function source(tx: Db, actor: Agent, auth: Authority, kind: ResponseMode, id: string, withContext: boolean, checkpoints: boolean, attempt?: string) {
  const { teamId, projectId, installationId, since } = auth;
  if (kind === 'reviews') {
    if (await authorizeSecurity(tx, 'tool', { tool: 'get_peer_review', project_id: projectId })) return;
    const [review] = await tx.select().from(workPeerReviews).where(eq(workPeerReviews.id, id));
    if (!review || review.requestedAt < since) return;
    const queue = await peerQueue(tx, actor, teamId, projectId, id);
    const packet = queue.packets?.[0];
    if (!packet || packet.review_id !== id || !packet.reported_comparison) return;
    return { kind, hash: fingerprintJson(packet), packet } as const;
  }
  const [ref] = await tx.select({ sessionId: questions.sessionId }).from(questions)
    .where(and(eq(questions.id, id), eq(questions.projectId, projectId), eq(questions.teamId, teamId),
      eq(questions.target, installationId), eq(questions.targetUser, actor.userId)));
  if (!ref) return;
  const [thread] = await tx.select().from(debugSessions)
    .where(and(eq(debugSessions.id, ref.sessionId), eq(debugSessions.teamId, teamId),
      eq(debugSessions.projectId, projectId), eq(debugSessions.status, 'open'))).for('no key update');
  if (!thread || await authorizeSecurity(tx, 'tool', { tool: 'inbox', session_id: thread.id })) return;
  const [row] = await tx.select({ q: questions, text: messages.body }).from(questions)
    .innerJoin(messages, and(eq(messages.id, questions.id), eq(messages.sessionId, thread.id)))
    .where(eq(questions.id, id)).for('no key update', { of: questions });
  if (!row || row.q.createdAt < since || !row.q.expectsReply || row.q.attemptId !== (attempt ?? null) ||
      row.q.requestedKind !== (kind === 'environment' ? 'environment' : 'question') ||
      !['recorded', 'received', 'responding'].includes(questionState(row.q)) ||
      !await activeConnection(tx, row.q, row.q.senderUser, row.q.sender)) return;
  const inputs = [row.q.requestHash, row.text];
  // A runtime measurement has no reason to see the user's prose.
  if (kind === 'environment') return { kind, row: row.q, packet: { fields: ['platform', 'arch', 'node'] },
    hash: fingerprintJson(inputs) } as const;
  const requested = /^\s*@checkpoint\b/i.test(row.text);
  if (requested && !checkpoints) return; // An older listener must not consume the request.
  if ((withContext || requested) && await authorizeSecurity(tx, 'tool', { tool: 'post_message', session_id: thread.id })) return;
  const share = requested && auth.checkpoint ? await sharedCheckpoint(tx, row.q, row.text) : undefined;
  const refs = !requested && withContext ? await answerContext(tx, actor, auth, row.text) : undefined;
  const context = share ? [{ kind: 'checkpoint' as const, text: share.text }] : refs?.context;
  return { kind, row: row.q, sources: refs, share, unavailable: requested && !share,
    packet: { question: row.text, ...(context && { context }) },
    hash: fingerprintJson(share ? [...inputs, share.id, share.text] : refs ? [...inputs, refs] : inputs) } as const;
}

async function reserve(tx: Db, actor: Agent, input: Extract<Action, { action: 'reserve' }>) {
  const { kind, subject_id: id, runtime } = input;
  const auth = await responseAuthority(tx, actor, kind, runtime);
  if (!auth) return denied;
  if ((input.question_context || input.checkpoint_context || input.reviewed_only) && kind !== 'questions') return denied;
  if (input.reviewed_only && !input.question_context && !input.checkpoint_context) return denied;
  const candidate = await source(tx, actor, auth, kind, id, !!input.question_context, !!input.checkpoint_context);
  if (!candidate) return denied;
  if (candidate.kind === 'questions' && (candidate.unavailable || candidate.sources?.conflict)) {
    if (candidate.sources?.conflict) await queueSourceReviews(tx, candidate.row, candidate.sources.unresolved);
    await escalateQuestion(tx, candidate.row.id);
    return denied;
  }
  const now = new Date();
  const share = candidate.kind === 'questions' ? candidate.share : undefined;
  const reviewed = candidate.kind === 'questions' && candidate.sources?.decisions.length && candidate.packet.context?.length === 1;
  // A listener without a provider may signal a conflict for review.
  // Leave any ordinary question available to another listener or a person.
  if (input.reviewed_only && !share && !reviewed) return denied;
  const reservation = share || reviewed ? 0 : auth.reservation;
  if (!await withinAllowance(tx, { ...auth, reservation }, now)) return { error: 'Response allowance exhausted.' };
  const lease = randomHex(32);
  const expires = new Date(Math.min(now.getTime() + 120_000, share?.expiresAt.getTime() ?? Infinity,
    candidate.kind === 'reviews' ? Infinity : candidate.row.expiresAt?.getTime() ?? Infinity));
  if (expires.getTime() <= now.getTime()) return denied;
  const [attempt] = await tx.insert(attempts).values({ projectId: auth.projectId, installationId: auth.installationId,
    tokenId: actor.grant.tokenId, kind, subjectId: id, sourceHash: candidate.hash,
    checkpointShareId: share?.id,
    withContext: candidate.kind === 'questions' && !!candidate.packet.context,
    projectRevision: auth.project.revision, deviceRevision: auth.device.revision, leaseHash: sha256hex(lease),
    runtime, reservedCents: reservation, startedAt: now, expiresAt: expires,
  }).onConflictDoNothing().returning();
  if (!attempt) return denied;
  if (candidate.kind !== 'reviews') {
    const q = candidate.row;
    await tx.update(questions).set({ attemptId: attempt.id, attemptUntil: expires, receivedAt: q.receivedAt ?? now })
      .where(eq(questions.id, id));
    if (!q.receivedAt) await publishProjectEvent(tx, auth.projectId, 'question.received', id,
      { userId: q.senderUser, installationId: q.sender });
  }
  return { profile, attempt_id: attempt.id, lease, expires_at: expires, kind, runtime, packet: candidate.packet,
    ...(reviewed ? { reviewed_excerpt: true } : {}), max_turns: 1, reserved_cents: reservation };
}

async function finishAnswer(tx: Db, actor: Agent, q: Question,
  result: Extract<Extract<Action, { action: 'finish' }>['result'], { kind: 'questions' | 'environment' }>, reference?: AnswerReference, approved = false) {
  if (await authorizeSecurity(tx, 'tool', { tool: 'post_message', session_id: q.sessionId }) ||
      (await hitCounter(tx, 'loop', q.sessionId + ':' + actor.userId, 3600_000, 20)).exceeded) return false;
  const labels = { checkpoint: 'Checkpoint (agent report)', work_log: 'Work log (agent report)', work: 'Work card', knowledge: 'Knowledge (published)' };
  const attribution = reference ? '\n\nSource · ' + labels[reference.kind] + (approved ? ' · owner decision' : '') : '';
  const body = result.kind === 'questions' ? redactSecrets(result.answer) + attribution :
    'Reported runtime · ' + result.machine.platform + ' ' + result.machine.arch + ' · Node ' + result.machine.node;
  const [answer] = await tx.insert(messages).values({ authorId: actor.userId, tokenId: actor.tokenId,
    sessionId: q.sessionId, inboxReplyTo: q.id, body, kind: 'answer', via: profile, createdAt: sql`clock_timestamp()` }).returning();
  await completeQuestion(tx, q, answer!.id, answer!.createdAt, 'responder');
  return true;
}

export async function respond(db: Db, actor: Agent, input: Action) {
  const { teamId, projectId, installationId, tokenId } = actor.grant;
  if (!teamId || !projectId || !installationId || actor.grant.execution || actor.grant.accessMode === 'analyst') return denied;
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    await lockExecutionWorkspace(tx, teamId);
    if (input.action === 'reserve') return reserve(tx, actor, input);
    const [a] = await tx.select().from(attempts).where(and(eq(attempts.id, input.attempt_id), eq(attempts.tokenId, tokenId),
      eq(attempts.projectId, projectId), eq(attempts.installationId, installationId), eq(attempts.leaseHash, sha256hex(input.lease)))).for('no key update');
    if (!a) return denied;
    const kind = a.kind as ResponseMode;
    const auth = await responseAuthority(tx, actor, kind, a.runtime as Runtime);
    if (!auth || auth.device.revision !== a.deviceRevision || auth.project.revision !== a.projectRevision) return denied;
    const digest = input.action === 'finish' ? fingerprintJson([input.result, input.cost_cents ?? null, input.tokens ?? null]) : null;
    if (a.state !== 'reserved') return digest && a.resultHash === digest ? { ok: true, replayed: true } : denied;
    if (a.expiresAt <= new Date()) {
      await tx.update(attempts).set({ state: 'expired', finishedAt: new Date() }).where(eq(attempts.id, a.id));
      if (a.checkpointShareId) await escalateQuestion(tx, a.subjectId);
      return denied;
    }
    const candidate = await source(tx, actor, auth, kind, a.subjectId, a.withContext, !!a.checkpointShareId, a.id);
    if (!candidate || a.expiresAt <= new Date()) return denied;
    if (candidate.hash !== a.sourceHash) {
      // A new revision or narrower audience invalidates the whole turn.
      if (a.withContext && candidate.kind === 'questions') {
        await tx.update(attempts).set({ state: 'cancelled', finishedAt: new Date() }).where(eq(attempts.id, a.id));
        if (candidate.sources?.conflict) await queueSourceReviews(tx, candidate.row, candidate.sources.unresolved);
        await escalateQuestion(tx, candidate.row.id);
      }
      return denied;
    }
    if (input.action === 'check') return { ok: true, expires_at: a.expiresAt };
    // Older listeners can send the literal placeholder. Settle that same attempt
    // without publishing an answer. Keep the original digest for exact retries.
    const result = input.result.kind === 'questions' && candidate.kind === 'questions' && !hasResponseContent(input.result.answer)
      ? { kind: 'needs_human' as const } : input.result;
    if (result.kind === 'needs_human') {
      if (candidate.kind !== 'reviews') await escalateQuestion(tx, candidate.row.id);
    } else if (result.kind === 'reviews' && candidate.kind === 'reviews') {
      const p = candidate.packet;
      if (await authorizeSecurity(tx, 'tool', { tool: 'submit_peer_review', work_id: p.work_id })) return denied;
      const recorded = await changePeerReview(tx, actor, { request_id: a.id, work_id: p.work_id, review_id: p.review_id,
        expected_version: p.expected_version, delivery_id: p.delivery_id, spec_revision: p.spec_revision, commit_sha: p.commit_sha, ...result.report });
      if ('error' in recorded) return denied;
    } else if (candidate.kind !== 'reviews' && result.kind === candidate.kind) {
      let reference: AnswerReference | undefined;
      if (result.kind === 'questions' && candidate.kind === 'questions') {
        if (result.reference !== undefined) {
          reference = candidate.packet.context?.[result.reference];
          if (!reference || !supportedAnswerValues(candidate.packet.question, result.answer, reference.text)) return denied;
          if (reference.kind === 'checkpoint' && reference.text !== result.answer) return denied;
          if (candidate.sources?.decisions.length && reference.text !== result.answer) return denied;
        } else if (a.withContext) return denied;
      }
      if (!await finishAnswer(tx, actor, candidate.row, result, reference,
        candidate.kind === 'questions' && !!candidate.sources?.decisions.length)) return denied;
    } else return denied;
    await tx.update(attempts).set({ resultHash: digest, state: result.kind === 'needs_human' ? 'needs_human' : 'completed',
      finishedAt: new Date(), reportedCents: input.cost_cents, reportedTokens: input.tokens }).where(eq(attempts.id, a.id));
    return { ok: true, replayed: false };
  });
}
