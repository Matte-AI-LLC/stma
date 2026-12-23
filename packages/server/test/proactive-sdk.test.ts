import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { coordination } from './fixtures/coordination';

// Optional interoperability check. Point this at the package.json of an
// isolated installation of @modelcontextprotocol/client 2.6.0. The server
// distribution keeps its original SDK and its legacy handshake.
const manifest = process.env.STMA_TEST_EVENTS_CLIENT;
const t = coordination();
for (const delivery of ['push', 'poll']) {
  it.runIf(manifest)('delivers a real assignment via SDK ' + delivery, async () => {
    const load = createRequire(manifest!);
    const { Client, StreamableHTTPClientTransport } = load('@modelcontextprotocol/client');
    const { EventsClientExtension } = load('@modelcontextprotocol/client/ext/events');
    const f = await t.fixture();
    const alice = await f.connection('Alice');
    const events = new EventsClientExtension();
    const client = new Client({ name: 'stma-test', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' }, extensions: [events] });
    const url = new URL('/mcp', t.url);
    if (url.hostname !== '127.0.0.1') throw Error('Only test the local server.');
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer ' + f.agent.pat } },
      fetch: (input: URL, init: RequestInit) => {
        if (new URL(String(input)).origin !== url.origin) throw Error('Only test the local server.');
        return fetch(input, { ...init, redirect: 'error' });
      } });
    let sub;
    try {
      await client.connect(transport);
      expect(events.supported).toBe(true);
      expect((await events.list()).events).toHaveLength(23);
      sub = await events.subscribe({ name: 'work.assigned', delivery,
        arguments: { team: f.team.slug, project: f.project.slug } });
      expect(sub.deliveryMode).toBe(delivery);
      const work = await t.call(alice.pat, 'assign_work', { request_id: randomUUID(), to_agent: 'Named fixture',
        team: f.team.slug, project: f.project.slug, task: 'Protocol check', brief: 'Read the local demo report.' });
      const { value } = await sub[Symbol.asyncIterator]().next();
      expect(value).toMatchObject({ name: 'work.assigned', data: { session_id: work.sessionId, recheck: true } });
      expect(JSON.stringify(value)).not.toContain('Read the local demo report.');
    } finally { await sub?.cancel(); await client.close(); }
  }, 20_000);
}
