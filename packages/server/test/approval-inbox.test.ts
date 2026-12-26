import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { expect, it, vi } from 'vitest';
import { executionJobs, executionTargets, inboxIntents, memberships, messages, webSessions, workItems } from '../src/db/schema';
import { teamsRequest } from '../src/lib/inboxChat';
import { coordination } from './fixtures/coordination';

const signingSecret = randomBytes(32).toString('hex');
const teamId = 'T1234567';
const t = coordination({ inboxSlack: { signingSecret, teamId } });
const root = '/app/inbox';
const fields = (html: string): Record<string, string> => {
  const form = Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]+)"/g)].map(m => [m[1], m[2]]));
  expect(form).toHaveProperty('snapshot');
  return { ...form, reviewed: 'yes', via: 'browser' };
};

it('keeps the home screen manifest public, user content private and decisions bound to the original evidence', async () => {
  const f = await t.fixture();
  const web = (url: string, form?: Record<string, string>) => t.browser(f.leadSid, url, form);
  const unauthenticated = await t.http(root);
  expect(unauthenticated.status).toBe(302);
  const manifest = await (await t.http(root + '/manifest.webmanifest')).json() as any;
  expect(manifest.start_url).toBe(root);
  for (const icon of manifest.icons) expect((await t.http(icon.src)).headers.get('content-type')).toBe(icon.type);
  await t.submit(f);
  const response = await web(root);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  const detail = root + '/delivery/' + f.workId;
  const html = await response.text();
  expect(html).toContain('manifest.webmanifest');
  expect(html).toContain(detail);
  expect(await (await t.browser(f.memberSid, root)).text()).not.toContain(detail);
  expect((await t.browser(f.memberSid, detail)).status).toBe(404);
  const read = async () => fields(await (await web(detail)).text());
  const form = await read();
  const review = await (await web(detail)).text();
  expect(review).toContain('Added test skips · 1');
  expect(review).toContain('Scope unchecked');
  expect((await t.browser(f.leadSid, root + '/act', form, 'https://outside.invalid')).status).toBe(403);
  expect((await web(root + '/act', { ...form, reviewed: 'no' })).status).toBe(409);
  const [work] = await t.db.select().from(workItems).where(eq(workItems.id, f.workId));
  await t.db.update(workItems).set({ evidenceEpoch: work.evidenceEpoch + 1n }).where(eq(workItems.id, f.workId));
  expect((await web(root + '/act', form)).status).toBe(409);
  const updated = await read();
  expect((await web(root + '/act', updated)).status).toBe(303);
  expect((await web(root + '/act', updated)).status).toBe(409);
  expect((await t.db.select().from(workItems).where(eq(workItems.id, f.workId)))[0].state).toBe('accepted');
  expect(await (await web(root)).text()).not.toContain(detail);
});

it('revalidates a worker grant and queues at most one job under the approving session', async () => {
  const f = await t.fixture();
  const target = await f.configure();
  const detail = root + '/dispatch/' + f.sessionId;
  const web = (url: string, form?: Record<string, string>) => t.browser(f.leadSid, url, form);
  expect(await (await web(root)).text()).toContain(detail);
  const read = async () => fields(await (await web(detail)).text());
  const before = await read();
  const [row] = await t.db.select().from(executionTargets).where(eq(executionTargets.id, target.id));
  await t.db.update(executionTargets).set({ grantVersion: row.grantVersion + 1 }).where(eq(executionTargets.id, target.id));
  expect((await web(root + '/act', before)).status).toBe(409);
  const current = await read();
  expect((await web(root + '/act', current)).status).toBe(303);
  expect((await web(root + '/act', current)).status).toBe(409);
  const jobs = await t.db.select().from(executionJobs).where(eq(executionJobs.sessionId, f.sessionId));
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({ actorUserId: f.lead.id, state: 'queued', grantVersion: row.grantVersion + 1 });
  expect(jobs[0].actorSessionProof).toHaveLength(64);
  expect(JSON.stringify(jobs)).not.toContain(f.leadSid);
});

async function question() {
  const f = await t.fixture();
  await t.call(f.agent.pat, 'post_message', { session_id: f.sessionId, kind: 'question', body: 'Should I run the private tests?' });
  const [q] = await t.db.select().from(messages).where(and(eq(messages.sessionId, f.sessionId), eq(messages.kind, 'question')));
  const url = root + '/question/' + q.id;
  const read = async () => fields(await (await t.browser(f.leadSid, url)).text());
  const replies = () => t.db.select().from(messages).where(eq(messages.inboxReplyTo, q.id));
  return { f, q, url, read, replies };
}

it('records only one targeted reply and denies a former member', async () => {
  const { f, url, read, replies } = await question();
  const form = { ...await read(), text: 'Yes, on the local fixture.' };
  const posted = await t.browser(f.leadSid, root + '/act', form);
  expect(posted.status).toBe(303);
  expect((await t.browser(f.leadSid, root + '/act', form)).status).toBe(409);
  expect((await t.browser(f.leadSid, url)).status).toBe(404);
  expect(await replies()).toMatchObject([{ body: form.text, kind: 'answer', authorId: f.lead.id }]);
  const other = await question();
  const stale = await other.read();
  await t.db.delete(memberships).where(and(eq(memberships.userId, other.f.lead.id), eq(memberships.teamId, other.f.team.id)));
  expect((await t.browser(other.f.leadSid, root + '/act', { ...stale, text: 'revoked' })).status).toBe(409);
  expect(await other.replies()).toHaveLength(0);
});

const slackId = 'U1234567';
const slackForm = (id = slackId) => ({ team_id: teamId, channel_id: 'D1234567', user_id: id, command: '/stma', text: 'inbox', trigger_id: randomUUID() });
// Replaying a callback must reuse its timestamp and signature even across a second boundary.
const signedSlackRequest = (fields: Record<string, string>, seconds = 0, secret = signingSecret) => {
  const raw = new URLSearchParams(fields).toString();
  const stamp = String(Math.floor(Date.now() / 1000) - seconds);
  const signature = 'v0=' + createHmac('sha256', secret).update('v0:' + stamp + ':' + raw).digest('hex');
  return () => t.http('/api/hooks/inbox/slack', { method: 'POST', body: raw, headers: {
    'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': stamp, 'x-slack-signature': signature,
  } });
};
const slack = (...args: Parameters<typeof signedSlackRequest>) => signedSlackRequest(...args)();
const action = (value: string, id = slackId) => ({ payload: JSON.stringify({
  type: 'block_actions', team: { id: teamId }, user: { id }, channel: { id: 'D1234567' }, trigger_id: randomUUID(),
  actions: [{ action_id: 'stma_confirm', value }], state: { values: { stma_answer: { reply: { value: 'A confirmed reply' } } } },
}) });

it('accepts only private signed actions from the paired chat, once, with current browser authority', async () => {
  const { f, read, replies } = await question();
  for (const res of [await slack(slackForm(), 0, 'wrong'), await slack(slackForm(), 301),
    await slack({ ...slackForm(), team_id: 'T00000000' }), await slack({ ...slackForm(), channel_id: 'C1234567' })])
    expect(res.status).toBe(403);
  const sendCommand = signedSlackRequest(slackForm(), 1);
  const first = await (await sendCommand()).json() as any;
  const code = first.text.match(/Enter (\S+) under/)[1];
  const replay = await (await sendCommand()).json() as any;
  expect(replay.text).toContain('no longer available');
  expect(JSON.stringify(replay)).not.toContain(code);
  expect((await t.browser(f.leadSid, root + '/pair', { code })).status).toBe(303);
  expect((await t.browser(f.memberSid, root + '/pair', { code })).status).toBe(400);
  const detail = await (await t.browser(f.leadSid, root + '/question/' + (await read()).ref)).text();
  const via = detail.match(/name="via" value="([a-f0-9-]{36})"/)?.[1];
  expect(via).toBeTruthy();
  const form = { ...fields(detail), via: via! };
  expect((await t.browser(f.memberSid, root + '/act', form)).status).toBe(409);
  expect((await t.browser(f.leadSid, root + '/act', form)).status).toBe(200);
  expect(await replies()).toHaveLength(0);
  const inbox = await (await slack(slackForm())).json() as any;
  expect(JSON.stringify(inbox)).not.toMatch(/private tests|question-lead-|question-receiver-/);
  const id = inbox.blocks.at(-1).elements[0].value;
  await slack(action(id, 'U9999999'));
  expect(await replies()).toHaveLength(0);
  const approve = signedSlackRequest(action(id), 1);
  expect((await (await approve()).json() as any).text).toContain('recorded');
  expect((await (await approve()).json() as any).text).toContain('no longer available');
  await slack(action(id));
  expect(await replies()).toMatchObject([{ authorId: f.lead.id, body: 'A confirmed reply', via: 'slack' }]);
  const next = await question();
  // The original session has a new question. Stage it, then sign out.
  await t.call(f.agent.pat, 'post_message', { session_id: f.sessionId, kind: 'question', body: 'Another question' });
  const [q] = await t.db.select().from(messages).where(and(eq(messages.sessionId, f.sessionId), eq(messages.body, 'Another question')));
  const current = fields(await (await t.browser(f.leadSid, root + '/question/' + q.id)).text());
  await t.browser(f.leadSid, root + '/act', { ...current, via: via! });
  const [pending] = await t.db.select().from(inboxIntents).where(eq(inboxIntents.ref, q.id));
  await t.db.delete(webSessions).where(eq(webSessions.id, f.leadSid));
  await slack(action(pending.id));
  expect(await t.db.select().from(messages).where(eq(messages.inboxReplyTo, q.id))).toHaveLength(0);
  expect(await next.replies()).toHaveLength(0);
});

it('verifies Bot Connector audience, tenant, channel, actor, service URL and validity using a fixture signing key', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const config = { appId: randomUUID(), tenantId: randomUUID() };
  const serviceUrl = 'https://smba.trafficmanager.net/emea/';
  const sign = (aud: string, expired = false) => new SignJWT({ serviceurl: serviceUrl })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer('https://api.botframework.com')
    .setAudience(aud).setNotBefore('0s').setExpirationTime(expired ? '-1m' : '1m').sign(privateKey);
  const from = randomUUID(), id = randomUUID();
  const body = { type: 'invoke', id: randomUUID(), timestamp: new Date().toISOString(), channelId: 'msteams',
    serviceUrl, from: { aadObjectId: from }, conversation: { conversationType: 'personal' },
    name: 'composeExtension/submitAction', channelData: { tenant: { id: config.tenantId } },
    value: { commandId: 'inbox', data: { stma_confirm: id } } };
  const fetchKeys = vi.spyOn(global, 'fetch').mockImplementation(async url => {
    expect(String(url)).toBe('https://login.botframework.com/v1/.well-known/keys');
    return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture', endorsements: ['msteams'] }] });
  });
  try {
    const token = 'Bearer ' + await sign(config.appId);
    const verify = (update = {}, bearer = token) => teamsRequest(config, JSON.stringify({ ...body, ...update }), bearer);
    expect(await verify()).toMatchObject({ actor: config.tenantId + '/' + from, confirm: id });
    for (const bad of [{ serviceUrl: 'https://elsewhere.invalid' }, { channelId: 'unknown' },
      { channelData: { tenant: { id: randomUUID() } } }, { conversation: { conversationType: 'group' } }])
      expect(await verify(bad)).toBeUndefined();
    await expect(verify({}, 'Bearer ' + await sign(randomUUID()))).rejects.toThrow();
    await expect(verify({}, 'Bearer ' + await sign(config.appId, true))).rejects.toThrow();
  } finally { fetchKeys.mockRestore(); }
});
