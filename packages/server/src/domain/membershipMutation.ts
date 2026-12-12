import { and, count, eq, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { knowledgeReadGrants, memberships, teams } from '../db/schema';
import { workspaceMemberRemoved } from '../lib/securityHooks';

/** Browser membership changes share the same workspace lock as invitation claims. */
export async function mutateWorkspaceMembership(db: Db, input: {
  teamId: string; actorId: string; targetId: string; nextRole: 'owner' | 'member' | null;
}) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select ${teams.id} from ${teams} where ${teams.id}=${input.teamId} for update`);
    const [actor] = await tx.select().from(memberships).where(and(eq(memberships.teamId, input.teamId), eq(memberships.userId, input.actorId)));
    const leaving = input.actorId === input.targetId && input.nextRole === null;
    if (!actor || (!leaving && actor.role !== 'owner')) return { ok: false, reason: 'forbidden' } as const;
    const [target] = await tx.select().from(memberships).where(and(eq(memberships.teamId, input.teamId), eq(memberships.userId, input.targetId)));
    if (!target) return { ok: false, reason: 'missing' } as const;
    if (target.role === 'owner' && input.nextRole !== 'owner') {
      const [owners] = await tx.select({ n: count() }).from(memberships).where(and(eq(memberships.teamId, input.teamId), eq(memberships.role, 'owner')));
      if (!owners || owners.n <= 1) return { ok: false, reason: 'last_owner' } as const;
    }
    const where = and(eq(memberships.teamId, input.teamId), eq(memberships.userId, input.targetId));
    if (input.nextRole === null) {
      await tx.delete(memberships).where(where);
      // Read access given on restricted Knowledge ends with the membership it
      // was given under, whichever door removed it (the reader also ignores a
      // grant older than the membership, so a re-invite never revives one).
      await tx.delete(knowledgeReadGrants).where(and(eq(knowledgeReadGrants.teamId, input.teamId), eq(knowledgeReadGrants.userId, input.targetId)));
      await workspaceMemberRemoved(tx as unknown as Db, { teamId: input.teamId, userId: input.targetId });
    }
    else await tx.update(memberships).set({ role: input.nextRole }).where(where);
    return { ok: true, previousRole: target.role } as const;
  });
}
