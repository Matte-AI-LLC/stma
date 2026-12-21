import { and, eq, gt, inArray, isNull, not, or, sql, type SQL } from 'drizzle-orm';
import type { Db } from '../db';
import { knowledgeAudienceProjects, knowledgeItems, knowledgeReadGrants, knowledgeVersions, memberships } from '../db/schema';

/**
 * Who may read a restricted Knowledge record (2026-12-05, migration 0068).
 *
 * Restriction is a second gate on top of the audience, never a replacement:
 * every reader below still has to pass the audience and scope predicates of
 * the read it is part of, so a grant never widens a narrower connection (a
 * project connection still needs the record published to its project).
 *
 * A record with `restricted_at` set is read by the workspace's owners and by
 * the people given `knowledge.read` on it directly. A direct grant counts only
 * while the membership it was given under lasts: `granted_at` must not be
 * older than the membership row, so removing somebody and inviting them again
 * does not bring an old grant back. The restriction is on the item, so it
 * applies to later reads of every version, old ones included.
 *
 * The predicate refers to `knowledge_items` of the surrounding query and is
 * the one rule every reader uses: search and its counts, Knowledge context,
 * a version read, the Work context, link pickers and the access graph.
 * `readerId` null means nobody in particular, which reads restricted records
 * as closed.
 */
export function knowledgeReadableBy(readerId: string | null): SQL {
  if (!readerId) return isNull(knowledgeItems.restrictedAt);
  return or(
    isNull(knowledgeItems.restrictedAt),
    sql`exists (select 1 from ${memberships} owner_member
      where owner_member.team_id = ${knowledgeItems.teamId}
        and owner_member.user_id = ${readerId}
        and owner_member.role = 'owner')`,
    sql`exists (select 1 from ${knowledgeReadGrants} read_grant
      join ${memberships} grant_member
        on grant_member.team_id = read_grant.team_id and grant_member.user_id = read_grant.user_id
      where read_grant.item_id = ${knowledgeItems.id}
        and read_grant.user_id = ${readerId}
        and read_grant.granted_at >= grant_member.created_at)`,
  )!;
}

export function audienceCondition(
  teamId: string,
  projectId: string | null,
  projectCredential: boolean,
): SQL {
  const selected = projectId
    ? sql`exists (
        select 1 from ${knowledgeAudienceProjects}
        where ${knowledgeAudienceProjects.versionId} = ${knowledgeVersions.id}
          and ${knowledgeAudienceProjects.teamId} = ${teamId}
          and ${knowledgeAudienceProjects.projectId} = ${projectId}
      )`
    : sql`false`;
  if (projectCredential) {
    // A project credential is intentionally narrower than a human/team token:
    // workspace_members is not inherited merely because its owner is a member.
    return and(eq(knowledgeVersions.audienceType, 'selected_projects'), selected)!;
  }
  return projectId
    ? or(eq(knowledgeVersions.audienceType, 'workspace_members'), selected)!
    : eq(knowledgeVersions.audienceType, 'workspace_members');
}

export function currentKnowledgeFor(teamId: string, projectId: string | null, projectCredential: boolean, readerId: string | null): SQL[] {
  return [
    eq(knowledgeItems.teamId, teamId),
    eq(knowledgeItems.state, 'active'),
    eq(knowledgeVersions.status, 'published'),
    or(isNull(knowledgeVersions.validUntil), gt(knowledgeVersions.validUntil, new Date()))!,
    audienceCondition(teamId, projectId, projectCredential),
    // Restriction is a second gate on top of the audience, in SQL, so it holds
    // before any count, page or snippet is taken.
    knowledgeReadableBy(readerId),
  ];
}

/** Resolve only current publications the credential and reader can both reach. */
export async function visibleLinkedKnowledge(db: Db, teamId: string, projectId: string, projectCredential: boolean,
  readerId: string, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await db.select({ id: knowledgeItems.id }).from(knowledgeItems)
    .innerJoin(knowledgeVersions, and(eq(knowledgeVersions.id, knowledgeItems.currentVersionId),
      eq(knowledgeVersions.itemId, knowledgeItems.id), eq(knowledgeVersions.teamId, teamId)))
    .where(and(inArray(knowledgeItems.id, ids), ...currentKnowledgeFor(teamId, projectId, projectCredential, readerId)));
  return new Set(rows.map((r) => r.id));
}

/**
 * The item ids among `itemIds` that name a record restricted from `readerId`.
 * Only a record that exists and is restricted is hidden: an id this database
 * holds no record for is not about a restricted record, and is left as it is.
 */
export async function hiddenItemIds(db: Db, readerId: string | null, itemIds: string[]): Promise<Set<string>> {
  const unique = [...new Set(itemIds)].filter(Boolean);
  if (unique.length === 0) return new Set();
  const rows = await db
    .select({ id: knowledgeItems.id })
    .from(knowledgeItems)
    .where(and(inArray(knowledgeItems.id, unique), not(knowledgeReadableBy(readerId))));
  return new Set(rows.map((row) => row.id));
}

/**
 * A Knowledge context manifest as one reader may see it.
 *
 * A manifest is written when a context is served and names the records in it.
 * It travels further than its reader: in a handoff to another agent, in the
 * evidence pack of a run every member can open. A record restricted from the
 * reader is left out entirely, without a count, so the manifest says nothing
 * about it; its hash and size still describe the context that was served.
 */
export async function manifestForReader<T extends { versions?: unknown }>(
  db: Db,
  readerId: string | null,
  manifest: T,
): Promise<T> {
  const versions = Array.isArray(manifest.versions) ? (manifest.versions as Array<{ itemId?: unknown }>) : null;
  if (!versions || versions.length === 0) return manifest;
  const ids = versions.map((entry) => (typeof entry?.itemId === 'string' ? entry.itemId : '')).filter(Boolean);
  const hidden = await hiddenItemIds(db, readerId, ids);
  if (hidden.size === 0) return manifest;
  return {
    ...manifest,
    versions: versions.filter((entry) => !(typeof entry?.itemId === 'string' && hidden.has(entry.itemId))),
  };
}
