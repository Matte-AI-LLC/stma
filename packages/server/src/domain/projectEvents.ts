import { createHmac } from 'node:crypto';
import { and, asc, eq, gt, gte, isNull, lte, or, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { eventHeads, projectEvents } from '../db/schema';

export const eventFields = {
  'handoff.created': 'session_id', 'work.assigned': 'session_id',
  'review.requested': 'work_id', 'claim.released': 'run_id',
} as const;
export type ProjectEventName = keyof typeof eventFields;
type Audience = { userId?: string | null; installationId?: string | null };

/** Call in the source transaction after taking all domain locks. No task
 * titles, paths, test output or messages are stored in the event log. */
export async function publishProjectEvent(tx: Db, projectId: string, name: ProjectEventName,
  subject: string, target: Audience = {}) {
  const [head] = await tx.insert(eventHeads).values({ projectId, position: 1 })
    .onConflictDoUpdate({ target: eventHeads.projectId, set: { position: sql`${eventHeads.position} + 1` } })
    .returning();
  await tx.insert(projectEvents).values({ projectId, name, subject, ...target, position: head!.position, at: new Date() });
}

const retentionMs = 7 * 86_400_000;
type Subscription = {
  projectId: string; userId: string; installationId: string; tokenId: string; name: ProjectEventName;
  maxEvents?: number; maxAgeMs?: number; cursor: string | null;
};

export async function pollProjectEvents(db: Db, sub: Subscription) {
  const { projectId, userId, installationId, name, cursor } = sub;
  const now = Date.now();
  const [head] = await db.select().from(eventHeads).where(eq(eventHeads.projectId, projectId));
  const high = head?.position ?? 0;
  // Binding is an extra guard against mixing saved cursors. Authorization
  // comes from the current request, never from this opaque value.
  const encode = (n: number, at: number) => {
    const tag = createHmac('sha256', sub.tokenId).update([projectId, userId, installationId, name, n, at].join(':')).digest('base64url');
    return `${n}.${at}.${tag}`;
  };
  const [offset, date] = (cursor ?? '').split('.');
  const after = Number(offset), since = Number(date);
  const fresh = (truncated: boolean) => ({ resultType: 'complete', events: [], cursor: encode(high, now),
    hasMore: false, truncated, nextPollMs: 5000 });
  if (cursor === null) return fresh(false);
  if (!Number.isSafeInteger(after) || after < 0 || after > high || !Number.isSafeInteger(since) ||
      cursor !== encode(after, since) || since < now - retentionMs) return fresh(true);
  const floor = now - Math.min(retentionMs, sub.maxAgeMs ?? retentionMs);
  const limit = Math.min(sub.maxEvents ?? 25, 100);
  const rows = await db.select().from(projectEvents).where(and(
    eq(projectEvents.projectId, projectId), eq(projectEvents.name, name),
    or(isNull(projectEvents.userId), eq(projectEvents.userId, userId)),
    or(isNull(projectEvents.installationId), eq(projectEvents.installationId, installationId)),
    gt(projectEvents.position, after), lte(projectEvents.position, high), gte(projectEvents.at, new Date(floor)),
  )).orderBy(asc(projectEvents.position)).limit(limit + 1);
  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  const last = rows.at(-1);
  return {
    resultType: 'complete', truncated: since < floor, hasMore, nextPollMs: 5000,
    cursor: hasMore && last ? encode(last.position, last.at.getTime()) : encode(high, now),
    events: rows.map((row) => ({ eventId: row.id, name, timestamp: row.at.toISOString(),
      data: { [eventFields[name]]: row.subject, recheck: true } })),
  };
}
