import { createHmac } from 'node:crypto';
import { and, asc, eq, gt, gte, isNull, lte, or, sql } from 'drizzle-orm';
import { EVENT_CHANNEL } from '../lib/projectSignals';
import type { Db } from '../db';
import { eventHeads, projectEvents } from '../db/schema';

export const eventFields = {
  'handoff.created': 'session_id', 'work.assigned': 'session_id',
  'review.requested': 'work_id', 'claim.released': 'run_id',
  'question.asked': 'question_id', 'question.answered': 'question_id',
  'question.received': 'question_id', 'question.cancelled': 'question_id',
  'message.posted': 'question_id', 'snapshot.requested': 'question_id', 'question.escalated': 'question_id',
  'conflict.detected': 'run_id', 'conflict.resolved': 'run_id', 'contract.changed': 'work_id',
  'policy.published': 'project_id', 'knowledge.changed': 'project_id', 'note.shared': 'note_id',
  'ci.completed': 'observation_id', 'ci.failed': 'observation_id', 'delivery.decided': 'work_id',
  'delivery.changes_requested': 'work_id', 'work.unblocked': 'work_id',
  'project.activity': 'subject_id',
} as const;
export type ProjectEventName = keyof typeof eventFields;
export type SourceEvent = Exclude<ProjectEventName, 'project.activity'>;
type Audience = { userId?: string | null; installationId?: string | null };

type Pending = { projectId: string; name: SourceEvent; subject: string; target: Audience };
const queues = new WeakMap<Db, Pending[]>();

/** Claim changes can precede a Native Work mutation or an execution's final
 * authority check. A Work mutation can itself publish events. Always acquire
 * event heads last, on this same connection before commit. An inner savepoint
 * contributes only if it succeeded. No notifications leak on rollback. */
export function eventTransaction<T>(db: Db, run: (tx: Db) => Promise<T>): Promise<T> {
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const entries: Pending[] = [];
    queues.set(tx, entries);
    let result: T;
    try { result = await run(tx); }
    finally { queues.delete(tx); }
    const parent = queues.get(db);
    if (parent) parent.push(...entries);
    else {
      entries.sort((a, b) => a.projectId.localeCompare(b.projectId));
      for (const { projectId, name, subject, target } of entries)
        await publishProjectEvent(tx, projectId, name, subject, target);
    }
    return result;
  });
}

/** Call in the source transaction after taking all domain locks. No task
 * titles, paths, test output or messages are stored in the event log. */
export async function publishProjectEvent(tx: Db, projectId: string, name: SourceEvent,
  subject: string, target: Audience = {}) {
  const pending = queues.get(tx);
  if (pending) {
    pending.push({ projectId, name, subject, target });
    return;
  }
  const [head] = await tx.insert(eventHeads).values({ projectId, position: 1 })
    .onConflictDoUpdate({ target: eventHeads.projectId, set: { position: sql`${eventHeads.position} + 1` } })
    .returning();
  await tx.insert(projectEvents).values({ projectId, name, subject, ...target, position: head!.position, at: new Date() });
  // PostgreSQL defers this until the transaction commits. A missed wake is
  // harmless because consumers also scan the durable head periodically.
  await tx.execute(sql`select pg_notify(${EVENT_CHANNEL}, ${projectId})`);
}

const retentionMs = 7 * 86_400_000;
export type Subscription = {
  projectId: string; userId: string; installationId: string; tokenId: string; name: ProjectEventName;
  maxEvents?: number; maxAgeMs?: number; cursor: string | null; companionId?: string | null;
};

export async function pollProjectEvents(db: Db, sub: Subscription, startingPosition = false) {
  const { projectId, userId, installationId, name, cursor } = sub;
  const companion = name === 'project.activity' ? sub.companionId : null;
  const now = Date.now();
  const [head] = await db.select().from(eventHeads).where(eq(eventHeads.projectId, projectId));
  const high = head?.position ?? 0;
  // Binding is an extra guard against mixing saved cursors. Authorization
  // comes from the current request, never from this opaque value.
  const encode = (n: number, at: number) => {
    const tag = createHmac('sha256', sub.tokenId).update([projectId, userId, installationId, ...(companion ? [companion] : []), name, n, at].join(':')).digest('base64url');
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
    eq(projectEvents.projectId, projectId), name === 'project.activity' ? undefined : eq(projectEvents.name, name),
    or(isNull(projectEvents.userId), eq(projectEvents.userId, userId)),
    or(isNull(projectEvents.installationId), eq(projectEvents.installationId, installationId),
      companion ? and(eq(projectEvents.installationId, companion),
        sql`${projectEvents.name} in ('question.asked','question.answered','question.received','question.cancelled',
          'question.escalated','message.posted','snapshot.requested','work.assigned','handoff.created','review.requested','work.unblocked')`) : undefined),
    gt(projectEvents.position, after), lte(projectEvents.position, high), gte(projectEvents.at, new Date(floor)),
  )).orderBy(asc(projectEvents.position)).limit(limit + 1);
  // An active frame / webhook registration may skip ineligible rows but
  // must never acknowledge the first page the client has yet to receive.
  if (startingPosition) {
    const first = rows[0];
    return { ...fresh(since < floor), cursor: first ? encode(first.position - 1, first.at.getTime()) : encode(high, now) };
  }
  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  const last = rows.at(-1);
  return {
    resultType: 'complete', truncated: since < floor, hasMore, nextPollMs: 5000,
    cursor: hasMore && last ? encode(last.position, last.at.getTime()) : encode(high, now),
    events: rows.map((row) => ({ eventId: row.id, name, timestamp: row.at.toISOString(),
      cursor: encode(row.position, row.at.getTime()),
      data: { [eventFields[name]]: row.subject, ...(name === 'project.activity' ? { event: row.name } : {}), recheck: true } })),
  };
}
