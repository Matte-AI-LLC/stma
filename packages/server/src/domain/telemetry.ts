import { ACTIVE_AGENT_RUN_STATUSES } from '@bridge/shared';
import { and, desc, eq, gt, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { agentInstallations, agentRuns, memberships, runTelemetry } from '../db/schema';
import { fingerprintJson } from '../lib/canonical';

const attributes = z.array(z.object({
  key: z.string().max(256),
  value: z.object({ stringValue: z.string().optional(), boolValue: z.boolean().optional(),
    intValue: z.union([z.string(), z.number()]).optional(), doubleValue: z.number().optional() }),
})).max(128).default([]);
const logRecord = z.object({
  timeUnixNano: z.string().optional(), eventName: z.string().optional(), attributes,
});
const batch = z.object({ resourceLogs: z.array(z.object({
  resource: z.object({ attributes }).optional(),
  scopeLogs: z.array(z.object({ logRecords: z.array(logRecord).max(50) })).max(50),
})).max(50) });
const kinds = new Set(['tool_result', 'tool_decision', 'managed_settings_resolved']);
const tools = new Set(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'PowerShell', 'WebFetch', 'Agent', 'mcp_tool']);
function read(attrs: z.infer<typeof attributes>, key: string) {
  const matches = attrs.filter(a => a.key === key);
  if (!matches.length) return undefined;
  if (matches.length > 1) return null;
  const v = matches[0].value;
  return v.stringValue ?? v.boolValue ?? v.intValue ?? v.doubleValue ?? null;
}

// Only the projection of explicitly allowed fields contributes to the stored
// fingerprint. Drop body, arguments, prompt, session/trace IDs, paths and text.
export function telemetryBatch(raw: unknown, runId: string) {
  const parsed = batch.safeParse(raw);
  if (!parsed.success) return;
  const rows = new Map<string, typeof runTelemetry.$inferInsert>();
  let total = 0, rejected = 0;
  for (const resource of parsed.data.resourceLogs) {
    const binding = read(resource.resource?.attributes ?? [], 'stma.run.id');
    if (binding !== undefined && binding !== runId) return;
    for (const scope of resource.scopeLogs) for (const record of scope.logRecords) {
      if (++total > 50) return;
      const get = (key: string) => read(record.attributes, key);
      const resourceRun = get('stma.run.id');
      if (resourceRun !== undefined && resourceRun !== runId) return;
      const kind = String(record.eventName ?? get('event.name') ?? '').replace(/^claude_code\./, '');
      const nanos = record.timeUnixNano;
      if (!kinds.has(kind) || !nanos || !/^\d{19}$/.test(nanos)) { rejected++; continue; }
      const reportedAt = new Date(Number(nanos.slice(0, -6)));
      const toolName = get('tool_name');
      const tool = kind === 'managed_settings_resolved' || !toolName ? null :
        tools.has(String(toolName)) ? String(toolName) : 'other';
      const trigger = String(get('managed_settings.trigger'));
      const success = String(get('success'));
      const decision = String(get('decision') ?? get('decision_type'));
      const outcome = kind === 'managed_settings_resolved'
        ? ['startup', 'change', 'refused'].includes(trigger) ? trigger : null
        : kind === 'tool_decision'
          ? ['accept', 'reject', 'allow', 'deny'].includes(decision) ? decision : null
          : success === 'true' ? 'success' : success === 'false' ? 'failure' : null;
      const duration = String(get('duration_ms'));
      const durationMs = /^\d{1,8}$/.test(duration) ? Number(duration) : null;
      const sequence = String(get('event.sequence'));
      const fields = { runId, kind, tool, outcome, durationMs };
      const digest = fingerprintJson({ ...fields, nanos, sequence: /^\d{1,12}$/.test(sequence) ? sequence : null });
      rows.set(digest, { ...fields, digest, reportedAt });
    }
  }
  return { rows: [...rows.values()], rejected };
}

export async function ingestTelemetry(db: Db, runId: string, userId: string, installationId: string,
  input: NonNullable<ReturnType<typeof telemetryBatch>>) {
  return db.transaction(async tx => {
    const [run] = await tx.select({ start: agentRuns.startedAt }).from(agentRuns)
      .innerJoin(agentInstallations, eq(agentInstallations.id, agentRuns.installationId))
      .innerJoin(memberships, and(eq(memberships.teamId, agentRuns.teamId), eq(memberships.userId, userId)))
      .where(and(eq(agentRuns.id, runId), eq(agentInstallations.userId, userId), eq(agentRuns.installationId, installationId),
        isNull(agentInstallations.revokedAt), isNull(agentRuns.handedOffAt), isNull(agentRuns.rotatedToRunId),
        inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES])))
      .for('update', { of: agentRuns });
    if (!run) return;
    const existing = new Set((await tx.select({ digest: runTelemetry.digest }).from(runTelemetry)
      .where(eq(runTelemetry.runId, runId))).map(r => r.digest));
    let rejected = input.rejected;
    const now = Date.now();
    const accepted = input.rows.filter(r => {
      if (existing.has(r.digest)) return false;
      const time = r.reportedAt.getTime();
      if (existing.size >= 500 || time < Math.max(+run.start - 120000, now - 86400000) || time > now + 60000) {
        rejected++;
        return false;
      }
      existing.add(r.digest);
      return true;
    });
    if (accepted.length) await tx.insert(runTelemetry).values(accepted).onConflictDoNothing();
    return { rejected };
  });
}

export function recentTelemetry(db: Db, runId: string) {
  return db.select({ kind: runTelemetry.kind, tool: runTelemetry.tool, outcome: runTelemetry.outcome,
    durationMs: runTelemetry.durationMs, reportedAt: runTelemetry.reportedAt })
    .from(runTelemetry).where(and(eq(runTelemetry.runId, runId),
      gt(runTelemetry.recordedAt, new Date(Date.now() - 7 * 86_400_000))))
    .orderBy(desc(runTelemetry.reportedAt), desc(runTelemetry.digest)).limit(20);
}
