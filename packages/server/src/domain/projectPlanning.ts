import { canonicalRepositoryIdentity, scpRepositoryIdentity, urlRepositoryIdentity } from '@bridge/shared';
import { and, eq, isNull, isNotNull, or, gt, sql } from 'drizzle-orm';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { activity, agentInstallations, memberships, projects, teams, tokens } from '../db/schema';
import { effectiveLimits } from '../lib/entitlements';
import { grantAllowsTeam, type AgentGrant } from '../lib/grants';
import { findOrCreateProjectInTransaction } from '../lib/projects';
import { redactSecrets } from '../lib/redact';
import { authorizeSecurity, membershipUser } from '../lib/securityHooks';
import { track } from '../lib/track';

/** A folder stays on the client; this command carries only its explicit remote identity. */
export const projectPlanningSchema = z.object({
  team: z.string().trim().min(1).max(120).optional(),
  name: z.string().trim().min(1).max(120),
  repository_identity: z.string().trim().min(1).max(500),
}).strict();
export type ProjectPlanningInput = z.infer<typeof projectPlanningSchema>;

const INVALID_REPOSITORY = 'repository_identity: supply a credential-free Git remote or canonical host/owner/repository identity, without a local path, query or fragment.';

/**
 * The general identity normalizer intentionally accepts historical bare names.
 * Project planning is narrower: never discard embedded credentials or mistake
 * a checkout path for repository provenance. No URL is fetched by this function.
 */
export function credentialFreeRepositoryIdentity(raw: string): string | null {
  const value = raw.trim();
  if (!value || /[\s\x00-\x1f\x7f?#\\]/.test(value) || /^(?:[./~]|[a-z]:[\\/])/i.test(value)) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(value); } catch { return null; }
  if (redactSecrets(value) !== value || redactSecrets(decoded) !== decoded) return null;
  if (/[\s\x00-\x1f\x7f?#\\]/.test(decoded)) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  let remote: string | null;
  if (hasScheme) {
    let url: URL;
    try { url = new URL(value); } catch { return null; }
    if (url.password || (url.username && !(['ssh:', 'git+ssh:'].includes(url.protocol) && url.username === 'git'))) return null;
    remote = urlRepositoryIdentity(value);
  } else if (value.includes('@')) {
    if (!/^git@[^@]+:/.test(value)) return null;
    remote = scpRepositoryIdentity(value);
  } else {
    // A scheme-less canonical identity must name an identifiable host, rather
    // than an arbitrary relative folder such as docs/backend/service.
    const host = value.slice(0, value.indexOf('/'));
    if (!value.includes('/') || !(host.includes('.') || host === 'localhost' || /^\[[0-9a-f:]+\](?::\d+)?$/i.test(host))) return null;
    remote = urlRepositoryIdentity(`https://${value}`);
  }
  if (!remote) return null;
  const identity = canonicalRepositoryIdentity(remote);
  // Dot segments and percent-encoded separators are not stable repository
  // identities across the URL and scp spellings.
  if (/%(?:2f|5c|2e)/i.test(value) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(value)) return null;
  if (identity.length > 300) return null;
  return identity;
}

const denied = () => ({ error: 'Only a current workspace owner with a standard personal or workspace connection can create a project. Nothing was written.' } as const);

/** Explicit first binding in the console. Project discovery never guesses from a display name. */
export async function bindProjectRepository(
  db: Db, teamId: string, projectId: string, ownerId: string, remote: string,
): Promise<{ ok: true } | { error: string }> {
  const identity = remote.length <= 500 ? credentialFreeRepositoryIdentity(remote) : null;
  if (!identity) return { error: 'Enter the credential-free Git origin URL from this checkout.' } as const;
  return db.transaction(async (transaction) => {
    const tx = transaction as unknown as Db;
    // Project creation and membership changes take this lock too.
    const [team] = await tx.select().from(teams).where(eq(teams.id, teamId)).for('no key update');
    const [member] = await tx.select({ role: memberships.role }).from(memberships)
      .where(and(eq(memberships.teamId, teamId), membershipUser(ownerId)));
    if (!team || member?.role !== 'owner') return { error: 'Only a workspace owner can set the Git origin.' } as const;
    const refusal = await authorizeSecurity(tx, 'project_plan', { team_id: teamId });
    if (refusal) return { error: refusal } as const;
    const [project] = await tx.select().from(projects).where(and(eq(projects.teamId, teamId), eq(projects.id, projectId)));
    if (!project) return { error: 'Project not found in this workspace.' } as const;
    if (project.repositoryIdentity === identity) return { ok: true } as const;
    if (project.repositoryIdentity) return { error: 'This project already has a Git origin.' } as const;
    if ((await effectiveLimits(tx, team)).readOnly) return { error: 'This workspace is read-only. Restore write access before setting a Git origin.' } as const;
    const [other] = await tx.select({ name: projects.name }).from(projects)
      .where(and(eq(projects.teamId, teamId), eq(projects.repositoryIdentity, identity)));
    if (other) return { error: `This Git origin already belongs to the project “${other.name}”. Connect the checkout from that project.` } as const;
    await tx.update(projects).set({ repositoryIdentity: identity }).where(eq(projects.id, projectId));
    await tx.insert(activity).values({ teamId, projectId, userId: ownerId, action: 'project_repository_set', detail: identity });
    return { ok: true } as const;
  });
}

async function activePlanningCredential(db: Db, userId: string, grant: AgentGrant, teamId: string) {
  if (grant.scope === 'project' || grant.accessMode === 'analyst' || grant.execution || !grantAllowsTeam(grant, teamId)) return false;
  const [credential] = await db.select().from(tokens).where(and(
    eq(tokens.id, grant.tokenId), eq(tokens.userId, userId), eq(tokens.scope, grant.scope), eq(tokens.accessMode, 'standard'),
    grant.scope === 'team' ? eq(tokens.teamId, teamId) : undefined,
    isNull(tokens.revokedAt), or(isNull(tokens.expiresAt), gt(tokens.expiresAt, sql`clock_timestamp()`)),
    or(isNull(tokens.setupExpiresAt), isNotNull(tokens.activatedAt)),
  )).limit(1);
  if (!credential || credential.teamId !== grant.teamId || credential.projectId !== grant.projectId) return false;
  if (!grant.installationId) return true;
  const [installation] = await db.select({ id: agentInstallations.id }).from(agentInstallations).where(and(
    eq(agentInstallations.id, grant.installationId), eq(agentInstallations.userId, userId),
    eq(agentInstallations.tokenId, grant.tokenId), isNull(agentInstallations.revokedAt),
  )).limit(1);
  return Boolean(installation);
}

/**
 * Convergent creation, not an update: retries and transport aliases reuse the
 * exact project. A changed display name never renames an existing project.
 */
export async function createProjectFromAgent(db: Db, userId: string, raw: ProjectPlanningInput | Record<string, unknown>, grant: AgentGrant) {
  const parsed = projectPlanningSchema.safeParse(raw);
  if (!parsed.success) return { error: 'Supply team (when needed), name (1–120 characters) and repository_identity (at most 500 characters). Nothing was written.' } as const;
  const input = parsed.data;
  const repositoryIdentity = credentialFreeRepositoryIdentity(input.repository_identity);
  if (!repositoryIdentity) return { error: INVALID_REPOSITORY } as const;
  if (redactSecrets(input.name) !== input.name || /[\x00-\x1f\x7f]/.test(input.name)) return { error: 'name: use a display name without credentials or control characters.' } as const;
  if (grant.scope === 'project' || grant.accessMode === 'analyst' || grant.execution || (grant.scope === 'team' && !grant.teamId)) return denied();
  const candidates = await db.select({ team: teams, role: memberships.role }).from(memberships)
    .innerJoin(teams, eq(teams.id, memberships.teamId))
    .where(and(membershipUser(userId), input.team ? eq(teams.slug, input.team) : undefined,
      grant.scope === 'team' ? eq(teams.id, grant.teamId!) : undefined));
  if (candidates.length !== 1) return { error: candidates.length > 1 ? 'Name the workspace with team; this connection reaches more than one workspace. Nothing was written.' : 'No accessible workspace matches this connection. Nothing was written.' } as const;
  const selected = candidates[0]!;
  if (selected.role !== 'owner') return denied();
  const result = await db.transaction(async (transaction) => {
    const tx = transaction as unknown as Db;
    const [workspace] = await tx.select().from(teams).where(eq(teams.id, selected.team.id)).for('no key update');
    if (!workspace || !(await activePlanningCredential(tx, userId, grant, workspace.id))) return denied();
    // Membership changes serialize on this same workspace row. Re-read after
    // the lock so a remembered role or an earlier team resolution is no grant.
    const [member] = await tx.select({ role: memberships.role }).from(memberships)
      .where(and(eq(memberships.teamId, workspace.id), membershipUser(userId))).limit(1);
    if (member?.role !== 'owner') return denied();
    const refusal = await authorizeSecurity(tx, 'project_plan', { team_id: workspace.id });
    if (refusal) return { error: refusal } as const;
    return findOrCreateProjectInTransaction(tx, workspace, input.name, userId, repositoryIdentity);
  });
  if ('error' in result) return result;
  if (result.created) await track(db, { teamId: selected.team.id, projectId: result.project.id, userId, tokenId: grant.tokenId, action: 'project_created', detail: result.project.slug });
  return {
    project: { id: result.project.id, name: result.project.name, slug: result.project.slug, repositoryIdentity: result.project.repositoryIdentity },
    team: { id: selected.team.id, slug: selected.team.slug },
    created: result.created,
    reused: !result.created,
    execution_requested: false,
  } as const;
}
