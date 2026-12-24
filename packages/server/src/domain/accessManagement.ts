import { randomUUID } from 'node:crypto';
import { and, asc, eq, gt, gte, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { Db } from '../db';
import type { Env } from '../env';
import {
  accessChanges,
  agentInstallations,
  knowledgeAudienceProjects,
  knowledgeItems,
  knowledgeReadGrants,
  knowledgeVersions,
  memberships,
  projects,
  teams,
  tokens,
  users,
} from '../db/schema';
import type { AppLifecycleHooks } from '../extensions';
import { fingerprintJson } from '../lib/canonical';
import { openAccessValue, planHash, sealAccessValue } from '../lib/accessPlan';
import type { AgentGrant } from '../lib/grants';
import { isCanonicalUuid } from '../lib/ids';
import { connectionRevokedEmail, sendMail } from '../lib/mailer';
import { appendMembershipChange } from '../lib/memberships';
import { authorizeSecurity, criticalAudit, membershipUser } from '../lib/securityHooks';
import { track } from '../lib/track';
import { revokeAgentInstallation } from './agents';
import { mutateWorkspaceMembership } from './membershipMutation';

/**
 * Managing people's and agents' access, over MCP and from the console
 * (2026-12-05; the public contract is PRODUCT_FLOWS.md F6e).
 *
 * Three acts: read the access graph (`getAccess`), preview a batch of commands
 * (`previewAccessChange`) and apply the previewed batch (`applyAccessChange`).
 * The MCP tools and the console call these functions and nothing else, so one
 * rule decides an access change whichever door it came through.
 *
 * v1, as the owner decided it:
 * - one grantable permission, `knowledge.read` on one restricted Knowledge
 *   record (an "area"); restriction is a second gate on top of the audience
 *   (`domain/knowledgeAccess.ts`), never a replacement;
 * - core roles stay workspace `owner` / `member`: `set_role` and
 *   `remove_membership` work at workspace scope through
 *   `mutateWorkspaceMembership`, and are refused in an organization-managed
 *   workspace with a pointer to the organization console;
 * - an owner may revoke a member's connection scoped to this workspace or one
 *   of its projects, never a personal connection, which spans workspaces;
 * - only workspace owners manage access, and over MCP only through a
 *   connection whose owner turned "manages access" on for it in the browser
 *   (`tokens.manages_access_at`); no tool can turn that on;
 * - restricting a record (`set_restriction`) is a console command; the MCP
 *   schema does not offer it.
 *
 * A preview writes nothing. Its plan is sealed (`lib/accessPlan.ts`) and binds
 * the actor, the exact credential, the outer scope, the canonical commands, the
 * access revision and an expiry five minutes out. Apply rechecks all of it
 * under the workspace row lock and writes the change, the receipt and the
 * audit event in one transaction.
 */

export const ACCESS_ACTIONS = ['knowledge.read'] as const;
export const ACCESS_ROLES = ['member', 'owner'] as const;
export const PLAN_TTL_MS = 5 * 60_000;
const MAX_COMMANDS = 20;
const MAX_CHANGES = 500;
const MAX_COVERAGE = 200;
const MAX_MEMBERS = 2_000;
const MAX_PROJECTS = 1_000;
const MAX_ITEMS = 1_000;
const MAX_CONNECTIONS = 2_000;
const MAX_SELF_WORKSPACES = 50;

export type AccessErrorCode =
  | 'invalid_request'
  | 'forbidden'
  | 'not_found_or_not_visible'
  | 'stale_cursor'
  | 'protected_membership'
  | 'reauthorization_required'
  | 'stale_plan'
  | 'expired_plan'
  | 'invalid_plan'
  | 'idempotency_conflict';

export type AccessFailure = { status: 'error'; code: AccessErrorCode; message: string };

class AccessRefusal extends Error {
  constructor(
    readonly code: AccessErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const fail = (code: AccessErrorCode, message: string): AccessFailure => ({
  status: 'error',
  code,
  message: message.slice(0, 400),
});

const NOT_VISIBLE = 'Nothing with that reference is visible to this connection.';
export const SWITCH_OFF =
  'This connection is not allowed to manage access. A workspace owner turns that on for one of their own connections on the Agent connections page in the browser; no tool can turn it on.';
const PROJECT_CONNECTION =
  'A project connection cannot manage access. Use a workspace or personal connection that its owner allowed to manage access on the Agent connections page.';
const MANAGED_MEMBERSHIP =
  'Membership in this workspace is managed by its organization. Change roles and remove people from the organization console (Organizations) or the configured identity provider.';

export type AccessActor = {
  userId: string;
  label: string;
  channel: 'mcp' | 'browser';
  /** The authenticated MCP connection; absent for the browser. */
  grant?: AgentGrant;
};

export type AccessHooks = Pick<AppLifecycleHooks, 'beforeAdminMembershipChange' | 'teamMemberCountChanged'>;

export type Ref = { kind: string; id: string };
export type Origin =
  | 'direct'
  | 'role'
  | 'inherited'
  | 'ownership'
  | 'membership'
  | 'credential_ceiling'
  | 'organization_policy'
  | 'visibility_rule';
export type AccessState = { allowed: boolean; origins: Origin[] };

export type AccessCommand =
  | {
      operation: 'grant_permission' | 'revoke_permission';
      subject: { kind: 'human'; id: string };
      scope: { kind: 'workspace' | 'project' | 'area'; id: string };
      action: string;
    }
  | { operation: 'set_role'; subject: { kind: 'human'; id: string }; scope: { kind: 'workspace' | 'project'; id: string }; role: string }
  | { operation: 'remove_membership'; subject: { kind: 'human'; id: string }; scope: { kind: 'workspace' | 'project'; id: string } }
  | { operation: 'revoke_connection'; subject: { kind: 'installation'; id: string }; scope: { kind: 'workspace' | 'project'; id: string } }
  /** Console only: who a Knowledge record is restricted to. Not in the MCP schema. */
  | { operation: 'set_restriction'; scope: { kind: 'area'; id: string }; restricted: boolean };

export type AccessChange = {
  command_index: number;
  subject: Ref;
  scope: Ref;
  action: string;
  before: AccessState;
  after: AccessState;
};
export type ConnectionEffect = {
  installation: { kind: 'installation'; id: string };
  owner: { kind: 'human'; id: string };
  command_index: number;
  scope: Ref;
  action: string;
  before_allowed: boolean;
  after_allowed: boolean;
  outcome: 'gains_access' | 'loses_access' | 'unchanged' | 'excluded' | 'requires_reauthorization' | 'revoked';
  reason:
    | 'inherited_human_access'
    | 'direct_permission'
    | 'credential_scope'
    | 'credential_mode'
    | 'managed_reauthorization'
    | 'managed_policy'
    | 'role_inheritance'
    | 'membership_removed'
    | 'connection_revoked'
    | 'grant_unchanged';
};
export type RoleChange = {
  command_index: number;
  subject: { kind: 'human'; id: string };
  scope: { kind: 'workspace' | 'project'; id: string };
  before_role: string | null;
  after_role: string | null;
};
export type Impact = {
  status: 'complete' | 'partial' | 'unknown';
  people: number | null;
  connections: number | null;
  scopes: number | null;
};
export type Coverage = { items: ConnectionEffect[]; total_visible: number | null; truncated: boolean };

type Projection = {
  changes: AccessChange[];
  impact: Impact;
  connection_coverage: Coverage;
  role_changes: RoleChange[];
};

export type PreviewSuccess = Projection & {
  status: 'ok';
  revision: string;
  plan_token: string;
  expires_at: string;
};
export type ApplySuccess = Projection & {
  status: 'ok';
  revision: string;
  request_id: string;
  audit_id: string;
  replayed: boolean;
};

// --- Workspace state ---------------------------------------------------------

type Member = { userId: string; username: string; label: string; role: string; createdAt: Date };
type Area = {
  id: string;
  key: string;
  label: string;
  restricted: boolean;
  currentVersionId: string | null;
  state: string;
  audience: string | null;
  projects: string[];
};
type Connection = {
  installationId: string;
  tokenId: string;
  userId: string;
  label: string;
  scope: string;
  teamId: string | null;
  projectId: string | null;
  accessMode: string;
  managesAccess: boolean;
};
type TeamState = {
  team: { id: string; slug: string; name: string };
  members: Map<string, Member>;
  projects: Map<string, { id: string; name: string; slug: string }>;
  areas: Map<string, Area>;
  /** `itemId|userId` of the direct grants that count today. */
  grants: Set<string>;
  connections: Connection[];
  revision: string;
  /** True when a bound cut a list short; a page built on it says so. */
  bounded: boolean;
};

const grantKey = (itemId: string, userId: string) => `${itemId}|${userId}`;
const humanLabel = (username: string, displayName: string | null) =>
  (displayName && displayName.trim() && displayName.trim() !== username ? `${displayName.trim()} (${username})` : username).slice(0, 180);

async function loadTeamState(db: Db, teamId: string): Promise<TeamState | null> {
  const [team] = await db.select({ id: teams.id, slug: teams.slug, name: teams.name }).from(teams).where(eq(teams.id, teamId)).limit(1);
  if (!team) return null;
  const memberRows = await db
    .select({ userId: memberships.userId, role: memberships.role, createdAt: memberships.createdAt, username: users.username, displayName: users.displayName })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.teamId, teamId))
    .orderBy(asc(users.username))
    .limit(MAX_MEMBERS + 1);
  const projectRows = await db
    .select({ id: projects.id, name: projects.name, slug: projects.slug })
    .from(projects)
    .where(eq(projects.teamId, teamId))
    .orderBy(asc(projects.name), asc(projects.id))
    .limit(MAX_PROJECTS + 1);
  const itemRows = await db
    .select({
      id: knowledgeItems.id,
      key: knowledgeItems.stableKey,
      restrictedAt: knowledgeItems.restrictedAt,
      currentVersionId: knowledgeItems.currentVersionId,
      draftVersionId: knowledgeItems.draftVersionId,
      state: knowledgeItems.state,
    })
    .from(knowledgeItems)
    .where(and(eq(knowledgeItems.teamId, teamId), ne(knowledgeItems.state, 'deleted')))
    .orderBy(asc(knowledgeItems.stableKey))
    .limit(MAX_ITEMS + 1);
  const headIds = itemRows.flatMap((row) => [row.currentVersionId, row.draftVersionId].filter((id): id is string => Boolean(id)));
  const heads = headIds.length
    ? await db
        .select({ id: knowledgeVersions.id, title: knowledgeVersions.title, audienceType: knowledgeVersions.audienceType })
        .from(knowledgeVersions)
        .where(inArray(knowledgeVersions.id, headIds))
    : [];
  const currentIds = itemRows.map((row) => row.currentVersionId).filter((id): id is string => Boolean(id));
  const audienceRows = currentIds.length
    ? await db
        .select({ versionId: knowledgeAudienceProjects.versionId, projectId: knowledgeAudienceProjects.projectId })
        .from(knowledgeAudienceProjects)
        .where(inArray(knowledgeAudienceProjects.versionId, currentIds))
    : [];
  const headById = new Map(heads.map((head) => [head.id, head]));
  const grantRows = await db
    .select({ itemId: knowledgeReadGrants.itemId, userId: knowledgeReadGrants.userId, grantedAt: knowledgeReadGrants.grantedAt })
    .from(knowledgeReadGrants)
    .innerJoin(memberships, and(eq(memberships.teamId, knowledgeReadGrants.teamId), eq(memberships.userId, knowledgeReadGrants.userId)))
    .where(and(eq(knowledgeReadGrants.teamId, teamId), gte(knowledgeReadGrants.grantedAt, memberships.createdAt)));
  const memberIds = memberRows.slice(0, MAX_MEMBERS).map((row) => row.userId);
  const connectionRows = memberIds.length
    ? await db
        .select({
          installationId: agentInstallations.id,
          name: agentInstallations.name,
          deviceLabel: agentInstallations.deviceLabel,
          tokenId: tokens.id,
          userId: tokens.userId,
          username: users.username,
          scope: tokens.scope,
          teamId: tokens.teamId,
          projectId: tokens.projectId,
          accessMode: tokens.accessMode,
          managesAccessAt: tokens.managesAccessAt,
        })
        .from(tokens)
        .innerJoin(agentInstallations, eq(agentInstallations.tokenId, tokens.id))
        .innerJoin(users, eq(users.id, tokens.userId))
        .where(
          and(
            isNull(tokens.revokedAt),
            isNull(agentInstallations.revokedAt),
            or(isNull(tokens.expiresAt), gt(tokens.expiresAt, sql`now()`)),
            or(isNull(tokens.setupExpiresAt), sql`${tokens.activatedAt} is not null`, gt(tokens.setupExpiresAt, sql`now()`)),
            inArray(tokens.userId, memberIds),
            or(eq(tokens.teamId, teamId), eq(tokens.scope, 'personal')),
          ),
        )
        .orderBy(asc(users.username), asc(agentInstallations.name), asc(agentInstallations.id))
        .limit(MAX_CONNECTIONS + 1)
    : [];
  const members = new Map(
    memberRows.slice(0, MAX_MEMBERS).map((row) => [
      row.userId,
      { userId: row.userId, username: row.username, label: humanLabel(row.username, row.displayName), role: row.role, createdAt: row.createdAt },
    ]),
  );
  const areas = new Map<string, Area>();
  for (const row of itemRows.slice(0, MAX_ITEMS)) {
    const current = row.currentVersionId ? headById.get(row.currentVersionId) : undefined;
    const draft = row.draftVersionId ? headById.get(row.draftVersionId) : undefined;
    areas.set(row.id, {
      id: row.id,
      key: row.key,
      label: (current?.title ?? draft?.title ?? row.key).slice(0, 180) || row.key,
      restricted: Boolean(row.restrictedAt),
      currentVersionId: row.currentVersionId,
      state: row.state,
      audience: current?.audienceType ?? null,
      projects: audienceRows.filter((audience) => audience.versionId === row.currentVersionId).map((audience) => audience.projectId),
    });
  }
  const connections = connectionRows.slice(0, MAX_CONNECTIONS).map((row) => ({
    installationId: row.installationId,
    tokenId: row.tokenId,
    userId: row.userId,
    label: `${row.username} · ${row.name}${row.deviceLabel && row.deviceLabel !== row.name ? ` · ${row.deviceLabel}` : ''}`.slice(0, 180),
    scope: row.scope,
    teamId: row.teamId,
    projectId: row.projectId,
    accessMode: row.accessMode,
    managesAccess: Boolean(row.managesAccessAt),
  }));
  const grants = new Set(grantRows.filter((row) => members.has(row.userId) && areas.has(row.itemId)).map((row) => grantKey(row.itemId, row.userId)));
  const revision = `ar_${fingerprintJson({
    t: team.id,
    m: [...members.values()].map((member) => [member.userId, member.role, member.createdAt.toISOString()]),
    i: [...areas.values()].map((area) => [area.id, area.restricted, area.currentVersionId, area.state]),
    g: [...grants].sort(),
    c: connections.map((connection) => [connection.installationId, connection.tokenId, connection.scope, connection.teamId, connection.projectId, connection.accessMode, connection.managesAccess]),
  }).slice(0, 40)}`;
  return {
    team,
    members,
    projects: new Map(projectRows.slice(0, MAX_PROJECTS).map((row) => [row.id, row])),
    areas,
    grants,
    connections,
    revision,
    bounded:
      memberRows.length > MAX_MEMBERS ||
      projectRows.length > MAX_PROJECTS ||
      itemRows.length > MAX_ITEMS ||
      connectionRows.length > MAX_CONNECTIONS,
  };
}

/** A copy that commands can change without touching what was loaded. */
function simulate(state: TeamState): TeamState {
  return {
    ...state,
    members: new Map([...state.members].map(([id, member]) => [id, { ...member }])),
    areas: new Map([...state.areas].map(([id, area]) => [id, { ...area }])),
    grants: new Set(state.grants),
    connections: state.connections.map((connection) => ({ ...connection })),
  };
}

const ownerCount = (state: TeamState) => [...state.members.values()].filter((member) => member.role === 'owner').length;

/** What a person may read of one record, and why. Publication is not part of it. */
function humanRead(state: TeamState, userId: string, areaId: string): AccessState {
  const member = state.members.get(userId);
  const area = state.areas.get(areaId);
  if (!member || !area) return { allowed: false, origins: [] };
  if (!area.restricted) return { allowed: true, origins: ['membership'] };
  const origins: Origin[] = [];
  if (state.grants.has(grantKey(areaId, userId))) origins.push('direct');
  if (member.role === 'owner') origins.push('role');
  return { allowed: origins.length > 0, origins };
}

/**
 * Whether a connection's own ceiling reaches a record: the read rules a
 * Knowledge read applies to that credential. A personal or workspace connection
 * reads a workspace-wide record and, by naming the project, one published to a
 * project; a project connection reads only what is published to its project.
 * An analyst connection reads no Knowledge content.
 */
function connectionReach(connection: Connection, area: Area): 'reach' | 'credential_scope' | 'credential_mode' {
  if (connection.accessMode !== 'standard') return 'credential_mode';
  if (connection.scope === 'project') {
    return area.audience === 'selected_projects' && connection.projectId && area.projects.includes(connection.projectId)
      ? 'reach'
      : 'credential_scope';
  }
  return 'reach';
}

const connectionsOf = (state: TeamState, userId: string) => state.connections.filter((connection) => connection.userId === userId);

// --- Authority ---------------------------------------------------------------

type Manager = { role: string };

/**
 * May this actor manage access in this workspace, now?
 *
 * Owner of the workspace, through the browser or through a standard workspace
 * or personal connection whose owner turned "manages access" on. The
 * organization's identity layer has the last word (`project_plan`): in a
 * managed workspace only a human workspace administrator's workspace
 * connection with a current organization proof gets through.
 */
/** The connection half of manager authority: the switch, its scope and its mode. */
async function connectionMayManage(db: Db, actor: AccessActor): Promise<AccessFailure | null> {
  if (actor.channel !== 'mcp') return null;
  const grant = actor.grant;
  if (!grant || grant.accessMode === 'analyst' || grant.execution) return fail('forbidden', SWITCH_OFF);
  if (grant.scope === 'project') return fail('forbidden', PROJECT_CONNECTION);
  const [token] = await db
    .select({ managesAccessAt: tokens.managesAccessAt })
    .from(tokens)
    .where(
      and(
        eq(tokens.id, grant.tokenId),
        eq(tokens.userId, actor.userId),
        isNull(tokens.revokedAt),
        or(isNull(tokens.expiresAt), gt(tokens.expiresAt, sql`clock_timestamp()`)),
      ),
    )
    .limit(1);
  if (!token) return fail('forbidden', 'This connection is no longer current. Nothing was changed.');
  if (!token.managesAccessAt) return fail('forbidden', SWITCH_OFF);
  return null;
}

/**
 * May this actor manage access in this workspace, now?
 *
 * Owner of the workspace, through the browser or through a standard workspace
 * or personal connection whose owner turned "manages access" on. The
 * organization's identity layer has the last word (`project_plan`): in a
 * managed workspace only a human workspace administrator's workspace
 * connection with a current organization proof gets through.
 */
async function managerCheck(db: Db, actor: AccessActor, teamId: string): Promise<AccessFailure | Manager> {
  const [member] = await db
    .select({ role: memberships.role })
    .from(memberships)
    .where(and(eq(memberships.teamId, teamId), membershipUser(actor.userId)))
    .limit(1);
  if (!member) return fail('not_found_or_not_visible', NOT_VISIBLE);
  if (actor.channel === 'mcp' && actor.grant && actor.grant.scope !== 'personal' && actor.grant.teamId !== teamId) {
    return fail('not_found_or_not_visible', NOT_VISIBLE);
  }
  const connection = await connectionMayManage(db, actor);
  if (connection) return connection;
  if (member.role !== 'owner') {
    return fail('forbidden', 'Only an owner of this workspace manages access in it.');
  }
  const denied = await authorizeSecurity(db, 'project_plan', { team_id: teamId });
  if (denied) return fail('forbidden', denied);
  return { role: member.role };
}

// --- Scopes and commands -----------------------------------------------------

type Outer = { kind: 'workspace' | 'project' | 'area'; id: string; teamId: string };

/** The workspace a scope reference sits in, or null when it names nothing. */
async function teamOfScope(db: Db, scope: Ref): Promise<{ teamId: string; id: string } | null> {
  if (scope.kind === 'workspace') {
    const [row] = await db
      .select({ id: teams.id })
      .from(teams)
      .where(isCanonicalUuid(scope.id) ? eq(teams.id, scope.id) : eq(teams.slug, scope.id))
      .limit(1);
    return row ? { teamId: row.id, id: row.id } : null;
  }
  if (!isCanonicalUuid(scope.id)) return null;
  if (scope.kind === 'project') {
    const [row] = await db.select({ teamId: projects.teamId }).from(projects).where(eq(projects.id, scope.id)).limit(1);
    return row ? { teamId: row.teamId, id: scope.id } : null;
  }
  if (scope.kind === 'area') {
    const [row] = await db
      .select({ teamId: knowledgeItems.teamId })
      .from(knowledgeItems)
      .where(and(eq(knowledgeItems.id, scope.id), ne(knowledgeItems.state, 'deleted')))
      .limit(1);
    return row ? { teamId: row.teamId, id: scope.id } : null;
  }
  return null;
}

const areaReachesProject = (area: Area, projectId: string) =>
  area.audience === 'workspace_members' || (area.audience === 'selected_projects' && area.projects.includes(projectId));

type Mutation =
  | { kind: 'grant'; itemId: string; userId: string }
  | { kind: 'revoke'; itemId: string; userId: string }
  | { kind: 'role'; userId: string; role: 'owner' | 'member'; previous: string; username: string }
  | { kind: 'remove'; userId: string; previous: string; username: string }
  | { kind: 'revoke_connection'; installationId: string; ownerId: string; label: string }
  | { kind: 'restrict'; itemId: string; restricted: boolean };

type Evaluation = Projection & { mutations: Mutation[]; commands: AccessCommand[] };

/** A command in the one spelling a plan stores: known keys only, ids resolved. */
function canonicalCommand(raw: unknown, channel: AccessActor['channel'], team: { id: string; slug: string }): AccessCommand {
  const command = raw as Record<string, unknown> | null;
  const ref = (value: unknown, kinds: readonly string[]): Ref => {
    const candidate = value as Record<string, unknown> | null;
    if (!candidate || typeof candidate.kind !== 'string' || typeof candidate.id !== 'string' || !kinds.includes(candidate.kind)) {
      throw new AccessRefusal('invalid_request', `Each reference needs kind (${kinds.join(', ')}) and id.`);
    }
    // A workspace may be named by its slug; everything else by its id.
    const id = candidate.kind === 'workspace' && candidate.id === team.slug ? team.id : candidate.id;
    return { kind: candidate.kind, id };
  };
  const operation = command?.operation;
  if (operation === 'grant_permission' || operation === 'revoke_permission') {
    if (typeof command!.action !== 'string') throw new AccessRefusal('invalid_request', 'A permission command needs an action.');
    return {
      operation,
      subject: ref(command!.subject, ['human']) as { kind: 'human'; id: string },
      scope: ref(command!.scope, ['workspace', 'project', 'area']) as { kind: 'workspace' | 'project' | 'area'; id: string },
      action: command!.action,
    };
  }
  if (operation === 'set_role') {
    if (typeof command!.role !== 'string') throw new AccessRefusal('invalid_request', 'set_role needs a role.');
    return {
      operation,
      subject: ref(command!.subject, ['human']) as { kind: 'human'; id: string },
      scope: ref(command!.scope, ['workspace', 'project']) as { kind: 'workspace' | 'project'; id: string },
      role: command!.role,
    };
  }
  if (operation === 'remove_membership') {
    return {
      operation,
      subject: ref(command!.subject, ['human']) as { kind: 'human'; id: string },
      scope: ref(command!.scope, ['workspace', 'project']) as { kind: 'workspace' | 'project'; id: string },
    };
  }
  if (operation === 'revoke_connection') {
    return {
      operation,
      subject: ref(command!.subject, ['installation']) as { kind: 'installation'; id: string },
      scope: ref(command!.scope, ['workspace', 'project']) as { kind: 'workspace' | 'project'; id: string },
    };
  }
  if (operation === 'set_restriction' && channel === 'browser' && typeof command!.restricted === 'boolean') {
    return { operation, scope: ref(command!.scope, ['area']) as { kind: 'area'; id: string }, restricted: command!.restricted };
  }
  throw new AccessRefusal(
    'invalid_request',
    'Unknown operation. Use grant_permission, revoke_permission, set_role, remove_membership or revoke_connection.',
  );
}

const sameRef = (left: Ref, right: Ref) => left.kind === right.kind && left.id === right.id;

/**
 * Evaluate an ordered batch against the workspace as it stands, one command at
 * a time on a copy, and say what each would change. Throws an AccessRefusal for
 * the first command that cannot be applied, so nothing partial is ever offered.
 * The same function serves preview and apply, which is what makes a preview a
 * faithful account of what apply will do.
 */
async function evaluate(
  db: Db,
  actor: AccessActor,
  loaded: TeamState,
  outer: Outer,
  commands: AccessCommand[],
  hooks: AccessHooks | undefined,
): Promise<Evaluation> {
  const state = simulate(loaded);
  const changes: AccessChange[] = [];
  const coverage: ConnectionEffect[] = [];
  const roleChanges: RoleChange[] = [];
  const mutations: Mutation[] = [];
  const teamRef = { kind: 'workspace', id: state.team.id };
  const member = (id: string) => {
    const found = state.members.get(id);
    if (!found) throw new AccessRefusal('not_found_or_not_visible', NOT_VISIBLE);
    return found;
  };
  const area = (id: string) => {
    const found = state.areas.get(id);
    if (!found) throw new AccessRefusal('not_found_or_not_visible', NOT_VISIBLE);
    return found;
  };
  const workspaceOnly = (scope: Ref) => {
    if (scope.kind !== 'workspace') {
      throw new AccessRefusal(
        'invalid_request',
        'Core roles and memberships are workspace-wide: this workspace has no project roles. Use the workspace as the scope.',
      );
    }
    if (scope.id !== state.team.id) throw new AccessRefusal('invalid_request', 'The command names another workspace than the plan.');
    if (outer.kind !== 'workspace') throw new AccessRefusal('invalid_request', 'A role or membership change needs the workspace as the plan scope.');
  };
  const managedGate = async (action: 'role' | 'remove') => {
    const verdict = await hooks?.beforeAdminMembershipChange?.({ db, teamId: state.team.id, action });
    if (verdict && !verdict.ok) throw new AccessRefusal('forbidden', MANAGED_MEMBERSHIP);
  };
  // Every restricted record a person's reading could change for, before and after one step.
  const readsOf = (userId: string) =>
    new Map([...state.areas.values()].filter((candidate) => candidate.restricted).map((candidate) => [candidate.id, humanRead(state, userId, candidate.id)]));
  const readChanges = (index: number, userId: string, before: Map<string, AccessState>) => {
    for (const [areaId, was] of before) {
      const now = humanRead(state, userId, areaId);
      if (was.allowed === now.allowed && fingerprintJson(was.origins) === fingerprintJson(now.origins)) continue;
      changes.push({ command_index: index, subject: { kind: 'human', id: userId }, scope: { kind: 'area', id: areaId }, action: 'knowledge.read', before: was, after: now });
    }
  };

  for (const [index, command] of commands.entries()) {
    if (command.operation === 'grant_permission' || command.operation === 'revoke_permission') {
      if (!(ACCESS_ACTIONS as readonly string[]).includes(command.action)) {
        throw new AccessRefusal('invalid_request', `This version grants one permission: knowledge.read on one Knowledge record. "${command.action.slice(0, 60)}" is not grantable.`);
      }
      if (command.scope.kind !== 'area') {
        throw new AccessRefusal('invalid_request', 'knowledge.read is granted on one Knowledge record: use a scope of kind "area" with the record id.');
      }
      const target = area(command.scope.id);
      if (outer.kind === 'area' && outer.id !== target.id) throw new AccessRefusal('invalid_request', 'The command names another record than the plan scope.');
      if (outer.kind === 'project' && !areaReachesProject(target, outer.id)) {
        throw new AccessRefusal('invalid_request', 'That record is not published to the project named as the plan scope.');
      }
      const person = member(command.subject.id);
      const key = grantKey(target.id, person.userId);
      if (command.operation === 'grant_permission' && !target.restricted) {
        throw new AccessRefusal(
          'invalid_request',
          'That record is readable by everybody its audience reaches. A workspace owner restricts it on its Knowledge page first; then people can be given knowledge.read on it.',
        );
      }
      const before = humanRead(state, person.userId, target.id);
      if (command.operation === 'grant_permission') state.grants.add(key);
      else state.grants.delete(key);
      const after = humanRead(state, person.userId, target.id);
      changes.push({ command_index: index, subject: { kind: 'human', id: person.userId }, scope: { kind: 'area', id: target.id }, action: 'knowledge.read', before, after });
      for (const connection of connectionsOf(state, person.userId)) {
        const reach = connectionReach(connection, target);
        const beforeAllowed = before.allowed && reach === 'reach';
        const afterAllowed = after.allowed && reach === 'reach';
        coverage.push({
          installation: { kind: 'installation', id: connection.installationId },
          owner: { kind: 'human', id: person.userId },
          command_index: index,
          scope: { kind: 'area', id: target.id },
          action: 'knowledge.read',
          before_allowed: beforeAllowed,
          after_allowed: afterAllowed,
          outcome: reach !== 'reach' ? 'excluded' : beforeAllowed === afterAllowed ? 'unchanged' : afterAllowed ? 'gains_access' : 'loses_access',
          reason:
            reach !== 'reach'
              ? reach
              : beforeAllowed !== afterAllowed
                ? 'inherited_human_access'
                : after.origins.includes('role')
                  ? 'role_inheritance'
                  : 'grant_unchanged',
        });
      }
      mutations.push({ kind: command.operation === 'grant_permission' ? 'grant' : 'revoke', itemId: target.id, userId: person.userId });
      continue;
    }

    if (command.operation === 'set_role') {
      workspaceOnly(command.scope);
      if (!(ACCESS_ROLES as readonly string[]).includes(command.role)) {
        throw new AccessRefusal('invalid_request', `A workspace role is one of: ${ACCESS_ROLES.join(', ')}.`);
      }
      await managedGate('role');
      const person = member(command.subject.id);
      const previous = person.role;
      const next = command.role as 'owner' | 'member';
      if (previous === 'owner' && next !== 'owner' && ownerCount(state) <= 1) {
        throw new AccessRefusal('protected_membership', 'A workspace needs at least one owner. Make another member an owner first.');
      }
      const reads = readsOf(person.userId);
      const managedBefore = new Map(connectionsOf(state, person.userId).map((connection) => [connection.installationId, connection.managesAccess && person.role === 'owner' && connection.scope !== 'project']));
      person.role = next;
      roleChanges.push({ command_index: index, subject: { kind: 'human', id: person.userId }, scope: { kind: 'workspace', id: state.team.id }, before_role: previous, after_role: next });
      readChanges(index, person.userId, reads);
      for (const connection of connectionsOf(state, person.userId)) {
        const beforeAllowed = managedBefore.get(connection.installationId) ?? false;
        const afterAllowed = connection.managesAccess && person.role === 'owner' && connection.scope !== 'project';
        coverage.push({
          installation: { kind: 'installation', id: connection.installationId },
          owner: { kind: 'human', id: person.userId },
          command_index: index,
          scope: teamRef,
          action: 'access.manage',
          before_allowed: beforeAllowed,
          after_allowed: afterAllowed,
          outcome: !connection.managesAccess ? 'excluded' : beforeAllowed === afterAllowed ? 'unchanged' : afterAllowed ? 'gains_access' : 'loses_access',
          reason: !connection.managesAccess ? 'credential_mode' : 'role_inheritance',
        });
      }
      if (previous !== next) mutations.push({ kind: 'role', userId: person.userId, role: next, previous, username: person.username });
      continue;
    }

    if (command.operation === 'remove_membership') {
      workspaceOnly(command.scope);
      await managedGate('remove');
      const person = member(command.subject.id);
      if (person.userId === actor.userId) {
        throw new AccessRefusal('forbidden', 'You cannot remove yourself. Leave the workspace from its page in the browser instead.');
      }
      if (person.role === 'owner' && ownerCount(state) <= 1) {
        throw new AccessRefusal('protected_membership', 'A workspace needs at least one owner. Make another member an owner first.');
      }
      const reads = readsOf(person.userId);
      const removedConnections = connectionsOf(state, person.userId);
      state.members.delete(person.userId);
      for (const key of [...state.grants]) if (key.endsWith(`|${person.userId}`)) state.grants.delete(key);
      state.connections = state.connections.filter((connection) => connection.userId !== person.userId);
      roleChanges.push({ command_index: index, subject: { kind: 'human', id: person.userId }, scope: { kind: 'workspace', id: state.team.id }, before_role: person.role, after_role: null });
      changes.push({
        command_index: index,
        subject: { kind: 'human', id: person.userId },
        scope: teamRef,
        action: 'workspace.access',
        before: { allowed: true, origins: ['membership'] },
        after: { allowed: false, origins: [] },
      });
      for (const [areaId, was] of reads) {
        if (!was.allowed) continue;
        changes.push({ command_index: index, subject: { kind: 'human', id: person.userId }, scope: { kind: 'area', id: areaId }, action: 'knowledge.read', before: was, after: { allowed: false, origins: [] } });
      }
      for (const connection of removedConnections) {
        coverage.push({
          installation: { kind: 'installation', id: connection.installationId },
          owner: { kind: 'human', id: person.userId },
          command_index: index,
          scope: teamRef,
          action: 'workspace.access',
          before_allowed: true,
          after_allowed: false,
          outcome: 'loses_access',
          reason: 'membership_removed',
        });
      }
      mutations.push({ kind: 'remove', userId: person.userId, previous: person.role, username: person.username });
      continue;
    }

    if (command.operation === 'revoke_connection') {
      if (!isCanonicalUuid(command.subject.id)) throw new AccessRefusal('not_found_or_not_visible', NOT_VISIBLE);
      const connection = state.connections.find((candidate) => candidate.installationId === command.subject.id);
      if (!connection) throw new AccessRefusal('not_found_or_not_visible', NOT_VISIBLE);
      if (connection.scope === 'personal') {
        throw new AccessRefusal(
          'forbidden',
          'That is a personal connection: it reaches every workspace its owner is in, so it is theirs to revoke. To end its access here, remove the member from this workspace.',
        );
      }
      if (command.scope.kind === 'workspace' && command.scope.id !== state.team.id) {
        throw new AccessRefusal('invalid_request', 'The command names another workspace than the plan.');
      }
      const commandProject = command.scope.kind === 'project' ? command.scope.id : null;
      if (commandProject && !state.projects.has(commandProject)) throw new AccessRefusal('not_found_or_not_visible', NOT_VISIBLE);
      if (commandProject && connection.projectId !== commandProject) {
        throw new AccessRefusal('invalid_request', 'That connection is not scoped to the project named in the command; name the scope it has.');
      }
      if (outer.kind === 'area') throw new AccessRefusal('invalid_request', 'A connection is revoked with a workspace or project as the plan scope.');
      if (outer.kind === 'project' && connection.projectId !== outer.id) {
        throw new AccessRefusal('invalid_request', 'That connection reaches more than the project named as the plan scope; use the workspace as the scope.');
      }
      const scope = connection.scope === 'project' && connection.projectId ? { kind: 'project', id: connection.projectId } : teamRef;
      state.connections = state.connections.filter((candidate) => candidate.installationId !== connection.installationId);
      changes.push({
        command_index: index,
        subject: { kind: 'installation', id: connection.installationId },
        scope,
        action: 'workspace.access',
        before: { allowed: true, origins: ['inherited'] },
        after: { allowed: false, origins: [] },
      });
      coverage.push({
        installation: { kind: 'installation', id: connection.installationId },
        owner: { kind: 'human', id: connection.userId },
        command_index: index,
        scope,
        action: 'workspace.access',
        before_allowed: true,
        after_allowed: false,
        outcome: 'revoked',
        reason: 'connection_revoked',
      });
      mutations.push({ kind: 'revoke_connection', installationId: connection.installationId, ownerId: connection.userId, label: connection.label });
      continue;
    }

    if (command.operation === 'set_restriction') {
      if (actor.channel !== 'browser') throw new AccessRefusal('invalid_request', 'Restricting a record is done on its Knowledge page.');
      const target = area(command.scope.id);
      if (outer.kind !== 'workspace' && !(outer.kind === 'area' && outer.id === target.id)) {
        throw new AccessRefusal('invalid_request', 'The command names another record than the plan scope.');
      }
      const before = new Map([...state.members.keys()].map((userId) => [userId, humanRead(state, userId, target.id)]));
      target.restricted = command.restricted;
      for (const [userId, was] of before) {
        const now = humanRead(state, userId, target.id);
        if (was.allowed === now.allowed && fingerprintJson(was.origins) === fingerprintJson(now.origins)) continue;
        changes.push({ command_index: index, subject: { kind: 'human', id: userId }, scope: { kind: 'area', id: target.id }, action: 'knowledge.read', before: was, after: now });
        for (const connection of connectionsOf(state, userId)) {
          const reach = connectionReach(connection, target);
          if (reach !== 'reach') continue;
          coverage.push({
            installation: { kind: 'installation', id: connection.installationId },
            owner: { kind: 'human', id: userId },
            command_index: index,
            scope: { kind: 'area', id: target.id },
            action: 'knowledge.read',
            before_allowed: was.allowed,
            after_allowed: now.allowed,
            outcome: was.allowed === now.allowed ? 'unchanged' : now.allowed ? 'gains_access' : 'loses_access',
            reason: 'inherited_human_access',
          });
        }
      }
      mutations.push({ kind: 'restrict', itemId: target.id, restricted: command.restricted });
      continue;
    }
  }

  const changed = coverage.filter((item) => ['gains_access', 'loses_access', 'revoked', 'requires_reauthorization'].includes(item.outcome));
  const people = new Set([
    ...changes.filter((change) => change.subject.kind === 'human').map((change) => change.subject.id),
    ...roleChanges.map((change) => change.subject.id),
    ...coverage.filter((item) => item.outcome === 'revoked').map((item) => item.owner.id),
  ]);
  const scopes = new Set([...changes.map((change) => `${change.scope.kind}:${change.scope.id}`), ...roleChanges.map((change) => `${change.scope.kind}:${change.scope.id}`)]);
  const truncated = changes.length > MAX_CHANGES || coverage.length > MAX_COVERAGE || loaded.bounded;
  const visibleConnections = new Set(coverage.map((item) => item.installation.id));
  return {
    changes: changes.slice(0, MAX_CHANGES),
    impact: {
      status: truncated ? 'partial' : 'complete',
      people: people.size,
      connections: new Set(changed.map((item) => item.installation.id)).size,
      scopes: scopes.size,
    },
    connection_coverage: {
      items: coverage.slice(0, MAX_COVERAGE),
      total_visible: loaded.bounded ? null : visibleConnections.size,
      truncated: coverage.length > MAX_COVERAGE || loaded.bounded,
    },
    role_changes: roleChanges,
    mutations,
    commands,
  };
}

// --- Preview -----------------------------------------------------------------

type PlanPayload = {
  v: 1;
  actor: string;
  token: string | null;
  channel: AccessActor['channel'];
  team: string;
  scope: { kind: Outer['kind']; id: string };
  commands: AccessCommand[];
  revision: string;
  exp: number;
};

async function resolveOuter(db: Db, actor: AccessActor, scope: unknown): Promise<Outer | AccessFailure> {
  const candidate = scope as Record<string, unknown> | null;
  if (!candidate || typeof candidate.kind !== 'string' || typeof candidate.id !== 'string' || !['workspace', 'project', 'area'].includes(candidate.kind)) {
    return fail('invalid_request', 'scope needs kind (workspace, project or area) and id.');
  }
  const found = await teamOfScope(db, { kind: candidate.kind, id: candidate.id });
  if (!found) return fail('not_found_or_not_visible', NOT_VISIBLE);
  const authority = await managerCheck(db, actor, found.teamId);
  if ('status' in authority) return authority;
  return { kind: candidate.kind as Outer['kind'], id: found.id, teamId: found.teamId };
}

export async function previewAccessChange(
  db: Db,
  actor: AccessActor,
  input: { scope: unknown; commands: unknown },
  hooks?: AccessHooks,
  now: Date = new Date(),
): Promise<PreviewSuccess | AccessFailure> {
  if (!Array.isArray(input.commands) || input.commands.length === 0 || input.commands.length > MAX_COMMANDS) {
    return fail('invalid_request', `commands needs between 1 and ${MAX_COMMANDS} commands.`);
  }
  const outer = await resolveOuter(db, actor, input.scope);
  if ('status' in outer) return outer;
  const state = await loadTeamState(db, outer.teamId);
  if (!state) return fail('not_found_or_not_visible', NOT_VISIBLE);
  try {
    const commands = input.commands.map((command) => canonicalCommand(command, actor.channel, state.team));
    const evaluation = await evaluate(db, actor, state, outer, commands, hooks);
    const expiresAt = new Date(now.getTime() + PLAN_TTL_MS);
    const payload: PlanPayload = {
      v: 1,
      actor: actor.userId,
      token: actor.grant?.tokenId ?? null,
      channel: actor.channel,
      team: state.team.id,
      scope: { kind: outer.kind, id: outer.id },
      commands,
      revision: state.revision,
      exp: expiresAt.getTime(),
    };
    const token = await sealAccessValue(db, 'plan', payload);
    if (token.length > 8192) return fail('invalid_request', 'That batch is too large for one plan; split it.');
    return {
      status: 'ok',
      revision: state.revision,
      plan_token: token,
      expires_at: expiresAt.toISOString(),
      changes: evaluation.changes,
      impact: evaluation.impact,
      connection_coverage: evaluation.connection_coverage,
      role_changes: evaluation.role_changes,
    };
  } catch (error) {
    if (error instanceof AccessRefusal) return fail(error.code, error.message);
    throw error;
  }
}

// --- Apply -------------------------------------------------------------------

export type AccessNotice = {
  kind: 'connection_revoked';
  userId: string;
  connection: string;
  actorLabel: string;
  teamId: string;
  teamName: string;
  teamSlug: string;
};

export type ApplyOutcome = (ApplySuccess & { notices: AccessNotice[]; removedMembers: number }) | AccessFailure;

const sameCredential = (payload: PlanPayload, actor: AccessActor) =>
  payload.actor === actor.userId && payload.channel === actor.channel && payload.token === (actor.grant?.tokenId ?? null);

export async function applyAccessChange(
  db: Db,
  actor: AccessActor,
  input: { plan_token: unknown; request_id: unknown },
  hooks?: AccessHooks,
  now: Date = new Date(),
): Promise<ApplyOutcome> {
  if (typeof input.request_id !== 'string' || !isCanonicalUuid(input.request_id)) {
    return fail('invalid_request', 'request_id must be a UUID you generate once for this change and reuse only to retry it.');
  }
  const requestId = input.request_id.toLowerCase();
  if (typeof input.plan_token !== 'string') return fail('invalid_plan', 'plan_token is not a plan this server issued.');
  const sealed = input.plan_token;
  const payload = await openAccessValue<PlanPayload>(db, 'plan', sealed);
  if (!payload || payload.v !== 1 || !Array.isArray(payload.commands)) {
    return fail('invalid_plan', 'plan_token is not a plan this server issued. Preview the change again.');
  }
  if (!sameCredential(payload, actor)) {
    return fail('invalid_plan', 'This plan was issued to another person or connection. Preview the change again from this one.');
  }
  const hash = planHash(sealed);

  const replay = async (database: Db): Promise<ApplyOutcome | null> => {
    const [receipt] = await database
      .select()
      .from(accessChanges)
      .where(and(eq(accessChanges.actorId, actor.userId), eq(accessChanges.requestId, requestId)))
      .limit(1);
    if (!receipt) return null;
    if (receipt.planHash !== hash || receipt.channel !== actor.channel || (receipt.tokenId ?? null) !== (actor.grant?.tokenId ?? null)) {
      return fail('idempotency_conflict', 'That request_id already applied a different change. Generate a new request_id for a new change.');
    }
    // A replay answers only somebody who may still see it.
    const authority = await managerCheck(database, actor, receipt.teamId);
    if ('status' in authority) return fail('not_found_or_not_visible', NOT_VISIBLE);
    const recorded = receipt.result as ApplySuccess;
    return { ...recorded, replayed: true, notices: [], removedMembers: 0 };
  };

  const earlier = await replay(db);
  if (earlier) return earlier;
  if (payload.exp <= now.getTime()) return fail('expired_plan', 'This plan expired. Preview the change again; nothing was changed.');

  try {
    const result = await db.transaction(async (tx) => {
      const t = tx as unknown as Db;
      await t.execute(sql`select ${teams.id} from ${teams} where ${teams.id} = ${payload.team} for update`);
      // A retry that raced the first attempt finds its receipt here.
      const raced = await replay(t);
      if (raced) return { kind: 'replay' as const, outcome: raced };
      const authority = await managerCheck(t, actor, payload.team);
      if ('status' in authority) throw new AccessRefusal(authority.code, authority.message);
      const found = await teamOfScope(t, payload.scope);
      if (!found || found.teamId !== payload.team) throw new AccessRefusal('stale_plan', 'The plan scope changed since the preview. Preview the change again.');
      const state = await loadTeamState(t, payload.team);
      if (!state) throw new AccessRefusal('not_found_or_not_visible', NOT_VISIBLE);
      if (state.revision !== payload.revision) {
        throw new AccessRefusal('stale_plan', 'Access in this workspace changed since the preview. Read it again and preview a fresh change; nothing was changed.');
      }
      const outer: Outer = { kind: payload.scope.kind, id: found.id, teamId: payload.team };
      const evaluation = await evaluate(t, actor, state, outer, payload.commands, hooks);
      const notices: AccessNotice[] = [];
      let removedMembers = 0;
      for (const mutation of evaluation.mutations) {
        if (mutation.kind === 'grant') {
          await t
            .insert(knowledgeReadGrants)
            .values({ itemId: mutation.itemId, teamId: payload.team, userId: mutation.userId, grantedBy: actor.userId, grantedAt: now })
            .onConflictDoUpdate({ target: [knowledgeReadGrants.itemId, knowledgeReadGrants.userId], set: { grantedBy: actor.userId, grantedAt: now } });
        } else if (mutation.kind === 'revoke') {
          await t.delete(knowledgeReadGrants).where(and(eq(knowledgeReadGrants.itemId, mutation.itemId), eq(knowledgeReadGrants.userId, mutation.userId)));
        } else if (mutation.kind === 'restrict') {
          await t
            .update(knowledgeItems)
            .set({ ...(mutation.restricted ? { restrictedAt: now, restrictedBy: actor.userId } : { restrictedAt: null, restrictedBy: null }),
              generation: sql`${knowledgeItems.generation} + 1`, updatedAt: now })
            .where(and(eq(knowledgeItems.id, mutation.itemId), eq(knowledgeItems.teamId, payload.team)));
        } else if (mutation.kind === 'role' || mutation.kind === 'remove') {
          const changed = await mutateWorkspaceMembership(t, {
            teamId: payload.team,
            actorId: actor.userId,
            targetId: mutation.userId,
            nextRole: mutation.kind === 'role' ? mutation.role : null,
          });
          if (!changed.ok) {
            throw new AccessRefusal(
              changed.reason === 'last_owner' ? 'protected_membership' : 'stale_plan',
              changed.reason === 'last_owner'
                ? 'A workspace needs at least one owner. Make another member an owner first.'
                : 'The membership changed since the preview. Preview the change again.',
            );
          }
          if (mutation.kind === 'remove') removedMembers += 1;
          await appendMembershipChange(t, {
            teamId: payload.team,
            teamSlug: state.team.slug,
            action: mutation.kind === 'role' ? 'role_changed' : 'removed',
            subjectId: mutation.userId,
            subjectLabel: mutation.username,
            previousRole: changed.previousRole,
            nextRole: mutation.kind === 'role' ? mutation.role : null,
            source: mutation.userId === actor.userId ? 'self' : 'owner',
            route: actor.channel === 'mcp' ? 'MCP apply_access_change' : 'POST /app/teams/:slug/access',
            actorId: actor.userId,
            actorLabel: actor.label,
          });
        } else if (mutation.kind === 'revoke_connection') {
          const revoked = await revokeAgentInstallation(t, mutation.ownerId, mutation.installationId);
          if ('error' in revoked) throw new AccessRefusal('stale_plan', 'That connection changed since the preview. Preview the change again.');
          if (mutation.ownerId !== actor.userId) {
            notices.push({
              kind: 'connection_revoked',
              userId: mutation.ownerId,
              connection: mutation.label,
              actorLabel: actor.label,
              teamId: payload.team,
              teamName: state.team.name,
              teamSlug: state.team.slug,
            });
          }
        }
      }
      const after = await loadTeamState(t, payload.team);
      const auditId = randomUUID();
      const success: ApplySuccess = {
        status: 'ok',
        revision: after?.revision ?? state.revision,
        request_id: requestId,
        audit_id: auditId,
        replayed: false,
        changes: evaluation.changes,
        impact: evaluation.impact,
        connection_coverage: evaluation.connection_coverage,
        role_changes: evaluation.role_changes,
      };
      await t.insert(accessChanges).values({
        id: auditId,
        at: now,
        teamId: payload.team,
        actorId: actor.userId,
        actorLabel: actor.label.slice(0, 120),
        tokenId: actor.grant?.tokenId ?? null,
        installationId: actor.grant?.installationId ?? null,
        channel: actor.channel,
        requestId,
        planHash: hash,
        commands: payload.commands,
        result: success,
        revisionBefore: state.revision,
        revisionAfter: success.revision,
      });
      await criticalAudit(t, { teamId: payload.team, actorId: actor.userId, action: 'access_changed', subjectId: auditId });
      return { kind: 'applied' as const, success, notices, removedMembers, mutations: evaluation.mutations };
    });
    if (result.kind === 'replay') return result.outcome;
    await recordActivity(db, actor, payload.team, result.mutations);
    if (result.removedMembers > 0) await hooks?.teamMemberCountChanged?.({ db, teamId: payload.team });
    return { ...result.success, notices: result.notices, removedMembers: result.removedMembers };
  } catch (error) {
    if (error instanceof AccessRefusal) return fail(error.code, error.message);
    throw error;
  }
}

/**
 * The team feed gets the lines its readers already get for the same acts from
 * the People tab and Agent connections. A Knowledge grant or restriction gets
 * none: every member reads the feed, and a line about a restricted record would
 * tell them it exists. Those are in `access_changes` and the audit export.
 */
async function recordActivity(db: Db, actor: AccessActor, teamId: string, mutations: Mutation[]) {
  const via = actor.channel === 'mcp' ? ' through an agent' : '';
  for (const mutation of mutations) {
    if (mutation.kind === 'role') {
      await track(db, {
        teamId,
        userId: actor.userId,
        tokenId: actor.grant?.tokenId ?? null,
        action: mutation.role === 'owner' ? 'member_promoted' : 'member_demoted',
        detail:
          mutation.role === 'owner'
            ? `${mutation.username} was made an owner by ${actor.label}${via}`
            : mutation.userId === actor.userId
              ? `${actor.label} stepped down to member${via}`
              : `${mutation.username} was demoted to member by ${actor.label}${via}`,
      });
    } else if (mutation.kind === 'remove') {
      await track(db, { teamId, userId: actor.userId, tokenId: actor.grant?.tokenId ?? null, action: 'member_removed', detail: `${mutation.username} was removed by ${actor.label}${via}` });
    } else if (mutation.kind === 'revoke_connection') {
      await track(db, {
        teamId,
        userId: actor.userId,
        tokenId: actor.grant?.tokenId ?? null,
        action: 'connection_revoked',
        detail: `${actor.label} revoked the connection ${mutation.label}${via}`,
      });
    }
  }
}

/** Tell a connection's owner that somebody else revoked it. Best effort, after commit. */
export async function deliverAccessNotices(db: Db, env: Env, notices: AccessNotice[]) {
  for (const notice of notices) {
    const [owner] = await db.select({ email: users.email }).from(users).where(eq(users.id, notice.userId)).limit(1);
    if (!owner?.email) continue;
    await sendMail(env, {
      to: owner.email,
      ...connectionRevokedEmail(env.baseUrl, { connection: notice.connection, actor: notice.actorLabel, workspace: notice.teamName, teamSlug: notice.teamSlug }),
    });
  }
}

// --- Reading the graph -------------------------------------------------------

type GraphNode = { ref: Ref; label: string; available_actions?: string[]; available_roles?: string[] };
type GraphEdge = {
  source: Ref;
  target: Ref;
  relation: 'contains' | 'connected_as' | 'permission' | 'member_of' | 'owned_by';
  action: string;
  effect: 'association' | 'allow' | 'deny';
  origin: string;
  role?: string;
};
export type AccessGraph = {
  status: 'ok';
  revision: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  next_cursor: string | null;
  truncated: boolean;
};

type CursorPayload = {
  v: 1;
  actor: string;
  token: string | null;
  view: 'self' | 'managed';
  query: string | null;
  scope: Ref | null;
  subject: Ref | null;
  revision: string;
  offset: number;
};

const nodeKey = (ref: Ref) => `${ref.kind}:${ref.id}`;
const structural = (source: Ref, target: Ref, relation: 'contains' | 'connected_as' | 'owned_by'): GraphEdge => ({
  source,
  target,
  relation,
  action: '',
  effect: 'association',
  origin: 'structural',
});

/** Everything one workspace's managers may see of it, in a stable order. */
function managedGraph(state: TeamState) {
  const nodes: Array<GraphNode & { key?: string }> = [];
  const edges: GraphEdge[] = [];
  const workspace = { kind: 'workspace', id: state.team.id };
  nodes.push({ ref: workspace, label: state.team.name.slice(0, 180) || state.team.slug, available_roles: [...ACCESS_ROLES] });
  for (const project of state.projects.values()) {
    const ref = { kind: 'project', id: project.id };
    nodes.push({ ref, label: project.name.slice(0, 180) || project.slug });
    edges.push(structural(workspace, ref, 'contains'));
  }
  for (const member of state.members.values()) {
    const ref = { kind: 'human', id: member.userId };
    nodes.push({ ref, label: member.label });
    edges.push({ source: ref, target: workspace, relation: 'member_of', action: '', effect: 'association', origin: 'membership', role: member.role });
  }
  for (const connection of state.connections) {
    const ref = { kind: 'installation', id: connection.installationId };
    nodes.push({ ref, label: connection.label });
    edges.push(structural(ref, { kind: 'human', id: connection.userId }, 'owned_by'));
    edges.push(
      structural(ref, connection.scope === 'project' && connection.projectId ? { kind: 'project', id: connection.projectId } : workspace, 'connected_as'),
    );
  }
  for (const area of state.areas.values()) {
    const ref = { kind: 'area', id: area.id };
    nodes.push({ ref, label: area.label, key: area.key, ...(area.restricted ? { available_actions: [...ACCESS_ACTIONS] } : {}) });
    if (area.audience === 'workspace_members') edges.push(structural(workspace, ref, 'contains'));
    for (const projectId of area.projects) if (state.projects.has(projectId)) edges.push(structural({ kind: 'project', id: projectId }, ref, 'contains'));
    if (!area.restricted) continue;
    for (const member of state.members.values()) {
      const read = humanRead(state, member.userId, area.id);
      for (const origin of read.origins) {
        edges.push({ source: { kind: 'human', id: member.userId }, target: ref, relation: 'permission', action: 'knowledge.read', effect: 'allow', origin });
      }
    }
  }
  return { nodes, edges };
}

function page(
  all: Array<GraphNode & { key?: string }>,
  edges: GraphEdge[],
  filter: (node: GraphNode & { key?: string }) => boolean,
  offset: number,
  limit: number,
) {
  const matching = all.filter(filter);
  const slice = matching.slice(offset, offset + limit);
  const on = new Set(slice.map((node) => nodeKey(node.ref)));
  const seen = new Set<string>();
  const pageEdges = edges.filter((edge) => {
    if (!on.has(nodeKey(edge.source)) || !on.has(nodeKey(edge.target))) return false;
    const key = `${nodeKey(edge.source)}>${nodeKey(edge.target)}>${edge.relation}>${edge.action}>${edge.origin}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    nodes: slice.map(({ key: _key, ...node }) => node),
    edges: pageEdges.slice(0, 1000),
    more: matching.length > offset + limit,
  };
}

const matches = (query: string | null) => (node: GraphNode & { key?: string }) =>
  !query || node.label.toLowerCase().includes(query.toLowerCase()) || Boolean(node.key && node.key.toLowerCase().includes(query.toLowerCase()));

export async function getAccess(
  db: Db,
  actor: AccessActor,
  input: { view?: unknown; subject?: unknown; scope?: unknown; query?: unknown; limit?: unknown; cursor?: unknown },
): Promise<AccessGraph | AccessFailure> {
  let view: 'self' | 'managed' = input.view === 'managed' ? 'managed' : 'self';
  if (input.view !== undefined && input.view !== 'self' && input.view !== 'managed') return fail('invalid_request', 'view is self or managed.');
  let query = typeof input.query === 'string' && input.query.trim() ? input.query.trim().slice(0, 100) : null;
  let scope = (input.scope as Ref | undefined) ?? null;
  let subject = (input.subject as Ref | undefined) ?? null;
  const limit = typeof input.limit === 'number' && Number.isInteger(input.limit) ? Math.min(Math.max(input.limit, 1), 100) : 30;
  let offset = 0;
  let boundRevision: string | null = null;
  if (input.cursor !== undefined) {
    const cursor = typeof input.cursor === 'string' ? await openAccessValue<CursorPayload>(db, 'cursor', input.cursor) : null;
    if (!cursor || cursor.v !== 1 || cursor.actor !== actor.userId || cursor.token !== (actor.grant?.tokenId ?? null)) {
      return fail('invalid_request', 'cursor is not one this server issued to this connection. Read again without it.');
    }
    const differs =
      (input.view !== undefined && input.view !== cursor.view) ||
      (query !== null && query !== cursor.query) ||
      (scope !== null && fingerprintJson(scope) !== fingerprintJson(cursor.scope)) ||
      (subject !== null && fingerprintJson(subject) !== fingerprintJson(cursor.subject));
    if (differs) return fail('invalid_request', 'A cursor continues the read it came from: send it alone, or read again without it.');
    view = cursor.view;
    query = cursor.query;
    scope = cursor.scope;
    subject = cursor.subject;
    offset = cursor.offset;
    boundRevision = cursor.revision;
  }
  for (const ref of [scope, subject]) {
    if (ref && (typeof ref.kind !== 'string' || typeof ref.id !== 'string')) return fail('invalid_request', 'A reference needs kind and id.');
  }
  const next = async (revision: string, more: boolean) =>
    more
      ? sealAccessValue(db, 'cursor', { v: 1, actor: actor.userId, token: actor.grant?.tokenId ?? null, view, query, scope, subject, revision, offset: offset + limit } satisfies CursorPayload)
      : null;

  if (view === 'managed') {
    if (actor.channel === 'mcp' && actor.grant?.scope === 'project') return fail('forbidden', PROJECT_CONNECTION);
    if (!scope) {
      // The workspaces this person may manage through this connection.
      const connection = await connectionMayManage(db, actor);
      if (connection) return connection;
      const owned = await db
        .select({ id: teams.id, name: teams.name, slug: teams.slug })
        .from(memberships)
        .innerJoin(teams, eq(teams.id, memberships.teamId))
        .where(
          and(
            membershipUser(actor.userId),
            eq(memberships.role, 'owner'),
            actor.grant && actor.grant.scope !== 'personal' && actor.grant.teamId ? eq(teams.id, actor.grant.teamId) : undefined,
          ),
        )
        .orderBy(asc(teams.name))
        .limit(MAX_SELF_WORKSPACES + 1);
      const nodes: GraphNode[] = [];
      for (const team of owned.slice(0, MAX_SELF_WORKSPACES)) {
        if (await authorizeSecurity(db, 'project_plan', { team_id: team.id })) continue;
        nodes.push({ ref: { kind: 'workspace', id: team.id }, label: team.name.slice(0, 180) || team.slug, available_roles: [...ACCESS_ROLES] });
      }
      const filtered = nodes.filter(matches(query));
      const slice = filtered.slice(offset, offset + limit);
      const revision = `ar_${fingerprintJson(nodes.map((node) => node.ref.id)).slice(0, 40)}`;
      if (boundRevision && boundRevision !== revision) return fail('stale_cursor', 'The list changed since this cursor. Read again without it.');
      const more = filtered.length > offset + limit;
      return { status: 'ok', revision, nodes: slice, edges: [], next_cursor: await next(revision, more), truncated: more || owned.length > MAX_SELF_WORKSPACES };
    }
    if (!['workspace', 'project', 'area'].includes(scope.kind)) return fail('invalid_request', 'scope kind is workspace, project or area.');
    const found = await teamOfScope(db, scope);
    if (!found) return fail('not_found_or_not_visible', NOT_VISIBLE);
    const authority = await managerCheck(db, actor, found.teamId);
    if ('status' in authority) return authority;
    const state = await loadTeamState(db, found.teamId);
    if (!state) return fail('not_found_or_not_visible', NOT_VISIBLE);
    if (boundRevision && boundRevision !== state.revision) return fail('stale_cursor', 'Access changed since this cursor. Read again without it.');
    const graph = managedGraph(state);
    let keep: (node: GraphNode & { key?: string }) => boolean = matches(query);
    if (scope.kind !== 'workspace' || subject) {
      const focus = new Set<string>();
      if (scope.kind === 'project') {
        focus.add(nodeKey({ kind: 'project', id: found.id }));
        for (const connection of state.connections) if (connection.projectId === found.id) focus.add(nodeKey({ kind: 'installation', id: connection.installationId }));
        for (const area of state.areas.values()) if (areaReachesProject(area, found.id)) focus.add(nodeKey({ kind: 'area', id: area.id }));
        for (const member of state.members.values()) focus.add(nodeKey({ kind: 'human', id: member.userId }));
      } else if (scope.kind === 'area') {
        focus.add(nodeKey({ kind: 'area', id: found.id }));
        const area = state.areas.get(found.id);
        if (area?.restricted) for (const member of state.members.values()) if (humanRead(state, member.userId, area.id).allowed) focus.add(nodeKey({ kind: 'human', id: member.userId }));
      }
      if (subject) {
        const subjectFocus = new Set<string>();
        if (subject.kind === 'human' && state.members.has(subject.id)) {
          subjectFocus.add(nodeKey(subject));
          subjectFocus.add(nodeKey({ kind: 'workspace', id: state.team.id }));
          for (const connection of connectionsOf(state, subject.id)) subjectFocus.add(nodeKey({ kind: 'installation', id: connection.installationId }));
          for (const area of state.areas.values()) if (area.restricted && humanRead(state, subject.id, area.id).allowed) subjectFocus.add(nodeKey({ kind: 'area', id: area.id }));
        } else if (subject.kind === 'installation') {
          const connection = state.connections.find((candidate) => candidate.installationId === subject!.id);
          if (connection) {
            subjectFocus.add(nodeKey(subject));
            subjectFocus.add(nodeKey({ kind: 'human', id: connection.userId }));
            subjectFocus.add(nodeKey(connection.scope === 'project' && connection.projectId ? { kind: 'project', id: connection.projectId } : { kind: 'workspace', id: state.team.id }));
          }
        }
        if (subjectFocus.size === 0) return fail('not_found_or_not_visible', NOT_VISIBLE);
        if (focus.size > 0) for (const key of [...subjectFocus]) if (!focus.has(key) && !key.startsWith('workspace:')) subjectFocus.delete(key);
        focus.clear();
        for (const key of subjectFocus) focus.add(key);
      }
      const base = keep;
      keep = (node) => focus.has(nodeKey(node.ref)) && base(node);
    }
    const result = page(graph.nodes, graph.edges, keep, offset, limit);
    return {
      status: 'ok',
      revision: state.revision,
      nodes: result.nodes,
      edges: result.edges,
      next_cursor: await next(state.revision, result.more),
      truncated: result.more || state.bounded,
    };
  }

  // Self view: the caller, the connections of theirs that reach where this one
  // does, and the restricted records they may read through this one.
  if (subject && !(subject.kind === 'human' && subject.id === actor.userId) && subject.kind !== 'installation') {
    return fail('not_found_or_not_visible', NOT_VISIBLE);
  }
  const grant = actor.grant;
  const reachable = await db
    .select({ id: teams.id, role: memberships.role })
    .from(memberships)
    .innerJoin(teams, eq(teams.id, memberships.teamId))
    .where(and(membershipUser(actor.userId), grant && grant.scope !== 'personal' && grant.teamId ? eq(teams.id, grant.teamId) : undefined))
    .orderBy(asc(teams.name))
    .limit(MAX_SELF_WORKSPACES + 1);
  let teamIds = reachable.slice(0, MAX_SELF_WORKSPACES).map((row) => row.id);
  if (scope) {
    const found = await teamOfScope(db, scope);
    if (!found || !teamIds.includes(found.teamId)) return fail('not_found_or_not_visible', NOT_VISIBLE);
    teamIds = [found.teamId];
  }
  const [me] = await db.select({ username: users.username, displayName: users.displayName }).from(users).where(eq(users.id, actor.userId)).limit(1);
  const self = { kind: 'human', id: actor.userId };
  const nodes: Array<GraphNode & { key?: string }> = [{ ref: self, label: me ? humanLabel(me.username, me.displayName) : actor.label }];
  const edges: GraphEdge[] = [];
  const revisions: string[] = [];
  let bounded = reachable.length > MAX_SELF_WORKSPACES;
  const ownConnection = grant ? { scope: grant.scope, projectId: grant.projectId, accessMode: grant.accessMode ?? 'standard' } : null;
  for (const teamId of teamIds) {
    const state = await loadTeamState(db, teamId);
    if (!state) continue;
    revisions.push(state.revision);
    bounded ||= state.bounded;
    const workspace = { kind: 'workspace', id: state.team.id };
    nodes.push({ ref: workspace, label: state.team.name.slice(0, 180) || state.team.slug });
    const mine = state.members.get(actor.userId);
    if (mine) edges.push({ source: self, target: workspace, relation: 'member_of', action: '', effect: 'association', origin: 'membership', role: mine.role });
    for (const connection of connectionsOf(state, actor.userId)) {
      if (grant && grant.scope === 'project' && connection.installationId !== grant.installationId) continue;
      const ref = { kind: 'installation', id: connection.installationId };
      if (!nodes.some((node) => nodeKey(node.ref) === nodeKey(ref))) nodes.push({ ref, label: connection.label });
      edges.push(structural(ref, self, 'owned_by'));
      const target = connection.scope === 'project' && connection.projectId ? { kind: 'project', id: connection.projectId } : workspace;
      if (target.kind === 'project' && !nodes.some((node) => nodeKey(node.ref) === nodeKey(target))) {
        const project = state.projects.get(target.id);
        if (project) {
          nodes.push({ ref: target, label: project.name.slice(0, 180) || project.slug });
          edges.push(structural(workspace, target, 'contains'));
        }
      }
      edges.push(structural(ref, target, 'connected_as'));
    }
    for (const area of state.areas.values()) {
      if (!area.restricted) continue;
      const read = humanRead(state, actor.userId, area.id);
      if (!read.allowed) continue;
      if (ownConnection) {
        const reach = connectionReach(
          { installationId: '', tokenId: '', userId: actor.userId, label: '', scope: ownConnection.scope, teamId, projectId: ownConnection.projectId, accessMode: ownConnection.accessMode, managesAccess: false },
          area,
        );
        if (reach !== 'reach') continue;
      }
      const ref = { kind: 'area', id: area.id };
      nodes.push({ ref, label: area.label, key: area.key });
      if (area.audience === 'workspace_members') edges.push(structural(workspace, ref, 'contains'));
      for (const origin of read.origins) edges.push({ source: self, target: ref, relation: 'permission', action: 'knowledge.read', effect: 'allow', origin });
    }
  }
  const revision = `ar_${fingerprintJson([actor.userId, ...revisions]).slice(0, 40)}`;
  if (boundRevision && boundRevision !== revision) return fail('stale_cursor', 'Access changed since this cursor. Read again without it.');
  let keep = matches(query);
  if (subject?.kind === 'installation') {
    const owned = edges.some((edge) => edge.relation === 'owned_by' && edge.source.id === subject!.id);
    if (!owned) return fail('not_found_or_not_visible', NOT_VISIBLE);
    const focus = new Set([nodeKey(subject), nodeKey(self)]);
    for (const edge of edges) if (edge.relation === 'connected_as' && edge.source.id === subject.id) focus.add(nodeKey(edge.target));
    const base = keep;
    keep = (node) => focus.has(nodeKey(node.ref)) && base(node);
  }
  const result = page(nodes, edges, keep, offset, limit);
  return { status: 'ok', revision, nodes: result.nodes, edges: result.edges, next_cursor: await next(revision, result.more), truncated: result.more || bounded };
}

// --- Console readers ---------------------------------------------------------

/**
 * Turn "manages access" on or off for one of the person's own connections.
 * Browser only, by decision: no tool can turn it on, and a connection that
 * existed before it had it off. It gives the connection nothing by itself:
 * the person must also own the workspace a change is about, at the time.
 */
export async function setManagesAccess(db: Db, userId: string, tokenId: string, on: boolean, now: Date = new Date()) {
  if (!isCanonicalUuid(tokenId)) return { error: 'That connection is not one of yours.' } as const;
  const [row] = await db
    .select({ id: tokens.id, name: tokens.name, scope: tokens.scope, accessMode: tokens.accessMode, managesAccessAt: tokens.managesAccessAt })
    .from(tokens)
    .where(and(eq(tokens.id, tokenId), eq(tokens.userId, userId), isNull(tokens.revokedAt)))
    .limit(1);
  if (!row) return { error: 'That connection is not one of yours, or it was revoked.' } as const;
  if (on && (row.scope === 'project' || row.accessMode !== 'standard')) {
    return { error: 'Only a workspace or personal connection can manage access; a project or analyst connection cannot.' } as const;
  }
  if (Boolean(row.managesAccessAt) !== on) {
    await db.update(tokens).set({ managesAccessAt: on ? now : null }).where(eq(tokens.id, row.id));
  }
  return { ok: true as const, name: row.name, changed: Boolean(row.managesAccessAt) !== on };
}

/**
 * Who may read each record, by name, for the Knowledge page's "Who can read"
 * control. For owners only: it names restricted records' readers.
 */
export async function knowledgeReadersForTeam(db: Db, teamId: string) {
  const state = await loadTeamState(db, teamId);
  const result = new Map<
    string,
    {
      restricted: boolean;
      readers: Array<{ userId: string; label: string; origins: Origin[] }>;
      others: Array<{ userId: string; label: string }>;
    }
  >();
  if (!state) return result;
  for (const area of state.areas.values()) {
    const readers: Array<{ userId: string; label: string; origins: Origin[] }> = [];
    const others: Array<{ userId: string; label: string }> = [];
    for (const member of state.members.values()) {
      const read = humanRead(state, member.userId, area.id);
      if (area.restricted && read.allowed) readers.push({ userId: member.userId, label: member.label, origins: read.origins });
      else if (area.restricted) others.push({ userId: member.userId, label: member.label });
    }
    result.set(area.id, { restricted: area.restricted, readers, others });
  }
  return result;
}

/** One browser change: preview and apply in the same request, through the same functions as MCP. */
export async function applyFromConsole(
  db: Db,
  actor: Omit<AccessActor, 'channel' | 'grant'>,
  scope: Ref,
  commands: AccessCommand[],
  hooks?: AccessHooks,
): Promise<ApplyOutcome> {
  const browser: AccessActor = { ...actor, channel: 'browser' };
  const preview = await previewAccessChange(db, browser, { scope, commands }, hooks);
  if (preview.status === 'error') return preview;
  return applyAccessChange(db, browser, { plan_token: preview.plan_token, request_id: randomUUID() }, hooks);
}

export { loadTeamState as accessStateForTests };
