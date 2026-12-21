import { integrityPathSchema } from '@bridge/shared';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { HISTORY_LIMIT, historyFor } from '../domain/history';
import { agentPrincipal } from '../domain/workTypes';
import type { Env } from '../env';
import { EVIDENCE_NOT_INCLUDED } from '../lib/entitlements';
import type { AgentGrant } from '../lib/grants';
import { UNTRUSTED_NOTICE } from '../lib/sessions';
import type { Token, User } from '../types';
import { toolProject } from './notes';
import { err, requireFeature, resolveTeam, text } from './shared';

const fields = {
  team: z.string().optional().describe('Workspace slug.'),
  project: z.string().max(200).optional().describe('Existing project slug, name or repository.'),
  path: integrityPathSchema.optional().describe('Exact case-sensitive, repository-relative file path.'),
  commit_sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i).optional().describe('Full commit SHA.'),
  limit: z.number().int().min(1).max(HISTORY_LIMIT).optional().describe('Newest matches per section. Defaults to five.'),
};
export const HISTORY_TOOL_PARAMS = { history_for: Object.keys(fields) };

export function registerHistoryTools(
  server: McpServer, db: Db, user: User, env: Env, _token: Token | undefined, grant: AgentGrant,
) {
  server.registerTool('history_for', {
    title: 'Read the history of a file or commit',
    description:
      'Supply exactly one of path or commit_sha. Returns matching code deliveries, their pinned contracts and human decisions, ' +
      'with separate path claims or commit checkpoints and run-linked reports, visible Knowledge titles and checkpoint-linked resolutions. Reads STMA records only. No Git access or transcript search.',
    inputSchema: fields,
  }, async ({ team, project, path, commit_sha, limit }) => {
    if ((path === undefined) === (commit_sha === undefined)) return err('Supply exactly one of path or commit_sha.');
    const workspace = await resolveTeam(db, user.id, team, env.hosted, grant);
    if ('error' in workspace) return err(workspace.error);
    const target = await toolProject(db, workspace.team, grant, project, 'history belongs to one project');
    if ('error' in target) return err(target.error);
    const gate = await requireFeature(db, env, workspace.team, (l) => l.evidence, 'Evidence packs', EVIDENCE_NOT_INCLUDED);
    if (gate) return err(gate.error);
    const query = path === undefined ? { commit_sha: commit_sha!.toLowerCase() } : { path };
    const answer = await historyFor(db, agentPrincipal(user.id, grant), target, query, limit);
    if (answer.error) return err(answer.error);
    return text({ team: workspace.team.slug, notice: UNTRUSTED_NOTICE, ...answer });
  });
}
