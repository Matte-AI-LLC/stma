import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { policyDocumentSchema, fingerprintJson } from '@bridge/shared';
import { applyPolicy } from '../../cli/src/policy';
import { executableInvocation, trustedExecutable } from '../../cli/src/trustedCommand';
import { credentialPath, encodeTerminalCredential, revokeTerminalCredential } from '../../cli/src/oauthLocal';
import { VERSION } from '../../cli/src/version';

const roots: string[] = [];
const temp = () => { const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'stma-cli-hardening-'))); roots.push(root); return root; };
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const document = policyDocumentSchema.parse({ guidance: ['Review every delivery'] });

it.each(['claude-code', 'codex', 'cursor'])('does not write policy through %s file aliases', (client) => {
  const base = temp(); const root = path.join(base, 'repo'); mkdirSync(root);
  const outside = path.join(base, 'outside'); writeFileSync(outside, 'private original');
  const destination = client === 'claude-code' ? path.join(root, 'CLAUDE.md') : client === 'cursor'
    ? path.join(root, '.cursor', 'rules', 'stma-policy.mdc') : path.join(root, 'AGENTS.md');
  mkdirSync(path.dirname(destination), { recursive: true });
  // Hardlinks need no administrator/developer-mode symlink permission on Windows.
  linkSync(outside, destination);
  expect(() => applyPolicy(root, document, fingerprintJson(document), client)).toThrow(/alias/);
  expect(readFileSync(outside, 'utf8')).toBe('private original');
  expect(existsSync(path.join(root, '.stma', 'effective-policy.json'))).toBe(false);
});

it.skipIf(process.platform === 'win32')('refuses symlinked policy parents and cache before changing any file', () => {
  for (const alias of ['.cursor', '.stma', 'CLAUDE.md']) {
    const base = temp(); const root = path.join(base, 'repo'); mkdirSync(root);
    const outside = path.join(base, 'outside'); mkdirSync(outside);
    const destination = path.join(root, alias);
    if (alias === 'CLAUDE.md') { const secret = path.join(outside, 'secret'); writeFileSync(secret, 'unchanged'); symlinkSync(secret, destination); }
    else symlinkSync(outside, destination, 'dir');
    expect(() => applyPolicy(root, document, fingerprintJson(document), alias === '.cursor' ? 'cursor' : 'claude-code')).toThrow(/alias/);
    expect(existsSync(path.join(outside, 'effective-policy.json'))).toBe(false);
    expect(existsSync(path.join(outside, 'rules'))).toBe(false);
  }
});

it('ignores checkout, descendant and relative PATH entries when choosing a CLI', () => {
  const root = temp(); const repo = path.join(root, 'repo'); const bin = path.join(root, 'installed');
  const local = path.join(repo, 'bin'); mkdirSync(local, { recursive: true }); mkdirSync(bin);
  const name = process.platform === 'win32' ? 'claude.cmd' : 'claude';
  for (const dir of [repo, local, bin]) { writeFileSync(path.join(dir, name), 'fixture'); chmodSync(path.join(dir, name), 0o700); }
  const env = { PATH: ['.', 'bin', repo, local, bin].join(path.delimiter) };
  // Windows' native resolver expands 8.3 aliases such as RUNNER~1. Compare
  // canonical native paths rather than two spellings of the same file.
  expect(trustedExecutable('claude', repo, env)).toBe(realpathSync.native(path.join(bin, name)));
  expect(() => trustedExecutable('claude', repo, { PATH: [repo, local, '.'].join(path.delimiter) })).toThrow(/outside the checkout/);
});

it.skipIf(process.platform === 'win32')('does not trust a checkout PATH directory even when it aliases external executables', () => {
  const root = temp(); const repo = path.join(root, 'repo'); const installed = path.join(root, 'installed');
  mkdirSync(repo); mkdirSync(installed);
  writeFileSync(path.join(installed, 'claude'), 'fixture'); chmodSync(path.join(installed, 'claude'), 0o700);
  const alias = path.join(repo, 'bin'); symlinkSync(installed, alias, 'dir');
  expect(() => trustedExecutable('claude', repo, { PATH: alias })).toThrow(/outside the checkout/);
});

it('uses an absolute Windows shim with AutoRun/delayed expansion disabled and refuses command syntax', () => {
  const call = executableInvocation('C:\\Program Files\\tools\\claude.cmd', ['mcp', 'add', '--header', 'Authorization: synthetic'], 'win32', { SystemRoot: 'C:\\Windows' });
  expect(call.file).toBe('C:\\Windows\\System32\\cmd.exe');
  expect(call.args.slice(0, 4)).toEqual(['/d', '/v:off', '/s', '/c']);
  expect(call.args[4]).toContain('"C:\\Program Files\\tools\\claude.cmd"');
  for (const value of ['& calc', '%PATH%', '" & calc', '!secret!', 'line\nnext']) {
    expect(() => executableInvocation('C:\\tools\\claude.cmd', [value], 'win32', { SystemRoot: 'C:\\Windows' })).toThrow(/Unsafe/);
  }
});

it('identifies the CLI on terminal self-revocation and forgets only a confirmed credential', async () => {
  const home = temp();
  const file = credentialPath('fixture', home);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(encodeTerminalCredential('fixture', 'https://stma.example', `stma_${'a'.repeat(40)}`, home)), { mode: 0o600 });
  const request = vi.fn(async (_url: string, _options: RequestInit) => new Response('{}', { status: 200 })); vi.stubGlobal('fetch', request);
  expect(await revokeTerminalCredential('fixture', home)).toBe(true);
  const headers = new Headers(request.mock.calls[0]![1].headers);
  expect(headers.get('x-stma-client')).toBe(`stma/${VERSION}`);
  expect(JSON.parse(String(request.mock.calls[0]![1].body))).toEqual({ reason: 'disconnected' });
});

it.each([404, 405, 501, 429, 403, 500])('connect diagnoses HTTP %s without recommending an unrelated upgrade', async (status) => {
  const server = createServer((_req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end('{}'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number }; const home = temp();
  execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', 'init', '-b', 'main', home], { stdio: 'pipe', windowsHide: true });
  execFileSync('git', ['-C', home, 'remote', 'add', 'origin', 'https://github.com/example/launch-fixture.git'], { stdio: 'pipe', windowsHide: true });
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home };
  for (const name of ['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR']) if (process.env[name]) env[name] = process.env[name];
  try {
    const cli = fileURLToPath(new URL('../dist/agent-runtime.js', import.meta.url));
    const child = spawn(process.execPath, [cli, 'connect', `stma_enroll_${'c'.repeat(40)}`, '--server', `http://127.0.0.1:${address.port}`, '--yes'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; child.stdout!.on('data', (value) => output += value); child.stderr!.on('data', (value) => output += value);
    const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    expect(code).not.toBe(0); expect(output).toContain(status === 404 ? 'This code is invalid' : `HTTP ${status}`);
    expect(output.includes('may predate stma connect')).toBe([405, 501].includes(status));
    expect(existsSync(path.join(home, '.stma', 'oauth'))).toBe(false);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});
