import {
  CLAIM_RESOURCE_TYPES,
  handoffRequirementsSchema,
  policyDocumentSchema,
  type HandoffMode,
  type PolicyDocument,
} from '@bridge/shared';
import { and, count, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { agentRuns, policyBundles, teams } from '../db/schema';
import type { AgentGrant } from '../lib/grants';
import { isEmptyPolicy, machineRuleTypo } from '../lib/policyForm';
import { authorizeSecurity } from '../lib/securityHooks';
import { teamForUser } from './access';
import { currentKnowledgeCredential } from './knowledge';
import { EMPTY_POLICY, insertPolicyVersion, policyTarget } from './policies';

/**
 * Policy changes from an agent (`publish_policy`, 2026-12-02).
 *
 * The console's policy editor is eight lists and a budget, and the owner's
 * word was that a form like that scares people off: their agent can read the
 * repository's own rules (CLAUDE.md, AGENTS.md, a contributing guide) faster
 * than they can type them. So the owner's agent can publish too, through the
 * same checks as the form (`policyTarget`, `machineRuleTypo`, no empty
 * rulebook) and the same version writer.
 *
 * It takes changes, not a document. A document would have to be read first,
 * and the only read an agent has is `get_policy`, which serves the merged
 * document: an agent editing a project's additions from it would republish
 * every workspace rule as a project rule, the trap the editor itself avoids by
 * opening on the scope's own additions. Changes are applied to the scope's own
 * newest document under the workspace lock, so two publishes at one scope never
 * lose each other's lines, and a change that is already in place changes
 * nothing, which makes a repeated call harmless with no receipt table.
 */

/** The lists of a policy document, by the names the tool takes. */
export const POLICY_LISTS = [
  'guidance',
  'deny',
  'require_approval',
  'required_checks',
  'protected_paths',
  'required_env_var_names',
  'handoff_required',
  'require_approval_for',
] as const;
export type PolicyList = (typeof POLICY_LISTS)[number];

function listOf(document: PolicyDocument, list: PolicyList): string[] {
  switch (list) {
    case 'guidance':
      return document.guidance;
    case 'deny':
      return document.permissions.deny;
    case 'require_approval':
      return document.permissions.requireApproval;
    case 'required_checks':
      return document.requiredChecks;
    case 'protected_paths':
      return document.protectedPaths;
    case 'required_env_var_names':
      return document.environment.requiredEnvVarNames;
    case 'handoff_required':
      return (document.environment.handoffRequired ??= []);
    case 'require_approval_for':
      return document.autonomy.requireApprovalFor as string[];
  }
}

const line = (max: number) => z.string().trim().min(1).max(max);
const listShape = {
  guidance: z.array(line(2_000)).max(200).describe('Plain sentences the agent reads before it plans (document.guidance).'),
  deny: z
    .array(line(500))
    .max(200)
    .describe('Denied actions (document.permissions.deny). A line shaped content: "text" in path/** - reason is also checked by the file guard.'),
  require_approval: z.array(line(500)).max(200).describe('Actions the agent asks its person about first (document.permissions.requireApproval).'),
  required_checks: z.array(line(500)).max(200).describe('Checks such as npm test (document.requiredChecks).'),
  protected_paths: z.array(line(500)).max(200).describe('Path patterns such as db/migrations/** (document.protectedPaths).'),
  required_env_var_names: z
    .array(line(200))
    .max(500)
    .describe('Environment variable names, never values (document.environment.requiredEnvVarNames).'),
  handoff_required: handoffRequirementsSchema.describe(
    'One input per entry, such as fixtures:tests/users.json, schemas:db/schema.sql, seeds:db/seed.sql, lockfiles:package-lock.json, runtimes:node, sdks:dotnet, envVarNames:DATABASE_URL, platform, arch or timezone. Never include values or file contents.',
  ),
  require_approval_for: z
    .array(z.enum(CLAIM_RESOURCE_TYPES))
    .max(8)
    .describe('Claim types a person must agree to before a run takes write access to them (document.autonomy.requireApprovalFor).'),
};

export const policyAddSchema = z
  .object({
    ...listShape,
    runtimes: z
      .record(z.string().trim().max(200))
      .describe('Runtime name to expected version, such as {"node": "22.18.0"}; "" for any version. Replaces a version already set.'),
  })
  .partial()
  .strict();

export const policyRemoveSchema = z
  .object({ ...listShape, runtimes: z.array(line(100)).max(200).describe('Runtime names to stop expecting.') })
  .partial()
  .strict();

export const changeBudgetSchema = z
  .object({
    max_scope_items: z.number().int().min(0).max(200).describe('Claims one run may declare; 0 for no budget.'),
    max_paths: z.number().int().min(0).max(200).describe('Path claims one run may declare; 0 for no budget.'),
  })
  .partial()
  .strict();

type HandoffChoice = HandoffMode | 'inherit';

export interface PolicyChanges {
  add?: z.infer<typeof policyAddSchema>;
  remove?: z.infer<typeof policyRemoveSchema>;
  changeBudget?: z.infer<typeof changeBudgetSchema>;
  handoffMode?: HandoffChoice;
}

type Lines = Partial<Record<PolicyList | 'runtimes', string[]>>;

export interface AppliedPolicyChanges {
  added: Lines;
  removed: Lines;
  /** Lines `add` named that the scope already held. */
  alreadyThere: Lines;
  /** Lines `remove` named that the scope's own document does not hold. */
  notFound: Lines;
  changeBudget: Partial<Record<'max_scope_items' | 'max_paths', { from: number; to: number }>>;
  handoffMode?: { from: HandoffChoice; to: HandoffChoice };
  changed: boolean;
}

const RUNTIME_NAME = /^[\w.+@/-]{1,100}$/;

/** True when the call names at least one change. */
export function namesAChange(changes: PolicyChanges): boolean {
  const lists = (value: Record<string, unknown> | undefined) =>
    Object.values(value ?? {}).some((entry) =>
      Array.isArray(entry) ? entry.length > 0 : entry && typeof entry === 'object' && Object.keys(entry).length > 0,
    );
  return lists(changes.add) || lists(changes.remove) ||
    changes.handoffMode !== undefined || Object.keys(changes.changeBudget ?? {}).length > 0;
}

/**
 * The changes, applied to a copy of one scope's own document. Removals first,
 * so a line named in both is replaced rather than refused; then additions.
 * Lines compare exactly (after trimming), the way `get_policy` returns them.
 */
export function applyPolicyChanges(
  current: PolicyDocument,
  changes: PolicyChanges,
): { document: PolicyDocument; applied: AppliedPolicyChanges } {
  const document = structuredClone(current);
  const applied: AppliedPolicyChanges = { added: {}, removed: {}, alreadyThere: {}, notFound: {}, changeBudget: {}, changed: false };
  const note = (bucket: Lines, list: PolicyList | 'runtimes', value: string) => {
    (bucket[list] ??= []).push(value);
  };

  for (const list of POLICY_LISTS) {
    for (const raw of changes.remove?.[list] ?? []) {
      const value = raw.trim();
      const lines = listOf(document, list);
      const at = lines.indexOf(value);
      if (at === -1) note(applied.notFound, list, value);
      else {
        lines.splice(at, 1);
        note(applied.removed, list, value);
      }
    }
  }
  const runtimes = document.environment.runtimes;
  const shown = (name: string, version: string) => (version ? `${name}=${version}` : name);
  for (const raw of changes.remove?.runtimes ?? []) {
    const name = raw.trim();
    if (Object.prototype.hasOwnProperty.call(runtimes, name)) {
      note(applied.removed, 'runtimes', shown(name, runtimes[name]!));
      delete runtimes[name];
    } else note(applied.notFound, 'runtimes', name);
  }

  for (const list of POLICY_LISTS) {
    for (const raw of changes.add?.[list] ?? []) {
      const value = raw.trim();
      const lines = listOf(document, list);
      if (lines.includes(value)) note(applied.alreadyThere, list, value);
      else {
        lines.push(value);
        note(applied.added, list, value);
      }
    }
  }
  for (const [rawName, rawVersion] of Object.entries(changes.add?.runtimes ?? {})) {
    const name = rawName.trim();
    const version = rawVersion.trim();
    if (Object.prototype.hasOwnProperty.call(runtimes, name) && runtimes[name] === version) {
      note(applied.alreadyThere, 'runtimes', shown(name, version));
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(runtimes, name)) note(applied.removed, 'runtimes', shown(name, runtimes[name]!));
    runtimes[name] = version;
    note(applied.added, 'runtimes', shown(name, version));
  }

  if (!document.environment.handoffRequired?.length) delete document.environment.handoffRequired;
  const from = document.environment.handoffMode ?? 'inherit';
  if (changes.handoffMode && from !== changes.handoffMode) {
    applied.handoffMode = { from, to: changes.handoffMode };
    if (changes.handoffMode === 'inherit') delete document.environment.handoffMode;
    else document.environment.handoffMode = changes.handoffMode;
  }

  const budget = document.changeBudget;
  for (const [field, key] of [
    ['max_scope_items', 'maxScopeItems'],
    ['max_paths', 'maxPaths'],
  ] as const) {
    const next = changes.changeBudget?.[field];
    if (next === undefined || budget[key] === next) continue;
    applied.changeBudget[field] = { from: budget[key], to: next };
    budget[key] = next;
  }

  applied.changed =
    Boolean(applied.handoffMode) ||
    Object.keys(applied.added).length > 0 ||
    Object.keys(applied.removed).length > 0 ||
    Object.keys(applied.changeBudget).length > 0;
  return { document, applied };
}

const LIVE_STATUSES = ['active', 'waiting', 'blocked'];

/**
 * Apply and publish. The checks are the console's (`policyTarget`), then,
 * under the workspace lock, the same ones again with the credential's: the
 * publisher is still an owner, the credential is still current, and an
 * organization's identity layer still allows it (`project_plan`: a human
 * workspace administrator's connection, never a project or service operator
 * whose core membership happens to say owner).
 */
export async function publishPolicyChanges(
  db: Db,
  userId: string,
  input: { team: string; project?: string; changes: PolicyChanges; expectedVersion?: number },
  grant?: AgentGrant,
) {
  if (!namesAChange(input.changes)) {
    return { error: 'Nothing to change. Name a rule in add or remove, a handoff_mode or a change_budget value. Nothing was published.' } as const;
  }
  const badRuntime = [...Object.keys(input.changes.add?.runtimes ?? {}), ...(input.changes.remove?.runtimes ?? [])].find(
    (name) => !RUNTIME_NAME.test(name.trim()),
  );
  if (badRuntime !== undefined) {
    return { error: `runtimes: "${badRuntime.slice(0, 60)}" is not a runtime name (letters, digits and . _ + @ / -, up to 100). Nothing was published.` } as const;
  }
  const target = await policyTarget(db, userId, input, grant?.scope === 'project' ? grant.projectId : undefined, {
    existingOnly: true,
  });
  if (target.error !== undefined) return { error: target.error } as const;
  const teamId = target.access.team.id;
  return db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    await tx.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).for('update');
    const still = await teamForUser(t, userId, target.access.team.slug);
    if (!still || still.role !== 'owner') return { error: 'Only a team owner can publish policies.' } as const;
    if (grant) {
      if (!(await currentKnowledgeCredential(t, userId, grant))) {
        return { error: 'This connection is no longer current. Nothing was published.' } as const;
      }
      const denied = await authorizeSecurity(t, 'project_plan', { team_id: teamId });
      if (denied) return { error: denied } as const;
    }
    const [latest] = await tx
      .select()
      .from(policyBundles)
      .where(and(eq(policyBundles.teamId, teamId), eq(policyBundles.scopeKey, target.scopeKey)))
      .orderBy(desc(policyBundles.version))
      .limit(1);
    const currentVersion = latest?.version ?? 0;
    if (input.expectedVersion !== undefined && input.expectedVersion !== currentVersion) {
      return {
        error: `This policy is at v${currentVersion}, not v${input.expectedVersion}: it was published again after that version was read. Nothing was published; get_policy returns the current version and its rules.`,
      } as const;
    }
    const current = latest ? policyDocumentSchema.parse(latest.document) : EMPTY_POLICY;
    const { document, applied } = applyPolicyChanges(current, input.changes);
    const scope = {
      team: target.access.team.slug,
      scope: target.project ? ('project' as const) : ('team' as const),
      project: target.project ? { slug: target.project.slug, name: target.project.name } : null,
    };
    if (!applied.changed) {
      return {
        ...scope,
        published: false,
        version: currentVersion,
        previousVersion: currentVersion,
        hash: latest?.hash ?? null,
        applied,
        document: current,
        liveRuns: 0,
      } as const;
    }
    const parsed = policyDocumentSchema.safeParse(document);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { error: `${issue?.path.join('.') || 'the document'}: ${issue?.message ?? 'is not valid'}. Nothing was published.` } as const;
    }
    const typo = machineRuleTypo(parsed.data);
    if (typo) return { error: `${typo} Nothing was published.` } as const;
    if (isEmptyPolicy(parsed.data)) {
      return { error: 'These changes would leave this policy with no rules at all, and an empty rulebook is never published. Nothing was published.' } as const;
    }
    const policy = await insertPolicyVersion(t, {
      teamId,
      projectId: target.project?.id ?? null,
      scopeKey: target.scopeKey,
      document: parsed.data,
      userId,
    });
    const [live] = await tx
      .select({ n: count() })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.teamId, teamId),
          target.project ? eq(agentRuns.projectId, target.project.id) : undefined,
          inArray(agentRuns.status, LIVE_STATUSES),
        ),
      );
    return {
      ...scope,
      published: true,
      version: policy.version,
      previousVersion: currentVersion,
      hash: policy.hash,
      applied,
      document: parsed.data,
      liveRuns: Number(live?.n ?? 0),
      policy,
    } as const;
  });
}
