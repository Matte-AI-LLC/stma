import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../db';
import { agentEvents, agentInstallations, agentRuns } from '../db/schema';
import { addAgentEvent, rotatedAnswer, runForOwner } from './agents';

/**
 * What the opt-in branch guard reports about a run (`cli/src/branchGuard.ts`).
 *
 * The guard decides on the machine, in a git pre-commit hook, and needs no
 * server to refuse a commit. These reports exist so the run's record says
 * which branch its checkout was held to and when a commit was refused on
 * another one: the run page, its evidence pack and the agent map read them.
 * Every report is the client's word; the hook can be skipped with
 * `--no-verify`, which leaves nothing to report.
 */

export const BRANCH_GUARD_EVENTS = ['set', 'cleared', 'refused'] as const;
export type BranchGuardEvent = (typeof BRANCH_GUARD_EVENTS)[number];

/** Same refusal reported again within this window is one moment, as policy violations are. */
export const BRANCH_REFUSAL_DEDUPE_MS = 10 * 60_000;

const LIVE = ['starting', 'active', 'waiting', 'blocked'];

export interface BranchGuardInput {
  event: BranchGuardEvent;
  branch: string | null;
  current?: string | null;
}

export async function recordBranchGuard(db: Db, runId: string, userId: string, input: BranchGuardInput) {
  const found = await runForOwner(db, runId, userId);
  if (!found || found.installation.revokedAt) return undefined;
  if (found.run.rotatedToRunId) return rotatedAnswer(db, runId, found.run.rotatedToRunId);
  if (!LIVE.includes(found.run.status)) return undefined;

  if (input.event === 'refused') {
    const [latest] = await db
      .select()
      .from(agentEvents)
      .where(and(eq(agentEvents.runId, runId), eq(agentEvents.type, 'branch_guard_refused')))
      .orderBy(desc(agentEvents.createdAt))
      .limit(1);
    const previous = latest?.detail as { expected?: string | null; current?: string | null } | null;
    const deduped = Boolean(
      latest &&
        previous?.expected === input.branch &&
        previous?.current === (input.current ?? null) &&
        Date.now() - latest.createdAt.getTime() < BRANCH_REFUSAL_DEDUPE_MS,
    );
    if (!deduped) {
      await addAgentEvent(db, runId, 'branch_guard_refused', {
        expected: input.branch,
        current: input.current ?? null,
        installationId: found.installation.id,
      });
    }
    const [beside] = found.installation.companionOf
      ? await db
          .select({ name: agentInstallations.name })
          .from(agentInstallations)
          .where(eq(agentInstallations.id, found.installation.companionOf))
          .limit(1)
      : [];
    return {
      recorded: !deduped,
      deduped,
      agentName: beside ? `${beside.name} (via its adapter ${found.installation.name})` : found.installation.name,
      scope: { teamId: found.run.teamId, projectId: found.run.projectId },
    };
  }

  const branch = input.event === 'set' ? input.branch : null;
  if (found.run.allowedBranch === branch) {
    return { recorded: false, deduped: true, agentName: found.installation.name, scope: { teamId: found.run.teamId, projectId: found.run.projectId } };
  }
  await db.update(agentRuns).set({ allowedBranch: branch }).where(eq(agentRuns.id, runId));
  await addAgentEvent(db, runId, input.event === 'set' ? 'branch_guard_set' : 'branch_guard_cleared', {
    branch,
    installationId: found.installation.id,
  });
  return { recorded: true, deduped: false, agentName: found.installation.name, scope: { teamId: found.run.teamId, projectId: found.run.projectId } };
}

/** The guard's record for one run, for its evidence pack: what it was held to and the refusals. */
export async function branchGuardForRun(db: Db, runId: string, allowedBranch: string | null) {
  const refusals = await db
    .select({ detail: agentEvents.detail, at: agentEvents.createdAt })
    .from(agentEvents)
    .where(and(eq(agentEvents.runId, runId), eq(agentEvents.type, 'branch_guard_refused')))
    .orderBy(desc(agentEvents.createdAt))
    .limit(20);
  return {
    allowedBranch,
    refusals: refusals.map((row) => ({
      expected: (row.detail as { expected?: string | null } | null)?.expected ?? null,
      current: (row.detail as { current?: string | null } | null)?.current ?? null,
      at: row.at.toISOString(),
    })),
  };
}
