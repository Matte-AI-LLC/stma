import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { runCheckpoints, teams, tokens, workItems } from '../src/db/schema';
import { releaseGroundAfterCompletion } from '../src/domain/agents';
import { updateWork } from '../src/domain/work';
import { recordDecision } from '../src/domain/workAcceptance';
import { readEvidence } from '../src/domain/workEvidence';
import { loadEnv } from '../src/env';
import { EVIDENCE_NOT_INCLUDED } from '../src/lib/entitlements';
import { UNTRUSTED_NOTICE } from '../src/lib/sessions';
import { startServer, type StartedServer } from '../src/server';
import { seedWorkQuestionFixture } from './fixtures/workQuestions';

const env = loadEnv({
  port: 0, host: '127.0.0.1', nodeEnv: 'test', devMode: true, databaseUrl: undefined, hosted: true, betaUnmetered: false,
});
let srv: StartedServer;
let dir: string;
let narrowedId = '';
const repo = 'github.com/example/questions';
const sha = 'a'.repeat(40);
const file = 'src/a_b%file.ts';

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'stma-history-'));
  srv = await startServer({ ...env, pgliteDir: dir }, {
    lifecycle: {
      resolveEntitlements: async (_db, team, limits) => team.id === narrowedId ? { ...limits, evidence: false } : limits,
    },
  });
});
afterAll(async () => {
  await srv?.close();
  if (dir && path.resolve(dir).startsWith(path.resolve(tmpdir()) + path.sep)) rmSync(dir, { recursive: true, force: true });
});

async function call(pat: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(srv.url + '/mcp', {
    method: 'POST', headers: { authorization: 'Bearer ' + pat, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }),
  });
  const rpc = await res.json() as any;
  const text = rpc.result?.content?.[0]?.text ?? rpc.error?.message ?? '';
  return { text, failed: res.status !== 200 || !!rpc.result?.isError || !!rpc.error };
}
async function must(pat: string, name: string, args: Record<string, unknown>) {
  const result = await call(pat, name, args);
  expect(result.failed, name + ' ' + result.text).toBe(false);
  return JSON.parse(result.text);
}
async function runFixture() {
  const f = await seedWorkQuestionFixture(srv.db, env);
  await srv.db.update(teams).set({ plan: 'team' }).where(eq(teams.id, f.team.id));
  return f;
}

it('pins path and commit history to one submitted artifact, revision and human decision', async () => {
  const f = await runFixture();
  const { pat } = f.agent;
  const work_id = f.workId;
  await must(pat, 'update_handoff', { session_id: f.sessionId, action: 'accept' });
  const started = await must(pat, 'start_run', {
    request_id: randomUUID(), repository_identity: repo, work_id, expected_spec_revision: f.revision,
  });
  await must(pat, 'update_handoff', { session_id: f.sessionId, action: 'resume' });
  const before = await must(pat, 'get_work', { work_id });
  const sibling = 'd'.repeat(40);
  const submitted = await must(pat, 'submit_work', {
    request_id: randomUUID(), work_id, expected_version: before.version, spec_revision: f.revision, run_id: started.runId,
    artifacts: [
      { kind: 'code', repository_identity: repo, commit_sha: sibling },
      { kind: 'code', repository_identity: repo, commit_sha: sha, integrity: {
        version: 1, repository_identity: repo, head_sha: sha, base_sha: 'b'.repeat(40), total_paths: 1,
        files: [{ path: file, scan: 'text', skips_added: 0, assertions_removed: 0, suppressions_added: 0 }],
      } },
    ],
    evidence: [{ criterion_id: 'c1', assertion: 'pass', source_kind: 'agent_report', source_ref: 'npm test', source_version: sha }],
  });
  const history = (args: Record<string, unknown>) => must(pat, 'history_for', args);
  expect((await history({ path: file })).deliveries).toMatchObject([{ decision: null }]);
  const seen = await readEvidence(srv.db, f.human, work_id);
  if ('error' in seen) throw new Error(JSON.stringify(seen.error));
  const reason = 'Check the empty result case.';
  const changes = await recordDecision(srv.db, f.human, work_id, {
    request_id: randomUUID(), expected_version: seen.version, spec_revision: seen.spec_revision,
    delivery_id: seen.delivery_id, evidence_epoch: seen.evidence_epoch, evidence_manifest_hash: seen.evidence_manifest_hash,
    decision: 'request_changes', criteria: ['c1'], reason,
  });
  if ('error' in changes) throw new Error(JSON.stringify(changes.error));
  const edited = await updateWork(srv.db, f.human, {
    request_id: randomUUID(), work_id, expected_version: changes.version, operation: 'patch',
    payload: { contract: { goal: 'A new goal on a later revision.' } },
  });
  expect(edited).toMatchObject({ spec_revision: 2 });
  const snapshot = () => srv.db.select().from(workItems).where(eq(workItems.id, work_id));
  const prior = await snapshot();
  const hit = await history({ path: file });
  expect(hit).toMatchObject({
    team: f.team.slug, project: f.project.slug, repository_identity: repo, notice: UNTRUSTED_NOTICE,
    query: { path: file }, limit: 5, truncated: false,
    deliveries: [{
      work_id, display_key: prior[0]!.displayKey, delivery_id: submitted.delivery_id, sequence: 1,
      spec_revision: 1, title: 'Scoped Work question', goal: 'Inspect the fixture.', run_id: started.runId,
      repository_identity: repo, commit_sha: sha, match: 'reported_diff_path', decision: { decision: 'request_changes', reason },
    }],
  });
  expect((await history({ commit_sha: sibling })).deliveries)
    .toMatchObject([{ commit_sha: sibling, match: 'code_artifact_commit' }]);
  for (const other of ['src/A_b%file.ts', 'src/aXb%file.ts', 'src/a_b%.ts', 'src']) {
    expect((await history({ path: other })).deliveries).toEqual([]);
  }
  const otherProject = await f.connection('Other project', { foreign: true });
  for (const query of [{ path: file }, { commit_sha: sha }]) {
    expect((await must(otherProject.pat, 'history_for', query)).deliveries).toEqual([]);
  }
  expect(await snapshot()).toEqual(prior);
});

it('separates released claims and checkpoint headers from changes, with only current run-linked reports', async () => {
  const f = await runFixture();
  const { pat } = f.agent;
  const start = () => must(pat, 'start_run', {
    request_id: randomUUID(), task: 'Ticketless task', repository_identity: repo,
    scope: [{ type: 'path', key: file, access: 'write' }],
  });
  const first = await start();
  await must(pat, 'finish_run', { run_id: first.runId });
  const { runId: run_id } = await start();
  await releaseGroundAfterCompletion(srv.db, f.receiver.id, {
    runId: run_id, teamId: f.team.id, projectId: f.project.id, installationId: f.agent.installationId,
  }, f.sessionId);
  const outcome = { request_id: randomUUID(), summary: 'Old result', category: 'Testing', status: 'in_progress' };
  const finished = await must(pat, 'finish_run', { run_id, outcome, checkpoint: {
    request_id: randomUUID(), kind: 'tested', repository_identity: repo, commit_sha: sha, worktree_clean: true,
    tests: [{ name: 'private test details', state: 'passed' }],
  } });
  const log_id = finished.outcome.entry.logId;
  const correction = {
    ...outcome, log_id, expected_revision: 1, run_id, request_id: randomUUID(), summary: '71 tests passed',
    status: 'completed', decisions: ['Keep the fixture'], outputs: ['Report saved'],
  };
  await must(pat, 'log_project_work', correction);
  await must(pat, 'log_project_work', { ...outcome, request_id: randomUUID(), summary: file + ' mentioned in passing' });
  const byPath = await must(pat, 'history_for', { path: file, limit: 1 });
  expect(byPath).toMatchObject({
    deliveries: [], claims: [{ source: 'released', run_status: 'completed', run_id }], checkpoints: [], truncated: true, truncated_sections: ['claims'],
    reports: [{ log_id, revision: 2, run_id, agent: finished.outcome.entry.agent, username: f.receiver.username,
      summary: correction.summary, category: correction.category, decisions: correction.decisions, outputs: correction.outputs }],
  });
  // An imported checkpoint in the same project and run, but for a different repository.
  await srv.db.insert(runCheckpoints).values({
    teamId: f.team.id, projectId: f.project.id, installationId: f.agent.installationId, runId: run_id, kind: 'tested',
    repositoryIdentity: 'github.com/example/other', commitSha: sha, requestId: randomUUID(), requestHash: randomUUID(),
    worktreeClean: true, tests: [],
  });
  const byCommit = await must(pat, 'history_for', { commit_sha: sha.toUpperCase() });
  expect(byCommit).toMatchObject({
    query: { commit_sha: sha }, claims: [], deliveries: [], reports: byPath.reports,
    checkpoints: [{ run_id, kind: 'tested', repository_identity: repo, commit_sha: sha }],
  });
  expect(JSON.stringify(byCommit)).not.toContain('private test details');
  const otherProject = await f.connection('Other project', { foreign: true });
  for (const query of [{ path: file }, { commit_sha: sha }]) {
    expect(await must(otherProject.pat, 'history_for', query)).toMatchObject({ claims: [], checkpoints: [], reports: [] });
  }
  await must(pat, 'log_project_work', { ...correction, request_id: randomUUID(), expected_revision: 2, run_id: first.runId });
  expect((await must(pat, 'history_for', { commit_sha: sha })).reports).toEqual([]);
});

it('requires exactly one safe selector and enforces project, principal and entitlement boundaries', async () => {
  const f = await seedWorkQuestionFixture(srv.db, env);
  const { pat } = f.agent;
  const foreign = await f.connection('Other project', { foreign: true });
  const analyst = await f.connection('Analyst', { analyst: true });
  const team = await f.connection('Workspace credential');
  await srv.db.update(tokens).set({ scope: 'team', projectId: null }).where(eq(tokens.id, team.tokenId));
  const select = { path: file };
  for (const invalid of [
    {}, { ...select, commit_sha: sha }, { commit_sha: 'abcdef1' }, { path: '../src/file.ts' }, { path: 'src/.env' },
    { ...select, limit: 0 }, { ...select, limit: 11 }, { ...select, project: f.otherProject.slug },
    { ...select, team: 'different-workspace' },
  ]) expect((await call(pat, 'history_for', invalid)).failed).toBe(true);
  expect((await call(analyst.pat, 'history_for', select)).failed).toBe(true);
  expect((await call(team.pat, 'history_for', select)).failed).toBe(true);
  expect(await must(team.pat, 'history_for', { ...select, project: f.project.slug })).toMatchObject({ project: f.project.slug });
  expect((await call(foreign.pat, 'history_for', { ...select, project: f.project.slug })).failed).toBe(true);
  expect(await must(foreign.pat, 'history_for', select)).toMatchObject({
    project: f.otherProject.slug, deliveries: [], reports: [], claims: [], checkpoints: [],
  });
  expect(await must(pat, 'history_for', select)).toMatchObject({ project: f.project.slug });
  narrowedId = f.team.id;
  const gated = await call(pat, 'history_for', select);
  expect(gated.failed).toBe(true);
  expect(gated.text).toContain(EVIDENCE_NOT_INCLUDED);
});
