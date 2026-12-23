import { randomUUID } from 'node:crypto';
import { AGENT_CLIENT_TYPES } from '@bridge/shared';
import { and, desc, eq, gt, gte, isNotNull, lt, isNull, notExists, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { agentInstallations, agentRuns, memberships, projects, projectWorkLog as log, tokens, users } from '../db/schema';
import { fingerprintJson } from '../lib/canonical';
import { grantAllowsProject, type AgentGrant } from '../lib/grants';
import { slicePage, type PageWindow } from '../lib/pagination';
import { redactSecrets } from '../lib/redact';
import { membershipUser } from '../lib/securityHooks';
import { track } from '../lib/track';
import { lockExecutionWorkspace } from './execution';
import { adapterListensFor } from './companions';
import { checkNoteLink, NOTE_LIMITS } from './projectNotes';

const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u, 'Use one line of plain text.');
const status = z.enum(['in_progress', 'completed']);
export const reportFields = {
  summary: line(280).describe('One sentence describing the actual work. Do not include credentials.'),
  run_id: z.string().uuid().optional().describe('Optional run in this project, owned by this connection or its paired adapter.'),
  decisions: z.array(line(280)).max(8).optional().describe('Decisions actually made, one per line.'),
  outputs: z.array(line(280)).max(8).optional().describe('Concrete deliverables or measured results, one per line.'),
  category: line(48).describe('Short project category, for example Design or Research.'),
  status,
  link: line(NOTE_LIMITS.url).optional().describe('Optional public-safe https link. Omit credentials and signed URLs.'),
  request_id: z.string().uuid().describe('A fresh UUID for this report. Reuse only to retry this exact request.'),
  log_id: z.string().uuid().optional().describe('To replace your previous report, send its logId and expected_revision.'),
  expected_revision: z.number().int().positive().optional(),
};
export const logDay = z.string().refine(value => {
  if (value === 'today') return true;
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value;
}, 'Expected today or a calendar date in YYYY-MM-DD format.');
export const logZone = z.string().max(80).refine(value => {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
  catch { return false; }
}, 'Use an IANA time zone such as Europe/Istanbul.');

export const logFilters = {
  run_id: z.string().uuid().optional(),
  day: logDay.optional().describe('today or YYYY-MM-DD. Returns the last report per item made on that date, even if edited later.'),
  time_zone: logZone.optional().describe('IANA time zone for day boundaries. Defaults to UTC.'),
  status: status.optional(),
  category: line(48).optional(),
  agent: line(200).optional(),
  username: line(200).optional(),
  log_id: z.string().uuid().optional().describe('Return the history of one item, newest revision first.'),
};
type Report = z.infer<z.ZodObject<typeof reportFields>>;
type Filters = z.infer<z.ZodObject<typeof logFilters>>;
type Entry = typeof log.$inferSelect;

function publicEntry(row: Entry) {
  const { logId, revision, agent, username, installationId, userId, summary, category, status, link, createdAt,
    decisions, outputs, runId } = row;
  return { logId, revision, agent, username, installationId, userId, summary, category, status, link, createdAt, decisions, outputs, runId };
}

export function calendar(timeZone = 'UTC') {
  const format = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone });
  return (date: Date) => format.format(date);
}

// A local day need not contain 24 hours. Find both boundaries independently
// with the same calendar as the UI. This also handles a jump at local midnight.
export function dayBounds(input: string, zone = 'UTC') {
  const dateOf = calendar(zone);
  const day = input === 'today' ? dateOf(new Date()) : input;
  const midnight = Date.parse(day);
  function boundary(end: boolean) {
    let lo = midnight - 36 * 3600_000;
    let hi = midnight + 48 * 3600_000;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const at = dateOf(new Date(mid));
      if (at < day || (end && at === day)) lo = mid;
      else hi = mid;
    }
    return new Date(hi);
  }
  return { day, start: boundary(false), end: boundary(true) };
}

/** Resolve the latest revision before filtering on any report content. */
export function currentWorkReport(db: Db, before?: Date, runId?: string) {
  const newer = alias(log, 'newer');
  return notExists(db.select({ id: newer.id }).from(newer).where(and(
    eq(newer.logId, log.logId), gt(newer.revision, log.revision),
    before ? lt(newer.createdAt, before) : undefined,
    runId ? eq(newer.runId, runId) : undefined,
  )));
}

export async function listWorkLog(db: Db, projectId: string, w: PageWindow, filters: Filters = {}) {
  const range = filters.day ? dayBounds(filters.day, filters.time_zone) : null;
  // Resolve the current revision *before* filtering. Otherwise a completed job
  // would remain in the "in progress" view until its first report expired.
  const rows = await db.select().from(log).where(and(
    eq(log.projectId, projectId),
    range ? and(gte(log.createdAt, range.start), lt(log.createdAt, range.end)) : undefined,
    filters.run_id ? eq(log.runId, filters.run_id) : undefined,
    filters.log_id ? eq(log.logId, filters.log_id) : currentWorkReport(db, range?.end, filters.run_id),
    filters.status ? eq(log.status, filters.status) : undefined,
    filters.category ? eq(log.category, filters.category) : undefined,
    filters.agent ? eq(log.agent, filters.agent) : undefined,
    filters.username ? eq(log.username, filters.username) : undefined,
  )).orderBy(desc(log.createdAt), desc(log.revision), desc(log.id)).limit(w.limit).offset(w.offset);
  return slicePage(rows.map(publicEntry), w);
}

const unbound = { error: 'Use an active, enrolled agent connection to report work. An unbound token cannot identify an agent.' };

export async function reportWork(db: Db, teamId: string, projectId: string, userId: string, grant: AgentGrant, input: Report) {
  const { installationId, tokenId } = grant;
  if (!installationId || grant.accessMode === 'analyst' || grant.execution || !grantAllowsProject(grant, teamId, projectId)) return unbound;
  if (Boolean(input.log_id) !== Boolean(input.expected_revision)) return { error: 'Supply log_id and expected_revision together for an update.' };
  const link = input.link ?? null;
  if (link && (checkNoteLink(link) || !link.startsWith('https://') || redactSecrets(link) !== link)) {
    return { error: 'Use a credential-free https link or omit the link.' };
  }
  const summary = redactSecrets(input.summary);
  const category = redactSecrets(input.category);
  const decisions = (input.decisions ?? []).map(redactSecrets);
  const outputs = (input.outputs ?? []).map(redactSecrets);
  const redacted = summary !== input.summary || category !== input.category ||
    decisions.some((value, i) => value !== input.decisions?.[i]) || outputs.some((value, i) => value !== input.outputs?.[i]);
  const requestHash = fingerprintJson({ projectId, summary, category, link, status: input.status,
    decisions, outputs, runId: input.run_id ?? null, logId: input.log_id ?? null, revision: input.expected_revision ?? null });
  return db.transaction(async (tx) => {
    // Keep a replacement revision from racing a responder's final read.
    // Always take the workspace fence before the installation lock. New
    // reports on unrelated connections still commit independently.
    if (input.log_id) await lockExecutionWorkspace(tx as unknown as Db, teamId);
    const [author] = await tx.select({ client: agentInstallations.clientType, username: users.username })
      .from(agentInstallations)
      .innerJoin(tokens, eq(tokens.id, agentInstallations.tokenId))
      .innerJoin(users, eq(users.id, agentInstallations.userId))
      .innerJoin(memberships, and(eq(memberships.teamId, teamId), membershipUser(userId)))
      .innerJoin(projects, and(eq(projects.teamId, memberships.teamId), eq(projects.id, projectId)))
      .where(and(
        eq(agentInstallations.id, installationId), eq(agentInstallations.userId, userId),
        eq(tokens.id, tokenId), eq(tokens.userId, userId), eq(tokens.accessMode, 'standard'),
        eq(tokens.scope, grant.scope),
        grant.scope === 'personal' ? undefined : eq(tokens.teamId, teamId),
        grant.scope === 'project' ? eq(tokens.projectId, projectId) : undefined,
        or(isNull(tokens.setupExpiresAt), isNotNull(tokens.activatedAt)),
        isNull(agentInstallations.revokedAt), isNull(tokens.revokedAt),
        or(isNull(tokens.expiresAt), gt(tokens.expiresAt, new Date())),
      )).for('update', { of: agentInstallations });
    if (!author) return unbound;
    const [prior] = await tx.select().from(log).where(and(
      eq(log.installationId, installationId), eq(log.requestId, input.request_id),
    ));
    if (prior) {
      if (prior.requestHash !== requestHash || prior.userId !== userId || prior.projectId !== projectId || prior.teamId !== teamId)
        return { error: 'That request_id was used for a different report. Use a fresh UUID.' };
      return { entry: publicEntry(prior), replayed: true, redacted };
    }
    if (input.run_id) {
      const [run] = await tx.select({ owner: agentRuns.installationId }).from(agentRuns).where(and(
        eq(agentRuns.id, input.run_id), eq(agentRuns.projectId, projectId), eq(agentRuns.teamId, teamId),
      ));
      if (!run || (run.owner !== installationId && !(await adapterListensFor(tx as unknown as Db, run.owner, installationId)))) {
        return { error: 'The run must belong to this connection or its paired adapter in this project.' };
      }
    }
    let revision = 1;
    if (input.log_id) {
      const [previous] = await tx.select().from(log).where(and(
        eq(log.logId, input.log_id), eq(log.projectId, projectId), eq(log.teamId, teamId),
        eq(log.userId, userId), eq(log.installationId, installationId),
      )).orderBy(desc(log.revision)).limit(1);
      if (!previous) return { error: 'No such work log entry belongs to this connection in this project.' };
      if (previous.revision !== input.expected_revision) return { error: 'Revision changed. Read the latest entry before editing.' };
      revision = previous.revision + 1;
    }
    // Installation names and "via" are free text. Neither may be used as
    // attribution. Keep the original account handle and stable IDs on each report.
    const client = AGENT_CLIENT_TYPES.find((name) => name === author.client) ?? 'agent';
    const [row] = await tx.insert(log).values({
      logId: input.log_id ?? randomUUID(), revision, teamId, projectId, userId, installationId,
      agent: `${client}-${author.username}`, username: author.username,
      summary, category, decisions, outputs, runId: input.run_id, status: input.status, link, requestId: input.request_id, requestHash,
    }).returning();
    return { entry: publicEntry(row!), replayed: false, redacted };
  });
}

export async function reportAndTrackWork(db: Db, teamId: string, projectId: string, userId: string, grant: AgentGrant, input: Report) {
  const saved = await reportWork(db, teamId, projectId, userId, grant, input);
  if (!('error' in saved) && !saved.replayed) await track(db, {
    // The generic Activity view resolves token IDs to user-selected labels.
    // Preserve the canonical attribution here even if the token is renamed.
    teamId, projectId, userId,
    action: 'project_work_logged', detail: `${saved.entry.agent} (${grant.installationId!.slice(0, 8)}) · ${saved.entry.status} · ${saved.entry.category} · ${saved.entry.summary}`,
  });
  return saved;
}
