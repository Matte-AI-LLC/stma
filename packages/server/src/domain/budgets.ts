import type { LocalObservation } from '@bridge/shared';
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { agentEvents, agentInstallations, agentRuns, budgetAlerts, projectBudgets, users } from '../db/schema';

type Run = typeof agentRuns.$inferSelect;
type Budget = typeof projectBudgets.$inferSelect;
export type UsageReport = { cost_usd?: number; total_tokens?: number; source?: 'measured' | 'estimate' };
const agentId = sql<string>`coalesce(${agentInstallations.companionOf}, ${agentInstallations.id})`;
const days = 7;

export async function projectBudget(db: Db, projectId: string) {
  return (await db.select().from(projectBudgets).where(eq(projectBudgets.projectId, projectId)))[0];
}

/** Like the agent roster, count each run once, including its paired adapter.
 * Only measurements are summed. Null means no measurement for that metric. */
async function week(db: Db, projectId: string, now: Date, ids: string[]) {
  if (!ids.length) return [];
  return db.select({
    agentId,
    cents: sql<number | null>`sum(${agentRuns.costCents}) filter (where ${agentRuns.costSource} = 'measured')`.mapWith(Number),
    tokens: sql<number | null>`sum(${agentRuns.usageTokens}) filter (where ${agentRuns.usageTokenSource} = 'measured')`.mapWith(Number),
    runs: sql<number>`count(*)`.mapWith(Number),
    costReports: sql<number>`count(*) filter (where ${agentRuns.costSource} = 'measured')`.mapWith(Number),
    tokenReports: sql<number>`count(*) filter (where ${agentRuns.usageTokenSource} = 'measured')`.mapWith(Number),
  }).from(agentRuns).innerJoin(agentInstallations, eq(agentRuns.installationId, agentInstallations.id))
    .where(and(eq(agentRuns.projectId, projectId), inArray(agentId, ids),
      gte(agentRuns.startedAt, new Date(now.getTime() - days * 86_400_000))))
    .groupBy(agentId);
}

type Metric = 'runCents' | 'agentCents' | 'runTokens' | 'agentTokens';
const labels: Record<Metric, string> = {
  runCents: 'Run spend', agentCents: 'Agent spend over seven days',
  runTokens: 'Run tokens', agentTokens: 'Agent tokens over seven days',
};

export const usdAmount = (cents: number) => '$' + (cents / 100).toFixed(2);

/** Called inside heartbeatAgentRun, which already serializes updates across a
 * workspace and holds the run row. A delayed heartbeat must never roll back
 * a measured cumulative total or let an estimate replace that measurement. */
export async function recordUsage(
  tx: Db, run: Run, seat: string, report: UsageReport, now: Date,
) {
  const source = report.source ?? 'estimate';
  const advances = (old: number | null, previous: string | null, value: number) =>
    previous !== 'measured' || (source === 'measured' && value >= (old ?? 0));
  const patch: Partial<Run> = {};
  if (report.cost_usd !== undefined) {
    const cents = Math.round(report.cost_usd * 100);
    if (advances(run.costCents, run.costSource, cents)) {
      Object.assign(patch, { costCents: cents, costSource: source, costReportedAt: now });
    }
  }
  if (report.total_tokens !== undefined && advances(run.usageTokens, run.usageTokenSource, report.total_tokens)) {
    Object.assign(patch, { usageTokens: report.total_tokens, usageTokenSource: source, tokensReportedAt: now });
  }
  if (Object.keys(patch).length) await tx.update(agentRuns).set(patch).where(eq(agentRuns.id, run.id));
  const row = { ...run, ...patch };
  const result = {
    cost: report.cost_usd === undefined ? undefined : { usd: row.costCents! / 100, source: row.costSource!, retained: patch.costCents === undefined },
    tokens: report.total_tokens === undefined ? undefined : { total: row.usageTokens!, source: row.usageTokenSource!, retained: patch.usageTokens === undefined },
    warnings: [] as string[],
    crossed: [] as string[],
  };
  const projectId = run.projectId;
  if (!projectId || source !== 'measured') return result;
  const budget = await projectBudget(tx, projectId);
  if (!budget) return result;
  const [sum] = budget.agentCents || budget.agentTokens ? await week(tx, projectId, now, [seat]) : [];
  const check = async (metric: Metric, value: number | null | undefined, delta: number) => {
    const threshold = budget[metric];
    if (threshold == null || value == null || value < threshold) return;
    const subjectId = metric.startsWith('run') ? run.id : seat;
    const amount = metric.endsWith('Cents') ? usdAmount : String;
    const warning = labels[metric] + ' reached ' + amount(value) + ' (threshold ' + amount(threshold) + ').';
    result.warnings.push(warning);
    // Once per revision, unless the rolling window dipped below the threshold.
    const [raised] = await tx.insert(budgetAlerts).values({ projectId, runId: run.id, revision: budget.revision, subjectId, metric })
      .onConflictDoUpdate({
        target: [budgetAlerts.projectId, budgetAlerts.subjectId, budgetAlerts.metric],
        set: { revision: budget.revision, runId: run.id, raisedAt: now },
        setWhere: sql`${budgetAlerts.revision} <> ${budget.revision} or ${value - delta}::bigint < ${threshold}::bigint`,
      }).returning();
    if (raised) {
      result.crossed.push(warning);
      await tx.insert(agentEvents).values({
        runId: run.id, type: 'budget_warning',
        detail: { metric, threshold, value, source, revision: budget.revision },
      });
    }
  };
  const inWindow = run.startedAt.getTime() >= now.getTime() - days * 86_400_000;
  if (patch.costCents !== undefined && patch.costCents !== null) {
    const delta = patch.costCents - (run.costSource === 'measured' ? run.costCents ?? 0 : 0);
    await check('runCents', patch.costCents, delta);
    if (inWindow) await check('agentCents', sum?.cents, delta);
  }
  if (patch.usageTokens !== undefined && patch.usageTokens !== null) {
    const delta = patch.usageTokens - (run.usageTokenSource === 'measured' ? run.usageTokens ?? 0 : 0);
    await check('runTokens', patch.usageTokens, delta);
    if (inWindow) await check('agentTokens', sum?.tokens, delta);
  }
  return result;
}

/** Serialized with the same run lock as the heartbeat or close. A retry or a
 * rotation cannot apply the previous session's counters to a new run. */
export async function recordObservation(tx: Db, run: Run, seat: string, input: LocalObservation, now: Date) {
  if (input.runId !== run.id) return;
  const warnings: string[] = [];
  const crossed: string[] = [];
  if (input.total !== undefined) {
    const result = await recordUsage(tx, run, seat, { total_tokens: input.total, source: 'measured' }, now);
    if (!result.tokens?.retained && input.input !== undefined && input.read !== undefined &&
        input.input >= (run.usageInput ?? 0) && input.read >= (run.cacheRead ?? 0)) {
      await tx.update(agentRuns).set({ usageInput: input.input, cacheRead: input.read }).where(eq(agentRuns.id, run.id));
    }
    warnings.push(...result.warnings);
    crossed.push(...result.crossed);
  }
  if (input.cost !== undefined) {
    const result = await recordUsage(tx, run, seat, { cost_usd: input.cost, source: input.costSource }, now);
    warnings.push(...result.warnings);
    crossed.push(...result.crossed);
  }
  if (input.loop && (!run.loopAt || input.loop !== run.loopAlert || now.getTime() - run.loopAt.getTime() > 120_000)) {
    await tx.update(agentRuns).set({ loopAlert: input.loop, loopAt: now }).where(eq(agentRuns.id, run.id));
    await tx.insert(agentEvents).values({ runId: run.id, type: 'run_thrashing', detail: { reason: input.loop } });
    warnings.push('run_thrashing (' + input.loop + '). Pause and reassess the approach before another retry.');
  }
  if ((input.contextPct ?? 0) >= 70) warnings.push('Context above 70%. Consider stma refresh for a clean handoff.');
  return { warnings, crossed };
}

export async function projectUsage(db: Db, projectId: string, now = new Date()) {
  const budget = await projectBudget(db, projectId);
  const recent = await db.select({
    seat: agentId, name: agentInstallations.name, owner: users.username,
    id: agentRuns.id, key: agentRuns.taskKey, cents: agentRuns.costCents, tokens: agentRuns.usageTokens,
    usageInput: agentRuns.usageInput, cacheRead: agentRuns.cacheRead, loopAlert: agentRuns.loopAlert,
    costSource: agentRuns.costSource, tokenSource: agentRuns.usageTokenSource,
    costAt: agentRuns.costReportedAt, tokensAt: agentRuns.tokensReportedAt,
  }).from(agentRuns).innerJoin(agentInstallations, eq(agentRuns.installationId, agentInstallations.id))
    .innerJoin(users, eq(users.id, agentInstallations.userId))
    .where(eq(agentRuns.projectId, projectId)).orderBy(desc(agentRuns.lastHeartbeatAt), desc(agentRuns.id)).limit(10);
  const totals = await week(db, projectId, now, [...new Set(recent.map(r => r.seat))]);
  return { budget, recent, totals };
}

export function describeThresholds(budget: Budget) {
  return (Object.keys(labels) as Metric[]).flatMap(key => {
    const threshold = budget[key];
    return !threshold ? [] : [labels[key] + ' ' + (key.endsWith('Cents') ? usdAmount(threshold) : threshold)];
  });
}
