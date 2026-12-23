import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { eventAccess, type EventAccess } from '../domain/eventDelivery';
import { pollProjectEvents, type Subscription } from '../domain/projectEvents';
import { waitForProject } from '../lib/projectSignals';
import type { AppEnv } from '../types';

export async function streamEvents(c: Context<AppEnv>, source: Subscription & EventAccess, id: number | string, requested?: number) {
  const db = c.get('db');
  const heartbeatMs = Math.max(2000, Math.min(30_000, requested ?? 15_000));
  const _meta = { 'io.modelcontextprotocol/subscriptionId': id };
  const initial = await pollProjectEvents(db, { ...source, maxEvents: 1 }, true);
  let cursor = initial.cursor;
  let pending = true;
  let ended = false;
  let resume: (() => void) | undefined;
  const wake = () => { pending = true; resume?.(); };
  const stop = () => { ended = true; wake(); };
  const remove = waitForProject(db, { project: source.projectId, user: source.userId, wake, stop });
  if (!remove) return;
  c.header('Cache-Control', 'private, no-store, no-transform');
  c.header('X-Accel-Buffering', 'no');
  return streamSSE(c, async stream => {
    const write = (payload: object) => stream.writeSSE({ event: 'message', data: JSON.stringify(payload) });
    const notify = (suffix: string, params: object) => write({ jsonrpc: '2.0',
      method: 'notifications/events/' + suffix, params: { ...params, _meta } });
    const active = (truncated: boolean) => notify('active', { cursor, truncated, heartbeatMs });
    stream.onAbort(stop);
    const expiry = setTimeout(() => { stop(); stream.abort(); }, 540_000 + Math.random() * 60_000);
    let last = Date.now();
    try {
      await active(initial.truncated);
      while (!ended) {
        if (!pending) {
          const delay = Math.max(1, Math.min(5000, heartbeatMs - (Date.now() - last)));
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, delay);
            resume = () => { clearTimeout(timer); resolve(); };
          });
          resume = undefined;
        }
        if (ended) break;
        pending = false;
        const page = await pollProjectEvents(db, { ...source, maxAgeMs: undefined, cursor });
        if (!await eventAccess(db, source, c.get('env').baseUrl,
          source.name === 'claim.released' || source.name === 'project.activity')) {
          await notify('terminated', { error: { code: -32024, message: 'Forbidden' } });
          break;
        }
        if (ended) break;
        if (page.truncated) {
          cursor = page.cursor;
          await active(true);
        }
        for (const event of page.events) {
          if (ended) break;
          await notify('event', event);
          cursor = event.cursor;
          last = Date.now();
        }
        cursor = page.cursor;
        if (page.hasMore) pending = true;
        if (!ended && Date.now() - last >= heartbeatMs) {
          await notify('heartbeat', { cursor });
          last = Date.now();
        }
      }
      if (!ended) await write({ jsonrpc: '2.0', id, result: { resultType: 'complete', _meta } });
    } catch {
      if (!ended) await notify('terminated', { error: { code: -32603, message: 'Stream ended. Reconnect with the last cursor.' } });
    } finally {
      clearTimeout(expiry);
      remove();
    }
  });
}
