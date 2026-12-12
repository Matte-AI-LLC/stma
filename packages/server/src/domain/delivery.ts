import {
  deliveryFlowSchema,
  FLOW_PROVIDERS,
  type DeliveryFlow,
  type FlowProvider,
} from '@bridge/shared';
import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { deliveryFlows, projects, teams, users } from '../db/schema';
import { namedProject, projectForTeam, teamForUser } from './access';
import { currentKnowledgeCredential } from './knowledge';
import { canonicalJson, fingerprintJson } from '../lib/canonical';
import { effectiveLimits } from '../lib/entitlements';
import type { AgentGrant } from '../lib/grants';
import { authorizeSecurity } from '../lib/securityHooks';

/**
 * Delivery flows: the team's "how work moves here" document as data.
 *
 * One document, four renderings — prose for agents (the brief), a picture for
 * people (ui/FlowDiagram), YAML for the CI provider, and an English setup pack
 * for a receiving agent — all derived on read. The rule that keeps this honest
 * is the same one policy follows: what is stored is what somebody decided,
 * never a cached rendering of it.
 */

export type FlowRow = typeof deliveryFlows.$inferSelect;

const sameScope = (teamId: string, projectId: string | null) =>
  and(
    eq(deliveryFlows.teamId, teamId),
    projectId === null ? isNull(deliveryFlows.projectId) : eq(deliveryFlows.projectId, projectId),
    eq(deliveryFlows.status, 'active'),
  );

/**
 * What an agent's save carries beside the designer's fields (`publish_workflow`,
 * 2026-12-03). The owner's agent writes the flow the designer writes, read from
 * the repository's CI files instead of typed, and it goes through
 * {@link saveDeliveryFlow} so the checks and the write stay the designer's.
 */
export interface AgentFlowSave {
  grant: AgentGrant;
  /**
   * The hash `get_workflow` answered for the same team and project, or null
   * when it answered `flow: null`. Undefined skips the check.
   */
  expectedHash?: string | null;
}

type ProjectRef = { id: string; slug: string; name: string };

/**
 * The project an agent's save is for. An agent names a project; it never
 * creates one, so a typo is refused rather than opening a project with a flow
 * of its own. A project-scoped connection saves its own project's flow whatever
 * it names: the grant guard has already refused another project's name, and
 * this holds when nothing was named at all.
 */
async function agentFlowProject(
  db: Db,
  teamId: string,
  spelling: string | undefined,
  grant: AgentGrant,
): Promise<{ project: ProjectRef | null } | { error: string }> {
  if (grant.scope === 'project') {
    const [row] = grant.projectId
      ? await db
          .select()
          .from(projects)
          .where(and(eq(projects.id, grant.projectId), eq(projects.teamId, teamId)))
          .limit(1)
      : [];
    if (!row) return { error: "This credential's project is no longer available. Nothing was saved." };
    return { project: { id: row.id, slug: row.slug, name: row.name } };
  }
  if (!spelling) return { project: null };
  const found = await projectForTeam(db, teamId, spelling);
  if (!found) {
    return {
      error: `No project "${spelling.slice(0, 120)}" in this workspace; list_projects returns the projects there. Nothing was saved.`,
    };
  }
  return { project: { id: found.id, slug: found.slug, name: found.name } };
}

/**
 * What a flow is, for the check an agent's save carries: the scope it is stored
 * at, its name, its provider and its document. Saving a flow again unchanged
 * keeps its hash, so a re-save does not invalidate a read; anything that would
 * change what `get_workflow` answers changes it.
 */
export function flowHash(flow: Pick<FlowRow, 'projectId' | 'name' | 'provider' | 'document'>): string {
  return fingerprintJson({
    scope: flow.projectId ?? null,
    name: flow.name,
    provider: flow.provider,
    document: parseFlowDocument(flow.document),
  });
}

/**
 * A save's answer. Written out because the transaction returns from several
 * places, and an inferred union of those literals makes `error` optional on
 * every member, so `'error' in result` would no longer narrow it.
 */
export type SaveFlowResult =
  | { error: string }
  | {
      flow: FlowRow;
      /** False when the flow already stood as asked and nothing was written. */
      published: boolean;
      /** The version this save replaced; null when the scope had no flow of its own. */
      previousVersion: number | null;
      project: ProjectRef | null;
      /** For an agent's first flow in a project: the workspace flow the project followed until now. */
      inheritedFrom: FlowRow | null;
    };

const sameFlow = (row: FlowRow, next: { name: string; provider: string; document: DeliveryFlow }): boolean =>
  row.name === next.name &&
  row.provider === next.provider &&
  canonicalJson(parseFlowDocument(row.document)) === canonicalJson(next.document);

export async function saveDeliveryFlow(
  db: Db,
  userId: string,
  input: {
    team: string;
    project?: string;
    name: string;
    templateKey: string;
    provider: string;
    document: unknown;
    /** Updating this flow in place; otherwise a new one is created. */
    flowId?: string;
  },
  /** Set when an agent saves (`publish_workflow`); absent for the designer. */
  agent?: AgentFlowSave,
): Promise<SaveFlowResult> {
  const access = await teamForUser(db, userId, input.team);
  if (access && (await effectiveLimits(db, access.team)).readOnly) return { error: 'Evaluation ended. Existing flows remain readable; upgrade explicitly to publish new work.' } as const;
  if (!access || access.role !== 'owner') {
    return { error: 'Only a team owner can publish a delivery flow.' } as const;
  }
  const provider = FLOW_PROVIDERS.includes(input.provider as FlowProvider)
    ? (input.provider as FlowProvider)
    : undefined;
  if (!provider) return { error: `Unknown provider "${input.provider}".` } as const;
  const parsed = deliveryFlowSchema.safeParse(input.document);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { error: `${issue?.path.join('.') || 'document'}: ${issue?.message ?? 'invalid'}` } as const;
  }
  const name = input.name.trim();
  if (!name) return { error: 'The flow needs a name.' } as const;

  let projectId: string | null = null;
  let project: ProjectRef | null = null;
  if (agent) {
    const resolved = await agentFlowProject(db, access.team.id, input.project, agent.grant);
    if ('error' in resolved) return { error: resolved.error } as const;
    project = resolved.project;
    projectId = project?.id ?? null;
  } else if (input.project) {
    // Browser forms carry the durable project id. Older callers may still send
    // a name/slug, so resolve that before lazy creation. This is important for
    // repository-backed projects: findOrCreateProject(name) deliberately
    // creates a legacy/name-only project, which used to leave the delivery flow
    // beside (rather than inside) the bound repository project.
    const found = await namedProject(db, access.team, input.project, userId);
    if ('error' in found) return { error: found.error } as const;
    projectId = found.project.id;
    project = { id: found.project.id, slug: found.project.slug, name: found.project.name };
  }

  // Serialize all scope changes for this team. The unique expression index is
  // the final backstop; this lock lets concurrent saves finish cleanly instead
  // of surfacing a constraint error to one owner.
  return db.transaction(async (tx): Promise<SaveFlowResult> => {
    await tx.execute(sql`select ${teams.id} from ${teams} where ${teams.id} = ${access.team.id} for update`);
    let flowId = input.flowId;
    /** The flow a project followed from the workspace until this save gave it its own. */
    let inheritedFrom: FlowRow | null = null;
    if (agent) {
      // Under the lock, the same questions again with the credential's own: the
      // publisher is still an owner, the credential is still current, and an
      // organization's identity layer still allows it (`project_plan`: a human
      // workspace administrator's workspace connection, never a project or
      // service operator whose core membership happens to say owner).
      const t = tx as unknown as Db;
      const still = await teamForUser(t, userId, access.team.slug);
      if (!still || still.role !== 'owner') return { error: 'Only a team owner can publish a delivery flow.' } as const;
      if (!(await currentKnowledgeCredential(t, userId, agent.grant))) {
        return { error: 'This connection is no longer current. Nothing was saved.' } as const;
      }
      const denied = await authorizeSecurity(t, 'project_plan', { team_id: access.team.id });
      if (denied) return { error: denied } as const;
      // Locked: archiving a flow takes no workspace lock, and an archive landing
      // between this read and the update below would leave the new version on
      // a flow nobody is served. No key update, because nothing here changes a
      // key another row could be pointing at.
      const [own] = await tx
        .select()
        .from(deliveryFlows)
        .where(sameScope(access.team.id, projectId))
        .limit(1)
        .for('no key update');
      // A flow already saved as asked saves nothing, whatever the check below
      // would say: nothing anybody wrote is replaced, and a retry after a lost
      // answer lands here rather than on a refusal.
      if (own && sameFlow(own, { name, provider, document: parsed.data })) {
        return { flow: own, published: false, previousVersion: own.version, project, inheritedFrom } as const;
      }
      const [workspaceFlow] =
        !own && projectId
          ? await tx.select().from(deliveryFlows).where(sameScope(access.team.id, null)).limit(1)
          : [];
      inheritedFrom = workspaceFlow ?? null;
      if (agent.expectedHash !== undefined) {
        // What get_workflow answers for this team and project: the scope's own
        // flow, otherwise (for a project) the workspace flow it inherits.
        const current = own ?? inheritedFrom;
        const expected = agent.expectedHash === null ? null : agent.expectedHash.toLowerCase();
        if ((current ? flowHash(current) : null) !== expected) {
          const now = current
            ? `"${current.name}" v${current.version}${own ? '' : ', inherited from the workspace'}`
            : 'no flow';
          return {
            error: `The delivery flow here changed after it was read: get_workflow now answers ${now} for this team and project. Nothing was saved; get_workflow returns the current flow and its hash.`,
          } as const;
        }
      }
      flowId = own?.id;
    }

    if (flowId) {
      const currentRows = await tx
        .select()
        .from(deliveryFlows)
        .where(and(eq(deliveryFlows.id, flowId), eq(deliveryFlows.teamId, access.team.id)))
        .limit(1);
      const current = currentRows[0];
      if (!current) return { error: 'That flow is not in this team.' } as const;

      // Moving an active flow into another scope must preserve the same invariant
      // as creating one there: one active answer to "how does work move here".
      // Previously the update path skipped this archive and could leave two.
      if (current.status === 'active') {
        await tx
          .update(deliveryFlows)
          .set({ status: 'archived', updatedAt: new Date() })
          .where(and(sameScope(access.team.id, projectId), ne(deliveryFlows.id, current.id)));
      }
      const rows = await tx
        .update(deliveryFlows)
        .set({
          name,
          provider,
          document: parsed.data,
          projectId,
          updatedAt: new Date(),
          // A cheap edit counter, not a history: the activity feed carries the trail.
          version: current.version + 1,
        })
        .where(eq(deliveryFlows.id, current.id))
        .returning();
      return { flow: rows[0]!, published: true, previousVersion: current.version, project, inheritedFrom } as const;
    }

    // One active flow per scope: the previous answer to "how does work move
    // here" is archived, not deleted — it stays readable in the table.
    await tx
      .update(deliveryFlows)
      .set({ status: 'archived', updatedAt: new Date() })
      .where(sameScope(access.team.id, projectId));
    const rows = await tx
      .insert(deliveryFlows)
      .values({
        teamId: access.team.id,
        projectId,
        name,
        templateKey: input.templateKey,
        provider,
        document: parsed.data,
        createdBy: userId,
      })
      .returning();
    return { flow: rows[0]!, published: true, previousVersion: null, project, inheritedFrom } as const;
  });
}

export async function archiveDeliveryFlow(db: Db, userId: string, team: string, flowId: string) {
  const access = await teamForUser(db, userId, team);
  if (!access || access.role !== 'owner') {
    return { error: 'Only a team owner can archive a delivery flow.' } as const;
  }
  const rows = await db
    .update(deliveryFlows)
    .set({ status: 'archived', updatedAt: new Date() })
    .where(and(eq(deliveryFlows.id, flowId), eq(deliveryFlows.teamId, access.team.id)))
    .returning();
  return rows[0] ? ({ flow: rows[0] } as const) : ({ error: 'That flow is not in this team.' } as const);
}

/** Every flow in a team, active first then newest, bounded. */
export async function listDeliveryFlows(db: Db, teamId: string, limit = 25) {
  return db
    .select({ flow: deliveryFlows, projectName: projects.name, author: users.username })
    .from(deliveryFlows)
    .leftJoin(projects, eq(deliveryFlows.projectId, projects.id))
    .leftJoin(users, eq(deliveryFlows.createdBy, users.id))
    .where(eq(deliveryFlows.teamId, teamId))
    .orderBy(
      sql`case when ${deliveryFlows.status} = 'active' then 0 else 1 end`,
      desc(deliveryFlows.updatedAt),
    )
    .limit(limit);
}

/**
 * The flow an agent in this team+project should follow: the project's own
 * active flow when one exists, the team-wide one otherwise. Same precedence as
 * policy, because an agent that has learned one scoping rule should not need a
 * second.
 */
export async function activeFlowFor(
  db: Db,
  teamId: string,
  projectName?: string,
): Promise<{ flow: FlowRow; projectName: string | null } | undefined> {
  if (projectName) {
    const project = await projectForTeam(db, teamId, projectName);
    if (project) {
      const rows = await db
        .select()
        .from(deliveryFlows)
        .where(sameScope(teamId, project.id))
        .orderBy(desc(deliveryFlows.updatedAt))
        .limit(1);
      if (rows[0]) return { flow: rows[0], projectName: project.name };
    }
  }
  const rows = await db
    .select()
    .from(deliveryFlows)
    .where(sameScope(teamId, null))
    .orderBy(desc(deliveryFlows.updatedAt))
    .limit(1);
  return rows[0] ? { flow: rows[0], projectName: null } : undefined;
}

export const parseFlowDocument = (raw: unknown): DeliveryFlow => deliveryFlowSchema.parse(raw);

// ------------------------------------------------------------------ renderings

const TICKET_WORDS: Record<string, string> = {
  jira: 'a Jira ticket',
  github: 'a GitHub issue',
  'azure-boards': 'an Azure Boards work item',
  none: 'no tracker',
};

const TRIGGER_WORDS: Record<string, string> = {
  'pull-request': 'for each pull request',
  merge: 'automatically on merge',
  tag: 'on a version tag',
  manual: 'manually',
};

/**
 * The flow as the prose an agent (or a new teammate) reads — the onboarding
 * document the team lead used to hand out, generated so it cannot drift from
 * the flow the pipeline enforces.
 */
export function flowBrief(
  flow: DeliveryFlow,
  ctx: { name: string; team: string; project?: string | null },
): string {
  const lines: string[] = [];
  lines.push(
    `## Delivery workflow — ${ctx.name} (team ${ctx.team}${ctx.project ? `, project ${ctx.project}` : ''})`,
  );
  if (flow.intro) lines.push(flow.intro);
  if (flow.ticket.system !== 'none') {
    lines.push(
      `Work starts from ${TICKET_WORDS[flow.ticket.system]}${
        flow.ticket.keyPattern ? ` (key like ${flow.ticket.keyPattern})` : ''
      }.${flow.ticket.required ? ' Do not start work without one.' : ''}`,
    );
  }
  lines.push(`Branch from ${flow.branch.from}, named ${flow.branch.pattern}.`);
  if (flow.checks.length > 0) {
    lines.push(`Before opening a PR, these must pass: ${flow.checks.join(' · ')}.`);
  }
  lines.push(
    flow.review.approvals > 0
      ? `A PR needs ${flow.review.approvals} approval${flow.review.approvals === 1 ? '' : 's'}; merge by ${flow.mergeStrategy}.`
      : `No review approval is required; merge by ${flow.mergeStrategy}.`,
  );
  if (flow.environments.length > 0) {
    lines.push(
      `Path to production: ${flow.environments
        .map(
          (env) =>
            `${env.name} (${TRIGGER_WORDS[env.deployOn]}${env.approval ? ', needs sign-off' : ''})`,
        )
        .join(' → ')}.`,
    );
    for (const env of flow.environments) {
      lines.push(
        env.command
          ? `Deploy command for ${env.name}: ${env.command}.`
          : `Deploy command for ${env.name} is not configured; the rendered pipeline is a scaffold there.`,
      );
    }
  }
  for (const note of flow.notes) lines.push(`- ${note}`);
  return lines.join('\n');
}

/** Double-quoted YAML scalar — JSON string escaping is valid YAML, so borrow it. */
const y = (value: string): string => JSON.stringify(value);

/** Marker deliberately emitted for an environment whose real command is still blank. */
export const DEPLOY_PLACEHOLDER = 'replace with your deploy step';
export const CHECKS_PLACEHOLDER = 'add your checks in STMA';

/** A scaffold may be committed explicitly, but must never masquerade as a working deployment. */
export function pipelineIsScaffold(pipeline: { yaml: string } | string): boolean {
  const yaml = typeof pipeline === 'string' ? pipeline : pipeline.yaml;
  return yaml.includes(DEPLOY_PLACEHOLDER) || yaml.includes(CHECKS_PLACEHOLDER);
}

const slug = (value: string): string =>
  value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'step';

/** Where the rendered pipeline file lives in the repository, per provider. */
export function pipelinePath(provider: FlowProvider): string {
  return provider === 'azure-devops' ? 'azure-pipelines.yml' : '.github/workflows/stma-flow.yml';
}

/**
 * The flow as CI configuration. Checks and per-environment commands are real
 * when the owner supplied them; otherwise the output keeps the real shape and
 * carries honest placeholders. The header says a machine wrote it and where
 * to change it.
 */
export function renderPipeline(
  flow: DeliveryFlow,
  provider: FlowProvider,
  ctx: { name: string; version?: number; purpose?: 'stored-flow' | 'agent-setup' },
): { path: string; yaml: string } {
  const source = ctx.version === undefined ? 'an unpublished blueprint' : `v${ctx.version}`;
  const header = [
    `# Generated by STMA from the delivery flow ${y(ctx.name)} (${source}).`,
    ctx.purpose === 'agent-setup'
      ? '# Starting candidate for an agent setup pack. Report every repository-specific adaptation in the STMA completion receipt.'
      : '# Edit the flow in STMA and re-render rather than letting this file drift.',
  ];
  const from = flow.branch.from;
  if (provider === 'azure-devops') {
    const lines = [...header, ''];
    const previousByTrigger = new Map<string, string>();
    lines.push('trigger:', '  branches:', `    include: [${y(from)}]`);
    if (flow.environments.some((e) => e.deployOn === 'tag')) {
      lines.push('  tags:', "    include: ['v*']");
    }
    lines.push('pr:', '  branches:', `    include: [${y(from)}]`, '');
    lines.push('stages:');
    lines.push('  - stage: checks');
    lines.push(`    displayName: ${y('Required checks')}`);
    lines.push('    jobs:');
    lines.push('      - job: checks');
    lines.push('        pool:');
    lines.push('          vmImage: ubuntu-latest');
    lines.push('        steps:');
    for (const check of flow.checks.length > 0 ? flow.checks : [`echo "${CHECKS_PLACEHOLDER}"`]) {
      lines.push(`          - script: ${y(check)}`);
      lines.push(`            displayName: ${y(check.slice(0, 60))}`);
    }
    for (const env of flow.environments) {
      const stage = slug(env.name);
      const stageName = `deploy_${stage}`;
      lines.push(`  - stage: deploy_${stage}`);
      lines.push(`    displayName: ${y(`Deploy ${env.name}`)}`);
      // A tag/manual run must not depend on a merge-only stage that is skipped
      // in that run. Preserve ordering only inside the same trigger lane.
      lines.push(`    dependsOn: ${previousByTrigger.get(env.deployOn) ?? 'checks'}`);
      lines.push(
        env.deployOn === 'pull-request'
          ? `    condition: and(succeeded(), eq(variables['Build.Reason'], 'PullRequest'))`
          : env.deployOn === 'tag'
          ? `    condition: and(succeeded(), startsWith(variables['Build.SourceBranch'], 'refs/tags/v'))`
          : env.deployOn === 'merge'
            ? `    condition: and(succeeded(), eq(variables['Build.SourceBranch'], 'refs/heads/${from}'))`
            : // Manual: the stage exists, a person runs it from the pipeline UI.
              `    trigger: manual`,
      );
      lines.push('    jobs:');
      lines.push(`      - deployment: ${stage}`);
      // Approvals are configured on the Azure DevOps Environment itself; naming
      // it here is what makes that gate apply.
      lines.push(`        environment: ${y(env.name)}${env.approval ? ' # set an approval check on this environment in Azure DevOps' : ''}`);
      lines.push('        strategy:');
      lines.push('          runOnce:');
      lines.push('            deploy:');
      lines.push('              steps:');
      // Deployment jobs do not implicitly fetch the repository.
      lines.push('                - checkout: self');
      lines.push(
        `                - script: ${y(env.command || `echo deploy to ${env.name} — ${DEPLOY_PLACEHOLDER}`)}`,
      );
      lines.push(`                  displayName: ${y(`Deploy ${env.name}`)}`);
      previousByTrigger.set(env.deployOn, stageName);
    }
    return { path: pipelinePath(provider), yaml: `${lines.join('\n')}\n` };
  }

  const lines = [...header, ''];
  lines.push(`name: ${y(ctx.name)}`);
  lines.push('on:');
  lines.push('  pull_request:');
  lines.push(`    branches: [${y(from)}]`);
  lines.push('  push:');
  lines.push(`    branches: [${y(from)}]`);
  if (flow.environments.some((e) => e.deployOn === 'tag')) {
    lines.push("    tags: ['v*']");
  }
  if (flow.environments.some((e) => e.deployOn === 'manual')) {
    lines.push('  workflow_dispatch: {}');
  }
  lines.push('');
  lines.push('jobs:');
  lines.push('  checks:');
  lines.push('    runs-on: ubuntu-latest');
  lines.push('    steps:');
  lines.push('      - uses: actions/checkout@v4');
  for (const check of flow.checks.length > 0 ? flow.checks : [`echo "${CHECKS_PLACEHOLDER}"`]) {
    lines.push(`      - name: ${y(check.slice(0, 60))}`);
    lines.push(`        run: ${y(check)}`);
  }
  const previousByTrigger = new Map<string, string>();
  for (const env of flow.environments) {
    const job = `deploy_${slug(env.name)}`;
    lines.push(`  ${job}:`);
    // A workflow_dispatch/tag job cannot depend on a merge job: that job is
    // skipped for the event and GitHub would skip every dependent job too.
    lines.push(`    needs: ${previousByTrigger.get(env.deployOn) ?? 'checks'}`);
    lines.push(
      env.deployOn === 'pull-request'
        ? `    if: github.event_name == 'pull_request'`
        : env.deployOn === 'tag'
        ? `    if: startsWith(github.ref, 'refs/tags/v')`
        : env.deployOn === 'merge'
          ? `    if: github.event_name == 'push' && github.ref == 'refs/heads/${from}'`
          : `    if: github.event_name == 'workflow_dispatch'`,
    );
    lines.push('    runs-on: ubuntu-latest');
    // Approvals live on the GitHub environment ("required reviewers").
    lines.push(`    environment: ${y(env.name)}${env.approval ? ' # add required reviewers to this environment in repo settings' : ''}`);
    lines.push('    steps:');
    lines.push('      - uses: actions/checkout@v4');
    lines.push(`      - run: ${y(env.command || `echo deploy to ${env.name} — ${DEPLOY_PLACEHOLDER}`)}`);
    previousByTrigger.set(env.deployOn, job);
  }
  return { path: pipelinePath(provider), yaml: `${lines.join('\n')}\n` };
}

/**
 * What the rendered pipeline still lacks, in the words `get_workflow` and
 * `publish_workflow` both answer with: the designer's readiness card as data.
 */
export function pipelineReadiness(
  flow: DeliveryFlow,
  provider: FlowProvider,
  ctx: { name: string; version?: number },
): {
  pipelinePath: string;
  pipelineScaffold: boolean;
  pipelineMissing: { checks: boolean; deployCommands: string[] };
} {
  const pipeline = renderPipeline(flow, provider, ctx);
  return {
    pipelinePath: pipeline.path,
    pipelineScaffold: pipelineIsScaffold(pipeline),
    pipelineMissing: {
      checks: flow.checks.length === 0,
      deployCommands: flow.environments
        .filter((environment) => !environment.command)
        .map((environment) => environment.name),
    },
  };
}
