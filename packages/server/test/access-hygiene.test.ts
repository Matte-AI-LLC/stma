import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { agentInstallations, projects, teams, tokens } from '../src/db/schema';
import { accessHygiene, IDLE_DAYS, UNUSED_DAYS } from '../src/domain/accessHygiene';
import { loadEnv } from '../src/env';
import { startServer, type StartedServer } from '../src/server';

/**
 * Access hygiene on Agent connections: a person's own connections that are
 * quiet, never used, or reach further than STMA has seen them used. Read from
 * what is already recorded; suggestions only.
 */

let srv: StartedServer;
let dataDir: string;
let cookie = '';
let teamId = '';
let projectId = '';
const REPO = 'github.com/example/hygiene-app';
const DAY = 86_400_000;

const form = (pathname: string, body: Record<string, string>, jar = cookie) =>
  fetch(srv.url + pathname, {
    method: 'POST',
    headers: { cookie: jar, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });
const page = async (pathname: string) => (await fetch(srv.url + pathname, { headers: { cookie } })).text();

async function connect(name: string, access: string, client = 'claude-code') {
  const prompt = await form('/app/tokens', { name, device: 'laptop', client, role: 'generalist', access });
  const code = /stma_enroll_[a-f0-9]{40}/.exec(await prompt.text())?.[0];
  expect(code, name).toBeTruthy();
  const redeemed: any = await (
    await fetch(srv.url + '/api/agent-enrollments/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, protocolVersion: 2 }),
    })
  ).json();
  // A legacy setup is confirmed by the client's first whoami, as a real client does.
  const who = await fetch(srv.url + '/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${redeemed.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } }),
  });
  expect(who.status, name).toBe(200);
  return { token: redeemed.token as string, installationId: redeemed.installation.id as string };
}

const call = (bearer: string, endpoint: string, body: unknown) =>
  fetch(srv.url + endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const tokenRow = async (installationId: string) => {
  const [installation] = await srv.db.select().from(agentInstallations).where(eq(agentInstallations.id, installationId));
  const [token] = await srv.db.select().from(tokens).where(eq(tokens.id, installation!.tokenId!));
  return token!;
};

/** Moves a connection's whole recorded life back in time, as if it were made `days` ago. */
async function age(installationId: string, days: number, contactDaysAgo: number | null) {
  const token = await tokenRow(installationId);
  const created = new Date(Date.now() - days * DAY);
  const contact = contactDaysAgo === null ? null : new Date(Date.now() - contactDaysAgo * DAY);
  await srv.db
    .update(tokens)
    .set({ createdAt: created, activatedAt: created, lastUsedAt: contact })
    .where(eq(tokens.id, token.id));
  await srv.db
    .update(agentInstallations)
    .set({ createdAt: created, lastSeenAt: contact ?? created })
    .where(eq(agentInstallations.id, installationId));
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-hygiene-'));
  srv = await startServer(
    loadEnv({ host: '127.0.0.1', port: 0, nodeEnv: 'test', devMode: true, databaseUrl: undefined, pgliteDir: dataDir }),
  );
  const login = await form('/auth/dev', { username: 'tidy-owner' }, '');
  cookie = login.headers.getSetCookie().map((item) => item.split(';')[0]).join('; ');
  expect((await form('/app/teams', { name: 'Tidy Lab' })).status).toBe(302);
  const [team] = await srv.db.select().from(teams).where(eq(teams.slug, 'tidy-lab'));
  teamId = team!.id;
  const [project] = await srv.db
    .insert(projects)
    .values({ teamId, name: 'hygiene-app', slug: 'hygiene-app', repositoryIdentity: REPO })
    .returning();
  projectId = project!.id;
});

afterAll(async () => {
  await srv?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

it('names the quiet, the never used and the broader than its use, and nothing else', async () => {
  const abandoned = await connect('abandoned-setup', `project:${projectId}`);
  await age(abandoned.installationId, UNUSED_DAYS + 2, null);
  const quiet = await connect('old-laptop', `team:${teamId}`);
  await age(quiet.installationId, 90, IDLE_DAYS + 5);
  const broad = await connect('everywhere-agent', 'personal');
  // Used, and only ever in one project of one workspace.
  const started = await call(broad.token, '/api/agent/runs/start', {
    requestId: randomUUID(),
    installationId: broad.installationId,
    team: 'tidy-lab',
    project: 'hygiene-app',
    repositoryIdentity: REPO,
    worktree: '/work/hygiene-app',
    taskKey: 'HY-1',
  });
  expect(started.status).toBe(200);
  // A fresh project connection in use: nothing to say about it.
  const fine = await connect('daily-agent', `project:${projectId}`);
  expect((await call(fine.token, '/api/agent/runs/start', {
    requestId: randomUUID(),
    installationId: fine.installationId,
    team: 'tidy-lab',
    project: 'hygiene-app',
    repositoryIdentity: REPO,
    worktree: '/work/hygiene-app-2',
    taskKey: 'HY-2',
  })).status).toBe(200);

  const list = await srv.db.select().from(tokens);
  const suggestions = await accessHygiene(srv.db, list);
  // A connection's name carries its machine: 'laptop · old-laptop'.
  const byName = new Map(suggestions.map((suggestion) => [suggestion.token.name.split(' · ').pop()!, suggestion]));
  expect(byName.get('old-laptop')).toMatchObject({ kind: 'idle' });
  expect((byName.get('old-laptop') as { days: number }).days).toBeGreaterThanOrEqual(IDLE_DAYS);
  expect(byName.get('abandoned-setup')).toMatchObject({ kind: 'never_used' });
  expect(byName.get('everywhere-agent')).toMatchObject({
    kind: 'narrower',
    workspace: { slug: 'tidy-lab' },
    project: { slug: 'hygiene-app' },
  });
  expect(byName.has('daily-agent')).toBe(false);
  // The quiet ones come first: nobody is watching those.
  expect(suggestions.map((suggestion) => suggestion.kind)).toEqual(['idle', 'never_used', 'narrower']);

  const html = await page('/app/teams/tidy-lab/connections');
  expect(html).toContain('Connection review');
  expect(html).toContain('old-laptop');
  expect(html).toContain('No contact for');
  expect(html).toContain('never used');
  expect(html).toContain('Reaches every workspace you are in');
  expect(html).toContain('/app/teams/tidy-lab/projects/hygiene-app/connections#connect');
});

it('leaves revoked connections, setups still waiting and chat consoles alone', async () => {
  const revoked = await connect('revoked-agent', `team:${teamId}`);
  await age(revoked.installationId, 90, 60);
  const row = await tokenRow(revoked.installationId);
  await srv.db.update(tokens).set({ revokedAt: new Date() }).where(eq(tokens.id, row.id));
  // A personal Claude app connection is meant to follow its person everywhere.
  const chat = await connect('claude-app', 'personal', 'claude-app');
  await call(chat.token, '/api/agent/runs/start', {
    requestId: randomUUID(),
    installationId: chat.installationId,
    team: 'tidy-lab',
    project: 'hygiene-app',
    repositoryIdentity: REPO,
    worktree: '/work/chat',
    taskKey: 'HY-3',
  });
  const names = (await accessHygiene(srv.db, await srv.db.select().from(tokens))).map((suggestion) => suggestion.token.name.split(' · ').pop()!);
  expect(names).not.toContain('revoked-agent');
  expect(names).not.toContain('claude-app');
});
