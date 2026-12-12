import { isHostedChatClient } from '@bridge/shared';
import { and, gt, inArray, isNotNull } from 'drizzle-orm';
import type { Db } from '../db';
import { activity, agentInstallations, agentRuns, projects, teams, tokens } from '../db/schema';
import { contactTimeOf } from './connectionState';

/**
 * Access hygiene: which of a person's own connections reach more than they use.
 *
 * A connection's reach is fixed when it is approved (one project, one
 * workspace, or every workspace the person is in), and nothing afterwards
 * asked whether that reach was still needed. So a laptop given away months ago
 * kept a working credential, and a personal connection made "to be safe" kept
 * every workspace open to an agent that only ever worked in one project.
 *
 * This reads what STMA already records and suggests, never acts:
 * - `idle`: no recorded contact for `IDLE_DAYS`;
 * - `never_used`: approved `UNUSED_DAYS` ago and no contact ever recorded;
 * - `narrower`: every run it reported, and every activity line it wrote, in the
 *   last `USE_WINDOW_DAYS` was in one workspace (or one project), while its
 *   reach is wider.
 *
 * It is a suggestion because the evidence is partial on purpose: an MCP call
 * that writes no activity line (reading an inbox, say) leaves no trace here, so
 * "only ever used in one project" means "only ever recorded in one project".
 * The card says that. A chat console (the Claude app, ChatGPT) is never told to
 * narrow: it is meant to follow a person across workspaces, and it reports no
 * runs to count. Console-only: no tool or hook reads it.
 */
export const IDLE_DAYS = 30;
export const UNUSED_DAYS = 14;
export const USE_WINDOW_DAYS = 30;
const DAY = 86_400_000;

type TokenRow = typeof tokens.$inferSelect;

export type HygieneSuggestion =
  | { kind: 'idle'; token: TokenRow; days: number }
  | { kind: 'never_used'; token: TokenRow; days: number }
  | {
      kind: 'narrower';
      token: TokenRow;
      /** Where all of its recorded use was. */
      workspace: { id: string; name: string; slug: string };
      project: { id: string; name: string; slug: string } | null;
    };

/** A connection still able to act: not revoked, not expired, not a setup waiting for its client. */
const live = (token: TokenRow, now: Date) =>
  !token.revokedAt &&
  (!token.expiresAt || token.expiresAt > now) &&
  !(token.setupExpiresAt && !token.activatedAt);

export async function accessHygiene(db: Db, list: readonly TokenRow[], now = new Date()): Promise<HygieneSuggestion[]> {
  const candidates = list.filter((token) => live(token, now));
  if (candidates.length === 0) return [];
  const ids = candidates.map((token) => token.id);
  const installations = await db
    .select({
      id: agentInstallations.id,
      tokenId: agentInstallations.tokenId,
      clientType: agentInstallations.clientType,
      lastSeenAt: agentInstallations.lastSeenAt,
      createdAt: agentInstallations.createdAt,
    })
    .from(agentInstallations)
    .where(inArray(agentInstallations.tokenId, ids));
  const installationOf = new Map(installations.filter((row) => row.tokenId).map((row) => [row.tokenId!, row]));

  const since = new Date(now.getTime() - USE_WINDOW_DAYS * DAY);
  // Where each connection was used: its installation's runs and its own activity lines.
  const used = new Map<string, Set<string>>();
  const note = (tokenId: string, teamId: string, projectId: string | null) => {
    const places = used.get(tokenId) ?? new Set<string>();
    places.add(`${teamId}/${projectId ?? ''}`);
    used.set(tokenId, places);
  };
  const installationIds = installations.map((row) => row.id);
  if (installationIds.length > 0) {
    const tokenOfInstallation = new Map(installations.map((row) => [row.id, row.tokenId]));
    for (const row of await db
      .selectDistinct({ installationId: agentRuns.installationId, teamId: agentRuns.teamId, projectId: agentRuns.projectId })
      .from(agentRuns)
      .where(and(inArray(agentRuns.installationId, installationIds), gt(agentRuns.startedAt, since)))) {
      const tokenId = tokenOfInstallation.get(row.installationId);
      if (tokenId) note(tokenId, row.teamId, row.projectId);
    }
  }
  for (const row of await db
    .selectDistinct({ tokenId: activity.tokenId, teamId: activity.teamId, projectId: activity.projectId })
    .from(activity)
    .where(and(inArray(activity.tokenId, ids), isNotNull(activity.teamId), gt(activity.createdAt, since)))) {
    if (row.tokenId && row.teamId) note(row.tokenId, row.teamId, row.projectId);
  }

  const suggestions: HygieneSuggestion[] = [];
  const narrow: Array<{ token: TokenRow; teamId: string; projectId: string | null }> = [];
  for (const token of candidates) {
    const installation = installationOf.get(token.id);
    const contacts = [token.lastUsedAt, installation ? contactTimeOf(installation) : null]
      .filter((at): at is Date => Boolean(at))
      .map((at) => at.getTime());
    const last = contacts.length ? Math.max(...contacts) : null;
    if (last === null) {
      const age = Math.floor((now.getTime() - token.createdAt.getTime()) / DAY);
      if (age >= UNUSED_DAYS) suggestions.push({ kind: 'never_used', token, days: age });
      continue;
    }
    const quiet = Math.floor((now.getTime() - last) / DAY);
    if (quiet >= IDLE_DAYS) {
      suggestions.push({ kind: 'idle', token, days: quiet });
      continue;
    }
    if (token.scope === 'project' || isHostedChatClient(installation?.clientType)) continue;
    const places = [...(used.get(token.id) ?? [])].map((place) => {
      const [teamId, projectId] = place.split('/');
      return { teamId: teamId!, projectId: projectId || null };
    });
    if (places.length === 0) continue;
    const teamIds = new Set(places.map((place) => place.teamId));
    if (teamIds.size !== 1) continue;
    const projectIds = new Set(places.map((place) => place.projectId));
    const onlyProject = projectIds.size === 1 ? [...projectIds][0]! : null;
    const teamId = [...teamIds][0]!;
    if (token.scope === 'personal') narrow.push({ token, teamId, projectId: onlyProject });
    else if (token.scope === 'team' && onlyProject) narrow.push({ token, teamId, projectId: onlyProject });
  }

  if (narrow.length > 0) {
    const teamRows = await db
      .select({ id: teams.id, name: teams.name, slug: teams.slug })
      .from(teams)
      .where(inArray(teams.id, [...new Set(narrow.map((row) => row.teamId))]));
    const projectIds = narrow.map((row) => row.projectId).filter((id): id is string => Boolean(id));
    const projectRows = projectIds.length
      ? await db
          .select({ id: projects.id, name: projects.name, slug: projects.slug })
          .from(projects)
          .where(inArray(projects.id, [...new Set(projectIds)]))
      : [];
    const teamById = new Map(teamRows.map((row) => [row.id, row]));
    const projectById = new Map(projectRows.map((row) => [row.id, row]));
    for (const row of narrow) {
      const workspace = teamById.get(row.teamId);
      if (!workspace) continue;
      suggestions.push({
        kind: 'narrower',
        token: row.token,
        workspace,
        project: row.projectId ? projectById.get(row.projectId) ?? null : null,
      });
    }
  }
  // Idle and unused first: those are the credentials nobody is watching.
  const order = { idle: 0, never_used: 1, narrower: 2 } as const;
  return suggestions.sort((a, b) => order[a.kind] - order[b.kind]);
}

