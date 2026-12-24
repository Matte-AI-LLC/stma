import { randomUUID } from 'node:crypto';
import { and, eq, gt, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { agentInstallations, checkpointShares, executionTargets, memberships, responseAttempts as attempts, responsePolicies as policies,
  teams, tokens } from '../db/schema';
import { effectiveLimits } from '../lib/entitlements';
import { isCanonicalUuid } from '../lib/ids';
import { authorizeSecurity, criticalAudit, membershipUser, withSecurityPrincipal } from '../lib/securityHooks';
import { activeConnection, escalateQuestion, mayParticipate, type Agent } from './agentQuestions';
import { agentPrincipal } from './workTypes';
import { takesWork } from './companions';
import { lockExecutionWorkspace } from './execution';

export type ResponsePolicy = typeof policies.$inferSelect;
type Scope = { id: string; teamId: string };
export type ResponseMode = 'questions' | 'reviews' | 'environment';
export type Runtime = 'claude-code' | 'codex' | 'local';
export const profile = 'responder-readonly-v1';
const day = 86400_000;

export function responseDevices(db: Db, project: Scope, userId: string) {
  return db.select({ id: agentInstallations.id, name: agentInstallations.name,
    device: agentInstallations.deviceLabel, client: agentInstallations.clientType })
    .from(agentInstallations).innerJoin(tokens, eq(tokens.id, agentInstallations.tokenId))
    .leftJoin(executionTargets, eq(executionTargets.installationId, agentInstallations.id))
    .where(and(eq(agentInstallations.userId, userId), eq(tokens.userId, userId),
      isNull(executionTargets.id), isNull(tokens.revokedAt), isNull(agentInstallations.revokedAt),
      eq(tokens.scope, 'project'), eq(tokens.teamId, project.teamId), eq(tokens.projectId, project.id),
      eq(tokens.accessMode, 'standard'), takesWork, or(isNull(tokens.expiresAt), gt(tokens.expiresAt, sql`clock_timestamp()`))))
    .orderBy(agentInstallations.name, agentInstallations.id).limit(100);
}

export async function responseSettings(db: Db, project: Scope, userId: string) {
  const devices = await responseDevices(db, project, userId);
  const rows = await db.select().from(policies).where(and(eq(policies.projectId, project.id),
    inArray(policies.subject, ['project', ...devices.map(d => d.id)])));
  return { devices, rows: new Map(rows.map(r => [r.subject, r])) };
}

export async function setResponsePolicy(db: Db, project: Scope, userId: string, form: Record<string, unknown>) {
  const subject = form.subject;
  if (subject !== 'project' && !isCanonicalUuid(subject)) return false;
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    await lockExecutionWorkspace(tx, project.teamId);
    const [account] = await tx.select({ team: teams, role: memberships.role }).from(teams)
      .innerJoin(memberships, and(eq(memberships.teamId, teams.id), membershipUser(userId))).where(eq(teams.id, project.teamId));
    if (!account || await authorizeSecurity(tx, 'browser', { team_id: project.teamId, project_id: project.id })) return false;
    const [old] = await tx.select().from(policies).where(and(eq(policies.projectId, project.id), eq(policies.subject, subject)));
    if (form.revision !== (old?.revision ?? 'new')) return false;
    const enabled = form.operation === 'enable';
    if (!enabled && (form.operation !== 'disable' || !old)) return false;
    if (subject === 'project') {
      if (account.role !== 'owner' || await authorizeSecurity(tx, 'project_plan', { team_id: project.teamId })) return false;
    } else if (!enabled ? old?.userId !== userId :
      !(await responseDevices(tx, project, userId)).some(device => device.id === subject) ||
      !await activeConnection(tx, { teamId: project.teamId, projectId: project.id }, userId, subject)) return false;
    const settings = { questions: form.questions === 'yes', reviews: form.reviews === 'yes', environment: form.environment === 'yes',
      checkpointContext: form.checkpointContext === 'yes', workContext: form.workContext === 'yes', knowledgeContext: form.knowledgeContext === 'yes' };
    const parse = (field: unknown, max: number) => typeof field === 'string' && /^[1-9]\d{0,5}$/.test(field) &&
      Number(field) <= max ? Number(field) : 0;
    const perHour = parse(form.perHour, 100);
    const perDay = parse(form.perDay, 500);
    const attemptCents = form.mode === 'calls' ? null : parse(form.attemptCents, 100000);
    const dailyCents = form.mode === 'calls' ? null : parse(form.dailyCents, 100000);
    if (enabled) {
      const limits = await effectiveLimits(tx, account.team);
      if (form.confirm !== 'yes' || limits.readOnly || !limits.governance || limits.fleet !== 'full' ||
          !(settings.questions || settings.reviews || settings.environment) ||
          (!settings.questions && (settings.workContext || settings.knowledgeContext || settings.checkpointContext)) ||
          !perHour || !perDay || (form.mode !== 'calls' && (form.mode !== 'cost' || !attemptCents ||
          !dailyCents || attemptCents > dailyCents))) return false;
    }
    const change = { userId, revision: randomUUID(), enabled, updatedAt: new Date() };
    if (!enabled) {
      await tx.update(policies).set(change).where(eq(policies.revision, old!.revision));
    } else {
      const values = { ...change, ...settings, perHour, perDay, attemptCents, dailyCents };
      await tx.insert(policies).values({ projectId: project.id, subject, ...values })
        .onConflictDoUpdate({ target: [policies.projectId, policies.subject], set: values });
    }
    // The grant also pins both policy revisions. Retire invalid grants
    // so editing a policy cannot leave a misleading live share in the UI.
    if (old) await tx.update(checkpointShares).set({ revokedAt: change.updatedAt }).where(and(
      eq(checkpointShares.projectId, project.id), isNull(checkpointShares.revokedAt),
      gt(checkpointShares.expiresAt, change.updatedAt),
      subject === 'project' ? undefined : eq(checkpointShares.target, subject)));
    const cancelled = await tx.update(attempts).set({ state: 'cancelled', finishedAt: change.updatedAt })
      .where(and(eq(attempts.projectId, project.id), eq(attempts.state, 'reserved'),
        subject === 'project' ? undefined : eq(attempts.installationId, subject)))
      .returning({ id: attempts.subjectId, kind: attempts.kind });
    for (const c of cancelled) if (c.kind !== 'reviews') await escalateQuestion(tx, c.id, change.updatedAt);
    await criticalAudit(tx, { teamId: project.teamId, actorId: userId,
      action: 'response_controls_changed', subjectId: project.id + '/' + subject + '/' + change.revision });
    return true;
  });
}

export async function responseAuthority(db: Db, actor: Agent, mode: ResponseMode, runtime: Runtime) {
  const { projectId, teamId, installationId } = actor.grant;
  if (!installationId || !projectId || !teamId || actor.grant.scope !== 'project' ||
      !await mayParticipate(db, actor, { teamId, projectId })) return;
  if (mode === 'environment' ? runtime !== 'local' : runtime === 'local' || runtime !== actor.grant.clientType) return;
  const [team] = await db.select().from(teams).where(eq(teams.id, teamId));
  if (!team) return;
  const limits = await effectiveLimits(db, team);
  if (limits.readOnly || limits.fleet !== 'full' || !limits.governance) return;
  const rows = await db.select({ policy: policies, role: memberships.role, joined: memberships.createdAt })
    .from(policies).innerJoin(memberships, and(eq(memberships.userId, policies.userId), eq(memberships.teamId, teamId)))
    .where(and(eq(policies.projectId, projectId), inArray(policies.subject, ['project', installationId]),
      eq(policies.enabled, true), eq(policies[mode], true)));
  const project = rows.find(r => r.policy.subject === 'project' && r.role === 'owner' && r.joined <= r.policy.updatedAt)?.policy;
  const device = rows.find(r => r.policy.subject === installationId && r.policy.userId === actor.userId && r.joined <= r.policy.updatedAt)?.policy;
  if (!project || !device) return;
  const caps = [project.attemptCents, device.attemptCents].filter((n): n is number => n !== null);
  // The App Server has no per-turn monetary limiter. Never downgrade a
  // requested USD guard into a call count.
  if (runtime === 'codex' && caps.length) return;
  const reservation = runtime === 'local' ? 0 : caps.length ? Math.min(...caps) : null;
  return { project, device, projectId, installationId, teamId, reservation,
    checkpoint: mode === 'questions' && project.checkpointContext && device.checkpointContext,
    work: mode === 'questions' && project.workContext && device.workContext,
    knowledge: mode === 'questions' && project.knowledgeContext && device.knowledgeContext,
    since: new Date(Math.max(project.updatedAt.getTime(), device.updatedAt.getTime())) };
}

/** Replay only the read-side authorization of a connected responder.
 * A browser approval still runs under the original human principal. */
export async function inspectResponder<T>(db: Db, scope: { teamId: string; projectId: string }, userId: string,
  installationId: string, inspect: (actor: Agent, auth: NonNullable<Awaited<ReturnType<typeof responseAuthority>>>) => Promise<T>) {
  const target = await activeConnection(db, scope, userId, installationId);
  if (!target || target.token.scope !== 'project') return;
  const runtime = target.installation.clientType;
  if (runtime !== 'codex' && runtime !== 'claude-code') return;
  const { teamId, projectId } = scope;
  const actor = agentPrincipal(userId, { scope: 'project', teamId, projectId, accessMode: 'standard',
    tokenId: target.token.id, installationId, clientType: runtime,
    installationName: target.installation.name, teamName: null, teamSlug: null, projectName: null, projectSlug: null,
    companionInstallationId: null, deviceLabel: null });
  return withSecurityPrincipal({ userId, tokenId: target.token.id, teamId, projectId,
    path: '/api/agent/responses', method: 'POST' }, async () => {
    const auth = await responseAuthority(db, actor, 'questions', runtime);
    if (auth) return inspect(actor, auth);
  });
}

export async function responseUsage(db: Db, projectId: string, installationId?: string, now = new Date()) {
  const [row] = await db.select({
    hour: sql<number>`count(*) filter (where ${gte(attempts.startedAt, new Date(now.getTime() - 3600_000))})`.mapWith(Number),
    day: sql<number>`count(*)`.mapWith(Number),
    reserved: sql<number>`coalesce(sum(greatest(${attempts.reservedCents},${attempts.reportedCents})),0)`.mapWith(Number),
    unknown: sql<number>`count(*) filter (where ${attempts.reservedCents} is null and ${attempts.reportedCents} is null)`.mapWith(Number),
    measured: sql<number | null>`sum(${attempts.reportedCents})`.mapWith(Number),
    tokens: sql<number | null>`sum(${attempts.reportedTokens})`.mapWith(Number),
  }).from(attempts).where(and(eq(attempts.projectId, projectId),
    installationId ? eq(attempts.installationId, installationId) : undefined,
    gte(attempts.startedAt, new Date(now.getTime() - day))));
  return row!;
}

/** Call under the same workspace lock as the reservation insert. Count
 * failed or abandoned attempts too, including across policy edits. */
export async function withinAllowance(db: Db, auth: NonNullable<Awaited<ReturnType<typeof responseAuthority>>>, now: Date) {
  for (const policy of [auth.project, auth.device]) {
    const usage = await responseUsage(db, auth.projectId, policy === auth.device ? auth.installationId : undefined, now);
    if (usage.hour >= policy.perHour || usage.day >= policy.perDay) return false;
    if (policy.dailyCents !== null && auth.reservation !== 0 &&
        (usage.unknown || auth.reservation === null || usage.reserved + auth.reservation > policy.dailyCents)) return false;
  }
  return true;
}
