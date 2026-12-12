import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v3';
import type { Db } from '../db';
import {
  applyAccessChange,
  deliverAccessNotices,
  getAccess,
  previewAccessChange,
  type AccessActor,
  type AccessHooks,
} from '../domain/accessManagement';
import type { Env } from '../env';
import type { AgentGrant } from '../lib/grants';
import type { User } from '../types';

/**
 * Access management over MCP (2026-12-05): `get_access`, `preview_access_change`
 * and `apply_access_change`. The rules are `domain/accessManagement.ts`; the
 * console calls the same functions. Each tool answers with `structuredContent`
 * and the same JSON as text, and a refusal carries a typed `code`.
 */

const ID = z.string().min(1).max(192);
const subjectRef = z.object({ kind: z.enum(['human', 'installation']), id: ID }).strict();
const scopeRef = z.object({ kind: z.enum(['workspace', 'project', 'area']), id: ID }).strict();
const human = z.object({ kind: z.literal('human'), id: ID }).strict();
const installation = z.object({ kind: z.literal('installation'), id: ID }).strict();
const roleScope = z.object({ kind: z.enum(['workspace', 'project']), id: ID }).strict();
const ACTION = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/).max(96);

const command = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('grant_permission'), subject: human, scope: scopeRef, action: ACTION }).strict(),
  z.object({ operation: z.literal('revoke_permission'), subject: human, scope: scopeRef, action: ACTION }).strict(),
  z.object({ operation: z.literal('set_role'), subject: human, scope: roleScope, role: z.string().regex(/^[a-z][a-z0-9_.-]{0,95}$/) }).strict(),
  z.object({ operation: z.literal('remove_membership'), subject: human, scope: roleScope }).strict(),
  z.object({ operation: z.literal('revoke_connection'), subject: installation, scope: roleScope }).strict(),
]);

// The published output schemas. A success and a refusal share one object
// shape, `status` telling them apart, because a client validates the
// structured result of a refusal too.
const ref = z.object({ kind: z.string(), id: z.string() });
const node = z.object({
  ref,
  label: z.string(),
  available_actions: z.array(z.string()).optional(),
  available_roles: z.array(z.string()).optional(),
});
const edge = z.object({
  source: ref,
  target: ref,
  relation: z.enum(['contains', 'connected_as', 'permission', 'member_of', 'owned_by']),
  action: z.string(),
  effect: z.enum(['association', 'allow', 'deny']),
  origin: z.string(),
  role: z.string().optional(),
});
const state = z.object({ allowed: z.boolean(), origins: z.array(z.string()) });
const change = z.object({ command_index: z.number().int(), subject: ref, scope: ref, action: z.string(), before: state, after: state });
const impact = z.object({
  status: z.enum(['complete', 'partial', 'unknown']),
  people: z.number().int().nullable(),
  connections: z.number().int().nullable(),
  scopes: z.number().int().nullable(),
});
const coverage = z.object({
  items: z.array(
    z.object({
      installation: ref,
      owner: ref,
      command_index: z.number().int(),
      scope: ref,
      action: z.string(),
      before_allowed: z.boolean(),
      after_allowed: z.boolean(),
      outcome: z.enum(['gains_access', 'loses_access', 'unchanged', 'excluded', 'requires_reauthorization', 'revoked']),
      reason: z.string(),
    }),
  ),
  total_visible: z.number().int().nullable(),
  truncated: z.boolean(),
});
const roleChange = z.object({
  command_index: z.number().int(),
  subject: ref,
  scope: ref,
  before_role: z.string().nullable(),
  after_role: z.string().nullable(),
});
const failure = {
  status: z.enum(['ok', 'error']),
  code: z.string().optional().describe('On status "error": invalid_request, forbidden, not_found_or_not_visible, and the codes each tool lists.'),
  message: z.string().optional(),
};
const projection = {
  changes: z.array(change).optional(),
  impact: impact.optional(),
  connection_coverage: coverage.optional(),
  role_changes: z.array(roleChange).optional(),
};

function answer(result: { status: 'ok' | 'error' } & Record<string, unknown>) {
  const { notices: _notices, removedMembers: _removed, ...structured } = result;
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(structured) }],
    structuredContent: structured,
    ...(structured.status === 'error' ? { isError: true } : {}),
  };
}

export function registerAccessTools(
  server: McpServer,
  db: Db,
  user: User,
  env: Env,
  grant: AgentGrant,
  hooks?: AccessHooks,
) {
  const actor: AccessActor = { userId: user.id, label: user.username, channel: 'mcp', grant };

  server.registerTool(
    'get_access',
    {
      title: 'Read STMA access',
      description:
        'Returns an access graph: typed nodes (human, installation, workspace, project, area, where an area is one Knowledge record) and the edges ' +
        'between them (member_of with the role, owned_by, connected_as, contains, and permission edges with their action and origin). With no ' +
        'arguments it is the caller\'s own view: their workspaces and roles, their connections, and the restricted records they may read. ' +
        'view "managed" is for a workspace owner whose connection was allowed to manage access on the Agent connections page: without a scope it ' +
        'lists the workspaces they may manage, and with one it shows that workspace\'s people, connections, projects and records, searchable by ' +
        'label with query and narrowed to one person or connection with subject. Labels can repeat; the typed reference is what a change names. ' +
        'Results are paged: a non-null next_cursor continues the same read, and an edge appears only when both its nodes are on the page, so a ' +
        'page is not the whole list unless truncated is false. Nothing a caller may not see is counted or named. Refusals carry code ' +
        'invalid_request, forbidden, not_found_or_not_visible or stale_cursor.',
      inputSchema: {
        view: z.enum(['self', 'managed']).optional().describe('self (the default) or managed.'),
        subject: subjectRef.optional().describe('One person (kind human) or connection (kind installation) to focus on.'),
        scope: scopeRef.optional().describe('A workspace (id or slug), project or area (Knowledge record) id.'),
        query: z.string().min(1).max(100).optional().describe('Case-insensitive text matched against labels and record keys.'),
        limit: z.number().int().min(1).max(100).optional().describe('Nodes per page, 30 by default.'),
        cursor: z.string().min(1).max(4096).optional().describe('next_cursor from the previous page, sent alone to continue that read.'),
      },
      outputSchema: {
        ...failure,
        revision: z.string().optional(),
        nodes: z.array(node).optional(),
        edges: z.array(edge).optional(),
        next_cursor: z.string().nullable().optional(),
        truncated: z.boolean().optional(),
      },
    },
    async (input) => answer(await getAccess(db, actor, input)),
  );

  server.registerTool(
    'preview_access_change',
    {
      title: 'Preview STMA access changes',
      description:
        'Returns what an ordered batch of up to 20 access commands would change, without changing anything, and a plan_token that ' +
        'apply_access_change takes within five minutes. Commands: grant_permission and revoke_permission give or take back one person\'s ' +
        'knowledge.read on one restricted Knowledge record (scope kind "area"); set_role sets a workspace role, owner or member; ' +
        'remove_membership removes a person from the workspace; revoke_connection ends one connection scoped to this workspace or one of its ' +
        'projects (a personal connection is its owner\'s to revoke). Removing a direct grant can leave allowed true when a role still gives the ' +
        'read: the before and after states name each origin. The reply has changes (before and after per person and record), role_changes, ' +
        'connection_coverage (per connection: gains, loses, unchanged, excluded with the reason, such as a project connection the record is not ' +
        'published to) and impact, whose status partial means a list was cut short. Only an owner of the workspace, through a connection allowed ' +
        'to manage access, can preview. Refusals carry code invalid_request, forbidden, not_found_or_not_visible, protected_membership or ' +
        'reauthorization_required.',
      inputSchema: {
        scope: scopeRef.describe('The workspace (id or slug), project or record the batch is about. Every command must fall inside it.'),
        commands: z.array(command).min(1).max(20).describe('The commands, applied in order and all together or not at all.'),
      },
      outputSchema: {
        ...failure,
        revision: z.string().optional(),
        plan_token: z.string().optional(),
        expires_at: z.string().optional(),
        ...projection,
      },
    },
    async (input) => answer(await previewAccessChange(db, actor, input, hooks)),
  );

  server.registerTool(
    'apply_access_change',
    {
      title: 'Apply a previewed STMA access change',
      description:
        'Applies exactly the commands a preview_access_change plan holds, in one transaction, after checking again that this connection may ' +
        'manage access and that nothing changed since the preview. Takes the plan_token and a request_id (a UUID generated once for this change). ' +
        'Sending the same plan_token and request_id again from the same connection returns the recorded result with replayed true and changes ' +
        'nothing; the same request_id with another plan is refused. Returns the new revision, audit_id (the recorded change) and the changes ' +
        'applied, in the shape the preview returned. A replay describes the recorded change; get_access reads access as it is now. Refusals ' +
        'carry code invalid_request, forbidden, not_found_or_not_visible, stale_plan, expired_plan, invalid_plan, idempotency_conflict, ' +
        'protected_membership or reauthorization_required, and write nothing.',
      inputSchema: {
        plan_token: z.string().min(1).max(8192).describe('plan_token from preview_access_change.'),
        request_id: z.string().uuid().describe('A UUID generated once for this change; reuse it only to retry the same plan.'),
      },
      outputSchema: {
        ...failure,
        revision: z.string().optional(),
        request_id: z.string().optional(),
        audit_id: z.string().optional(),
        replayed: z.boolean().optional(),
        ...projection,
      },
    },
    async (input) => {
      const result = await applyAccessChange(db, actor, input, hooks);
      if (result.status === 'ok' && result.notices.length > 0) await deliverAccessNotices(db, env, result.notices);
      return answer(result);
    },
  );
}

export const ACCESS_TOOL_PARAMS: Record<string, readonly string[]> = {
  get_access: ['view', 'subject', 'scope', 'query', 'limit', 'cursor'],
  preview_access_change: ['scope', 'commands'],
  apply_access_change: ['plan_token', 'request_id'],
};
