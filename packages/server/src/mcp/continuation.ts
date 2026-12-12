import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { and, eq, or } from 'drizzle-orm';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { agentInstallations } from '../db/schema';
import { continuationFor } from '../domain/continuation';
import type { Env } from '../env';
import type { AgentGrant } from '../lib/grants';
import { UNTRUSTED_NOTICE } from '../lib/sessions';
import type { Token, User } from '../types';
import { toolProject } from './notes';
import { err, resolveTeam, text } from './shared';

/**
 * `get_continuation` (research package 2026-11-30, S4): one read for picking a
 * project up on another machine. The pieces are the ones the other tools
 * already return; this puts them in one answer and says what is not in it.
 * Read-only, and it marks nothing read: list_project_notes does that.
 */
export function registerContinuationTools(server: McpServer, db: Db, user: User, env: Env, token: Token | undefined, grant: AgentGrant) {
  server.registerTool(
    'get_continuation',
    {
      title: 'Where the work in a project stands',
      description:
        "Returns what this person's work in a project left behind, for picking it up on this machine: the newest run on another machine " +
        '(agent, machine, branch, task, last activity), the newest checkpoint that run reported (commit, clean worktree, test counts) and how its tests claim compared, ' +
        "handoffs and assignments waiting in the project, project notes this connection has not read, and how this machine's environment snapshot differs from that machine's. " +
        'Also returns suggested next steps and what STMA does not carry between machines: uncommitted changes and the other client\'s conversation. ' +
        'Everything comes from records STMA already holds; nothing is changed or marked read.',
      inputSchema: {
        team: z.string().optional().describe('Workspace slug. Optional when this connection reaches one workspace.'),
        project: z
          .string()
          .max(200)
          .optional()
          .describe('Project slug, name or repository. Optional when the workspace has one project or this connection is scoped to one.'),
      },
    },
    async (input) => {
      const resolved = await resolveTeam(db, user.id, input.team, env.hosted, grant);
      if ('error' in resolved) return err(resolved.error);
      const project = await toolProject(db, resolved.team, grant, input.project, 'there is nothing to continue yet');
      if ('error' in project) return err(project.error);
      // This connection's machine also runs under installations not bound to
      // its credential: the one a legacy token was given on first use, and
      // the local adapters whose hooks listen for this agent in a checkout.
      const linked = token
        ? await db
            .select({ id: agentInstallations.id })
            .from(agentInstallations)
            .where(
              and(
                eq(agentInstallations.userId, user.id),
                or(
                  eq(agentInstallations.deviceFingerprint, `mcp:${token.id}`),
                  grant.installationId ? eq(agentInstallations.companionOf, grant.installationId) : undefined,
                ),
              ),
            )
            .limit(20)
        : [];
      const view = await continuationFor(db, {
        userId: user.id,
        teamId: resolved.team.id,
        project: { id: project.id, slug: project.slug, name: project.name },
        tokenId: token?.id ?? null,
        installationId: grant.installationId,
        ownInstallationIds: [grant.installationId, grant.companionInstallationId, ...linked.map((row) => row.id)].filter((id): id is string => Boolean(id)),
        deviceLabel: grant.deviceLabel,
      });
      return text({
        team: resolved.team.slug,
        ...view,
        notice: view.waiting.length || view.notes.newest.length ? UNTRUSTED_NOTICE : undefined,
      });
    },
  );
}

export const CONTINUATION_TOOL_PARAMS: Record<string, readonly string[]> = {
  get_continuation: ['team', 'project'],
};
