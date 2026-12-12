import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { projects, teamIntegrations, teams } from '../src/db/schema';
import { guessTracker } from '../src/domain/tickets';
import { loadEnv } from '../src/env';
import { linearOutbox, parseLinearIssueRef } from '../src/lib/linear';
import { startServer, type StartedServer } from '../src/server';

/**
 * Linear as a tracker a lead can pick a ticket from (2026-12-05): connect with
 * a personal API key, verified at the form; browse and search open issues on a
 * project's Assign work form; read the picked issue into the brief. Read only.
 * The memory transport answers in Linear's GraphQL wire shape.
 */

let srv: StartedServer;
let dataDir: string;
let cookie = '';
let agentInstallation = '';
const KEY = 'lin_api_' + 'k'.repeat(40);

const form = (url: string, body: Record<string, string>, jar = cookie) =>
  fetch(srv.url + url, {
    method: 'POST',
    headers: { cookie: jar, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });
const page = async (url: string) => (await fetch(srv.url + url, { headers: { cookie } })).text();
const bandOf = (res: Response) => decodeURIComponent(res.headers.get('location') ?? '');
const project = (query = '') => page(`/app/teams/linear-desk/projects/label-app${query}`);

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-linear-'));
  srv = await startServer(loadEnv({ host: '127.0.0.1', port: 0, nodeEnv: 'test', devMode: true, databaseUrl: undefined, pgliteDir: dataDir }));
  const login = await form('/auth/dev', { username: 'linear-lead' }, '');
  cookie = login.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ');
  await form('/app/teams', { name: 'Linear Desk' });
  const [team] = await srv.db.select().from(teams).where(eq(teams.slug, 'linear-desk'));
  await srv.db.insert(projects).values({ teamId: team!.id, name: 'label-app', slug: 'label-app', repositoryIdentity: 'github.com/example/label-app' });
  const prompt = await (await form('/app/tokens', { name: 'Codex L', device: 'mac', client: 'codex', role: 'generalist', access: `team:${team!.id}` })).text();
  const code = /stma_enroll_[a-f0-9]{40}/.exec(prompt)?.[0];
  const redeemed = (await (await fetch(srv.url + '/api/agent-enrollments/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) })).json()) as { token: string; installation: { id: string } };
  agentInstallation = redeemed.installation.id;
  await fetch(srv.url + '/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${redeemed.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } }),
  });
});

afterAll(async () => {
  linearOutbox.clear();
  await srv?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  linearOutbox.clear();
  linearOutbox.seedIssues([
    ...Array.from({ length: 22 }, (_, index) => ({ identifier: `ENG-${index + 1}`, title: `Open issue ${index + 1}`, updatedAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString() })),
    { identifier: 'ENG-40', title: 'Split the label printer queue', stateType: 'started', updatedAt: '2026-11-01T00:00:00.000Z' },
    { identifier: 'ENG-41', title: 'Label printer driver, already done', stateType: 'completed' },
    { identifier: 'OPS-3', title: 'Rotate the printer certificates' },
  ]);
});

it('reads the shapes a Linear issue is named by', () => {
  expect(parseLinearIssueRef('linear:eng-42')).toEqual({ identifier: 'ENG-42', urlKey: null });
  expect(parseLinearIssueRef('https://linear.app/acme/issue/ENG-42/fix-the-printer')).toEqual({ identifier: 'ENG-42', urlKey: 'acme' });
  expect(parseLinearIssueRef('ENG-42')).toEqual({ identifier: 'ENG-42', urlKey: null });
  expect(parseLinearIssueRef('https://evil.example/acme/issue/ENG-42')).toBeNull();
  // A bare key is Jira's where Jira is connected; a prefix or a link is never.
  expect(guessTracker('ENG-42', ['linear'])).toBe('linear');
  expect(guessTracker('ENG-42', ['jira', 'linear'])).toBe('jira');
  expect(guessTracker('linear:ENG-42', ['jira', 'linear'])).toBe('linear');
  expect(guessTracker('https://linear.app/acme/issue/ENG-42', ['jira'])).toBe('linear');
});

it('verifies the key at the form and stores the workspace it opens, never the key', async () => {
  linearOutbox.seedAuthFailure(true);
  const refused = await form('/app/teams/linear-desk/integrations/linear', { action: 'save', token: 'lin_api_wrong' });
  expect(bandOf(refused)).toContain('Not saved. Linear refused the key');
  expect(await srv.db.select().from(teamIntegrations).where(eq(teamIntegrations.provider, 'linear'))).toHaveLength(0);
  linearOutbox.seedAuthFailure(false);

  const badTeam = await form('/app/teams/linear-desk/integrations/linear', { action: 'save', token: KEY, team_key: 'not a key' });
  expect(bandOf(badTeam)).toContain('A Linear team key is letters and digits');

  const saved = await form('/app/teams/linear-desk/integrations/linear', { action: 'save', token: KEY });
  expect(bandOf(saved)).toContain('Connected to the Acme Linear workspace as Test Person');
  const [row] = await srv.db.select().from(teamIntegrations).where(eq(teamIntegrations.provider, 'linear'));
  expect(row!.repo).toBe('acme');
  const html = await page('/app/teams/linear-desk?tab=integrations');
  expect(html).toContain('Connected to the <b class="mono">acme</b> workspace');
  expect(html).not.toContain(KEY);
  expect(linearOutbox.all().map((call) => call.operation)).toEqual(['StmaViewer', 'StmaViewer']);
});

it('lets a lead browse and search open issues, and assign from one', async () => {
  await form('/app/teams/linear-desk/integrations/linear', { action: 'save', token: KEY });
  linearOutbox.clear();
  linearOutbox.seedIssues([
    ...Array.from({ length: 22 }, (_, index) => ({ identifier: `ENG-${index + 1}`, title: `Open issue ${index + 1}`, updatedAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString() })),
    { identifier: 'ENG-40', title: 'Split the label printer queue', stateType: 'started', updatedAt: '2026-11-01T00:00:00.000Z' },
    { identifier: 'ENG-41', title: 'Label printer driver, already done', stateType: 'completed' },
  ]);

  const plain = await project();
  expect(plain).toContain('Browse Linear');
  expect(linearOutbox.all()).toHaveLength(0);

  const list = await project('?pick=linear');
  expect(list).toContain('Open issue 22');
  expect(list).not.toContain('Open issue 2<');
  expect(list).toContain('linear%3AENG-22');
  expect(list).toContain('The 20 most recently updated open issues in the acme Linear workspace');

  const found = await project('?pick=linear&q=label%20printer');
  expect(found).toContain('Split the label printer queue');
  expect(found).not.toContain('already done');
  expect(found).toContain('Linear searched the titles of every open issue');
  const search = linearOutbox.all().at(-1)!;
  expect(search.variables.filter).toMatchObject({ title: { containsIgnoreCase: 'label printer' }, state: { type: { nin: ['completed', 'canceled'] } } });

  const created = await form('/app/teams/linear-desk/projects/label-app/assign', {
    agent: agentInstallation,
    ticket: 'linear:ENG-40',
    task: '',
    brief: '',
    steps: '',
    branch: '',
  });
  expect(created.status, bandOf(created)).toBe(302);
  const session = /assigned=([0-9a-f-]{36})/.exec(created.headers.get('location') ?? '')?.[1];
  const thread = await page(`/app/sessions/${session}`);
  expect(thread).toContain('Split the label printer queue');
  expect(thread).toContain('https://linear.app/acme/issue/ENG-40/');
});

it('narrows to one team and refuses an issue outside it, or a link into another workspace', async () => {
  await form('/app/teams/linear-desk/integrations/linear', { action: 'save', token: '', team_key: 'ops' });
  const narrowed = await project('?pick=linear');
  expect(narrowed).toContain('Rotate the printer certificates');
  expect(narrowed).not.toContain('Open issue 1<');
  expect(narrowed).toContain('the OPS team in Linear');

  const outside = await form('/app/teams/linear-desk/projects/label-app/assign', { agent: agentInstallation, ticket: 'linear:ENG-40', task: '', brief: '', steps: '', branch: '' });
  expect(decodeURIComponent(await outside.text()) + bandOf(outside)).toContain('ENG-40 is not in the OPS team');

  const elsewhere = await form('/app/teams/linear-desk/projects/label-app/assign', { agent: agentInstallation, ticket: 'https://linear.app/other/issue/OPS-3/x', task: '', brief: '', steps: '', branch: '' });
  expect(decodeURIComponent(await elsewhere.text()) + bandOf(elsewhere)).toContain('the other Linear workspace');

  const removed = await form('/app/teams/linear-desk/integrations/linear', { action: 'remove' });
  expect(bandOf(removed)).toContain('Linear disconnected.');
  expect(await project()).not.toContain('Browse Linear');
});
