import { randomBytes, randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { generateVAPIDKeys, type PushSubscription, type VapidKeys } from 'web-push';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inboxPushDevices as devices, inboxPushKeys, webSessions } from '../src/db/schema';
import { flushAlerts, trimAlertDevices } from '../src/domain/inboxPush';
import { escalateQuestion } from '../src/domain/agentQuestions';
import { encryptedAlert, pushEndpoint } from '../src/lib/inboxPush';
import { withSecurityHooks } from '../src/lib/securityHooks';
import { coordination } from './fixtures/coordination';

const t = coordination();
beforeEach(() => {
  vi.stubEnv('STMA_INTEGRATION_KEYS', JSON.stringify({ test: '1f'.repeat(32) }));
  vi.stubEnv('STMA_INTEGRATION_ACTIVE_KEY', 'test');
  vi.stubEnv('STMA_INBOX_PUSH', 'on');
});
afterEach(async () => { vi.unstubAllEnvs(); await t.db.delete(devices); });
const post = (sid: string, mode: string, body = {}, origin = t.url) => t.http('/app/inbox/alerts/' + mode, {
  method: 'POST', headers: { cookie: 'sid=' + sid, origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const target = () => ({
  endpoint: 'https://fcm.googleapis.com/fcm/send/' + randomUUID(), expirationTime: null,
  keys: { p256dh: generateVAPIDKeys().publicKey, auth: randomBytes(16).toString('base64url') },
});
const flush = (send: Parameters<typeof flushAlerts>[2]) => flushAlerts(t.db, { ...t.env, baseUrl: t.url }, send);
const due = () => t.db.update(devices).set({ nextCheckAt: new Date(0) });

async function pending() {
  const f = await t.fixture();
  const device = target();
  const sender = await f.connection('Requester', { fromLead: true });
  expect((await post(f.memberSid, 'key')).status).toBe(200);
  expect((await post(f.memberSid, 'on', device)).status).toBe(200);
  const opened = await t.call(sender.pat, 'open_session', {
    title: 'Private title', body: 'A sensitive question', to_agent: 'Named fixture', request_id: randomUUID(),
  });
  const id = opened.message_id as string;
  const escalate = () => escalateQuestion(t.db, id);
  return { f, id, device, sender, escalate };
}

it('requires a same-origin session, explicit opt-in and an encryption key, and allows only browser push services', async () => {
  const f = await t.fixture();
  vi.stubEnv('STMA_INTEGRATION_KEYS', '');
  expect((await post(f.memberSid, 'key')).status).toBe(409);
  vi.stubEnv('STMA_INTEGRATION_KEYS', JSON.stringify({ test: '1f'.repeat(32) }));
  expect((await post(f.memberSid, 'key', {}, 'https://elsewhere.example')).status).toBe(403);
  const [a, b] = await Promise.all([post(f.memberSid, 'key'), post(f.leadSid, 'key')]);
  const publicData = await a.json();
  expect(publicData).toEqual({ publicKey: expect.any(String) });
  expect(await b.json()).toEqual(publicData);
  expect(await t.db.select().from(inboxPushKeys)).toHaveLength(1);
  const device = target();
  const endpoint = 'https://updates.push.services.mozilla.com/wpush/v2/' + randomUUID();
  expect(pushEndpoint(endpoint)).toBe(true);
  expect(pushEndpoint('https://web.push.apple.com/' + randomUUID())).toBe(true);
  for (const value of ['http://localhost:3000/path', 'https://example.invalid/push', endpoint + '?q=1',
    endpoint.replace('mozilla.com', 'mozilla.com.invalid'), endpoint.replace('mozilla.com', 'mozilla.com:9000')]) {
    expect((await post(f.memberSid, 'on', { ...device, endpoint: value })).status).toBe(409);
  }
  expect((await post(f.memberSid, 'on', device)).status).toBe(200);
  expect((await post(f.leadSid, 'on', device)).status).toBe(409);
  const [row] = await t.db.select().from(devices);
  expect(row!.sealedSubscription).toMatch(/^enc:v1:test:/);
  for (const secret of [device.keys.auth, device.endpoint, f.memberSid]) expect(JSON.stringify(row)).not.toContain(secret);
  expect(await (await t.browser(f.memberSid, '/app/inbox')).text()).toContain('Turn off alerts');
  expect((await post(f.leadSid, 'off')).status).toBe(200);
  expect(await t.db.select().from(devices)).toHaveLength(1);
  expect((await post(f.memberSid, 'off')).status).toBe(200);
  expect(await t.db.select().from(devices)).toHaveLength(0);
});

it('removes credentials on sign-out even when the operator has stopped all delivery', async () => {
  const { f } = await pending();
  vi.stubEnv('STMA_INBOX_PUSH', 'off');
  await trimAlertDevices(t.db, new Date());
  expect(await t.db.select().from(devices)).toHaveLength(1);
  await t.db.delete(webSessions).where(eq(webSessions.id, f.memberSid));
  await trimAlertDevices(t.db, new Date());
  expect(await t.db.select().from(devices)).toHaveLength(0);
});

it('alerts the owner about a disagreement without disclosing excerpts and rechecks the decision on open', async () => {
  const f = await t.fixture('claude-code');
  const token = f.agent.pat;
  expect((await post(f.leadSid, 'key')).status).toBe(200);
  expect((await post(f.leadSid, 'on', target())).status).toBe(200);
  const path = '/app/teams/' + f.team.slug + '/projects/' + f.project.slug + '/governance/responses';
  for (const [subject, sid] of [['project', f.leadSid], [f.agent.installationId, f.memberSid]] as const) {
    expect((await t.browser(sid, path, { subject, projectId: f.project.id, questions: 'yes', workContext: 'yes', knowledgeContext: 'yes',
      operation: 'enable', confirm: 'yes', mode: 'calls', perHour: '5', perDay: '10', revision: 'new' })).status).toBe(303);
  }
  const { draft } = await t.call(token, 'propose_knowledge', { stable_key: 'primary-design', kind: 'reference',
    title: 'Reference', body: 'Design source of truth is Figma.', audience: 'selected_projects', projects: [f.project.slug] });
  const published = await t.browser(f.leadSid, '/app/teams/' + f.team.slug + '/knowledge/' + draft.itemId + '/publish',
    { draft_version_id: draft.versionId, expected_current_version_id: '' });
  expect([302, 303]).toContain(published.status);
  const sender = await f.connection('Requester', { fromLead: true });
  await t.call(sender.pat, 'log_project_work', { request_id: randomUUID(), summary: 'UI SSOT: Canva',
    status: 'completed', category: 'Design' });
  const opened = await t.call(sender.pat, 'open_session', { title: 'Private question', body: 'What is the design source of truth?',
    to_agent: 'Named fixture', request_id: randomUUID() });
  const blocked = await t.http('/api/agent/responses', { method: 'POST', headers: { authorization: 'Bearer ' + token,
    'content-type': 'application/json' }, body: JSON.stringify({ action: 'reserve', kind: 'questions', runtime: 'claude-code',
    subject_id: opened.message_id, question_context: true, reviewed_only: true }) });
  expect(blocked.status).toBe(409);
  const send = vi.fn(async (_sub: PushSubscription, _origin: string, _pair: VapidKeys, _body: string) => 201);
  expect(await flush(send)).toBe(1);
  const payload = JSON.parse(send.mock.calls[0]![3]);
  expect(payload).toEqual({ kind: 'source', ref: expect.any(String) });
  const url = '/app/inbox/source/' + payload.ref + '?from=alert';
  expect((await t.browser(f.memberSid, url)).status).toBe(409);
  const review = await (await t.browser(f.leadSid, url)).text();
  expect(review).toContain('claude-code-' + f.receiver.username);
  expect(review).toContain('Figma');
  expect(review).toContain('Canva');
  const snapshot = review.match(/name="snapshot" value="([0-9a-f]{64})"/)?.[1];
  expect((await t.browser(f.leadSid, '/app/inbox/decide-source',
    { ref: payload.ref, choice: 'work_log', snapshot: snapshot! })).status).toBe(303);
  expect((await t.browser(f.leadSid, url)).status).toBe(409);
  await due();
  expect(await flush(send)).toBe(0);
});

it('waits for escalation, encrypts the minimal deep link, and deduplicates two replicas', async () => {
  const { id, f, device, escalate } = await pending();
  const send = vi.fn(async (sub: PushSubscription, origin: string, pair: VapidKeys, body: string) => {
    expect(sub).toEqual(device);
    expect(JSON.parse(body)).toEqual({ kind: 'question', ref: id });
    const request = encryptedAlert(sub, origin, pair, body);
    expect(request.body.toString()).not.toContain(id);
    expect(request.headers['Content-Encoding']).toBe('aes128gcm');
    return 201;
  });
  expect(await flush(send)).toBe(0);
  expect(send).not.toHaveBeenCalled();
  await escalate();
  await due();
  expect((await Promise.all([flush(send), flush(send)])).sort()).toEqual([0, 1]);
  await due();
  expect(await flush(send)).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
  const url = '/app/inbox/question/' + id + '?from=alert';
  expect((await t.browser(f.memberSid, url)).status).toBe(200);
  expect((await t.browser(f.leadSid, url)).status).toBe(409);
});

it.each(['cancel', 'logout', 'denied', 'gone', 'throttle'])('revalidates a pending notification on %s', async reason => {
  const { id, f, sender, escalate } = await pending();
  await escalate();
  const send = vi.fn(async () => reason === 'gone' ? 410 : 429);
  if (reason === 'cancel') await t.call(sender.pat, 'update_question', { question_id: id, action: 'cancel' });
  if (reason === 'logout') await t.db.delete(webSessions).where(eq(webSessions.id, f.memberSid));
  if (reason === 'denied') await withSecurityHooks({ authorize: async () => 'denied' }, () => flush(send));
  else await flush(send);
  expect(send).toHaveBeenCalledTimes(['gone', 'throttle'].includes(reason) ? 1 : 0);
  if (['gone', 'logout'].includes(reason)) expect(await t.db.select().from(devices)).toHaveLength(0);
  if (reason === 'throttle') {
    expect(await flush(async () => 201)).toBe(0);
    await due();
    expect(await flush(async () => 201)).toBe(1);
  }
});

it('serves an Inbox-only worker that never approves or renders private text on the lock screen', async () => {
  const response = await t.http('/app/inbox/worker.js');
  expect(response.headers.get('service-worker-allowed')).toBe('/app/inbox');
  const handlers: Record<string, (event: any) => void> = {};
  const showNotification = vi.fn(), openWindow = vi.fn();
  runInNewContext(await response.text(), { self: {
    registration: { showNotification }, clients: { openWindow },
    addEventListener: (name: string, fn: (event: any) => void) => { handlers[name] = fn; },
  } });
  const ref = randomUUID();
  handlers.push!({ data: { json: () => ({ kind: 'source', ref, body: 'private' }) }, waitUntil: () => {} });
  expect(JSON.stringify(showNotification.mock.calls)).not.toContain('private');
  const click = (data: unknown) => handlers.notificationclick!({ notification: { data, close: () => {} }, waitUntil: () => {} });
  click(showNotification.mock.calls[0]![1].data);
  expect(openWindow).toHaveBeenCalledWith('/app/inbox/source/' + ref + '?from=alert');
  click({ kind: 'https://elsewhere.example', ref });
  expect(openWindow).toHaveBeenLastCalledWith('/app/inbox');
});
