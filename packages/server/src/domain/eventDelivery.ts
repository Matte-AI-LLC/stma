import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db';
import { agentInstallations, executionTargets, projects, teams, tokens, users } from '../db/schema';
import { authorizeSecurity, withSecurityPrincipal } from '../lib/securityHooks';
import { guardMcpToolCall, isTokenScope, type AgentGrant } from '../lib/grants';
import { testAccountAvailable } from '../lib/testAccounts';
import { checkWaitingRuns } from './agents';
import { type Subscription } from './projectEvents';
import { activeRecipient } from './workQuestions';
import { workAccess } from './workAccess';
import { agentPrincipal } from './workTypes';

export type EventAccess = Pick<Subscription, 'installationId' | 'projectId' | 'userId' | 'tokenId'> & { teamId: string; companionId?: string | null };

/** An open connection and a signed callback both outlive the initial
 * request. Reconstruct authorization from live data, never a stored PAT. */
export async function eventAccess(db: Db, source: EventAccess, baseUrl: string, recheckClaims = false) {
  const { teamId, projectId, installationId, userId, tokenId } = source;
  const [row] = await db.select({ token: tokens, user: users, team: teams.slug, project: projects.slug,
    name: projects.name, installation: agentInstallations })
    .from(tokens).innerJoin(users, eq(users.id, tokens.userId))
    .innerJoin(agentInstallations, and(eq(agentInstallations.tokenId, tokens.id), eq(agentInstallations.userId, userId)))
    .innerJoin(teams, eq(teams.id, teamId)).innerJoin(projects, and(eq(projects.id, projectId), eq(projects.teamId, teams.id)))
    .leftJoin(executionTargets, eq(executionTargets.installationId, agentInstallations.id))
    .where(and(eq(tokens.id, tokenId), eq(tokens.userId, userId), eq(agentInstallations.id, installationId),
      isNull(agentInstallations.revokedAt), isNull(tokens.revokedAt), isNull(executionTargets.id), eq(tokens.accessMode, 'standard')));
  if (!row || !await testAccountAvailable(db, row.user)) return false;
  const { token, installation } = row;
  if (source.companionId !== undefined) {
    if (installation.companionOf !== source.companionId) return false;
    if (source.companionId) {
      const peer = await activeRecipient(db, { teamId, projectId }, { targetUserId: userId, targetInstallationId: source.companionId });
      if (!peer || peer.target || peer.installation.companionOf) return false;
    }
  }
  if (!isTokenScope(token.scope) || (token.expiresAt && token.expiresAt <= new Date()) ||
    (token.setupExpiresAt && !token.activatedAt) || (token.audience && token.audience !== baseUrl + '/mcp') ||
    (token.scope !== 'personal' && token.teamId !== teamId) ||
    (token.scope === 'project' && token.projectId !== projectId)) return false;
  const grant: AgentGrant = { tokenId, scope: token.scope, teamId: token.teamId, teamSlug: row.team, teamName: null,
    projectId: token.projectId, projectName: row.name, projectSlug: row.project, installationId, installationName: installation.name,
    deviceLabel: installation.deviceLabel, companionInstallationId: installation.companionOf, clientType: installation.clientType };
  return withSecurityPrincipal({ userId, tokenId, teamId: token.teamId, projectId: token.projectId,
    path: '/mcp', method: 'POST' }, async () => {
    if (await authorizeSecurity(db, 'credential') ||
        await guardMcpToolCall(db, grant, 'list_work', { team: row.team, project: row.project }, ['team', 'project']) ||
        !await workAccess(db, agentPrincipal(userId, grant), teamId, projectId)) return false;
    if (recheckClaims) await checkWaitingRuns(db, userId, [teamId], [installationId], projectId);
    return true;
  });
}
