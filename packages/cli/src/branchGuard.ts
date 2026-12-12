import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { checkNativeRuntime, nativeHookCommand } from './nativeInstall.js';
import { gitExecutable } from './windowsCommands.js';

/**
 * The branch guard: a local git pre-commit hook that refuses a commit on any
 * branch but the one this checkout is expected to commit on.
 *
 * Asked for by the 2026-11-30 research package (S1, P0): parallel sessions
 * commit to the wrong branch, a rule in the prompt does not stop it, and the
 * people who solved it did so with a ten-line pre-commit hook. This is that
 * hook, with the expected branch kept in the checkout and published to STMA so
 * a run's evidence and the agent map can say which branch it was held to.
 *
 * What it is not, said wherever it speaks: a lock. `git commit --no-verify`
 * skips any pre-commit hook, and a tool that never runs git hooks skips it too.
 * It is client-independent, so it guards Cursor and a person at a terminal the
 * same as Claude Code and Codex. Opt-in, per checkout; nothing is installed by
 * `stma connect`.
 */

export const GUARD_MARKER = '# stma-branch-guard v1';
const GUARD_SCHEMA = 1;

export interface GuardState {
  schema: 1;
  branch: string;
  setAt: string;
  setBy: 'install' | 'allow';
}

export interface CurrentBranch {
  /** The branch a commit lands on; null when HEAD is detached outside a rebase. */
  branch: string | null;
  /** A rebase in progress: HEAD is detached, and the branch is the one being rebased. */
  rebase: boolean;
}

const git = (root: string, ...args: string[]): string =>
  execFileSync(gitExecutable(root), ['-c', 'core.fsmonitor=false', ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  }).trim();

/** The checkout's top level: each linked worktree has its own, and its own guard. */
export function checkoutTop(cwd: string): string {
  return git(cwd, 'rev-parse', '--show-toplevel');
}

export function guardStatePath(top: string): string {
  return path.join(top, '.stma', 'branch-guard.json');
}

/** A branch name git itself would accept, or null. */
export function validBranchName(top: string, name: string): string | null {
  if (!name || name.length > 250 || /[\s\0]/.test(name)) return null;
  try {
    return git(top, 'check-ref-format', '--branch', name) || null;
  } catch {
    return null;
  }
}

/**
 * Where a commit is about to land. During a rebase HEAD is detached and every
 * replayed pick runs pre-commit, so the branch is the one being rebased, read
 * from git's own state, not a refusal for a detached HEAD.
 */
export function currentBranch(top: string): CurrentBranch {
  for (const state of ['rebase-merge/head-name', 'rebase-apply/head-name']) {
    try {
      const file = path.resolve(top, git(top, 'rev-parse', '--git-path', state));
      if (existsSync(file)) {
        const name = readFileSync(file, 'utf8').trim().replace(/^refs\/heads\//, '');
        if (name) return { branch: name, rebase: true };
      }
    } catch {
      /* not in a rebase */
    }
  }
  try {
    return { branch: git(top, 'symbolic-ref', '--quiet', '--short', 'HEAD') || null, rebase: false };
  } catch {
    return { branch: null, rebase: false };
  }
}

export function readGuard(top: string): GuardState | null {
  try {
    const value = JSON.parse(readFileSync(guardStatePath(top), 'utf8')) as Partial<GuardState>;
    if (value?.schema !== GUARD_SCHEMA || typeof value.branch !== 'string' || !value.branch) return null;
    return {
      schema: 1,
      branch: value.branch,
      setAt: typeof value.setAt === 'string' ? value.setAt : '',
      setBy: value.setBy === 'install' ? 'install' : 'allow',
    };
  } catch {
    return null;
  }
}

/** Private to the account, like the rest of `.stma`, and never half-written. */
export function writeGuard(top: string, branch: string, setBy: GuardState['setBy'], now = new Date()): GuardState {
  const directory = path.join(top, '.stma');
  if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
  const entry = lstatSync(directory);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`${directory} is not a plain directory.`);
  const state: GuardState = { schema: 1, branch, setAt: now.toISOString(), setBy };
  const file = guardStatePath(top);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(temporary, file);
  return state;
}

export function clearGuard(top: string): boolean {
  const file = guardStatePath(top);
  if (!existsSync(file)) return false;
  rmSync(file);
  return true;
}

export interface GuardDecision {
  ok: boolean;
  expected: string | null;
  current: string | null;
  message?: string;
}

const when = (iso: string) => (iso ? ` (set ${iso.slice(0, 16).replace('T', ' ')} UTC)` : '');

/**
 * The one decision, kept pure so every door (the hook, `status`, a test)
 * reads it the same way. No guard state means this checkout never asked for a
 * guard, and the hook says nothing.
 */
export function decideCommit(state: GuardState | null, current: CurrentBranch): GuardDecision {
  if (!state) return { ok: true, expected: null, current: current.branch };
  if (current.branch === state.branch) return { ok: true, expected: state.branch, current: current.branch };
  const where = current.branch ? `on "${current.branch}"` : 'detached (no branch checked out)';
  const fix = current.branch
    ? `If the switch was intended, run: stma branch allow ${current.branch}\nthen commit again.`
    : `Check out "${state.branch}" or the branch the work belongs on, then commit again.`;
  return {
    ok: false,
    expected: state.branch,
    current: current.branch,
    message:
      `STMA branch guard: this checkout commits on "${state.branch}"${when(state.setAt)}, but HEAD is ${where}. Nothing was committed.\n` +
      `${fix}\n` +
      'The guard is a local git hook, not a lock: git commit --no-verify skips it.',
  };
}

export interface HookLocation {
  directory: string;
  file: string;
  /** core.hooksPath is set: a hook manager (husky, lefthook) or a global hooks directory owns it. */
  managed: boolean;
  exists: boolean;
  ours: boolean;
  /** This checkout is a linked worktree: the hooks directory is shared with the main one and its siblings. */
  shared: boolean;
}

export function hookLocation(top: string): HookLocation {
  const directory = path.resolve(top, git(top, 'rev-parse', '--git-path', 'hooks'));
  let managed = false;
  try {
    managed = git(top, 'config', '--get', 'core.hooksPath').length > 0;
  } catch {
    managed = false;
  }
  const file = path.join(directory, 'pre-commit');
  const exists = existsSync(file);
  let ours = false;
  if (exists) {
    try {
      ours = readFileSync(file, 'utf8').includes(GUARD_MARKER);
    } catch {
      ours = false;
    }
  }
  let shared = false;
  try {
    shared = path.resolve(top, git(top, 'rev-parse', '--git-dir')) !== path.resolve(top, git(top, 'rev-parse', '--git-common-dir'));
  } catch {
    shared = false;
  }
  return { directory, file, managed, exists, ours, shared };
}

/** Single-quoted for sh: the only character a single-quoted word cannot hold is the quote itself. */
const shQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * The hook file: POSIX sh, which git runs hooks with on every platform, Git
 * for Windows included.
 *
 * Linked worktrees share one hooks directory, so this hook runs in every
 * worktree of the repository while its runtime lives in the `.stma` of the
 * one it was installed from. A worktree with no expected branch commits as
 * before (`decideCommit`), and if that runtime is gone (the worktree was
 * removed) the hook says so and lets the commit through: a guard that blocks
 * every commit because of a deleted file would be worse than none.
 */
export function guardHookText(command: string, runtime: string): string {
  return [
    '#!/bin/sh',
    `${GUARD_MARKER}: refuses a commit on another branch than the one this checkout commits on.`,
    '# Installed by `stma branch guard install --apply`; remove with `stma branch guard uninstall --apply`.',
    '# A local hook, not a lock: `git commit --no-verify` skips it.',
    `if [ ! -f ${shQuote(runtime)} ]; then`,
    `  echo ${shQuote(`STMA branch guard: its runtime (${runtime}) is gone, so this commit was not checked. Run stma branch guard install --apply again.`)} >&2`,
    '  exit 0',
    'fi',
    `exec ${command} branch check`,
    '',
  ].join('\n');
}

/**
 * A copy of the running, standalone CLI inside the checkout's `.stma`, named by
 * its digest, so the hook keeps working after an npx cache is cleared and
 * never runs a file it did not install. The same checks as the native runtime
 * (`checkNativeRuntime`): checkout root, a private `.stma`, git's own exclude
 * file, which is where `/.stma/` is added so nothing in it is ever committed.
 */
export function pinGuardRuntime(
  top: string,
  sourceFile: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; runtime: string } {
  const { directory, ignore } = checkNativeRuntime(top, sourceFile, platform);
  if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
  const source = readFileSync(sourceFile, 'utf8');
  const digest = createHash('sha256').update(source).digest('hex');
  const file = path.join(directory, `runtime-${digest}.mjs`);
  if (existsSync(file)) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || createHash('sha256').update(readFileSync(file)).digest('hex') !== digest) {
      throw new Error(`${file} exists and is not the runtime this CLI would install.`);
    }
  } else {
    writeFileSync(file, source, { flag: 'wx', mode: 0o600 });
  }
  const fd = openSync(ignore, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe Git exclude file.');
    const before = readFileSync(fd, 'utf8');
    if (!before.split(/\r?\n/).includes('/.stma/')) {
      writeFileSync(fd, '\n# Local agent coordination (not shared with the repository)\n/.stma/\n');
    }
  } finally {
    closeSync(fd);
  }
  return {
    command: nativeHookCommand(platform, process.execPath, file),
    // The form the hook's sh tests: forward slashes, which Git for Windows' sh reads too.
    runtime: file.replace(/\\/g, '/'),
  };
}

/** Write the hook, replacing only one this guard wrote, and never into a hook manager's directory. */
export function writeGuardHook(location: HookLocation, pinned: { command: string; runtime: string }): void {
  if (location.exists && !location.ours) {
    throw new Error(`A pre-commit hook already exists at ${location.file}. It was left as it is.`);
  }
  if (location.managed && !location.ours) {
    throw new Error(`core.hooksPath points at ${location.directory}, which a hook manager owns. Nothing was written there.`);
  }
  if (!existsSync(location.directory)) mkdirSync(location.directory, { recursive: true });
  const temporary = `${location.file}.${process.pid}.tmp`;
  writeFileSync(temporary, guardHookText(pinned.command, pinned.runtime), { mode: 0o755 });
  chmodSync(temporary, 0o755);
  renameSync(temporary, location.file);
}

/** Remove the hook only when this guard wrote it. */
export function removeGuardHook(location: HookLocation): boolean {
  if (!location.exists || !location.ours) return false;
  rmSync(location.file);
  return true;
}
