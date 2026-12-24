import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import {
  integrityPathSchema, urlRepositoryIdentity, workArtifactSchema,
  type DeliveryIntegrity, type WorkArtifact,
} from '@bridge/shared';
import { remainingHookTimeMs } from './hookRuntime.js';
import { trustedCommand } from './trustedCommand.js';

// Only these fixed diagnostics can reach stderr. Parsing errors and Git output
// can include credentials, paths or raw patch text.
export class VerifyError extends Error {}

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_BLOB = 256 * 1024;
const MAX_FILES = 100;
// Keep room for the submit envelope, evidence and other delivery artifacts.
const MAX_ARTIFACT_BYTES = 32 * 1024;
const credential = /(?:stma_(?:enroll_)?[0-9a-f]{40}|sk-[\w-]{16,}|gh[pousr]_[\w-]{20,}|github_pat_[\w-]{20,}|xox[baprs]-[\w-]{10,}|AKIA[A-Z0-9]{16}|(?:token|secret|passw(?:or)?d|api[_-]?key)=)/i;
const DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--ignore-submodules=none'];
type FileReport = DeliveryIntegrity['files'][number];

function revisions(args: string[]) {
  try {
    const arg = { type: 'string', multiple: true } as const;
    const { values } = parseArgs({ args, options: { base: arg, head: arg } });
    const base = values.base?.[0]?.toLowerCase();
    const head = values.head?.[0]?.toLowerCase();
    if (base && SHA.test(base) && values.base?.length === 1 &&
        (!values.head || (head && SHA.test(head) && values.head.length === 1))) return { base, head };
  } catch { /* Invalid argument. */ }
  throw new VerifyError('Usage: stma verify --base FULL_SHA [--head FULL_SHA]. Use full commit IDs.');
}

function reader(root: string, head?: string) {
  const deadline = Date.now() + 15_000;
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^STMA_RESPONDER_|^STMA_TOKEN$/i.test(key))), LC_ALL: 'C', LANGUAGE: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', ...(head ? { GIT_ATTR_SOURCE: head } : {}),
  };
  return (args: string[], input?: string): string | undefined => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return undefined;
    const cmd = trustedCommand('git', [
      '--no-pager', '--no-replace-objects', '--literal-pathspecs',
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', ...args,
    ], root, env);
    const r = spawnSync(cmd.file, cmd.args, {
      cwd: root, env: cmd.env, windowsVerbatimArguments: cmd.windowsVerbatimArguments,
      input, encoding: 'utf8', stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore'],
      timeout: remainingHookTimeMs(Math.min(5_000, remaining)), maxBuffer: 2 * 1024 * 1024, killSignal: 'SIGKILL',
    });
    return r.error || r.status !== 0 ? undefined : r.stdout;
  };
}

/** Local review only. The remote-tracking tip is cached. It cannot prove
 * that the server still has a commit or that a worktree is safe to remove. */
export function reviewWorktree(root: string, args: string[]) {
  const usage = new VerifyError('Usage: stma worktree review --base FULL_START_COMMIT');
  if (args.length !== 2 || args[0] !== '--base') throw usage;
  const base = args[1]!.toLowerCase();
  if (!SHA.test(base)) throw usage;
  const git = reader(root);
  const head = git(['rev-parse', '--verify', 'HEAD^{commit}'])?.trim();
  if (!head || !SHA.test(head) || git(['rev-parse', '--verify', base + '^{commit}'])?.trim() !== base)
    throw new VerifyError('Both commits must be available locally.');
  if (git(['merge-base', base, head])?.trim() !== base)
    throw new VerifyError('Cannot establish the starting commit as an ancestor of HEAD. Check the branch and local history.');
  const diff = git([...DIFF, '--name-status', '-z', base, head, '--']);
  if (diff === undefined || (diff && !diff.endsWith('\0'))) throw new VerifyError('Cannot list all changes locally.');
  const changes = diff.split('\0').slice(0, -1);
  const files = [];
  const visible = (name: string) => !name.includes('\ufffd') && !credential.test(name) && integrityPathSchema.safeParse(name).success;
  for (let i = 0; i < changes.length; i += 2) {
    const name = changes[i + 1];
    if (!name) throw new VerifyError('Cannot read Git change metadata.');
    if (files.length < MAX_FILES && visible(name)) files.push({ change: changes[i], path: name });
  }
  const status = git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none']);
  const local = status !== undefined && (!status || status.endsWith('\0')) ? status.split('\0').slice(0, -1) : null;
  const conflicts = local?.filter(line => /^(?:DD|AU|UD|UA|DU|AA|UU) /.test(line));
  const tracking = git(['rev-parse', '--symbolic-full-name', '@{upstream}'])?.trim();
  const upstream = tracking?.startsWith('refs/remotes/') ? git(['rev-parse', '--verify', '@{upstream}^{commit}'])?.trim() : undefined;
  const ahead = upstream && SHA.test(upstream) ? git(['rev-list', '--count', upstream + '..' + head])?.trim() : undefined;
  const count = ahead && /^\d+$/.test(ahead) ? Number(ahead) : null;
  if (git(['rev-parse', '--verify', 'HEAD'])?.trim() !== head)
    throw new VerifyError('HEAD changed during the comparison. Run the review again.');
  const warnings = [];
  if (!local) warnings.push('Local changes unknown. Check Git status.');
  else if (local.length) warnings.push('Uncommitted or untracked files remain. Preserve them before cleanup.');
  if (conflicts?.length) warnings.push('Unresolved conflicts require a human decision.');
  if (count === null) warnings.push('No usable remote-tracking tip. Push status unknown.');
  else if (count) warnings.push('Some commits are missing from the cached upstream. Verify the remote before cleanup.');
  return {
    base, head, committed_paths: changes.length / 2, files,
    local_paths: local?.length ?? null, conflicts: conflicts?.length ?? null,
    local_files: local?.filter(line => visible(line.slice(3))).slice(0, MAX_FILES)
      .map(line => ({ change: line.slice(0, 2), path: line.slice(3) })) ?? [],
    cached_upstream: upstream ?? null, commits_ahead: count, warnings,
    coverage: 'Local Git data only. Ignored files are excluded. Paths are filtered and limited to 100 per list. No remote contacted.',
  };
}

/** Count lines within individual zero-context hunks so that editing an
 * assertion in place need not read as deleting it. These are review hints. */
function inspect(file: FileReport, patch: string) {
  // A path can have changed from a directory to a regular file, or vice
  // versa. Git's literal pathspec then includes descendants as well.
  if (patch.includes('\ndiff --git ')) return;
  if (/^Binary files .* differ$/m.test(patch) || patch.includes('\0')) {
    file.scan = 'binary';
    return;
  }
  const js = /\.[cm]?[jt]sx?$/i.test(file.path);
  const python = /\.py$/i.test(file.path);
  if ((!js && !python) || patch.includes('\ufffd')) return;
  const test = /(?:^|\/)(?:tests?|__tests__)\//i.test(file.path) ||
    (js ? /(?:^|[./_-])(?:spec|tests?)\.[cm]?[jt]sx?$/i : /(?:^|\/)tests?(?:_[^/]*)?\.py$|_test\.py$/i).test(file.path);
  const skip = js
    ? /^\s*(?:(?:it|test|describe)(?:\.concurrent)?\.skip(?:\.each)?|x(?:it|test|describe))\s*\(/
    : /^\s*(?:@(?:pytest\.mark\.skip(?:if)?|(?:unittest\.)?skip(?:If|Unless)?)\b|(?:pytest\.skip|self\.skipTest)\s*\()/;
  const assertion = js
    ? /^\s*(?:await\s+)?(?:expect(?:\.soft)?|assert(?:\.\w+)?)\s*\(/
    : /^\s*(?:assert\b|self\.assert\w+\s*\()/;
  let hunk = false;
  let skips = 0, assertions = 0, suppressions = 0;
  const flush = () => {
    file.skips_added += Math.max(0, skips);
    file.assertions_removed += Math.max(0, -assertions);
    file.suppressions_added += Math.max(0, suppressions);
    skips = assertions = suppressions = 0;
  };
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@ ')) {
      flush();
      hunk = true;
      continue;
    }
    if (!hunk || (line[0] !== '+' && line[0] !== '-')) continue;
    const delta = line[0] === '+' ? 1 : -1;
    const text = line.slice(1);
    if (test && skip.test(text)) skips += delta;
    if (test && assertion.test(text)) assertions += delta;
    if (js && /^\s*(?:\/\/+|\/\*+|\*)\s*@ts-(?:ignore|expect-error|nocheck)\b/.test(text)) suppressions += delta;
  }
  flush();
  file.scan = 'text';
}

/** Read Git objects only. Omitted paths still count in total_paths. A failed
 * listing is fatal, while a failed patch leaves that file explicitly unscanned. */
export function verifyDelivery(root: string, remote: string, args: string[]): WorkArtifact {
  const { base, head } = revisions(args);
  const repository = urlRepositoryIdentity(remote);
  if (!repository || credential.test(repository)) throw new VerifyError('Cannot identify the repository safely from origin.');
  const target = head ?? reader(root)(['rev-parse', '--verify', 'HEAD'])?.trim();
  if (!target || !SHA.test(target) || target.length !== base.length) {
    throw new VerifyError('The comparison requires full commit IDs.');
  }
  const git = reader(root, target);
  for (const sha of [base, target]) {
    // Resolving a commit to itself also excludes tags and 40-character
    // abbreviations in repositories using 64-character object IDs.
    if (git(['rev-parse', '--verify', sha + '^{commit}'])?.trim() !== sha) {
      throw new VerifyError('Both commit IDs must identify commits available locally.');
    }
  }
  const raw = git([...DIFF, '--raw', '--no-abbrev', '-z', base, target, '--']);
  if (raw === undefined || (raw && !raw.endsWith('\0'))) throw new VerifyError('Cannot list all changes. Try a smaller comparison.');
  const entries = raw.split('\0');
  const files: FileReport[] = [];
  const candidates: { file: FileReport; blobs: string[] }[] = [];
  const ids = new Set<string>();
  let total = 0;
  for (let i = 0; i < entries.length - 1; i += 2) {
    // --no-renames gives exactly one NUL-delimited path per raw record.
    const [oldMode, newMode, left, right] = entries[i]!.slice(1).split(' ');
    const path = entries[i + 1];
    if (!oldMode || !newMode || !left || !right || !SHA.test(left) || !SHA.test(right) || !path) {
      throw new VerifyError('Cannot read Git change metadata.');
    }
    total++;
    if (files.length >= MAX_FILES || path.includes('\ufffd') || credential.test(path) || !integrityPathSchema.safeParse(path).success) continue;
    const file: FileReport = { path, scan: 'unscanned', skips_added: 0, assertions_removed: 0, suppressions_added: 0 };
    files.push(file);
    if (![oldMode, newMode].every((mode) => ['100644', '100755', '000000'].includes(mode))) continue;
    const blobs = [left, right].filter((id) => !/^0+$/.test(id));
    for (const id of blobs) ids.add(id);
    candidates.push({ file, blobs });
  }
  // Check both sides' sizes before Git can materialize a potentially huge patch.
  const sizes = new Map<string, number>();
  if (ids.size) {
    const rows = git(['cat-file', '--batch-check'], [...ids].join('\n') + '\n');
    for (const row of rows?.split('\n') ?? []) {
      const [id, kind, size] = row.split(' ');
      if (id && kind === 'blob' && size && Number(size) <= MAX_BLOB) sizes.set(id, Number(size));
    }
  }
  let budget = 8 * 1024 * 1024;
  for (const { file, blobs } of candidates) {
    const bytes = blobs.reduce((n, id) => n + (sizes.get(id) ?? Infinity), 0);
    if (bytes > budget) continue;
    budget -= bytes;
    const patch = git([...DIFF, '--unified=0', '--diff-algorithm=myers', '--no-indent-heuristic', base, target, '--', file.path]);
    if (patch) inspect(file, patch);
  }
  const output = {
    kind: 'code', repository_identity: repository, commit_sha: target,
    integrity: { version: 1, repository_identity: repository, base_sha: base, head_sha: target, total_paths: total, files },
  };
  let bytes = Buffer.byteLength(JSON.stringify(output));
  while (bytes > MAX_ARTIFACT_BYTES && files.length) {
    bytes -= Buffer.byteLength(JSON.stringify(files.pop())) + (files.length ? 1 : 0);
  }
  const artifact = workArtifactSchema.safeParse(output);
  if (!artifact.success) throw new VerifyError('The local report cannot be represented safely as a delivery artifact.');
  return artifact.data;
}

type LinkRow = {
  repository_identity?: string; commit_sha?: string; run_id?: string;
  work_id?: string; spec_revision?: number; delivery_id?: string; checkpoint_id?: string;
};
type Page = { deliveries: LinkRow[]; checkpoints: LinkRow[]; truncated_sections: string[] };

/** Git text is an assertion. Only the supplied SHA and optional first parent
 * go to history_for, never a URL, team, project or request read from Git. */
export async function checkTrailer(root: string, repository: string, commit: string,
  history: (sha: string) => Promise<Page>) {
  const sha = commit.toLowerCase();
  if (!SHA.test(sha)) throw new VerifyError('A full commit ID is required.');
  const raw = reader(root)(['show', '--no-patch', '--no-show-signature', '--no-notes',
    '--format=%H%n%P%n%(trailers:only,unfold)', sha, '--']);
  if (!raw || raw.length > 65536) throw new VerifyError('Could not read this local commit.');
  const [actual, parents, ...lines] = raw.split(/\r?\n/);
  if (actual !== sha) throw new VerifyError('Expected a local commit object.');
  const values = new Map<string, string>();
  const invalid = new VerifyError('Expected one STMA-Work, STMA-Revision and STMA-Run trailer with one optional STMA-Checkpoint.');
  for (const line of lines) {
    if (!/^stma-/i.test(line)) continue;
    const match = /^stma-(work|revision|run|checkpoint):[ \t]*([0-9a-f-]+)$/i.exec(line);
    if (!match) throw invalid;
    const key = match[1]!.toLowerCase(), value = match[2]!.toLowerCase();
    if (values.has(key) || (key === 'revision' ? !/^[1-9][0-9]{0,8}$/.test(value)
      : !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value))) throw invalid;
    values.set(key, value);
  }
  const work = values.get('work'), run = values.get('run'), revision = Number(values.get('revision'));
  const checkpoint = values.get('checkpoint');
  if (!work || !run || !revision) throw invalid;

  const page = await history(sha);
  const sameRun = (row: LinkRow, head: string) => row.repository_identity === repository &&
    row.commit_sha === head && row.run_id === run;
  const delivery = page.deliveries.find(row => sameRun(row, sha) && row.work_id === work && row.spec_revision === revision);
  const missing = (partial: boolean) => ({ linked: false as const, reason: partial ? 'history_truncated' : 'no_matching_record' });
  if (!delivery) return missing(page.truncated_sections.includes('deliveries'));
  let checkpointRef;
  if (checkpoint) {
    // A checkpoint often exists before the new commit is written. Check
    // its exact SHA too, and label that relation explicitly in the result.
    const parent = parents?.split(' ')[0];
    let partial = false;
    for (const ref of [sha, parent]) {
      if (!ref || !SHA.test(ref)) continue;
      const at = ref === sha ? page : await history(ref);
      if (at.checkpoints.some(row => sameRun(row, ref) && row.checkpoint_id === checkpoint)) {
        checkpointRef = { id: checkpoint, commit_sha: ref, relation: ref === sha ? 'commit' : 'first_parent' };
        break;
      }
      partial ||= at.truncated_sections.includes('checkpoints');
    }
    if (!checkpointRef) return missing(partial);
  }
  return { linked: true as const, commit_sha: sha, run_id: run, work_id: work, spec_revision: revision,
    delivery_id: delivery.delivery_id, checkpoint: checkpointRef,
    notice: 'Matched STMA records only. Authorship, passing checks and acceptance are separate.' };
}

/** No fetching, working tree contents, new paths, external diff tools, or
 * uncontrolled file selection. A partial/unsupported comparison is refused. */
export function reviewPatch(root: string, remote: string, packet: {
  repository_identity: string; commit_sha: string; reported_comparison: { base_sha: string; changed_files: number };
}, allow: string[]) {
  const rejected = new VerifyError('The committed comparison requires a human reviewer.');
  const { commit_sha: head, reported_comparison: comparison } = packet;
  const base = comparison?.base_sha;
  if (!SHA.test(head) || !SHA.test(base) || base === head || !allow.length || allow.length > 20 ||
      !comparison.changed_files || comparison.changed_files > 20 || urlRepositoryIdentity(remote) !== packet.repository_identity)
    throw rejected;
  const git = reader(root, head);
  const clean = () => git(['rev-parse', '--verify', 'HEAD'])?.trim() === head &&
    git(['status', '--porcelain', '--ignore-submodules=none']) === '';
  if (!clean() || git(['merge-base', base, head])?.trim() !== base) throw rejected;
  const artifact = verifyDelivery(root, remote, ['--base', base, '--head', head]);
  if (artifact.kind !== 'code' || !artifact.integrity) throw rejected;
  const { total_paths: count, files } = artifact.integrity;
  if (count !== comparison.changed_files || count !== files.length ||
      files.some(f => f.scan !== 'text' || !allow.includes(f.path) || !/\.(?:[cm]?[jt]sx?|py)$/i.test(f.path) ||
        /(?:^|\/)[.]|secrets?|tokens?|credentials?|private[_-]?key|password/i.test(f.path))) throw rejected;
  const raw = git([...DIFF, '--raw', '--no-abbrev', '-z', base, head, '--']);
  if (!raw || !raw.split('\0').filter((_, i) => i < count * 2 && i % 2 === 0)
      .every(line => /^:100(?:644|755) 100(?:644|755) [a-f0-9]+ [a-f0-9]+ M$/.test(line))) throw rejected;
  const patch = git([...DIFF, '--unified=2', base, head, '--', ...files.map(f => f.path)]);
  if (!patch || Buffer.byteLength(patch) > 32_768 || /[\0\ufffd]/.test(patch) || credential.test(patch) ||
      /(?:-----BEGIN .*PRIVATE KEY|(?:secret|password|api[_-]?key|token)\s*[:=]|bearer\s+[a-z0-9._-]{10,})/i.test(patch) ||
      !clean()) throw rejected;
  return patch;
}
