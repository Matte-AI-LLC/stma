import { compareSnapshots, snapshotSchema } from '@bridge/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db';
import { agentInstallations, agentRuns, runCheckpoints, snapshots, tokens } from '../db/schema';
import { pendingHandoffs } from '../lib/sessions';
import { recentProjectNotes, unreadProjectNotes } from './projectNotes';
import { latestTestsClaim } from './testsClaim';

/**
 * "Continue from here" (research package 2026-11-30, S4): the pieces STMA
 * already holds about a project, read once for the person picking it up on
 * another machine. The newest work this person did there from another
 * connection, the checkpoint it last reported, the handoffs waiting, the notes
 * this connection has not read, and how this machine's environment differs.
 *
 * It carries nothing new. Code moves through git; a client's own session files
 * and uncommitted changes never reach STMA, and the answer says both, because
 * the one thing worse than a missing piece is a summary that implies it is
 * there.
 */

export const NOT_CARRIED = [
  'Uncommitted changes on the other machine: STMA only knows whether the last checkpoint reported a clean worktree.',
  "The other client's conversation and session files: STMA has what was written to it (handoffs, notes, checkpoints), not the chat.",
];

const GIT_BRANCH = /^[\w./@+-]{1,200}$/;

export interface ContinuationInput {
  userId: string;
  teamId: string;
  project: { id: string; slug: string; name: string };
  /** The connection asking; null for a browser. */
  tokenId: string | null;
  installationId: string | null;
  /**
   * The installations that are this connection: its own, and for a legacy
   * token the one it was given on first use (`mcp:<token>`), which carries no
   * device label of its own.
   */
  ownInstallationIds: string[];
  deviceLabel: string | null;
  /**
   * The project page's card: it shows the newest run and its checkpoint, and
   * the page already lists the handoffs and the notes, so they are not read.
   */
  lean?: boolean;
  /**
   * Only these runs: a work item's page asks where this person's work on that
   * item stands, not on the whole project. The tool never passes it, so
   * `get_continuation` answers exactly as before.
   */
  runIds?: readonly string[];
}

const LEGACY_FINGERPRINT = /^mcp:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 12) : null);

export async function continuationFor(db: Db, input: ContinuationInput) {
  const viewer = { userId: input.userId, origin: input.tokenId, installationId: input.installationId, listensFor: null };
  const waiting = (input.lean ? [] : await pendingHandoffs(db, [input.teamId], viewer, 5, input.project.id))
    .filter((h) => !h.here && (!h.assignedTo || h.forThisAgent || !input.installationId))
    .map((h) => ({
      sessionId: h.sessionId,
      kind: h.kind,
      state: h.state ?? null,
      title: h.title,
      from: h.from,
      branch: h.branch,
      forThisAgent: h.forThisAgent,
      mine: h.mine,
      at: h.at.toISOString(),
    }));

  // The newest work in this project by this person on another machine: what
  // "where did I leave off" means when the question is asked on this one. The
  // machine is the device label, because a checkout's hooks run under a local
  // adapter of their own and its runs are this machine's, not another's. With
  // no label to go by, another connection; with nothing elsewhere, the newest.
  const rows = await db
    .select({
      run: agentRuns,
      agent: agentInstallations.name,
      device: agentInstallations.deviceLabel,
      fingerprint: agentInstallations.deviceFingerprint,
    })
    .from(agentRuns)
    .innerJoin(agentInstallations, eq(agentRuns.installationId, agentInstallations.id))
    .where(
      and(
        eq(agentInstallations.userId, input.userId),
        eq(agentRuns.projectId, input.project.id),
        input.runIds ? inArray(agentRuns.id, [...input.runIds]) : undefined,
      ),
    )
    .orderBy(desc(agentRuns.lastHeartbeatAt))
    .limit(20);
  // A legacy token's installation has no device label; its machine is the
  // token's name, the same fallback a credential's own grant uses.
  const legacyTokens = [...new Set(rows.map((row) => (row.device ? null : LEGACY_FINGERPRINT.exec(row.fingerprint)?.[1] ?? null)).filter((id): id is string => Boolean(id)))];
  const tokenNames = legacyTokens.length
    ? new Map((await db.select({ id: tokens.id, name: tokens.name }).from(tokens).where(and(inArray(tokens.id, legacyTokens), eq(tokens.userId, input.userId)))).map((t) => [t.id, t.name]))
    : new Map<string, string>();
  const recent = rows.map((row) => {
    const legacy = row.device ? null : LEGACY_FINGERPRINT.exec(row.fingerprint)?.[1];
    const named = legacy ? tokenNames.get(legacy)?.split(' · ')[0]?.trim() : null;
    return { ...row, device: row.device ?? (named || null) };
  });
  const own = new Set(input.ownInstallationIds);
  const sameMachine = (row: (typeof recent)[number]) =>
    own.has(row.run.installationId) || Boolean(input.deviceLabel && row.device && row.device === input.deviceLabel);
  const elsewhere = recent.find((row) => !sameMachine(row)) ?? recent[0];

  let lastWork = null as null | {
    runId: string;
    fromThisMachine: boolean;
    agent: string;
    device: string | null;
    task: string | null;
    intent: string | null;
    branch: string | null;
    status: string;
    lastActivityAt: string;
    checkpoint: null | { kind: string; commit: string; clean: boolean; tests: { passed: number; failed: number; notRun: number }; at: string };
    testsClaim: null | { verdict: string; detail: string };
  };
  if (elsewhere) {
    const [checkpoint] = await db
      .select()
      .from(runCheckpoints)
      .where(eq(runCheckpoints.runId, elsewhere.run.id))
      .orderBy(desc(runCheckpoints.createdAt), desc(runCheckpoints.id))
      .limit(1);
    const claim = await latestTestsClaim(db, elsewhere.run.id);
    const tests = checkpoint?.tests ?? [];
    lastWork = {
      runId: elsewhere.run.id,
      fromThisMachine: sameMachine(elsewhere),
      agent: elsewhere.agent,
      device: elsewhere.device,
      task: elsewhere.run.taskKey,
      intent: elsewhere.run.intent,
      branch: elsewhere.run.branch,
      status: elsewhere.run.status,
      lastActivityAt: elsewhere.run.lastHeartbeatAt.toISOString(),
      checkpoint: checkpoint
        ? {
            kind: checkpoint.kind,
            commit: checkpoint.commitSha,
            clean: checkpoint.worktreeClean,
            tests: {
              passed: tests.filter((t) => t.state === 'passed').length,
              failed: tests.filter((t) => t.state === 'failed').length,
              notRun: tests.filter((t) => t.state === 'not_run').length,
            },
            at: checkpoint.createdAt.toISOString(),
          }
        : null,
      testsClaim: claim ? { verdict: claim.verdict, detail: claim.detail } : null,
    };
  }

  // This machine against the machine the work was last on, when both have a
  // snapshot of this project. Device labels are the caller's, as everywhere.
  let environment = null as null | { here: string; there: string; differences: number; summary: string[] } | { unavailable: string };
  const thereDevice = lastWork?.device ?? null;
  if (input.deviceLabel && thereDevice && thereDevice !== input.deviceLabel) {
    const newest = async (device: string) =>
      (await db
        .select()
        .from(snapshots)
        .where(and(eq(snapshots.userId, input.userId), eq(snapshots.projectId, input.project.id), eq(snapshots.deviceLabel, device)))
        .orderBy(desc(snapshots.createdAt))
        .limit(1))[0];
    const [here, there] = [await newest(input.deviceLabel), await newest(thereDevice)];
    const a = here ? snapshotSchema.safeParse(here.data) : null;
    const b = there ? snapshotSchema.safeParse(there.data) : null;
    if (a?.success && b?.success) {
      const diff = compareSnapshots(a.data, b.data, { a: input.deviceLabel, b: thereDevice });
      environment = { here: input.deviceLabel, there: thereDevice, differences: diff.totalDifferences, summary: diff.summary.slice(0, 5) };
    } else {
      environment = {
        unavailable: `No ${!here ? `snapshot from ${input.deviceLabel}` : `snapshot from ${thereDevice}`} of this project yet; push_snapshot on that machine makes the comparison possible.`,
      };
    }
  }

  const unread = input.tokenId
    ? await unreadProjectNotes(db, { teamIds: [input.teamId], projectId: input.project.id, readerTokenId: input.tokenId, origins: [input.tokenId], userId: input.userId })
    : { items: [], total: 0 };
  const newestNotes = unread.items.length
    ? unread.items.slice(0, 3).map((note) => ({ id: note.id, title: note.title, author: note.author, device: note.device, at: note.at }))
    : input.lean
      ? []
      : (await recentProjectNotes(db, input.project.id, 3)).map((row) => ({ id: row.note.id, title: row.note.title, author: row.author, device: row.note.deviceLabel, at: row.note.createdAt.toISOString() }));

  const steps: string[] = [];
  const branch = lastWork?.branch && GIT_BRANCH.test(lastWork.branch) ? lastWork.branch : null;
  if (lastWork?.checkpoint && !lastWork.checkpoint.clean) {
    steps.push(
      `The last checkpoint from ${lastWork.device ?? 'the other machine'} reported uncommitted changes at ${short(lastWork.checkpoint.commit)}. They are not in any commit STMA knows: commit and push them there first, or they stay on that machine.`,
    );
  }
  if (branch && !lastWork?.fromThisMachine) {
    steps.push(`Fetch and switch to the branch the work was on: git fetch, then git switch ${branch}.`);
  }
  if (lastWork?.checkpoint) {
    steps.push(`The last reported commit is ${short(lastWork.checkpoint.commit)} (${lastWork.checkpoint.kind}); compare it with git log after fetching.`);
  }
  if (waiting.length) steps.push(`${waiting.length} handoff(s) or assignment(s) wait here; update_handoff accepts one.`);
  if (unread.total) steps.push(`${unread.total} project note(s) not read on this connection; list_project_notes reads them.`);
  if (environment && 'differences' in environment && environment.differences > 0) {
    steps.push(`This machine differs from ${environment.there} in ${environment.differences} place(s); compare_env shows them.`);
  }

  return {
    project: { slug: input.project.slug, name: input.project.name },
    lastWork,
    waiting,
    notes: { unread: unread.total, newest: newestNotes },
    environment,
    steps,
    notCarried: NOT_CARRIED,
  };
}
