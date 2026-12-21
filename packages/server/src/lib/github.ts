/**
 * The GitHub Issues half of the DevOps track.
 *
 * A run has always carried a `task` string, which was honest but inert: the
 * agent typed "PAY-421" and nothing anywhere knew what that was. Meanwhile the
 * way people actually pick up work is from an issue. This closes both
 * directions with the smallest surface that could work — a team token and one
 * repository, no OAuth app, no webhook registration:
 *
 *  - **issue → run**: `list_issues` shows what is open, and `start_run` can take
 *    an issue number instead of a made-up task key, pulling the title in as the
 *    intent so the map says what the work is.
 *  - **run → issue**: when a run that names an issue finishes or hands off, the
 *    issue gets a comment saying so. That is the line a human reads on Monday.
 *
 * Transport mirrors lib/mailer: the real API in normal operation, an in-memory
 * recorder under NODE_ENV=test, so the suite exercises every decision here
 * without a network call or a real token.
 */
import type { Env } from '../env';
import { logLine } from './log';

const API_ROOT = 'https://api.github.com';
/** GitHub's own cap is 100; ours is smaller because this is a picker, not a mirror. */
export const ISSUE_PAGE_SIZE = 20;

export interface GithubConfig {
  /** "owner/name". */
  repo: string;
  token: string;
}

/** Read-only provider identity; an inaccessible repository stays unknown. */
export async function readGithubRepository(env: Env, config: GithubConfig) {
  const result = await request<{ id: number; full_name: string }>(env, config, 'GET', `/repos/${config.repo}`);
  if (!result.ok || !Number.isSafeInteger(result.value.id) || result.value.full_name?.toLowerCase() !== config.repo.toLowerCase()) return { ok: false, error: 'Repository identity could not be verified.' } as const;
  return { ok: true, value: { id: String(result.value.id), fullName: result.value.full_name } } as const;
}

/** One workflow is one fact, not the repository's entire required-check verdict. */
export async function readGithubWorkflow(env: Env, config: GithubConfig, runId: number) {
  return request<{ id: number; name?: string; workflow_id?: number; head_sha: string; run_attempt: number; updated_at: string; status: string; conclusion: string | null; repository: { id: number } }>(env, config, 'GET', `/repos/${config.repo}/actions/runs/${runId}`);
}

export interface GithubIssue {
  number: number;
  title: string;
  url: string;
  labels: string[];
  updatedAt: string;
  body?: string;
  /** GitHub's own open or closed. A closed issue is a remote fact, never an STMA decision. */
  state?: 'open' | 'closed';
  /** Logins, for display: a remote assignee is never an STMA owner or acceptor. */
  assignees?: string[];
  /** The issues endpoint answers pull requests too; a work item never follows one. */
  pullRequest?: boolean;
}

export type GithubResult<T> = { ok: true; value: T } | { ok: false; error: string };

export type GithubTransport = 'api' | 'memory';

export function githubTransport(env: Env): GithubTransport {
  return env.nodeEnv === 'test' ? 'memory' : 'api';
}

/** "owner/name", lowercase-insensitive, no leading URL or trailing slash. */
export function normalizeRepo(input: string): string | null {
  const cleaned = input
    .trim()
    .replace(/^https?:\/\/(www\.)?github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(cleaned) ? cleaned : null;
}

/**
 * The issue a task key points at, if it points at one.
 *
 * Accepts what people actually type: "#42", "owner/repo#42", and a pasted issue
 * URL. A bare number is deliberately NOT an issue reference — "421" is a
 * perfectly ordinary internal ticket id, and guessing would make STMA comment
 * on a stranger's issue.
 */
export function parseIssueRef(
  taskKey: string | null | undefined,
  defaultRepo: string,
): { repo: string; number: number } | null {
  const key = taskKey?.trim();
  if (!key) return null;
  const url = /github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/issues\/(\d+)/i.exec(key);
  if (url) return { repo: url[1]!, number: Number(url[2]) };
  const qualified = /^([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#(\d+)$/.exec(key);
  if (qualified) return { repo: qualified[1]!, number: Number(qualified[2]) };
  const short = /^#(\d+)$/.exec(key);
  if (short && defaultRepo) return { repo: defaultRepo, number: Number(short[1]) };
  return null;
}

// ------------------------------------------------------------------ memory mode

interface RecordedCall {
  method: string;
  path: string;
  body?: unknown;
  at: Date;
}

const calls: RecordedCall[] = [];
let seeded: GithubIssue[] = [];
/** When set, the fake answers the way GitHub answers a dead or unscoped token. */
let authFails = false;
const CALL_CAP = 200;

/**
 * What the memory transport did and what it will answer. The delivery record
 * for tests, same role `mailOutbox` plays for email.
 */
let pullHeads = new Map<number, { sha: string; repositoryId: string }>();
export const githubOutbox = {
  seedPullRequest(number: number, sha: string, repositoryId: string) { pullHeads.set(number, { sha, repositoryId }); },
  all(): readonly RecordedCall[] {
    return calls;
  },
  comments(): RecordedCall[] {
    return calls.filter((c) => c.method === 'POST' && c.path.includes('/comments'));
  },
  seedIssues(issues: GithubIssue[]): void {
    seeded = issues;
  },
  /** Mirrors `jiraOutbox.seedAuthFailure`: a tracker that refuses is a case. */
  seedAuthFailure(fail: boolean): void {
    authFails = fail;
  },
  clear(): void {
    pullHeads.clear();
    calls.length = 0;
    seeded = [];
    authFails = false;
  },
};

// --------------------------------------------------------------------- requests

async function request<T>(
  env: Env,
  config: GithubConfig,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<GithubResult<T>> {
  if (githubTransport(env) === 'memory') {
    calls.push({ method, path, body, at: new Date() });
    if (calls.length > CALL_CAP) calls.splice(0, calls.length - CALL_CAP);
    if (authFails) return { ok: false, error: 'bad_token' };
    // Before the list branch below, because `/search/issues?…` contains
    // `/issues?` too and would otherwise be answered as an unfiltered list —
    // which would pass a caller that never sent the text at all.
    if (method === 'GET' && path.startsWith('/search/issues')) {
      const params = new URLSearchParams(path.slice(path.indexOf('?') + 1));
      const query = params.get('q') ?? '';
      // GitHub's own qualifier syntax: `repo:`/`is:` steer the search and the
      // rest is the text. Only the text is matched here; the qualifiers are
      // asserted by the caller's test, because getting them wrong is a 422
      // from the real API rather than a wrong list.
      const terms = query.split(/\s+/).filter((term) => term && !term.includes(':'));
      const perPage = Number(params.get('per_page') ?? '30');
      const items = seeded
        .filter((issue) =>
          terms.every((term) => issue.title.toLowerCase().includes(term.toLowerCase())),
        )
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        .slice(0, perPage)
        .map(toRaw);
      // The search endpoint's envelope, not a bare array: a caller reading
      // `res.value` as a list would find nothing, which is the shape bug this
      // branch exists to catch.
      return {
        ok: true,
        value: { total_count: items.length, incomplete_results: false, items } as unknown as T,
      };
    }
    // Answers in GitHub's wire shape, not ours, so the mapping below is under
    // test too — a fake that returns the already-parsed type would have hidden
    // exactly the field-name bug it exists to catch.
    if (method === 'GET' && path.includes('/issues?')) {
      return { ok: true, value: seeded.map(toRaw) as unknown as T };
    }
    const pull = /\/pulls\/(\d+)$/.exec(path);
    if (method === 'GET' && pull) {
      const seeded = pullHeads.get(Number(pull[1]));
      return seeded ? { ok: true, value: { head: { sha: seeded.sha }, base: { repo: { id: seeded.repositoryId } } } as T }
        : { ok: false, error: 'http_404' };
    }
    const single = /\/issues\/(\d+)$/.exec(path);
    if (method === 'GET' && single) {
      const found = seeded.find((i) => i.number === Number(single[1]));
      return found
        ? { ok: true, value: toRaw(found) as unknown as T }
        : { ok: false, error: 'http_404' };
    }
    return { ok: true, value: {} as T };
  }

  try {
    const res = await fetch(`${API_ROOT}${path}`, {
      redirect: 'error', method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${config.token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'stma',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      // The token and the repo are the two things that are ever wrong here, and
      // GitHub answers both with a 404 to avoid confirming private repos exist.
      logLine({ evt: 'github', a: 'error', status: res.status, path });
      return {
        ok: false,
        error:
          res.status === 404
            ? 'not_found_or_no_access'
            : res.status === 401 || res.status === 403
              ? 'bad_token'
              : `http_${res.status}`,
      };
    }
    return { ok: true, value: (await res.json()) as T };
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message.slice(0, 120) : 'request_failed' };
  }
}

interface RawIssue {
  number: number;
  title: string;
  html_url: string;
  updated_at: string;
  body?: string | null;
  state?: string;
  pull_request?: unknown;
  labels?: Array<{ name?: string } | string>;
  assignees?: Array<{ login?: string }> | null;
}

/** The inverse of `toIssue`, for the memory transport's canned answers. */
const toRaw = (issue: GithubIssue): RawIssue => ({
  number: issue.number,
  title: issue.title,
  html_url: issue.url,
  updated_at: issue.updatedAt,
  body: issue.body ?? null,
  labels: issue.labels,
  ...(issue.state ? { state: issue.state } : {}),
  ...(issue.assignees ? { assignees: issue.assignees.map((login) => ({ login })) } : {}),
  ...(issue.pullRequest ? { pull_request: { url: `${issue.url}.diff` } } : {}),
});

const toIssue = (raw: RawIssue): GithubIssue => ({
  number: raw.number,
  title: raw.title,
  url: raw.html_url,
  updatedAt: raw.updated_at,
  body: raw.body ?? undefined,
  labels: (raw.labels ?? []).map((l) => (typeof l === 'string' ? l : (l.name ?? ''))).filter(Boolean),
  ...(raw.state === 'open' || raw.state === 'closed' ? { state: raw.state } : {}),
  ...(Array.isArray(raw.assignees)
    ? { assignees: raw.assignees.map((a) => a?.login ?? '').filter(Boolean) }
    : {}),
  ...(raw.pull_request ? { pullRequest: true } : {}),
});

/**
 * Open issues, newest activity first. Pull requests are filtered out: GitHub
 * returns them from the issues endpoint, and offering an agent a PR as work to
 * pick up is how you get an agent trying to "implement" a review.
 */
export async function listOpenIssues(
  env: Env,
  config: GithubConfig,
  limit = ISSUE_PAGE_SIZE,
): Promise<GithubResult<GithubIssue[]>> {
  const capped = Math.min(limit, ISSUE_PAGE_SIZE);
  const path = `/repos/${config.repo}/issues?state=open&sort=updated&direction=desc&per_page=${capped}`;
  const res = await request<RawIssue[]>(env, config, 'GET', path);
  if (!res.ok) return res;
  const rows = Array.isArray(res.value) ? res.value : [];
  // Bounded here as well as in the query, the way `listClickupTasks` is: the
  // caller draws a picker and tells somebody it is the newest N, and a promise
  // that rests on a remote honouring `per_page` is not one this side can keep.
  return { ok: true, value: rows.filter((r) => !r.pull_request).slice(0, capped).map(toIssue) };
}

/** A search box, not a query language. */
const SEARCH_TERMS = 8;

/**
 * The words STMA will let reach GitHub's search, and nothing else.
 *
 * GitHub's search syntax is a query language: `:` separates a qualifier from
 * its value, a leading `-` negates, `"` opens a phrase that must be closed, and
 * an unparseable query is a 422 rather than an empty list. A lead typing
 * `printer:` or pasting `PD-207` into a search box is not writing a query, so
 * the punctuation is dropped instead of being passed through and blamed on
 * them. The qualifiers that matter are STMA's own and are written in
 * `searchIssues` below, where they cannot be overridden by anything typed.
 *
 * Words rather than a `"phrase"`: GitHub ANDs bare terms, which is what "a few
 * words" means to the person typing them.
 */
const searchTerms = (text: string): string =>
  text
    .replace(/[^\p{L}\p{N}\s_.-]+/gu, ' ')
    // A hyphen inside a word is ordinary (`label-printer`); one that starts a
    // word is GitHub's NOT, and nobody typing in a search box meant that.
    .split(/\s+/)
    .map((word) => word.replace(/^[-.]+/, ''))
    .filter(Boolean)
    .slice(0, SEARCH_TERMS)
    .join(' ');

/**
 * Open issues matching free text, searched by GitHub rather than here.
 *
 * `listOpenIssues` reads one page of the newest open issues, which answers
 * "show me what is open" and is the wrong answer to "find the label printer
 * ticket": in a repository with two hundred open issues the twenty newest are
 * exactly the twenty nobody is looking for. GitHub's own search endpoint is the
 * only thing on this side of the wire that can see the other hundred and
 * eighty, so the bound here is on rows *returned*, not on rows looked at.
 *
 * Empty text is an empty list rather than every open issue: a search that
 * silently becomes a browse tells somebody their words matched everything.
 */
export async function searchIssues(
  env: Env,
  config: GithubConfig,
  text: string,
  limit = ISSUE_PAGE_SIZE,
): Promise<GithubResult<GithubIssue[]>> {
  const terms = searchTerms(text);
  if (!terms) return { ok: true, value: [] };
  const capped = Math.min(limit, ISSUE_PAGE_SIZE);
  // `is:issue` because the issues endpoint hands back pull requests and an
  // agent offered a PR as work to pick up tries to "implement" a review; the
  // `pull_request` filter below is the same rule kept twice, since a qualifier
  // is a request and the field is the answer.
  const q = `repo:${config.repo} is:issue is:open ${terms}`;
  const path = `/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${capped}`;
  const res = await request<{ items?: RawIssue[] }>(env, config, 'GET', path);
  if (!res.ok) return res;
  const rows = Array.isArray(res.value?.items) ? res.value.items : [];
  return { ok: true, value: rows.filter((r) => !r.pull_request).slice(0, capped).map(toIssue) };
}

export async function getIssue(
  env: Env,
  config: GithubConfig,
  number: number,
  repo?: string,
): Promise<GithubResult<GithubIssue>> {
  const res = await request<RawIssue>(env, config, 'GET', `/repos/${repo ?? config.repo}/issues/${number}`);
  return res.ok ? { ok: true, value: toIssue(res.value) } : res;
}

export async function matchesGithubPull(env: Env, config: GithubConfig, id: string, number: number, sha: string) {
  const pull = await request<{ head: { sha: string }; base: { repo: { id: number } } }>(env, config, 'GET', `/repos/${config.repo}/pulls/${number}`);
  return pull.ok && String(pull.value.base?.repo?.id) === id && pull.value.head?.sha === sha;
}

export async function commentOnIssue(
  env: Env,
  config: GithubConfig,
  number: number,
  body: string,
  repo?: string,
): Promise<GithubResult<true>> {
  const res = await request<unknown>(
    env,
    config,
    'POST',
    `/repos/${repo ?? config.repo}/issues/${number}/comments`,
    { body: body.slice(0, 60_000) },
  );
  return res.ok ? { ok: true, value: true } : res;
}
