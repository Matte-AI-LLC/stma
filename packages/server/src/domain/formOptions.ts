import { and, asc, desc, eq, exists, isNotNull, isNull, ne, notExists, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Db } from '../db';
import {
  activity,
  agentEvents,
  agentInstallations,
  agentRuns,
  debugSessions,
  handoffs,
  knowledgeAudienceProjects,
  knowledgeItems,
  knowledgeVersions,
  memberships,
  projects,
  providerObservations,
  repositoryBindings,
  runCheckpoints,
  tokens,
  users,
  workDependencies,
  workItems,
  workLinks,
  workRevisions,
} from '../db/schema';
import { knowledgeReadableBy } from './knowledgeAccess';
import { timeAgo } from '../lib/format';

/*
 * What a console form can offer instead of asking a person to type it
 * (2026-12-03, the owner's word: a form that wants a UUID, a commit or the
 * exact name a provider reports reads as manual work and scares people off).
 *
 * Every reader answers from rows the product already stores, bounded and
 * newest first, for the page that draws the form. No tool, hook or domain
 * write calls this module, which is why it is listed under consoleOnly in
 * acceptance/tiers.json and can sit beside surface files without owing a lab
 * round.
 *
 * An option is a suggestion, never a permission. The write behind each form
 * checks what it is given exactly as it did before, so an option that went
 * stale between drawing the page and pressing the button is refused in the
 * form's own words.
 */

/** A choice a form offers: the value it posts and the words a person reads. */
export interface FormChoice {
  value: string;
  label: string;
}

const PROVIDER_WORDS: Record<string, string> = { github: 'GitHub', 'azure-devops': 'Azure DevOps' };

function short(text: string, max = 70): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** An aggregate timestamp arrives as a Date from one driver and a string from another. */
function when(value: unknown): string {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  return (date && !Number.isNaN(date.getTime()) ? timeAgo(date) : null) ?? 'at an unknown time';
}

/**
 * Workflow and pipeline names a provider has reported in this project,
 * newest first: the names a provider-check criterion has to spell exactly.
 * One letter off and the criterion never matches anything.
 */
export async function providerSubjects(db: Db, projectId: string, limit = 30): Promise<FormChoice[]> {
  const last = sql<unknown>`max(${providerObservations.observedAt})`;
  const rows = await db
    .select({ provider: repositoryBindings.provider, name: providerObservations.subjectName, last })
    .from(providerObservations)
    .innerJoin(repositoryBindings, eq(repositoryBindings.id, providerObservations.bindingId))
    .where(and(eq(providerObservations.projectId, projectId), isNotNull(providerObservations.subjectName)))
    .groupBy(repositoryBindings.provider, providerObservations.subjectName)
    .orderBy(desc(last))
    .limit(limit);
  return rows.map((row) => ({
    value: row.name!,
    label: `${PROVIDER_WORDS[row.provider] ?? row.provider}, last reported ${when(row.last)}`,
  }));
}

/** Labels already on this project's work, so a new one is spelled like the old ones. */
export async function workLabels(db: Db, projectId: string, limit = 40): Promise<string[]> {
  const rows = await db
    .select({ labels: workItems.labels })
    .from(workItems)
    .where(and(eq(workItems.projectId, projectId), isNull(workItems.archivedAt)))
    .orderBy(desc(workItems.updatedAt))
    .limit(300);
  const seen = new Set<string>();
  for (const row of rows) for (const label of row.labels ?? []) seen.add(label);
  return [...seen].sort((a, b) => a.localeCompare(b)).slice(0, limit);
}

/**
 * The other work of this project one work may depend on: not itself, not
 * archived, not already a dependency. Whether it would close a cycle is the
 * write's question, answered in its own words.
 */
export async function dependencyChoices(
  db: Db,
  scope: { projectId: string; workId: string },
  limit = 100,
): Promise<FormChoice[]> {
  const rows = await db
    .select({ key: workItems.displayKey, title: workRevisions.title, state: workItems.state })
    .from(workItems)
    .innerJoin(
      workRevisions,
      and(eq(workRevisions.workId, workItems.id), eq(workRevisions.revision, workItems.specRevision)),
    )
    .where(
      and(
        eq(workItems.projectId, scope.projectId),
        ne(workItems.id, scope.workId),
        isNull(workItems.archivedAt),
        notExists(
          db
            .select({ one: sql`1` })
            .from(workDependencies)
            .where(and(eq(workDependencies.workId, scope.workId), eq(workDependencies.dependsOnId, workItems.id))),
        ),
      ),
    )
    .orderBy(desc(workItems.number))
    .limit(limit);
  return rows.map((row) => ({ value: row.key, label: `${row.key}: ${short(row.title)} (${row.state.replace(/_/g, ' ')})` }));
}

export type LinkKind = 'run' | 'assignment' | 'handoff' | 'knowledge';

export interface LinkChoice {
  kind: LinkKind;
  id: string;
  label: string;
}

/** A handoff's sender run has at most one current Work link. Reading a suggestion never files it. */
export async function suggestedHandoffLinks(
  db: Db,
  teamId: string,
  projectId: string,
  target: { workId: string; handoffId?: string } | { handoffId: string; workId?: string },
) {
  const filed = alias(workLinks, 'filed_handoff');
  // A branchless handoff can have no checkpoint. Its sender still recorded this
  // exact session in the run's handoff event; a shared branch or title proves nothing.
  const sentFromRun = exists(
    db.select({ id: agentEvents.id }).from(agentEvents).where(and(
      eq(agentEvents.runId, workLinks.runId),
      eq(agentEvents.type, 'work_handed_off'),
      sql`${agentEvents.detail}->>'sessionId' = ${handoffs.sessionId}::text`,
    )),
  );
  const notFiled = notExists(
    db.select({ id: filed.id }).from(filed)
      .where(and(eq(filed.handoffId, handoffs.id), isNull(filed.supersededAt))),
  );
  return db
    .select({ handoffId: handoffs.id, sessionId: handoffs.sessionId, title: debugSessions.title, key: workItems.displayKey })
    .from(handoffs)
    .innerJoin(debugSessions, eq(debugSessions.id, handoffs.sessionId))
    .leftJoin(runCheckpoints, eq(runCheckpoints.id, handoffs.checkpointId))
    .innerJoin(workLinks, and(
      eq(workLinks.teamId, teamId),
      eq(workLinks.projectId, projectId),
      eq(workLinks.kind, 'run'),
      isNull(workLinks.supersededAt),
      or(eq(workLinks.runId, runCheckpoints.runId), and(isNull(handoffs.checkpointId), sentFromRun)),
    ))
    .innerJoin(workItems, eq(workItems.id, workLinks.workId))
    .where(and(
      eq(debugSessions.teamId, teamId),
      eq(debugSessions.projectId, projectId),
      eq(handoffs.kind, 'handoff'),
      target.workId ? eq(workLinks.workId, target.workId) : undefined,
      target.handoffId ? eq(handoffs.id, target.handoffId) : undefined,
      isNull(workItems.archivedAt),
      notInArray(workItems.state, ['accepted', 'cancelled']),
      notFiled,
    ))
    .orderBy(desc(handoffs.createdAt), handoffs.id)
    .limit(15);
}

/**
 * Records one work may link, read the way the link itself reads them: a run,
 * an assignment or a handoff of this project that no work holds yet (each
 * belongs to one work at a time), and Knowledge whose current published
 * version reaches this project and is not linked to this work already.
 */
export async function linkChoices(
  db: Db,
  scope: { teamId: string; projectId: string; workId: string; readerId: string },
  limit = 15,
): Promise<LinkChoice[]> {
  const unheld = (column: typeof workLinks.runId | typeof workLinks.handoffId, id: typeof agentRuns.id | typeof handoffs.id) =>
    notExists(
      db
        .select({ one: sql`1` })
        .from(workLinks)
        .where(and(eq(column, id), isNull(workLinks.supersededAt))),
    );
  const runs = await db
    .select({
      id: agentRuns.id,
      agent: agentInstallations.name,
      taskKey: agentRuns.taskKey,
      intent: agentRuns.intent,
      status: agentRuns.status,
      startedAt: agentRuns.startedAt,
    })
    .from(agentRuns)
    .innerJoin(agentInstallations, eq(agentInstallations.id, agentRuns.installationId))
    .where(and(eq(agentRuns.teamId, scope.teamId), eq(agentRuns.projectId, scope.projectId), unheld(workLinks.runId, agentRuns.id)))
    .orderBy(desc(agentRuns.startedAt))
    .limit(limit);
  const offers = await db
    .select({
      id: handoffs.id,
      kind: handoffs.kind,
      state: handoffs.state,
      title: debugSessions.title,
      target: agentInstallations.name,
    })
    .from(handoffs)
    .innerJoin(debugSessions, eq(debugSessions.id, handoffs.sessionId))
    .leftJoin(agentInstallations, eq(agentInstallations.id, handoffs.targetInstallationId))
    .where(
      and(
        eq(debugSessions.teamId, scope.teamId),
        eq(debugSessions.projectId, scope.projectId),
        unheld(workLinks.handoffId, handoffs.id),
      ),
    )
    .orderBy(desc(handoffs.createdAt))
    .limit(limit);
  const knowledge = await db
    .select({ id: knowledgeItems.id, key: knowledgeItems.stableKey, title: knowledgeVersions.title })
    .from(knowledgeItems)
    .innerJoin(knowledgeVersions, eq(knowledgeVersions.id, knowledgeItems.currentVersionId))
    .where(
      and(
        eq(knowledgeItems.teamId, scope.teamId),
        eq(knowledgeItems.state, 'active'),
        eq(knowledgeVersions.status, 'published'),
        knowledgeReadableBy(scope.readerId),
        or(
          eq(knowledgeVersions.audienceType, 'workspace_members'),
          exists(
            db
              .select({ one: sql`1` })
              .from(knowledgeAudienceProjects)
              .where(
                and(
                  eq(knowledgeAudienceProjects.versionId, knowledgeVersions.id),
                  eq(knowledgeAudienceProjects.teamId, scope.teamId),
                  eq(knowledgeAudienceProjects.projectId, scope.projectId),
                ),
              ),
          ),
        ),
        notExists(
          db
            .select({ one: sql`1` })
            .from(workLinks)
            .where(
              and(
                eq(workLinks.knowledgeItemId, knowledgeItems.id),
                eq(workLinks.workId, scope.workId),
                isNull(workLinks.supersededAt),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(knowledgeVersions.title))
    .limit(limit * 2);
  return [
    ...runs.map((run) => ({
      kind: 'run' as const,
      id: run.id,
      label: `${run.agent}: ${short(run.taskKey ?? run.intent ?? 'untitled run', 60)} (${run.status}, started ${when(run.startedAt)})`,
    })),
    ...offers.map((offer) => ({
      kind: (offer.kind === 'assignment' ? 'assignment' : 'handoff') as LinkKind,
      id: offer.id,
      label: `${short(offer.title, 60)} (${offer.state.replace(/_/g, ' ')}${offer.target ? `, to ${offer.target}` : ''})`,
    })),
    ...knowledge.map((item) => ({ kind: 'knowledge' as const, id: item.id, label: `${short(item.title, 60)} (${item.key})` })),
  ];
}

/**
 * Current published Knowledge of a workspace, for "conflicts with": the
 * value is the published version a draft names, the label what a person
 * recognises it by.
 */
export async function publishedKnowledge(db: Db, teamId: string, limit = 200): Promise<FormChoice[]> {
  const rows = await db
    .select({
      versionId: knowledgeVersions.id,
      key: knowledgeItems.stableKey,
      title: knowledgeVersions.title,
      publication: knowledgeVersions.publication,
    })
    .from(knowledgeItems)
    .innerJoin(knowledgeVersions, eq(knowledgeVersions.id, knowledgeItems.currentVersionId))
    .where(and(eq(knowledgeItems.teamId, teamId), eq(knowledgeItems.state, 'active'), eq(knowledgeVersions.status, 'published')))
    .orderBy(asc(knowledgeVersions.title))
    .limit(limit);
  return rows.map((row) => ({
    value: row.versionId,
    label: `${short(row.title)} (${row.key}${row.publication ? `, publication ${row.publication}` : ''})`,
  }));
}

/**
 * What state a stable key is in, or null when no record holds it.
 * `unavailable` is a record the reader may not read (restricted): the key is
 * taken, and nothing more is said about what holds it.
 */
export async function knowledgeKeyState(db: Db, teamId: string, key: string, readerId: string): Promise<string | null> {
  const [row] = await db
    .select({ state: knowledgeItems.state, readable: sql<boolean>`${knowledgeReadableBy(readerId)}` })
    .from(knowledgeItems)
    .where(and(eq(knowledgeItems.teamId, teamId), eq(knowledgeItems.stableKey, key)))
    .limit(1);
  if (!row) return null;
  return row.readable || row.state === 'deleted' ? row.state : 'unavailable';
}

/** The repository identities this workspace's projects are bound to. */
export async function repositoryIdentities(db: Db, teamId: string, limit = 100): Promise<string[]> {
  const rows = await db
    .selectDistinct({ identity: projects.repositoryIdentity })
    .from(projects)
    .where(and(eq(projects.teamId, teamId), isNotNull(projects.repositoryIdentity)))
    .orderBy(asc(projects.repositoryIdentity))
    .limit(limit);
  return rows.map((row) => row.identity!);
}

/** `github.com/acme/api` as the `acme/api` the GitHub connection takes. */
export function githubRepositories(identities: readonly string[]): string[] {
  return identities
    .filter((identity) => identity.startsWith('github.com/'))
    .map((identity) => identity.slice('github.com/'.length))
    .filter((repo) => /^[^/]+\/[^/]+$/.test(repo));
}

/** An Azure DevOps identity as the `organization/project/repo` its connection takes. */
export function azureRepositories(identities: readonly string[]): string[] {
  return identities.flatMap((identity) => {
    const https = /^dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+)$/.exec(identity);
    const ssh = /^ssh\.dev\.azure\.com\/v3\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(identity);
    const parts = https ?? ssh;
    return parts ? [`${parts[1]}/${parts[2]}/${parts[3]}`] : [];
  });
}

/**
 * Commits an agent reported from a clean checkout, newest first, one row per
 * commit: what a Knowledge import can name as its source. A checkpoint is the
 * agent's report, so the label says who reported it and when.
 */
export async function reportedCommits(
  db: Db,
  scope: { teamId: string; repository?: string | null },
  limit = 12,
): Promise<FormChoice[]> {
  const rows = await db
    .select({
      sha: runCheckpoints.commitSha,
      repository: runCheckpoints.repositoryIdentity,
      agent: agentInstallations.name,
      at: runCheckpoints.createdAt,
    })
    .from(runCheckpoints)
    .innerJoin(agentInstallations, eq(agentInstallations.id, runCheckpoints.installationId))
    .where(
      and(
        eq(runCheckpoints.teamId, scope.teamId),
        eq(runCheckpoints.worktreeClean, true),
        scope.repository ? eq(runCheckpoints.repositoryIdentity, scope.repository) : undefined,
      ),
    )
    .orderBy(desc(runCheckpoints.createdAt))
    .limit(limit * 4);
  const seen = new Set<string>();
  const choices: FormChoice[] = [];
  for (const row of rows) {
    if (seen.has(row.sha)) continue;
    seen.add(row.sha);
    choices.push({ value: row.sha, label: `${row.repository}, reported by ${row.agent} ${when(row.at)}` });
    if (choices.length >= limit) break;
  }
  return choices;
}

/** Branches this project's runs worked on, most recently used first. */
export async function recentBranches(
  db: Db,
  scope: { teamId: string; projectId: string },
  limit = 20,
): Promise<string[]> {
  const last = sql<unknown>`max(${agentRuns.startedAt})`;
  const rows = await db
    .select({ branch: agentRuns.branch, last })
    .from(agentRuns)
    .where(and(eq(agentRuns.teamId, scope.teamId), eq(agentRuns.projectId, scope.projectId), isNotNull(agentRuns.branch)))
    .groupBy(agentRuns.branch)
    .orderBy(desc(last))
    .limit(limit);
  return rows.map((row) => row.branch!).filter((branch) => branch.trim() !== '');
}

/**
 * What the Activity filters can match: every action this workspace's log
 * holds (the filter is an exact match, so a typo found nothing), its members
 * and the connections that wrote to it.
 */
export async function activityFilterChoices(
  db: Db,
  teamId: string,
): Promise<{ actions: string[]; people: string[]; agents: string[] }> {
  const actions = await db
    .selectDistinct({ action: activity.action })
    .from(activity)
    .where(eq(activity.teamId, teamId))
    .orderBy(asc(activity.action))
    .limit(120);
  const people = await db
    .select({ username: users.username })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.teamId, teamId))
    .orderBy(asc(users.username))
    .limit(200);
  const last = sql<unknown>`max(${activity.createdAt})`;
  const agents = await db
    .select({ name: tokens.name, last })
    .from(activity)
    .innerJoin(tokens, eq(tokens.id, activity.tokenId))
    .where(eq(activity.teamId, teamId))
    .groupBy(tokens.name)
    .orderBy(desc(last))
    .limit(60);
  return {
    actions: actions.map((row) => row.action),
    people: people.map((row) => row.username),
    agents: agents.map((row) => row.name),
  };
}
