import { mergePolicyDocuments, policyDocumentSchema, type PolicyDocument } from '@bridge/shared';
import { and, desc, eq, max, or, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { publishProjectEvent } from './projectEvents';
import {
  agentInstallations,
  agentRuns,
  policyBundles,
  policyReceipts,
  projects,
  teams,
  users,
} from '../db/schema';
import { fingerprintJson } from '../lib/canonical';
import { resolveProjectForWrite } from '../lib/projects';
import { projectForTeam, teamForUser } from './access';
import { rotatedAnswer, runForOwner } from './agents';
import { effectiveLimits } from '../lib/entitlements';
import { criticalAudit } from '../lib/securityHooks';

export const EMPTY_POLICY = policyDocumentSchema.parse({});

/**
 * Who may publish at which scope: the checks every publishing door shares (the
 * console form, the CLI's REST route and `publish_policy`). An owner of the
 * workspace, on a plan with governance, at the workspace scope or one existing
 * project's.
 */
export async function policyTarget(
  db: Db,
  userId: string,
  input: { team: string; project?: string },
  fixedProjectId?: string | null,
  /**
   * Refuse a project name that matches nothing rather than create it. The
   * console posts an existing project's id and the CLI keeps its old
   * behaviour; an agent's typo must not open a project of its own.
   */
  options: { existingOnly?: boolean } = {},
) {
  const access = await teamForUser(db, userId, input.team);
  if (!access || access.role !== 'owner')
    return { error: 'Only a team owner can publish policies.' } as const;
  const limits = await effectiveLimits(db, access.team);
  if (!limits.governance || limits.readOnly)
    return {
      error:
        'Publishing policy requires an active governance entitlement. Reading existing policy remains available.',
    } as const;
  let project: { id: string; name: string; slug: string } | null = null;
  if (input.project) {
    // Policy publishing selects an existing project (including a repository-bound
    // project's slug); it must not silently create a same-named legacy sibling.
    const selected = fixedProjectId ? undefined : await projectForTeam(db, access.team.id, input.project);
    if (options.existingOnly && !fixedProjectId && !selected) {
      return {
        error: `No project "${input.project.slice(0, 120)}" in this workspace; list_projects returns the projects there. Nothing was published.`,
      } as const;
    }
    const found = await resolveProjectForWrite(db, access.team, input.project, userId, {
      fixedProjectId: fixedProjectId ?? selected?.id,
    });
    if ('error' in found) return { error: found.error } as const;
    project = { id: found.project.id, name: found.project.name, slug: found.project.slug };
  }
  return { access, project, scopeKey: project ? `project:${project.id}` : 'team' } as const;
}

/**
 * The next version at one scope. The caller's transaction already holds the
 * workspace row, which is what serializes two publishes at one scope.
 */
export async function insertPolicyVersion(
  tx: Db,
  input: { teamId: string; projectId: string | null; scopeKey: string; document: PolicyDocument; userId: string },
) {
  const versionRows = await tx
    .select({ version: max(policyBundles.version) })
    .from(policyBundles)
    .where(and(eq(policyBundles.teamId, input.teamId), eq(policyBundles.scopeKey, input.scopeKey)));
  const version = (versionRows[0]?.version ?? 0) + 1;
  const rows = await tx
    .insert(policyBundles)
    .values({
      teamId: input.teamId,
      projectId: input.projectId,
      scopeKey: input.scopeKey,
      version,
      status: 'active',
      document: input.document,
      hash: fingerprintJson(input.document),
      createdBy: input.userId,
    })
    .returning();
  await criticalAudit(tx, {
    teamId: input.teamId,
    actorId: input.userId,
    action: 'policy_published',
    subjectId: rows[0]!.id,
  });
  // A workspace policy is inherited by every project. Always take event
  // heads in the same order for changes that span more than one project.
  const affected = input.projectId ? [{ id: input.projectId }] :
    await tx.select({ id: projects.id }).from(projects).where(eq(projects.teamId, input.teamId)).orderBy(projects.id);
  for (const { id } of affected) await publishProjectEvent(tx, id, 'policy.published', id);
  return rows[0]!;
}

export async function publishPolicy(
  db: Db,
  userId: string,
  input: { team: string; project?: string; document: PolicyDocument },
  fixedProjectId?: string | null,
) {
  const target = await policyTarget(db, userId, input, fixedProjectId);
  if (target.error !== undefined) return { error: target.error } as const;
  const document = policyDocumentSchema.parse(input.document);
  return db.transaction(async (tx) => {
    await tx.select({ id: teams.id }).from(teams).where(eq(teams.id, target.access.team.id)).for('update');
    const policy = await insertPolicyVersion(tx as unknown as Db, {
      teamId: target.access.team.id,
      projectId: target.project?.id ?? null,
      scopeKey: target.scopeKey,
      document,
      userId,
    });
    return { policy } as const;
  });
}

async function latestAtScope(db: Db, teamId: string, scopeKey: string) {
  const rows = await db
    .select()
    .from(policyBundles)
    .where(
      and(
        eq(policyBundles.teamId, teamId),
        eq(policyBundles.scopeKey, scopeKey),
        eq(policyBundles.status, 'active'),
      ),
    )
    .orderBy(desc(policyBundles.version))
    .limit(1);
  return rows[0];
}

export async function effectivePolicy(
  db: Db,
  userId: string,
  input: { team: string; project?: string; projectId?: string | null },
) {
  const access = await teamForUser(db, userId, input.team);
  if (!access) return { error: `You are not a member of team "${input.team}".` } as const;
  const teamPolicy = await latestAtScope(db, access.team.id, 'team');
  let projectPolicy: typeof teamPolicy | undefined;
  let projectId: string | null = null;
  if (input.project || input.projectId) {
    const project = await projectForTeam(db, access.team.id, input.projectId ?? input.project!);
    projectId = project?.id ?? null;
    if (project) projectPolicy = await latestAtScope(db, access.team.id, `project:${project.id}`);
  }
  const teamDocument = teamPolicy ? policyDocumentSchema.parse(teamPolicy.document) : EMPTY_POLICY;
  const projectDocument = projectPolicy
    ? policyDocumentSchema.parse(projectPolicy.document)
    : undefined;
  const document = mergePolicyDocuments(teamDocument, projectDocument);
  return {
    team: access.team.slug,
    project: input.project ?? null,
    projectId,
    // Say so rather than answering with team-only policy: an agent that mistyped
    // its project would otherwise be told it has no protected paths at all.
    warning:
      input.project && !projectId
        ? `No project "${input.project}" in team "${access.team.slug}" — this is team policy only. Check the name with list_projects.`
        : undefined,
    document,
    hash: fingerprintJson(document),
    sources: [teamPolicy, projectPolicy]
      .filter((p): p is NonNullable<typeof p> => Boolean(p))
      .map((p) => ({ id: p.id, scope: p.scopeKey, version: p.version, hash: p.hash })),
  } as const;
}

/**
 * The two published documents an effective policy is merged from, unmerged: what
 * a page needs to say where each rule comes from (`lib/policyOrigin.ts`). Same
 * rows `effectivePolicy` reads; the caller has already checked membership.
 */
export async function policyDocumentsFor(db: Db, teamId: string, projectId: string) {
  const workspace = await latestAtScope(db, teamId, 'team');
  const project = await latestAtScope(db, teamId, `project:${projectId}`);
  return {
    workspace: workspace ? policyDocumentSchema.parse(workspace.document) : EMPTY_POLICY,
    project: project ? policyDocumentSchema.parse(project.document) : undefined,
    workspaceVersion: workspace?.version ?? null,
    projectVersion: project?.version ?? null,
  };
}

/**
 * The newest active bundle of every scope in one team — team policy plus each
 * project override — with the merged document an agent in that scope actually gets.
 *
 * Two bounded queries: one grouped scan for the winning version per scope, then one
 * fetch of exactly those rows. Never a scan of a team's whole policy history.
 */
export async function policyScopes(db: Db, teamId: string, limit = 12) {
  const latest = await db
    .select({ scopeKey: policyBundles.scopeKey, version: max(policyBundles.version) })
    .from(policyBundles)
    .where(and(eq(policyBundles.teamId, teamId), eq(policyBundles.status, 'active')))
    .groupBy(policyBundles.scopeKey)
    // Team scope first: it is the base of every merge, so the cap must never drop it.
    .orderBy(
      sql`case when ${policyBundles.scopeKey} = 'team' then 0 else 1 end`,
      policyBundles.scopeKey,
    )
    .limit(limit);
  if (latest.length === 0) return [];
  const rows = await db
    .select({ bundle: policyBundles, author: users.username, projectName: projects.name, projectSlug: projects.slug })
    .from(policyBundles)
    .leftJoin(users, eq(policyBundles.createdBy, users.id))
    .leftJoin(projects, eq(policyBundles.projectId, projects.id))
    .where(
      and(
        eq(policyBundles.teamId, teamId),
        eq(policyBundles.status, 'active'),
        or(
          ...latest.map((row) =>
            and(
              eq(policyBundles.scopeKey, row.scopeKey),
              eq(policyBundles.version, row.version ?? 0),
            ),
          ),
        ),
      ),
    );
  const team = rows.find((row) => row.bundle.scopeKey === 'team');
  const teamDocument = team ? policyDocumentSchema.parse(team.bundle.document) : EMPTY_POLICY;
  return rows
    .map((row) => {
      const own = policyDocumentSchema.parse(row.bundle.document);
      const document =
        row.bundle.scopeKey === 'team' ? own : mergePolicyDocuments(teamDocument, own);
      return {
        bundle: row.bundle,
        author: row.author,
        label: row.bundle.scopeKey === 'team' ? 'Team' : (row.projectName ?? 'project'),
        isTeam: row.bundle.scopeKey === 'team',
        projectSlug: row.projectSlug,
        /** What this scope itself published, before the merge: the page derives rule origin from it. */
        own,
        document,
        hash: fingerprintJson(document),
      };
    })
    .sort((a, b) => (a.isTeam ? -1 : b.isTeam ? 1 : a.label.localeCompare(b.label)));
}

/** Recent policy receipts for a team's runs — what each agent said it applied. */
export async function recentPolicyReceipts(db: Db, teamId: string, limit = 25, projectId?: string) {
  return db
    .select({
      receipt: policyReceipts,
      run: agentRuns,
      agentName: agentInstallations.name,
      owner: users.username,
      projectName: projects.name,
    })
    .from(policyReceipts)
    .innerJoin(agentRuns, eq(policyReceipts.runId, agentRuns.id))
    .innerJoin(agentInstallations, eq(agentRuns.installationId, agentInstallations.id))
    .innerJoin(users, eq(agentInstallations.userId, users.id))
    .leftJoin(projects, eq(agentRuns.projectId, projects.id))
    .where(
      and(eq(agentRuns.teamId, teamId), projectId ? eq(agentRuns.projectId, projectId) : undefined),
    )
    .orderBy(desc(policyReceipts.createdAt))
    .limit(limit);
}

export async function recordPolicyReceipt(
  db: Db,
  userId: string,
  runId: string,
  expectedHash: string,
  reportedHash?: string,
) {
  const found = await runForOwner(db, runId, userId);
  if (!found || found.run.handedOffAt) return undefined;
  // A run a rotation closed answers with its successor, as every other run
  // door does. Written here, the receipt landed on a completed run while the
  // live run carrying the work kept the copy made at rotation, and Governance
  // judged the live run on a hash its checkout no longer ran.
  if (found.run.rotatedToRunId) return rotatedAnswer(db, runId, found.run.rotatedToRunId);
  const existing = await db
    .select({ expectedHash: policyReceipts.expectedHash })
    .from(policyReceipts)
    .where(eq(policyReceipts.runId, runId))
    .limit(1);
  // The hash recorded by run start is authoritative; clients may report what they applied but
  // cannot redefine what the server expected.
  const authoritativeExpectedHash = existing[0]?.expectedHash ?? expectedHash;
  // Drift is a deviation, not a silence. Treating "has not answered yet" as drift
  // was defensible while only the CLI could answer; over MCP nothing could, so
  // every MCP-only run was permanently in breach and the badge counted runs
  // rather than problems. `update_run { policy_hash }` is the answer now, and an
  // unanswered receipt is reported as unconfirmed instead — visible on the
  // governance page, not lit up as a rule somebody broke.
  const drift = reportedHash !== undefined && authoritativeExpectedHash !== reportedHash;
  await db
    .insert(policyReceipts)
    .values({
      runId,
      expectedHash: authoritativeExpectedHash,
      reportedHash: reportedHash ?? null,
      drift,
    })
    .onConflictDoUpdate({
      target: policyReceipts.runId,
      set: {
        expectedHash: authoritativeExpectedHash,
        reportedHash: reportedHash ?? null,
        drift,
        createdAt: new Date(),
      },
    });
  await db
    .update(agentRuns)
    .set({ policyHash: reportedHash ?? null })
    .where(eq(agentRuns.id, runId));
  return {
    runId,
    expectedHash: authoritativeExpectedHash,
    reportedHash: reportedHash ?? null,
    drift,
    // Attribution for the activity feed; the route strips it from the agent's payload.
    scope: { teamId: found.run.teamId, projectId: found.run.projectId, taskKey: found.run.taskKey },
  };
}
