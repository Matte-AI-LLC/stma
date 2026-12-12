import { ACTIVE_AGENT_RUN_STATUSES } from '@bridge/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db';
import { agentInstallations, agentRuns, projects, runCheckpoints, users } from '../db/schema';
import { slicePage, type PageWindow, type Paged } from '../lib/pagination';

/**
 * The Evidence list: every run in a workspace or one of its projects, newest
 * first, each line leading to the run's own page (2026-12-05, the rail's Prove
 * group).
 *
 * A run's evidence had a page (`/app/teams/:slug/runs/:id`) and no list: the
 * map forgets a run after a day and the person page shows twelve, so a reviewer
 * looking for last Tuesday's delivery had to know its id. This is the list, and
 * deliberately only a list. It reads what the rows already hold and says where
 * each column came from: the checkpoint is the agent's own report, the pull
 * request and CI state are what a provider's webhook wrote, and nothing here is
 * a verdict. The verdict, with every line's source, is on the run's page.
 *
 * Read only by that page: no tool, hook or domain write calls it.
 */
export const EVIDENCE_PAGE_SIZE = 25;

export interface EvidenceRow {
  runId: string;
  name: string | null;
  status: string;
  live: boolean;
  agent: string;
  person: string | null;
  project: { slug: string; name: string } | null;
  branch: string | null;
  startedAt: Date;
  endedAt: Date | null;
  /** The newest delivery or tested checkpoint: what the agent reported, never verified here. */
  checkpoint: { kind: string; commit: string; clean: boolean; passed: number; failed: number } | null;
  /** What a provider's webhook wrote onto the run; null when none is linked. */
  pullRequest: string | null;
  ci: string | null;
}

const LIVE = ACTIVE_AGENT_RUN_STATUSES as readonly string[];

export async function runsWithEvidence(
  db: Db,
  teamId: string,
  projectId: string | null,
  w: PageWindow,
): Promise<Paged<EvidenceRow>> {
  const rows = await db
    .select({
      id: agentRuns.id,
      taskKey: agentRuns.taskKey,
      intent: agentRuns.intent,
      status: agentRuns.status,
      branch: agentRuns.branch,
      startedAt: agentRuns.startedAt,
      endedAt: agentRuns.endedAt,
      prState: agentRuns.prState,
      ciState: agentRuns.ciState,
      agent: agentInstallations.name,
      person: users.username,
      projectSlug: projects.slug,
      projectName: projects.name,
    })
    .from(agentRuns)
    .innerJoin(agentInstallations, eq(agentInstallations.id, agentRuns.installationId))
    .leftJoin(users, eq(users.id, agentInstallations.userId))
    .leftJoin(projects, eq(projects.id, agentRuns.projectId))
    .where(and(eq(agentRuns.teamId, teamId), projectId ? eq(agentRuns.projectId, projectId) : undefined))
    .orderBy(desc(agentRuns.startedAt), desc(agentRuns.id))
    .limit(w.limit)
    .offset(w.offset);
  const page = slicePage(rows, w);

  // The newest delivery or tested checkpoint of each run on this page: one
  // bounded read for at most a page of runs, newest first, first one wins.
  const ids = page.items.map((row) => row.id);
  const checkpoints = ids.length
    ? await db
        .select({
          runId: runCheckpoints.runId,
          kind: runCheckpoints.kind,
          commit: runCheckpoints.commitSha,
          clean: runCheckpoints.worktreeClean,
          tests: runCheckpoints.tests,
        })
        .from(runCheckpoints)
        .where(and(inArray(runCheckpoints.runId, ids), inArray(runCheckpoints.kind, ['delivery', 'tested'])))
        .orderBy(desc(runCheckpoints.createdAt))
    : [];
  const newest = new Map<string, EvidenceRow['checkpoint']>();
  for (const cp of checkpoints) {
    if (newest.has(cp.runId)) continue;
    const tests = Array.isArray(cp.tests) ? cp.tests : [];
    newest.set(cp.runId, {
      kind: cp.kind,
      commit: cp.commit,
      clean: cp.clean,
      passed: tests.filter((t) => t.state === 'passed').length,
      failed: tests.filter((t) => t.state === 'failed').length,
    });
  }

  return {
    ...page,
    items: page.items.map((row) => ({
      runId: row.id,
      name: row.taskKey ?? row.intent,
      status: row.status,
      live: LIVE.includes(row.status),
      agent: row.agent,
      person: row.person,
      project: row.projectSlug ? { slug: row.projectSlug, name: row.projectName ?? row.projectSlug } : null,
      branch: row.branch,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      checkpoint: newest.get(row.id) ?? null,
      pullRequest: row.prState,
      ci: row.ciState,
    })),
  };
}
