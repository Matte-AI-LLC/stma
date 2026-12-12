import type { TestRunObservation, TestRunner, TestRunOutcome } from '@bridge/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { agentEvents } from '../db/schema';

/**
 * Test commands the hook saw an agent run (2026-12-05), kept beside the run.
 *
 * One row per run and runner: the newest outcome, how many times, and when
 * last. An agent that runs `npm test` forty times leaves one row, so the
 * per-run event cap is never spent on it. `tests_watched` is written once per
 * run by a hook that watches, so "no test run seen" can be told apart from
 * "nobody was watching", which is every MCP-only agent.
 */

export interface ObservedTestRun {
  runner: TestRunner;
  outcome: TestRunOutcome;
  count: number;
  lastAt: string;
}

export interface TestRunsSeen {
  /** A hook that watches the shell for test commands reported on this run (or the run it was rotated from). */
  watched: boolean;
  /** Newest first. */
  runs: ObservedTestRun[];
}

export async function recordTestObservation(
  db: Db,
  runId: string,
  input: { testsWatched?: boolean; testRun?: TestRunObservation },
  now = new Date(),
): Promise<void> {
  if (!input.testsWatched && !input.testRun) return;
  const rows = await db
    .select({ id: agentEvents.id, type: agentEvents.type, detail: agentEvents.detail })
    .from(agentEvents)
    .where(and(eq(agentEvents.runId, runId), inArray(agentEvents.type, ['tests_watched', 'test_run_observed'])));
  if (input.testsWatched && !rows.some((row) => row.type === 'tests_watched')) {
    await db.insert(agentEvents).values({ runId, type: 'tests_watched', detail: {}, createdAt: now });
  }
  const seen = input.testRun;
  if (!seen) return;
  const existing = rows.find((row) => row.type === 'test_run_observed' && (row.detail as { runner?: string } | null)?.runner === seen.runner);
  if (existing) {
    const before = existing.detail as Partial<ObservedTestRun>;
    await db
      .update(agentEvents)
      .set({ detail: { runner: seen.runner, outcome: seen.outcome, count: (before.count ?? 1) + 1, lastAt: now.toISOString() } })
      .where(eq(agentEvents.id, existing.id));
  } else {
    await db.insert(agentEvents).values({
      runId,
      type: 'test_run_observed',
      detail: { runner: seen.runner, outcome: seen.outcome, count: 1, lastAt: now.toISOString() },
      createdAt: now,
    });
  }
}

/**
 * What the hooks saw for a run and the runs it was rotated from: a Native Work
 * accept closes the hook's run and starts a successor, and tests run before
 * that were still run in this session.
 */
export async function testRunsSeen(db: Db, runId: string): Promise<TestRunsSeen> {
  const rows = await db
    .select({ type: agentEvents.type, detail: agentEvents.detail })
    .from(agentEvents)
    .where(
      and(
        sql`${agentEvents.runId} in (
          with recursive chain(id, depth) as (
            select ${runId}::uuid, 0
            union all
            select r.id, chain.depth + 1 from agent_runs r join chain on r.rotated_to_run_id = chain.id where chain.depth < 20
          )
          select chain.id from chain
        )`,
        inArray(agentEvents.type, ['tests_watched', 'test_run_observed']),
      ),
    );
  const runs = rows
    .filter((row) => row.type === 'test_run_observed' && row.detail)
    .map((row) => row.detail as ObservedTestRun)
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  return { watched: rows.some((row) => row.type === 'tests_watched'), runs };
}
