import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, expect, it, vi } from 'vitest';
import { eventWebhooks, tokens } from '../src/db/schema';
import { dispatchWebhooks } from '../src/domain/eventWebhooks';
import { publishProjectEvent } from '../src/domain/projectEvents';
import { callbackAddress, callbackUrl, routableIPv4, sendCallback } from '../src/lib/eventCallback';
import { coordination } from './fixtures/coordination';

vi.mock('../src/lib/eventCallback', async importOriginal => ({
  ...await importOriginal<typeof import('../src/lib/eventCallback')>(),
  callbackAddress: vi.fn(), sendCallback: vi.fn(),
}));
const t = coordination();
const url = 'https://events.example.com/stma';
const name = 'project.activity';
const key = () => 'whsec_' + randomBytes(32).toString('base64');
const sig = (k: string, id: string, stamp: string, body: string) =>
  'v1,' + createHmac('sha256', Buffer.from(k.slice(6), 'base64')).update(id + '.' + stamp + '.' + body).digest('base64');
const flush = () => dispatchWebhooks(t.db, t.url);
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });
async function setup() {
  const f = await t.fixture();
  vi.stubEnv('STMA_EVENT_WEBHOOKS', JSON.stringify({ [f.project.id]: [url] }));
  vi.stubEnv('STMA_INTEGRATION_KEYS', JSON.stringify({ first: randomBytes(32).toString('hex') }));
  vi.stubEnv('STMA_INTEGRATION_ACTIVE_KEY', 'first');
  vi.mocked(callbackAddress).mockResolvedValue('1.1.1.1');
  vi.mocked(sendCallback).mockResolvedValue(204);
  const secret = key();
  const subscribe = async (extra = {}, pat = f.agent.pat) => t.rpc(pat, 'events/subscribe',
    { name, cursor: null, delivery: { url, secret }, ...extra }, { 'mcp-name': name });
  const remove = async (pat = f.agent.pat) => t.rpc(pat, 'events/unsubscribe',
    { name, delivery: { url } }, { 'mcp-name': name });
  const publish = (agent = f.agent.installationId) => t.db.transaction(async tx => {
    const id = randomUUID();
    await publishProjectEvent(tx as any, f.project.id, 'question.asked', id, { installationId: agent });
    return id;
  });
  const retry = async () => {
    await t.db.update(eventWebhooks).set({ readyAt: new Date(0) }).where(eq(eventWebhooks.tokenId, f.agent.tokenId));
    await flush();
  };
  return { f, secret, subscribe, remove, publish, retry };
}

it('restricts transport, configuration and cryptographic envelopes before any outbound call', async () => {
  for (const value of ['http://events.example.com/h', 'https://127.1/', 'https://[::1]/', 'https://169.254.169.254/',
    'https://x.internal/hook', url + '?secret=1', url + '#foo', 'https://u:p@events.example.com/h', url + '/..'])
    expect(callbackUrl(value)).toBe(false);
  for (const ip of ['100.64.0.3','127.0.0.1','168.63.129.16','192.0.2.3','172.31.1.2','198.19.0.1','224.0.0.3','::1'])
    expect(routableIPv4(ip)).toBe(false);
  expect(routableIPv4('1.1.1.1')).toBe(true);
  const { f, subscribe, secret } = await setup();
  const list = (await t.rpc(f.agent.pat, 'events/list')).result;
  expect(list.events[0].delivery).toContain('webhook');
  expect((await subscribe({ delivery: { url: url + '/wrong', secret } })).error.code).toBe(-32024);
  expect((await subscribe({ delivery: { url, secret: 'whsec_short' } })).error.code).toBe(-32602);
  expect((await subscribe({ delivery: { url: 'http://127.0.0.1', secret } })).error.code).toBe(-32602);
  vi.stubEnv('STMA_INTEGRATION_KEYS', '');
  expect((await subscribe()).error.code).toBe(-32026);
  expect(vi.mocked(sendCallback)).not.toHaveBeenCalled();
});

it('fences two consumers, preserves the watermark across retries, rotates secrets and scopes unsubscribe', async () => {
  const { f, subscribe, remove, publish, retry, secret } = await setup();
  const other = await f.connection('Not the subscriber');
  const first = (await subscribe({ ttlMs: null })).result;
  expect(first).toMatchObject({ id: expect.stringMatching(/^sub_/), truncated: false, refreshBefore: expect.any(String) });
  expect(+new Date(first.refreshBefore) - Date.now()).toBeLessThanOrEqual(300_000);
  const [stored] = await t.db.select().from(eventWebhooks).where(eq(eventWebhooks.id, first.id));
  expect(stored!.secret).toMatch(/^enc:v1:/);
  expect(JSON.stringify(stored)).not.toContain(secret);
  await publish(other.installationId);
  const subject = await publish();
  const next = await publish();
  vi.mocked(sendCallback).mockResolvedValueOnce(503);
  await Promise.all([flush(), flush()]);
  expect(sendCallback).toHaveBeenCalledTimes(1);
  const [, address, headers, body] = vi.mocked(sendCallback).mock.calls[0]!;
  expect(address).toBe('1.1.1.1');
  expect(JSON.parse(body).data).toEqual({ event: 'question.asked', subject_id: subject, recheck: true });
  const id = headers['webhook-id'];
  expect(headers['webhook-signature']).toBe(sig(secret, id, headers['webhook-timestamp'], body));
  expect(headers['X-MCP-Subscription-Id']).toBe(first.id);
  const replacement = key();
  const renewed = (await subscribe({ delivery: { url, secret: replacement } })).result;
  expect(renewed).toMatchObject({ id: first.id, cursor: first.cursor, deliveryStatus: { lastError: 'http_5xx' } });
  expect((await remove(other.pat)).error.code).toBe(-32023);
  await retry();
  const [, , again, same] = vi.mocked(sendCallback).mock.calls[1]!;
  expect(again['webhook-id']).toBe(id);
  expect(same).toBe(body);
  expect(again['webhook-signature'].split(' ')).toEqual([replacement,secret].map(k => sig(k,id,again['webhook-timestamp'],same)));
  await retry();
  expect(JSON.parse(vi.mocked(sendCallback).mock.calls[2]![3]).data.subject_id).toBe(next);
  expect((await remove()).result.resultType).toBe('complete');
  await publish();
  await flush();
  expect(sendCallback).toHaveBeenCalledTimes(3);
});

it('rechecks after DNS and never sends after revocation, unsubscribe or expiry', async () => {
  for (const how of ['revoke','remove','expire','private']) {
    const { f, subscribe, remove, publish } = await setup();
    const first = (await subscribe()).result;
    await publish();
    vi.mocked(callbackAddress).mockImplementationOnce(async () => {
      if (how === 'private') return;
      if (how === 'revoke') await t.db.update(tokens).set({ revokedAt: new Date() }).where(eq(tokens.id, f.agent.tokenId));
      if (how === 'remove') await remove();
      if (how === 'expire') await t.db.update(eventWebhooks).set({ expiresAt: new Date(0) }).where(eq(eventWebhooks.id, first.id));
      return '1.1.1.1';
    });
    await flush();
    expect(sendCallback).not.toHaveBeenCalled();
    expect(await t.db.select().from(eventWebhooks).where(eq(eventWebhooks.id, first.id))).toHaveLength(0);
  }
});

it('replays the first pending event and abandons a 410 delivery without cancelling subsequent events', async () => {
  const { f, subscribe, publish, retry, remove } = await setup();
  const { cursor } = (await t.rpc(f.agent.pat, 'events/poll', { name, cursor: null })).result;
  const one = await publish();
  const two = await publish();
  const reg = (await subscribe({ cursor })).result;
  expect(reg.truncated).toBe(false);
  vi.mocked(sendCallback).mockResolvedValueOnce(410);
  await flush();
  await retry();
  expect(vi.mocked(sendCallback).mock.calls.map(c => JSON.parse(c[3]).data.subject_id)).toEqual([one,two]);
  await remove();
});
