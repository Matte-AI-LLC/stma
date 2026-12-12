import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  looksLikeCommandRule,
  matchCommandRules,
  parseCommandRule,
  parseCommandRules,
  simpleCommands,
} from '@bridge/shared';
import { mergeAdapterHooks } from '../../cli/src/adapters';
import { agentEvents, projects, teams } from '../src/db/schema';
import { loadEnv } from '../src/env';
import { POLICY_PACKS } from '../src/lib/policyPacks';
import { startServer, type StartedServer } from '../src/server';

/**
 * Command rules: the shell twin of content rules.
 *
 * "Never force-push" was a sentence an agent was trusted to follow, and some
 * clients route file work through the shell, past the file guard. A
 * `command:` deny line is checked by the hook before a shell command runs. This
 * file holds the grammar, the hook entry that sends shell tools to the guard,
 * and the server's refusal to record anything it did not publish; the shipped
 * runtime's stop is in `multi-device-topology.test.ts`, beside the content
 * rule's.
 */

const FORCE = 'command: "git push --force" # rewrites history others have pulled';

it('parses a command rule and leaves every other deny line a sentence', () => {
  expect(parseCommandRule(FORCE)).toEqual({
    rule: FORCE,
    text: 'git push --force',
    words: ['git', 'push', '--force'],
    reason: 'rewrites history others have pulled',
  });
  expect(parseCommandRule('command: "printenv"')).toMatchObject({ words: ['printenv'], reason: null });
  expect(parseCommandRule('command: git push --force')).toBeNull();
  expect(parseCommandRule('push to main')).toBeNull();
  expect(looksLikeCommandRule('command: git push --force')).toBe(true);
  expect(looksLikeCommandRule('content: "x"')).toBe(false);
  expect(parseCommandRules(['read secret values', FORCE, 'content: "Comic Sans"']).map((r) => r.text)).toEqual([
    'git push --force',
  ]);
});

it('matches every word, in order, as whole words, within one simple command', () => {
  const rules = parseCommandRules([
    FORCE,
    'command: "rm -rf /" # the whole filesystem',
    'command: "git branch -D" # unmerged work',
  ]);
  const hit = (command: string) => matchCommandRules(rules, command).map((rule) => rule.text);
  expect(hit('git push origin main --force')).toEqual(['git push --force']);
  expect(hit('cd app && git push --force')).toEqual(['git push --force']);
  // Quotes around a word are not a way past it.
  expect(hit('sh -c "git push --force"')).toEqual(['git push --force']);
  // A word is whole: the safer flag and a deeper path are other words.
  expect(hit('git push --force-with-lease')).toEqual([]);
  expect(hit('rm -rf /tmp/cache')).toEqual([]);
  expect(hit('rm -rf /')).toEqual(['rm -rf /']);
  // Words in different simple commands do not combine into a rule.
  expect(hit('git push; echo --force')).toEqual([]);
  expect(hit('git status | grep --force')).toEqual([]);
  // Case is kept: -d is the safe delete, -D the one the rule names.
  expect(hit('git branch -d feature')).toEqual([]);
  expect(hit('git branch -D feature')).toEqual(['git branch -D']);
  expect(simpleCommands('a b\nc && d || e | f ; g')).toEqual([['a', 'b'], ['c'], ['d'], ['e'], ['f'], ['g']]);
});

it('ships starter packs whose every line is a rule the guard reads', () => {
  expect(POLICY_PACKS.length).toBeGreaterThan(0);
  for (const pack of POLICY_PACKS) {
    expect(parseCommandRules(pack.lines)).toHaveLength(pack.lines.length);
    for (const line of pack.lines) expect(line).not.toContain('—');
  }
});

it('sends shell tools to the guard hook, beside the file tools', () => {
  const claude = mergeAdapterHooks('claude-code', {}, 'node runtime.mjs', 'native', { writeGuard: true });
  const claudeMatcher = new RegExp((claude.hooks as any).PreToolUse[0].matcher);
  for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell']) expect(claudeMatcher.test(tool)).toBe(true);
  expect(claudeMatcher.test('Read')).toBe(false);
  const codex = mergeAdapterHooks('codex', {}, 'node runtime.mjs', 'native', { writeGuard: true });
  const codexMatcher = new RegExp((codex.hooks as any).PreToolUse[0].matcher);
  for (const tool of ['apply_patch', 'Edit', 'Write', 'Bash']) expect(codexMatcher.test(tool)).toBe(true);
  // No guard, no PreToolUse at all: the shell guard rides the write guard's switch.
  expect((mergeAdapterHooks('claude-code', {}, 'node runtime.mjs', 'native', {}).hooks as any).PreToolUse).toBeUndefined();
});

// ------------------------------------------------------------------ over HTTP

let srv: StartedServer;
let dataDir: string;
let cookie = '';
const REPO = 'github.com/example/parcel-desk';
const WORKTREE = '/work/win/parcel-desk-claude1';
let agent = { token: '', id: '' };
let runId = '';

const form = (pathname: string, body: Record<string, string>, jar = cookie) =>
  fetch(srv.url + pathname, {
    method: 'POST',
    headers: { cookie: jar, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });
const api = (endpoint: string, body: unknown = {}) =>
  fetch(srv.url + endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${agent.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const page = async (pathname: string) => (await fetch(srv.url + pathname, { headers: { cookie } })).text();
const tool = async (name: string, args: Record<string, unknown>) => {
  const res = await fetch(srv.url + '/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${agent.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body: any = await res.json();
  return JSON.parse(body.result.content[0].text);
};

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-command-http-'));
  srv = await startServer(
    loadEnv({ host: '127.0.0.1', port: 0, nodeEnv: 'test', devMode: true, databaseUrl: undefined, pgliteDir: dataDir }),
  );
  const login = await form('/auth/dev', { username: 'shell-lead' }, '');
  cookie = login.headers.getSetCookie().map((item) => item.split(';')[0]).join('; ');
  expect((await form('/app/teams', { name: 'Shell Lab' })).status).toBe(302);
  const [team] = await srv.db.select().from(teams).where(eq(teams.slug, 'shell-lab'));
  const [project] = await srv.db
    .insert(projects)
    .values({ teamId: team!.id, name: 'parcel-desk', slug: 'parcel-desk', repositoryIdentity: REPO })
    .returning();
  const prompt = await form('/app/tokens', {
    name: 'claude-b1',
    device: 'win',
    client: 'claude-code',
    role: 'generalist',
    access: `project:${project!.id}`,
  });
  const code = /stma_enroll_[a-f0-9]{40}/.exec(await prompt.text())?.[0];
  expect(code).toBeTruthy();
  const redeemed: any = await (
    await fetch(srv.url + '/api/agent-enrollments/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, protocolVersion: 2 }),
    })
  ).json();
  agent = { token: redeemed.token, id: redeemed.installation.id };
  // Initialize the credential the way a client does before any tool call.
  expect(await tool('whoami', {})).toBeTruthy();
});

afterAll(async () => {
  await srv?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

it('refuses a command rule with a typo instead of publishing it as prose', async () => {
  const res = await form('/app/teams/shell-lab/policy', { scope: 'team', deny: 'command: git push --force' });
  expect(res.status).toBe(422);
  const refused = await res.text();
  expect(refused).toContain('not a valid command rule');
  expect(refused).toContain('command: git push --force');
  // The editor offers the packs, with their lines readable without script.
  const editor = await page('/app/teams/shell-lab/policy');
  expect(editor).toContain('Starter rules for shell commands');
  expect(editor).toContain('data-append-lines');
  expect(editor).toContain('git reset --hard');
});

it('publishes the rule, tells the agent where it is enforced and hands it to the hook', async () => {
  const published = await form('/app/teams/shell-lab/policy', {
    scope: 'team',
    guidance: 'Shared branches are never rewritten.',
    deny: `read secret values\n${FORCE}`,
  });
  expect(published.status).toBe(302);

  const policy = await tool('get_policy', { team: 'shell-lab', project: 'parcel-desk' });
  expect(policy.commandRules).toContain('the hook stops a shell command');
  expect(policy.contentRules).toBeUndefined();

  const started: any = await (
    await api('/api/agent/runs/start', {
      requestId: randomUUID(),
      installationId: agent.id,
      team: 'shell-lab',
      project: 'parcel-desk',
      repositoryIdentity: REPO,
      worktree: WORKTREE,
      taskKey: 'PD-12 Release',
    })
  ).json();
  runId = started.run.id;
  const guard: any = await (
    await api(`/api/agent/runs/${runId}/write-guard`, {
      claims: [{ resourceType: 'path', resourceKey: 'src/app.js', access: 'write' }],
      repositoryIdentity: REPO,
      worktree: WORKTREE,
    })
  ).json();
  expect(guard.allowed).toBe(true);
  expect(guard.commandRules).toEqual([FORCE]);
  expect(guard.contentRules).toEqual([]);
});

it('records a stopped command with the rule and no path, and nothing it did not publish', async () => {
  const report = { rule: FORCE, outcome: 'blocked' };
  const first = await api(`/api/agent/runs/${runId}/policy-violations`, report);
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({ recorded: true, deduped: false });
  expect(await (await api(`/api/agent/runs/${runId}/policy-violations`, report)).json()).toMatchObject({
    recorded: false,
    deduped: true,
  });
  // A command rule names no file, and a content report needs one.
  expect((await api(`/api/agent/runs/${runId}/policy-violations`, { ...report, path: 'src/app.js' })).status).toBe(409);
  // The end-of-run scan reads files; a command is never "in the checkout".
  expect((await api(`/api/agent/runs/${runId}/policy-violations`, { ...report, outcome: 'present' })).status).toBe(409);
  expect(
    (await api(`/api/agent/runs/${runId}/policy-violations`, { rule: 'command: "anything" # invented', outcome: 'blocked' })).status,
  ).toBe(409);
  // No field for the command itself exists.
  expect(
    (await api(`/api/agent/runs/${runId}/policy-violations`, { ...report, command: 'git push --force origin main' })).status,
  ).toBe(400);

  const rows = (await srv.db.select().from(agentEvents).where(eq(agentEvents.runId, runId))).filter(
    (row) => row.type === 'policy_violation',
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]!.detail).toMatchObject({ rule: FORCE, kind: 'command', outcome: 'blocked', installationId: agent.id });
  expect(rows[0]!.detail).not.toHaveProperty('path');
});

it('shows the lead the stop as a shell command on the Policy page and the feed', async () => {
  const policyPage = await page('/app/teams/shell-lab/governance');
  expect(policyPage).toContain('1 policy violation stopped');
  expect(policyPage).toContain('<b>claude-b1</b>');
  expect(policyPage).toContain('shell command');
  expect(policyPage).toContain('rewrites history others have pulled');
  const activity = await page('/app/teams/shell-lab/activity');
  expect(activity).toContain('policy_violation');
  expect(activity).toContain('shell command');
});
