import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isHostedChatClient } from '@bridge/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { agentInstallations, projects, teams, tokens } from '../db/schema';
import { checkDurations, connectionCheckKey, readCheck, rememberCheck } from '../domain/connectionChecks';
import { isLocalAdapter } from '../domain/companions';
import { effectivePolicy } from '../domain/policies';
import type { Env } from '../env';
import { grantAllowsProject, type AgentGrant } from '../lib/grants';
import { canonicalRepositoryIdentity } from '../lib/projects';
import { connectionsHref } from '../lib/scope';
import type { Token, User } from '../types';
import { err, requireFeature, resolveTeam, text } from './shared';

/** A guide stays on this server. A connection elsewhere starts with a new
 * approval on that host, never a discovery request carrying this credential. */
export function connectionGuide(baseUrl: string, grant: AgentGrant) {
  const path = grant.teamSlug ? connectionsHref(grant.teamSlug, grant.projectSlug) : '/app/tokens';
  return {
    server: baseUrl,
    scope: grant.scope,
    setup: baseUrl + path + '#connect',
    otherProject: baseUrl + '/app/tokens',
    docs: baseUrl + '/docs#connect',
    methods: {
      terminal: ['Claude Code', 'Codex'],
      oauth: ['Codex', 'Claude Code', 'Cursor or another OAuth MCP client'],
      console: ['Claude app', 'ChatGPT', 'Grok Bot'],
    },
    authorization: 'For OAuth, register this server’s /mcp URL as Streamable HTTP, then approve the exact project in your browser. Another server needs a separate connection and a distinct name. A terminal code belongs only in a terminal.',
    verification: 'Reload the target chat once. The project’s Agent connections page supplies a verification prompt for the chosen coding agent. Sign-in alone cannot confirm that this chat loaded the tools.',
  };
}

const schema = {
  check: z.string().min(1).max(128).describe('Short-lived check reference from Agent connections.'),
  installation_id: z.string().uuid().describe('Expected installation in the verification prompt.'),
  project_id: z.string().uuid().describe('Expected project in the verification prompt.'),
  repository_identity: z.string().min(1).max(300).describe('Git origin reported by this checkout without credentials, query or fragment.'),
  policy_hash: z.string().regex(/^[a-f0-9]{64}$/).describe('Current effective hash returned by get_policy for that project.'),
};
export const VERIFY_CONNECTION_PARAMS = { verify_connection: Object.keys(schema) };

export function registerConnectionCheck(server: McpServer, db: Db, user: User, env: Env, token: Token | undefined, grant: AgentGrant) {
  server.registerTool('verify_connection', {
    title: 'Verify a project connection',
    description: 'Records a browser-requested check for this installation and project when the reported Git origin and effective policy hash match. Returns the check ID and first and last successful checks. This tests tool access, without starting a run or attesting to the local chat or hooks.',
    inputSchema: schema,
  }, async (input) => {
    if (!token || grant.accessMode === 'analyst' || grant.execution || !grant.installationId ||
        grant.installationId !== input.installation_id || token.id !== grant.tokenId || token.userId !== user.id) {
      return err('This check needs the selected coding agent and its own credential.');
    }
    const installationId = grant.installationId;
    const projectId = input.project_id;
    const ref = readCheck({
      key: await connectionCheckKey(db), server: env.baseUrl, tokenHash: token.tokenHash, installationId, projectId,
    }, input.check);
    if (!ref) return err('This check expired or targets another connection. Refresh Agent connections on the intended server and copy a new prompt.');
    const [scope] = await db.select({ project: projects, slug: teams.slug }).from(projects)
      .innerJoin(teams, eq(teams.id, projects.teamId)).where(eq(projects.id, projectId));
    if (!scope || !grantAllowsProject(grant, scope.project.teamId, projectId)) return err('Project unavailable for this connection.');
    const resolved = await resolveTeam(db, user.id, scope.slug, env.hosted, grant);
    if ('error' in resolved) return err(resolved.error);
    if (resolved.team.id !== scope.project.teamId) return err('Project unavailable for this connection.');
    const denied = await requireFeature(db, env, resolved.team, (limits) => limits.governance, 'Policy');
    if (denied) return err(denied.error);
    if (!scope.project.repositoryIdentity) return err('A workspace owner must set the project Git origin before this check.');
    if (/[?#]|:\/\/[^/]*@/.test(input.repository_identity) ||
        canonicalRepositoryIdentity(input.repository_identity) !== scope.project.repositoryIdentity) {
      return err('The reported repository does not match the selected project. Check the Git origin without sending credentials.');
    }
    return db.transaction(async (tx) => {
      const [target] = await tx.select({ installation: agentInstallations, credential: tokens })
        .from(agentInstallations).innerJoin(tokens, eq(tokens.id, agentInstallations.tokenId))
        .where(and(
          eq(agentInstallations.id, installationId), eq(agentInstallations.userId, user.id), isNull(agentInstallations.revokedAt),
          eq(tokens.id, token.id), eq(tokens.userId, user.id), eq(tokens.tokenHash, token.tokenHash), isNull(tokens.revokedAt),
        )).for('update');
      if (!target?.credential.activatedAt ||
          (target.credential.expiresAt && target.credential.expiresAt <= new Date()) ||
          target.credential.accessMode !== 'standard' || target.credential.scope !== token.scope ||
          target.credential.teamId !== token.teamId || target.credential.projectId !== token.projectId ||
          isHostedChatClient(target.installation.clientType) || isLocalAdapter(target.installation.capabilities)) {
        return err('The selected coding agent has not completed sign-in or is no longer authorized.');
      }
      const policy = await effectivePolicy(tx as unknown as Db, user.id, { team: scope.slug, projectId });
      if ('error' in policy) return err(policy.error ?? 'Policy unavailable.');
      if (policy.projectId !== projectId || policy.hash !== input.policy_hash) {
        return err('The effective policy has changed or differs. Read get_policy for the selected project and check again.');
      }
      const saved = await rememberCheck(tx as unknown as Db, installationId, projectId, ref, policy.hash);
      if (!saved) return err('This check was superseded. Refresh Agent connections and copy a new verification prompt.');
      return text({
        checkId: saved.row.checkId, replayed: saved.replayed, installationId, projectId,
        workspace: scope.slug, project: scope.project.slug, username: user.username,
        repository: 'matched client report', policy: policy.sources.length ? 'published' : 'defaults',
        firstAt: saved.row.firstAt.toISOString(), lastAt: saved.row.lastAt.toISOString(),
        ...checkDurations(saved.row.firstAt, scope.project.createdAt, target.installation.createdAt),
        notice: 'STMA observed a matching tool call. It cannot identify an open chat or verify hook loading.',
      });
    });
  });
}
