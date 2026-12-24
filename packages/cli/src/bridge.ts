import { setTimeout as delay } from 'node:timers/promises';
import { canonicalRepositoryIdentity, checkHandoffInputs, reproducibilitySchema } from '@bridge/shared';
import { handoffManifest } from './handoffManifest.js';
import { type News } from './news.js';
import { automaticResponse, type ResponseOptions, type ResponseTask } from './automaticResponse.js';
import { hintText, safeHint, spoolHint, validId, type Hint, type Spool } from './eventSpool.js';
import { jsonRequest, LostAccess, pollEvents, pushEvents, type Credentials, type ProjectEvent } from './bridgeTransport.js';

export interface BridgeOptions extends ResponseOptions {
  connect: () => Promise<Credentials>;
  signal: AbortSignal;
  emit: (hint: Hint, line: string) => void;
  status: (line: string) => void;
  installation?: string;
  spool?: Spool;
  once?: boolean;
  pollOnly?: boolean;
  manifest?: string[];
  refreshPolicy?: () => Promise<void>;
}

/** The sender can name files, never direct this process to read them.
 * Inputs come exclusively from the local command line; this is an early
 * hint. The server repeats Strict at resume and knows the current policy. */
export function localPreflight(options: ResponseOptions, manifest: string[], checkpoint: unknown) {
  try {
    const pin = checkpoint as { repositoryIdentity?: string; commitSha?: string; sourceWorktreeClean?: boolean; reproducibility?: unknown };
    const state = options.git();
    if (!pin?.repositoryIdentity || !state.repositoryIdentity || !state.worktreeClean || !pin.sourceWorktreeClean ||
        !state.headSha || state.headSha !== pin.commitSha ||
        canonicalRepositoryIdentity(pin.repositoryIdentity) !== canonicalRepositoryIdentity(state.repositoryIdentity)) return 'blocked';
    const source = reproducibilitySchema.safeParse(pin.reproducibility);
    if (!source.success) return 'unchecked';
    const result = checkHandoffInputs({ mode: 'strict', required: [] }, source.data, handoffManifest(options.root, manifest));
    return result.status;
  } catch { return 'blocked'; }
}

function recent(limit: number) {
  const seen = new Set<string>();
  return (key: string) => {
    if (seen.has(key)) return false;
    if (seen.size >= limit) seen.delete(seen.values().next().value!);
    seen.add(key);
    return true;
  };
}

function trusted(auth: Credentials) {
  const url = new URL(auth.server);
  if (!auth.token || url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))))
    throw new LostAccess();
  return auth;
}

/** This foreground process has no listener for remote actions. It maintains
 * one outbound subscription, a bounded local queue and at most one responder.
 * The server is the source of pending work even on the first connection. */
export async function runBridge(o: BridgeOptions) {
  const { signal, status } = o;
  const first = recent(4096);
  const notice = (hint: Hint, key?: string) => {
    if (!first(key ?? hint.event + '/' + hint.id)) return;
    o.emit(hint, hintText(hint));
    if (o.spool) spoolHint(o.spool, hint);
  };
  let identity: string | undefined;
  let snapshotDue = 0;
  const snapshot = async (auth: Credentials, signal: AbortSignal) => {
    signal.throwIfAborted();
    const tasks: ResponseTask[] = [];
    let next = '';
    const reviews = !!o.reviewPaths?.length;
    do {
      const page = await jsonRequest(auth, '/api/agent/bridge?' + new URLSearchParams({
        ...(next ? { after: next } : {}), ...(reviews ? { reviews: '1' } : {}),
      }), signal);
      signal.throwIfAborted();
      if (!validId(page?.installation_id) || !validId(page.project_id) || !Array.isArray(page.pending) ||
          !Array.isArray(page.reviews) || (o.installation && o.installation !== page.installation_id)) throw new LostAccess();
      const scope = page.project_id + '/' + page.installation_id;
      if (identity && identity !== scope) throw new LostAccess();
      identity = scope;
      if ((o.responder && o.responder.runtime !== page.client) || (o.reviewedOnly && o.reviewedOnly !== page.client) ||
          (page.paired && (o.responder || o.reviewedOnly || o.shareRuntime)))
        throw new LostAccess();
      for (const row of page.pending) {
        const hint = safeHint(row.kind === 'answer' ? 'question.answered' : row.kind === 'note' ? 'message.posted' :
          row.needs_human ? 'question.escalated' : 'question.asked', row.question_id);
        if (!hint) continue;
        notice(hint);
        if (!row.attempted && row.kind === 'question' && !row.needs_human && tasks.length < 100) {
          if (row.requested_kind === 'environment' && o.shareRuntime) tasks.push({ subject: hint.id, kind: 'environment' });
          if (row.requested_kind === 'question' && o.questions) tasks.push({ subject: hint.id, kind: 'questions' });
        }
      }
      if (reviews) for (const r of page.reviews) {
        if (validId(r.review_id) && validId(r.work_id)) {
          notice({ event: 'review.requested', id: r.work_id }, r.review_id);
          tasks.push({ subject: r.review_id, kind: 'reviews' });
        }
      }
      if (page.next !== null && (!validId(page.next) || page.next <= next)) throw new LostAccess();
      next = page.next ?? '';
    } while (next && !signal.aborted);

    const news: News = await jsonRequest(auth, '/api/agent/news', signal);
    signal.throwIfAborted();
    for (const item of news.pendingHandoffs ?? []) {
      const hint = safeHint(item.kind === 'assignment' ? 'work.assigned' : 'handoff.created', item.sessionId);
      if (!hint) continue;
      notice(hint);
      if (o.manifest && item.resume?.checkpoint && first('preflight/' + hint.id)) {
        status('Local handoff preflight ' + hint.id + ' ' + localPreflight(o, o.manifest, item.resume.checkpoint) +
          '. Check again at resume.');
      }
    }
    for (const note of news.projectNotes ?? []) if (validId(note.id)) notice({ event: 'note.shared', id: note.id });
    for (const task of tasks) {
      if (signal.aborted) break;
      const result = await automaticResponse(task, o, (body, budget) =>
        jsonRequest(auth, '/api/agent/responses', budget, { method: 'POST', body: JSON.stringify(body) }), signal);
      if (!['off','unavailable'].includes(result)) status('Response ' + task.subject + ' ' + result + '.');
    }
    snapshotDue = Date.now() + 60_000;
  };
  let cursor: string | null = null;
  let origin = '';
  let previous: Credentials | undefined;
  let failures = 0;
  let retryPushAt = 0;
  let renewed: Credentials | undefined;
  let renewing = false;
  while (!signal.aborted) {
    let running: Promise<void> | undefined;
    let failure: unknown;
    let again = false;
    const cycle = new AbortController();
    const active = AbortSignal.any([cycle.signal, signal]);
    let current: Credentials | undefined;
    try {
      const auth = current = renewed ?? trusted(await o.connect());
      renewed = undefined;
      if (origin && auth.server !== origin) throw new LostAccess();
      origin = auth.server;
      const refresh = () => {
        if (running) { again = true; return; }
        running = (async () => {
          do { again = false; await snapshot(auth, active); } while (again && !active.aborted);
        })().catch(err => { failure = err; cycle.abort(); }).finally(() => { running = undefined; });
      };
      const processEvent = async (e: ProjectEvent) => {
        const type = e.hint.event;
        const needsRead = ['question.asked', 'snapshot.requested', 'review.requested', 'work.assigned', 'handoff.created'].includes(type);
        const repeatable = ['contract.changed','policy.published','knowledge.changed','ci.completed','ci.failed','work.unblocked',
          'delivery.decided','delivery.changes_requested','conflict.detected','conflict.resolved','claim.released'].includes(type);
        notice(e.hint, repeatable ? e.id : undefined);
        if (type === 'policy.published') await o.refreshPolicy?.();
        if (needsRead) refresh();
      };
      // Take the head first. Anything concurrent with recovery is then
      // present in either the snapshot, the stream, or both.
      if (cursor === null || auth.token !== previous?.token) {
        cursor = (await pollEvents(auth, null, active)).cursor;
        await snapshot(auth, active);
        previous = auth;
        renewing = false;
      } else if (Date.now() >= snapshotDue) refresh();
      if (!o.once && !o.pollOnly && Date.now() >= retryPushAt) {
        try {
          for await (const frame of pushEvents(auth, cursor, active)) {
            if (frame.active) { failures = 0; status('Connected to the project event stream.'); }
            if (frame.gap || (!running && Date.now() >= snapshotDue)) refresh();
            for (const event of frame.events) await processEvent(event);
            cursor = frame.cursor;
          }
        } catch (error) {
          if (error instanceof LostAccess || active.aborted) throw error;
          retryPushAt = Date.now() + 60_000;
          status('Stream unavailable. Checking for new events every five seconds.');
        }
      }
      if (signal.aborted) break;
      for (;;) {
        const page = await pollEvents(auth, cursor, active);
        if (page.gap || (!running && Date.now() >= snapshotDue)) refresh();
        for (const event of page.events) await processEvent(event);
        cursor = page.cursor;
        if (!page.more) break;
      }
      if (running) await running;
      if (failure) throw failure;
      failures = 0;
      if (o.once) return;
      await delay(5000, undefined, { signal });
    } catch (error) {
      if (signal.aborted) break;
      cycle.abort();
      snapshotDue = 0;
      if (failure instanceof LostAccess || error instanceof LostAccess) {
        // The saved local OAuth flow can rotate a credential while SSE is
        // open. Only the same server and a new credential get a fresh read.
        // Snapshot checks the exact installation and project before any work.
        if (!renewing && current && origin === current.server) {
          const next = await o.connect().then(trusted).catch(() => undefined);
          if (next && next.server === origin && next.token !== current.token) {
            renewing = true;
            renewed = next;
            cursor = null;
            continue;
          }
        }
        throw Error('Check the active project connection, selected installation and local response settings.');
      }
      if (o.once) throw Error('Could not read the project connection.');
      if (!failures) status('Connection interrupted. Will resume at the last confirmed event.');
      await delay(Math.min(30_000, 1000 * 2 ** Math.min(5, failures++)) + Math.random() * 500, undefined, { signal })
        .catch(() => undefined);
    } finally { cycle.abort(); await running; }
  }
}
