import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { mergeAdapterHooks, ownedAdapterHooks } from '../../cli/src/adapters';
import { appendCodexEntry, removeCodexEntry, writeCodexConfig } from '../../cli/src/codexConfig';
import { hookReadinessLines, rollbackTerminalSetup } from '../../cli/src/index';
import { readSetupRecord, setupDigest, setupFile, setupJournalPath, setupJson, TerminalSetup } from '../../cli/src/terminalSetup';
import { windowsPrivateDirectory } from '../../cli/src/windowsAcl';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) };
});

const roots: string[] = [];
const bearer = `stma_${'a'.repeat(40)}`;
const replacement = `stma_${'b'.repeat(40)}`;
const profile = 'parcel-checkout';
const alias = 'stma-parcel-1234';
const server = 'https://fixture.example';
const endpoint = `${server}/mcp`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(target: 'codex' | 'claude-code' = 'codex') {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'stma-terminal-recovery-')));
  roots.push(root);
  // The native config is written through windowsPrivateFile, which refuses a
  // parent another account can write, and %TEMP% can be one: Codex's Windows
  // sandbox grants its group Modify there. Make the root private first.
  if (process.platform === 'win32') expect(windowsPrivateDirectory(root, 'ensure')).toMatchObject({ ok: true, writers: [] });
  const git = path.join(root, '.git');
  const home = path.join(root, 'home');
  const native = path.join(home, target === 'codex' ? 'config.toml' : '.claude.json');
  const credential = path.join(home, '.stma', 'oauth', 'parcel.json');
  for (const directory of [git, path.dirname(credential)]) mkdirSync(directory, { recursive: true });
  const journal = setupJournalPath(git);
  const setup = TerminalSetup.begin(journal, root, credential, native, { target, alias, profile, server });
  return { setup, root, native, credential, journal };
}

const otherAlias = 'stma-other-5678';
const otherServer = 'https://elsewhere.example';
const ownerSettings = '# Keep the owner settings\nmodel = "owner-model"\n';

function otherCodexSetup(native: string): TerminalSetup {
  const root = path.join(path.dirname(native), 'other-checkout');
  const git = path.join(root, '.git');
  mkdirSync(git, { recursive: true });
  return TerminalSetup.begin(setupJournalPath(git), root, path.join(root, 'other-credential.json'), native,
    { target: 'codex', alias: otherAlias, profile: 'other-checkout', server: otherServer });
}

it('records an interrupted stage before a write and retains no enrollment code or bearer', () => {
  const { setup, journal } = fixture();
  setup.record.bearerDigest = setupDigest(bearer);
  setup.completeStage();
  setup.step('credential protection');
  expect(readSetupRecord(journal)).toMatchObject({ stage: 'credential protection', completed: 1, target: 'codex', alias });
  expect(readFileSync(journal, 'utf8')).not.toContain(bearer);
  expect(() => TerminalSetup.begin(journal, setup.root, setup.credentialFile, setup.nativeFile,
    { target: 'codex', alias, profile, server })).toThrow();
});

it('removes the named interrupted write and preserves a replaced file even with identical bytes', () => {
  const { setup, root, credential } = fixture();
  setup.write('credential', 'synthetic protected bytes');
  setup.write('profile', '{}');
  expect(setup.remove('profile')).toBe(true);
  renameSync(credential, path.join(root, 'original'));
  writeFileSync(credential, 'synthetic protected bytes');
  expect(setup.remove('credential')).toBe(false);
  expect(readFileSync(credential, 'utf8')).toBe('synthetic protected bytes');
});

it('recovers earlier files after failed MCP registration while keeping unrelated hook and Codex configuration', async () => {
  const { setup, root, native, credential, journal } = fixture();
  setup.record.bearerDigest = setupDigest(bearer);
  setup.write('credential', 'synthetic protected bytes');
  setup.write('profile', '{}');
  setup.write('state', '{}');
  setup.write('runtime', 'fixture runtime');
  const existing = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'owner-command' }] }] } };
  const hookFile = path.join(root, '.codex', 'hooks.json');
  mkdirSync(path.dirname(hookFile));
  writeFileSync(hookFile, setupJson(existing));
  const hooks = mergeAdapterHooks('codex', existing, 'stma', profile, { writeGuard: true });
  setup.record.hookDigest = setupDigest(JSON.stringify(ownedAdapterHooks(hooks, profile)));
  setup.write('hooks', setupJson(hooks), setupFile(hookFile));
  const unrelated = '# Keep the owner settings\n[mcp_servers.other]\nurl = "https://other.example/mcp"\n';
  writeFileSync(native, unrelated);
  setup.step('MCP registration');
  setup.write('codex', appendCodexEntry(unrelated, alias, endpoint, bearer), setupFile(native));
  const selfRevoke = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', selfRevoke);

  expect(await rollbackTerminalSetup(setup)).toBe(true);
  expect(selfRevoke).toHaveBeenCalledWith(`${server}/api/agent-enrollments/self-revoke`, expect.objectContaining({
    headers: expect.objectContaining({ authorization: `Bearer ${bearer}` }),
  }));
  expect(existsSync(journal)).toBe(false);
  expect(existsSync(credential)).toBe(false);
  expect(existsSync(path.join(root, '.stma', `runtime-${setupDigest('fixture runtime')}.mjs`))).toBe(false);
  expect(readFileSync(native, 'utf8')).toBe(unrelated);
  const recovered = JSON.parse(readFileSync(hookFile, 'utf8'));
  expect(recovered.hooks.Stop).toEqual(existing.hooks.Stop);
  expect(ownedAdapterHooks(recovered, profile)).toEqual({});
});

it('serializes overlapping Codex writes from different checkout journals and refuses stale retry bytes', () => {
  const { setup, native } = fixture();
  const other = otherCodexSetup(native);
  writeFileSync(native, ownerSettings);
  const previous = setupFile(native);
  const first = appendCodexEntry(ownerSettings, alias, endpoint, bearer);
  const second = appendCodexEntry(ownerSettings, otherAlias, `${otherServer}/mcp`, replacement);
  const save = setup.save.bind(setup);
  vi.spyOn(setup, 'save').mockImplementationOnce(() => {
    expect(() => other.write('codex', second, previous)).toThrow(/holds the Codex configuration lock/);
    expect(other.record.writes.codex).toBeUndefined();
    save();
  });

  setup.write('codex', first, previous);
  expect(() => other.write('codex', second, previous)).toThrow(/destination changed/);
  const merged = appendCodexEntry(first, otherAlias, `${otherServer}/mcp`, replacement);
  other.write('codex', merged, setupFile(native));
  expect(readFileSync(native, 'utf8')).toBe(merged);
});

it('never publishes the shared lock when its owner marker cannot be written', () => {
  const { setup, native } = fixture();
  const other = otherCodexSetup(native);
  const lock = `${native}.stma-connect.lock`;
  writeFileSync(native, ownerSettings);
  const previous = setupFile(native);
  const first = appendCodexEntry(ownerSettings, alias, endpoint, bearer);
  const markerError = Object.assign(new Error('Synthetic disk failure'), { code: 'ENOSPC' });
  vi.mocked(writeFileSync).mockImplementationOnce((file, data) => {
    expect(typeof file).toBe('number');
    expect(data).toBe(`${setup.record.nonce}.${process.pid}`);
    throw markerError;
  });

  expect(() => setup.write('codex', first, previous)).toThrow(markerError);
  expect(setup.record.writes.codex).toBeUndefined();
  expect(existsSync(lock)).toBe(false);
  expect(readdirSync(path.dirname(native)).some((name) => name.startsWith(path.basename(lock)))).toBe(false);
  expect(readFileSync(native, 'utf8')).toBe(ownerSettings);
  const second = appendCodexEntry(ownerSettings, otherAlias, `${otherServer}/mcp`, replacement);
  other.write('codex', second, previous);
  expect(readFileSync(native, 'utf8')).toBe(second);
});

it('holds the same Codex lock through targeted removal and preserves unrelated entries', () => {
  const { setup, native } = fixture();
  const other = otherCodexSetup(native);
  writeFileSync(native, ownerSettings);
  const first = appendCodexEntry(ownerSettings, alias, endpoint, bearer);
  setup.write('codex', first, setupFile(native));
  const merged = appendCodexEntry(first, otherAlias, `${otherServer}/mcp`, replacement);
  other.write('codex', merged, setupFile(native));

  expect(setup.remove('codex', (file, current) => {
    const third = appendCodexEntry(merged, 'stma-third-0000', 'https://third.example/mcp', replacement);
    expect(() => other.write('codex', third, current)).toThrow(/holds the Codex configuration lock/);
    writeCodexConfig(file, removeCodexEntry(current.toString('utf8'), alias), current);
    return true;
  })).toBe(true);
  expect(readFileSync(native, 'utf8')).toBe(appendCodexEntry(ownerSettings, otherAlias, `${otherServer}/mcp`, replacement));
});

it('refuses to replace a Codex snapshot after a non-STMA edit', () => {
  const { native } = fixture();
  writeFileSync(native, ownerSettings);
  const previous = readFileSync(native);
  const edited = `${ownerSettings}# Edited independently\n`;
  writeFileSync(native, edited);

  expect(() => writeCodexConfig(native, 'model = "stale"\n', previous)).toThrow(/configuration changed/);
  expect(readFileSync(native, 'utf8')).toBe(edited);
});

it('recovers a dead lock only for its own journal and preserves live or ambiguous owners', () => {
  const { setup, native } = fixture();
  const other = otherCodexSetup(native);
  writeFileSync(native, ownerSettings);
  const first = appendCodexEntry(ownerSettings, alias, endpoint, bearer);
  setup.write('codex', first, setupFile(native));
  const lock = `${native}.stma-connect.lock`;
  writeFileSync(lock, '');
  const removeOwned = vi.fn(() => true);
  expect(setup.remove('codex', removeOwned)).toBe(false);
  expect(readFileSync(lock, 'utf8')).toBe('');
  unlinkSync(lock);
  const live = `${lock}.${setup.record.nonce}.${process.pid}.${randomUUID()}`;
  writeFileSync(live, `${setup.record.nonce}.${process.pid}`);
  linkSync(live, lock);
  expect(setup.remove('codex', removeOwned)).toBe(false);
  expect(existsSync(live)).toBe(true);
  unlinkSync(lock);
  unlinkSync(live);

  const dead = `${lock}.${other.record.nonce}.31337.${randomUUID()}`;
  writeFileSync(dead, `${other.record.nonce}.31337`);
  linkSync(dead, lock);
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('Process exited'), { code: 'ESRCH' }); });
  expect(setup.remove('codex', removeOwned)).toBe(false);
  expect(removeOwned).not.toHaveBeenCalled();
  expect(existsSync(dead)).toBe(true);
  expect(other.remove('codex')).toBe(true); // This owner stopped before it recorded its write intent.
  expect(existsSync(lock)).toBe(false);
  expect(readFileSync(native, 'utf8')).toBe(first);
});

it.each(['before publication', 'after publication', 'after a recovery claim', 'after release'])
  ('recovers the original journal when its Codex lock owner stopped %s', (stage) => {
    const { setup, native } = fixture();
    const lock = `${native}.stma-connect.lock`;
    writeFileSync(native, ownerSettings);
    const marker = `${lock}.${setup.record.nonce}.31337.${randomUUID()}`;
    writeFileSync(marker, stage === 'before publication' ? '' : `${setup.record.nonce}.31337`);
    if (stage !== 'before publication') linkSync(marker, lock);
    const remaining = stage === 'after a recovery claim' ? `${lock}.${setup.record.nonce}.31338.${randomUUID()}` : marker;
    if (remaining !== marker) renameSync(marker, remaining);
    if (stage === 'after release') unlinkSync(lock);
    vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('Process exited'), { code: 'ESRCH' }); });

    expect(setup.record.writes.codex).toBeUndefined();
    expect(setup.remove('codex')).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(remaining)).toBe(false);
    expect(readFileSync(native, 'utf8')).toBe(ownerSettings);
  });

it('rechecks Claude ownership after revocation and preserves a replacement under the same alias', async () => {
  const { setup, root, native, journal } = fixture('claude-code');
  const config = (token: string) => setupJson({ projects: { [root]: { mcpServers: {
    [alias]: { type: 'http', url: endpoint, headers: { Authorization: `Bearer ${token}` } },
    unrelated: { type: 'http', url: 'https://elsewhere.example/mcp' },
  } } } });
  setup.record.bearerDigest = setupDigest(bearer);
  setup.step('MCP registration');
  writeFileSync(native, config(bearer));
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => {
    writeFileSync(native, config(replacement));
    return new Response('{}', { status: 200 });
  }));
  const claude = vi.fn();
  expect(await rollbackTerminalSetup(setup, undefined, claude)).toBe(false);
  expect(claude).not.toHaveBeenCalled();
  expect(readFileSync(native, 'utf8')).toBe(config(replacement));
  expect(existsSync(journal)).toBe(true);
});

it('keeps a protected credential and recovery record if revocation cannot be checked', async () => {
  const { setup, credential, journal } = fixture();
  setup.step('runtime copy');
  setup.write('credential', 'synthetic protected bytes');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('synthetic transport refusal')));
  expect(await rollbackTerminalSetup(setup, bearer)).toBe(false);
  expect(readFileSync(credential, 'utf8')).toBe('synthetic protected bytes');
  expect(existsSync(journal)).toBe(true);
});

it('keeps five installed definitions separate from unverified native hook loading, trust and execution', () => {
  const lines = hookReadinessLines('codex', 5, 5, true);
  expect(lines).toEqual(expect.arrayContaining([
    'Hook definitions on disk 5/5.',
    'Native hooks loaded UNVERIFIED for the intended Codex session.',
    'Native hook trust/enabled state UNVERIFIED.',
  ]));
  expect(lines.join('\n')).toContain('Native hook execution UNVERIFIED');
  expect(lines.join('\n')).toContain('Linked Git worktree detected');
  expect(hookReadinessLines('codex', 5, 5, false).join('\n')).not.toContain('Linked Git worktree detected');
});
