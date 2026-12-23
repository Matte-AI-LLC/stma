import { ACTIVE_AGENT_RUN_STATUSES } from '@bridge/shared';
import { OPEN_HANDOFF_STATES } from './workAccess';
import { and, eq, inArray, isNull, not, or, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { agentRuns, handoffs, workDeliveries, workItems, workLinks } from '../db/schema';
import { publishProjectEvent } from './projectEvents';
import { blockedWorkSql } from './workGraph';
import type { WorkItemRow, WorkOpResult } from './workTypes';
import type { WorkFilterFields } from './workRead';

/** The project counter serializes changes to the graph. A predecessor can
 * remove the last obstacle several edges away, or leave another one in place. */
export async function blockedDependents(tx: Db, upstream: WorkItemRow) {
  const rows = await tx.select({ id: workItems.id }).from(workItems)
    .where(and(eq(workItems.projectId, upstream.projectId), sql`${workItems.id} in (
      with recursive downstream(id) as (
        select work_id from work_dependencies where depends_on_id = ${upstream.id}
        union select wd.work_id from work_dependencies wd join downstream d on wd.depends_on_id = d.id
      ) select id from downstream
    )`, blockedWorkSql(workItems.id)));
  return rows.map(r => r.id);
}

export async function signalWork(tx: Db, projectId: string, result: WorkOpResult, rows: Map<string, WorkItemRow>,
  prior: Map<string, WorkItemRow>, before: Map<string, WorkFilterFields>, after: Map<string, WorkFilterFields>) {
  const released = new Set(result.blockedDependents ?? []);
  for (const row of rows.values()) {
    const was = prior.get(row.id);
    if (was && was.specRevision !== row.specRevision)
      await publishProjectEvent(tx, projectId, 'contract.changed', row.id);
    if (before.get(row.id)?.blocked && !after.get(row.id)?.blocked) released.add(row.id);
  }
  for (const event of result.events) {
    if (event.type !== 'work_accepted' && event.type !== 'work_changes_requested') continue;
    const work = rows.get(event.workId)!;
    if (!work.currentDeliveryId) continue;
    const [d] = await tx.select().from(workDeliveries).where(and(eq(workDeliveries.id, work.currentDeliveryId),
      eq(workDeliveries.workId, work.id)));
    const name = event.type === 'work_accepted' ? 'delivery.decided' : 'delivery.changes_requested';
    if (d?.submittedByUserId) await publishProjectEvent(tx, projectId, name, work.id, {
      userId: d.submittedByUserId, installationId: d.submittedByKind === 'agent' ? d.submittedById : null,
    });
    if (work.ownerUserId && d?.submittedByUserId !== work.ownerUserId)
      await publishProjectEvent(tx, projectId, name, work.id, { userId: work.ownerUserId });
  }
  if (!released.size) return;
  const available = await tx.select().from(workItems).where(and(eq(workItems.projectId, projectId),
    inArray(workItems.id, [...released]), isNull(workItems.archivedAt), not(inArray(workItems.state, ['accepted', 'cancelled'])),
    not(blockedWorkSql(workItems.id))));
  for (const work of available) {
    // A targeted assignment takes precedence over a broad account notice.
    const links = await tx.select({ agent: agentRuns.installationId, accepted: handoffs.installationId,
      target: handoffs.targetInstallationId }).from(workLinks)
      .leftJoin(handoffs, eq(handoffs.id, workLinks.handoffId)).leftJoin(agentRuns, eq(agentRuns.id, workLinks.runId))
      .where(and(eq(workLinks.workId, work.id), eq(workLinks.projectId, projectId),
        eq(workLinks.specRevision, work.specRevision), isNull(workLinks.supersededAt),
        or(and(eq(workLinks.kind, 'run'), inArray(agentRuns.status, ACTIVE_AGENT_RUN_STATUSES)),
          and(inArray(workLinks.kind, ['assignment', 'handoff']), inArray(handoffs.state, OPEN_HANDOFF_STATES)))));
    const targets = new Set(links.map(l => l.agent ?? l.accepted ?? l.target).filter(Boolean));
    if (targets.size) {
      for (const installationId of targets)
        await publishProjectEvent(tx, projectId, 'work.unblocked', work.id, { installationId });
    } else if (work.ownerUserId) {
      await publishProjectEvent(tx, projectId, 'work.unblocked', work.id, { userId: work.ownerUserId });
    }
  }
}
