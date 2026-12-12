import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  currentBranch,
  decideCommit,
  GUARD_MARKER,
  hookLocation,
  pinGuardRuntime,
  readGuard,
  removeGuardHook,
  writeGuard,
  writeGuardHook,
} from '../../cli/src/branchGuard';
import { activity, agentEvents, agentRuns, teams } from '../src/db/schema';
import { compareTestsClaim } from '../src/domain/testsClaim';
import { NOT_CARRIED } from '../src/domain/continuation';
import { PARALLEL_WORKTREE_NOTE } from '../src/domain/parallelWorktrees';
import { reportedUsage } from '../src/domain/usageReadout';
import { loadEnv } from '../src/env';
import { startServer, type StartedServer } from '../src/server';

/**
 * The 2026-11-30 research package's STMA items (S1 to S5), each in the first
 * version the package itself proposed. One file, because each item is a thin
 * layer on what already exists and the fixtures (a server, a team, a run) are
 * shared.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
// The standalone CLI the server package builds before its tests (`pretest`).
const runtimeSource = path.resolve(here, '../dist/agent-runtime.js');

let srv: StartedServer;
let dataDir: string;
let scratch: string;
let token = '';
let teamSlug = '';
let ownerCookie: Record<string, string> = {};

function jar() {
  const cookies = new Map<string, string>();
  return {
    header: (): Record<string, string> =>
      cookies.size ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {},
    store(res: Response) {
      for (const line of res.headers.getSetCookie()) {
        const [kv] = line.split(';');
        const i = kv!.indexOf('=');
        cookies.set(kv!.slice(0, i), kv!.slice(i + 1));
      }
    },
  };
}

const form = (url: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: srv.url, ...headers },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });

let rpcId = 1;
async function call(tool: string, args: Record<string, unknown>, tok = token) {
  const res = await fetch(`${srv.url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name: tool, arguments: args } }),
  });
  const json = (await res.json()) as { result?: { content?: { text: string }[]; isError?: boolean }; error?: { message: string } };
  const text = json.result?.content?.[0]?.text ?? json.error?.message ?? '';
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { text, data, isError: Boolean(json.error || json.result?.isError) };
}

const rest = (pathname: string, body: unknown, tok = token) =>
  fetch(`${srv.url}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
    body: JSON.stringify(body),
  });

const sha = (seed: string) => seed.repeat(40).slice(0, 40);

async function startRun(task: string, extra: Record<string, unknown> = {}) {
  const started = await call('start_run', {
    team: teamSlug,
    project: 'research-app',
    repository_identity: 'github.com/acme/research-app',
    request_id: randomUUID(),
    task,
    scope: [{ type: 'path', key: `src/${task}.ts`, access: 'write' }],
    ...extra,
  });
  expect(started.data?.runId, started.text).toBeTruthy();
  return started.data.runId as string;
}

const checkpoint = (kind: 'tested' | 'delivery', commit: string, tests: Array<{ name: string; state: string }>, clean = true) => ({
  request_id: randomUUID(),
  kind,
  repository_identity: 'github.com/acme/research-app',
  commit_sha: commit,
  worktree_clean: clean,
  tests,
});

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-research-'));
  scratch = mkdtempSync(path.join(tmpdir(), 'stma-research-git-'));
  srv = await startServer(loadEnv({ port: 0, host: '127.0.0.1', nodeEnv: 'test', devMode: true, databaseUrl: undefined, pgliteDir: dataDir }));
  const owner = jar();
  owner.store(await form(`${srv.url}/auth/dev`, { username: 'researcher' }));
  await form(`${srv.url}/app/teams`, { name: 'Research' }, owner.header());
  ownerCookie = owner.header();
  const [team] = await srv.db.select().from(teams).where(eq(teams.name, 'Research'));
  teamSlug = team!.slug;
  const res = await fetch(`${srv.url}/app/tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: srv.url, ...owner.header() },
    body: new URLSearchParams({ name: 'research-laptop' }),
  });
  token = /stma_[0-9a-f]{40}/.exec(await res.text())?.[0] ?? '';
  expect(token).toBeTruthy();
}, 120_000);

afterAll(async () => {
  await srv?.close();
  for (const dir of [dataDir, scratch]) if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('S1: the branch guard refuses a commit on another branch', () => {
  const gitEnv = () => {
    // Isolated from this machine's global git configuration (a global
    // core.hooksPath would move the hook out of the repository under test).
    const empty = path.join(scratch, 'empty-gitconfig');
    if (!existsSync(empty)) writeFileSync(empty, '');
    return { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1' };
  };
  const repo = () => {
    const root = mkdtempSync(path.join(scratch, 'repo-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=Guard Test', '-c', 'user.email=guard@example.com', '-c', 'commit.gpgsign=false', ...args], {
        cwd: root,
        encoding: 'utf8',
        env: gitEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    git('init', '-q', '-b', 'feature/guarded');
    writeFileSync(path.join(root, 'a.txt'), 'one\n');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'first');
    return { root: execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8', env: gitEnv() }).trim(), git };
  };
  // Asynchronous on purpose. The server under test runs in this process, and on
  // the Windows runner a commit whose hook outlasted the server's keep-alive
  // timeout held the event loop for the whole of it; the next test's fetch then
  // reused a socket the server closed the moment the loop resumed (ECONNRESET,
  // cross-platform run of 2026-12-06).
  const commit = (root: string, file: string, extra: string[] = []) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('git', ['-c', 'user.name=Guard Test', '-c', 'user.email=guard@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', file, ...extra], {
        cwd: root,
        env: gitEnv(),
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });

  it('decides from the expected branch alone, and a rebase in progress reads as its branch', () => {
    const state = { schema: 1 as const, branch: 'feature/a', setAt: '2026-12-01T09:00:00.000Z', setBy: 'install' as const };
    expect(decideCommit(null, { branch: 'main', rebase: false }).ok).toBe(true);
    expect(decideCommit(state, { branch: 'feature/a', rebase: false }).ok).toBe(true);
    const refused = decideCommit(state, { branch: 'main', rebase: false });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain('this checkout commits on "feature/a"');
    expect(refused.message).toContain('stma branch allow main');
    expect(refused.message).toContain('--no-verify');
    expect(decideCommit(state, { branch: null, rebase: false }).message).toContain('detached');
  });

  it('installs a hook that stops a commit on the wrong branch and lets the right one through', async () => {
    process.env.GIT_CONFIG_GLOBAL = gitEnv().GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    const { root, git } = repo();
    const location = hookLocation(root);
    expect(location.exists).toBe(false);
    writeGuardHook(location, pinGuardRuntime(root, runtimeSource));
    writeGuard(root, 'feature/guarded', 'install');
    expect(readFileSync(location.file, 'utf8')).toContain(GUARD_MARKER);
    expect(readGuard(root)?.branch).toBe('feature/guarded');
    expect(readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8')).toContain('/.stma/');

    writeFileSync(path.join(root, 'b.txt'), 'two\n');
    git('add', 'b.txt');
    const allowed = await commit(root, 'b');
    expect(allowed.status, allowed.stderr).toBe(0);

    git('switch', '-q', '-c', 'main');
    writeFileSync(path.join(root, 'c.txt'), 'three\n');
    git('add', 'c.txt');
    const refused = await commit(root, 'c');
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('STMA branch guard');
    expect(refused.stderr).toContain('HEAD is on "main"');
    expect(git('log', '--oneline', '-1')).toContain('b');

    // Not a lock: the hook can be skipped, and the product says so.
    const skipped = await commit(root, 'c', ['--no-verify']);
    expect(skipped.status, skipped.stderr).toBe(0);

    expect(currentBranch(root)).toEqual({ branch: 'main', rebase: false });
    expect(removeGuardHook(hookLocation(root))).toBe(true);
    expect(existsSync(location.file)).toBe(false);
  });

  it('never replaces a pre-commit hook it did not write', () => {
    const { root } = repo();
    const location = hookLocation(root);
    writeFileSync(location.file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const foreign = hookLocation(root);
    expect(foreign).toMatchObject({ exists: true, ours: false });
    expect(() => writeGuardHook(foreign, { command: 'node x', runtime: 'x' })).toThrow(/already exists/);
    expect(removeGuardHook(foreign)).toBe(false);
    expect(readFileSync(location.file, 'utf8')).toBe('#!/bin/sh\nexit 0\n');
  });

  it('never writes into a hooks directory a hook manager owns', () => {
    const { root, git } = repo();
    git('config', 'core.hooksPath', '.husky');
    const location = hookLocation(root);
    expect(location).toMatchObject({ managed: true, exists: false });
    expect(() => writeGuardHook(location, { command: 'node x', runtime: 'x' })).toThrow(/hook manager owns/);
    expect(existsSync(path.join(root, '.husky', 'pre-commit'))).toBe(false);
  });

  it('lets a commit through, and says so, when the runtime it runs is gone', async () => {
    const { root, git } = repo();
    const pinned = pinGuardRuntime(root, runtimeSource);
    writeGuardHook(hookLocation(root), pinned);
    writeGuard(root, 'feature/guarded', 'install');
    rmSync(pinned.runtime);
    git('switch', '-q', '-c', 'elsewhere');
    writeFileSync(path.join(root, 'd.txt'), 'four\n');
    git('add', 'd.txt');
    const through = await commit(root, 'd');
    expect(through.status, through.stderr).toBe(0);
    expect(through.stderr).toContain('is gone, so this commit was not checked');
  });

  it('records the held branch and a refusal on the run, and its evidence says so', async () => {
    const runId = await startRun('GUARD-1');
    expect((await rest(`/api/agent/runs/${runId}/branch-guard`, { event: 'set', branch: 'feature/guarded' })).status).toBe(200);
    const [run] = await srv.db.select().from(agentRuns).where(eq(agentRuns.id, runId));
    expect(run!.allowedBranch).toBe('feature/guarded');
    const refused = await rest(`/api/agent/runs/${runId}/branch-guard`, { event: 'refused', branch: 'feature/guarded', current: 'main' });
    expect(await refused.json()).toMatchObject({ ok: true, recorded: true });
    const again = await rest(`/api/agent/runs/${runId}/branch-guard`, { event: 'refused', branch: 'feature/guarded', current: 'main' });
    expect(await again.json()).toMatchObject({ recorded: false, deduped: true });
    expect((await rest(`/api/agent/runs/${runId}/branch-guard`, { event: 'set', branch: 'bad name' })).status).toBe(400);
    expect((await rest(`/api/agent/runs/${runId}/branch-guard`, { event: 'set', branch: null })).status).toBe(400);

    const evidence = await call('get_evidence', { run_id: runId });
    const check = evidence.data.checks.find((item: any) => item.key === 'branch_guard');
    expect(check).toMatchObject({ state: 'attention', source: 'client_report' });
    expect(check.detail).toContain('held to "feature/guarded"');
    expect(check.detail).toContain('on "main"');
    expect(check.limitations.join(' ')).toContain('--no-verify');
    const feed = await srv.db.select().from(activity).where(eq(activity.action, 'branch_guard_refused'));
    expect(feed).toHaveLength(1);

    // A run that never used the guard keeps the pack it had.
    const plain = await startRun('GUARD-2');
    const plainPack = await call('get_evidence', { run_id: plain });
    expect(plainPack.data.checks.some((item: any) => item.key === 'branch_guard')).toBe(false);
  });
});

describe('S2: a "tests pass" claim is held against the run\'s own test reports', () => {
  const passing = [{ name: 'unit', state: 'passed' }];

  it('labels a claim consistent, stale, contradicted, unproven or recorded', () => {
    const a = sha('a');
    const b = sha('b');
    expect(compareTestsClaim({ result: 'passed' }, [{ kind: 'tested', commitSha: a, worktreeClean: true, tests: passing }]).verdict).toBe('consistent');
    expect(
      compareTestsClaim({ result: 'passed' }, [
        { kind: 'delivery', commitSha: b, worktreeClean: true, tests: [] },
        { kind: 'tested', commitSha: a, worktreeClean: true, tests: passing },
      ]),
    ).toMatchObject({ verdict: 'stale', claimCommit: b, testedCommit: a });
    expect(compareTestsClaim({ result: 'passed' }, [{ kind: 'tested', commitSha: a, worktreeClean: true, tests: [{ name: 'e2e', state: 'failed' }] }]).verdict).toBe('contradicted');
    expect(compareTestsClaim({ result: 'passed' }, []).verdict).toBe('unproven');
    expect(compareTestsClaim({ result: 'passed' }, [{ kind: 'tested', commitSha: a, worktreeClean: false, tests: passing }]).verdict).toBe('unproven');
    expect(compareTestsClaim({ result: 'passed', commit: b.slice(0, 7) }, [{ kind: 'tested', commitSha: a, worktreeClean: true, tests: passing }]).verdict).toBe('stale');
    expect(compareTestsClaim({ result: 'failed' }, []).verdict).toBe('recorded');
    const consistent = compareTestsClaim({ result: 'passed' }, [{ kind: 'tested', commitSha: a, worktreeClean: true, tests: passing }]);
    expect(consistent.detail).toContain('not proof the code is correct');
  });

  it('answers finish_run with the verdict and puts it in the run\'s evidence', async () => {
    const runId = await startRun('CLAIM-1');
    const tested = await call('update_run', { run_id: runId, checkpoint: checkpoint('tested', sha('1'), passing) });
    expect(tested.isError, tested.text).toBe(false);
    const finished = await call('finish_run', {
      run_id: runId,
      checkpoint: checkpoint('delivery', sha('2'), []),
      tests_claim: { result: 'passed' },
    });
    expect(finished.isError, finished.text).toBe(false);
    expect(finished.data.testsClaim).toMatchObject({ verdict: 'stale' });
    expect(finished.data.testsClaim.detail).toContain(sha('2').slice(0, 12));
    const evidence = await call('get_evidence', { run_id: runId });
    const check = evidence.data.checks.find((item: any) => item.key === 'tests_claim');
    expect(check).toMatchObject({ state: 'attention', source: 'stma_observation' });
    expect(check.detail).toContain('Stale (finish_run)');
    expect(check.limitations.join(' ')).toContain('did not run the tests');

    const good = await startRun('CLAIM-2');
    await call('update_run', { run_id: good, checkpoint: checkpoint('tested', sha('3'), passing) });
    const ok = await call('finish_run', { run_id: good, tests_claim: { result: 'passed' } });
    expect(ok.data.testsClaim.verdict).toBe('consistent');
    const okPack = await call('get_evidence', { run_id: good });
    expect(okPack.data.checks.find((item: any) => item.key === 'tests_claim').state).toBe('ok');
  });

  it('answers handoff_work with the verdict on the run it hands over', async () => {
    const runId = await startRun('CLAIM-3');
    await call('update_run', { run_id: runId, checkpoint: checkpoint('tested', sha('4'), [{ name: 'unit', state: 'failed' }]) });
    const handed = await call('handoff_work', {
      run_id: runId,
      request_id: randomUUID(),
      branch: 'feature/claim-3',
      summary: 'Halfway through the claim check; tests said to pass.',
      checkpoint: checkpoint('delivery', sha('4'), []),
      tests_claim: { result: 'passed' },
    });
    expect(handed.isError, handed.text).toBe(false);
    expect(handed.data.testsClaim.verdict).toBe('contradicted');
  });

  it('refuses a malformed claim before anything is written', async () => {
    const runId = await startRun('CLAIM-4');
    const refused = await call('finish_run', { run_id: runId, tests_claim: { result: 'green' } });
    expect(refused.isError).toBe(true);
    const [run] = await srv.db.select().from(agentRuns).where(eq(agentRuns.id, runId));
    expect(run!.status).not.toBe('completed');
  });
});

describe('S4: one read for where the work in a project stands', () => {
  const tokenNamed = async (name: string) => {
    const res = await fetch(`${srv.url}/app/tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: srv.url, ...ownerCookie },
      body: new URLSearchParams({ name }),
    });
    const tok = /stma_[0-9a-f]{40}/.exec(await res.text())?.[0] ?? '';
    expect(tok).toBeTruthy();
    return tok;
  };
  const snapshot = (node: string) => ({ os: { platform: 'darwin', arch: 'arm64' }, runtimes: { node }, envVarNames: ['DATABASE_URL'] });

  it('answers on the laptop with the desktop\'s run, its checkpoint, the notes and the environment gap', async () => {
    const desktop = await tokenNamed('research-desktop');
    const started = await call(
      'start_run',
      {
        team: teamSlug,
        project: 'research-app',
        repository_identity: 'github.com/acme/research-app',
        request_id: randomUUID(),
        task: 'PICK-1',
        branch: 'feature/pick-up',
        scope: [{ type: 'path', key: 'src/pick.ts', access: 'write' }],
      },
      desktop,
    );
    const desktopRun = started.data?.runId as string;
    expect(desktopRun, started.text).toBeTruthy();
    await call('update_run', { run_id: desktopRun, checkpoint: checkpoint('tested', sha('7'), [{ name: 'unit', state: 'passed' }]) }, desktop);
    await call('update_run', { run_id: desktopRun, checkpoint: checkpoint('delivery', sha('8'), [], false) }, desktop);
    const finished = await call('finish_run', { run_id: desktopRun, tests_claim: { result: 'passed' } }, desktop);
    expect(finished.data?.testsClaim?.verdict, finished.text).toBe('stale');
    await call('push_snapshot', { team: teamSlug, repo: 'github.com/acme/research-app', device: 'research-desktop', snapshot: snapshot('22.18.0') }, desktop);
    await call('share_project_note', { team: teamSlug, project: 'research-app', title: 'Pick-up plan', body: 'Where the pick-up work stopped.' }, desktop);

    // The laptop works on after the desktop stopped: its own newer run is not
    // the answer to "where did I leave off on the other machine".
    await startRun('LAPTOP-1');
    await call('push_snapshot', { team: teamSlug, repo: 'github.com/acme/research-app', device: 'research-laptop', snapshot: snapshot('24.11.0') });

    const answer = await call('get_continuation', { team: teamSlug, project: 'research-app' });
    expect(answer.isError, answer.text).toBe(false);
    const view = answer.data;
    expect(view.lastWork.runId).toBe(desktopRun);
    expect(view.lastWork.device).toBe('research-desktop');
    expect(view.lastWork.fromThisMachine).toBe(false);
    expect(view.lastWork.branch).toBe('feature/pick-up');
    expect(view.lastWork.checkpoint).toMatchObject({ kind: 'delivery', commit: sha('8'), clean: false });
    expect(view.lastWork.testsClaim.verdict).toBe('stale');
    expect(view.environment).toMatchObject({ here: 'research-laptop', there: 'research-desktop' });
    expect(view.environment.differences).toBeGreaterThan(0);
    expect(view.notes.unread).toBe(1);
    expect(view.notes.newest[0].title).toBe('Pick-up plan');
    expect(view.steps.join('\n')).toContain('git switch feature/pick-up');
    expect(view.steps.join('\n')).toContain('uncommitted changes');
    expect(view.notCarried).toEqual(NOT_CARRIED);
    expect(view.notice).toBeTruthy();

    // A read marks nothing read: the hook still has the note to announce.
    const again = await call('get_continuation', { team: teamSlug, project: 'research-app' });
    expect(again.data.notes.unread).toBe(1);

    // On the desktop, the other machine is the laptop.
    const fromDesktop = await call('get_continuation', { team: teamSlug, project: 'research-app' }, desktop);
    expect(fromDesktop.data.lastWork.device).toBe('research-laptop');
    expect(fromDesktop.data.lastWork.fromThisMachine).toBe(false);
    expect(fromDesktop.data.notes.unread).toBe(0);
  });

  it('refuses an unknown project and an unknown argument without reading anything', async () => {
    const missing = await call('get_continuation', { team: teamSlug, project: 'no-such-project' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('no project "no-such-project"');
    const typo = await call('get_continuation', { team: teamSlug, project: 'research-app', run_id: randomUUID() });
    expect(typo.isError).toBe(true);
    expect(typo.text).toContain('run_id');
  });

  it('shows the person their newest run and its last checkpoint on the project page', async () => {
    const page = await fetch(`${srv.url}/app/teams/${teamSlug}/projects/research-app`, { headers: ownerCookie });
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('Where your work stands');
    expect(html).toContain('get_continuation');
    expect(html).toContain('Last checkpoint');
  });
});

describe('S3: two worktrees of one project on one machine are said to share its ports and databases', () => {
  it('tells the run that makes it two, and nobody about another machine or the same worktree', async () => {
    const first = await startRun('TREE-1', { worktree: '/work/research-app', branch: 'feature/tree-1' });
    const second = await call('start_run', {
      team: teamSlug,
      project: 'research-app',
      repository_identity: 'github.com/acme/research-app',
      request_id: randomUUID(),
      task: 'TREE-2',
      worktree: '/work/research-app-2',
      scope: [{ type: 'path', key: 'src/tree-2.ts', access: 'write' }],
    });
    expect(second.isError, second.text).toBe(false);
    const advice = second.data.parallelWorktrees;
    expect(advice.runs.map((run: any) => run.runId)).toContain(first);
    expect(advice.summary).toContain('/work/research-app on feature/tree-1');
    expect(advice.note).toBe(PARALLEL_WORKTREE_NOTE);
    expect(advice.note).toContain('does not see ports or databases');
    const events = await srv.db.select().from(agentEvents).where(eq(agentEvents.runId, second.data.runId));
    expect(events.some((event) => event.type === 'parallel_worktrees_detected')).toBe(true);

    // The same worktree again is the same checkout, not a parallel one.
    const same = await call('start_run', {
      team: teamSlug,
      project: 'research-app',
      repository_identity: 'github.com/acme/research-app',
      request_id: randomUUID(),
      task: 'TREE-3',
      worktree: '/work/research-app',
      scope: [{ type: 'path', key: 'src/tree-3.ts', access: 'write' }],
    });
    expect(same.data.parallelWorktrees.runs.map((run: any) => run.runId)).not.toContain(first);

    // Another machine's worktree is another machine's ports.
    const res = await fetch(`${srv.url}/app/tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: srv.url, ...ownerCookie },
      body: new URLSearchParams({ name: 'research-other-box' }),
    });
    const other = /stma_[0-9a-f]{40}/.exec(await res.text())?.[0] ?? '';
    const elsewhere = await call(
      'start_run',
      {
        team: teamSlug,
        project: 'research-app',
        repository_identity: 'github.com/acme/research-app',
        request_id: randomUUID(),
        task: 'TREE-4',
        worktree: '/elsewhere/research-app',
        scope: [{ type: 'path', key: 'src/tree-4.ts', access: 'write' }],
      },
      other,
    );
    expect(elsewhere.isError, elsewhere.text).toBe(false);
    expect(elsewhere.data.parallelWorktrees).toBeUndefined();
  });
});

describe('S5: each agent\'s reported allowance and spend, never an invoice', () => {
  it('keeps the newest allowance report and sums measured and estimated spend apart', async () => {
    const measured = await startRun('USAGE-1');
    const reported = await call('update_run', {
      run_id: measured,
      usage: { used_pct: 62, source: 'measured', label: 'claude 5h window', cost_usd: 1.25 },
    });
    expect(reported.isError, reported.text).toBe(false);
    const guessed = await startRun('USAGE-2');
    await call('update_run', { run_id: guessed, usage: { cost_usd: 0.5, source: 'estimate' } });

    const [team] = await srv.db.select().from(teams).where(eq(teams.slug, teamSlug));
    const [run] = await srv.db.select().from(agentRuns).where(eq(agentRuns.id, measured));
    const usage = (await reportedUsage(srv.db, team!.id)).get(run!.installationId)!;
    expect(usage.allowance).toMatchObject({ pct: 62, source: 'measured', label: 'claude 5h window' });
    expect(usage.spend).toEqual({ measuredCents: 125, estimatedCents: 50, runs: 2 });

    const page = await fetch(`${srv.url}/app/teams/${teamSlug}/agents`, { headers: ownerCookie });
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('Reported allowance and spend');
    expect(html).toContain('62% measured');
    expect(html).toContain('claude 5h window');
    expect(html).toContain('$1.25 measured');
    expect(html).toContain('~$0.50 estimated');
    expect(html).toContain('Not an invoice');

    const person = await fetch(`${srv.url}/app/teams/${teamSlug}/people/researcher`, { headers: ownerCookie });
    expect(await person.text()).toContain('Reported allowance and spend');
  });
});
