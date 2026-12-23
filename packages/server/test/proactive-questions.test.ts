import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { agentInstallations, messages, projectEvents, providerObservations, repositoryBindings, snapshots, teamIntegrations } from '../src/db/schema';
import { saveIntegration } from '../src/domain/integrations';
import { coordination, repo, sha } from './fixtures/coordination';

const t = coordination();
const open = { title: 'Release checklist', kind: 'question', body: 'Did the API checks pass?' };
const incoming = async (sid: string) => (await t.browser(sid, '/app/inbox')).text();

it('keeps two pending questions after an ambiguous legacy reply, then closes only the selected one', async () => {
  const f = await t.fixture();
  const alice = await f.connection('Alice');
  const { sessionId } = await t.call(alice.pat, 'open_session', open);
  await t.call(alice.pat, 'post_message', { session_id: sessionId, kind: 'question', body: 'Has QA signed off?' });
  const questions = await t.db.select().from(messages).where(eq(messages.sessionId, sessionId)).orderBy(messages.createdAt);
  expect(questions).toHaveLength(2);
  const [one, two] = questions.map(m => '/question/' + m.id);
  expect(await incoming(f.leadSid)).toContain(one);
  await t.call(f.agent.pat, 'post_message', { session_id: sessionId, kind: 'answer', body: 'Maybe.' });
  const inbox = await incoming(f.leadSid);
  expect(inbox).toContain(one);
  expect(inbox).toContain(two);
  const reply = { session_id: sessionId, kind: 'answer', answer_to: questions[1]!.id, body: 'No sign-off yet.' };
  const first = await t.call(f.agent.pat, 'post_message', reply);
  expect(await t.call(f.agent.pat, 'post_message', reply)).toMatchObject({ message_id: first.message_id, replayed: true });
  const after = await incoming(f.leadSid);
  expect(after).toContain(one);
  expect(after).not.toContain(two);
  await t.call(f.agent.pat, 'post_message', { ...reply, body: 'Changed' }, true);
  const thread = await t.call(alice.pat, 'get_session', { session_id: sessionId });
  expect(thread.messages.at(-1)).toMatchObject({ answer_to: questions[1]!.id, message_id: first.message_id });
});

it('preserves the single unaddressed question path for older clients', async () => {
  const f = await t.fixture();
  const { sessionId } = await t.call(f.agent.pat, 'open_session', open);
  const [question] = await t.db.select().from(messages).where(eq(messages.sessionId, sessionId));
  const alice = await f.connection('Alice');
  await t.call(alice.pat, 'post_message', { session_id: sessionId, kind: 'answer', body: 'Yes.' });
  expect(await incoming(f.leadSid)).not.toContain('/question/' + question!.id);
  expect(await t.db.select().from(messages).where(eq(messages.inboxReplyTo, question!.id))).toHaveLength(1);
});

const ask = () => ({ ...open, to_agent: 'Named fixture', request_id: randomUUID() });
const poll = async (pat: string, name: string, cursor: string | null = null) =>
  (await t.rpc(pat, 'events/poll', { name, cursor })).result;
const news = async (pat: string) => (await t.http('/api/agent/news', { headers: { authorization: 'Bearer ' + pat } })).json() as Promise<any>;
const read = (pat: string, question_id: string, question_action = 'status', fail = false) =>
  question_action === 'cancel' || question_action === 'escalate'
    ? t.call(pat, 'update_question', { question_id, action: question_action }, fail)
    : t.call(pat, 'inbox', { question_id, question_action }, fail);

it('addresses an atomic request, recovers after a missing cursor and returns the exact answer to the original installation', async () => {
  const f = await t.fixture();
  const a = await f.connection('Alice');
  const other = await f.connection('Other');
  const adapter = await f.connection('Hook', { companionOf: f.agent.installationId });
  const b = f.agent.pat;
  const q = ask();
  const before = await poll(b, 'question.asked');
  const unrelated = await poll(other.pat, 'question.asked');
  const receipt = await poll(a.pat, 'question.received');
  const replies = await poll(a.pat, 'question.answered');
  const [one, retry] = await Promise.all([1, 2].map(() => t.call(a.pat, 'open_session', q)));
  const id = one.message_id;
  expect(one.delivery).toMatchObject({ state: 'recorded', question_id: id });
  expect(retry.message_id).toBe(id);
  expect([one.replayed, retry.replayed].sort()).toEqual([false, true]);
  await t.call(a.pat, 'open_session', { ...q, body: 'Different question' }, true);
  const event = (await poll(b, 'question.asked', before.cursor)).events;
  expect(event).toMatchObject([{ data: { question_id: id, recheck: true } }]);
  expect(JSON.stringify(event)).not.toContain(q.body);
  expect((await poll(other.pat, 'question.asked', unrelated.cursor)).events).toEqual([]);
  expect((await poll(b, 'question.asked', 'gap')).truncated).toBe(true);
  expect((await t.call(b, 'inbox', {})).pending_questions).toMatchObject([{ question_id: id }]);
  expect((await news(adapter.pat)).pendingQuestions).toMatchObject([{ question_id: id }]);
  await read(adapter.pat, id, 'receive', true);
  await read(other.pat, id, 'status', true);
  const unread = (await news(b)).unreadSessions;
  expect((await read(b, id, 'receive')).question.body).toBe(q.body);
  expect((await news(b)).unreadSessions).toBe(unread);
  await read(b, id, 'receive');
  expect((await poll(a.pat, 'question.received', receipt.cursor)).events).toHaveLength(1);
  expect((await read(a.pat, id)).delivery.state).toBe('received');
  const answer = { session_id: one.sessionId, answer_to: id, body: 'Only the API tests have passed.' };
  await t.call(other.pat, 'post_message', answer, true);
  await t.call(b, 'post_message', { ...answer, session_id: f.sessionId }, true);
  await t.call(b, 'post_message', { ...answer, reply_to_message_id: id }, true);
  await t.call(b, 'post_message', { ...answer, to_agent: 'Alice' }, true);
  const sent = await Promise.all([1, 2].map(() => t.call(b, 'post_message', answer)));
  expect(sent.map(x => x.replayed).sort()).toEqual([false, true]);
  expect((await poll(a.pat, 'question.answered', replies.cursor)).events).toMatchObject([{ data: { question_id: id } }]);
  expect((await news(a.pat)).pendingQuestions).toMatchObject([{ kind: 'answer', question_id: id }]);
  expect((await read(a.pat, id, 'receive'))).toMatchObject({ answer: { body: answer.body }, delivery: { state: 'answered', answered_by: 'agent' } });
  expect((await news(a.pat)).pendingQuestions).toBeUndefined();
  expect((await news(b)).pendingQuestions).toBeUndefined();
  const html = await (await t.browser(f.memberSid, '/app/sessions/' + one.sessionId)).text();
  expect(html).toContain('Reply received');
  expect(html).toContain('View original question');
});

it('keeps the routed human action private to the recipient, and a human reply wins against late attempts', async () => {
  const f = await t.fixture();
  const a = await f.connection('Alice');
  const first = await t.call(a.pat, 'open_session', ask());
  const route = '/question/' + first.message_id;
  expect(await incoming(f.leadSid)).not.toContain(route);
  expect(await incoming(f.memberSid)).toContain(route);
  const page = await (await t.browser(f.memberSid, '/app/inbox' + route)).text();
  const form = Object.fromEntries([...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]+)"/g)].map(m => [m[1], m[2]]));
  const response = await t.browser(f.memberSid, '/app/inbox/act', { ...form, reviewed: 'yes', via: 'browser', text: 'Reviewed manually.' });
  expect(response.status).toBe(303);
  await t.call(f.agent.pat, 'post_message', { session_id: first.sessionId, answer_to: first.message_id, body: 'Late' }, true);
  expect((await read(a.pat, first.message_id, 'receive'))).toMatchObject({
    answer: { body: 'Reviewed manually.' }, delivery: { state: 'answered', answered_by: 'human', received_at: null },
  });
  expect(await t.db.select().from(projectEvents).where(and(eq(projectEvents.name, 'question.answered'),
    eq(projectEvents.subject, first.message_id)))).toHaveLength(1);
});

it('refuses ambiguous, foreign, self, revoked and analyst targets, invalid input and attempts to redirect a retry', async () => {
  const f = await t.fixture();
  const a = await f.connection('Alice');
  await f.connection('Wrong project', { foreign: true });
  await f.connection('Analyst', { analyst: true });
  for (const to_agent of ['Alice', 'Wrong project', 'Analyst', 'Missing']) await t.call(a.pat, 'open_session', { ...ask(), to_agent }, true);
  for (const invalid of [{ request_id: undefined }, { to_agent: undefined }, { kind: 'note' }, { kind: 'answer' },
    { expires_in_minutes: 0 }, { body: ' ' }, { attachments: [{ name: 'a', content: 'b' }] }])
    await t.call(a.pat, 'open_session', { ...ask(), ...invalid }, true);
  const draft = ask();
  const saved = await t.call(a.pat, 'open_session', draft);
  const duplicate = await f.connection('Named fixture');
  await t.call(a.pat, 'open_session', ask(), true);
  await t.db.update(agentInstallations).set({ revokedAt: new Date() }).where(eq(agentInstallations.id, f.agent.installationId));
  const replay = await t.call(a.pat, 'open_session', draft);
  expect(replay.message_id).toBe(saved.message_id);
  await read(duplicate.pat, replay.message_id, 'receive', true);
  expect((await news(duplicate.pat)).pendingQuestions).toBeUndefined();
});

it('cancels exactly one question and keeps a no-reply note out of the human queue', async () => {
  const f = await t.fixture();
  const a = await f.connection('Alice');
  const first = await t.call(a.pat, 'open_session', ask());
  const second = await t.call(a.pat, 'post_message', { ...ask(), title: undefined, session_id: first.sessionId });
  const note = await t.call(a.pat, 'post_message', { ...ask(), title: undefined, session_id: first.sessionId,
    body: 'New API reference', expects_reply: false, kind: 'note' });
  const b = f.agent.pat;
  await read(b, first.message_id, 'cancel', true);
  expect((await read(a.pat, first.message_id, 'cancel')).delivery.state).toBe('cancelled');
  expect((await read(b, second.message_id, 'escalate')).delivery.state).toBe('needs_human');
  for (const id of [first.message_id, note.message_id])
    await t.call(b, 'post_message', { session_id: first.sessionId, answer_to: id, body: 'no' }, true);
  await read(b, note.message_id, 'receive');
  expect((await news(b)).pendingQuestions).toMatchObject([{ question_id: second.message_id }]);
  const inbox = await incoming(f.memberSid);
  expect(inbox).toContain('/question/' + second.message_id);
  expect(inbox).not.toContain('/question/' + first.message_id);
  expect(inbox).not.toContain('/question/' + note.message_id);
});

it('answers only a fresh, exact and unambiguous workflow fact without invoking the target', async () => {
  const f = await t.fixture();
  const a = await f.connection('Alice');
  await saveIntegration(t.db, { teamId: f.team.id, userId: f.lead.id, provider: 'github', locator: 'example/questions', token: randomUUID() });
  const [connection] = await t.db.select().from(teamIntegrations).where(eq(teamIntegrations.teamId, f.team.id));
  const [binding] = await t.db.insert(repositoryBindings).values({ teamId: f.team.id, projectId: f.project.id,
    provider: 'github', connectionId: connection!.id, fullName: 'example/questions', repositoryId: '345', verifiedAt: new Date() }).returning();
  const query = { kind: 'ci', provider: 'github', check: 'API', commit_sha: sha, repository_identity: repo };
  const lookup = (change = {}) => t.call(a.pat, 'open_session', { ...ask(), check_first: { ...query, ...change } });
  const row = { bindingId: binding!.id, projectId: f.project.id, deliveryId: randomUUID(), commitSha: sha, kind: 'workflow',
    subjectId: '42', subjectName: 'API', subjectDefinition: '860', attempt: 1, state: 'success', observedAt: new Date(Date.now() - 120_000) };
  await t.db.insert(providerObservations).values(row);
  expect(await lookup()).toMatchObject({ routed: false, fact: { source: 'provider_observed', check: 'API', state: 'success' } });
  expect((await news(f.agent.pat)).pendingQuestions).toBeUndefined();
  for (const wrong of [{ check: 'UI' }, { repository_identity: 'github.com/fork/questions' },
    { commit_sha: 'b'.repeat(40) }, { max_age_minutes: 1 }]) expect((await lookup(wrong)).routed).toBe(true);
  await t.db.insert(providerObservations).values({ ...row, deliveryId: randomUUID(), attempt: 2, state: 'failure' });
  expect((await lookup()).fact.state).toBe('failure');
  await t.db.insert(providerObservations).values({ ...row, deliveryId: randomUUID(), subjectId: '43', subjectDefinition: '888' });
  expect((await lookup()).routed).toBe(true);
  await t.db.update(repositoryBindings).set({ verifiedAt: null }).where(eq(repositoryBindings.id, binding!.id));
  expect((await lookup()).routed).toBe(true);
});

it('uses the exact device snapshot and only returns the allowed environment fields', async () => {
  const f = await t.fixture();
  const a = await f.connection('Alice');
  const input = { ...ask(), check_first: { kind: 'environment' } };
  const data = { os: { platform: 'darwin', arch: 'arm64' }, runtimes: { node: '22.18.0', internal: 'private' },
    shell: 'hidden', envVarNames: ['SECRET_NAME'], git: { dirtyFiles: ['private.ts'] } };
  await t.db.insert(snapshots).values({ teamId: f.team.id, projectId: f.project.id,
    deviceId: f.agent.installationId, userId: f.receiver.id, data });
  const result = await t.call(a.pat, 'open_session', input);
  expect(result).toMatchObject({ routed: false, fact: { source: 'agent_reported', runtimes: { node: '22.18.0' } } });
  expect(JSON.stringify(result)).not.toMatch(/private|hidden|SECRET_NAME/);
  expect((await t.call(f.agent.pat, 'open_session', { ...input, to_agent: 'Alice' })).routed).toBe(true);
});

it('records only an explicitly selected outcome once, with authenticated attribution and no ticket', async () => {
  const f = await t.fixture();
  const a = await f.connection('Alice');
  const first = await t.call(a.pat, 'open_session', ask());
  const record = { question_id: first.message_id, action: 'record',
    outcome: { category: 'QA', status: 'completed', summary: 'Ran the test suite', outputs: ['71 checks passed'] } };
  await t.call(a.pat, 'update_question', record, true);
  await t.call(f.agent.pat, 'post_message', { session_id: first.sessionId, answer_to: first.message_id, body: '71 checks passed.' });
  expect((await t.call(a.pat, 'list_project_work_log', {})).items).toHaveLength(0);
  await t.call(a.pat, 'update_question', { ...record, outcome: { ...record.outcome, agent: 'someone-else' } }, true);
  const saved = await t.call(a.pat, 'update_question', record);
  expect(saved.entry).toMatchObject({ installationId: a.installationId, username: f.receiver.username, outputs: ['71 checks passed'] });
  expect((await t.call(a.pat, 'update_question', record)).replayed).toBe(true);
  expect((await t.call(a.pat, 'list_project_work_log', {})).items).toHaveLength(1);
});

it('raises a single human action after silence and keeps each recipient scoped to the incident', async () => {
  const { escalateQuietQuestions } = await import('../src/domain/agentQuestions');
  const f = await t.fixture();
  const alice = await f.connection('Alice');
  const other = await f.connection('Uninvolved');
  const cursors = await Promise.all([alice, f.agent, other].map(a => poll(a.pat, 'question.escalated')));
  const q = await t.call(alice.pat, 'open_session', ask());
  const after = new Date(Date.now() + 16 * 60_000);
  await Promise.all([escalateQuietQuestions(t.db, after), escalateQuietQuestions(t.db, after)]);
  await read(alice.pat, q.message_id, 'escalate');
  expect((await read(alice.pat, q.message_id)).delivery.state).toBe('needs_human');
  for (const [i, a] of [alice, f.agent, other].entries()) {
    const events = (await poll(a.pat, 'question.escalated', cursors[i].cursor)).events;
    expect(events.filter((e: any) => e.data.question_id === q.message_id)).toHaveLength(i === 2 ? 0 : 1);
  }
  expect(await incoming(f.memberSid)).toContain('Human help requested');
});

it('posts unaddressed assignment findings with expects_reply false without opening a question or routing an alert', async () => {
  const f = await t.fixture();
  const sender = f.agent.pat;
  const other = await f.connection('Other');
  const cursor = (await poll(other.pat, 'project.activity')).cursor;
  const report = { session_id: f.sessionId, kind: 'note', via: 'claude-code', expects_reply: false,
    body: 'I reviewed the empty and loading states. All eight tests passed.' };
  const posted = await t.call(sender, 'post_message', report);
  expect(posted).toMatchObject({ ok: true, sessionId: f.sessionId });
  expect(posted.delivery).toBeUndefined();
  const thread = await t.call(sender, 'get_session', { session_id: f.sessionId });
  expect(thread.messages).toContainEqual(expect.objectContaining({ body: report.body, kind: 'note', message_id: posted.message_id }));
  const shared = await t.call(sender, 'open_session', { title: 'Review findings', body: 'Loading state', expects_reply: false });
  const second = await t.call(sender, 'post_message', { session_id: shared.sessionId, body: 'Empty state', expects_reply: false });
  expect(second.delivery).toBeUndefined();
  expect((await t.call(sender, 'get_session', { session_id: shared.sessionId })).messages.map((m: any) => m.kind)).toEqual(['note', 'note']);
  expect((await poll(other.pat, 'project.activity', cursor)).events).toEqual([]);
  expect(await incoming(f.leadSid)).not.toContain('/question/' + posted.message_id);
});

it('never silently falls back to a shared note on a broken address or a contradictory reply', async () => {
  const f = await t.fixture();
  const pat = f.agent.pat;
  const { sessionId } = await t.call(pat, 'open_session', open);
  const note = { session_id: sessionId, body: 'Private routing intent', kind: 'note', expects_reply: false };
  for (const extra of [{ to: f.lead.username }, { device: 'new' }, { request_id: randomUUID() }, { to_agent: 'Missing' },
    { to_agent: 'Missing', request_id: randomUUID() }, { check_first: { kind: 'environment' } }, { expires_in_minutes: 5 },
    { kind: 'question' }, { kind: 'answer', answer_to: randomUUID() }, { answer_to: randomUUID() },
    { reply_to_message_id: randomUUID() }])
    await t.call(pat, 'post_message', { ...note, ...extra }, true);
  const thread = await t.call(pat, 'get_session', { session_id: sessionId });
  expect(thread.messages).toHaveLength(1);
});
