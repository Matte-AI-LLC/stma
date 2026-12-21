import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { compareSnapshots, detectClaimConflicts, policyDocumentSchema, snapshotSchema, workClaimSchema } from '@bridge/shared';
import { toolDigest, collectAgentSurface } from '../../cli/src/surface';
import { portableEvent } from '../../cli/src/portableHook';
import { bindingLocation, readPortableBinding } from '../../cli/src/portableState';
import { refreshOptions, refreshSession } from '../../cli/src/refresh';
import { workerRuntimeArguments } from '../../cli/src/workerRuntime';
import { checkSemantic } from '../../cli/src/semantic';
import { observeHook, type MeterState } from '../../cli/src/localUsage';
import { planWaves } from '../src/lib/workPlanning';
import { previewPolicy } from '../src/domain/policyPreview';

const dirs: string[] = [];
function temp() {
  // refreshSession receives the native checkout root from terminalGitContext.
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'stma-coord-test-')));
  dirs.push(root);
  return root;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it('keeps symbol identity and operation exact, including modules and read overlaps', () => {
  const claim = { resourceType: 'symbol', resourceKey: 'typescript:src/api#Cart.add', operation: 'delete', access: 'write' };
  expect(workClaimSchema.parse(claim)).toEqual(claim);
  for (const change of [{ resourceType: 'path' }, { access: 'read' }, { resourceKey: 'Cart.add' },
    { resourceKey: 'typescript:../api#Cart.add' }, { operation: 'unsafe' }])
    expect(workClaimSchema.safeParse({ ...claim, ...change }).success).toBe(false);
  const conflict = (override: object) => detectClaimConflicts([{ ...claim, runId: 'left' } as any],
    [{ ...claim, operation: 'extend', runId: 'right', ...override } as any]);
  expect(conflict({})).toMatchObject([{ severity: 'critical', reason: expect.stringContaining('delete') }]);
  for (const resourceKey of ['typescript:src/api#cart.add', 'typescript:other/api#Cart.add', 'python:src/api#Cart.add'])
    expect(conflict({ resourceKey })).toEqual([]);
  expect(conflict({ runId: 'left' })).toEqual([]);
  expect(conflict({ access: 'read', operation: undefined })[0].severity).not.toBe('critical');
});

it('separates paths and shared contracts in waves and holds missing, blocked and occupied scope', () => {
  const job = (key: string, paths: string[], contracts: string[] = [], hold?: string) =>
    ({ key, title: key, scope: { paths, contracts }, hold });
  const result = planWaves([job('A', ['src/**'], ['v1']), job('B', ['web/view.ts']),
    job('C', ['src/api.ts']), job('D', ['client/api.ts'], ['V1']), job('E', []),
    job('F', ['taken/file.ts']), job('G', ['app'], [], 'Blocked')], [{ resourceType: 'path', resourceKey: 'taken' }]);
  expect(result.waves.map(group => group.map(j => j.key))).toEqual([['A', 'B'], ['C', 'D']]);
  expect(result.held.map(h => h.job.key)).toEqual(['E', 'F', 'G']);
  expect(planWaves([job('H', ['one'])], Array(501).fill({ resourceType: 'path', resourceKey: 'two' })))
    .toMatchObject({ waves: [], incomplete: true });
});

it('previews native and partial policy translations without granting new access', () => {
  const doc = policyDocumentSchema.parse({ permissions: {
    deny: ['mcp:mcp__issues__delete', 'mcp:mcp__issues__edit(project:private)', 'command: "git push"', 'mcp:malformed'],
  }, protectedPaths: ['secrets/**'] });
  const original = JSON.stringify(doc);
  const claude = previewPolicy(doc, 'claude-code');
  expect(claude.output).toContain('mcp__issues__delete');
  expect(claude.output).not.toContain('project:private');
  expect(claude.argv).toEqual(['--disallowedTools', 'mcp__issues__edit(project:private)']);
  expect(claude.lines.some(l => l.coverage === 'unsupported')).toBe(true);
  const codex = previewPolicy(doc, 'codex');
  expect(codex.output).toContain('forbidden');
  expect(codex.output).not.toMatch(/allow|issues/);
  expect(previewPolicy(doc, 'grok-cli').output).toContain('deny');
  expect(previewPolicy(doc, 'grok-desktop').output).toEqual('');
  expect(JSON.stringify(doc)).toBe(original);
});

it('uses only the portable operation paths for a guard, including both ends of a move', () => {
  const root = temp(), home = temp();
  const params = { session_id: 'session', hook_event_name: 'PreToolUse', tool_name: 'custom' };
  const event = (to: string) => portableEvent(root, { ...params, tool_profile: { name: 'file.modify',
    input: { operations: [{ kind: 'move', from: path.join(root, 'a.ts'), to }] } } });
  expect(event(path.join(root, 'b.ts'))).toMatchObject({ type: 'guard', claims: [
    { resourceKey: 'a.ts', access: 'write' }, { resourceKey: 'b.ts', access: 'write' },
  ] });
  expect(() => event(path.join(home, 'outside'))).toThrow();
  expect(portableEvent(root, { ...params, hook_event_name: 'Stop', continuation_active: true })).toBeUndefined();
  expect(portableEvent(root, { ...params, hook_event_name: 'UserPromptSubmit' })).toMatchObject({ type: 'start' });
  expect(portableEvent(root, params)).toBeUndefined();
  expect(portableEvent(root, { ...params, hook_event_name: 'PostToolUse' })).toMatchObject({ type: 'heartbeat' });
  expect(readPortableBinding(root, home)).toBeUndefined();
  expect(bindingLocation(root, true, home)).not.toEqual(bindingLocation(temp(), true, home));
});

it('compares paged tool schemas, missing catalogs and new hooks without collecting values', async () => {
  const root = temp();
  const tools = ['read', 'write'].map(name => ({ name, inputSchema: { type: 'object' }, description: 'first' }));
  expect(toolDigest('alias', '1.1.0', tools)).toEqual(toolDigest('alias', '1.1.0', [...tools].reverse()));
  expect(() => toolDigest('alias', '1', [tools[0], tools[0]])).toThrow();
  const collect = () => collectAgentSurface(root, async (method, p) =>
    method === 'initialize' ? { serverInfo: { version: '1.1.0' } } : !p.cursor ?
      { tools: [tools[0]], nextCursor: 'B' } : { tools: [tools[1]] });
  const snapshot = (agentSurface: any) => snapshotSchema.parse({ os: { platform: 'linux', arch: 'x64' },
    runtimes: {}, packageManagers: {}, lockfiles: [], envVarNames: [], git: { dirtyFiles: [] }, agentSurface });
  const first = await collect();
  expect(first.coverage).toBe('complete');
  tools[1].description = 'silently changed';
  mkdirSync(path.join(root, '.claude'));
  const config = (secret: string) => writeFileSync(path.join(root, '.claude/settings.json'), JSON.stringify({
    hooks: { PreToolUse: [{ command: 'never execute' }] }, mcpServers: { privateAlias: { command: 'noop', env: { TOKEN: secret } } },
  }));
  config('secret-value');
  const second = await collect();
  config('changed-only-secret');
  expect(await collect()).toEqual(second);
  expect(JSON.stringify(second)).not.toMatch(/never execute|secret-value|privateAlias|silently changed/);
  const diff = compareSnapshots(snapshot(first), snapshot(second));
  expect(diff.sections.map(s => s.section)).toEqual(expect.arrayContaining(['TOOL_DEF_DRIFT', 'UNREGISTERED_MCP', 'UNREGISTERED_HOOK']));
  const partial = await collectAgentSurface(root, async () => { throw Error('Offline'); });
  const missing = compareSnapshots(snapshot(first), snapshot(partial));
  expect(missing.sections.map(s => s.section)).toContain('SURFACE_INCOMPLETE');
  expect(missing.sections.map(s => s.section)).not.toContain('SURFACE_MISSING');
});

it('refuses a stale or legacy refresh before writing and reuses the same transfer request id', async () => {
  const root = temp(), run = randomUUID(), sessionId = randomUUID();
  const options = refreshOptions(['--run', run, '--summary', 'Ready to transfer', '--fixture', 'fixture.json']);
  writeFileSync(path.join(root, 'fixture.json'), '{}');
  const git = () => ({ repositoryIdentity: 'github.com/demo/example', headSha: 'a'.repeat(40), worktreeClean: true });
  const commands: any[] = [];
  const call = async (method: string, args: any) => {
    if (method === 'tools/list') return { tools: ['handoff_work', 'get_session', 'start_run', 'update_handoff']
      .map(name => ({ name, inputSchema: { properties: { self_refresh: {} } } })) };
    commands.push(args);
    return { content: [{ text: JSON.stringify({ sessionId, selfRefresh: true, runFinished: run }) }] };
  };
  expect(await refreshSession(root, { ...options, percent: 69 }, git, call)).toMatchObject({ reason: 'below_threshold' });
  expect(await refreshSession(root, options, git, async () => ({ tools: [] }))).toMatchObject({ reason: 'missing_tools' });
  let checks = 0;
  expect(await refreshSession(root, options, () => ({ ...git(), worktreeClean: ++checks === 1 }), call))
    .toMatchObject({ reason: 'checkout_changed' });
  expect(commands).toHaveLength(0);
  for (let i = 0; i < 2; i++)
    expect(await refreshSession(root, { ...options, percent: 70 }, git, call)).toMatchObject({ transferred: true });
  expect(commands[0]).toMatchObject({ name: 'handoff_work', arguments: { self_refresh: true, run_id: run,
    checkpoint: { commit_sha: git().headSha, worktree_clean: true } } });
  expect(commands[0]).toEqual(commands[1]);
});

it('compares committed symbols and merges in a private object directory without touching the working copy', async () => {
  const root = temp();
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=dev@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  const save = (name: string, content: string) => writeFileSync(path.join(root, name), content);
  const commit = () => { git('add', '.'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  git('init', '-q');
  save('api.ts', 'export function apply(n: number): number { return n; }');
  save('util.py', 'def removed(x):\n  return x\n');
  save('view.tsx', 'export const View = (n: number) => <p>{n}</p>;');
  save('body.js', 'function stable(n) { return 1; }');
  const base = commit();
  save('api.ts', 'export function apply(n: string): number { return 0; }');
  save('util.py', 'class Empty:\n  pass\n');
  save('view.tsx', 'export const View = () => <p/>;');
  save('body.js', 'function stable( n ) { return 2; }');
  const left = commit();
  git('checkout', '-q', '--detach', base);
  save('reader.ts', 'apply(1);');
  const right = commit();
  save('dirty.txt', 'private draft');
  const objectCount = git('count-objects', '-v');
  const args = ['--left', left, '--right', right];
  const report = await checkSemantic(root, args);
  expect(report).toMatchObject({ text_conflict: false, complete: true, scanned: 5, finding_count: 3 });
  expect(report.findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ symbol: 'apply', other_mentions_name: true, change: 'signature_changed' }),
    expect.objectContaining({ symbol: 'removed', change: 'removed' }),
    expect.objectContaining({ symbol: 'View', change: 'signature_changed' }),
  ]));
  expect(JSON.stringify(report)).not.toContain('private draft');
  expect(git('count-objects', '-v')).toBe(objectCount);
  expect(readFileSync(path.join(root, 'dirty.txt'), 'utf8')).toBe('private draft');
  expect(git('rev-parse', 'HEAD')).toBe(right);
  await expect(checkSemantic(root, ['--left', '--help', '--right', right])).rejects.toThrow();
  if (existsSync(path.resolve('../cli/dist/index.js'))) {
    const cli = spawnSync(process.execPath, [path.resolve('../cli/dist/index.js'), 'check-semantic', ...args],
      { cwd: root, encoding: 'utf8' });
    expect(cli.status, cli.stderr + cli.stdout).toBe(1);
    expect(JSON.parse(cli.stdout).findings).toEqual(report.findings);
  }
  save('api.ts', 'export function apply() { return 2; }');
  save('broken.ts', 'export function malformed( {');
  const broken = await checkSemantic(root, ['--left', left, '--right', commit()]);
  expect(broken).toMatchObject({ text_conflict: true, conflict_paths: ['api.ts'], complete: false, skipped: { unreadable: 1 } });
});

it('sends only new Claude counter deltas, survives partial JSON and refuses rotated or disabled meters', () => {
  const home = temp(), root = temp(), runId = randomUUID(), session = randomUUID();
  const dir = path.join(home, '.claude/projects/example');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, session + '.jsonl');
  const line = (id: string, amount: number, output: number) => JSON.stringify({
    sessionId: session, type: 'assistant', total_cost_usd: amount, message: { id, text: 'private-draft',
      usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 20, cache_creation_input_tokens: 3 } },
  });
  writeFileSync(file, line('previous', 4, 99) + '\n');
  let previous: MeterState | undefined;
  const meter = (event = 'heartbeat', enabled = true) => {
    const result = observeHook({ root, home, runId, event, target: 'claude-code', now: Date.now(), enabled,
      previous, payload: { session_id: session, transcript_path: file } });
    previous = JSON.parse(JSON.stringify(result.state));
    expect(JSON.stringify(result)).not.toMatch(/private-draft|\.jsonl|previous/);
    return result.observation;
  };
  expect(meter('start')).toBeUndefined();
  appendFileSync(file, line('first', 4.5, 2));
  expect(meter()).toBeUndefined();
  appendFileSync(file, '\n');
  expect(meter()).toMatchObject({ total: 35, input: 33, read: 20, cost: 0.5, costSource: 'estimate' });
  appendFileSync(file, line('first', 4.5, 2) + '\n' + line('first', 4.75, 5) + '\n');
  expect(meter()).toMatchObject({ total: 38, cost: 0.75 });
  expect(meter()).toMatchObject({ total: 38 });
  expect(meter('heartbeat', false)).toBeUndefined();
  renameSync(file, file + '.old');
  writeFileSync(file, line('new', 44, 1) + '\n');
  expect(meter()).toBeUndefined();
  expect(previous?.gap).toBe(true);
});

it('finds only the bound Codex rollout and counts cumulative usage once, with no context guesses from quotas', () => {
  const home = temp(), now = Date.now(), root = temp(), runId = randomUUID();
  const prefix = now.toString(16).padStart(12, '0');
  const session = prefix.slice(0, 8) + '-' + prefix.slice(8) + '-7000-8000-000000000000';
  const dir = path.join(home, '.codex/sessions', ...new Date(now).toISOString().slice(0, 10).split('-'));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-2026-' + session + '.jsonl');
  const usage = (n: number) => ({ input_tokens: 60 * n, cached_input_tokens: 50 * n, output_tokens: 10 * n, total_tokens: 70 * n });
  const line = (n: number) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: usage(n), last_token_usage: usage(1), model_context_window: 100,
  } } });
  writeFileSync(file, line(10) + '\n');
  const params = { root, home, now, runId, event: 'start', target: 'codex', enabled: true, payload: { thread_id: session } };
  const start = observeHook(params);
  appendFileSync(file, [line(11), line(11), line(12), ''].join('\n'));
  const result = observeHook({ ...params, event: 'heartbeat', previous: start.state });
  expect(result.observation).toEqual({ runId, total: 140, input: 120, read: 100, contextPct: 70 });
  expect(result.observation?.cost).toBeUndefined();
});

it('requires distinct tool events and a bounded window before warning about repeated edits and test failures', () => {
  const root = temp(), runId = randomUUID();
  let previous: MeterState | undefined;
  function pulse(id: number, edit: boolean, now = 1000) {
    const { observation, state } = observeHook({ root, runId, target: 'codex', enabled: false, now, previous, event: 'heartbeat',
      payload: { tool_use_id: 'event' + id, tool_name: edit ? 'Edit' : 'Bash',
        tool_input: edit ? { file_path: path.join(root, 'private.ts') } : { command: 'test-command' },
        tool_response: { stderr: 'private error in 312ms' } },
      test: edit ? undefined : { runner: 'npm', outcome: 'failed' } });
    previous = state;
    expect(JSON.stringify(state)).not.toMatch(/private|test-command/);
    return observation?.loop;
  }
  for (let i = 1; i <= 5; i++) expect(pulse(i, true)).toBeUndefined();
  expect(pulse(5, true)).toBeUndefined();
  expect(pulse(6, true)).toBe('repeated_edit');
  expect(pulse(7, true, 130000)).toBeUndefined();
  for (let i = 8; i < 11; i++) expect(pulse(i, false)).toBeUndefined();
  expect(pulse(11, false)).toBe('repeated_test_failure');
});

it('applies a cent-precise runtime budget without changing uncapped launches', () => {
  const launch = { executable: 'claude', cwd: '/target', sessionId: randomUUID(), configDirectory: 'config',
    settingsFile: 'settings', mcpFile: 'mcp', hookContext: 'context', apiKey: randomUUID(), maxTurns: 2, prompt: 'isolated' };
  expect(workerRuntimeArguments(launch)).not.toContain('--max-budget-usd');
  const args = workerRuntimeArguments({ ...launch, maxUsd: 1.2 });
  expect(args.slice(args.indexOf('--max-budget-usd'), args.indexOf('--max-budget-usd') + 2)).toEqual(['--max-budget-usd', '1.20']);
  expect(args).not.toContain(launch.apiKey);
  for (const maxUsd of [0, 2.115, Number.NaN, Infinity, 10001]) {
    expect(() => workerRuntimeArguments({ ...launch, maxUsd })).toThrow(/spend limit/);
  }
});
