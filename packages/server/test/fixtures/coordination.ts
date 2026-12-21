import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect } from 'vitest';
import { teams } from '../../src/db/schema';
import { loadEnv, type Env } from '../../src/env';
import { startServer, type StartedServer } from '../../src/server';
import { seedWorkQuestionFixture, type QuestionFixture } from './workQuestions';

export const repo = 'github.com/example/questions';
export const sha = 'a'.repeat(40);
export function coordination(overrides: Partial<Env> = {}) {
  const env = loadEnv({
    port: 0, host: '127.0.0.1', baseUrl: 'http://127.0.0.1:0', nodeEnv: 'test', devMode: true, databaseUrl: undefined,
    hosted: true, betaUnmetered: false, ...overrides,
  });
  let srv: StartedServer;
  let dir: string;
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'stma-coordination-'));
    srv = await startServer({ ...env, pgliteDir: dir });
  });
  afterAll(async () => {
    await srv?.close();
    if (dir && path.resolve(dir).startsWith(path.resolve(tmpdir()) + path.sep)) rmSync(dir, { recursive: true, force: true });
  });
  async function fixture(client?: string) {
    const f = await seedWorkQuestionFixture(srv.db, env, client);
    await srv.db.update(teams).set({ plan: 'team' }).where(eq(teams.id, f.team.id));
    return f;
  }
  function http(url: string, options: RequestInit = {}) {
    return fetch(srv.url + url, { ...options, redirect: 'manual' });
  }
  async function rpc(pat: string, method: string, params: any = {}, headers: Record<string, string> = {}) {
    const modern = method.startsWith('events/') || method === 'server/discover' || headers['mcp-protocol-version'];
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {} };
    const result = await http('/mcp', { method: 'POST', headers: {
      authorization: 'Bearer ' + pat, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(modern ? { 'mcp-method': method, 'mcp-protocol-version': '2026-07-28' } : {}),
      ...(modern && (method === 'events/poll' || method === 'tools/call') ? { 'mcp-name': params.name } : {}), ...headers,
    }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method,
      params: modern ? { _meta: meta, ...params } : params }) });
    const body = await result.text();
    try { return { status: result.status, ...JSON.parse(body) }; } catch { return { status: result.status, body }; }
  }
  async function call(pat: string, tool: string, args: Record<string, unknown>, expectFailure = false) {
    const response = await rpc(pat, 'tools/call', { name: tool, arguments: args });
    const text = response.result?.content?.[0]?.text ?? response.error?.message ?? response.body ?? '';
    const failed = response.status !== 200 || !!response.result?.isError || !!response.error;
    expect(failed, tool + ' ' + text).toBe(expectFailure);
    return expectFailure ? text : JSON.parse(text);
  }
  async function start(f: QuestionFixture, repository = repo) {
    await call(f.agent.pat, 'update_handoff', { session_id: f.sessionId, action: 'accept' });
    const started = await call(f.agent.pat, 'start_run', { request_id: randomUUID(), repository_identity: repository,
      work_id: f.workId, expected_spec_revision: f.revision, branch: 'main' });
    await call(f.agent.pat, 'update_handoff', { session_id: f.sessionId, action: 'resume' });
    return started;
  }
  async function submission(f: QuestionFixture, run: any, repository = repo) {
    const before = await call(f.agent.pat, 'get_work', { work_id: f.workId });
    return { request_id: randomUUID(), work_id: f.workId, expected_version: before.version, spec_revision: f.revision,
      run_id: run.runId, generation: run.generation,
      artifacts: [{ kind: 'code', repository_identity: repository, commit_sha: sha, note: 'prior-author-note', integrity: {
        version: 1, repository_identity: repository, head_sha: sha, base_sha: 'b'.repeat(40), total_paths: 1,
        files: [{ path: 'src/cart.ts', scan: 'text', skips_added: 1, assertions_removed: 0, suppressions_added: 0 }],
      } }], note: 'prior-submission-note',
      evidence: [{ criterion_id: 'c1', assertion: 'pass', source_kind: 'agent_report', source_ref: 'npm test', source_version: sha }],
    };
  }
  async function submit(f: QuestionFixture, repository = repo) {
    const run = await start(f, repository);
    return call(f.agent.pat, 'submit_work', await submission(f, run, repository));
  }
  const browser = (sid: string, url: string, values?: Record<string, string>, origin = srv.url) =>
    http(url, { headers: { cookie: 'sid=' + sid, origin }, ...(values ? { method: 'POST', body: new URLSearchParams(values) } : {}) });
  return { get db() { return srv.db; }, get url() { return srv.url; }, env, fixture, http, browser, rpc, call, start, submit, submission };
}
