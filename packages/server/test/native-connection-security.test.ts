import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { adapterProfilePaths, installAdapter, ownedAdapterHooks } from '../../cli/src/adapters';
import { appendClaudeEntry, claudeEntryBearer, removeClaudeEntry } from '../../cli/src/claudeConfig';
import { credentialPath, encodeTerminalCredential } from '../../cli/src/oauthLocal';
import { disconnectOwnedProfile, repairedNativeArtifacts, type NativeArtifacts } from '../../cli/src/terminalDisconnect';
import { setupDigest, setupFile, TerminalSetup } from '../../cli/src/terminalSetup';
import { windowsPrivateDirectory, windowsPrivateFile } from '../../cli/src/windowsAcl';
import { nativeChildEnvironment, windowsSystemExecutable } from '../../cli/src/windowsCommands';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, unlinkSync: vi.fn(fs.unlinkSync) };
});

const roots: string[] = [];
const token = `stma_${'a'.repeat(40)}`;
const otherToken = `stma_${'b'.repeat(40)}`;
const alias = 'stma-fixture-1234';
const server = 'https://fixture.example';
const temp = () => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'stma-native-security-')));
  roots.push(root);
  // windowsPrivateFile refuses a parent another account can write, and %TEMP% can
  // be one: Codex's Windows sandbox grants its group Modify there. These tests ask
  // other questions, so their root is made private first.
  if (process.platform === 'win32') expect(windowsPrivateDirectory(root, 'ensure')).toMatchObject({ ok: true, writers: [] });
  return root;
};
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it('writes native Claude JSON with no secret child argv and preserves other scopes/settings', () => {
  const root = temp(); const foreign = { preferences: { theme: 'dark' }, mcpServers: { docs: { type: 'http', url: 'https://docs.example/mcp' } }, projects: { '/another': { allowedTools: ['Read'] } } };
  const next = appendClaudeEntry(JSON.stringify(foreign), root, alias, server + '/mcp', token);
  expect(claudeEntryBearer(next, root, alias, server + '/mcp')).toBe(token);
  expect(JSON.parse(next)).toMatchObject(foreign);
  const removed = removeClaudeEntry(next, root, alias, server + '/mcp', setupDigest(token));
  expect(JSON.parse(removed!)).toEqual(foreign);
  const changed = next.replace(token, otherToken);
  expect(removeClaudeEntry(changed, root, alias, server + '/mcp', setupDigest(token))).toBeUndefined();
  const source = readFileSync(path.join(__dirname, '../../cli/src/index.ts'), 'utf8');
  const stage = source.slice(source.indexOf("run('MCP registration'"), source.indexOf('setup.finish();', source.indexOf("run('MCP registration'")));
  expect(stage).toContain("setup.write('claude'");
  expect(stage).not.toMatch(/claudeCli\(|--header|spawnSync/);
});

it('refuses ambiguous scopes, existing aliases and unsafe native files', () => {
  const root = temp();
  expect(() => appendClaudeEntry(JSON.stringify({ mcpServers: { [alias]: {} } }), root, alias, server + '/mcp', token)).toThrow(/already/);
  expect(() => appendClaudeEntry(JSON.stringify({ projects: { [root]: { mcpServers: [] } } }), root, alias, server + '/mcp', token)).toThrow(/not an object/);
  const home = path.join(root, 'home'); mkdirSync(home); const native = path.join(home, '.claude.json'); const other = path.join(home, 'foreign');
  writeFileSync(other, '{}'); linkSync(other, native);
  const setup = TerminalSetup.begin(path.join(root, 'journal'), root, path.join(home, 'credential'), native, { target: 'claude-code', alias, profile: 'fixture', server });
  expect(() => setup.write('claude', appendClaudeEntry('{}', root, alias, server + '/mcp', token), Buffer.from('{}'))).toThrow(/bounded regular/);
  expect(readFileSync(other, 'utf8')).toBe('{}');
});

it('serializes Claude writers across checkouts and rejects stale observed bytes', () => {
  const base = temp(); const root = path.join(base, 'repo'); const other = path.join(base, 'other'); mkdirSync(root); mkdirSync(other);
  const native = path.join(base, '.claude.json'); writeFileSync(native, '{}');
  const a = TerminalSetup.begin(path.join(root, 'journal'), root, path.join(base, 'a'), native, { target: 'claude-code', alias, profile: 'first', server });
  const b = TerminalSetup.begin(path.join(other, 'journal'), other, path.join(base, 'b'), native, { target: 'claude-code', alias: 'stma-other-5678', profile: 'second', server });
  const before = setupFile(native)!;
  a.withNativeConfigLock(() => expect(() => b.write('claude', '{}', before)).toThrow(/lock/));
  const first = appendClaudeEntry('{}', root, alias, server + '/mcp', token); a.write('claude', first, before);
  expect(() => b.write('claude', '{}', before)).toThrow(/changed/);
  expect(claudeEntryBearer(readFileSync(native, 'utf8'), root, alias, server + '/mcp')).toBe(token);
  if (process.platform !== 'win32') expect(statSync(native).mode & 0o777).toBe(0o600);
});

it('removes inherited inspector controls while retaining ordinary user model/config settings', () => {
  const env = { BUN_INSPECT: 'ws://127.0.0.1:9230', bun_inspect_connect_to: 'ws://fixture', NODE_INSPECT_RESUME_ON_START: '1', NODE_OPTIONS: '--max-old-space-size=2048 --inspect=127.0.0.1:9230 --inspect-port 9230 --require trusted-loader', CLAUDE_CONFIG_DIR: '/fixture/profile', ANTHROPIC_MODEL: 'owner-model', PATH: '/fixture/bin' };
  expect(nativeChildEnvironment(env)).toEqual({ NODE_OPTIONS: '--max-old-space-size=2048 --require trusted-loader', CLAUDE_CONFIG_DIR: '/fixture/profile', ANTHROPIC_MODEL: 'owner-model', PATH: '/fixture/bin' });
  expect(env.BUN_INSPECT).toBeTruthy();
});

function fixture() {
  const base = temp(); const root = path.join(base, 'repo'); const home = path.join(base, 'home');
  mkdirSync(path.join(root, '.git', 'info'), { recursive: true }); mkdirSync(home);
  const native = path.join(home, '.claude.json');
  writeFileSync(native, appendClaudeEntry('{}', root, alias, server + '/mcp', token), { mode: 0o600 });
  const runtimeText = '// disposable standalone fixture\n'; const runtimeDigest = setupDigest(runtimeText); const runtime = path.join(root, '.stma', `runtime-${runtimeDigest}.mjs`);
  const installed = installAdapter({ root, config: { schemaVersion: 2, target: 'claude-code', profileId: 'fixture', team: 'fixture', project: 'fixture', agentName: 'fixture', applyPolicy: false, preflight: false, writeGuard: true }, command: `node "${runtime}"`, apply: true });
  writeFileSync(runtime, runtimeText, { mode: 0o600 });
  const exclude = path.join(root, '.git', 'info', 'exclude'); const before = '# owner patterns\n'; const suffix = '\n# Local agent coordination (not shared with the repository)\n/.stma/\n/.claude/settings.local.json\n'; writeFileSync(exclude, before + suffix);
  const artifacts: NativeArtifacts = { version: 1, nativeConfig: setupDigest(native), bearerDigest: setupDigest(token), nativeWasAbsent: true, runtimeDigest, hookWasAbsent: true, hookDigest: setupDigest(JSON.stringify(ownedAdapterHooks(installed.hooks, 'fixture'))), exclude: { file: exclude, beforeDigest: setupDigest(before), afterDigest: setupDigest(before + suffix), suffix } };
  const paths = adapterProfilePaths(root, 'fixture');
  writeFileSync(paths.statePath, JSON.stringify({ server, mcpAlias: alias, connection: { client: 'oauth-local', alias: 'fixture-secret' }, nativeArtifacts: artifacts }), { mode: 0o600 });
  const credential = credentialPath('fixture-secret', home);
  const protectedValue = encodeTerminalCredential('fixture-secret', server, token, home);
  writeFileSync(credential, JSON.stringify(protectedValue), { mode: 0o600 });
  return { root, home, native, credential, paths, installed, runtime, exclude, before };
}

it('keeps an offline disconnect retryable, then removes exact owned config/artifacts after revocation', async () => {
  const f = fixture(); const fetcher = vi.fn().mockResolvedValueOnce(new Response('{}', { status: 503 })).mockResolvedValueOnce(new Response('{}', { status: 200 })); vi.stubGlobal('fetch', fetcher);
  const options = { root: f.root, profileId: 'fixture', nativeFile: f.native, home: f.home };
  expect(await disconnectOwnedProfile(options)).toMatchObject({ disconnected: false, revoked: false, reason: 'revocation_unconfirmed' });
  for (const file of [f.native, f.credential, f.paths.statePath, f.paths.adapterPath, f.installed.hookPath, f.runtime]) expect(existsSync(file)).toBe(true);
  expect(await disconnectOwnedProfile(options)).toEqual({ disconnected: true, revoked: true, retained: [] });
  for (const file of [f.native, f.credential, f.paths.statePath, f.paths.adapterPath, f.installed.hookPath, f.runtime]) expect(existsSync(file), file).toBe(false);
  expect(readFileSync(f.exclude, 'utf8')).toBe(f.before);
  expect(existsSync(path.join(f.home, '.stma', 'oauth'))).toBe(false);
});

it('preserves changed native entries and excludes without deleting another identity', async () => {
  const f = fixture(); writeFileSync(f.native, readFileSync(f.native, 'utf8').replace(token, otherToken)); writeFileSync(f.exclude, '# user changed this\n'); vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  const result = await disconnectOwnedProfile({ root: f.root, profileId: 'fixture', nativeFile: f.native, home: f.home });
  expect(result).toMatchObject({ disconnected: true, revoked: true }); expect(result.retained).toContain('modified native MCP entry'); expect(result.retained).toContain('modified/shared Git excludes');
  expect(claudeEntryBearer(readFileSync(f.native, 'utf8'), f.root, alias, server + '/mcp')).toBe(otherToken);
  expect(readFileSync(f.exclude, 'utf8')).toBe('# user changed this\n');
});


it('keeps a runtime and excludes still shared by another adapter profile', async () => {
  const f = fixture();
  installAdapter({ root: f.root, config: { schemaVersion: 2, target: 'codex', profileId: 'second', team: 'fixture', project: 'fixture', agentName: 'second', applyPolicy: false, preflight: false }, command: `node "${f.runtime}"`, apply: true });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  const result = await disconnectOwnedProfile({ root: f.root, profileId: 'fixture', nativeFile: f.native, home: f.home });
  expect(result.disconnected).toBe(true); expect(result.retained).toContain('shared runtime'); expect(result.retained).toContain('shared Git excludes');
  expect(existsSync(f.runtime)).toBe(true); expect(existsSync(adapterProfilePaths(f.root, 'second').adapterPath)).toBe(true);
});

it('retains modified hooks and private retry state even after confirmed remote revocation', async () => {
  const f = fixture(); const original = readFileSync(f.installed.hookPath, 'utf8');
  writeFileSync(f.installed.hookPath, original.replace('adapter hook', 'adapter hook --user-change=true'));
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  const options = { root: f.root, profileId: 'fixture', nativeFile: f.native, home: f.home };
  expect(await disconnectOwnedProfile(options)).toMatchObject({ disconnected: false, revoked: true, reason: 'owned_hooks_changed' });
  expect(existsSync(f.credential)).toBe(true); expect(existsSync(f.paths.statePath)).toBe(true);
  writeFileSync(f.installed.hookPath, original);
  expect((await disconnectOwnedProfile(options)).disconnected).toBe(true);
});


it('refreshes ownership on explicit hook repair and cleans both verified runtime versions', async () => {
  const f = fixture();
  const nextBytes = '// repaired disposable runtime\n'; const digest = setupDigest(nextBytes); const runtime = path.join(f.root, '.stma', `runtime-${digest}.mjs`); writeFileSync(runtime, nextBytes, { mode: 0o600 });
  const repaired = installAdapter({ root: f.root, config: f.installed.config, command: `node "${runtime}"`, apply: true, replace: true });
  const state = JSON.parse(readFileSync(f.paths.statePath, 'utf8'));
  state.nativeArtifacts = repairedNativeArtifacts(state.nativeArtifacts, repaired.hooks, 'fixture', digest);
  writeFileSync(f.paths.statePath, JSON.stringify(state), { mode: 0o600 });
  expect(state.nativeArtifacts.previousRuntimeDigests).toContain(path.basename(f.runtime).slice(8, -4));
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  expect((await disconnectOwnedProfile({ root: f.root, profileId: 'fixture', nativeFile: f.native, home: f.home })).disconnected).toBe(true);
  expect(existsSync(runtime)).toBe(false); expect(existsSync(f.runtime)).toBe(false);
});


it.skipIf(process.platform !== 'win32')('protects native file ACL and refuses a writable parent without changing that parent', () => {
  const directory = temp(); const file = path.join(directory, '.claude.json'); writeFileSync(file, '{}');
  windowsPrivateFile(file);
  const powershell = (script: string) => {
    const result = spawnSync(windowsSystemExecutable('powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, STMA_TEST_NATIVE_FILE: file, STMA_TEST_NATIVE_DIRECTORY: directory }, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' });
    expect(result.status, result.stderr).toBe(0); return result.stdout.trim();
  };
  expect(powershell('[Console]::Out.Write(([IO.FileInfo]::new($env:STMA_TEST_NATIVE_FILE)).GetAccessControl().AreAccessRulesProtected)')).toBe('True');
  powershell("$i=[IO.DirectoryInfo]::new($env:STMA_TEST_NATIVE_DIRECTORY); $s=$i.GetAccessControl(); $s.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]'S-1-1-0',[Security.AccessControl.FileSystemRights]::Modify,[Security.AccessControl.AccessControlType]::Allow)); $i.SetAccessControl($s)");
  const before = powershell('[Console]::Out.Write(([IO.DirectoryInfo]::new($env:STMA_TEST_NATIVE_DIRECTORY)).GetAccessControl().Sddl)');
  expect(() => windowsPrivateFile(file)).toThrow(/could not be made private/);
  expect(powershell('[Console]::Out.Write(([IO.DirectoryInfo]::new($env:STMA_TEST_NATIVE_DIRECTORY)).GetAccessControl().Sddl)')).toBe(before);
});


it.each(['canonical', 'legacy-alias'])('disconnects through a checkout alias and removes the %s Claude project key', async (key) => {
  const f = fixture(); const aliasRoot = path.join(path.dirname(f.root), 'checkout-alias');
  symlinkSync(f.root, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
  if (key === 'legacy-alias') {
    const config = JSON.parse(readFileSync(f.native, 'utf8'));
    config.projects[aliasRoot] = config.projects[f.root]; delete config.projects[f.root];
    writeFileSync(f.native, JSON.stringify(config), { mode: 0o600 });
  }
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  const result = await disconnectOwnedProfile({ root: aliasRoot, profileId: 'fixture', nativeFile: f.native, home: f.home });
  expect(result).toEqual({ disconnected: true, revoked: true, retained: [] });
  expect(existsSync(f.native)).toBe(false); expect(existsSync(f.credential)).toBe(false); expect(existsSync(f.paths.adapterPath)).toBe(false); expect(existsSync(f.runtime)).toBe(false);
});


it('keeps unreadable foreign sibling hooks untouched, preserves uncertain artifacts and forgets the revoked credential', async () => {
  const f = fixture(); const foreign = path.join(path.dirname(f.root), 'foreign-hooks'); mkdirSync(foreign); writeFileSync(path.join(foreign, 'keep.txt'), 'foreign unchanged');
  mkdirSync(path.join(f.root, '.cursor')); const sibling = path.join(f.root, '.cursor', 'hooks.json'); symlinkSync(foreign, sibling, process.platform === 'win32' ? 'junction' : 'dir');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  const result = await disconnectOwnedProfile({ root: f.root, profileId: 'fixture', nativeFile: f.native, home: f.home });
  expect(result.disconnected).toBe(true); expect(result.retained).toContain('unreadable/foreign sibling hook settings'); expect(result.retained).toContain('shared runtime');
  expect(existsSync(f.runtime)).toBe(true); expect(existsSync(f.credential)).toBe(false); expect(existsSync(f.paths.adapterPath)).toBe(false);
  expect(readFileSync(path.join(sibling, 'keep.txt'), 'utf8')).toBe('foreign unchanged'); expect(readFileSync(f.exclude, 'utf8')).toContain('/.stma/');
});

it('does not mistake an initial unauthorized/expired credential for confirmed installation revocation', async () => {
  const f = fixture(); vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
  const state = JSON.parse(readFileSync(f.paths.statePath, 'utf8')); state.disconnectRevoked = true; writeFileSync(f.paths.statePath, JSON.stringify(state), { mode: 0o600 });
  expect(await disconnectOwnedProfile({ root: f.root, profileId: 'fixture', nativeFile: f.native, home: f.home })).toMatchObject({ disconnected: false, revoked: false, reason: 'revocation_unconfirmed' });
  for (const file of [f.native, f.credential, f.paths.statePath, f.paths.adapterPath, f.installed.hookPath]) expect(existsSync(file)).toBe(true);
});

it('restores private retry state after partial mandatory cleanup and uses only its protected confirmed-revocation receipt', async () => {
  const f = fixture(); const real = await vi.importActual<typeof import('node:fs')>('node:fs'); let fail = true;
  vi.mocked(unlinkSync).mockImplementation((file) => {
    if (file === f.paths.statePath && fail) { fail = false; throw Object.assign(new Error('Synthetic busy state file'), { code: 'EPERM' }); }
    return real.unlinkSync(file);
  });
  const fetcher = vi.fn().mockResolvedValueOnce(new Response('{}', { status: 200 })).mockResolvedValue(new Response('{}', { status: 401 })); vi.stubGlobal('fetch', fetcher);
  const options = { root: f.root, profileId: 'fixture', nativeFile: f.native, home: f.home };
  try {
    expect(await disconnectOwnedProfile(options)).toMatchObject({ disconnected: false, revoked: true, reason: 'local_cleanup_unconfirmed' });
    for (const file of [f.credential, f.paths.statePath, f.paths.adapterPath]) expect(existsSync(file)).toBe(true);
    expect((await disconnectOwnedProfile(options)).disconnected).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1); // The exact protected prior receipt is sufficient; no expired bearer administration.
    for (const file of [f.credential, f.paths.statePath, f.paths.adapterPath, f.native, f.runtime]) expect(existsSync(file)).toBe(false);
  } finally { vi.mocked(unlinkSync).mockImplementation(real.unlinkSync); }
});
