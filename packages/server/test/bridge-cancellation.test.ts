import { execFileSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { jsonRequest, pushEvents } from '../../cli/src/bridgeTransport';
import { provider } from '../../cli/src/responseGate';

const auth = { token: 'fixture', server: 'http://127.0.0.1:1' };
afterEach(() => vi.unstubAllGlobals());

it('closes a live HTTP stream after garbage collection with no further frames', () => {
  const fixture = fileURLToPath(new URL('./fixtures/bridge-cancellation.mjs', import.meta.url));
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  execFileSync(process.execPath, ['--expose-gc', '--import', loader, fixture],
    { timeout: 15_000, windowsHide: true, stdio: 'pipe' });
});

// Simulate a fetch transport that stops forwarding abort after headers.
// A read on an otherwise healthy socket can then outlive its caller.
function pendingResponse() {
  let ready!: () => void;
  const waiting = new Promise<void>(resolve => { ready = resolve; });
  const cancelled = vi.fn();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const id = JSON.parse(String(init.body ?? '{}')).id;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
        const frame = (event: string) => 'data: ' + JSON.stringify({
          method: 'notifications/events/' + event, params: {
            _meta: { 'io.modelcontextprotocol/subscriptionId': id }, cursor: event, heartbeatMs: 15000,
          },
        }) + '\n\n';
        controller.enqueue(new TextEncoder().encode(id ? frame('active') + frame('heartbeat') : '{"partial":true}'));
      },
      pull: ready, cancel: cancelled,
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  });
  return { waiting, cancelled, release: () => { try { source.close(); } catch { /* already cancelled */ } } };
}

it.each(['bridge', 'provider', 'event stream'])('cancels the %s reader after headers even when fetch ignores abort', async kind => {
  const pending = pendingResponse();
  const control = new AbortController();
  const { signal } = control;
  const read = async () => {
    if (kind === 'bridge') return jsonRequest(auth, '/api/agent/bridge', signal);
    if (kind === 'provider') return provider('fixture')({ client: 'codex', model: 'fixture', prompt: 'example', signal });
    const stream = pushEvents(auth, 'cursor', signal);
    expect((await stream.next()).value?.active).toBe(true);
    expect((await stream.next()).value?.cursor).toBe('heartbeat');
    return stream.next();
  };
  const result = read().then(() => 'completed', e => e.name);
  try {
    await pending.waiting;
    await new Promise(r => setImmediate(r));
    control.abort();
    await expect.poll(() => pending.cancelled.mock.calls.length, { timeout: 800, interval: 10 }).toBe(1);
    expect(await result).toBe('AbortError');
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  } finally { pending.release(); await result; }
});

it('discards already buffered frames after the listener stops', async () => {
  const pending = pendingResponse();
  const control = new AbortController();
  const stream = pushEvents(auth, 'cursor', control.signal);
  try {
    expect((await stream.next()).value?.active).toBe(true);
    control.abort();
    await expect(stream.next()).rejects.toMatchObject({ name: 'AbortError' });
    expect(pending.cancelled).toHaveBeenCalledTimes(1);
  } finally { pending.release(); await stream.return(undefined); }
});
