import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { workArtifactSchema } from '@bridge/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { reviewWorktree, verifyDelivery } from '../../cli/src/verify';

let root: string;
const remote = 'https://example.invalid/org/app.git';
const git = (...args: string[]) =>
  execFileSync('git', [
    '-c', 'user.name=Tester', '-c', 'user.email=verify@example.invalid', '-c', 'core.hooksPath=',
    '-c', 'core.autocrlf=false', ...args,
  ], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function write(name: string, content: string | Buffer) {
  const file = path.join(root, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}
function commit() {
  git('add', '-f', '--all');
  git('commit', '--no-gpg-sign', '-qm', 'Local test');
  return git('rev-parse', 'HEAD');
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'stma-verify-')));
  git('init', '--quiet');
  git('remote', 'add', 'origin', 'https://me:omit-user-info@example.invalid/Org/App.git?token=omit-query#omit-fragment');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const cli = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [
  '--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href,
  fileURLToPath(new URL('../../cli/src/index.ts', import.meta.url)),
  'verify', ...args,
], { cwd, encoding: 'utf8' });

function report(value: unknown) {
  const artifact = workArtifactSchema.parse(value);
  if (artifact.kind !== 'code' || !artifact.integrity) throw new Error('Expected an integrity report.');
  return artifact.integrity;
}

it('compares two committed trees and prints an artifact without patch text, credentials or dirty changes', () => {
  write('tests/auth [id].test.ts', '  expect(user).toBeDefined();\n');
  write('tests/auth i.test.ts', '  expect(other).toBeTruthy();\n');
  write('tests/test_checks.py', '    self.assertTrue(active)\n    assert enabled\n');
  write('old.test.ts', '  assert.ok(saved);\n');
  const base = commit();
  write('tests/auth [id].test.ts', 'it.skip("omit-private-body", () => {});\n');
  write('tests/auth i.test.ts', '  expect(other).toBeFalsy();\n');
  write('tests/test_checks.py', '@pytest.mark.skip(reason="omit-reason")\n');
  write('src/page.ts', '// @ts-ignore\n// @ts-expect-error\nconst text = "test.skip()";\n');
  unlinkSync(path.join(root, 'old.test.ts'));
  write('picture.png', Buffer.from([0, 1, 2, 3]));
  write('notes.md', 'omit-instructions\n');
  const head = commit();
  write('src/page.ts', 'changed locally\n');
  git('add', 'src/page.ts');
  write('tests/auth [id].test.ts', 'uncommitted\n');
  write('omit-untracked.js', '// @ts-ignore\n');
  const result = cli(root, '--base', base);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout + result.stderr).not.toMatch(/omit-|uncommitted|changed locally|expect\(|assertTrue/);
  const artifact = JSON.parse(result.stdout);
  expect(artifact).toMatchObject({ kind: 'code', repository_identity: 'example.invalid/org/app', commit_sha: head });
  const data = report(artifact);
  expect(data).toMatchObject({ version: 1, base_sha: base, head_sha: head, total_paths: 7, repository_identity: 'example.invalid/org/app' });
  expect(data.files).toHaveLength(7);
  const find = (name: string) => data.files.find((f) => f.path === name);
  expect(find('tests/auth [id].test.ts')).toMatchObject({ scan: 'text', skips_added: 1, assertions_removed: 1 });
  expect(find('tests/auth i.test.ts')).toMatchObject({ scan: 'text', skips_added: 0, assertions_removed: 0 });
  expect(find('tests/test_checks.py')).toMatchObject({ scan: 'text', skips_added: 1, assertions_removed: 2 });
  expect(find('old.test.ts')).toMatchObject({ scan: 'text', assertions_removed: 1 });
  expect(find('src/page.ts')).toMatchObject({ scan: 'text', suppressions_added: 2, skips_added: 0 });
  expect(find('picture.png')).toMatchObject({ scan: 'binary' });
  expect(find('notes.md')).toMatchObject({ scan: 'unscanned' });
  expect(git('show', ':src/page.ts')).toBe('changed locally');
});

it('reads literal paths without invoking configured external or text conversion drivers', () => {
  git('config', 'diff.check.command', 'exit 1');
  git('config', 'diff.check.textconv', 'exit 1');
  write('.gitattributes', '*.ts diff=check\n');
  write('tests/-input.ts', 'expect(active).toBe(true);\n');
  const base = commit();
  write('tests/-input.ts', 'test.skip("deferred", action);\n');
  commit();
  const data = report(verifyDelivery(root, remote, ['--base', base]));
  expect(data.files).toEqual([{
    path: 'tests/-input.ts', scan: 'text', skips_added: 1, assertions_removed: 1, suppressions_added: 0,
  }]);
});

it('distinguishes equal trees and an explicit historical head from missing revisions', () => {
  write('code.ts', 'before\n');
  const base = commit();
  write('code.ts', 'after\n');
  const head = commit();
  write('another.ts', 'latest\n');
  commit();
  expect(report(verifyDelivery(root, remote, ['--base', base, '--head', base]))).toMatchObject({ total_paths: 0, files: [] });
  expect(report(verifyDelivery(root, remote, ['--base', base.toUpperCase(), '--head', head]))).toMatchObject({
    base_sha: base, head_sha: head, total_paths: 1, files: [{ path: 'code.ts' }],
  });
  for (const args of [
    [], ['--base', base.slice(0, 12)], ['--base', 'HEAD'], ['--base', base, '--base', base],
    ['--base', base, '--head', '--help'], ['--base', base, '--extra'], ['--base', '0'.repeat(base.length)],
    ['--base', git('rev-parse', 'HEAD^{tree}')],
  ]) expect(() => verifyDelivery(root, remote, args)).toThrow(/commit/i);
});

it('omits sensitive paths and marks large files unscanned while retaining the true count', () => {
  write('code.ts', 'base\n');
  const base = commit();
  write('.env.local', 'NOT_SHARED=omit\n');
  write('credentials.json', '{}\n');
  write('private.pem', 'private\n');
  write('stma_' + 'a'.repeat(40) + '.ts', 'private\n');
  write('oversize.ts', '// @ts-ignore\n' + 'a'.repeat(300_000));
  commit();
  const data = report(verifyDelivery(root, remote, ['--base', base]));
  expect(data.total_paths).toBe(5);
  expect(data.files).toEqual([{
    path: 'oversize.ts', scan: 'unscanned', skips_added: 0, assertions_removed: 0, suppressions_added: 0,
  }]);
});

it('limits the diagnostic payload independently of the total number of changed paths', () => {
  write('code.ts', 'base\n');
  const base = commit();
  for (let n = 0; n < 106; n++) write('test/' + '界'.repeat(79) + n + '.js', 'it.skip("example");\n');
  commit();
  const artifact = verifyDelivery(root, remote, ['--base', base]);
  const data = report(artifact);
  expect(data.total_paths).toBe(106);
  expect(data.files.length).toBeGreaterThan(0);
  expect(data.files.length).toBeLessThan(100);
  expect(Buffer.byteLength(JSON.stringify(artifact))).toBeLessThanOrEqual(32 * 1024);
}, 30_000);

it('refuses a subdirectory, invalid flags and local-only origins without echoing private input', () => {
  write('src/entry.ts', 'base\n');
  const base = commit();
  const outside = cli(path.join(root, 'src'), '--base', base);
  expect(outside.status).toBe(1);
  expect(outside.stderr).toContain('Git checkout');
  const invalid = cli(root, '--base', 'omit-bad-revision');
  expect(invalid.status).toBe(1);
  expect(invalid.stdout + invalid.stderr).not.toContain('omit-');
  git('remote', 'set-url', 'origin', '/private/omit-local-path');
  const local = cli(root, '--base', base);
  expect(local.status).toBe(1);
  expect(local.stdout + local.stderr).not.toContain('omit-');
}, 20_000);

it('reviews a worktree from its starting commit with local-only upstream warnings and no writes', () => {
  write('start.txt', 'before');
  const base = commit();
  const args = ['--base', base];
  const unknown = reviewWorktree(root, args);
  expect(unknown).toMatchObject({ base, head: base, local_paths: 0, commits_ahead: null });
  expect(unknown.warnings.join(' ')).toContain('unknown');
  const branch = git('branch', '--show-current');
  git('update-ref', 'refs/remotes/origin/fixture', base);
  git('branch', '--set-upstream-to=origin/fixture', branch);
  expect(reviewWorktree(root, args).warnings).toEqual([]);
  write('new.txt', 'stays-private');
  const head = commit();
  write('start.txt', 'modified');
  write('.env', 'private');
  const before = git('status', '--short');
  const changed = reviewWorktree(root, args);
  expect(changed).toMatchObject({ base, head, committed_paths: 1, files: [{ path: 'new.txt', change: 'A' }],
    commits_ahead: 1, cached_upstream: base, conflicts: 0, local_files: [{ path: 'start.txt' }] });
  expect(changed.warnings).toHaveLength(2);
  expect(JSON.stringify(changed)).not.toMatch(/omit-|private|\.env/);
  expect(git('status', '--short')).toBe(before);
  expect(() => reviewWorktree(root, ['--base', 'HEAD'])).toThrow(/FULL_START_COMMIT/);
  expect(() => reviewWorktree(root, [...args, '--apply'])).toThrow(/FULL_START_COMMIT/);
  git('checkout', '-q', '--detach', head);
  expect(reviewWorktree(root, args).commits_ahead).toBeNull();
});
