import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  agentEvents, agentInstallations, agentRuns, handoffs, knowledgeItems, knowledgeVersions,
  runTelemetry, tokens, workClaims, workPeerReviews, workLinks,
} from '../src/db/schema';
import { configureExecutionTarget, dispatchExecution, setExecutionTargetEnabled } from '../src/domain/execution';
import { humanPrincipal } from '../src/domain/workTypes';
import { TERMINAL_CONNECT_CAPABILITY } from '../src/domain/enrollments';
import { compareAttempts } from '../src/lib/workPlanning';
import { proposeKnowledge, publishKnowledge } from '../src/domain/knowledge';
import { policyDocumentSchema } from '@bridge/shared';
import { publishPolicy } from '../src/domain/policies';
import { writeProjectNote } from '../src/domain/projectNotes';
import { recordDecision } from '../src/domain/workAcceptance';
import { createWork, updateWork } from '../src/domain/work';
import { guardRunWrite } from '../src/domain/agents';
import { changePeerReview, peerPanel } from '../src/domain/peerReviews';
import { publishProjectEvent } from '../src/domain/projectEvents';
import { readEvidence } from '../src/domain/workEvidence';
import { deliveryStamps } from '../src/domain/deliveryStamp';
import { coordination, repo, sha } from './fixtures/coordination';

const t = coordination({ telemetryLogs: true });
const call = t.call;
const poll = (pat: string, name: string, cursor: string | null, extra = {}) =>
  t.rpc(pat, 'events/poll', { name, cursor, ...extra });
const brief = { repository_identity: repo, commit_sha: sha, worktree_clean: true };
const manifest = { fixtures: [{ path: 'fixture.json', hash: 'b'.repeat(64) }], envVarNames: ['CI'] };

const modern = { 'mcp-protocol-version': '2026-07-28' };
it('connects from server/discover directly to tools/list and whoami without a legacy handshake', async () => {
  const f = await t.fixture();
  const { pat, installationId } = f.agent;
  const discover = await t.rpc(pat, 'server/discover');
  expect(discover.result).toMatchObject({ resultType: 'complete', supportedVersions: ['2026-07-28'],
    capabilities: { tools: {}, extensions: { 'io.modelcontextprotocol/events': {} } } });
  expect(discover.result.instructions).toContain('whoami');
  const catalog = await t.rpc(pat, 'tools/list', {}, modern);
  expect(catalog).toMatchObject({ status: 200, result: { resultType: 'complete' } });
  const legacy = await t.rpc(pat, 'tools/list');
  expect(catalog.result.tools).toEqual(legacy.result.tools);
  expect(legacy.result.resultType).toBeUndefined();
  expect(catalog.result.tools.map((x: any) => x.name)).toContain('whoami');
  const identity = { name: 'whoami', arguments: {} };
  const result = await t.rpc(pat, 'tools/call', identity, modern);
  expect(result.result.resultType).toBe('complete');
  expect(JSON.parse(result.result.content[0].text).credential.installationId).toBe(installationId);
  const mismatches: Record<string, string>[] = [{ 'mcp-name': 'get_session' }, { 'mcp-method': 'tools/list' },
    { 'mcp-protocol-version': '2025-11-25' }];
  for (const badHeaders of mismatches) {
    const response = await t.rpc(pat, 'tools/call', identity, { ...modern, ...badHeaders });
    expect(response).toMatchObject({ status: 400, error: { code: -32020 } });
  }
  expect(await t.rpc(pat, 'tools/call', { name: 'list_work', arguments: { project: f.otherProject.slug } }, modern))
    .toMatchObject({ status: 200, result: { resultType: 'complete', isError: true } });
  expect(await t.rpc(pat, 'tools/call', { name: 'whoami', arguments: { unexpected: 'refused' } }, modern))
    .toMatchObject({ status: 200, result: { resultType: 'complete', isError: true } });
  const analyst = await f.connection('analyst', { analyst: true });
  const limited = await t.rpc(analyst.pat, 'server/discover');
  expect(limited.result.capabilities).toEqual({ tools: {}, extensions: {} });
  expect((await t.rpc(analyst.pat, 'events/list')).status).toBe(404);
});

it('keeps probes passive and only confirms terminal setup on an authenticated modern catalog read', async () => {
  const f = await t.fixture();
  const { pat, tokenId, installationId } = f.agent;
  await t.db.update(tokens).set({ setupExpiresAt: new Date(Date.now() + 180000), activatedAt: null })
    .where(eq(tokens.id, tokenId));
  const activated = async () => (await t.db.select().from(tokens).where(eq(tokens.id, tokenId)))[0]!.activatedAt;
  expect((await t.rpc(pat, 'server/discover')).result.capabilities.tools).toEqual({});
  expect((await t.rpc(pat, 'tools/list', {}, modern)).result.tools.length).toBeGreaterThan(0);
  expect(await activated()).toBeNull();
  expect((await t.rpc(pat, 'tools/call', { name: 'list_work', arguments: {} }, modern)).result.isError).toBe(true);
  await t.db.update(agentInstallations).set({ capabilities: [TERMINAL_CONNECT_CAPABILITY] })
    .where(eq(agentInstallations.id, installationId));
  expect((await t.rpc(pat, 'server/discover')).status).toBe(200);
  expect((await t.rpc(pat, 'tools/list', {}, { ...modern, 'mcp-method': 'tools/call' })).status).toBe(400);
  expect(await activated()).toBeNull();
  expect((await t.rpc(pat, 'tools/list', {}, modern)).result.tools.length).toBeGreaterThan(0);
  expect(await activated()).toBeInstanceOf(Date);
});

it('discovers poll and push events, resumes a bounded cursor and enforces audience, scope and header binding', async () => {
  const f = await t.fixture();
  const { pat, installationId } = f.agent;
  const other = await f.connection('other');
  const discovery = await t.rpc(pat, 'server/discover');
  expect(discovery.result?.capabilities?.extensions).toHaveProperty('io.modelcontextprotocol/events');
  const list = await t.rpc(pat, 'events/list');
  expect(list.result.events.map((x: any) => x.name).sort()).toEqual([
    'ci.completed', 'ci.failed', 'claim.released', 'conflict.detected', 'conflict.resolved', 'contract.changed',
    'delivery.changes_requested', 'delivery.decided', 'handoff.created', 'knowledge.changed', 'message.posted', 'note.shared',
    'policy.published', 'project.activity', 'question.answered', 'question.asked', 'question.cancelled', 'question.escalated',
    'question.received', 'review.requested', 'snapshot.requested', 'work.assigned', 'work.unblocked',
  ]);
  expect(list.result.events.every((x: any) => x.delivery.join() === 'poll,push')).toBe(true);
  expect((await t.rpc(pat, 'events/poll', { name: 'work.assigned', cursor: null },
    { 'mcp-name': 'handoff.created' })).status).toBe(400);
  const before = (await poll(pat, 'work.assigned', null)).result;
  expect(before.events).toEqual([]);
  expect((await poll(pat, 'work.assigned', before.cursor, { arguments: { project: f.otherProject.slug } })).error).toBeTruthy();
  const alt = (await poll(other.pat, 'work.assigned', null)).result;
  const ids = [randomUUID(), randomUUID()];
  for (const id of ids) await t.db.transaction(async tx =>
    publishProjectEvent(tx as any, f.project.id, 'work.assigned', id, { installationId, userId: f.receiver.id }));
  const one = (await poll(pat, 'work.assigned', before.cursor, { maxEvents: 1 })).result;
  expect(one).toMatchObject({ hasMore: true, truncated: false, events: [{ data: { session_id: ids[0], recheck: true } }] });
  expect((await poll(pat, 'work.assigned', one.cursor)).result.events).toMatchObject([{ data: { session_id: ids[1] } }]);
  expect((await poll(other.pat, 'work.assigned', alt.cursor)).result.events).toEqual([]);
  expect((await poll(other.pat, 'work.assigned', before.cursor)).result).toMatchObject({ truncated: true, events: [] });
  expect((await poll(pat, 'handoff.created', one.cursor)).result.truncated).toBe(true);
  await t.db.update(tokens).set({ revokedAt: new Date() }).where(eq(tokens.id, f.agent.tokenId));
  expect((await poll(pat, 'work.assigned', one.cursor)).status).toBe(401);
});

it.each(['release', 'expiry', 'finish'])('wakes a waiter once after %s, only when all competing claims have gone', async how => {
  const f = await t.fixture();
  const waiter = await f.connection('waiting');
  const third = await f.connection('third');
  const scope = [{ type: 'symbol', key: 'typescript:cart#Cart.remove', operation: 'modify_signature', access: 'write' }];
  const open = (pat: string) => call(pat, 'start_run', {
    request_id: randomUUID(), repository_identity: repo, task: 'work' + randomUUID().slice(0, 5), scope,
  });
  const ownerCursor = (await poll(f.agent.pat, 'conflict.detected', null)).result.cursor;
  const waitingCursor = (await poll(waiter.pat, 'conflict.detected', null)).result.cursor;
  const owner = await open(f.agent.pat);
  const waiting = await open(waiter.pat);
  await call(waiter.pat, 'update_run', { run_id: waiting.runId, scope });
  for (const [pat, cursor] of [[f.agent.pat, ownerCursor], [waiter.pat, waitingCursor]]) {
    expect((await poll(pat, 'conflict.detected', cursor)).result.events).toMatchObject([{ data: { run_id: waiting.runId } }]);
  }
  const late = await open(third.pat);
  expect(waiting.conflicts[0]).toMatchObject({ severity: 'critical' });
  const initial = (await poll(waiter.pat, 'claim.released', null)).result;
  const check = async () => (await poll(waiter.pat, 'claim.released', initial.cursor)).result;
  if (how === 'finish') await call(f.agent.pat, 'finish_run', { run_id: owner.runId });
  if (how === 'release') {
    // The native hook can send [] after a commit. That heartbeat renews
    // current claims. Moving planned work elsewhere releases this symbol.
    await call(f.agent.pat, 'update_run', { run_id: owner.runId, scope: [] });
    await call(f.agent.pat, 'update_run', { run_id: owner.runId, scope: [{ type: 'path', key: 'src/other.ts' }] });
  }
  if (how === 'expiry') await t.db.update(workClaims).set({ leaseExpiresAt: new Date(Date.now() - 1000) })
    .where(eq(workClaims.runId, owner.runId));
  expect((await check()).events).toEqual([]);
  await call(third.pat, 'finish_run', { run_id: late.runId });
  // Finishing a writer rechecked and released the waiter before any reader polled.
  expect((await t.db.select().from(agentRuns).where(eq(agentRuns.id, waiting.runId)))[0]!.waitingForGround).toBe(false);
  const released = await check();
  expect(released.events).toMatchObject([{ data: { run_id: waiting.runId, recheck: true } }]);
  expect((await poll(waiter.pat, 'claim.released', released.cursor)).result.events).toEqual([]);
  expect((await check()).events).toEqual(released.events);
  const [run] = await t.db.select().from(agentRuns).where(eq(agentRuns.id, waiting.runId));
  expect(run.waitingForGround).toBe(false);
});

it('fences late heartbeats and submissions on self refresh, including omitted run and wrong generation', async () => {
  const f = await t.fixture();
  const pat = f.agent.pat;
  const started = await t.start(f);
  expect(started.generation).toBeGreaterThan(0);
  const wrong = { run_id: started.runId, generation: started.generation + 1 };
  expect(await call(pat, 'update_run', wrong, true)).toContain('stale_generation');
  expect(await call(pat, 'submit_work', { ...await t.submission(f, started), ...wrong }, true)).toMatch(/stale_generation/i);
  const cursor = (await poll(pat, 'handoff.created', null)).result.cursor;
  const args = { self_refresh: true, run_id: started.runId, summary: 'Continue in a clean context.',
    request_id: randomUUID(), checkpoint: { ...brief, kind: 'delivery', request_id: randomUUID(), tests: [], reproducibility: manifest } };
  await call(pat, 'handoff_work', { ...args, to_agent: 'another' }, true);
  const offer = await call(pat, 'handoff_work', args);
  expect(offer).toMatchObject({ selfRefresh: true, runFinished: started.runId });
  expect((await call(pat, 'handoff_work', args)).sessionId).toBe(offer.sessionId);
  const [row] = await t.db.select().from(handoffs).where(eq(handoffs.sessionId, offer.sessionId));
  expect(row).toMatchObject({ targetUserId: f.receiver.id, targetInstallationId: f.agent.installationId });
  expect((await poll(pat, 'handoff.created', cursor)).result.events).toMatchObject([{ data: { session_id: offer.sessionId } }]);
  expect(await call(pat, 'update_run', { run_id: started.runId }, true)).toContain('stale_generation');
  expect(await call(pat, 'submit_work', await t.submission(f, started), true)).toMatch(/stale_generation/i);
  expect(await call(pat, 'finish_run', { run_id: started.runId, checkpoint: {
    ...brief, kind: 'tested', request_id: randomUUID(), tests: [], reproducibility: manifest,
  } }, true)).toMatch(/stale_generation/i);
  const { run_id: old, generation: oldGeneration, ...withoutRun } = await t.submission(f, started);
  expect(await call(pat, 'submit_work', withoutRun, true)).toMatch(/stale_generation/i);
  await call(pat, 'update_handoff', { session_id: offer.sessionId, action: 'accept' });
  const fresh = await call(pat, 'start_run', { request_id: randomUUID(), repository_identity: repo,
    work_id: f.workId, expected_spec_revision: f.revision, branch: 'main',
    checkpoint: { ...brief, kind: 'start', request_id: randomUUID(), reproducibility: manifest } });
  expect(fresh.generation).toBeGreaterThan(oldGeneration);
  const resume = { session_id: offer.sessionId, action: 'resume', run_id: fresh.runId, ...brief };
  await call(pat, 'update_handoff', { ...resume, reproducibility: { ...manifest, envVarNames: ['OTHER'] } }, true);
  expect(await call(pat, 'update_handoff', { ...resume, reproducibility: manifest })).toMatchObject({ handoff: { state: 'in_progress' }, verification: { reproducibility: { status: 'matched' } } });
  // Simulate correction of the old Work link. The original run remains
  // fenced, including omitted-ID writes, and the named successor still works.
  await t.db.update(workLinks).set({ supersededAt: new Date() }).where(eq(workLinks.runId, old));
  const { run_id: _, generation: __, ...withoutId } = await t.submission(f, fresh);
  expect(await call(pat, 'submit_work', withoutId, true)).toMatch(/stale_generation/i);
  expect(await call(pat, 'submit_work', await t.submission(f, fresh))).toHaveProperty('delivery_id');
});

it('stores only projected OTLP evidence, rejects other grants and stale runs, and deduplicates replay', async () => {
  const f = await t.fixture(), run = await t.start(f);
  const now = String(Date.now()) + '000000';
  const record = { timeUnixNano: now, eventName: 'claude_code.tool_result', body: { stringValue: 'private message' },
    attributes: [{ key: 'tool_name', value: { stringValue: 'private-tool' } }, { key: 'tool_input', value: { stringValue: 'private value' } },
      { key: 'success', value: { boolValue: true } }, { key: 'duration_ms', value: { intValue: '23' } }] };
  const records = [record, { timeUnixNano: now, attributes: [{ key: 'event.name', value: { stringValue: 'managed_settings_resolved' } },
    { key: 'managed_settings.trigger', value: { stringValue: 'startup' } }] }, { ...record, eventName: 'user_prompt' }];
  const post = (pat: string, binding = run.runId, logs: unknown[] = records) => t.http('/api/agent/runs/' + run.runId + '/v1/logs', {
    method: 'POST', headers: { authorization: 'Bearer ' + pat, 'content-type': 'application/json' },
    body: JSON.stringify({ resourceLogs: [{ resource: { attributes: [{ key: 'stma.run.id', value: { stringValue: binding } }] },
      scopeLogs: [{ logRecords: logs }] }] }),
  });
  expect((await post((await f.connection('foreign')).pat)).status).toBe(403);
  expect((await post(f.agent.pat, randomUUID())).status).toBe(400);
  expect((await post(f.agent.pat, run.runId, Array(51).fill(record))).status).toBe(400);
  for (let i = 0; i < 2; i++) expect(await (await post(f.agent.pat)).json())
    .toMatchObject({ partialSuccess: { rejectedLogRecords: '1' } });
  const rows = await t.db.select().from(runTelemetry).where(eq(runTelemetry.runId, run.runId));
  expect(rows).toHaveLength(2);
  expect(JSON.stringify(rows)).not.toContain('private');
  expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'tool_result', tool: 'other', durationMs: 23 }),
    expect.objectContaining({ kind: 'managed_settings_resolved', outcome: 'startup' })]));
  await call(f.agent.pat, 'finish_run', { run_id: run.runId });
  expect((await post(f.agent.pat)).status).toBe(403);
});

it('retains measured input and cache counters for one run without counting warnings twice', async () => {
  const f = await t.fixture(), run = await t.start(f);
  const post = (runId: string) => t.http('/api/agent/runs/' + run.runId + '/heartbeat', {
    method: 'POST', headers: { authorization: 'Bearer ' + f.agent.pat, 'content-type': 'application/json' },
    body: JSON.stringify({ observation: { runId, total: 99, input: 80, read: 40, cost: 1.25, costSource: 'estimate',
      loop: 'repeated_edit', contextPct: 71 } }),
  });
  expect((await post(randomUUID())).status).toBe(200);
  const saved = async () => (await t.db.select().from(agentRuns).where(eq(agentRuns.id, run.runId)))[0];
  expect((await saved()).usageInput).toBeNull();
  for (let i = 0; i < 2; i++) expect((await post(run.runId)).status).toBe(200);
  expect(await saved()).toMatchObject({ usageInput: 80, cacheRead: 40, loopAlert: 'repeated_edit', costCents: 125 });
  expect(await t.db.select().from(agentEvents).where(and(eq(agentEvents.runId, run.runId), eq(agentEvents.type, 'run_thrashing')))).toHaveLength(1);
});

it('binds independent reports to a different owner and client, hides prior opinions and invalidates an old acceptance', async () => {
  const f = await t.fixture();
  const submitted = await t.submit(f);
  const reviewer = await f.connection('Independent');
  const sameAccount = await f.connection('Same account');
  await t.db.update(tokens).set({ userId: f.lead.id }).where(eq(tokens.id, reviewer.tokenId));
  await t.db.update(agentInstallations).set({ userId: f.lead.id, clientType: 'codex' })
    .where(eq(agentInstallations.id, reviewer.installationId));
  await t.db.update(agentInstallations).set({ clientType: 'codex' }).where(eq(agentInstallations.id, sameAccount.installationId));
  const work_id = f.workId;
  const evidence = async () => await readEvidence(t.db, f.human, work_id) as any;
  const first = await evidence();
  const input = { request_id: randomUUID(), reviewer: reviewer.installationId, work_id, expected_version: first.version,
    spec_revision: first.spec_revision, delivery_id: first.delivery_id, commit_sha: sha };
  const [stamp] = await deliveryStamps(t.db, f.human, f.project.id, work_id);
  expect(stamp.body).toContain('added test skips 1');
  expect(stamp.body).not.toContain('prior-');
  expect(stamp.sha).toBe(sha);
  expect(submitted.delivery_id).toBe(first.delivery_id);
  const panel = await peerPanel(t.db, f.human, f.project.id, work_id);
  expect(panel?.options.map(a => a.id)).toEqual([reviewer.installationId]);
  expect(await changePeerReview(t.db, f.human, { ...input, request_id: randomUUID(), reviewer: sameAccount.installationId }))
    .toMatchObject({ error: { code: 'FORBIDDEN' } });
  const before = (await poll(reviewer.pat, 'review.requested', null)).result;
  const result = await changePeerReview(t.db, f.human, input) as any;
  expect(result).toHaveProperty('review_id');
  expect((await poll(reviewer.pat, 'review.requested', before.cursor)).result.events).toMatchObject([{ data: { work_id } }]);
  expect((await t.call(f.agent.pat, 'get_peer_review', { review_id: result.review_id })).packets).toEqual([]);
  const packet = (await t.call(reviewer.pat, 'get_peer_review', { review_id: result.review_id })).packets[0];
  expect(packet).toMatchObject({ work_id, commit_sha: sha, reported_comparison: { base_sha: 'b'.repeat(40), changed_files: 1 } });
  expect(JSON.stringify(packet)).not.toMatch(/prior-|question-receiver|Named fixture|npm test/);
  const common = { work_id, commit_sha: sha, delivery_id: packet.delivery_id, expected_version: packet.expected_version,
    spec_revision: packet.spec_revision, review_id: packet.review_id, outcome: 'findings',
    findings: [{ criterion: 'c1', text: 'Needs coverage for an empty result', severity: 'blocking' }] };
  await t.call(sameAccount.pat, 'submit_peer_review', { ...common, request_id: randomUUID() }, true);
  await t.call(reviewer.pat, 'submit_peer_review', { ...common, request_id: randomUUID(), commit_sha: 'f'.repeat(40) }, true);
  const pending = await evidence();
  const report = { ...common, request_id: randomUUID() };
  expect(await t.call(reviewer.pat, 'submit_peer_review', report)).toMatchObject({ provenance: 'agent_reported' });
  expect(await t.call(reviewer.pat, 'submit_peer_review', report)).toMatchObject({ replayed: true });
  expect((await t.call(reviewer.pat, 'get_peer_review', {})).packets).toEqual([]);
  const current = await evidence();
  expect(current.evidence_epoch).not.toBe(pending.evidence_epoch);
  expect(current.evidence_manifest_hash).not.toBe(pending.evidence_manifest_hash);
  expect(current.manifest.independent_reviews).toMatchObject([{ blocking: 1, commit_sha: sha, outcome: 'findings' }]);
  expect(current.state).toBe('in_review');
  const [updated] = await deliveryStamps(t.db, f.human, f.project.id, work_id);
  expect(updated.digest).not.toBe(stamp.digest);
  expect(updated.body).toContain('1 blocking');
  expect(updated.body).not.toContain('Needs coverage');
  expect(await t.db.select().from(workPeerReviews).where(eq(workPeerReviews.workId, work_id))).toHaveLength(1);
});

it('pins the tighter time and spend limits to the worker target and every claim', async () => {
  const f = await t.fixture();
  const config = { checkout_path: '/dedicated/' + f.project.id, checkout_fingerprint: 'b'.repeat(64),
    runtime: 'claude-print-v1', runtime_version: '2.1.278', permission_profile: 'restricted-files-v1',
    max_runtime_seconds: 300, max_turns: 4, max_minutes: 2, max_usd: 1.15, dedicated: true } as const;
  const configure = (input: Parameters<typeof configureExecutionTarget>[3]) =>
    configureExecutionTarget(t.db, f.receiver.id, f.agent.grant, input);
  for (const invalid of [{ max_minutes: 0 }, { max_usd: 0 }, { max_usd: 1.155 },
    { runtime: 'codex-read-only-v1', permission_profile: 'sandbox-read-only-v1', max_turns: 1 }] as const) {
    expect(await configure({ ...config, ...invalid })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
  }
  const saved = await configure(config);
  if ('error' in saved) throw new Error(saved.error.message);
  expect(saved.target).toMatchObject({ max_runtime_seconds: 120, max_usd: 1.15, enabled: false });
  await setExecutionTargetEnabled(t.db, humanPrincipal(f.receiver.id), saved.target.id, true);
  const job = await dispatchExecution(t.db, f.human, { target_id: saved.target.id, session_id: f.sessionId, request_id: randomUUID() });
  expect(job).toMatchObject({ job: { max_usd: 1.15, state: 'queued' } });
  const claimTarget = (caps = {}) => t.http('/api/agent/worker/claim', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + f.agent.pat },
    body: JSON.stringify({ target_id: saved.target.id, worker_id: randomUUID(), ...caps }) });
  expect((await claimTarget()).status).toBe(403);
  const response = await claimTarget({ supports_usd_limit: true });
  expect(response.status).toBe(200);
  const claim = await response.json() as { job: unknown };
  expect(claim.job).toMatchObject({ max_runtime_seconds: 120, max_usd: 1.15, max_turns: 4 });
});

it('compares deliberate sibling attempts on this contract without disclosing checkout paths', async () => {
  const f = await t.fixture();
  const { pat } = f.agent;
  await call(pat, 'update_handoff', { session_id: f.sessionId, action: 'accept' });
  const open = (worktree: string, attempt_group = 'comparison', refused = false) => call(pat, 'start_run', {
    request_id: randomUUID(), repository_identity: repo, work_id: f.workId, expected_spec_revision: f.revision,
    branch: 'main', attempt_group, worktree,
  }, refused);
  const first = await open('/private/alice');
  await call(pat, 'update_handoff', { session_id: f.sessionId, action: 'resume' });
  const compare = () => compareAttempts(t.db, f.project.id, f.workId, f.revision);
  expect((await compare()).items).toEqual([]);
  const second = await open('/private/bob');
  expect(await open('/private/other', 'different', true)).toContain('already linked');
  await call(pat, 'submit_work', await t.submission(f, first));
  const result = await compare();
  expect(result.items).toHaveLength(2);
  expect(result.items.find((r) => r.runId === first.runId)).toMatchObject({
    sequence: 1, changes: [{ paths: 1, scanned: 1, flags: 1 }], criteria: [{ id: 'c1', report: 'pass' }],
  });
  expect(result.items.find((r) => r.runId === second.runId)).toMatchObject({ cost: null, criteria: [{ id: 'c1' }] });
  expect(JSON.stringify(result)).not.toContain('/private/');
  expect((await compareAttempts(t.db, f.project.id, f.workId, f.revision + 1)).items).toEqual([]);
  expect((await compareAttempts(t.db, f.otherProject.id, f.workId, f.revision)).items).toEqual([]);
});

it('keeps history titles inside both the live Knowledge audience and the credential scope', async () => {
  const f = await t.fixture();
  const work_id = f.workId, pat = f.agent.pat;
  async function link(stableKey: string, selected: boolean) {
    const draft = await proposeKnowledge(t.db, f.lead.id, {
      team: f.team.slug, stableKey, kind: 'procedure', title: 'Title ' + stableKey, body: 'Sensitive record body',
      source: { type: 'native' }, audience: selected ? { type: 'selected_projects', projects: [f.project.slug] } : { type: 'workspace_members' },
    });
    if ('error' in draft) throw Error(draft.error);
    const { itemId, versionId, expectedCurrentVersionId } = draft.draft;
    const published = await publishKnowledge(t.db, f.lead.id, { team: f.team.slug, itemId, draftVersionId: versionId, expectedCurrentVersionId });
    if ('error' in published) throw Error(published.error);
    const work = await call(pat, 'get_work', { work_id });
    const linked = await updateWork(t.db, f.human, { work_id, expected_version: work.version, request_id: randomUUID(),
      operation: 'link', payload: { kind: 'knowledge', target_id: itemId } });
    expect(linked).not.toHaveProperty('error');
    return { itemId, versionId: published.published.versionId };
  }
  const cursor = (await poll(pat, 'knowledge.changed', null)).result.cursor;
  const visible = await link('project-notes', true);
  const other = await link('workspace-notes', false);
  const notices = (await poll(pat, 'knowledge.changed', cursor)).result.events;
  expect(notices).toMatchObject([{ data: { project_id: f.project.id } }]);
  expect(JSON.stringify(notices)).not.toMatch(/Sensitive|project-notes|workspace-notes/);
  await t.submit(f);
  const history = () => call(pat, 'history_for', { path: 'src/cart.ts' });
  const first = await history();
  expect(first.knowledge).toMatchObject([{ item_id: visible.itemId, version_id: visible.versionId, title: 'Title project-notes' }]);
  expect(JSON.stringify(first)).not.toContain('Sensitive record');
  expect(JSON.stringify(first)).not.toContain(other.itemId);
  await t.db.update(knowledgeItems).set({ restrictedAt: new Date() }).where(eq(knowledgeItems.id, visible.itemId));
  expect((await history()).knowledge).toEqual([]);
  await t.db.update(knowledgeItems).set({ restrictedAt: null }).where(eq(knowledgeItems.id, visible.itemId));
  await t.db.update(knowledgeVersions).set({ validUntil: new Date(Date.now() - 1000) }).where(eq(knowledgeVersions.id, visible.versionId));
  expect((await history()).knowledge).toEqual([]);
});

it('shows only the bounded resolution of a session linked to the exact checkpoint', async () => {
  const f = await t.fixture();
  const started = await t.start(f), pat = f.agent.pat;
  const offer = await call(pat, 'handoff_work', { self_refresh: true, run_id: started.runId, summary: 'Unrelated handoff summary.',
    request_id: randomUUID(), checkpoint: { ...brief, kind: 'delivery', request_id: randomUUID(), tests: [], reproducibility: manifest } });
  const get = (commit_sha: string) => call(pat, 'history_for', { commit_sha });
  expect((await get(sha)).resolutions).toEqual([]);
  const resolution = { root_cause: 'Stale inventory', fix: 'Invalidate the cache.' };
  await call(pat, 'resolve_session', { session_id: offer.sessionId, ...resolution });
  const onCommit = await get(sha);
  expect(onCommit.resolutions).toMatchObject([{ session_id: offer.sessionId, run_id: started.runId, ...resolution }]);
  expect(JSON.stringify(onCommit)).not.toContain('Unrelated handoff summary');
  expect((await get('b'.repeat(40))).resolutions).toEqual([]);
});

it('does not release a denied file-tool write simply because the blocked file is outside the previously held scope', async () => {
  const f = await t.fixture();
  const b = await f.connection('blocked at edit');
  const start = (pat: string, key: string) => call(pat, 'start_run', { request_id: randomUUID(), task: 'Update ' + key,
    repository_identity: repo, scope: [{ type: 'path', key, access: 'write' }] });
  const holder = await start(f.agent.pat, 'a.ts');
  const waiting = await start(b.pat, 'b.ts');
  const run = (await t.db.select().from(agentRuns).where(eq(agentRuns.id, waiting.runId)))[0]!;
  const original = (await poll(b.pat, 'claim.released', null)).result;
  const denied = () => guardRunWrite(t.db, waiting.runId, f.receiver.id, {
    repositoryIdentity: repo, worktree: run.worktree!, claims: [{ resourceType: 'path', access: 'write', resourceKey: 'a.ts' }],
  }, 5);
  expect(await denied()).toMatchObject({ allowed: false, reason: 'work_conflict' });
  expect((await poll(b.pat, 'claim.released', original.cursor)).result.events).toEqual([]);
  expect(await denied()).toMatchObject({ allowed: false, reason: 'work_conflict' });
  const claims = await t.db.select().from(workClaims).where(eq(workClaims.runId, waiting.runId));
  expect(claims.map(c => c.resourceKey)).toEqual(['b.ts']);
  await call(f.agent.pat, 'finish_run', { run_id: holder.runId });
  expect((await poll(b.pat, 'claim.released', original.cursor)).result.events).toMatchObject([{ data: { run_id: waiting.runId } }]);
  expect(await denied()).toMatchObject({ allowed: false, reason: 'stale_ground' });
});

it('sends reference-only policy, note and contract notices, then rejects a guarded edit on the old revision', async () => {
  const f = await t.fixture();
  const run = await t.start(f);
  const [row] = await t.db.select().from(agentRuns).where(eq(agentRuns.id, run.runId));
  const pat = f.agent.pat;
  const cursor = (await poll(pat, 'project.activity', null)).result.cursor;
  const work = await call(pat, 'get_work', { work_id: f.workId });
  const patch = { request_id: randomUUID(), work_id: f.workId, expected_version: work.version, operation: 'patch',
    payload: { contract: { goal: 'Inspect all fixture changes.' }, change_reason: 'New scope for this test.' } };
  expect(await updateWork(t.db, f.human, patch)).toMatchObject({ revised: true });
  expect(await updateWork(t.db, f.human, patch)).toMatchObject({ replayed: true });
  expect(await publishPolicy(t.db, f.lead.id, { team: f.team.slug, project: f.project.slug,
    document: policyDocumentSchema.parse({}) }, f.project.id)).toHaveProperty('policy');
  const written = await writeProjectNote(t.db, f.project, { userId: f.lead.id, installationId: null,
    agentName: null, deviceLabel: null, tokenId: null }, { title: 'Internal note', body: 'Do not send this body.' });
  expect(written).toHaveProperty('note');
  const events = (await poll(pat, 'project.activity', cursor)).result.events;
  expect(events.map((e: any) => e.data.event)).toEqual(['contract.changed', 'policy.published', 'note.shared']);
  expect(JSON.stringify(events)).not.toMatch(/scope|Internal|body/);
  expect(await guardRunWrite(t.db, run.runId, f.receiver.id, { repositoryIdentity: repo,
    worktree: row!.worktree!, claims: [{ access: 'write', resourceType: 'path', resourceKey: 'src/a.ts' }] }, 5))
    .toMatchObject({ allowed: false, reason: 'contract_changed' });
});

it.each(['accept', 'request_changes'])('delivers the real %s decision and rechecks the dependent work owner', async decision => {
  const f = await t.fixture();
  await t.submit(f);
  const downstream = await createWork(t.db, f.human, { request_id: randomUUID(), project: f.project.id,
    owner: f.receiver.username, acceptor: f.lead.username,
    contract: { title: 'Next item', goal: 'Follow up.', artifact_kind: 'code' }, criteria: [{ text: 'Complete the next task.' }] });
  if ('error' in downstream) throw Error(JSON.stringify(downstream.error));
  const added = await updateWork(t.db, f.human, { work_id: downstream.work_id, expected_version: downstream.version,
    request_id: randomUUID(), operation: 'add_dependency', payload: { depends_on: f.workId } });
  expect(added).not.toHaveProperty('error');
  const before = await readEvidence(t.db, f.human, f.workId) as any;
  const command = { request_id: randomUUID(), expected_version: before.version, decision,
    reason: 'Reviewed the pinned evidence.', delivery_id: before.delivery_id, spec_revision: before.spec_revision,
    evidence_epoch: before.evidence_epoch, evidence_manifest_hash: before.evidence_manifest_hash,
    criteria: decision === 'accept' ? [] : ['c1'], human_checks: [] };
  const cursor = (await poll(f.agent.pat, 'project.activity', null)).result.cursor;
  const result = await recordDecision(t.db, f.human, f.workId, command);
  expect(result).not.toHaveProperty('error');
  expect(await recordDecision(t.db, f.human, f.workId, command)).toMatchObject({ replayed: true });
  const events = (await poll(f.agent.pat, 'project.activity', cursor)).result.events.map((r: any) => r.data);
  expect(events).toMatchObject(decision === 'accept'
    ? [{ event: 'delivery.decided', subject_id: f.workId }, { event: 'work.unblocked', subject_id: downstream.work_id }]
    : [{ event: 'delivery.changes_requested', subject_id: f.workId }]);
});

it('moves a denied write wait to the successor when an unrelated hook run adopts a Work assignment', async () => {
  const f = await t.fixture();
  const holder = await f.connection('Holder');
  const held = await call(holder.pat, 'start_run', { request_id: randomUUID(), repository_identity: repo,
    scope: [{ type: 'path', key: 'shared.ts', access: 'write' }] });
  const pending = await call(f.agent.pat, 'start_run', { request_id: randomUUID(), repository_identity: repo,
    scope: [{ type: 'path', key: 'own.ts', access: 'write' }] });
  const [run] = await t.db.select().from(agentRuns).where(eq(agentRuns.id, pending.runId));
  const cursor = (await poll(f.agent.pat, 'claim.released', null)).result.cursor;
  expect(await guardRunWrite(t.db, pending.runId, f.receiver.id, {
    repositoryIdentity: repo, worktree: run!.worktree!,
    claims: [{ resourceType: 'path', access: 'write', resourceKey: 'shared.ts' }],
  }, 5)).toMatchObject({ allowed: false, reason: 'work_conflict' });
  const { run_rotation: rotated } = await call(f.agent.pat, 'update_handoff', {
    session_id: f.sessionId, action: 'accept', run_id: pending.runId });
  expect(rotated).toMatchObject({ done: true, from: pending.runId });
  expect((await poll(f.agent.pat, 'claim.released', cursor)).result.events).toEqual([]);
  await call(holder.pat, 'finish_run', { run_id: held.runId });
  expect((await poll(f.agent.pat, 'claim.released', cursor)).result.events)
    .toMatchObject([{ data: { run_id: rotated.run_id } }]);
});
