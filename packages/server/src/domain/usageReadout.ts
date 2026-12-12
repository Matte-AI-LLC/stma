import { and, desc, eq, gte, isNotNull, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { agentInstallations, agentRuns } from '../db/schema';

/**
 * What each agent said about its own allowance and spend (research package
 * 2026-11-30, S5, first version: visibility).
 *
 * `update_run usage` has carried a percentage of the vendor allowance and a
 * cost since 2026-08, with the measured/estimate label beside each, and the
 * only places that read them back were the run's own row on the agent map and
 * the savings ledger's measured total. People running several agents asked for
 * the per-agent picture. This is it, read from those columns and nothing else:
 * STMA reads no provider account, so every figure is the agent's report, an
 * estimate stays an estimate, and nothing here is an invoice.
 *
 * Console only (`acceptance/tiers.json`): the roster pages read it, and no tool
 * or hook does.
 */

/** How far back spend is summed. */
export const USAGE_SPEND_DAYS = 7;
/** Runs read to find each agent's newest allowance report; bounded like every list here. */
const ALLOWANCE_SCAN = 400;

export interface AgentUsage {
  allowance: null | {
    pct: number;
    source: 'measured' | 'estimate';
    label: string | null;
    state: string | null;
    resetsAt: Date | null;
    reportedAt: Date;
  };
  spend: { measuredCents: number; estimatedCents: number; runs: number };
}

/**
 * Per agent installation. A local adapter's runs count for the agent it listens
 * for, because a hook-owned run is where that agent's reports land.
 */
export async function reportedUsage(db: Db, teamId: string, now = new Date()): Promise<Map<string, AgentUsage>> {
  const seat = sql<string>`coalesce(${agentInstallations.companionOf}, ${agentInstallations.id})`;
  const allowanceRows = await db
    .select({
      seat,
      pct: agentRuns.quotaPct,
      source: agentRuns.quotaSource,
      label: agentRuns.quotaLabel,
      state: agentRuns.quotaState,
      resetsAt: agentRuns.quotaResetsAt,
      at: agentRuns.lastHeartbeatAt,
    })
    .from(agentRuns)
    .innerJoin(agentInstallations, eq(agentRuns.installationId, agentInstallations.id))
    .where(and(eq(agentRuns.teamId, teamId), isNotNull(agentRuns.quotaPct)))
    .orderBy(desc(agentRuns.lastHeartbeatAt))
    .limit(ALLOWANCE_SCAN);
  const since = new Date(now.getTime() - USAGE_SPEND_DAYS * 24 * 60 * 60 * 1000);
  const spendRows = await db
    .select({
      seat,
      source: agentRuns.costSource,
      cents: sql<number>`coalesce(sum(${agentRuns.costCents}), 0)::int`,
      runs: sql<number>`count(*)::int`,
    })
    .from(agentRuns)
    .innerJoin(agentInstallations, eq(agentRuns.installationId, agentInstallations.id))
    .where(and(eq(agentRuns.teamId, teamId), isNotNull(agentRuns.costCents), gte(agentRuns.startedAt, since)))
    .groupBy(seat, agentRuns.costSource);

  const usage = new Map<string, AgentUsage>();
  const entry = (id: string) => {
    let found = usage.get(id);
    if (!found) {
      found = { allowance: null, spend: { measuredCents: 0, estimatedCents: 0, runs: 0 } };
      usage.set(id, found);
    }
    return found;
  };
  for (const row of allowanceRows) {
    const found = entry(row.seat);
    if (found.allowance || row.pct === null) continue;
    found.allowance = {
      pct: row.pct,
      // A figure with no label was written before the label existed, when every
      // figure was the agent's word: it reads as an estimate, as it is stored.
      source: row.source === 'measured' ? 'measured' : 'estimate',
      label: row.label,
      state: row.state,
      resetsAt: row.resetsAt,
      reportedAt: row.at,
    };
  }
  for (const row of spendRows) {
    const found = entry(row.seat);
    if (row.source === 'measured') found.spend.measuredCents += Number(row.cents);
    else found.spend.estimatedCents += Number(row.cents);
    found.spend.runs += Number(row.runs);
  }
  return usage;
}

/** Only the agents named, for a person's page. */
export function usageFor(usage: Map<string, AgentUsage>, installationIds: string[]): Map<string, AgentUsage> {
  return new Map(installationIds.filter((id) => usage.has(id)).map((id) => [id, usage.get(id)!]));
}

export const usd = (cents: number) =>
  `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
