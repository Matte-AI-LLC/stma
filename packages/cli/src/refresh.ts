import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { handoffManifest } from './handoffManifest.js';

type Git = { repositoryIdentity?: string; headSha?: string; worktreeClean: boolean; branch?: string };
type Request = (method: 'tools/list' | 'tools/call', params: Record<string, unknown>) => Promise<unknown>;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const string = { type: 'string' } as const;
const repeat = { ...string, multiple: true } as const;

export function refreshOptions(args: string[]) {
  const { values: { profile, run, summary, 'context-pct': context, ...inputs } } = parseArgs({
    args, options: { run: string, summary: string, profile: string, 'context-pct': string,
      fixture: repeat, schema: repeat, seed: repeat, lockfile: repeat, 'env-name': repeat, sdk: repeat, runtime: repeat },
  });
  const percent = context === undefined ? undefined : Number(context);
  if (!run || !uuid.test(run) || !summary || summary.trim().length < 10 || summary.length > 8000 ||
      (context !== undefined && (!context.trim() || !Number.isFinite(percent) || percent! < 0 || percent! > 100))) {
    throw new Error('Invalid refresh arguments.');
  }
  return { profile, run, summary, percent, manifest: Object.entries(inputs)
    .flatMap(([key, values]) => values.flatMap((v) => ['--' + key, v])) };
}

// The CLI cannot clear an editor's context. The existing offer/accept/resume
// lifecycle keeps a fresh session subject to the same Strict comparison.
export async function refreshSession(root: string, options: ReturnType<typeof refreshOptions>, git: () => Git, call: Request) {
  const { run, summary, percent, manifest } = options;
  if (percent !== undefined && percent < 70) return { transferred: false, reason: 'below_threshold' };
  const position = git();
  if (!position.worktreeClean || !position.repositoryIdentity || !position.headSha) {
    return { transferred: false, reason: 'clean_commit_and_origin_required' };
  }
  // Preflight before mutating anything. An older server ignoring self_refresh
  // would create an untargeted handoff, so require the advertised field too.
  const catalog = await call('tools/list', {}) as {
    tools?: { name: string; inputSchema?: { properties?: Record<string, unknown> } }[];
  };
  const tools = new Map(catalog.tools?.map((t) => [t.name, t.inputSchema?.properties]));
  const missing = ['handoff_work', 'get_session', 'update_handoff', 'start_run'].filter((name) => !tools.has(name));
  if (!tools.get('handoff_work')?.self_refresh) missing.push('handoff_work.self_refresh');
  if (missing.length) return { transferred: false, reason: 'missing_tools', missing };
  const reproducibility = handoffManifest(root, manifest);
  const now = git();
  if (!now.worktreeClean || now.headSha !== position.headSha || now.repositoryIdentity !== position.repositoryIdentity ||
      now.branch !== position.branch) return { transferred: false, reason: 'checkout_changed' };
  // A stopped run can be handed off only once. Bind retries to that run,
  // and let the server refuse changed arguments on the same request.
  const hex = createHash('sha256').update('refresh:' + run.toLowerCase()).digest('hex');
  const request_id = `${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-8${hex.slice(17,20)}-${hex.slice(20,32)}`;
  const result = await call('tools/call', { name: 'handoff_work', arguments: {
    request_id, run_id: run, summary, self_refresh: true,
    checkpoint: { request_id, kind: 'delivery', repository_identity: now.repositoryIdentity, commit_sha: now.headSha,
      worktree_clean: true, reproducibility, tests: [] },
  } }) as { isError?: boolean; content?: { text?: string }[] };
  if (result.isError) throw new Error('Handoff refused.');
  const receipt = JSON.parse(result.content?.[0]?.text ?? '{}');
  if (!receipt.selfRefresh || !uuid.test(receipt.sessionId) || receipt.runFinished !== run) throw new Error('Invalid receipt.');
  return { transferred: true, session_id: receipt.sessionId, commit_sha: position.headSha,
    next: 'Open a fresh session of the same agent. Read get_session, accept and reclaim the work with a fresh start checkpoint from your own clean checkout and manifest. Resume with that run_id and the same inputs.' };
}
