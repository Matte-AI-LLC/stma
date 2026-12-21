import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { reproducibilityPathSchema, reproducibilitySchema } from '@bridge/shared';
import { LOCKFILE_NAMES } from './collect.js';

const repeatable = { type: 'string', multiple: true } as const;

function options(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        fixture: repeatable,
        schema: repeatable,
        seed: repeatable,
        lockfile: repeatable,
        'env-name': repeatable,
        runtime: repeatable,
        sdk: repeatable,
      },
    }).values;
  } catch {
    // parseArgs errors can echo a mistyped secret.
    throw new Error('Use only handoff-manifest flags, each with a value. See stma --help.');
  }
}

function versions(entries: string[] = []) {
  const result = new Map<string, string>();
  for (const entry of entries) {
    const [name, version, extra] = entry.split('=');
    if (!name || !version || extra !== undefined || Object.hasOwn(Object.prototype, name) || result.has(name)) {
      throw new Error('Use NAME=VERSION once per runtime or SDK. Node is included automatically.');
    }
    result.set(name, version);
  }
  return Object.fromEntries(result);
}

// Check each parent, including junctions. A final O_NOFOLLOW alone cannot
// protect a checkout whose fixtures directory points outside the repository.
function fileHash(root: string, relative: string) {
  let file = root;
  for (const part of relative.split('/')) {
    file = path.join(file, part);
    if (lstatSync(file).isSymbolicLink()) throw new Error();
  }
  const before = lstatSync(file);
  if (!before.isFile() || before.nlink !== 1 || realpathSync.native(file) !== file) throw new Error();
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error();
    }
    // Hash the exact working bytes, including line endings. Bound the read to
    // the original size even if another process is still appending to a file.
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (let remaining = opened.size; remaining > 0;) {
      const count = readSync(fd, chunk, 0, Math.min(remaining, chunk.length), null);
      if (!count) throw new Error();
      hash.update(chunk.subarray(0, count));
      remaining -= count;
    }
    const after = fstatSync(fd);
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) throw new Error();
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

const unique = (values: string[] = []) => [...new Set(values)].sort();

/** Local collection only. Never evaluate a command supplied by a handoff. */
export function handoffManifest(root: string, args: string[], env = process.env) {
  const flags = options(args);
  const envVarNames = unique(flags['env-name']);
  if (envVarNames.some((name) => !Object.hasOwn(env, name))) {
    throw new Error('Check each --env-name in the process environment. Supply names only.');
  }
  const files = (flag: string, values?: string[]) =>
    unique(values).map((relative) => {
      if (!reproducibilityPathSchema.safeParse(relative).success) {
        throw new Error(`Use a non-secret repository-relative path with / for --${flag}.`);
      }
      try {
        return { path: relative, hash: fileHash(root, relative) };
      } catch {
        throw new Error(`Cannot hash --${flag} input. Check for missing, linked, changing or unreadable files.`);
      }
    });
  const rootLocks = LOCKFILE_NAMES.filter((name) =>
    lstatSync(path.join(root, name), { throwIfNoEntry: false }),
  );
  const result = reproducibilitySchema.safeParse({
    platform: process.platform,
    arch: process.arch,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    runtimes: versions([`node=${process.versions.node}`, ...(flags.runtime ?? [])]),
    sdks: versions(flags.sdk),
    envVarNames,
    fixtures: files('fixture', flags.fixture),
    schemas: files('schema', flags.schema),
    seeds: files('seed', flags.seed),
    lockfiles: files('lockfile', [...rootLocks, ...(flags.lockfile ?? [])]),
  });
  if (!result.success) throw new Error('Invalid handoff manifest. Check input counts, names and versions.');
  return result.data;
}
