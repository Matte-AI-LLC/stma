import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { projectEvents, tokens } from '../src/db/schema';
import { eventTransaction, publishProjectEvent } from '../src/domain/projectEvents';
import { coordination } from './fixtures/coordination';

const t = coordination();
const protocol = '2026-07-28';
async function stream(pat: string, name: string, cursor: string | null) {
  const controller = new AbortController();
  const response = await t.http('/mcp', { method: 'POST', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + pat,
      'mcp-method': 'events/stream', 'mcp-name': name, 'mcp-protocol-version': protocol },
    body: JSON.stringify({ jsonrpc: '2.0', id: 31, method: 'events/stream', params: { name, cursor, heartbeatMs: 2000,
      _meta: { 'io.modelcontextprotocol/protocolVersion': protocol, 'io.modelcontextprotocol/clientInfo': { name: 'event-test', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {} } } }),
  });
  if (!response.headers.get('content-type')?.startsWith('text/event-stream')) throw new Error(await response.text());
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  async function next(method: string) {
    while (!buffer.includes('\n\n')) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('Unexpected end of stream');
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const frame = buffer.slice(0, buffer.indexOf('\n\n'));
    buffer = buffer.slice(buffer.indexOf('\n\n') + 2);
    const message = JSON.parse(frame.split('\n').find(s => s.startsWith('data:'))!.slice(5));
    expect(message.method).toBe('notifications/events/' + method);
    expect(message.params._meta['io.modelcontextprotocol/subscriptionId']).toBe(31);
    return message.params;
  }
  return { next, close: () => controller.abort() };
}

it('streams committed events with per-event cursors and no payload, replays across transport, stops on revocation', async () => {
  const f = await t.fixture();
  const a = await f.connection('Alice');
  const b = f.agent.pat;
  const ask = () => t.call(a.pat, 'open_session', { title: 'A release question', body: 'No content over SSE',
    request_id: randomUUID(), to_agent: 'Named fixture' });
  const live = await stream(b, 'question.asked', null);
  try {
    const ready = await live.next('active');
    expect(ready).toMatchObject({ heartbeatMs: 2000, truncated: false });
    const one = await ask();
    const first = await live.next('event');
    expect(first.data.question_id).toBe(one.message_id);
    expect(JSON.stringify(first)).not.toContain('No content');
    const two = await ask();
    const second = await live.next('event');
    const replay = (await t.rpc(b, 'events/poll', { name: 'question.asked', cursor: first.cursor })).result;
    expect(replay.events).toMatchObject([{ eventId: second.eventId, data: { question_id: two.message_id } }]);
    await t.db.update(tokens).set({ revokedAt: new Date() }).where(eq(tokens.id, f.agent.tokenId));
    await t.db.transaction(async tx => publishProjectEvent(tx as any, f.project.id, 'question.asked', randomUUID()));
    expect((await live.next('terminated')).error.code).toBe(-32024);
  } finally { live.close(); }
});

it('restarts at a safe head after a cursor gap and withholds rolled-back or differently addressed events', async () => {
  const f = await t.fixture();
  const other = await f.connection('Different');
  const live = await stream(f.agent.pat, 'project.activity', 'missing');
  try {
    expect((await live.next('active')).truncated).toBe(true);
    await expect(t.db.transaction(async tx => {
      await publishProjectEvent(tx as any, f.project.id, 'work.assigned', randomUUID());
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    await t.db.transaction(async tx => publishProjectEvent(tx as any, f.project.id, 'work.assigned', randomUUID(),
      { installationId: other.installationId }));
    const id = randomUUID();
    await t.db.transaction(async tx => publishProjectEvent(tx as any, f.project.id, 'work.assigned', id,
      { installationId: f.agent.installationId }));
    const event = await live.next('event');
    expect(event.data).toEqual({ recheck: true, event: 'work.assigned', subject_id: id });
    expect((await live.next('heartbeat')).cursor).toBeTruthy();
  } finally { live.close(); }
});

it('takes the event head after final Work checks and discards a refused nested claim', async () => {
  const { project } = await t.fixture();
  const first = randomUUID(), second = randomUUID(), refused = randomUUID();
  const sent = (db: typeof t.db) => db.select().from(projectEvents).where(eq(projectEvents.projectId, project.id));
  const prior = (await sent(t.db)).length;
  await eventTransaction(t.db, async outer => {
    await publishProjectEvent(outer, project.id, 'conflict.detected', first);
    await expect(eventTransaction(outer, async inner => {
      await publishProjectEvent(inner, project.id, 'claim.released', refused);
      throw new Error('refused');
    })).rejects.toThrow('refused');
    await eventTransaction(outer, inner => publishProjectEvent(inner, project.id, 'conflict.resolved', second));
    expect(await sent(outer)).toHaveLength(prior);
  });
  const rows = (await sent(t.db)).sort((a, b) => a.position - b.position);
  expect(rows.slice(prior).map(r => r.subject)).toEqual([first, second]);
});
