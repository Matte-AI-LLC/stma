import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { localOAuthConnection, saveCredential } from '../../cli/src/oauthLocal';
import { windowsPrivateDirectory, windowsPrivateFile } from '../../cli/src/windowsAcl';
import { windowsSystemExecutable } from '../../cli/src/windowsCommands';

// Codex's Windows sandbox setup writes explicit entries for its local
// CodexSandboxUsers group onto the folders it keeps the sandbox out of, and
// ~/.stma is one of them. Measured on the owner's desktop on 2026-12-07:
//   (D;;FR;;;<group>)(D;OICIIO;0x80120089;;;<group>)(A;OICI;0x1200a9;;;<group>)
// The second entry carries GENERIC_READ (0x80000000). Removing the rules one by
// one with FileSystemSecurity.RemoveAccessRule stops on it: removing the first
// makes .NET split the second into a GENERIC_READ and a FILE_GENERIC_READ entry,
// so the rule read before no longer matches what is there, and .NET then checks
// that rule's rights and throws ArgumentOutOfRangeException. Every script that
// made an STMA directory private stopped there, and `stma connect` failed at
// "credential protection" on any machine where Codex had set its sandbox up.
// Guests (BG) stands in for the sandbox group; any SID that is not this user
// does the same.
const CODEX_SANDBOX = '(D;;FR;;;BG)(D;OICIIO;0x80120089;;;BG)(A;OICI;0x1200a9;;;BG)';
const homes: string[] = [];
const server = 'https://stma.example';
const access = `stma_${'a'.repeat(40)}`;
const temporary = () => {
  const home = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'stma-foreign-ace-')));
  homes.push(home);
  return home;
};
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

// .NET only, like the scripts under test: a runner's PSModulePath can point at
// PowerShell 7 and make Windows PowerShell's own cmdlets unloadable.
function powershell(script: string, target: string, aces = ''): string {
  const result = spawnSync(windowsSystemExecutable('powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, STMA_TEST_TARGET: target, STMA_TEST_ACES: aces },
    encoding: 'utf8', windowsHide: true, timeout: 30_000, killSignal: 'SIGKILL',
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}
// Stop on the first error: a method that throws is otherwise a non-terminating
// error, and the script carries on to exit 0 having changed nothing.
const info = "$ErrorActionPreference = 'Stop'; $p = $env:STMA_TEST_TARGET; $i = if ([IO.Directory]::Exists($p)) { [IO.DirectoryInfo]::new($p) } else { [IO.FileInfo]::new($p) }";
/** The DACL in SDDL, e.g. D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;S-1-5-21-…). */
const dacl = (target: string) => powershell(`${info}; [Console]::Out.Write($i.GetAccessControl().GetSecurityDescriptorSddlForm('Access'))`, target);
/**
 * Puts explicit entries first, the canonical place for them, as Codex's setup
 * does. -creplace, not -replace: case-insensitive [A-Z] does not match "I" under
 * a Turkish culture, which cut the flags "AI" in half and made the SDDL invalid.
 */
const prepend = (target: string, aces: string) => powershell(
  `${info}; $s = $i.GetAccessControl(); $d = $s.GetSecurityDescriptorSddlForm('Access'); $s.SetSecurityDescriptorSddlForm(($d -creplace '^D:([A-Z]*)', ('D:$1' + $env:STMA_TEST_ACES)), 'Access'); $i.SetAccessControl($s)`,
  target, aces,
);
const me = () => powershell('[Console]::Out.Write([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)', '');
/**
 * The accounts a target's DACL names, one per entry, as full SIDs, sorted. Read
 * from .NET rather than from the SDDL: SDDL prints some accounts as aliases, and
 * a GitHub Windows runner runs as the built-in Administrator (RID 500), which the
 * SDDL calls LA while `me()` returns its SID.
 */
const accounts = (target: string) => powershell(
  `${info}; $o = @(); foreach ($r in $i.GetAccessControl().GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) { $o += $r.IdentityReference.Value }; [Console]::Out.Write($o -join ',')`,
  target,
).split(',').sort();
/** What a private STMA path is left with: Administrators, SYSTEM and this user. */
const privateAccounts = () => ['S-1-5-32-544', 'S-1-5-18', me()].sort();

it('removes explicit entries by account in every script that makes something private', () => {
  // Per-push CI is Linux only, so this reads the scripts instead of running them.
  for (const file of ['oauthLocal.ts', 'windowsAcl.ts']) {
    const source = readFileSync(path.join(__dirname, '..', '..', 'cli', 'src', file), 'utf8');
    const code = source.split('\n').filter((line) => !/^\s*(#|\/\/|\*|\/\*)/.test(line)).join('\n');
    expect(code, file).not.toContain('RemoveAccessRule(');
    const protects = code.split('.SetAccessRuleProtection($true, $false)').length - 1;
    expect(protects, file).toBeGreaterThan(0);
    expect(code.split('.PurgeAccessRules($rule.IdentityReference)').length - 1, file).toBe(protects);
  }
});

it.skipIf(process.platform !== 'win32')('saves and reads a credential after Codex has written its sandbox entries onto ~/.stma', async () => {
  const home = temporary();
  const stma = path.join(home, '.stma');
  mkdirSync(path.join(stma, 'oauth'), { recursive: true });
  // As found on the desktop: the entries sit on ~/.stma beside what it inherits,
  // and the oauth child inherits them in turn.
  prepend(stma, CODEX_SANDBOX);
  expect(dacl(stma)).toContain('0x80120089;;;BG)');
  expect(dacl(path.join(stma, 'oauth'))).toContain(';BG)');

  saveCredential('test-profile', home, { server, clientId: `stma_client_${'e'.repeat(48)}`, accessToken: access, refreshToken: `stma_refresh_${'c'.repeat(64)}`, expiresAt: Date.now() + 180_000 });
  expect(await localOAuthConnection('test-profile', server, home)).toEqual({ server, token: access });
  for (const directory of [stma, path.join(stma, 'oauth')]) {
    const after = dacl(directory);
    expect(after, directory).toMatch(/^D:PAI/);
    expect(accounts(directory), directory).toEqual(privateAccounts());
  }
});

it.skipIf(process.platform !== 'win32')('tightens a checkout .stma that carries the same entries beside a writer', () => {
  const stma = path.join(temporary(), '.stma');
  expect(windowsPrivateDirectory(stma, 'ensure')).toMatchObject({ ok: true, created: true, writers: [] });
  // Everyone:Modify is what makes a directory need tightening at all.
  prepend(stma, `${CODEX_SANDBOX}(A;OICI;0x1301bf;;;WD)`);
  expect(windowsPrivateDirectory(stma, 'probe')).toMatchObject({ ok: true, writers: ['S-1-1-0'], tightens: true });
  expect(windowsPrivateDirectory(stma, 'ensure')).toMatchObject({ ok: true, writers: [], tightened: true });
  expect(accounts(stma)).toEqual(privateAccounts());
});

it.skipIf(process.platform !== 'win32')('removes another account\'s explicit entries from a native config file', () => {
  // A file cannot carry the entry that broke the directories: Windows maps a
  // generic right on a file's entry to specific rights when it is set, and the
  // two denies merge. This holds the same removal to the file script.
  // A private parent of its own: %TEMP% is writable by the sandbox group where
  // Codex has set its sandbox up, and that refusal is not what this asks about.
  const parent = path.join(temporary(), 'profile');
  expect(windowsPrivateDirectory(parent, 'ensure')).toMatchObject({ ok: true, writers: [] });
  const file = path.join(parent, '.claude.json');
  writeFileSync(file, '{}');
  windowsPrivateFile(file);
  prepend(file, '(D;;FR;;;BG)(A;;0x1200a9;;;BG)');
  expect(dacl(file)).toContain(';BG)');
  windowsPrivateFile(file);
  expect(accounts(file)).toEqual(privateAccounts());
});
