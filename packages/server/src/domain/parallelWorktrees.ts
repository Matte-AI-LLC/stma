import { ACTIVE_AGENT_RUN_STATUSES } from '@bridge/shared';
import { and, desc, eq, inArray, isNotNull, ne, or } from 'drizzle-orm';
import type { Db } from '../db';
import { agentInstallations, agentRuns } from '../db/schema';

/**
 * Two live runs of one person's project on one machine, in two worktrees
 * (research package 2026-11-30, S3, first version: say so).
 *
 * A worktree keeps files apart, and that is all it keeps apart. Two checkouts
 * of the same project on one machine start the same dev server on the same
 * port, run migrations against the same local database and share caches and
 * lock files; people running parallel agent sessions found it the hard way.
 * STMA cannot see a port or a database. What it does know is that two of the
 * person's live runs in one project report different worktrees on what their
 * installations call the same machine, and that is worth one sentence at the
 * start of the second run.
 *
 * "The same machine" is the same installation (one Codex identity serves every
 * checkout on a machine) or the same device label, which is a person's word for
 * a machine: two machines given one label read as one, and the sentence says
 * where the comparison came from.
 */

export const PARALLEL_WORKTREE_NOTE =
  'Worktrees keep files apart, not ports, databases, caches or other local services: a dev server, a test database or a lock file started in one can collide with the same one started in another. STMA sees only that these runs report one machine and different worktrees; it does not see ports or databases.';

export interface ParallelWorktreeRun {
  runId: string;
  agent: string;
  device: string | null;
  worktree: string;
  branch: string | null;
  task: string | null;
}

export async function sameMachineWorktrees(
  db: Db,
  run: { id: string; installationId: string; projectId: string | null; worktree: string | null },
): Promise<ParallelWorktreeRun[]> {
  if (!run.projectId || !run.worktree) return [];
  const [own] = await db
    .select({ userId: agentInstallations.userId, device: agentInstallations.deviceLabel })
    .from(agentInstallations)
    .where(eq(agentInstallations.id, run.installationId))
    .limit(1);
  if (!own) return [];
  const rows = await db
    .select({
      runId: agentRuns.id,
      agent: agentInstallations.name,
      device: agentInstallations.deviceLabel,
      worktree: agentRuns.worktree,
      branch: agentRuns.branch,
      task: agentRuns.taskKey,
    })
    .from(agentRuns)
    .innerJoin(agentInstallations, eq(agentRuns.installationId, agentInstallations.id))
    .where(
      and(
        eq(agentInstallations.userId, own.userId),
        eq(agentRuns.projectId, run.projectId),
        ne(agentRuns.id, run.id),
        inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES]),
        isNotNull(agentRuns.worktree),
        ne(agentRuns.worktree, run.worktree),
        or(
          eq(agentRuns.installationId, run.installationId),
          own.device ? eq(agentInstallations.deviceLabel, own.device) : undefined,
        ),
      ),
    )
    .orderBy(desc(agentRuns.lastHeartbeatAt))
    .limit(5);
  return rows.map((row) => ({ ...row, worktree: row.worktree! }));
}

// A worktree path and a branch are client reports; the sentence they go into
// lands in an agent's context through the hook, so they stay on one line.
const plain = (value: string, max = 160) => value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);

/** The advisory both start doors return, or undefined when there is nothing to say. */
export function parallelWorktreeAdvice(runs: ParallelWorktreeRun[]) {
  if (runs.length === 0) return undefined;
  const named = runs
    .slice(0, 3)
    .map((run) => `${plain(run.agent, 80)} in ${plain(run.worktree)}${run.branch ? ` on ${plain(run.branch, 120)}` : ''}`)
    .join('; ');
  return {
    runs,
    summary: `${runs.length} other live run(s) of yours in this project report the same machine and another worktree: ${named}.`,
    note: PARALLEL_WORKTREE_NOTE,
  };
}
