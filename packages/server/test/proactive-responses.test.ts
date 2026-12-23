import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { supportedAnswerValues, type KnowledgeDraftInput } from '@bridge/shared';
import { agentQuestions, knowledgeItems, knowledgeReadGrants, knowledgeVersions, messages, responseAttempts,
  responsePolicies, tokens, workItems } from '../src/db/schema';
import { proposeKnowledge, publishKnowledge } from '../src/domain/knowledge';
import { respond, responseCommand } from '../src/domain/responder';
import { agentPrincipal } from '../src/domain/workTypes';
import { withSecurityHooks, withSecurityPrincipal } from '../src/lib/securityHooks';
import type { QuestionFixture } from './fixtures/workQuestions';
import { changePeerReview } from '../src/domain/peerReviews';
import { readEvidence } from '../src/domain/workEvidence';
import * as responder from '../../cli/src/responder';
import { reviewPatch } from '../../cli/src/verify';
import { coordination, repo } from './fixtures/coordination';

const t = coordination();
const policy = { questions: 'yes', reviews: 'yes', environment: 'yes', operation: 'enable', confirm: 'yes', mode: 'cost',
  perHour: '5', perDay: '10', attemptCents: '25', dailyCents: '50', revision: 'new' };
async function setup(client?: string, server = t) {
  const f = await server.fixture(client);
  const a = await f.connection('Asker');
  const path = '/app/teams/' + f.team.slug + '/projects/' + f.project.slug + '/governance';
  const save = (subject: string, input: Record<string, string> = {}, sid = subject === 'project' ? f.leadSid : f.memberSid) =>
    server.browser(sid, path + '/responses', { ...policy, subject, projectId: f.project.id, ...input });
  const ask = async (extra = {}) => (await server.call(a.pat, 'open_session', {
    title: 'A shared issue', body: 'What is the current status?', to_agent: 'Named fixture', request_id: randomUUID(), ...extra,
  })).message_id as string;
  const b = f.agent.pat;
  async function activate(extra = {}) {
    expect((await save('project', extra)).status).toBe(303);
    expect((await save(f.agent.installationId, extra)).status).toBe(303);
  }
  return { f, a, b, ask, save, activate, path };
}
async function api(pat: string, data: unknown, status = 200) {
  const response = await t.http('/api/agent/responses', { method: 'POST', body: JSON.stringify(data),
    headers: { authorization: 'Bearer ' + pat, 'content-type': 'application/json' } });
  const body = await response.text();
  expect(response.status, body.slice(0, 150)).toBe(status);
  return JSON.parse(body);
}
const reserve = (subject_id: string, runtime = 'claude-code', kind = 'questions') =>
  ({ action: 'reserve', kind, subject_id, runtime });
const proof = (ticket: any) => ({ attempt_id: ticket.attempt_id, lease: ticket.lease });
const finish = (ticket: any, answer = 'The deployment needs your approval.') => ({ ...proof(ticket), action: 'finish',
  result: { kind: 'questions', answer }, cost_cents: 12, tokens: 800 });

it('requires two human grants, excludes pre-consent requests and allows exactly one reservation for competing consumers', async () => {
  const { f, a, b, ask, activate, save, path } = await setup();
  const device = f.agent.installationId;
  const initial = await t.browser(f.memberSid, path);
  expect(await initial.text()).toContain('Automatic responses');
  expect((await save('project', {}, f.memberSid)).status).toBe(409);
  expect((await save(device, {}, f.leadSid)).status).toBe(409);
  expect((await save('project', { confirm: 'no' })).status).toBe(409);
  expect((await save(device, { dailyCents: '10' })).status).toBe(409);
  const prior = await ask();
  await api(b, reserve(prior), 409);
  await activate();
  await api(b, reserve(prior), 409);
  expect((await save(device)).status).toBe(409);
  const id = await ask();
  await api(a.pat, reserve(id), 409);
  const race = await Promise.all([1, 2].map(() => t.http('/api/agent/responses', { method: 'POST',
    headers: { authorization: 'Bearer ' + b, 'content-type': 'application/json' }, body: JSON.stringify(reserve(id)) })));
  expect(race.map(r => r.status).sort()).toEqual([200, 409]);
  const ticket = await race.find(r => r.status === 200)!.json() as any;
  expect(ticket).toMatchObject({ max_turns: 1, reserved_cents: 25, packet: { question: 'What is the current status?' } });
  expect(Object.keys(ticket.packet)).toEqual(['question']);
  const [attempt] = await t.db.select().from(responseAttempts).where(eq(responseAttempts.id, ticket.attempt_id));
  expect(JSON.stringify(attempt)).not.toContain(ticket.lease);
  await api(b, { ...proof(ticket), action: 'check' });
  await api(a.pat, finish(ticket), 409);
  await api(b, { ...finish(ticket), lease: 'a'.repeat(64) }, 409);
  expect((await api(b, finish(ticket))).replayed).toBe(false);
  expect((await api(b, finish(ticket))).replayed).toBe(true);
  await api(b, finish(ticket, 'Different result'), 409);
  expect((await t.call(a.pat, 'inbox', { question_id: id })).delivery).toMatchObject({
    state: 'answered', answered_by: 'responder', auto_reply_depth: 1 });
  expect(await t.db.select().from(messages).where(eq(messages.inboxReplyTo, id))).toHaveLength(1);
  const html = await (await t.browser(f.leadSid, path)).text();
  expect(html).toContain('800 tokens reported');
  expect(html).not.toContain(ticket.lease);
});

it('escalates a placeholder from an older listener without publishing or allowing another model turn', async () => {
  const { a, b, ask, activate } = await setup();
  await activate();
  const id = await ask();
  const ticket = await api(b, reserve(id));
  const command = finish(ticket, '...');
  expect(await api(b, command)).toMatchObject({ ok: true, replayed: false });
  expect(await api(b, command)).toMatchObject({ ok: true, replayed: true });
  await api(b, finish(ticket, 'Changed answer'), 409);
  await api(b, reserve(id), 409);
  const receipt = await t.call(a.pat, 'inbox', { question_id: id });
  expect(receipt.delivery).toMatchObject({ state: 'needs_human', answered_by: null, auto_reply_depth: 0 });
  expect(receipt.answer).toBeFalsy();
  expect(await t.db.select().from(messages).where(eq(messages.inboxReplyTo, id))).toHaveLength(0);
  const [attempt] = await t.db.select().from(responseAttempts).where(eq(responseAttempts.id, ticket.attempt_id));
  expect(attempt).toMatchObject({ state: 'needs_human', reportedTokens: 800, reportedCents: 12 });
});

it.each(['disable', 'cancel', 'human', 'sender_revoked', 'expired', 'escalate'])('rejects a late reply after %s', async how => {
  const { f, a, b, ask, save, activate } = await setup();
  await activate();
  const id = await ask();
  const ticket = await api(b, reserve(id));
  if (how === 'disable') {
    const [row] = await t.db.select().from(responsePolicies).where(and(eq(responsePolicies.projectId, f.project.id), eq(responsePolicies.subject, 'project')));
    expect((await save('project', { operation: 'disable', revision: row!.revision })).status).toBe(303);
  } else if (how === 'cancel' || how === 'escalate') {
    await t.call(a.pat, 'update_question', { question_id: id, action: how });
  } else if (how === 'sender_revoked') {
    await t.db.update(tokens).set({ revokedAt: new Date() }).where(eq(tokens.id, a.tokenId));
  } else if (how === 'human') {
    const page = await (await t.browser(f.memberSid, '/app/inbox/question/' + id)).text();
    const form = Object.fromEntries([...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]+)"/g)].map(m => [m[1], m[2]]));
    const response = await t.browser(f.memberSid, '/app/inbox/act', { ...form, reviewed: 'yes', via: 'browser', text: 'Human decision.' });
    expect(response.status).toBe(303);
  } else {
    await t.db.update(responseAttempts).set({ expiresAt: new Date(0) }).where(eq(responseAttempts.id, ticket.attempt_id));
  }
  await api(b, { ...proof(ticket), action: 'check' }, 409);
  await api(b, finish(ticket), 409);
  await api(b, reserve(id), 409);
  const result = await t.db.select().from(agentQuestions).where(eq(agentQuestions.id, id));
  expect(result[0]?.answeredBy).toBe(how === 'human' ? 'human' : null);
});

it('retains failed and missing costs, enforces the smaller budget before launching and never retries an uncertain call', async () => {
  const { f, b, ask, save } = await setup();
  await save('project');
  await save(f.agent.installationId, { dailyCents: '25' });
  const id = await ask();
  const ticket = await api(b, reserve(id));
  await api(b, { ...proof(ticket), action: 'finish', result: { kind: 'needs_human' } });
  await api(b, reserve(id), 409);
  expect((await api(b, reserve(await ask()), 409)).error).toContain('allowance');
  expect((await t.call(b, 'inbox', { question_id: id })).delivery.state).toBe('needs_human');
});

it('requires explicit call-only limits on both sides for a runtime without a dollar limit', async () => {
  const limited = await setup('codex');
  await limited.activate();
  await api(limited.b, reserve(await limited.ask(), 'codex'), 409);
  const calls = await setup('codex');
  await calls.activate({ mode: 'calls', perHour: '1' });
  const id = await calls.ask();
  await api(calls.b, reserve(id, 'claude-code'), 409);
  expect((await api(calls.b, reserve(id, 'codex'))).reserved_cents).toBeNull();
  await api(calls.b, reserve(await calls.ask(), 'codex'), 409);
});

it('separates the local, fixed-field runtime response from model results', async () => {
  const { b, a, ask, activate } = await setup();
  await activate();
  const id = await ask({ check_first: { kind: 'environment' } });
  await api(b, reserve(id), 409);
  const ticket = await api(b, reserve(id, 'local', 'environment'));
  expect(ticket.packet).toEqual({ fields: ['platform', 'arch', 'node'] });
  await api(b, finish(ticket), 409);
  const machine = { platform: 'linux', arch: 'x64', node: '22.18.0' };
  const result = { action: 'finish', ...proof(ticket), result: { kind: 'environment', machine } };
  await api(b, { ...result, result: { ...result.result, machine: { ...machine, env: 'hidden' } } }, 400);
  await api(b, result);
  expect((await t.call(a.pat, 'inbox', { question_id: id })).answer.body).toContain('Node 22.18.0');
});

import { runBridge, type BridgeOptions } from '../../cli/src/bridge';
import { agentInstallations } from '../src/db/schema';

const bridge = (token: string, options: Partial<BridgeOptions> = {}, server = t) => runBridge({
  root: process.cwd(), git: () => ({ worktreeClean: true }), signal: AbortSignal.timeout(20_000), once: true,
  emit: () => {}, status: () => {}, connect: async () => ({ server: server.url, token }), ...options,
});

const subjectQuestion = 'UI tasarımının ana kaynağı hangi uygulamada ve güncel tasarım referansı ne?';
const design = 'Tasarımın ana kaynağı Canva. Güncel tasarım referansı UI-631782.';
const scoped = { workContext: 'yes', knowledgeContext: 'yes', mode: 'calls' };
const contextual = (id: string) => ({ ...reserve(id), question_context: true });
const report = (pat: string, summary: string, more = {}) => t.call(pat, 'log_project_work', {
  request_id: randomUUID(), summary, status: 'completed', category: 'Design', ...more,
});

async function publication(f: QuestionFixture, body: string, options: Partial<KnowledgeDraftInput> = {}, draftOnly = false) {
  const team = f.team.slug;
  const proposal = await proposeKnowledge(t.db, f.lead.id, {
    team, stableKey: randomUUID(), kind: 'reference', title: 'Reference', body, source: { type: 'native' },
    audience: { type: 'selected_projects', projects: [f.project.slug] }, ...options,
  });
  if ('error' in proposal) throw Error(proposal.error);
  const { itemId, versionId, expectedCurrentVersionId, hash } = proposal.draft;
  if (draftOnly) return { itemId, versionId };
  const published = await publishKnowledge(t.db, f.lead.id, {
    team, itemId, draftVersionId: versionId, expectedCurrentVersionId, expectedHash: hash,
  });
  if ('error' in published) throw Error(published.error);
  return published.published;
}

it('needs explicit, matching source permissions at project, connection and local bridge', async () => {
  const { f, b, ask, save, path } = await setup();
  const device = f.agent.installationId;
  expect((await save('project', { ...scoped, questions: '' })).status).toBe(409);
  expect((await save('project', { mode: 'calls', knowledgeContext: 'yes' })).status).toBe(303);
  expect((await save(device, { mode: 'calls', workContext: 'yes' })).status).toBe(303);
  await report(b, design);
  await publication(f, design);
  const question = () => ask({ body: subjectQuestion });
  expect((await api(b, contextual(await question()))).packet).toEqual({ question: subjectQuestion });
  const [row] = await t.db.select().from(responsePolicies).where(and(
    eq(responsePolicies.projectId, f.project.id), eq(responsePolicies.subject, device)));
  expect((await save(device, { ...scoped, revision: row!.revision })).status).toBe(303);
  expect((await api(b, reserve(await question()))).packet).toEqual({ question: subjectQuestion });
  const allowed = await api(b, contextual(await question()));
  expect(allowed.packet.context).toEqual([{ kind: 'knowledge', text: design }]);
  expect(await (await t.browser(f.memberSid, path)).text()).toContain('--questions --question-context');
  await api(b, { ...contextual(await question()), kind: 'environment', runtime: 'local' }, 409);
  await api(b, { ...contextual(await question()), project_id: f.otherProject.id }, 400);
});

it('filters before selecting current reports and published Knowledge, including for a direct grantee', async () => {
  const { f, b, ask, activate } = await setup();
  await activate(scoped);
  const hidden = 'Tasarımın ana kaynağı Hidden. Güncel tasarım referansı UI-999999.';
  const previous = (await report(b, hidden)).entry;
  await report(b, 'Delivery recorded.', { log_id: previous.logId, expected_revision: previous.revision,
    decisions: [design], outputs: ['Unrelated measurement 456'], link: 'https://example.com/omitted' });
  const other = await f.connection('Foreign', { foreign: true });
  await report(other.pat, hidden);
  await report(b, 'Tasarımın ana kaynağı https://example.com/private');
  await report(b, 'Tasarımın ana kaynağı password=example');
  await publication(f, hidden, {}, true);
  await publication(f, hidden, { audience: { type: 'workspace_members' } });
  await publication(f, hidden, { audience: { type: 'selected_projects', projects: [f.otherProject.slug] } });
  const expired = await publication(f, hidden);
  await t.db.update(knowledgeVersions).set({ validUntil: new Date(0) }).where(eq(knowledgeVersions.id, expired.versionId));
  const archived = await publication(f, hidden);
  await t.db.update(knowledgeItems).set({ state: 'archived' }).where(eq(knowledgeItems.id, archived.itemId));
  const restricted = await publication(f, hidden);
  await t.db.update(knowledgeItems).set({ restrictedAt: new Date() }).where(eq(knowledgeItems.id, restricted.itemId));
  await t.db.insert(knowledgeReadGrants).values({ teamId: f.team.id, itemId: restricted.itemId, userId: f.receiver.id });
  const published = 'Tasarımın ana kaynağı Canva. Güncel tasarım referansı UI-631782. Published.';
  await publication(f, 'Unrelated section\n' + published + '\nSomething else.');
  const ticket = await api(b, contextual(await ask({ body: subjectQuestion })));
  expect(ticket.packet).toEqual({ question: subjectQuestion,
    context: [{ kind: 'work_log', text: design }, { kind: 'knowledge', text: published }] });
  const [attempt] = await t.db.select().from(responseAttempts).where(eq(responseAttempts.id, ticket.attempt_id));
  expect(attempt!.withContext).toBe(true);
  expect(JSON.stringify(attempt)).not.toMatch(/Canva|Hidden|UI-631782/);
  await api(b, finish(ticket), 409);
  await api(b, { ...finish(ticket), result: { kind: 'questions', answer: 'Canva', reference: 2 } }, 409);
  await api(b, { ...finish(ticket), result: { kind: 'questions', answer: 'Canva UI-999999', reference: 0 } }, 409);
  await api(b, { ...finish(ticket), result: { kind: 'questions', answer: 'Canva', reference: 1 } }, 409);
  const valid = { ...finish(ticket), result: { kind: 'questions', answer: 'Canva UI-631782', reference: 1 } };
  expect(await api(b, valid)).toMatchObject({ replayed: false });
  expect(await api(b, valid)).toMatchObject({ replayed: true });
  expect((await api(b, contextual(await ask({ body: 'Where is the cafeteria?' })))).packet.context).toBeUndefined();
});

it('honors source-specific tool denials and rechecks them before allowing an answer', async () => {
  const { f, b, a, ask, activate } = await setup();
  await activate(scoped);
  await report(b, design);
  await publication(f, design.replace('Canva', 'Canva online'));
  const id = await ask({ body: subjectQuestion });
  const actor = agentPrincipal(f.receiver.id, f.agent.grant);
  const run = (cmd: unknown, blocked: string[]) => withSecurityHooks({
    authorize: async (_db, _, op, args) => op === 'tool' && blocked.includes(String(args?.tool)) ? 'denied' : null,
  }, () => withSecurityPrincipal({ userId: f.receiver.id, tokenId: f.agent.tokenId, path: '/api/agent/responses', method: 'POST' },
    () => respond(t.db, actor, responseCommand.parse(cmd))));
  expect(await run(contextual(id), ['post_message'])).toHaveProperty('error');
  const ticket = await run(contextual(id), ['get_knowledge_context']);
  expect(ticket).toMatchObject({ packet: { context: [{ kind: 'work_log', text: design }] } });
  expect(await run({ ...proof(ticket), action: 'check' }, ['get_knowledge_context', 'list_project_work_log'])).toHaveProperty('error');
  expect((await t.call(a.pat, 'inbox', { question_id: id })).delivery.state).toBe('needs_human');
});

it('leaves an attached fact block alone and escalates conflicting codes before spending a model call', async () => {
  const { f, b, a, ask, activate } = await setup();
  await activate(scoped);
  await report(b, design);
  await publication(f, design.replace('631782', '999999'), { title: 'Tasarım' });
  const question = subjectQuestion + '\n' + design;
  expect((await api(b, contextual(await ask({ body: question })))).packet).toEqual({ question });
  const id = await ask({ body: subjectQuestion });
  await api(b, contextual(id), 409);
  expect(await t.db.select().from(responseAttempts).where(eq(responseAttempts.subjectId, id))).toHaveLength(0);
  const receipt = await t.call(a.pat, 'inbox', { question_id: id });
  expect(receipt.delivery.state).toBe('needs_human');
  expect(receipt.answer).toBeFalsy();
});

it('uses the current Knowledge revision and only matching complete lines of a long document', async () => {
  const { f, b, ask, activate } = await setup();
  await activate(scoped);
  const stableKey = 'reference';
  await publication(f, design.replace('631782', '999999'), { stableKey });
  await publication(f, 'Unrelated words. '.repeat(80) + design, { stableKey });
  const ticket = await api(b, contextual(await ask({ body: subjectQuestion })));
  expect(ticket.packet.context).toEqual([{ kind: 'knowledge', text: design }]);
});

it('returns bounded, relevant snippets and uses exact Work keys without the contract or evidence', async () => {
  const { f, b, ask, activate } = await setup();
  await activate(scoped);
  for (let i = 0; i < 6; i++) await report(b, 'Square rendering ' + i + ' ' + 's'.repeat(230));
  const context = (await api(b, contextual(await ask({ body: 'Is square rendering working?' })))).packet.context;
  expect(context).toHaveLength(3);
  for (const ref of context) expect(ref.text.length).toBeLessThanOrEqual(480);
  const [card] = await t.db.select().from(workItems).where(eq(workItems.id, f.workId));
  const key = card!.displayKey;
  const lookup = (key: string) => ask({ body: 'What is the state of ' + key + '?' });
  expect((await api(b, contextual(await lookup(key)))).packet.context)
    .toEqual([{ kind: 'work', text: 'Scoped Work question ' + key + ' (' + card!.state + ').' }]);
  expect((await api(b, contextual(await lookup(key + '2')))).packet.context).toBeUndefined();
});

it.each(['report', 'publication', 'restriction', 'permission'])('invalidates an in-flight answer after a change to %s', async how => {
  const { f, b, a, ask, activate, save } = await setup();
  await activate(scoped);
  const stableKey = 'design-reference';
  const item = how === 'report' ? null : await publication(f, design, { stableKey });
  const entry = !item ? (await report(b, design)).entry : null;
  const id = await ask({ body: subjectQuestion });
  const ticket = await api(b, contextual(id));
  expect(ticket.packet.context).toHaveLength(1);
  const check = { action: 'check', ...proof(ticket) };
  await api(b, check);
  if (entry) await report(b, 'No longer applicable.', { log_id: entry.logId, expected_revision: 1 });
  else if (how === 'publication') await publication(f, design + ' Updated.', { stableKey });
  else if (how === 'restriction') await t.db.update(knowledgeItems).set({ restrictedAt: new Date() })
    .where(eq(knowledgeItems.id, item!.itemId));
  else {
    const [policy] = await t.db.select().from(responsePolicies).where(and(
      eq(responsePolicies.projectId, f.project.id), eq(responsePolicies.subject, 'project')));
    expect((await save('project', { mode: 'calls', revision: policy!.revision })).status).toBe(303);
  }
  const answer = { ...finish(ticket), result: { kind: 'questions', answer: 'Canva UI-631782', reference: 0 } };
  if (how === 'restriction') await api(b, check, 409);
  await api(b, answer, 409);
  await api(b, check, 409);
  await api(b, contextual(id), 409);
  expect((await t.call(a.pat, 'inbox', { question_id: id })).delivery.state).toBe('needs_human');
  expect(await t.db.select().from(messages).where(eq(messages.inboxReplyTo, id))).toHaveLength(0);
});

it('requires a uniquely labelled reference when asked, without demanding unrelated card or version numbers', () => {
  const title = design + ' WORK-10 (ready).';
  expect(supportedAnswerValues(subjectQuestion, 'Canva WORK-10', title)).toBe(false);
  expect(supportedAnswerValues(subjectQuestion, 'Canva UI-631782', title)).toBe(true);
  expect(supportedAnswerValues('Hangi uygulama?', 'Canva', title)).toBe(true);
  expect(supportedAnswerValues('What is the reference?', 'Canva', 'The reference is UI-631782.')).toBe(false);
  expect(supportedAnswerValues('What is the code?', '71', 'Code: 71 on version 2.')).toBe(true);
  expect(supportedAnswerValues('Which app uses code UI-631782?', 'Canva', title)).toBe(true);
});

it.each(['work_log', 'knowledge', 'question', 'partial', 'wrong-code', 'missing-code', 'unavailable'])(
  'checks a single bounded bridge turn against its quoted reference (%s)', async scenario => {
    const { f, a, b, ask, activate } = await setup('codex');
    await activate(scoped);
    const knowledge = scenario === 'knowledge';
    if (knowledge) await publication(f, design);
    else await report(b, design);
    const id = await ask({ body: subjectQuestion });
    const text = JSON.stringify(scenario === 'unavailable' ? { kind: 'needs_human' } : {
      answer: scenario === 'wrong-code' ? 'Canva UI-621782' : scenario === 'missing-code' ? 'Canva' : 'Canva UI-631782',
      source: scenario === 'question' ? subjectQuestion : scenario === 'partial' ? 'Canva' : design,
    });
    const runner = vi.spyOn(responder, 'runResponder').mockResolvedValue({ text, tokens: 51 });
    try {
      const run = () => bridge(b, { questions: true, questionContext: true, responder: { runtime: 'codex',
        executable: 'local-fixture', model: 'fixture', key: 'unused' } });
      await run();
      await run();
      expect(runner).toHaveBeenCalledTimes(1);
      const prompt = runner.mock.calls[0]![2];
      expect(JSON.parse(prompt.split('Data follows.\n')[1]!)).toEqual({
        question: subjectQuestion, context: [{ kind: knowledge ? 'knowledge' : 'work_log', text: design }],
      });
      const receipt = await t.call(a.pat, 'inbox', { question_id: id });
      const supported = ['work_log', 'knowledge'].includes(scenario);
      expect(receipt.delivery.state).toBe(supported ? 'answered' : 'needs_human');
      if (supported) {
        expect(receipt.delivery).toMatchObject({ answered_by: 'responder', auto_reply_depth: 1 });
        expect(receipt.answer.body).toBe('Canva UI-631782\n\nSource · ' + (knowledge ? 'Knowledge (published)' : 'Work log (agent report)'));
      } else expect(receipt.answer).toBeFalsy();
    } finally { runner.mockRestore(); }
  });

const facts = '79 tests ran, 8 failed and the rest passed.';
it.each([
  { answer: 71, source: facts, expected: '71' },
  { answer: '71 passed.', source: '8 failed', expected: '71 passed.' },
  { answer: '...', source: facts, expected: null },
  { answer: ' … \u200b', source: facts, expected: null },
  { answer: '71', source: 'unrelated report', expected: null },
  { answer: '71', source: undefined, expected: null },
  { answer: '71', source: '...', expected: null },
  { answer: '71', source: 'How many passed?', expected: null },
  { answer: 'How many passed?\n' + facts, source: facts, expected: null },
  { answer: 9007199254740992, source: facts, expected: null },
  { answer: 0, source: facts, raw: '71.00000000000000001', expected: null },
  { answer: false, source: facts, expected: null },
])('checks the answer and its local source before sending $answer (source $source)', async ({ answer, source, expected, raw }) => {
  const { a, b, ask, activate } = await setup('codex');
  await activate({ mode: 'calls' });
  const id = await ask({ body: 'How many passed?\n' + facts });
  const text = raw ? `{"kind":"questions","answer":${raw},"source":${JSON.stringify(source)}}`
    : JSON.stringify({ kind: 'questions', answer, source });
  const runner = vi.spyOn(responder, 'runResponder').mockResolvedValue({ text, tokens: 37 });
  try {
    const run = () => bridge(b, { questions: true, responder: { runtime: 'codex',
      executable: 'local-fixture', model: 'fixture', key: 'unused' } });
    await run();
    await run();
    expect(runner).toHaveBeenCalledTimes(1);
    const receipt = await t.call(a.pat, 'inbox', { question_id: id });
    expect(receipt.delivery.state).toBe(expected ? 'answered' : 'needs_human');
    expect(receipt.answer?.body ?? null).toBe(expected);
    const [attempt] = await t.db.select().from(responseAttempts).where(eq(responseAttempts.subjectId, id));
    expect(attempt).toMatchObject({ state: expected ? 'completed' : 'needs_human', reportedTokens: 37 });
  } finally { runner.mockRestore(); }
});

it('recovers pending questions without starting a model or marking a message received', async () => {
  const { f, b, ask, activate } = await setup();
  await activate();
  const id = await ask();
  const lines: string[] = [];
  await bridge(b, { emit: (_, line) => lines.push(line) });
  expect(lines.filter(s => s.includes(id))).toHaveLength(1);
  expect(lines.join(' ')).not.toContain('current status');
  const [row] = await t.db.select().from(agentQuestions).where(eq(agentQuestions.id, id));
  expect(row!.receivedAt).toBeNull();
  expect(row!.attemptId).toBeNull();
  const adapter = await f.connection('Adapter', { companionOf: f.agent.installationId });
  await bridge(adapter.pat, { emit: (_, line) => lines.push(line) });
  expect(lines.filter(s => s.includes(id))).toHaveLength(2);
  await expect(bridge(adapter.pat, { shareRuntime: true })).rejects.toThrow('project connection');
});

it('two bridges racing to measure the runtime use one reservation and one answer', async () => {
  const { a, b, ask, activate } = await setup();
  await activate();
  const id = await ask({ check_first: { kind: 'environment' } });
  const run = () => bridge(b, { shareRuntime: true });
  await Promise.all([run(), run()]);
  const status = await t.call(a.pat, 'inbox', { question_id: id });
  expect(status.delivery).toMatchObject({ state: 'answered', answered_by: 'responder', auto_reply_depth: 1 });
  expect(status.answer.body).toContain('Node ' + process.versions.node);
  expect(await t.db.select().from(messages).where(eq(messages.inboxReplyTo, id))).toHaveLength(1);
  expect(await t.db.select().from(responseAttempts).where(eq(responseAttempts.subjectId, id))).toHaveLength(1);
});

it('receives a push and answers a new measurement while the sender does not type another prompt', async () => {
  const { a, b, ask, activate } = await setup();
  await activate();
  const stop = new AbortController();
  let ready = false;
  const lines: string[] = [];
  const listener = bridge(b, { shareRuntime: true, once: false, signal: stop.signal,
    emit: (_, line) => lines.push(line), status: s => { if (s.startsWith('Connected')) ready = true; } });
  try {
    await expect.poll(() => ready, { timeout: 4000 }).toBe(true);
    const id = await ask({ check_first: { kind: 'environment' } });
    await expect.poll(async () => (await t.call(a.pat, 'inbox', { question_id: id })).delivery.state,
      { timeout: 8000 }).toBe('answered');
    expect(lines.filter(s => s.includes('question.asked') && s.includes(id))).toHaveLength(1);
  } finally { stop.abort(); await listener; }
});

for (const runtime of ['codex', 'claude-code'] as const) {
  const executable = process.env[runtime === 'codex' ? 'STMA_TEST_RESPONSE_CODEX' : 'STMA_TEST_RESPONSE_CLAUDE'];
  it.runIf(executable)('completes one end-to-end question using the installed ' + runtime + ' and a local simulated provider', async () => {
    const { f, a, b, ask, activate } = await setup(runtime);
    await t.db.update(tokens).set({ userId: f.lead.id }).where(eq(tokens.id, a.tokenId));
    await t.db.update(agentInstallations).set({ userId: f.lead.id, clientType: runtime === 'codex' ? 'claude-code' : 'codex' })
      .where(eq(agentInstallations.id, a.installationId));
    await activate(runtime === 'codex' ? { mode: 'calls' } : {});
    const id = await ask({ body: 'What is the current status?\nSynthetic fixture completed.' });
    let calls = 0;
    const run = () => bridge(b, { questions: true,
      responder: { runtime, executable: executable!, model: runtime === 'codex' ? 'gpt-5.4-mini' : 'claude-sonnet-4-6', key: 'unused' },
      complete: async input => {
        calls++;
        expect(input.prompt).toContain('current status');
        expect(input.prompt).not.toContain(b);
        return { text: '{"kind":"questions","answer":"Synthetic fixture completed.","source":"Synthetic fixture completed."}', inputTokens: 42, outputTokens: 18 };
      } });
    await Promise.all([run(), run()]);
    await run();
    expect(calls).toBe(1);
    const receipt = await t.call(a.pat, 'inbox', { question_id: id, question_action: 'receive' });
    expect(receipt.answer.body).toBe('Synthetic fixture completed.');
    expect(receipt.delivery.answer_received_at).toBeTruthy();
    const [attempt] = await t.db.select().from(responseAttempts).where(eq(responseAttempts.subjectId, id));
    expect(attempt).toMatchObject({ state: 'completed', reportedTokens: 60 });
    expect(await t.db.select().from(agentQuestions).where(eq(agentQuestions.sessionId, receipt.delivery.session_id))).toHaveLength(1);
  });
}

function comparison() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'stma-review-')));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Reviewer', '-c', 'user.email=reviewer@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=', ...args], { cwd: root, encoding: 'utf8' }).trim();
  const remote = 'https://' + repo + '.git';
  const file = 'src/cart.ts';
  const commit = (content: string) => {
    writeFileSync(path.join(root, file), content + '\n');
    git('add', '--', file);
    git('commit', '-qm', 'Synthetic review');
    return git('rev-parse', 'HEAD');
  };
  mkdirSync(path.join(root, 'src'));
  git('init', '-q');
  git('remote', 'add', 'origin', remote);
  const base = commit('export const count = (cart) => cart.length;');
  const head = commit('export const count = (cart) => cart?.length;');
  return { root, remote, file, commit, base, head, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

it('review reads only the complete local commit pair and excludes unknown paths, credentials, wrong heads and dirty copies', () => {
  const c = comparison();
  try {
    const input = { repository_identity: repo, commit_sha: c.head, reported_comparison: { base_sha: c.base, changed_files: 1 } };
    const patch = () => reviewPatch(c.root, c.remote, input, [c.file]);
    expect(patch()).toContain('cart?.length');
    expect(() => reviewPatch(c.root, c.remote, input, ['src/other.ts'])).toThrow();
    expect(() => reviewPatch(c.root, 'https://example.invalid/other', input, [c.file])).toThrow();
    expect(() => reviewPatch(c.root, c.remote, { ...input, commit_sha: c.base }, [c.file])).toThrow();
    const secrets = c.commit('export const password = "fixture";');
    expect(() => reviewPatch(c.root, c.remote, { ...input, commit_sha: secrets }, [c.file])).toThrow();
    expect(patch).toThrow();
    const dirtyBase = c.commit('export const count = () => 0;');
    const dirtyHead = c.commit('export const count = () => 1;');
    writeFileSync(path.join(c.root, c.file), 'unpublished changes');
    expect(() => reviewPatch(c.root, c.remote, { ...input, commit_sha: dirtyHead,
      reported_comparison: { base_sha: dirtyBase, changed_files: 1 } }, [c.file])).toThrow();
  } finally { c.cleanup(); }
});

async function peerFixture(head: string, base: string) {
  const f = await t.fixture();
  const run = await t.start(f);
  const submit = await t.submission(f, run);
  const code = submit.artifacts[0]!;
  code.commit_sha = head;
  code.integrity.head_sha = head;
  code.integrity.base_sha = base;
  submit.evidence[0]!.source_version = head;
  await t.call(f.agent.pat, 'submit_work', submit);
  const reviewer = await f.connection('Independent reviewer');
  await t.db.update(tokens).set({ userId: f.lead.id }).where(eq(tokens.id, reviewer.tokenId));
  await t.db.update(agentInstallations).set({ userId: f.lead.id, clientType: 'codex' })
    .where(eq(agentInstallations.id, reviewer.installationId));
  const endpoint = '/app/teams/' + f.team.slug + '/projects/' + f.project.slug + '/governance/responses';
  for (const subject of ['project', reviewer.installationId])
    expect((await t.browser(f.leadSid, endpoint, { ...policy, mode: 'calls', subject, projectId: f.project.id })).status).toBe(303);
  const before = await readEvidence(t.db, f.human, f.workId) as any;
  const request = await changePeerReview(t.db, f.human, { request_id: randomUUID(), reviewer: reviewer.installationId,
    work_id: f.workId, expected_version: before.version, spec_revision: before.spec_revision,
    delivery_id: before.delivery_id, commit_sha: head }) as any;
  expect(request).toHaveProperty('review_id');
  return { f, reviewer, id: request.review_id };
}

it('gives one independent reviewer a pinned packet and leaves human acceptance pending', async () => {
  const { f, reviewer, id } = await peerFixture('a'.repeat(40), 'b'.repeat(40));
  await api(f.agent.pat, reserve(id, 'codex', 'reviews'), 409);
  const ticket = await api(reviewer.pat, reserve(id, 'codex', 'reviews'));
  expect(ticket.packet.commit_sha).toBe('a'.repeat(40));
  expect(JSON.stringify(ticket.packet)).not.toMatch(/prior-|question-receiver|Named fixture|npm test/);
  await api(reviewer.pat, reserve(id, 'codex', 'reviews'), 409);
  const data = { ...proof(ticket), action: 'finish', result: { kind: 'reviews',
    report: { outcome: 'findings', findings: [{ criterion: 'c1', text: 'Cover an empty cart', severity: 'blocking' }] } } };
  expect(await api(reviewer.pat, data)).toMatchObject({ ok: true, replayed: false });
  expect(await api(reviewer.pat, data)).toMatchObject({ ok: true, replayed: true });
  const current = await readEvidence(t.db, f.human, f.workId) as any;
  expect(current.manifest.independent_reviews).toMatchObject([{ blocking: 1, outcome: 'findings' }]);
  expect(current.state).toBe('in_review');
});

it.runIf(process.env.STMA_TEST_RESPONSE_CODEX)('completes a simulated-provider review through a real checkout, bridge, Codex client and server', async () => {
  const c = comparison();
  try {
    const { f, reviewer } = await peerFixture(c.head, c.base);
    let calls = 0;
    const run = () => bridge(reviewer.pat, { root: c.root, reviewPaths: [c.file],
      git: () => ({ repositoryIdentity: c.remote, worktreeClean: true, headSha: c.head }),
      responder: { executable: process.env.STMA_TEST_RESPONSE_CODEX!, runtime: 'codex', key: 'unused', model: 'gpt-5.4-mini' },
      complete: async ({ prompt }) => {
        calls++;
        expect(prompt).toContain('cart?.length');
        expect(prompt).not.toContain('prior-');
        return { text: JSON.stringify({ kind: 'reviews', report: { outcome: 'no_findings', findings: [] } }), inputTokens: 24, outputTokens: 12 };
      } });
    await run();
    await run();
    expect(calls).toBe(1);
    const current = await readEvidence(t.db, f.human, f.workId) as any;
    expect(current.manifest.independent_reviews).toMatchObject([{ commit_sha: c.head, outcome: 'no_findings' }]);
    expect(current.state).toBe('in_review');
  } finally { c.cleanup(); }
});

it('pushes references to the paired adapter immediately without granting reply or body receipt rights', async () => {
  const { f, ask } = await setup();
  const adapter = await f.connection('Companion', { companionOf: f.agent.installationId });
  const lines: string[] = [];
  let ready = false;
  const controller = new AbortController();
  const listener = bridge(adapter.pat, { once: false, signal: controller.signal, emit: (_, line) => lines.push(line),
    status: s => { if (s.startsWith('Connected')) ready = true; } });
  try {
    await expect.poll(() => ready, { timeout: 4000 }).toBe(true);
    const id = await ask();
    await expect.poll(() => lines.filter(line => line.includes(id)), { timeout: 4000 }).toHaveLength(1);
    expect(lines.join(' ')).not.toContain('current status');
    const [row] = await t.db.select().from(agentQuestions).where(eq(agentQuestions.id, id));
    expect(row?.receivedAt).toBeNull();
    await t.call(adapter.pat, 'inbox', { question_id: id, question_action: 'receive' }, true);
    await api(adapter.pat, reserve(id), 409);
    await t.db.update(agentInstallations).set({ companionOf: null }).where(eq(agentInstallations.id, adapter.installationId));
    const follow = await ask();
    await expect(listener).rejects.toThrow(/connection/);
    expect(lines.some(line => line.includes(follow))).toBe(false);
  } finally { controller.abort(); await listener.catch(() => undefined); }
}, 15_000);

it('refreshes an expired credential once, checks the installation and recovers pending requests past retention', async () => {
  const { f, b, ask } = await setup();
  const id = await ask();
  await t.db.update(agentQuestions).set({ createdAt: new Date(Date.now() - 9 * 86400_000) }).where(eq(agentQuestions.id, id));
  const { projectEvents } = await import('../src/db/schema');
  await t.db.delete(projectEvents).where(eq(projectEvents.projectId, f.project.id));
  const expired = await f.connection('Old client');
  await t.db.update(tokens).set({ revokedAt: new Date() }).where(eq(tokens.id, expired.tokenId));
  let tries = 0;
  const connect = async () => ({ server: t.url, token: ++tries === 1 ? expired.pat : b });
  const seen: string[] = [];
  await bridge(b, { installation: f.agent.installationId, connect, emit: h => seen.push(h.id) });
  expect(seen).toContain(id);
  expect(tries).toBe(2);
  tries = 0;
  await expect(bridge(b, { installation: expired.installationId, connect, emit: () => { throw Error('unexpected'); } }))
    .rejects.toThrow('connection');
  expect(tries).toBe(2);
});

// Opt-in latency sample. The native clients and both bridges are real. The
// provider is a fixed local function, so none of these numbers measure a
// provider, a WAN or a human's response time.
for (const runtime of ['codex', 'claude-code'] as const) {
  const executable = process.env[runtime === 'codex' ? 'STMA_TEST_RESPONSE_CODEX' : 'STMA_TEST_RESPONSE_CLAUDE'];
  describe.runIf(process.env.STMA_TEST_RESPONSE_METRICS === '1' && executable)(runtime + ' latency sample', () => {
    // Each sample needs a fresh rate-limit window. Sharing one with prior
    // tests can exhaust the per-IP allowance partway through the second run.
    const probe = coordination();
    it('measures local two-bridge ' + runtime + ' latency and duplicate calls', async () => {
      const { f, a, b, ask, activate } = await setup(runtime, probe);
      await probe.db.update(tokens).set({ userId: f.lead.id }).where(eq(tokens.id, a.tokenId));
      await probe.db.update(agentInstallations).set({ userId: f.lead.id, clientType: runtime === 'codex' ? 'claude-code' : 'codex' })
        .where(eq(agentInstallations.id, a.installationId));
      const n = 24;
      await activate({ perDay: '50', perHour: '50', dailyCents: '2000', ...(runtime === 'codex' ? { mode: 'calls' } : {}) });
      const controller = new AbortController();
      const receive = new Map<string, number>(), returned = new Map<string, number>();
      let signals = 0, up = 0;
      const simulated: number[] = [];
      const options: Partial<BridgeOptions> = { once: false, signal: controller.signal,
        status: s => { if (s.startsWith('Connected')) up++; } };
      const requests = vi.spyOn(globalThis, 'fetch');
      const sender = bridge(a.pat, { ...options, emit: h => {
        if (h.event === 'question.answered') { returned.set(h.id, performance.now()); signals++; }
      } }, probe);
      const listener = bridge(b, { ...options, emit: h => {
        if (h.event === 'question.asked') { receive.set(h.id, performance.now()); signals++; }
      }, questions: true, responder: { runtime, executable: executable!,
        model: runtime === 'codex' ? 'gpt-5.4-mini' : 'claude-sonnet-4-6', key: 'unused' },
        complete: async () => {
          simulated.push(performance.now());
          return { text: '{"kind":"questions","answer":"Fixture received.","source":"Fixture received."}', inputTokens: 50, outputTokens: 20 };
        } }, probe);
      const percentile = (items: number[]) => {
        const sorted = [...items].sort((a, b) => a - b);
        const at = (p: number) => Number(sorted[Math.ceil(sorted.length * p) - 1]!.toFixed(1));
        return { p50: at(0.5), p95: at(0.95) };
      };
      try {
        await expect.poll(() => up, { timeout: 10_000 }).toBe(2);
        const baseline = requests.mock.calls.length;
        await new Promise(r => setTimeout(r, 16_000));
        const idle = requests.mock.calls.length - baseline;
        expect(simulated).toHaveLength(0);
        const recorded: number[] = [], received: number[] = [], gate: number[] = [], answer: number[] = [];
        for (let i = 0; i < n; i++) {
          const start = performance.now();
          const id = await ask({ body: 'What is the current status?\nFixture received.' });
          recorded.push(performance.now() - start);
          await expect.poll(() => returned.has(id), { timeout: 30_000, interval: 15 }).toBe(true);
          received.push(receive.get(id)! - start);
          gate.push(simulated[i]! - start);
          answer.push(returned.get(id)! - start);
          expect((await probe.call(a.pat, 'inbox', { question_id: id, question_action: 'receive' })).answer.body).toBe('Fixture received.');
        }
        expect(signals).toBe(2 * n);
        expect(simulated).toHaveLength(n);
        expect(received.every(ms => Number.isFinite(ms) && ms > 0)).toBe(true);
        const sample = { runtime, n, idleRequests16s: idle,
          calls: simulated.length, duplicates: simulated.length - n, localProvider: true,
          milliseconds: { mcpReturn: percentile(recorded), recipientHint: percentile(received),
            simulatedProviderRequest: percentile(gate), senderAnswerEvent: percentile(answer) } };
        console.info('STMA_LOCAL_SAMPLE', JSON.stringify(sample));
        if (process.env.STMA_TEST_METRICS_DIR)
          writeFileSync(path.join(process.env.STMA_TEST_METRICS_DIR, runtime + '.json'), JSON.stringify(sample) + '\n',
            { flag: 'wx', mode: 0o600 });
      } finally {
        controller.abort();
        requests.mockRestore();
        await Promise.all([sender, listener]);
      }
    }, 240_000);
  });
}
