import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

interface HookRuntime {
  deadline: number;
  now: () => number;
  credentials: Map<string, Promise<unknown>>;
}

const runtime = new AsyncLocalStorage<HookRuntime>();

/** A deadline is a delivery failure, never evidence that Git or a credential is absent. */
export class HookDeadlineExceeded extends Error {
  constructor() { super('STMA hook time budget exhausted; unfinished work remains queued.'); }
}

/** One invocation, including its credential reads and synchronous child processes. */
export function withHookRuntime<T>(
  event: string,
  operation: () => Promise<T>,
  options: { budgetMs?: number; now?: () => number } = {},
): Promise<T> {
  const now = options.now ?? (() => performance.now());
  const budget = options.budgetMs ?? (event === 'finish' ? 2_200 : 8_000);
  const active: HookRuntime = { deadline: now() + budget, now, credentials: new Map() };
  return runtime.run(active, async () => {
    try { return await operation(); }
    finally { active.credentials.clear(); }
  });
}

export function remainingHookMs(): number {
  const active = runtime.getStore();
  return active ? Math.max(0, Math.floor(active.deadline - active.now())) : Infinity;
}

/** Outside a hook the caller's ordinary timeout is unchanged. */
export function remainingHookTimeMs(capMs: number): number {
  const active = runtime.getStore();
  if (!active) return capMs;
  const remaining = remainingHookMs();
  if (remaining <= 0) throw new HookDeadlineExceeded();
  return Math.min(capMs, remaining);
}

/** Advisory work cannot spend the time reserved for a required lifecycle write. */
export async function withHookTimeReserve<T>(reserveMs: number, operation: () => T | Promise<T>): Promise<T> {
  const parent = runtime.getStore();
  if (!parent) return operation();
  if (remainingHookMs() <= reserveMs) throw new HookDeadlineExceeded();
  return runtime.run({ ...parent, deadline: parent.deadline - reserveMs }, async () => {
    const value = await operation();
    remainingHookTimeMs(1);
    return value;
  });
}

/** No bearer outlives this invocation; concurrent news/lifecycle reads share one open. */
export function memoizeHookCredential<T>(key: string, load: () => Promise<T>): Promise<T> {
  const active = runtime.getStore();
  if (!active) return load();
  remainingHookTimeMs(1);
  const existing = active.credentials.get(key);
  if (existing) return existing as Promise<T>;
  const pending = Promise.resolve().then(load);
  active.credentials.set(key, pending);
  void pending.catch(() => {
    if (active.credentials.get(key) === pending) active.credentials.delete(key);
  });
  return pending;
}

/**
 * The request cap includes credential resolution and the response body. The nested
 * deadline also bounds synchronous helpers, which an AbortController cannot stop.
 */
export async function withRequestBudget<T>(
  capMs: number,
  callerSignal: AbortSignal | null | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const parent = runtime.getStore();
  const now = parent?.now ?? (() => performance.now());
  const timeout = remainingHookTimeMs(capMs);
  const controller = new AbortController();
  const abort = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) abort();
  else callerSignal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new HookDeadlineExceeded()), timeout);
  let stopWaiting: (() => void) | undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    stopWaiting = () => reject(controller.signal.reason);
    if (controller.signal.aborted) stopWaiting();
    else controller.signal.addEventListener('abort', stopWaiting, { once: true });
  });
  try {
    const work = runtime.run({
      deadline: Math.min(parent?.deadline ?? Infinity, now() + timeout),
      now,
      credentials: parent?.credentials ?? new Map(),
    }, async () => {
      controller.signal.throwIfAborted();
      const value = await operation(controller.signal);
      controller.signal.throwIfAborted();
      remainingHookTimeMs(1);
      return value;
    });
    // Signals stop fetch/body reads; this also releases a caller waiting for a
    // credential Promise another request opened. Synchronous children are bounded
    // separately by remainingHookTimeMs, not by this race.
    return await Promise.race([work, interrupted]);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', abort);
    if (stopWaiting) controller.signal.removeEventListener('abort', stopWaiting);
  }
}
