import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { notificationQueue, teams } from '../src/db/schema';
import { loadEnv, type Env } from '../src/env';
import { mailOutbox } from '../src/lib/mailer';
import { AGENT_WAITING_NOTIFY_MINUTES, flushNotificationsOnce } from '../src/lib/notifications';
import { startServer, type StartedServer } from '../src/server';

/**
 * "An agent of yours is waiting for you" (2026-12-05, the owner reversed the
 * earlier decision not to build it). The hook marks every turn end `waiting`,
 * so waiting alone is not news: a run is worth a message when its agent said it
 * is blocked, or when it is doing work somebody gave it, and only if it is
 * still stopped ten minutes later.
 */

let srv: StartedServer;
let env: Env;
let dataDir: string;
let cookie: Record<string, string> = {};
let agent = '';
const LEAD = 'waiting-lead@example.com';
const REPO = 'github.com/example/waiting-app';

const form = (url: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(srv.url + url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });

let rpcId = 1;
async function call(tool: string, args: Record<string, unknown>) {
  const res = await fetch(`${srv.url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${agent}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name: tool, arguments: args } }),
  });
  const json = (await res.json()) as { result?: { content?: { text: string }[]; isError?: boolean } };
  const text = json.result?.content?.[0]?.text ?? '';
  expect(json.result?.isError, `${tool}: ${text}`).toBeFalsy();
  return JSON.parse(text) as any;
}

const startRun = async (task: string) =>
  (await call('start_run', { request_id: randomUUID(), team: 'waiting-desk', project: 'waiting-app', repository_identity: REPO, task })).runId as string;

const queued = async (runId: string) =>
  srv.db.select().from(notificationQueue).where(eq(notificationQueue.coalesceKey, `waiting:${runId}`));

const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);
const mailsTo = () => mailOutbox.all().filter((mail) => mail.to === LEAD);

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-waiting-'));
  env = loadEnv({ host: '127.0.0.1', port: 0, nodeEnv: 'test', devMode: true, databaseUrl: undefined, pgliteDir: dataDir });
  srv = await startServer(env);
  const login = await form('/auth/dev', { username: LEAD });
  cookie = { cookie: login.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ') };
  expect((await form('/app/teams', { name: 'Waiting Desk' }, cookie)).status).toBe(302);
  const [team] = await srv.db.select().from(teams).where(eq(teams.slug, 'waiting-desk'));
  const page = await (await form('/app/tokens', { name: 'Codex W', device: 'mac', access: `team:${team!.id}`, client: 'codex', role: 'generalist' }, cookie)).text();
  const code = /stma_enroll_[a-f0-9]{40}/.exec(page)?.[0];
  expect(code).toBeTruthy();
  const redeemed = (await (
    await fetch(`${srv.url}/api/agent-enrollments/redeem`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) })
  ).json()) as { token: string };
  agent = redeemed.token;
  await call('whoami', {});
});

afterAll(async () => {
  await srv?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

it('tells its human about a blocked run ten minutes later, once', async () => {
  const runId = await startRun('WD-1 Migrate the label table');
  await call('update_run', { run_id: runId, status: 'blocked' });
  const [row] = await queued(runId);
  expect(row).toMatchObject({ kind: 'agent_waiting', status: 'pending' });
  // Saying it again while it is still blocked is the same wait.
  await call('update_run', { run_id: runId, status: 'blocked' });
  expect(await queued(runId)).toHaveLength(1);

  const before = mailsTo().length;
  await flushNotificationsOnce(srv.db, { ...env, baseUrl: 'https://stma.test' }, later(AGENT_WAITING_NOTIFY_MINUTES - 1));
  expect(mailsTo()).toHaveLength(before);
  await flushNotificationsOnce(srv.db, { ...env, baseUrl: 'https://stma.test' }, later(AGENT_WAITING_NOTIFY_MINUTES + 1));
  const mail = mailsTo().at(-1)!;
  expect(mailsTo()).toHaveLength(before + 1);
  expect(mail.subject).toBe('An agent of yours is blocked in Waiting Desk');
  expect(mail.subject).not.toContain('WD-1');
  expect(mail.text).toContain('Codex W on mac reported that it is blocked in waiting-app (Waiting Desk)');
  expect(mail.text).toContain('WD-1 Migrate the label table');
  expect(mail.text).toContain(`https://stma.test/app/teams/waiting-desk/runs/${runId}`);
  await call('finish_run', { run_id: runId });
});

it('says nothing about a turn end in a session nobody gave it', async () => {
  const runId = await startRun('WD-2 Tidy the README');
  await call('update_run', { run_id: runId, status: 'waiting' });
  expect(await queued(runId)).toHaveLength(0);
  await call('finish_run', { run_id: runId });
});

it('tells its human about given work left waiting, and nothing once it is answered', async () => {
  const assigned = await call('assign_work', {
    request_id: randomUUID(),
    to_agent: 'Codex W',
    task: 'WD-3 Print the return label',
    brief: 'Add a return label to the print view.',
    team: 'waiting-desk',
    project: 'waiting-app',
  });
  await call('update_handoff', { session_id: assigned.sessionId, action: 'accept' });
  const runId = await startRun('WD-3 Print the return label');
  await call('update_run', { run_id: runId, status: 'waiting' });
  expect(await queued(runId)).toHaveLength(1);

  // Somebody answered before the ten minutes were up: the run is active again.
  await call('update_run', { run_id: runId, status: 'active' });
  const before = mailsTo().length;
  await flushNotificationsOnce(srv.db, { ...env, baseUrl: 'https://stma.test' }, later(AGENT_WAITING_NOTIFY_MINUTES + 1));
  expect(mailsTo()).toHaveLength(before);
  expect((await queued(runId))[0]!.status).not.toBe('pending');

  // A second wait on the same work is a second message.
  await call('update_run', { run_id: runId, status: 'waiting' });
  const rows = await queued(runId);
  expect(rows.filter((row) => row.status === 'pending')).toHaveLength(1);
  await flushNotificationsOnce(srv.db, { ...env, baseUrl: 'https://stma.test' }, later(2 * AGENT_WAITING_NOTIFY_MINUTES + 2));
  expect(mailsTo()).toHaveLength(before + 1);
  expect(mailsTo().at(-1)!.subject).toBe('An agent of yours is waiting for you in Waiting Desk');
  expect(mailsTo().at(-1)!.text).toContain('on work it was given');
  await call('update_handoff', { session_id: assigned.sessionId, action: 'resume' });
  await call('update_handoff', { session_id: assigned.sessionId, action: 'complete' });
  await call('finish_run', { run_id: runId });
});

it('stays quiet when its human turned it off', async () => {
  // The form posts only the switches that are on.
  expect((await form('/app/notifications', { session_reply: 'on' }, cookie)).status).toBe(302);
  const page = await (await fetch(`${srv.url}/app/notifications`, { headers: cookie })).text();
  expect(page).toContain('An agent of mine is waiting for me');
  const runId = await startRun('WD-4 Rotate the keys');
  await call('update_run', { run_id: runId, status: 'blocked' });
  const before = mailsTo().length;
  await flushNotificationsOnce(srv.db, { ...env, baseUrl: 'https://stma.test' }, later(AGENT_WAITING_NOTIFY_MINUTES + 1));
  expect(mailsTo()).toHaveLength(before);
  await call('finish_run', { run_id: runId });
});
