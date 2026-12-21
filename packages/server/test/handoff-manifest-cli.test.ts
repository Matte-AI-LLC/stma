import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { reproducibilitySchema } from '@bridge/shared';
import { afterEach, expect, it } from 'vitest';
import { handoffManifest } from '../../cli/src/handoffManifest';
import { renderNews, type NewsHandoff } from '../../cli/src/news';

const roots: string[] = [];
function temp() {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'stma-manifest-')));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const cli = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [
  '--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href,
  fileURLToPath(new URL('../../cli/src/index.ts', import.meta.url)),
  'handoff-manifest', ...args,
], {
  cwd,
  encoding: 'utf8',
  env: { ...process.env, TEST_DB: 'omit-this-value', EXTRA_MANIFEST_VAR: 'unrelated' },
});

it('collects a fixture from the original system temp path with the same identity as a canonical refresh', () => {
  // Exercise the CLI boundary with TEMP unchanged. On Windows it can contain an 8.3 alias.
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'stma-refresh-root-'));
  roots.push(tempRoot);
  const root = realpathSync.native(tempRoot);
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  writeFileSync(path.join(root, 'fixture.json'), '{}');
  const args = ['--fixture', 'fixture.json'];
  const result = cli(tempRoot, ...args);
  expect(result.status, result.stderr).toBe(0);
  const fixture = [{ path: 'fixture.json', hash: digest('{}') }];
  expect(JSON.parse(result.stdout).fixtures).toEqual(fixture);
  expect(handoffManifest(root, args).fixtures).toEqual(fixture);
});

it('prints only local handoff JSON and hashes raw working bytes, including CRLF', () => {
  const root = temp();
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  mkdirSync(path.join(root, 'db'));
  writeFileSync(path.join(root, 'rows.csv'), 'omit-this-row\r\n');
  writeFileSync(path.join(root, 'empty.json'), '');
  writeFileSync(path.join(root, 'db/schema.sql'), 'schema');
  writeFileSync(path.join(root, 'db/seed.sql'), 'seed');
  writeFileSync(path.join(root, 'package-lock.json'), 'root lock');
  writeFileSync(path.join(root, 'db/Cargo.lock'), 'nested lock');
  writeFileSync(path.join(root, '.env'), 'LOCAL_ONLY=ignore');
  const before = readdirSync(root);
  const result = cli(root,
    '--fixture', 'rows.csv', '--fixture=empty.json', '--seed', 'db/seed.sql', '--schema', 'db/schema.sql',
    '--lockfile', 'db/Cargo.lock', '--env-name', 'TEST_DB', '--sdk', 'swift=6.0', '--runtime', 'python=3.12',
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).not.toMatch(/omit-this|LOCAL_ONLY|EXTRA_MANIFEST_VAR/);
  expect(reproducibilitySchema.parse(JSON.parse(result.stdout))).toEqual({
    fixtures: [{ path: 'empty.json', hash: digest('') }, { path: 'rows.csv', hash: digest('omit-this-row\r\n') }],
    seeds: [{ path: 'db/seed.sql', hash: digest('seed') }],
    schemas: [{ path: 'db/schema.sql', hash: digest('schema') }],
    lockfiles: [{ path: 'db/Cargo.lock', hash: digest('nested lock') }, { path: 'package-lock.json', hash: digest('root lock') }],
    envVarNames: ['TEST_DB'],
    sdks: { swift: '6.0' },
    runtimes: { node: process.versions.node, python: '3.12' },
    platform: process.platform,
    arch: process.arch,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  expect(readdirSync(root)).toEqual(before);
});

it('fails outside a checkout and never includes malformed arguments in diagnostics', () => {
  const root = temp();
  const missingGit = cli(root);
  expect(missingGit.status).toBe(1);
  expect(missingGit.stderr).toContain('Git checkout');
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  const invalid = cli(root, '--env-name', 'TEST_DB=omit-this-value');
  expect(invalid.status).toBe(1);
  expect(invalid.stdout).toBe('');
  expect(invalid.stderr).not.toContain('omit-this-value');
});

it('refuses missing inputs, duplicate versions, malformed flags and secret paths', () => {
  const root = temp();
  writeFileSync(path.join(root, '.env'), 'DOTENV_ONLY=ignore');
  writeFileSync(path.join(root, 'credentials.json'), '{}');
  writeFileSync(path.join(root, 'test.pem'), 'ignore');
  mkdirSync(path.join(root, 'directory'));
  for (const args of [
    ['--fixture', '.env'], ['--lockfile', 'test.pem'], ['--seed', 'credentials.json'],
    ['--schema', 'directory'], ['--fixture', 'missing'], ['--fixture', '../file'],
    ['--env-name', 'DOTENV_ONLY'], ['--env-name'], ['--sdk', 'wat'], ['--runtime', 'node=1'],
    ['--sdk', 'tool=1', '--sdk', 'tool=2'], ['--run', 'echo'], ['--sdk', 'tool=bad value'],
  ]) expect(() => handoffManifest(root, args, {}), args.join(' ')).toThrow();
});

it('refuses aliased inputs including an automatic lockfile and a linked parent directory', () => {
  const root = temp();
  const external = temp();
  const privateFile = path.join(external, 'file');
  writeFileSync(privateFile, 'outside');
  symlinkSync(external, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  expect(() => handoffManifest(root, ['--fixture', 'linked/file'])).toThrow(/Cannot hash/);
  linkSync(privateFile, path.join(root, 'copy'));
  expect(() => handoffManifest(root, ['--fixture', 'copy'])).toThrow(/Cannot hash/);
  const lock = path.join(root, 'package-lock.json');
  if (process.platform === 'win32') linkSync(privateFile, lock);
  else symlinkSync(privateFile, lock);
  expect(() => handoffManifest(root, [])).toThrow(/Cannot hash/);
});

it('prompts for local measurement only on pinned handoffs, without rendering peer input', () => {
  const offer: NewsHandoff = {
    kind: 'handoff', sessionId: 'test', team: 'qa', title: 'Review', from: 'Alice', at: 'today',
    resume: { branch: 'main' },
  };
  expect(renderNews([offer], 0)).not.toContain('handoff-manifest');
  const checkpoint = { reproducibility: { fixtures: [{ path: 'do not print', hash: 'peer hash' }] } };
  for (const assignedTo of [null, { agent: 'test', device: null, thisAgent: true }]) {
    const message = renderNews([{ ...offer, assignedTo, resume: { checkpoint } }], 0);
    expect(message).toContain('stma handoff-manifest');
    expect(message).not.toMatch(/do not print|peer hash/);
  }
});
