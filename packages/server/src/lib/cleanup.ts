import { and, count, desc, eq, inArray, isNull, lt, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { flushAlerts, trimAlertDevices } from '../domain/inboxPush';
import { escalateQuietQuestions } from '../domain/agentQuestions';
import { rowsAffected, type Db } from '../db';
import {
  activity,
  agentEnrollments,
  agentEvents,
  eventWebhooks, projectEvents, responseAttempts,
  runTelemetry,
  inboxCallbacks, inboxIntents, inboxPairings, inboxPushReceipts, checkpointShares,
  agentRuns,
  authCodes,
  debugSessions,
  environmentChecks,
  errorEvents,
  invites,
  loadSamples,
  mfaChallenges,
  notificationQueue,
  oauthAuthorizationCodes,
  oauthClients,
  oauthRefreshTokens,
  snapshots,
  teams,
  userAuthenticators,
  webSessions,
  workContextReads,
  workSnapshots,
} from '../db/schema';
import { PLANS, PLAN_IDS, planName, type PlanId } from './entitlements';
import { grantedOrOwnPlanSql } from './planGrants';
import type { Env } from '../env';
import { markStaleAgentRuns, trimAgentEvents } from '../domain/agents';
import { trimEnvironmentChecks } from '../domain/environments';
import { trimCeilingChanges } from './ceilings';
import { trimMembershipChanges } from './memberships';
import { trimAuthenticatorResets } from './authenticatorResets';
import { trimErrorEvents } from './errors';
import { startLoadHistory, trimLoadSamples } from './loadHistory';
import { sweepCounters } from './counters';
import { logLine } from './log';
import { flushNotificationsOnce } from './notifications';
import { trimAnnouncements } from './sessions';
import { trimActivity } from './track';

/**
 * Team ids on one of these plans — the subquery a scoped purge deletes through.
 *
 * "On" means the plan in force: an operator's grant while it lasts, otherwise
 * the workspace's own (`grantedOrOwnPlanSql`). A workspace given Team keeps
 * Team's history instead of being swept at free's 90 days, and the day a dated
 * grant ends it is swept like any workspace on its own plan — which is exactly
 * what happens when a paid plan ends, and why the operator's grant card says
 * so before anybody picks a date.
 */
const teamsIn = (db: Db, plans: readonly string[]) =>
  db
    .select({ id: teams.id })
    .from(teams)
    .where(
      // A plan id nobody recognises resolves to `free` everywhere else, so it has
      // to be swept like `free` here too — otherwise a typo in the column buys a
      // team unlimited history.
      plans.includes('free')
        ? (or(
            inArray(grantedOrOwnPlanSql, [...plans]),
            notInArray(grantedOrOwnPlanSql, [...PLAN_IDS]),
          ) as SQL)
        : inArray(grantedOrOwnPlanSql, [...plans]),
    );

/**
 * How many days of activity and agent-event history one workspace keeps, or
 * `null` when age never removes it (the row caps still do).
 *
 * The one answer the sweep below and the pages that print it both read. The
 * Activity page used to print `ACTIVITY_RETENTION_DAYS` instead, and on the
 * hosted service that number governs neither table, so every workspace there
 * was told 180 days while a free one kept 90 and a Team one kept everything.
 *
 * **It deliberately ignores `BETA_UNMETERED` (decided 2026-09-21).** The beta
 * lifts the ceilings that refuse work. Lifting this one too would make the day
 * the flag is unset the day months of history are deleted: at boot, because
 * the sweep runs the moment the server starts, and before anybody could buy
 * their way out, because nothing is for sale while the beta runs. Kept here,
 * the flip deletes nothing. The EE Team evaluation made the same choice for the
 * same kind of temporary access, so there is one rule rather than two.
 */
export function historyRetentionDays(
  env: Pick<Env, 'hosted' | 'activityRetentionDays'>,
  plan: string | null | undefined,
): number | null {
  if (!env.hosted) return env.activityRetentionDays > 0 ? env.activityRetentionDays : null;
  // `planName` sends an id nobody recognises to free, which is how `teamsIn`
  // sweeps it — a typo in the column must not print a longer promise either.
  return PLANS[planName(plan) as PlanId].retentionDays;
}

/** The same answer in words, for a page telling somebody how long their history lasts. */
export function historyRetentionNote(
  env: Pick<Env, 'hosted' | 'activityRetentionDays'>,
  plan: string | null | undefined,
): string {
  const days = historyRetentionDays(env, plan);
  return days === null ? 'not purged by age' : `purged after ${days} days`;
}

/**
 * How long history is kept, and for whom.
 *
 * Hosted: one entry per distinct finite retention in the plan ladder, each
 * scoped to the plans that carry it; plans promising unlimited history simply
 * do not appear, so nothing deletes their rows by age. Self-host: a single
 * unscoped entry from the environment, which is the behaviour that existed
 * before plans reached this file at all. Both read `historyRetentionDays`.
 */
function retentionGroups(env: Env): Array<[number, readonly string[] | null]> {
  if (!env.hosted) {
    const days = historyRetentionDays(env, null);
    return days === null ? [] : [[days, null]];
  }
  const byDays = new Map<number, string[]>();
  for (const id of PLAN_IDS) {
    const days = historyRetentionDays(env, id);
    if (days === null) continue;
    byDays.set(days, [...(byDays.get(days) ?? []), id]);
  }
  return [...byDays];
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SWEEP_INTERVAL = 6 * 60 * 60 * 1000;
const PRESENCE_SWEEP_INTERVAL = 60 * 1000;
const NOTIFY_SWEEP_INTERVAL = 30 * 1000;

/** The newest Work context reads kept; the measurement needs a window, not a history. */
export const WORK_CONTEXT_READS_CAP = 50_000;

/**
 * Keep the newest `cap` context reads, oldest first out. The cut is strictly
 * older than the oldest row worth keeping, so rows sharing that instant are
 * kept together rather than split by row order (the load-sample trim's rule).
 */
export async function trimWorkContextReads(db: Db, cap = WORK_CONTEXT_READS_CAP): Promise<number> {
  const keep = Math.max(1, cap);
  const total = Number((await db.select({ n: count() }).from(workContextReads))[0]?.n ?? 0);
  if (total <= keep) return 0;
  await db.execute(
    sql`delete from ${workContextReads} where ${workContextReads.createdAt} < (select ${workContextReads.createdAt} from ${workContextReads} order by ${desc(workContextReads.createdAt)} limit 1 offset ${keep - 1})`,
  );
  const left = Number((await db.select({ n: count() }).from(workContextReads))[0]?.n ?? 0);
  return total - left;
}

export async function runCleanupOnce(db: Db, env: Env): Promise<void> {
  const now = new Date();
  /** Deleted-row tallies for the sweep log line; only non-zero entries are logged. */
  const counts: Record<string, number> = {};
  await db.delete(webSessions).where(lt(webSessions.expiresAt, now));
  // Email codes: an hour past expiry, so the per-user send window (which counts
  // consumed and expired rows alike) is never shortened by the sweep.
  await db.delete(authCodes).where(lt(authCodes.expiresAt, new Date(now.getTime() - HOUR)));
  // Authenticator sign-in steps nobody finished, and enrollments nobody
  // confirmed, an hour past their end: the second still holds a sealed secret
  // that was never turned on. An enabled authenticator has no expiry here.
  counts.mfaChallenges = rowsAffected(
    await db.delete(mfaChallenges).where(lt(mfaChallenges.expiresAt, new Date(now.getTime() - HOUR))),
  );
  counts.pendingAuthenticators = rowsAffected(
    await db
      .delete(userAuthenticators)
      .where(
        and(
          isNull(userAuthenticators.enabledAt),
          lt(userAuthenticators.pendingExpiresAt, new Date(now.getTime() - HOUR)),
        ),
      ),
  );
  await db.delete(invites).where(lt(invites.expiresAt, new Date(now.getTime() - 30 * DAY)));
  // The raw enrollment secret was never stored, but old hashes and activation
  // envelopes have no operational value after a short audit window.
  const enrollmentsPurged = await db
    .delete(agentEnrollments)
    .where(lt(agentEnrollments.expiresAt, new Date(now.getTime() - 30 * DAY)));
  counts.enrollments = rowsAffected(enrollmentsPurged);
  // OAuth authorization codes are short-lived transport state, not audit data.
  // Rotated/revoked refresh-token hashes are retained briefly for reuse
  // detection, then removed; the live token and installation remain the audit
  // identity and are never swept here.
  counts.oauthCodes = rowsAffected(
    await db
      .delete(oauthAuthorizationCodes)
      .where(lt(oauthAuthorizationCodes.expiresAt, new Date(now.getTime() - DAY))),
  );
  counts.oauthRefreshGrants = rowsAffected(
    await db
      .delete(oauthRefreshTokens)
      .where(or(
        lt(oauthRefreshTokens.usedAt, new Date(now.getTime() - 30 * DAY)),
        lt(oauthRefreshTokens.revokedAt, new Date(now.getTime() - 30 * DAY)),
      )),
  );
  // DCR is intentionally unauthenticated for public native clients. Bound its
  // storage cost by removing registrations that never completed a token
  // exchange. Used clients retain lastUsedAt and are not swept here.
  counts.oauthUnusedClients = rowsAffected(
    await db
      .delete(oauthClients)
      .where(and(
        isNull(oauthClients.lastUsedAt),
        lt(oauthClients.createdAt, new Date(now.getTime() - 7 * DAY)),
      )),
  );
  if (env.snapshotRetentionDays > 0) {
    await db
      .delete(snapshots)
      .where(lt(snapshots.createdAt, new Date(now.getTime() - env.snapshotRetentionDays * DAY)));
  }
  // Resolved sessions, when the operator asked for it (default 0 = keep the archive
  // forever). Their messages and read state go with them: both cascade on
  // session_id, so this one delete is the whole thread's retention rule. Messages
  // are deliberately never purged on their own — they are the archive.
  if (env.sessionRetentionDays > 0) {
    const purged = await db
      .delete(debugSessions)
      .where(
        and(
          eq(debugSessions.status, 'resolved'),
          lt(debugSessions.resolvedAt, new Date(now.getTime() - env.sessionRetentionDays * DAY)),
        ),
      );
    counts.sessions = rowsAffected(purged);
  }
  // The announcements channel is the one message stream nothing else bounds:
  // never resolved, so the session purge above can never reach it.
  counts.announcements = await trimAnnouncements(db, { days: env.activityRetentionDays });
  if (env.errorRetentionDays > 0) {
    await db
      .delete(errorEvents)
      .where(lt(errorEvents.at, new Date(now.getTime() - env.errorRetentionDays * DAY)));
  }
  // Age alone cannot bound an error storm, so the operator log is also row-capped.
  await trimErrorEvents(db);
  // The persisted load picture. An instance fact, not a tenant one, so a single
  // environment number decides it everywhere — hosted included — and the row cap
  // catches a writer that one day runs in more than one process.
  if (env.loadRetentionDays > 0) {
    counts.loadSamples = rowsAffected(
      await db
        .delete(loadSamples)
        .where(lt(loadSamples.bucketAt, new Date(now.getTime() - env.loadRetentionDays * DAY))),
    );
  }
  counts.loadSamplesCapped = await trimLoadSamples(db);
  // Ceiling changes have no age sweep on purpose (see lib/ceilings): the row
  // somebody opens this table for is the old one. The cap is the whole bound.
  counts.ceilingChangesCapped = await trimCeilingChanges(db);
  // Access changes follow exactly the same rule, and for the same reason —
  // "why can this person not get in any more" is asked long after the fact.
  // The cap is higher because membership churn genuinely is.
  counts.membershipChangesCapped = await trimMembershipChanges(db);
  // Operator resets of an authenticator app: the same rule again, for the
  // question "who removed this person's second factor", asked after the fact.
  counts.authenticatorResetsCapped = await trimAuthenticatorResets(db);
  // Preflight verdicts describe a machine at a moment, so they age out with the
  // snapshots they compare against — and, like the error log, a burst between
  // sweeps is caught by a row cap (per team, so a busy team evicts only itself).
  if (env.snapshotRetentionDays > 0) {
    await db
      .delete(environmentChecks)
      .where(lt(environmentChecks.createdAt, new Date(now.getTime() - env.snapshotRetentionDays * DAY)));
  }
  await trimEnvironmentChecks(db);
  // The notification outbox. Finished rows outlive the hourly rate cap by a day so
  // an operator can still see what was sent; a pending row that old is stuck, and
  // nobody wants yesterday's "new reply" email anyway.
  await db.delete(notificationQueue).where(lt(notificationQueue.createdAt, new Date(now.getTime() - DAY)));

  // The two "what happened" trails: the human activity feed and the append-only
  // agent run trail the governance page reads. Same knob, because they answer the
  // same question for two audiences. Each also carries a row cap, because age
  // alone cannot bound a burst between two six-hour sweeps.
  //
  // On the hosted service the plan decides, not this knob. That is the point of
  // selling retention at all: an outcome history swept every 90 days is not a
  // record anyone can plan against, and a team that pays for one has been
  // promised the rows will still be there. Everywhere else — self-host, dev —
  // the single environment number is still the whole rule.
  //
  // agent_runs themselves are left alone on purpose everywhere: deleting a run
  // cascades into its policy receipts, which are the drift attestation the
  // governance page is built on. One row per run is a far slower curve than one
  // row per event.
  counts.activity = 0;
  counts.agentEvents = 0;
  for (const [days, scope] of retentionGroups(env)) {
    const cutoff = new Date(now.getTime() - days * DAY);
    counts.activity += rowsAffected(
      await db.delete(activity).where(scope ? and(lt(activity.createdAt, cutoff), inArray(activity.teamId, teamsIn(db, scope))) : lt(activity.createdAt, cutoff)),
    );
    // Trail rows are reached through their run, so an event is judged by its own
    // timestamp — a long-lived run keeps its recent events either way.
    counts.agentEvents += rowsAffected(
      await db.delete(agentEvents).where(
        scope
          ? and(
              lt(agentEvents.createdAt, cutoff),
              inArray(
                agentEvents.runId,
                db.select({ id: agentRuns.id }).from(agentRuns).where(inArray(agentRuns.teamId, teamsIn(db, scope))),
              ),
            )
          : lt(agentEvents.createdAt, cutoff),
      ),
    );
  }
  counts.activityCapped = await trimActivity(db);
  counts.agentEventsCapped = await trimAgentEvents(db);
  await db.delete(checkpointShares).where(lt(checkpointShares.expiresAt, new Date(Date.now() - 7 * 86_400_000)));
  await db.delete(inboxPushReceipts).where(lt(inboxPushReceipts.sentAt, new Date(Date.now() - 2 * 86_400_000)));
  await trimAlertDevices(db, now);
  for (const table of [inboxCallbacks, inboxIntents, inboxPairings])
    await db.delete(table).where(lt(table.expiresAt, new Date()));
  await db.delete(runTelemetry).where(lt(runTelemetry.recordedAt, new Date(Date.now() - 7 * 86_400_000)));
  await db.delete(eventWebhooks).where(lt(eventWebhooks.expiresAt, now));
  // An expired attempt remains a tombstone until its source can no longer
  // be eligible. It must not silently turn into another model call.
  await db.update(responseAttempts).set({ state: 'expired', finishedAt: now })
    .where(and(eq(responseAttempts.state, 'reserved'), lt(responseAttempts.expiresAt, now)));
  await db.delete(projectEvents).where(lt(projectEvents.at, new Date(Date.now() - 7 * 86_400_000)));
  // Closed rate-limit and quota windows carry no information. Missing a sweep
  // costs disk, never correctness: an expired key is simply never read again.
  counts.counters = await sweepCounters(db);
  // A Work delta snapshot answers its later pages for ten minutes and then
  // refuses them itself (CURSOR_EXPIRED), so an expired one is only disk.
  counts.workSnapshots = rowsAffected(await db.delete(workSnapshots).where(lt(workSnapshots.expiresAt, now)));
  // How many bytes of Work context each read served: a measurement, kept as a
  // rolling window of the newest rows. No work table is swept by age.
  counts.workContextReadsCapped = await trimWorkContextReads(db);

  const swept = Object.entries(counts).filter(([, n]) => n > 0);
  if (swept.length > 0) logLine({ evt: 'cleanup', ...Object.fromEntries(swept) });
}

/** Periodic retention sweep. Returns a stop function. */
export function startCleanup(db: Db, env: Env): () => void {
  const run = () =>
    runCleanupOnce(db, env).catch((err) => console.error('[stma] cleanup failed:', err));
  run();
  const timer = setInterval(run, SWEEP_INTERVAL);
  timer.unref?.();
  const presenceRun = () =>
    markStaleAgentRuns(
      db,
      env.agentStaleMinutes,
      Math.max(env.agentClaimLeaseMinutes, env.agentWaitingLeaseMinutes),
    ).catch((err) => console.error('[stma] agent presence sweep failed:', err));
  presenceRun();
  const presenceTimer = setInterval(presenceRun, PRESENCE_SWEEP_INTERVAL);
  presenceTimer.unref?.();
  // Notification delivery. Skipped under NODE_ENV=test so a timer can never race a
  // test that drives flushNotificationsOnce itself.
  const notifyTimer =
    env.nodeEnv === 'test'
      ? undefined
      : setInterval(() => {
          escalateQuietQuestions(db).then(() => flushAlerts(db, env)).catch(() => console.error('[stma] decision sweep failed'));
          flushNotificationsOnce(db, env).catch((err) =>
            console.error('[stma] notification sweep failed:', err),
          );
        }, NOTIFY_SWEEP_INTERVAL);
  notifyTimer?.unref?.();
  // The load rollup. Here rather than in its own starter because it is the same
  // shape as the sweeps above — a timer that turns something in memory into
  // something on disk, bounded by the retention pass in this very function.
  const stopLoadHistory = startLoadHistory(db, env);
  return () => {
    clearInterval(timer);
    clearInterval(presenceTimer);
    if (notifyTimer) clearInterval(notifyTimer);
    stopLoadHistory();
  };
}
