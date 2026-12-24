import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { activity, agentInstallations as agents, agentRuns as runs, executionTargets as targets, memberships,
  projects, projectWorkLog as reports, runTelemetry as telemetry, tokens } from '../db/schema';
import { authorizeSecurity, membershipUser } from '../lib/securityHooks';

const PAGE = 25;
export type ConnectionFilter = 'all' | 'authorized' | 'pending' | 'expired' | 'revoked';
export const filters: ConnectionFilter[] = ['all', 'authorized', 'pending', 'expired', 'revoked'];

// Only the signed-in person or a current workspace owner can use this
// reader. Project and installation joins are scoped before taking the latest
// observation. Never expose the usage of a personal token elsewhere.
export async function connectionEvidence(db: Db, team: string, viewer: string, person: string,
  query: { status?: string; project?: string; page?: string } = {}) {
  const [actor] = await db.select({ role: memberships.role }).from(memberships)
    .where(and(eq(memberships.teamId, team), membershipUser(viewer)));
  if (!actor || (person !== viewer && (actor.role !== 'owner' ||
      await authorizeSecurity(db, 'project_plan', { team_id: team }))) ||
      await authorizeSecurity(db, 'browser', { team_id: team })) return;
  const [subject] = await db.select({ role: memberships.role }).from(memberships)
    .where(and(eq(memberships.teamId, team), eq(memberships.userId, person)));
  if (!subject) return;
  const list = await db.select({ id: projects.id, slug: projects.slug, name: projects.name })
    .from(projects).where(eq(projects.teamId, team)).orderBy(projects.name, projects.id);
  const project = query.project ? list.find(p => p.slug === query.project) : undefined;
  if (query.project && (!project || await authorizeSecurity(db, 'browser', { team_id: team, project_id: project.id }))) return;
  const status = filters.find(f => f === query.status) ?? 'all';
  const page = query.page && /^[1-9]\d{0,3}$/.test(query.page) ? Number(query.page) : 1;
  const state = sql`case when ${tokens.revokedAt} is not null or ${agents.revokedAt} is not null then 'revoked'
    when ${tokens.expiresAt} <= now() or (${tokens.activatedAt} is null and ${tokens.setupExpiresAt} <= now()) then 'expired'
    when ${tokens.setupExpiresAt} is not null and ${tokens.activatedAt} is null then 'pending' else 'authorized' end`;
  const connections = await db.select({
    id: agents.id, name: agents.name, client: agents.clientType, device: agents.deviceLabel,
    token: tokens.id, mode: tokens.accessMode, scope: tokens.scope, projectId: tokens.projectId,
    created: tokens.createdAt, activated: tokens.activatedAt, expires: tokens.expiresAt, setupExpires: tokens.setupExpiresAt,
    revoked: tokens.revokedAt, disconnected: agents.revokedAt, access: tokens.managesAccessAt,
    authenticated: tokens.lastUsedAt, executor: targets.enabled, quarantined: targets.quarantined,
    state: sql<string>`${state}`,
  }).from(tokens).innerJoin(agents, and(eq(agents.tokenId, tokens.id), eq(agents.userId, person)))
    .leftJoin(targets, and(eq(targets.installationId, agents.id), eq(targets.teamId, team)))
    .where(and(eq(tokens.userId, person), or(eq(tokens.teamId, team),
      and(eq(tokens.scope, 'personal'), person === viewer ? undefined : and(isNull(tokens.revokedAt),
        isNull(agents.revokedAt), or(isNull(tokens.expiresAt), gt(tokens.expiresAt, sql`now()`))))),
      project ? or(eq(tokens.projectId, project.id), isNull(tokens.projectId)) : undefined,
      status === 'all' ? undefined : sql`${state} = ${status}`))
    .orderBy(desc(tokens.createdAt), agents.id).limit(PAGE + 1).offset((page - 1) * PAGE);
  const visible = connections.slice(0, PAGE);
  const ids = visible.map(row => row.id);
  const activityRows = ids.length ? await db.selectDistinctOn([activity.tokenId], {
    token: activity.tokenId, project: activity.projectId, action: activity.action, date: activity.createdAt,
  }).from(activity).where(and(eq(activity.teamId, team), inArray(activity.tokenId, visible.map(row => row.token)),
    project ? eq(activity.projectId, project.id) : undefined))
    .orderBy(activity.tokenId, desc(activity.createdAt), desc(activity.id)) : [];
  const work = ids.length ? await db.selectDistinctOn([reports.installationId], {
    id: reports.installationId, project: reports.projectId, date: reports.createdAt,
  }).from(reports).where(and(eq(reports.teamId, team), eq(reports.userId, person), inArray(reports.installationId, ids),
    project ? eq(reports.projectId, project.id) : undefined))
    .orderBy(reports.installationId, desc(reports.createdAt), desc(reports.id)) : [];
  const results = ids.length ? await db.selectDistinctOn([runs.installationId], {
    id: runs.installationId, projectId: runs.projectId, tool: telemetry.tool, outcome: telemetry.outcome,
    reported: telemetry.reportedAt, received: telemetry.recordedAt,
  }).from(runs).innerJoin(telemetry, eq(telemetry.runId, runs.id))
    .where(and(eq(runs.teamId, team), inArray(runs.installationId, ids), eq(telemetry.kind, 'tool_result'),
      gt(telemetry.recordedAt, sql`now() - interval '7 days'`), project ? eq(runs.projectId, project.id) : undefined))
    .orderBy(runs.installationId, desc(telemetry.recordedAt), desc(telemetry.reportedAt), desc(telemetry.digest)) : [];
  const label = (id: string | null) => id ? list.find(p => p.id === id)?.name ?? 'Unavailable project' : 'Workspace';
  const rows = visible.map(c => {
    const event = activityRows.find(a => a.token === c.token && (!c.projectId || a.project === c.projectId));
    const report = work.find(a => a.id === c.id && (!c.projectId || a.project === c.projectId));
    const call = results.find(a => a.id === c.id && (!c.projectId || a.projectId === c.projectId));
    const observed = report && (!event || report.date >= event.date)
      ? { action: 'Work report recorded', project: label(report.project), date: report.date }
      : event && { action: /^[a-z][a-z0-9_.-]{0,70}$/.test(event.action) ? event.action.replaceAll('_', ' ') : 'Activity recorded',
        project: label(event.project), date: event.date };
    return { name: c.name, ref: c.id.slice(0, 8), device: c.device, client: c.client, state: c.state,
      grant: c.scope === 'personal' ? 'Personal · all member workspaces' : c.scope === 'team' ? 'All workspace projects' : label(c.projectId),
      mode: c.mode === 'analyst' ? 'Analyst' : 'Standard', access: !!c.access && subject.role === 'owner' &&
        c.scope !== 'project' && c.mode === 'standard',
      execution: c.executor === null ? null : c.quarantined ? 'Quarantined' : c.executor ? 'Enabled' : 'Disabled',
      created: c.created, expires: c.setupExpires && !c.activated ? c.setupExpires : c.expires,
      revoked: c.revoked ?? c.disconnected, authenticated: c.scope === 'personal' ? null : c.authenticated,
      observed, result: call && { label: label(call.projectId), tool: call.tool, outcome: call.outcome,
        reported: call.reported, received: call.received } };
  });
  return { rows, list, project, status, page, more: connections.length > PAGE };
}
