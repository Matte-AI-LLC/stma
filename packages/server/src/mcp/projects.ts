import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Db } from '../db';
import { createProjectFromAgent, projectPlanningSchema } from '../domain/projectPlanning';
import type { Env } from '../env';
import type { AgentGrant } from '../lib/grants';
import type { Token, User } from '../types';
import { err, resolveTeam, text } from './shared';

export function registerProjectTools(server: McpServer, db: Db, user: User, env: Env, _token: Token | undefined, grant: AgentGrant) {
  server.registerTool('create_project', {
    title: 'Create or reuse a project from its repository',
    description: 'Creates a project, for a workspace owner, from an explicit credential-free repository identity. HTTPS, SSH and canonical host/owner/repository spellings of the same remote reuse one project. Retries never rename or update it. A project-scoped, read-only analyst or managed-execution credential cannot create projects. The folder stays on your machine; STMA does not read or fetch it, and creating a project starts no work.',
    inputSchema: {
      team: projectPlanningSchema.shape.team.describe('Workspace slug. Required when this connection reaches several workspaces.'),
      name: projectPlanningSchema.shape.name.describe('Display name for a new project. An existing repository project keeps its current name.'),
      repository_identity: projectPlanningSchema.shape.repository_identity.describe('The credential-free origin remote or canonical host/owner/repository identity. Local paths are not accepted.'),
    },
  }, async (input) => {
    const resolved = await resolveTeam(db, user.id, input.team, env.hosted, grant);
    if ('error' in resolved) return err(resolved.error);
    const result = await createProjectFromAgent(db, user.id, { ...input, team: resolved.team.slug }, grant);
    return 'error' in result ? err(result.error) : text(result);
  });
}

export const PROJECT_TOOL_PARAMS: Record<string, readonly string[]> = {
  create_project: ['team', 'name', 'repository_identity'],
};
