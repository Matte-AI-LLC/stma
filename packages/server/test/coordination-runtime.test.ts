import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { adapterProfilePaths, installAdapter } from '../../cli/src/adapters';
import { readPortableBinding } from '../../cli/src/portableState';
import { agentRuns } from '../src/db/schema';
import { connectorAsset } from '../src/lib/connectorAsset';
import { coordination, repo } from './fixtures/coordination';

// Use the shipped runtime and a real server. No editor, model, provider or
// credentials from the machine running the tests are required.
const t = coordination();
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function runtime() {
  const f = await t.fixture();
  // Git for Windows reports long paths even when TEMP contains an 8.3 name.
  const home = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'stma-plugin-')));
  dirs.push(home);
  const root = path.join(home, 'checkout');
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe', encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('remote', 'add', 'origin', 'https://' + repo + '.git');
  const file = path.join(root, 'cart.test.ts');
  writeFileSync(file, 'it("cart", () => true);\n');
  writeFileSync(path.join(root, '.gitignore'), '.stma/\n.claude/\n');
  git('add', '.');
  git('commit', '-qm', 'Fixture');
  const baseline = git('rev-parse', 'HEAD');
  const cli = path.join(home, 'agent-runtime.mjs');
  writeFileSync(cli, connectorAsset('agent-runtime').source);
  const run = (args: string[], input = {}, extra: Record<string, string> = {}) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(PATH|TMPDIR|TEMP|TMP|SystemRoot|ComSpec|PATHEXT|USER|USERNAME|LANG)$/i.test(name)));
      const child = spawn(process.execPath, [cli, ...args], { cwd: root,
        env: { ...env, HOME: home, USERPROFILE: home, STMA_TOKEN: f.agent.pat, STMA_URL: t.url, ...extra },
        stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(JSON.stringify(input));
    });
  const team = f.team.slug, project = f.project.slug, agentName = f.agent.grant.installationName!;
  const install = (writeGuard = true) => installAdapter({ root, command: 'stma', apply: true, config: {
    schemaVersion: 2, profileId: 'native', target: 'claude-code', team, project, agentName,
    applyPolicy: false, preflight: false, writeGuard,
  } });
  // Read the installed mapping. With a write guard, Stop waits for the user
  // and SessionEnd closes the run. A plain installation finishes on Stop.
  const session_id = randomUUID();
  const native = (hook_event_name: string, expected: 'start' | 'heartbeat' | 'finish') => {
    const settings = JSON.parse(readFileSync(path.join(root, '.claude', 'settings.local.json'), 'utf8'));
    const handler = settings.hooks[hook_event_name][0].hooks[0];
    expect(handler.command).toBe('stma adapter hook --event ' + expected + ' --profile native');
    expect(handler.timeout).toBe(expected === 'finish' ? 3 : 10);
    return run(handler.command.split(' ').slice(1), { session_id, hook_event_name, cwd: root }, { STMA_VERIFY_ON_STOP: '1' });
  };
  const runs = () => t.db.select().from(agentRuns).where(eq(agentRuns.installationId, f.agent.installationId));
  const enable = ['portable', 'enable', '--team', team, '--project', project, '--name', agentName, '--server', t.url];
  return { f, home, root, git, baseline, file, run, runs, install, native, enable };
}

it('loads approved portable hooks from the user account, blocks a protected edit and defers to native hooks', async () => {
  const { home, root, file, run, runs, install, enable } = await runtime();
  const session_id = randomUUID();
  const hook = (hook_event_name: string, extra = {}, env = {}) => run(['portable-hook'], {
    cwd: root, session_id, hook_event_name, ...extra,
  }, env);
  const guard = (target = file, env = {}) => hook('PreToolUse', {
    tool_name: 'editor', tool_profile: { name: 'file.modify', input: { operations: [{ kind: 'edit', path: target }] } },
  }, env);
  const preview = await run(enable);
  expect(preview.code, preview.stderr).toBe(0);
  await hook('UserPromptSubmit');
  expect(await runs()).toHaveLength(0);
  const activated = await run([...enable, '--apply']);
  expect(activated.code, activated.stderr).toBe(0);
  const binding = readPortableBinding(root, home);
  expect(binding?.server).toBe(t.url);
  expect(JSON.parse((await guard()).stdout)).toMatchObject({ decision: 'deny' });
  const start = await hook('UserPromptSubmit', { prompt: 'Private prompt never leaves the client.' });
  expect(start.code, start.stderr).toBe(0);
  const [active] = await runs();
  expect(active?.status, start.stderr).toBe('active');
  expect(active?.intent).toBeNull();
  const allowed = await guard();
  expect(allowed.stdout, allowed.stderr).toBe('');
  expect(JSON.parse((await guard(path.join(root, '.git', 'HEAD'))).stdout)).toMatchObject({ decision: 'deny' });
  expect(JSON.parse((await guard(file, { STMA_URL: 'https://other.example.invalid' })).stdout)).toMatchObject({ decision: 'deny' });
  expect((await hook('PostToolUse', { tool_name: 'editor' })).code).toBe(0);
  await hook('Stop', { continuation_active: true });
  expect((await runs())[0]!.status).toBe('active');
  await hook('Stop');
  expect((await runs())[0]!.status).toBe('completed');
  expect(existsSync(path.join(root, '.stma'))).toBe(false);
  install();
  expect((await run(['portable', 'status'])).stdout).toContain('paused');
  await hook('UserPromptSubmit', { session_id: randomUUID() });
  expect(await runs()).toHaveLength(1);
  await run(['portable', 'disable', '--apply']);
  expect(readPortableBinding(root, home)).toBeUndefined();
});

it('captures a native Stop comparison, reads only its exact checkout and emits optional Git trailers', async () => {
  const { f, root, file, run, git, install, native, baseline, runs } = await runtime();
  install();
  const start = await native('UserPromptSubmit', 'start');
  const [active] = await runs();
  expect(active?.status, start.stderr).toBe('active');
  writeFileSync(file, 'it.skip("cart", () => true);\n');
  git('commit', '-am', 'Change test');
  const head = git('rev-parse', 'HEAD');
  const stop = await native('Stop', 'heartbeat');
  expect(stop.code, stop.stderr).toBe(0);
  expect(await runs()).toMatchObject([{ id: active!.id, status: 'waiting' }]);
  const state = JSON.parse(readFileSync(adapterProfilePaths(root, 'native').statePath, 'utf8'));
  expect(state.stopVerification?.runId, stop.stderr).toBe(active!.id);
  const end = await native('SessionEnd', 'finish');
  expect(end.code, end.stderr).toBe(0);
  expect(await runs()).toMatchObject([{ id: active!.id, status: 'completed' }]);
  const verify = (id: string) => run(['verify', '--profile', 'native', '--run', id]);
  const saved = await verify(active!.id);
  expect(saved.code, saved.stderr).toBe(0);
  expect(JSON.parse(saved.stdout)).toMatchObject({ kind: 'code', commit_sha: head, repository_identity: repo,
    integrity: { base_sha: baseline, files: [{ path: 'cart.test.ts', skips_added: 1 }] } });
  expect((await verify(randomUUID())).code).not.toBe(0);
  const cp = randomUUID();
  const trailer = (revision: string) => run(['trailer', '--work', f.workId, '--revision', revision,
    '--run', active!.id, '--checkpoint', cp]);
  const output = await trailer(String(f.revision));
  expect(output.stdout.trim().split('\n')).toEqual(['STMA-Work: ' + f.workId, 'STMA-Revision: ' + f.revision,
    'STMA-Run: ' + active!.id, 'STMA-Checkpoint: ' + cp]);
  expect((await trailer('1\nBcc: other')).code).not.toBe(0);
  writeFileSync(file, 'dirty\n');
  expect((await verify(active!.id)).code).not.toBe(0);
});

it('finishes an unguarded Stop when the checkout is dirty and offers a direct commit comparison', async () => {
  const { file, run, git, install, native, baseline, runs } = await runtime();
  install(false);
  const start = await native('UserPromptSubmit', 'start');
  expect(start.code, start.stderr).toBe(0);
  const [active] = await runs();
  expect(active?.status).toBe('active');
  const committed = 'it.skip("cart", () => true);\n';
  writeFileSync(file, committed);
  git('commit', '-am', 'Skip a test');
  const head = git('rev-parse', 'HEAD');
  writeFileSync(file, committed + 'it.skip("uncommitted", () => true);\n');
  expect(git('status', '--porcelain')).not.toBe('');
  const stop = await native('Stop', 'finish');
  expect(stop.code, stop.stderr).toBe(0);
  expect(await runs()).toMatchObject([{ id: active!.id, status: 'completed' }]);
  writeFileSync(file, committed);
  expect(git('status', '--porcelain')).toBe('');
  const missing = await run(['verify', '--profile', 'native', '--run', active!.id]);
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain('Use stma verify --base FULL_SHA');
  const direct = await run(['verify', '--base', baseline, '--head', head]);
  expect(direct.code, direct.stderr).toBe(0);
  expect(JSON.parse(direct.stdout)).toMatchObject({ kind: 'code', commit_sha: head, repository_identity: repo,
    integrity: { base_sha: baseline, files: [{ path: 'cart.test.ts', skips_added: 1 }] } });
});

it('exercises self-refresh over the actual catalog and project credential, only above the requested threshold', async () => {
  const { f, run, baseline } = await runtime();
  const started = await t.start(f);
  const refresh = (percentage: number) => run(['refresh', '--run', started.runId, '--context-pct', String(percentage),
    '--fixture', 'cart.test.ts', '--summary', 'Finish the remaining cart review on this commit.']);
  const below = await refresh(69);
  expect(below.code, below.stderr).toBe(0);
  expect(JSON.parse(below.stdout)).toMatchObject({ transferred: false, reason: 'below_threshold' });
  const made = await refresh(70);
  expect(made.code, made.stderr + made.stdout).toBe(0);
  const result = JSON.parse(made.stdout);
  expect(result).toMatchObject({ transferred: true, commit_sha: baseline });
  const retry = await refresh(70);
  expect(retry.code, retry.stderr).toBe(0);
  expect(JSON.parse(retry.stdout).session_id).toBe(result.session_id);
  expect(await t.call(f.agent.pat, 'update_run', { run_id: started.runId }, true)).toContain('stale_generation');
});

it('compares the live tool catalog and a pinned local export through the environment API, exposing only hashes', async () => {
  const { f, root, run } = await runtime();
  const { environmentChecks, memberships } = await import('../src/db/schema');
  const { deliveryStamps } = await import('../src/domain/deliveryStamp');
  const args = ['--team', f.team.slug, '--project', f.project.slug, '--surface', '--catalog', 'catalog.json'];
  // Only a test workspace owner may create the reference.
  await t.db.update(memberships).set({ role: 'owner' }).where(eq(memberships.userId, f.receiver.id));
  const marker = randomUUID();
  const exportTools = (description: string) => writeFileSync(path.join(root, 'catalog.json'), JSON.stringify({
    server: 'internal-service', version: '1.2.3', tools: [{ name: 'orders', description, inputSchema: { type: 'object' } }],
  }));
  exportTools('Reads totals');
  const file = path.join(root, '.mcp.json');
  writeFileSync(file, JSON.stringify({ mcpServers: { orders: { url: 'https://service.invalid', headers: { Authorization: marker } } } }));
  const baseline = await run(['env', 'baseline', ...args]);
  expect(baseline.code, baseline.stderr).toBe(0);
  expect(baseline.stdout).not.toContain(marker);
  expect(baseline.stdout).not.toContain('Reads totals');
  const started = await t.start(f);
  const check = () => run(['env', 'preflight', ...args, '--run', started.runId]);
  const before = await check();
  expect(before.code, before.stderr).toBe(0);
  expect(JSON.parse(before.stdout).surface).toMatchObject({ coverage: 'complete', drift: [] });
  exportTools('Writes totals');
  const result = await check();
  expect(result.code, result.stderr).toBe(0);
  const changed = JSON.parse(result.stdout);
  expect(changed.status).toBe('critical');
  expect(changed.surface.drift).toContain('TOOL_DEF_DRIFT');
  const rows = await t.db.select().from(environmentChecks).where(eq(environmentChecks.runId, started.runId));
  expect(rows).toHaveLength(2);
  expect(JSON.stringify(rows)).not.toContain(marker);
  expect(JSON.stringify(rows)).not.toContain('Writes totals');
  await t.call(f.agent.pat, 'submit_work', await t.submission(f, started));
  const [stamp] = await deliveryStamps(t.db, f.human, f.project.id, f.workId);
  expect(stamp?.body).toContain('TOOL_DEF_DRIFT');
  expect(stamp?.body).toContain(changed.surface.fingerprint);
  writeFileSync(file, 'broken');
  const incomplete = await run(['env', 'baseline', ...args]);
  expect(incomplete.code).not.toBe(0);
});

it('matches local Git trailers to the submitted revision and exact first-parent checkpoint', async () => {
  const { f, git, baseline, run, file } = await runtime();
  const { runCheckpoints } = await import('../src/db/schema');
  const call = (name: string, args: object) => t.call(f.agent.pat, name, { ...args });
  await call('update_handoff', { session_id: f.sessionId, action: 'accept' });
  const started = await call('start_run', {
    request_id: randomUUID(), repository_identity: repo, work_id: f.workId, expected_spec_revision: f.revision,
    checkpoint: { request_id: randomUUID(), kind: 'start', repository_identity: repo, commit_sha: baseline, worktree_clean: true },
  });
  await call('update_handoff', { session_id: f.sessionId, action: 'resume' });
  const [checkpoint] = await t.db.select().from(runCheckpoints).where(eq(runCheckpoints.runId, started.runId));
  const trailer = await run(['trailer', '--work', f.workId, '--revision', String(f.revision), '--run', started.runId,
    '--checkpoint', checkpoint!.id]);
  expect(trailer.code).toBe(0);
  writeFileSync(file, 'it("new cart", () => true);\n');
  git('commit', '-am', 'Change cart', '-m', trailer.stdout);
  const head = git('rev-parse', 'HEAD');
  const check = () => run(['trailer', '--check', head]);
  const unreported = await check();
  expect(unreported.code, unreported.stderr).toBe(2);
  expect(JSON.parse(unreported.stdout)).toEqual({ linked: false, reason: 'no_matching_record' });
  const input = await t.submission(f, started);
  input.artifacts[0]!.commit_sha = head;
  input.artifacts[0]!.integrity.head_sha = head;
  input.artifacts[0]!.integrity.base_sha = baseline;
  input.evidence[0]!.source_version = head;
  const receipt = await call('submit_work', input);
  const verified = await check();
  expect(verified.code, verified.stderr).toBe(0);
  expect(JSON.parse(verified.stdout)).toMatchObject({ linked: true, delivery_id: receipt.delivery_id,
    work_id: f.workId, spec_revision: f.revision, commit_sha: head, run_id: started.runId,
    checkpoint: { relation: 'first_parent', commit_sha: baseline, id: checkpoint!.id } });
  git('remote', 'set-url', 'origin', 'https://github.com/other/questions.git');
  expect((await check()).code).toBe(2);
  git('commit', '--allow-empty', '-m', 'Duplicates', '-m', trailer.stdout + 'STMA-Run: ' + randomUUID());
  expect((await run(['trailer', '--check', git('rev-parse', 'HEAD')])).stderr).toContain('Expected one STMA-Work');
});

it('tracks skill drift through the packaged CLI and refuses to promote broken references', async () => {
  const { f, root, run } = await runtime();
  const { memberships } = await import('../src/db/schema');
  await t.db.update(memberships).set({ role: 'owner' }).where(eq(memberships.userId, f.receiver.id));
  const args = ['--team', f.team.slug, '--project', f.project.slug, '--surface'];
  const folder = path.join(root, '.claude/skills/sample');
  mkdirSync(path.join(folder, 'references'), { recursive: true });
  const manifest = path.join(folder, 'SKILL.md');
  const header = '---\nname: sample\ndescription: private implementation\nversion: 2.3\n---\n';
  writeFileSync(manifest, header + '[policy](references/a.md)');
  const ref = path.join(folder, 'references/a.md');
  writeFileSync(ref, 'original');
  const inventory = await run(['env', 'skills']);
  expect(inventory.code, inventory.stderr).toBe(0);
  expect(JSON.parse(inventory.stdout).skills[0]).toMatchObject({ directory: '.claude/skills/sample', version: '2.3' });
  const surface = await run(['env', 'surface']);
  expect(surface.stdout).not.toMatch(/sample|private implementation|a\.md/);
  expect(JSON.parse(surface.stdout).skillInventory).toBe(1);
  const baseline = await run(['env', 'baseline', ...args]);
  expect(baseline.code, baseline.stderr).toBe(0);
  writeFileSync(ref, 'changed');
  const check = JSON.parse((await run(['env', 'preflight', ...args])).stdout);
  expect(check.status).toBe('warning');
  expect(check.surface.drift).toContain('SKILL_CHANGED');
  writeFileSync(manifest, header + '[missing](references/missing.md)');
  expect((await run(['env', 'skills'])).code).toBe(2);
  const broken = JSON.parse((await run(['env', 'preflight', ...args])).stdout);
  expect(broken.surface.skills.findings).toContain('broken_reference');
  expect((await run(['env', 'baseline', ...args])).code).not.toBe(0);
});
