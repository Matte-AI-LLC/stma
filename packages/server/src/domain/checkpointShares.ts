import { ACTIVE_AGENT_RUN_STATUSES } from '@bridge/shared';
import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { agentInstallations as devices, agentRuns as runs, checkpointShares as shares, memberships,
  responseAttempts, tokens, users } from '../db/schema';
import { fingerprintJson } from '../lib/canonical';
import { isCanonicalUuid } from '../lib/ids';
import { authorizeSecurity, criticalAudit, membershipUser, withSecurityPrincipal } from '../lib/securityHooks';
import { activeConnection, escalateQuestion, type Question } from './agentQuestions';
import { latestRunCheckpoint } from './checkpoints';
import { lockExecutionWorkspace } from './execution';
import { inspectResponder, responseDevices } from './responsePolicy';
import { activeRunLink, linkCarriesOn } from './workLinks';

type Project = { id: string; teamId: string };
type Scope = { projectId: string; teamId: string };
const maxAge = 30 * 60_000;
const active = and(inArray(runs.status, [...ACTIVE_AGENT_RUN_STATUSES]), isNull(runs.endedAt),
  isNull(runs.handedOffAt), isNull(runs.rotatedToRunId), gt(runs.lastHeartbeatAt, sql`clock_timestamp() - interval '30 minutes'`));

// A share always pins a single immutable report. A heartbeat without a
// checkpoint may keep a task alive but cannot refresh the report's age.
async function preview(db: Db, scope: Scope, owner: string, runId: string, locked: boolean) {
  const query = db.select().from(runs).where(and(eq(runs.id, runId), eq(runs.teamId, scope.teamId),
    eq(runs.projectId, scope.projectId), active));
  const [run] = locked ? await query.for('share') : await query;
  if (!run) return;
  return inspectResponder(db, scope, owner, run.installationId, async (actor, auth) => {
    if (!auth.checkpoint || await authorizeSecurity(db, 'tool', { tool: 'get_evidence', run_id: run.id,
      team_id: scope.teamId, project_id: scope.projectId })) return;
    const report = await latestRunCheckpoint(db, run.id);
    if (!report || report.installationId !== run.installationId || report.projectId !== scope.projectId ||
        report.teamId !== scope.teamId || !/^[a-f0-9]{40,64}$/i.test(report.commitSha) ||
        report.createdAt.getTime() + maxAge <= Date.now()) return;
    const link = await activeRunLink(db, run.id);
    if (link && (!linkCarriesOn(link) || link.specRevision !== link.currentRevision)) return;
    const count = (state: string) => report.tests.filter(t => t.state === state).length;
    const text = [
      'Reported checkpoint · ' + report.kind + (link ? ' · ' + link.key + ' revision ' + link.specRevision : ''),
      report.createdAt.toISOString(), 'Commit ' + report.commitSha, report.worktreeClean ? 'Clean checkout' : 'Local changes',
      'Tests ' + count('passed') + ' passed, ' + count('failed') + ' failed, ' + count('not_run') + ' not run',
    ].join(' · ');
    const snapshot = fingerprintJson([scope.teamId, scope.projectId, owner, run.installationId, actor.tokenId,
      auth.project.revision, auth.device.revision, run.id, run.generation, run.taskKey,
      link ? [link.linkId, link.workId, link.specRevision, String(link.version), link.state] : null, report.id, text]);
    return { runId: run.id, target: run.installationId, name: actor.grant.installationName,
      checkpointId: report.id, staleAt: new Date(report.createdAt.getTime() + maxAge), snapshot, text };
  });
}

async function senderBinding(db: Db, scope: Scope, sender: string, runId: string, snapshot: string, expected?: string) {
  const [person] = await db.select({ userId: devices.userId }).from(devices).where(eq(devices.id, sender));
  if (!person || (expected && person.userId !== expected)) return;
  const peer = await activeConnection(db, scope, person.userId, sender);
  if (!peer || peer.token.scope !== 'project') return;
  return withSecurityPrincipal({ teamId: scope.teamId, projectId: scope.projectId, userId: person.userId, tokenId: peer.token.id, path: '/mcp', method: 'POST' }, async () => {
    const [member] = await db.select({ joined: memberships.createdAt }).from(memberships)
      .where(and(membershipUser(person.userId), eq(memberships.teamId, scope.teamId)));
    if (!member || await authorizeSecurity(db, 'tool', { tool: 'get_evidence', run_id: runId,
      team_id: scope.teamId, project_id: scope.projectId })) return;
    return fingerprintJson([snapshot, sender, person.userId, peer.token.id, member.joined.toISOString()]);
  });
}

export async function shareOptions(db: Db, project: Project, owner: string) {
  const scope = { teamId: project.teamId, projectId: project.id };
  const current = await db.select({ share: shares, name: devices.name }).from(shares)
    .innerJoin(devices, eq(devices.id, shares.sender))
    .where(and(eq(shares.owner, owner), eq(shares.projectId, project.id), eq(shares.teamId, project.teamId),
      isNull(shares.revokedAt), gt(shares.expiresAt, sql`clock_timestamp()`))).orderBy(desc(shares.createdAt)).limit(32);
  const mine = await responseDevices(db, project, owner);
  const live = mine.length ? await db.select({ id: runs.id }).from(runs)
    .where(and(eq(runs.teamId, project.teamId), eq(runs.projectId, project.id), active,
      inArray(runs.installationId, mine.map(d => d.id)))).orderBy(desc(runs.lastHeartbeatAt)).limit(12) : [];
  const choices = [];
  for (const run of live) {
    const option = await preview(db, scope, owner, run.id, false);
    if (option) choices.push(option);
  }
  const peers = choices.length ? await db.select({ id: devices.id, name: devices.name, user: users.username })
    .from(devices).innerJoin(tokens, and(eq(tokens.id, devices.tokenId), eq(tokens.userId, devices.userId)))
    .innerJoin(users, eq(users.id, devices.userId)).innerJoin(memberships,
      and(eq(memberships.teamId, project.teamId), eq(memberships.userId, users.id)))
    .where(and(eq(tokens.teamId, project.teamId), eq(tokens.projectId, project.id), eq(tokens.scope, 'project'),
      eq(tokens.accessMode, 'standard'), isNull(tokens.revokedAt), isNull(devices.revokedAt), isNull(devices.companionOf),
      or(isNull(tokens.expiresAt), gt(tokens.expiresAt, sql`clock_timestamp()`))))
    .orderBy(users.username, devices.name, devices.id).limit(100) : [];
  return { choices, peers, current };
}

export async function changeShare(db: Db, project: Project, owner: string, form: Record<string, unknown>) {
  const scope = { teamId: project.teamId, projectId: project.id };
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    await lockExecutionWorkspace(tx, project.teamId);
    const [member] = await tx.select({ id: memberships.userId }).from(memberships)
      .where(and(eq(memberships.teamId, project.teamId), membershipUser(owner)));
    if (!member || await authorizeSecurity(tx, 'browser', { team_id: project.teamId, project_id: project.id })) return false;
    let id: string;
    if (form.operation === 'revoke-share' && isCanonicalUuid(form.share)) {
      const [old] = await tx.update(shares).set({ revokedAt: new Date() }).where(and(eq(shares.id, form.share),
        eq(shares.owner, owner), eq(shares.projectId, project.id), eq(shares.teamId, project.teamId), isNull(shares.revokedAt))).returning();
      if (!old) return false;
      id = old.id;
      const stopped = await tx.update(responseAttempts).set({ state: 'cancelled', finishedAt: new Date() })
        .where(and(eq(responseAttempts.checkpointShareId, id), eq(responseAttempts.state, 'reserved')))
        .returning({ question: responseAttempts.subjectId });
      for (const row of stopped) await escalateQuestion(tx, row.question);
    } else {
      if (form.operation !== 'share' || form.confirm !== 'yes' || !isCanonicalUuid(form.run) ||
          !isCanonicalUuid(form.sender) || !['5', '15', '30'].includes(String(form.minutes))) return false;
      const p = await preview(tx, scope, owner, form.run, true);
      if (!p || p.snapshot !== form.snapshot || p.target === form.sender) return false;
      const binding = await senderBinding(tx, scope, form.sender, p.runId, p.snapshot);
      if (!binding) return false;
      const now = new Date();
      const expiresAt = new Date(Math.min(+now + Number(form.minutes) * 60_000, +p.staleAt));
      if (+expiresAt <= +now) return false;
      const [already] = await tx.select({ id: shares.id }).from(shares).where(and(eq(shares.runId, p.runId),
        eq(shares.sender, form.sender), eq(shares.binding, binding), isNull(shares.revokedAt), gt(shares.expiresAt, now)));
      if (already) return false;
      const [saved] = await tx.insert(shares).values({ ...scope, owner, target: p.target, sender: form.sender,
        runId: p.runId, checkpointId: p.checkpointId, binding, createdAt: now, expiresAt }).returning();
      id = saved!.id;
    }
    await criticalAudit(tx, { teamId: project.teamId, actorId: owner, action: 'response_controls_changed',
      subjectId: project.id + '/' + form.operation + '/' + id });
    return true;
  });
}

export async function sharedCheckpoint(db: Db, q: Question, request: string) {
  const runId = /^@checkpoint\s+([a-f0-9-]+)(?=\s|$)/i.exec(request.trim())?.[1];
  if (!isCanonicalUuid(runId)) return;
  const [share] = await db.select().from(shares).where(and(eq(shares.teamId, q.teamId), eq(shares.projectId, q.projectId),
    eq(shares.runId, runId), eq(shares.target, q.target), eq(shares.owner, q.targetUser), eq(shares.sender, q.sender),
    isNull(shares.revokedAt), gt(shares.expiresAt, sql`clock_timestamp()`))).orderBy(desc(shares.createdAt)).limit(1);
  if (!share || share.createdAt > q.createdAt) return;
  const p = await preview(db, q, q.targetUser, share.runId, true);
  if (!p || p.checkpointId !== share.checkpointId ||
    share.binding !== await senderBinding(db, q, q.sender, p.runId, p.snapshot, q.senderUser) || +share.expiresAt <= Date.now()) return;
  return { id: share.id, expiresAt: share.expiresAt, text: p.text };
}
