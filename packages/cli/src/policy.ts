import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fingerprintJson, type PolicyDocument } from '@bridge/shared';

export function managedPolicyBlock(document: PolicyDocument, hash: string): string {
  const lines = [
    '<!-- STMA:BEGIN managed policy -->',
    `## STMA managed policy (${hash.slice(0, 12)})`,
    '',
    ...document.guidance.map((rule) => `- ${rule}`),
  ];
  if (document.permissions.deny.length) {
    lines.push('', '### Never', ...document.permissions.deny.map((rule) => `- ${rule}`));
  }
  if (document.permissions.requireApproval.length) {
    lines.push(
      '',
      '### Human approval required',
      ...document.permissions.requireApproval.map((rule) => `- ${rule}`),
    );
  }
  if (document.requiredChecks.length) {
    lines.push('', '### Required checks', ...document.requiredChecks.map((rule) => `- ${rule}`));
  }
  if (document.protectedPaths.length) {
    lines.push(
      '',
      '### Protected paths — do not modify without owner approval',
      ...document.protectedPaths.map((rule) => `- ${rule}`),
    );
  }
  const environment = [
    ...document.environment.requiredEnvVarNames.map((name) => `- Required env var: ${name}`),
    ...Object.entries(document.environment.runtimes).map(
      ([runtime, version]) => `- Expected ${runtime} version: ${version}`,
    ),
  ];
  if (environment.length) {
    lines.push('', '### Environment', ...environment);
  }
  if (document.environment.handoffMode || document.environment.handoffRequired?.length) {
    lines.push(
      '',
      '### Code handoffs',
      `- Check mode: ${document.environment.handoffMode ?? 'strict'}`,
      ...(document.environment.handoffRequired ?? []).map((input) => `- Required input: ${input}`),
    );
  }
  lines.push('<!-- STMA:END managed policy -->');
  return `${lines.join('\n')}\n`;
}

/** Refuse repository-controlled aliases before reading or replacing policy state. */
function checkPolicyPath(root: string, file: string): void {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('Policy path is outside the checkout.');
  let current = root;
  const parts = relative.split(path.sep);
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]!);
    try {
      const state = lstatSync(current);
      if (state.isSymbolicLink() || (i < parts.length - 1 ? !state.isDirectory() : !state.isFile() || state.nlink !== 1)) {
        throw new Error('Policy paths must be regular files with no symlink or hardlink aliases.');
      }
    } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  }
}

function replacePolicyFile(root: string, file: string, text: string): void {
  checkPolicyPath(root, file);
  mkdirSync(path.dirname(file), { recursive: true });
  checkPolicyPath(root, file);
  const temporary = path.join(path.dirname(file), `.stma-policy-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx', mode: existsSync(file) ? lstatSync(file).mode & 0o777 : 0o600 });
    checkPolicyPath(root, file);
    // Replacement never truncates an existing target inode, including a hardlink.
    renameSync(temporary, file);
  } finally { try { unlinkSync(temporary); } catch (error: any) { if (error.code !== 'ENOENT') throw error; } }
}

function writeManagedPolicy(root: string, file: string, block: string, prefix = ''): void {
  checkPolicyPath(root, file);
  let existing = prefix;
  if (existsSync(file)) {
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const state = fstatSync(fd);
      if (!state.isFile() || state.nlink !== 1) throw new Error('Policy target is not a regular unaliased file.');
      existing = readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
  }
  const marker = /<!-- STMA:BEGIN managed policy -->[\s\S]*?<!-- STMA:END managed policy -->\s*/;
  const next = marker.test(existing)
    ? existing.replace(marker, block)
    : `${existing.trimEnd()}${existing.trim() ? '\n\n' : ''}${block}`;
  replacePolicyFile(root, file, next);
}

/** Hash of the policy document actually persisted locally — what a receipt should report. */
export function appliedPolicyHash(root: string): string | undefined {
  try {
    const persisted = JSON.parse(
      readFileSync(path.join(root, '.stma', 'effective-policy.json'), 'utf8'),
    ) as { document?: unknown };
    return persisted.document === undefined ? undefined : fingerprintJson(persisted.document);
  } catch {
    return undefined;
  }
}

export function applyPolicy(
  root: string,
  document: PolicyDocument,
  hash: string,
  clientType?: string,
): string | undefined {
  root = realpathSync(root);
  const stmaDir = path.join(root, '.stma');
  const cache = path.join(stmaDir, 'effective-policy.json');
  checkPolicyPath(root, cache);
  const block = managedPolicyBlock(document, hash);
  if (clientType === 'claude-code') {
    writeManagedPolicy(root, path.join(root, 'CLAUDE.md'), block);
  } else if (clientType === 'cursor') {
    const frontmatter = '---\ndescription: STMA organization and project policy\nalwaysApply: true\n---\n\n';
    writeManagedPolicy(root, path.join(root, '.cursor', 'rules', 'stma-policy.mdc'), block, frontmatter);
  } else {
    writeManagedPolicy(root, path.join(root, 'AGENTS.md'), block);
  }
  replacePolicyFile(root, cache, `${JSON.stringify({ hash, document }, null, 2)}\n`);
  return appliedPolicyHash(root);
}

/**
 * The hash of a policy document as this machine reads it.
 *
 * Recomputed, never echoed. Reporting back the number the server sent would
 * make every receipt green by construction, which is worse than the `?` it
 * replaces: a governance page that says a rule was followed because the run
 * repeated the question. Recomputing catches a document that does not hash to
 * what the server says it does, and — because run start pins the expected hash
 * — a run whose rules were republished under it.
 *
 * Separate from applyPolicy because attesting and installing are different
 * acts: this writes nothing into the checkout, so a connection that was never
 * authorized to touch the repository's rules file can still answer for itself.
 */
export const readPolicyHash = (document: PolicyDocument): string => fingerprintJson(document);
