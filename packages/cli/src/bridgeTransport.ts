import { randomUUID } from 'node:crypto';
import { responseChunks } from './responseBody.js';
import { safeHint, validId, type Hint } from './eventSpool.js';

export type Credentials = { server: string; token: string };
export type ProjectEvent = { hint: Hint; id: string; cursor: string };
type Frame = { cursor: string; gap: boolean; active?: boolean; events: ProjectEvent[]; more?: boolean };
const invalid = () => Error('Cannot verify the bridge response.');
export class LostAccess extends Error {}
export async function jsonRequest(auth: Credentials, path: string, signal: AbortSignal, init: RequestInit = {}) {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const res = await fetch(auth.server + path, { ...init, redirect: 'error',
    headers: { authorization: 'Bearer ' + auth.token, 'content-type': 'application/json', ...init.headers },
    signal: bounded });
  if (res.status === 401 || res.status === 403) { await res.body?.cancel(); throw new LostAccess(); }
  if (!res.body || (!res.ok && res.status !== 409)) { await res.body?.cancel(); throw invalid(); }
  const bytes = [];
  let total = 0;
  for await (const data of responseChunks(res.body, bounded)) {
    if ((total += data.length) > 2_000_000) throw invalid();
    bytes.push(data);
  }
  bounded.throwIfAborted();
  return JSON.parse(Buffer.concat(bytes).toString('utf8'));
}
const name = 'project.activity';
const protocol = '2026-07-28';
const metadata = { 'io.modelcontextprotocol/protocolVersion': protocol,
  'io.modelcontextprotocol/clientInfo': { name: 'stma-bridge', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {} };
function request(method: string, id: string, cursor: string | null) {
  return { method: 'POST', headers: { 'mcp-protocol-version': protocol, 'mcp-method': method,
    'mcp-name': name, accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { _meta: metadata, name, cursor,
      ...(method === 'events/stream' ? { heartbeatMs: 15_000 } : { maxEvents: 100 }) } }) };
}
function position(s: unknown) {
  if (typeof s !== 'string' || s.length > 2048 || !s.length) throw invalid();
  return s;
}
function projectEvent(e: any): ProjectEvent {
  const hint = safeHint(e?.data?.event, e?.data?.subject_id);
  if (!hint || e.name !== name || !validId(e.eventId) || e.data.recheck !== true) throw invalid();
  return { id: e.eventId, hint, cursor: position(e.cursor) };
}

export async function pollEvents(auth: Credentials, cursor: string | null, signal: AbortSignal): Promise<Frame> {
  const id = randomUUID();
  const { result, error, id: received } = await jsonRequest(auth, '/mcp', signal, request('events/poll', id, cursor));
  if (error?.code === -32024) throw new LostAccess();
  if (received !== id || !Array.isArray(result?.events) || result.events.length > 100) throw invalid();
  return { cursor: position(result.cursor), gap: result.truncated === true, events: result.events.map(projectEvent),
    more: result.hasMore === true };
}

/** One authenticated Streamable HTTP POST. Authorization never follows a
 * redirect, a malformed frame never advances the cursor, and a silent socket
 * cannot leave the bridge stuck indefinitely. */
export async function* pushEvents(auth: Credentials, cursor: string, signal: AbortSignal): AsyncGenerator<Frame> {
  const id = randomUUID();
  const req = request('events/stream', id, cursor);
  const stop = new AbortController();
  const combined = AbortSignal.any([signal, stop.signal]);
  let timer = setTimeout(() => stop.abort(), 10_000);
  let heartbeat = 15_000;
  let started = false;
  try {
    const res = await fetch(auth.server + '/mcp', { ...req, signal: combined, redirect: 'error',
      headers: { ...req.headers, authorization: 'Bearer ' + auth.token, 'content-type': 'application/json' } });
    if (!res.ok || !res.body || !res.headers.get('content-type')?.startsWith('text/event-stream')) {
      void res.body?.cancel().catch(() => undefined);
      if (res.status === 401 || res.status === 403) throw new LostAccess();
      throw invalid();
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let buffer = '';
    for await (const bytes of responseChunks(res.body, combined)) {
      buffer = (buffer + decoder.decode(bytes, { stream: true })).replaceAll('\r\n', '\n');
      if (buffer.length > 262144) throw invalid();
      for (;;) {
        combined.throwIfAborted();
        const end = buffer.indexOf('\n\n');
        if (end < 0) break;
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        if (data.length > 16_384) throw invalid();
        const { method, params } = JSON.parse(data);
        if (params?._meta?.['io.modelcontextprotocol/subscriptionId'] !== id) throw invalid();
        if (method === 'notifications/events/terminated' && params.error?.code === -32024) throw new LostAccess();
        const active = method === 'notifications/events/active';
        if (active) {
          started = true;
          if (!Number.isSafeInteger(params.heartbeatMs) || params.heartbeatMs < 1000 || params.heartbeatMs > 60000) throw invalid();
          heartbeat = params.heartbeatMs;
        }
        if (!started || !(active || method === 'notifications/events/event' || method === 'notifications/events/heartbeat')) throw invalid();
        clearTimeout(timer);
        timer = setTimeout(() => stop.abort(), 2 * heartbeat + 5000);
        yield { cursor: position(params.cursor), active, gap: params.truncated === true,
          events: method === 'notifications/events/event' ? [projectEvent(params)] : [] };
      }
    }
  } finally { clearTimeout(timer); stop.abort(); }
}
