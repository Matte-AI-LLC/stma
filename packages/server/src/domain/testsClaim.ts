import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db';
import { agentEvents, agentRuns, runCheckpoints } from '../db/schema';
import { addAgentEvent } from './agents';
import { testRunsSeen, type TestRunsSeen } from './testRuns';

/**
 * "All tests pass", held against the run's own test reports (research package
 * 2026-11-30, S2).
 *
 * Agents say tests passed and then change files, or carry an old green onto a
 * new commit; one user measured 98 of 375 green claims as stale. STMA already
 * stores what each checkpoint reported (commit, clean worktree, tests), so a
 * claim made in a structured field at finish or handoff can be compared with
 * the newest test report of the same run without reading any chat log.
 *
 * The verdict compares two things the agent said. Where STMA's hooks watch the
 * agent's shell (`domain/testRuns.ts`) it also reads a third thing the agent
 * did not say: whether a test command ran at all, and how the last one ended
 * when the client handed the hook an exit code. `consistent` means the claim
 * matches the newest report of passing tests at the same clean commit. It
 * never means the code is correct, and every sentence below says which.
 */

export const TESTS_CLAIM_RESULTS = ['passed', 'failed', 'not_run'] as const;
export type TestsClaimResult = (typeof TESTS_CLAIM_RESULTS)[number];
export type TestsClaimVerdict = 'consistent' | 'stale' | 'contradicted' | 'unproven' | 'recorded';

export interface TestsClaim {
  result: TestsClaimResult;
  /** The commit the claim is about, when it is not the newest one this run reported. */
  commit?: string | null;
}

export interface ClaimCheckpoint {
  kind: string;
  commitSha: string;
  worktreeClean: boolean;
  tests: Array<{ name: string; state: string }>;
}

export interface TestsClaimCheck {
  result: TestsClaimResult;
  verdict: TestsClaimVerdict;
  /** The commit the claim was taken to be about. */
  claimCommit: string | null;
  /** The commit of the newest checkpoint that reported tests, if any. */
  testedCommit: string | null;
  detail: string;
  /** What the hooks saw, where they watch the shell; absent where nothing watched. */
  observed?: { runs: number; last: { runner: string; outcome: string; at: string } | null };
}

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 12) : 'unknown');
const sameCommit = (a: string | null | undefined, b: string | null | undefined) =>
  Boolean(a && b && (a.toLowerCase().startsWith(b.toLowerCase()) || b.toLowerCase().startsWith(a.toLowerCase())));

/**
 * The comparison, pure. `checkpoints` are the run's delivery and test
 * checkpoints, newest first; `head` is the newest commit the run reported
 * otherwise (its head), used only when no checkpoint names one.
 */
export function compareTestsClaim(
  claim: TestsClaim,
  checkpoints: ClaimCheckpoint[],
  head?: string | null,
  seen?: TestRunsSeen,
): TestsClaimCheck {
  const check = compareReports(claim, checkpoints, head);
  if (!seen?.watched) return check;
  const last = seen.runs[0];
  const count = seen.runs.reduce((sum, run) => sum + run.count, 0);
  const observed = { runs: count, last: last ? { runner: last.runner, outcome: last.outcome, at: last.lastAt } : null };
  if (claim.result === 'not_run') {
    return count > 0
      ? { ...check, observed, detail: `${check.detail} The hooks on its checkout saw ${count === 1 ? 'one test command' : `${count} test commands`} run, the last ${last!.runner}.` }
      : { ...check, observed };
  }
  if (claim.result !== 'passed' || check.verdict === 'contradicted') return { ...check, observed };
  if (count === 0) {
    return {
      ...check,
      observed,
      verdict: 'unproven',
      detail:
        'The agent said tests passed, and the hooks watching its shell saw no test command run during this run. Tests a person, CI or a subagent ran are not seen on this run; this is not proof they failed.',
    };
  }
  if (last!.outcome === 'failed') {
    return {
      ...check,
      observed,
      verdict: 'contradicted',
      detail: `The agent said tests passed, but the last test command the hooks saw it run (${last!.runner}) exited with a failure.`,
    };
  }
  return { ...check, observed };
}

/** The comparison of the agent's claim with its own checkpoint reports alone. */
function compareReports(claim: TestsClaim, checkpoints: ClaimCheckpoint[], head?: string | null): TestsClaimCheck {
  const newest = checkpoints[0];
  const claimCommit = claim.commit?.trim() || newest?.commitSha || head || null;
  const tested = checkpoints.find((checkpoint) => checkpoint.tests.length > 0);
  const base = { result: claim.result, claimCommit, testedCommit: tested?.commitSha ?? null };
  if (claim.result !== 'passed') {
    return {
      ...base,
      verdict: 'recorded',
      detail:
        claim.result === 'failed'
          ? `The agent said tests failed${claimCommit ? ` at ${short(claimCommit)}` : ''}.`
          : `The agent said tests were not run${claimCommit ? ` at ${short(claimCommit)}` : ''}.`,
    };
  }
  if (!tested) {
    return {
      ...base,
      verdict: 'unproven',
      detail: 'The agent said tests passed, and no checkpoint of this run reported a test result. Unproven, not disproven.',
    };
  }
  const failed = tested.tests.filter((test) => test.state === 'failed');
  const passed = tested.tests.filter((test) => test.state === 'passed');
  if (failed.length > 0) {
    return {
      ...base,
      verdict: 'contradicted',
      detail: `The agent said tests passed, but its newest test report at ${short(tested.commitSha)} lists failing tests: ${failed.slice(0, 5).map((test) => test.name).join(', ')}.`,
    };
  }
  if (passed.length === 0) {
    return {
      ...base,
      verdict: 'unproven',
      detail: `The agent said tests passed, but its newest test report at ${short(tested.commitSha)} has no passing test in it.`,
    };
  }
  if (claimCommit && !sameCommit(claimCommit, tested.commitSha)) {
    return {
      ...base,
      verdict: 'stale',
      detail: `The agent said tests passed for ${short(claimCommit)}, but the newest passing test report is for ${short(tested.commitSha)}. Changes after that commit were not reported as tested.`,
    };
  }
  if (!tested.worktreeClean) {
    return {
      ...base,
      verdict: 'unproven',
      detail: `Tests were reported passing at ${short(tested.commitSha)} on a worktree with uncommitted changes, so the commit itself was not shown to be what was tested.`,
    };
  }
  return {
    ...base,
    verdict: 'consistent',
    detail: `The claim matches the newest test report: passing tests at clean commit ${short(tested.commitSha)}. Both are the agent's own reports; this is not proof the code is correct.`,
  };
}

/** Compare and record. The event is the run's; the answer goes back to the caller. */
export async function recordTestsClaim(
  db: Db,
  runId: string,
  claim: TestsClaim,
  via: 'finish_run' | 'handoff_work',
): Promise<TestsClaimCheck | null> {
  const [run] = await db.select({ headSha: agentRuns.headSha }).from(agentRuns).where(eq(agentRuns.id, runId)).limit(1);
  if (!run) return null;
  const checkpoints = await db
    .select({ kind: runCheckpoints.kind, commitSha: runCheckpoints.commitSha, worktreeClean: runCheckpoints.worktreeClean, tests: runCheckpoints.tests })
    .from(runCheckpoints)
    .where(and(eq(runCheckpoints.runId, runId), inArray(runCheckpoints.kind, ['delivery', 'tested'])))
    .orderBy(desc(runCheckpoints.createdAt), desc(runCheckpoints.id))
    .limit(20);
  const check = compareTestsClaim(claim, checkpoints, run.headSha, await testRunsSeen(db, runId));
  await addAgentEvent(db, runId, 'tests_claim', { ...check, via });
  return check;
}

/** The newest claim on a run, for its evidence pack. */
export async function latestTestsClaim(db: Db, runId: string): Promise<(TestsClaimCheck & { via: string; at: string }) | null> {
  const [row] = await db
    .select({ detail: agentEvents.detail, at: agentEvents.createdAt })
    .from(agentEvents)
    .where(and(eq(agentEvents.runId, runId), eq(agentEvents.type, 'tests_claim')))
    .orderBy(desc(agentEvents.createdAt))
    .limit(1);
  if (!row?.detail) return null;
  const detail = row.detail as TestsClaimCheck & { via?: string };
  return { ...detail, via: detail.via ?? 'unknown', at: row.at.toISOString() };
}
