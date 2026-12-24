import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { accountTestLabels as labels, users } from '../db/schema';

export type AccountLabel = typeof labels.$inferSelect.category;
export const labelNames = {
  qa: 'QA', demo: 'Demo', automation: 'Automation', none: 'No test label',
} satisfies Record<AccountLabel, string>;
export function isAccountLabel(value: unknown): value is AccountLabel {
  return typeof value === 'string' && Object.hasOwn(labelNames, value);
}

// Attach only to reporting queries. Never use these to decide access, payment or limits.
export const activeLabelJoin = and(eq(labels.userId, users.id), isNull(labels.supersededAt), ne(labels.category, 'none'));
export const testInReports = or(eq(users.isTest, true), isNotNull(labels.id))!;

export async function accountLabelHistory(db: Db, id: string) {
  return db.select({
    id: labels.id, category: labels.category, at: labels.createdAt, operator: users.username,
  }).from(labels).leftJoin(users, eq(labels.actorId, users.id))
    .where(eq(labels.userId, id))
    .orderBy(desc(isNull(labels.supersededAt)), desc(labels.createdAt), desc(labels.id)).limit(30);
}

// Caller has passed the operator guard. Lock the subject, including when there
// is no previous revision. Two tabs cannot unknowingly undo each other.
export async function changeAccountLabel(
  db: Db, userId: string, actorId: string, category: AccountLabel, expected: string,
) {
  return db.transaction(async (tx) => {
    // Match the self-deletion lock for both parties. Lock by ID so that
    // even two operators labelling each other cannot deadlock.
    const people = await tx.select({ id: users.id, username: users.username, isTest: users.isTest })
      .from(users).where(inArray(users.id, [userId, actorId])).orderBy(asc(users.id)).for('no key update');
    const active = (id: string) => people.some((p) => p.id === id && !p.isTest && p.username !== `deleted-${id}`);
    if (!active(userId) || !active(actorId)) return 'unavailable' as const;
    const [current] = await tx.select({ id: labels.id, category: labels.category }).from(labels)
      .where(and(eq(labels.userId, userId), isNull(labels.supersededAt)));
    if ((current?.id ?? 'new') !== expected) return 'stale' as const;
    if ((current?.category ?? 'none') === category) return 'unchanged' as const;
    if (current) {
      await tx.update(labels).set({ supersededAt: sql`clock_timestamp()` }).where(eq(labels.id, current.id));
    }
    await tx.insert(labels).values({ userId, actorId, category, createdAt: sql`clock_timestamp()` });
    const oldest = tx.select({ id: labels.id }).from(labels)
      .where(and(eq(labels.userId, userId), isNotNull(labels.supersededAt)))
      .orderBy(desc(labels.createdAt), desc(labels.id)).offset(29);
    await tx.delete(labels).where(inArray(labels.id, oldest));
    return 'changed' as const;
  });
}
