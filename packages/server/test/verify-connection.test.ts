import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { agentRuns, connectionChecks, projects, teams } from '../src/db/schema';
import { CHECK_MINUTES, issueCheck, readCheck } from '../src/domain/connectionChecks';
import { loadEnv } from '../src/env';
import { startServer, type StartedServer } from '../src/server';

const repo = 'github.com/example/parcel-desk';
const team = 'connection-lab';
const page = '/app/teams/connection-lab/projects/parcel-desk/connections';
const dataDir = mkdtempSync(path.join(tmpdir(), 'stma-verify-'));
let srv: StartedServer;
let cookie = '';
let projectId: string;
let otherProjectId: string;
let rpcId = 0;

const form = (route: string, fields: Record<string, string>) => fetch(srv.url + route, {
  method: 'POST', headers: { cookie }, body: new URLSearchParams(fields), redirect: 'manual',
});
const connections = () => fetch(srv.url + page, { headers: { cookie } });

beforeAll(async () => {
  srv = await startServer(loadEnv({
    host: '127.0.0.1', port: 0, nodeEnv: 'test', devMode: true,
    databaseUrl: undefined, pgliteDir: dataDir, baseUrl: '',
  }));
  const login = await form('/auth/dev', { username: 'connection-lead' });
  cookie = login.headers.getSetCookie().map((item) => item.split(';')[0]).join('; ');
  expect((await form('/app/teams', { name: 'Connection Lab' })).status).toBe(302);
  const [workspace] = await srv.db.select().from(teams).where(eq(teams.slug, team));
  const [project, other] = await srv.db.insert(projects).values([
    { teamId: workspace!.id, name: 'Parcel Desk', slug: 'parcel-desk', repositoryIdentity: repo },
    { teamId: workspace!.id, name: 'Another', slug: 'another' },
  ]).returning();
  projectId = project!.id;
  otherProjectId = other!.id;
});

afterAll(async () => {
  await srv?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function rpc(token: string, method: string, params: Record<string, unknown>) {
  const res = await fetch(srv.url + '/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: 'Bearer ' + token,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  expect(res.status).toBe(200);
  const response = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
  return response.result;
}

async function call(token: string, name: string, args: Record<string, unknown> = {}, failure?: RegExp) {
  const result = await rpc(token, 'tools/call', { name, arguments: args });
  const message = result.content[0]!.text;
  if (failure) {
    expect(result.isError, message).toBe(true);
    expect(message).toMatch(failure);
    return;
  }
  expect(result.isError, message).toBeFalsy();
  return JSON.parse(message);
}

async function connect(name: string) {
  const html = await (await form('/app/tokens', {
    mode: 'terminal', name, device: 'mac', client: 'codex', access: 'project:' + projectId,
  })).text();
  const code = /stma_enroll_[a-f0-9]{40}/.exec(html)?.[0];
  expect(code).toBeTruthy();
  const res = await fetch(srv.url + '/api/agent-enrollments/redeem', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, protocolVersion: 2, via: 'terminal' }),
  });
  const { token, installation } = await res.json() as { token: string; installation: { id: string } };
  await rpc(token, 'initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: 'test' },
  });
  return { token, installationId: installation.id };
}

function referenceFor(html: string, id: string) {
  const panel = html.split('id="check-' + id + '"')[1]?.split('</details>')[0];
  const ref = /[a-f0-9-]{36}\.\d{13}\.[\w-]{43}/.exec(panel ?? '')?.[0];
  expect(ref, panel ?? 'No verification panel for this installation').toBeTruthy();
  return ref!;
}

it('binds a short-lived reference to one server, credential, installation and project', () => {
  const target = { key: randomUUID(), server: srv.url, installationId: randomUUID(), projectId, tokenHash: randomUUID() };
  const now = Date.now();
  const { id, check } = issueCheck(target, now);
  expect(readCheck(target, check, now)).toEqual({ id, at: now });
  expect(readCheck(target, check, now + CHECK_MINUTES * 60_000)).toBeNull();
  expect(readCheck(target, check, now - 1)).toBeNull();
  for (const key of Object.keys(target)) {
    expect(readCheck({ ...target, [key]: randomUUID() }, check, now)).toBeNull();
  }
});

it('opens on the client picker and gives each client a distinct destination and a way back', async () => {
  const res = await connections();
  expect(res.headers.get('cache-control')).toContain('no-store');
  const html = await res.text();
  const initial = html.split('data-initial=""');
  expect(initial).toHaveLength(2);
  const picker = initial[1]!.split('</section>')[0]!;
  expect(picker).toContain('Which agent are you connecting?');
  expect(picker).not.toMatch(/data-copy=|<form/);
  for (const id of ['codex', 'claude-code', 'other-client', 'claude-app', 'chatgpt', 'grok-bot']) {
    expect(picker).toContain('href="#' + id + '"');
    expect(html).toContain('id="' + id + '"');
  }
  const oauth = html.split('id="codex-oauth"')[1]!.split('</section>')[0]!;
  expect(oauth.match(/data-copy=/g)).toHaveLength(1);
  expect(oauth).toContain('href="#codex"');
  expect(oauth).toContain('href="#codex-alternate"');
  expect(oauth).toContain('reload or restart the target task once');
  expect(oauth).not.toContain('Claude Code');
  expect(html).toContain('refuses a duplicate entry name or the same MCP address');
});

it('separates client activation from a matching, replay-safe tool call and starts no work', async () => {
  const first = await connect('codex-first');
  const other = await connect('codex-other');
  const me = await call(first.token, 'whoami');
  expect(me.connectionGuide).toMatchObject({ server: srv.url, setup: srv.url + page + '#connect', scope: 'project' });
  expect(JSON.stringify(me.connectionGuide)).not.toContain(otherProjectId);
  expect(me.credential.installationId).toBe(first.installationId);
  const listing = await call(first.token, 'list_projects', { team });
  expect(listing.projects).toMatchObject([{ id: projectId, repositoryIdentity: repo }]);
  const policy = await call(first.token, 'get_policy', { team, project: projectId });
  const pending = await (await connections()).text();
  expect(pending).toContain('chat check pending');
  expect(pending).toContain('2 Codex registrations in this workspace on this server.');
  expect(pending).not.toContain('Last matching check');
  expect(pending).not.toContain(first.token);
  const differentPage = page.replace('parcel-desk', 'another');
  const different = await (await fetch(srv.url + differentPage, { headers: { cookie } })).text();
  expect(different).toContain('2 limited to other projects');
  expect(different).not.toContain(first.installationId);
  expect(different).toContain('Set Git origin on the project');
  const args = {
    check: referenceFor(pending, first.installationId), installation_id: first.installationId,
    project_id: projectId, repository_identity: repo, policy_hash: policy.hash,
  };
  const reject = (override: Record<string, unknown>, message: RegExp, token = first.token) =>
    call(token, 'verify_connection', { ...args, ...override }, message);
  await reject({ project_id: 'bad-id' }, /project_id/);
  await reject({ project_id: otherProjectId }, /visible to this credential/);
  await reject({ installation_id: other.installationId }, /installation/);
  await reject({ installation_id: other.installationId }, /another connection/, other.token);
  await reject({ check: args.check + 'x' }, /another connection/);
  await reject({ policy_hash: '0'.repeat(64) }, /effective policy/);
  await reject({ repository_identity: repo + '-fork' }, /repository/);
  await reject({ repository_identity: 'https://example@' + repo }, /repository/);
  await reject({ username: 'someone-else' }, /username/);
  expect(await srv.db.select().from(connectionChecks)).toHaveLength(0);

  const saved = await call(first.token, 'verify_connection', args);
  expect(saved).toMatchObject({
    checkId: args.check.split('.')[0], installationId: first.installationId, projectId,
    username: 'connection-lead', policy: 'defaults', replayed: false,
    fromProjectSeconds: expect.any(Number), fromConnectionSeconds: expect.any(Number),
  });
  const retry = await call(first.token, 'verify_connection', args);
  expect(retry).toEqual({ ...saved, replayed: true });
  const checked = await (await connections()).text();
  expect(checked).toContain('Last matching check');
  expect(checked).toContain(saved.checkId);
  expect(checked).toContain('chat check pending');
  const newer = await call(first.token, 'verify_connection', { ...args, check: referenceFor(checked, first.installationId) });
  expect(newer.firstAt).toEqual(saved.firstAt);
  expect(newer.checkId).not.toEqual(saved.checkId);
  expect(Date.parse(newer.lastAt)).toBeGreaterThan(Date.parse(saved.lastAt));
  await reject({}, /superseded/);
  const receipts = await srv.db.select().from(connectionChecks);
  expect(receipts).toHaveLength(1);
  expect(receipts[0]!.lastAt.toISOString()).toBe(newer.lastAt);
  expect(await srv.db.select().from(agentRuns)).toHaveLength(0);
});
