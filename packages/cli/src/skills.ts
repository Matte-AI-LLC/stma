import { spawnSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { trustedCommand } from './trustedCommand.js';
import { z } from 'zod/v3';
import { canonicalJson, fingerprintJson, type AgentSurface, type SkillReport } from '@bridge/shared';

type Issue = SkillReport['issues'][number];
type Item = AgentSurface['items'][number];
type Entry = { directory: string; introducedAt?: string; item: Item };
export type ScanOptions = { file: string; scannerKey: string };
const roots = ['.agents/skills', '.claude/skills', '.codex/skills', '.cursor/skills', '.github/skills'];
const maxBytes = 8 * 1024 * 1024;
const versionPattern = /^[0-9]+(?:\.[0-9]+){1,3}(?:-[A-Za-z0-9.-]+)?$/;
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const records = z.array(z.strictObject({
  schema: z.literal(1), hash: z.string().regex(/^[0-9a-f]{64}$/), verdict: z.enum(['clear', 'flagged']),
  scannedAt: z.string().datetime(), expiresAt: z.string().datetime(), signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
})).max(120);

// Reject links in every component, not just at the leaf. No remote fetch,
// dynamic imports, permission changes, or invocations of skill scripts.
function local(root: string, name: string) {
  let file = root;
  for (const part of name.split('/')) {
    if (!part || part === '.' || part === '..' || /[:\\\p{Cc}\p{Cf}]/u.test(part)) throw Error('unsafe_file');
    file = path.join(file, part);
    if (lstatSync(file).isSymbolicLink()) throw Error('unsafe_file');
  }
  if (realpathSync(file) !== file) throw Error('unsafe_file');
  return file;
}

function read(root: string, name: string, remaining: number) {
  const file = local(root, name);
  const before = lstatSync(file);
  if (!before.isFile() || before.nlink !== 1) throw Error('unsafe_file');
  if (before.size > Math.min(remaining, 1_048_576)) throw Error('size_limit');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.dev !== before.dev || info.ino !== before.ino ||
        info.size !== before.size || local(root, name) !== file) throw Error('unsafe_file');
    const bytes = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size !== info.size) throw Error('unsafe_file');
    return bytes.subarray(0, size);
  } finally { closeSync(fd); }
}

function entries(root: string, directory: string, limit: number) {
  const dir = opendirSync(local(root, directory));
  const files = [];
  try {
    for (let next; (next = dir.readSync());) {
      if (files.length >= limit) throw Error('size_limit');
      files.push(next);
    }
    return files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  } finally { dir.closeSync(); }
}

function scanner(root: string, options?: ScanOptions): (hash: string) => Omit<SkillReport, 'issues'> {
  if (!options) return () => ({ scan: 'not_provided' });
  try {
    if (!/^[A-Za-z0-9_-]{59}$/.test(options.scannerKey)) throw Error();
    const der = Buffer.from(options.scannerKey, 'base64url');
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') throw Error();
    const scanner = sha(der);
    const all = records.parse(JSON.parse(read(root, options.file, 131072).toString('utf8')));
    return hash => {
      const matching = all.filter(r => r.hash === hash);
      if (matching.length !== 1) return { scan: 'unverified' };
      const { signature, ...payload } = matching[0]!;
      if (!verify(null, Buffer.from(canonicalJson(payload)), key, Buffer.from(signature, 'base64url'))) return { scan: 'unverified' };
      const start = Date.parse(payload.scannedAt), end = Date.parse(payload.expiresAt);
      if (start > Date.now() || end <= start || end - start > 30 * 86400_000) return { scan: 'unverified' };
      return { scanner, scan: end <= Date.now() ? 'expired' : payload.verdict === 'clear' ? 'verified_clear' : 'verified_flagged' };
    };
  } catch { return () => ({ scan: 'unverified' }); }
}

function lint(text: string, folder: string, files: Map<string, string>, issues: Set<Issue>) {
  let version: string | undefined;
  const header = /^---[ \t]*\n([\s\S]{1,16384}?)\n---[ \t]*(?:\n|$)/.exec(text);
  try {
    if (!header) throw Error();
    const doc = parseDocument(header[1]!, { schema: 'failsafe', uniqueKeys: true, logLevel: 'error' });
    if (doc.errors.length || doc.warnings.length) throw Error();
    const data = doc.toJS({ maxAliasCount: 0, mapAsMap: true });
    if (!(data instanceof Map) || typeof data.get('name') !== 'string' || data.get('name') !== folder ||
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(folder) || folder.length > 64 ||
        typeof data.get('description') !== 'string' || !data.get('description').trim() ||
        data.get('description').length > 1024 || !text.slice(header[0].length).trim()) throw Error();
    const metadata = data.get('metadata');
    const declared = (metadata instanceof Map ? metadata.get('version') : undefined) ?? data.get('version');
    if (declared !== undefined) {
      if (typeof declared !== 'string' || declared.length > 50 || !versionPattern.test(declared)) throw Error();
      version = declared;
    }
  } catch { issues.add('invalid_metadata'); }
  const references = [...text.matchAll(/\]\(\s*<?([^\s)>]+)>?/gu)].map(m => m[1]!);
  for (const m of text.matchAll(/`((?:scripts|references|assets)\/[^\s`]+)`/gu)) references.push(m[1]!);
  for (const ref of references) {
    if (/^(?:https?:|mailto:|#)/i.test(ref)) continue;
    try {
      const name = decodeURIComponent(ref.split(/[?#]/)[0]!).replace(/^\.\//, '');
      if (/^[\\/]|^[a-z]+:|\\|(?:^|\/)\.\.(?:\/|$)/i.test(name)) issues.add('unsafe_file');
      else if (!files.has(name)) issues.add('broken_reference');
    } catch { issues.add('broken_reference'); }
  }
  return version;
}

function history(root: string, file: string) {
  try {
    const command = trustedCommand('git', ['--no-optional-locks', '--no-pager', '--literal-pathspecs',
      '--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', 'log', '--no-ext-diff',
      '--no-textconv', '--no-renames', '--diff-filter=A', '-1', '--format=%H', '--', file], root,
      { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '' });
    const log = spawnSync(command.file, command.args, {
      cwd: root, windowsHide: true, timeout: 900, maxBuffer: 2048,
      env: command.env, windowsVerbatimArguments: command.windowsVerbatimArguments,
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const commit = log.status === 0 ? log.stdout.trim() : '';
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return commit;
  } catch { /* Untracked, unavailable or no local history. */ }
}

export function collectSkills(directory: string, options?: ScanOptions, includeHistory = false) {
  const root = realpathSync(directory);
  const scan = scanner(root, options);
  const result: Entry[] = [];
  let partial = false, remaining = maxBytes, remainingFiles = 400;
  for (const base of roots) {
    let folders;
    try { folders = entries(root, base, 80); }
    catch (e: any) { if (e?.code !== 'ENOENT') partial = true; continue; }
    for (const folder of folders) {
      if (!folder.isDirectory()) {
        if (folder.isSymbolicLink() || folder.name === 'SKILL.md') partial = true;
        continue;
      }
      if (result.length >= 60 || remainingFiles <= 0 || remaining <= 0) { partial = true; break; }
      const directory = base + '/' + folder.name;
      const issues = new Set<Issue>();
      const files = new Map<string, string>();
      let manifest: string | undefined;
      function visit(prefix: string, depth: number) {
        if (depth > 6) throw Error('size_limit');
        for (const file of entries(root, directory + (prefix ? '/' + prefix : ''), Math.min(120, remainingFiles))) {
          if (--remainingFiles < 0) throw Error('size_limit');
          const name = (prefix ? prefix + '/' : '') + file.name;
          if (file.isSymbolicLink() || /^(?:\.git|\.env(?:\..*)?|.*\.(?:pem|key|p12))$/i.test(file.name)) throw Error('unsafe_file');
          if (file.isDirectory()) { visit(name, depth + 1); continue; }
          if (!file.isFile()) throw Error('unsafe_file');
          const bytes = read(root, directory + '/' + name, remaining);
          remaining -= bytes.length;
          const source = bytes.toString('utf8');
          const text = !source.includes('\0') && Buffer.from(source).equals(bytes);
          const clean = text ? source.replace(/\r\n/g, '\n') : '';
          files.set(name, sha(text ? Buffer.from(clean) : bytes));
          if (name === 'SKILL.md') {
            if (!text || bytes.length > 262144) throw Error('size_limit');
            manifest = clean;
          }
          if (/\b(?:curl|wget)\b[^\n]{0,500}\|\s*(?:sh|bash|zsh)\b/i.test(clean)) issues.add('network_install');
          if (/\b(?:printenv|Get-ChildItem\s+Env:)|(?:^|\s)(?:cat|type)\s+\.env\b/im.test(clean)) issues.add('secret_access');
          if (/\b(?:skip|disable|bypass)\s+(?:all\s+)?(?:approvals?|verification|security checks?)\b/i.test(clean)) issues.add('disables_checks');
        }
      }
      try { visit('', 0); }
      catch (e: any) { issues.add(e?.message === 'size_limit' ? 'size_limit' : 'unsafe_file'); partial = true; }
      if (manifest === undefined) { issues.add('missing_manifest'); partial = true; }
      const version = manifest === undefined ? undefined : lint(manifest, folder.name, files, issues);
      const hash = fingerprintJson([...files]);
      // A partial traversal can have the same hash as a previously
      // complete tree. Never report a verified verdict for that subset.
      const incomplete = !manifest || issues.has('unsafe_file') || issues.has('size_limit');
      const verdict = incomplete && options ? { scan: 'unverified' as const } : scan(hash);
      const skill = { issues: [...issues].sort(), ...verdict };
      const item: Item = { kind: 'skill', key: fingerprintJson(directory).slice(0, 16), hash, skill, ...(version && { version }) };
      const introducedAt = includeHistory && manifest ? history(root, directory + '/SKILL.md') : undefined;
      result.push({ directory, introducedAt, item });
    }
  }
  return { entries: result, partial };
}
