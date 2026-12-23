import { randomUUID } from 'node:crypto';
import { canonicalRepositoryIdentity, EXECUTION_RUNTIME } from '@bridge/shared';
import { and, asc, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { debugSessions, eventHeads, executionEvents, executionFollowups as plans, executionJobs,
  executionTargets, handoffs, projects, tokens, workItems } from '../db/schema';
import { fingerprintJson } from '../lib/canonical';
import { sha256hex } from '../lib/crypto';
import { isCanonicalUuid } from '../lib/ids';
import { criticalAudit, currentSecurityPrincipal, withSecurityPrincipal } from '../lib/securityHooks';
import { projectBudget } from './budgets';
import { currentAssignmentWork, executionAccess, ExecutionRefusal, executionRefuse, lockAssignmentWorkProject,
  lockExecutionTarget, readExecutionAssignment, requireDispatchTarget, resolveBrowserProof, RESERVED,
  type ExecutionJobRow, type ExecutionTargetRow } from './execution';
import { followupSignal, type FollowupRule } from './followupSignals';
import { OPEN_HANDOFF_STATES } from './workAccess';
import { humanPrincipal } from './workTypes';

const changed = () => executionRefuse('TARGET_CHANGED', 'Review the current assignment, limits and conditional permission again.');
const refuse = () => executionRefuse('FORBIDDEN', 'Only the signed-in owner of an enabled, metered Claude worker with a pinned Native Work assignment can allow conditional starts.');
const form = z.object({
  confirm: z.literal('allow'), trigger: z.enum(['question.answered', 'work.unblocked', 'ci.failed', 'delivery.changes_requested']),
  max_starts: z.enum(['1', '2', '3']), minutes: z.enum(['15', '60', '240']),
  provider: z.enum(['github', 'azure-devops']).optional(),
  workflow: z.string().trim().max(200).regex(/^[^\x00-\x1f\x7f]*$/).optional(),
});

/** Rebuild the reviewed scope from the immutable assignment and live grants.
 * Dispatch takes the workspace lock first, the assignment next, Work last. */
async function binding(db: Db, target: ExecutionTargetRow, sessionId: string, lock = false) {
  if (target.maxCostCents == null || target.maxCostCents <= 0 || target.runtime !== EXECUTION_RUNTIME ||
      !target.enabled || target.quarantined) return refuse();
  const read = db.select({ handoff: handoffs, session: debugSessions, repo: projects.repositoryIdentity })
    .from(handoffs).innerJoin(debugSessions, eq(debugSessions.id, handoffs.sessionId))
    .innerJoin(projects, and(eq(projects.id, debugSessions.projectId), eq(projects.teamId, debugSessions.teamId)))
    .where(and(eq(handoffs.sessionId, sessionId), eq(handoffs.kind, 'assignment'), eq(debugSessions.status, 'open'),
      eq(handoffs.targetInstallationId, target.installationId), eq(debugSessions.projectId, target.projectId),
      eq(debugSessions.teamId, target.teamId), inArray(handoffs.state, OPEN_HANDOFF_STATES)));
  const [offer] = await (lock ? read.for('no key update', { of: handoffs }) : read);
  if (!offer?.repo) return changed();
  const budget = await projectBudget(db, target.projectId);
  if (budget?.approveDispatch) return executionRefuse('FORBIDDEN', 'The project requires a human to approve each dispatch.');
  const assignment = await readExecutionAssignment(db, sessionId, offer.session.title);
  const repository = canonicalRepositoryIdentity(offer.repo);
  if (!repository || !assignment.repository_identity ||
      canonicalRepositoryIdentity(assignment.repository_identity) !== repository) return changed();
  if (lock) await lockAssignmentWorkProject(db, target.projectId);
  const handoffId = offer.handoff.id;
  const pin = await currentAssignmentWork(db, target, handoffId, assignment.start_call);
  if (!pin.workId || !pin.specRevision) return refuse();
  const [work] = await db.select().from(workItems).where(and(eq(workItems.id, pin.workId),
    eq(workItems.projectId, target.projectId), eq(workItems.teamId, target.teamId), eq(workItems.specRevision, pin.specRevision)));
  if (!work) return changed();
  const hash = fingerprintJson([target.id, target.installationId, target.grantVersion, target.ownerId, target.checkoutFingerprint,
    target.maxRuntimeSeconds, target.maxCostCents, target.maxTurns, sessionId, handoffId, assignment, pin, repository,
    work.ownerUserId, budget?.revision ?? null]);
  return { handoffId, assignment, work, hash, repository };
}

async function latest(db: Db, sessionId: string, ownerId: string) {
  const [row] = await db.select().from(plans).where(and(eq(plans.sessionId, sessionId), eq(plans.actorId, ownerId)))
    .orderBy(desc(plans.createdAt), desc(plans.id)).limit(1);
  return row;
}
function reviewKey(b: Awaited<ReturnType<typeof binding>>, prior?: FollowupRule) {
  return fingerprintJson([b.hash, String(b.work.version), b.work.state, b.work.currentDeliveryId, prior?.id ?? null,
    prior?.stoppedAt?.toISOString() ?? null, prior?.starts.length ?? 0]);
}
export async function reviewFollowup(db: Db, owner: string, sessionId: string, targetId?: string) {
  const prior = await latest(db, sessionId, owner);
  const status = prior && { id: prior.id, target: prior.targetId, trigger: prior.trigger, starts: prior.starts.length,
    limit: prior.maxStarts, expires: prior.expiresAt.toISOString(), reason: prior.reason, workflow: prior.workflow,
    jobs: prior.starts.map(s => s.job), active: !prior.stoppedAt && prior.expiresAt > new Date() };
  if (status?.active || !targetId) return status ? { status } : undefined;
  const [target] = await db.select().from(executionTargets).where(eq(executionTargets.id, targetId));
  if (!target || owner !== target.ownerId) return;
  try {
    await executionAccess(db, humanPrincipal(owner), target, 'dispatch_work');
    const b = await binding(db, target, sessionId);
    return { status, approval: reviewKey(b, prior), cents: target.maxCostCents! };
  } catch (err) {
    if (!(err instanceof ExecutionRefusal)) throw err;
    return status ? { status } : undefined;
  }
}
export type FollowupReview = NonNullable<Awaited<ReturnType<typeof reviewFollowup>>>;

async function stop(tx: Db, rule: FollowupRule, reason: string) {
  await tx.update(plans).set({ stoppedAt: new Date(), reason }).where(and(eq(plans.id, rule.id), isNull(plans.stoppedAt)));
}

export async function configureFollowup(db: Db, owner: string, sessionId: string, input: Record<string, unknown>) {
  const principal = currentSecurityPrincipal();
  if (!principal?.sessionId || principal.tokenId || principal.userId !== owner ||
      !isCanonicalUuid(input.target_id) || !isCanonicalUuid(sessionId)) return refuse();
  const actorSessionProof = sha256hex(principal.sessionId);
  const targetId = input.target_id;
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const target = await lockExecutionTarget(tx, targetId);
    if (target.ownerId !== owner) return refuse();
    const human = humanPrincipal(owner);
    await resolveBrowserProof(tx, owner, actorSessionProof);
    await executionAccess(tx, human, target, input.stop ? 'cancel_execution' : 'dispatch_work');
    const prior = await latest(tx, sessionId, owner);
    const audit = (id: string) => criticalAudit(tx, { teamId: target.teamId, actorId: owner,
      action: 'execution_followup_changed', subjectId: id });
    if (input.stop) {
      if (!prior || prior.id !== input.stop || prior.targetId !== target.id) return changed();
      if (!prior.stoppedAt) { await stop(tx, prior, 'owner_stopped'); await audit(prior.id); }
      return prior.id;
    }
    const parsed = form.safeParse(input);
    if (!parsed.success) return executionRefuse('INVALID_INPUT', 'Choose one trigger, a duration and a start limit. Confirm the cost before enabling it.');
    const { trigger, provider, workflow, minutes, max_starts } = parsed.data;
    const ci = trigger === 'ci.failed';
    const maxStarts = Number(max_starts);
    if ((ci && (!provider || !workflow)) || (!ci && trigger !== 'delivery.changes_requested' && maxStarts !== 1))
      return executionRefuse('INVALID_INPUT', 'CI requires a provider and exact workflow name. Unblocking and human replies permit one start.');
    await requireDispatchTarget(tx, human, target);
    const b = await binding(tx, target, sessionId, true);
    const now = new Date();
    if (input.review !== reviewKey(b, prior) || (prior && !prior.stoppedAt && prior.expiresAt > now)) return changed();
    if (prior && !prior.stoppedAt) await stop(tx, prior, 'expired');
    const live = await tx.select({ id: plans.id }).from(plans).where(and(eq(plans.targetId, target.id),
      isNull(plans.stoppedAt), gt(plans.expiresAt, now))).limit(32);
    if (live.length >= 32) return executionRefuse('LIMIT_EXCEEDED', 'This target already has 32 active conditional permissions.');
    // Consent is effective from this committed position forward, even if a
    // webhook retries, a worker reconnects or a client lost its event cursor.
    await tx.insert(eventHeads).values({ projectId: target.projectId, position: 0 }).onConflictDoNothing();
    const [head] = await tx.select().from(eventHeads).where(eq(eventHeads.projectId, target.projectId)).for('update');
    const [rule] = await tx.insert(plans).values({ actorId: owner, actorSessionProof, targetId, sessionId,
      handoffId: b.handoffId, workId: b.work.id, specRevision: b.work.specRevision, grantVersion: target.grantVersion,
      bindingHash: b.hash, trigger, provider: ci ? provider : null, workflow: ci ? workflow : null,
      afterPosition: head!.position, maxStarts, createdAt: now,
      expiresAt: new Date(now.getTime() + Number(minutes) * 60_000) }).returning();
    await audit(rule!.id);
    return rule!.id;
  });
}

/** A dedicated worker requests a conditional job only when it has no pending
 * explicit dispatch. Create and lease it in one transaction under the same
 * workspace lock. Unmodified workers can never dequeue a conditional job. */
export async function claimFollowup(tx: Db, target: ExecutionTargetRow, parentToken: string) {
  const rules = await tx.select().from(plans)
    .where(and(eq(plans.targetId, target.id), isNull(plans.stoppedAt), gt(plans.expiresAt, new Date()),
      sql`jsonb_array_length(${plans.starts}) < ${plans.maxStarts}`,
      sql`exists (select 1 from project_events ev where ev.project_id = ${target.projectId} and
        ev.position > ${plans.afterPosition} and ev.name = ${plans.trigger} and
        (ev.installation_id is null or ev.installation_id = ${target.installationId}) and
        (ev.user_id is null or ev.user_id = ${target.ownerId}) and
        (ev.name in ('ci.failed', 'question.answered') or ev.subject = ${plans.workId}))`))
    .orderBy(asc(plans.createdAt), asc(plans.id)).limit(32);
  if (!rules.length) return;
  await tx.select({ id: tokens.id }).from(tokens).where(eq(tokens.id, parentToken)).for('key share');
  for (const rule of rules) {
    let creating = false;
    try {
      if (rule.grantVersion !== target.grantVersion || rule.actorId !== target.ownerId) changed();
      const sessionId = await resolveBrowserProof(tx, rule.actorId, rule.actorSessionProof);
      const actor = humanPrincipal(rule.actorId);
      const security = { userId: rule.actorId, teamId: target.teamId, projectId: target.projectId,
        path: '/app/sessions/' + rule.sessionId + '/dispatch', method: 'POST' };
      const job = await withSecurityPrincipal({ ...security, sessionId }, async () => {
        await executionAccess(tx, actor, target, 'dispatch_work');
        await requireDispatchTarget(tx, actor, target);
        const b = await binding(tx, target, rule.sessionId, true);
        if (rule.bindingHash !== b.hash || b.handoffId !== rule.handoffId) return changed();
        const [last] = await tx.select().from(executionJobs).where(eq(executionJobs.handoffId, rule.handoffId))
          .orderBy(desc(executionJobs.createdAt), desc(executionJobs.id)).limit(1);
        if (last && RESERVED.includes(last.state)) return;
        const awaitingAnswer = rule.trigger === 'question.answered' && last?.state === 'needs_input';
        // A manual cancellation or failure after approval wins, even before
        // the first conditional start. Only an exact waiting question can
        // continue an explicitly stopped needs_input attempt.
        if ((rule.starts.length && last?.id !== rule.starts.at(-1)?.job) ||
            (last && (rule.starts.length || last.updatedAt >= rule.createdAt) &&
              last.state !== 'succeeded' && !awaitingAnswer)) {
          await stop(tx, rule, 'previous_attempt_not_successful');
          return;
        }
        const signal = await followupSignal(tx, target, rule, b.work, b.repository);
        if (!signal || rule.starts.some(s => s.event === signal.event)) return;
        if (rule.starts.some(s => s.fingerprint === signal.fingerprint || (s.head && s.head === signal.head))) {
          await stop(tx, rule, 'repeated_failure');
          return;
        }
        // A later successful manual dispatch already consumed older work.
        if (last && !last.assignment.followup && last.state === 'succeeded' && signal.at <= last.updatedAt) return;
        if (rule.expiresAt <= new Date()) return;
        const followup = { rule_id: rule.id, trigger: rule.trigger, event_id: signal.event,
          sequence: rule.starts.length + 1, limit: rule.maxStarts, head: signal.head, source_id: signal.source };
        creating = true;
        const [created] = await tx.insert(executionJobs).values({ targetId: target.id, sessionId: rule.sessionId,
          handoffId: rule.handoffId, workId: rule.workId, specRevision: rule.specRevision, principalKind: 'human',
          principalId: rule.actorId, actorUserId: rule.actorId, actorSecurityPrincipal: security,
          actorSessionProof: rule.actorSessionProof, requestId: randomUUID(), requestHash: fingerprintJson([b.hash, followup]),
          grantVersion: target.grantVersion, maxRuntimeSeconds: target.maxRuntimeSeconds,
          maxTurns: target.maxTurns, maxCostCents: target.maxCostCents, assignment: { ...b.assignment, followup } }).returning();
        const id = created!.id;
        await tx.update(plans).set({ starts: [...rule.starts,
          { job: id, event: signal.event, fingerprint: signal.fingerprint, head: signal.head }] }).where(eq(plans.id, rule.id));
        await tx.insert(executionEvents).values({ jobId: id, state: 'queued', reason: 'conditional_dispatch',
          requestHash: created!.requestHash, detail: rule.trigger + ' ' + followup.sequence + '/' + rule.maxStarts });
        await criticalAudit(tx, { teamId: target.teamId, actorId: rule.actorId, action: 'execution_dispatched', subjectId: id });
        return created!;
      });
      if (job) return job;
    } catch (err) {
      // Never turn a post-insert refusal into a queued job. The transaction
      // must roll back before any consumer can see a partial reservation.
      if (creating || !(err instanceof ExecutionRefusal)) throw err;
      if (err.code === 'CAPACITY_EXCEEDED') return;
      await stop(tx, rule, err.code.toLowerCase());
    }
  }
}

export async function verifyFollowup(db: Db, target: ExecutionTargetRow, job: ExecutionJobRow) {
  const meta = job.assignment.followup!;
  const [rule] = await db.select().from(plans).where(and(eq(plans.id, meta.rule_id), eq(plans.targetId, target.id),
    isNull(plans.stoppedAt), gt(plans.expiresAt, new Date())));
  if (!rule || rule.actorId !== job.actorUserId || rule.actorId !== target.ownerId || rule.actorSessionProof !== job.actorSessionProof ||
      rule.handoffId !== job.handoffId || rule.workId !== job.workId || rule.specRevision !== job.specRevision ||
      rule.grantVersion !== job.grantVersion || rule.sessionId !== job.sessionId || rule.trigger !== meta.trigger ||
      rule.starts.length !== meta.sequence || rule.starts.at(-1)?.job !== job.id || rule.starts.at(-1)?.event !== meta.event_id)
    return executionRefuse('REVOKED', 'The conditional start has expired, changed or been stopped.');
  const b = await binding(db, target, rule.sessionId);
  if (b.hash !== rule.bindingHash) return changed();
  const signal = await followupSignal(db, target, rule, b.work, b.repository, job.id);
  if (!signal || signal.event !== meta.event_id || signal.head !== meta.head || signal.source !== meta.source_id ||
      signal.fingerprint !== rule.starts.at(-1)?.fingerprint)
    executionRefuse('REVOKED', 'The condition that authorized this job no longer holds.');
}
