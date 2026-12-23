import type { Db, NotifyBus } from '../db';

export const EVENT_CHANNEL = 'stma_agent_event';
type Waiter = { project: string; user: string; wake: () => void; stop: () => void };
const pools = new WeakMap<Db, Set<Waiter>>();

/** Hints carry only the project id. No socket can receive a payload from
 * LISTEN. Each subscriber has to authenticate and drain its own cursor. */
export async function attachProjectSignals(db: Db, listen: NotifyBus['listen']) {
  const pool = new Set<Waiter>();
  pools.set(db, pool);
  const dispose = await listen(EVENT_CHANNEL, project => {
    for (const waiter of pool) if (waiter.project === project) waiter.wake();
  }).catch(() => undefined);
  return async () => {
    pools.delete(db);
    for (const waiter of pool) waiter.stop();
    pool.clear();
    await dispose?.();
  };
}

export function waitForProject(db: Db, input: Waiter) {
  const pool = pools.get(db);
  if (!pool || pool.size >= 256) return;
  let count = 0;
  for (const waiter of pool) if (waiter.user === input.user && ++count >= 12) return;
  pool.add(input);
  return () => { pool.delete(input); };
}
