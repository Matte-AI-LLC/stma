/**
 * Linear, as a tracker a lead can pick a ticket from (2026-12-05): verify a
 * connection, read one issue, list and search open issues. STMA never writes
 * to Linear from the assignment path. A separate owner action posts reviewed comments.
 *
 * One endpoint, `https://api.linear.app/graphql`, a literal: nothing a person
 * types picks the host, so there is no SSRF surface to close. A personal API
 * key goes in the `Authorization` header as it is (Linear's personal keys are
 * not bearer tokens). Every query asks for the fields it maps and nothing
 * else, and names its operation, which is what the memory transport answers on.
 *
 * Transport mirrors lib/jira and lib/clickup: the real API normally, an
 * in-memory recorder under NODE_ENV=test that answers in Linear's wire shape
 * (`{ data: … }`, `{ errors: [...] }`), so the field mapping is under test too.
 * Measured only against that recorder: the first real workspace connected is
 * the first real check, which is why the connection is verified at the form.
 */
import { createHash } from 'node:crypto';
import type { Env } from '../env';
import { logLine } from './log';

export const LINEAR_API = 'https://api.linear.app/graphql';

export interface LinearConfig {
  token: string;
  /** The workspace's URL key (`linear.app/<urlKey>/…`), what the connection is stored under. */
  urlKey: string;
  /** A Linear team key (`ENG`) that narrows what is listed and read; null for the whole workspace. */
  teamKey: string | null;
}

export type LinearResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface LinearIssue {
  id?: string;
  identifier: string;
  title: string;
  url: string;
  updatedAt: string | null;
  state: string;
  stateType: string;
  teamKey: string;
}

/** A Linear team key: letters and digits, starting with a letter, as Linear allows them. */
export function normalizeLinearTeamKey(input: string): string | null {
  const key = input.trim().toUpperCase();
  if (!key) return null;
  return /^[A-Z][A-Z0-9]{0,9}$/.test(key) ? key : null;
}

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9]{0,9}-\d{1,9}$/;

/**
 * The issue identifier a reference names: `linear:ENG-123`, a Linear issue
 * link, or a bare `ENG-123`. The link's workspace is returned too, so a link
 * into another workspace can be refused rather than read as this one's issue.
 */
export function parseLinearIssueRef(input: string): { identifier: string; urlKey: string | null } | null {
  const value = input.trim();
  const prefixed = /^linear:\s*(\S+)$/i.exec(value);
  if (prefixed) return IDENTIFIER.test(prefixed[1]!) ? { identifier: prefixed[1]!.toUpperCase(), urlKey: null } : null;
  const link = /^https?:\/\/linear\.app\/([a-z0-9-]+)\/issue\/([A-Za-z][A-Za-z0-9]{0,9}-\d{1,9})(?:[/?#].*)?$/i.exec(value);
  if (link) return { identifier: link[2]!.toUpperCase(), urlKey: link[1]!.toLowerCase() };
  return IDENTIFIER.test(value) ? { identifier: value.toUpperCase(), urlKey: null } : null;
}

export const isLinearReference = (input: string): boolean =>
  /^linear:/i.test(input.trim()) || /^https?:\/\/linear\.app\//i.test(input.trim());

// ------------------------------------------------------------------ memory mode

interface RecordedCall {
  operation: string;
  variables: Record<string, unknown>;
  at: Date;
}

const calls: RecordedCall[] = [];
const CALL_CAP = 200;
let authFails = false;
/** Issues the fake workspace holds, in Linear's wire shape. */
let seeded: Array<{
  identifier: string;
  title: string;
  url: string;
  updatedAt: string;
  state: { name: string; type: string };
  team: { key: string };
}> = [];

export const linearOutbox = {
  all(): readonly RecordedCall[] {
    return calls;
  },
  seedAuthFailure(fail: boolean): void {
    authFails = fail;
  },
  /** Issues as `[identifier, title, state type?, updatedAt?]`, newest last unless dates say otherwise. */
  seedIssues(issues: Array<{ identifier: string; title: string; stateType?: string; updatedAt?: string }>): void {
    seeded = issues.map((issue, index) => ({
      identifier: issue.identifier,
      title: issue.title,
      url: `https://linear.app/acme/issue/${issue.identifier}/${issue.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}`,
      updatedAt: issue.updatedAt ?? new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
      state: { name: issue.stateType === 'completed' ? 'Done' : issue.stateType === 'started' ? 'In Progress' : 'Todo', type: issue.stateType ?? 'unstarted' },
      team: { key: issue.identifier.split('-')[0]! },
    }));
  },
  clear(): void {
    calls.length = 0;
    authFails = false;
    seeded = [];
  },
};

type IssueFilter = {
  state?: { type?: { nin?: string[] } };
  team?: { key?: { eq?: string } };
  title?: { containsIgnoreCase?: string };
};

function fake(operation: string, variables: Record<string, unknown>): { status: number; body: unknown } {
  if (authFails) {
    return { status: 400, body: { errors: [{ message: 'Authentication required, not authenticated', extensions: { type: 'authentication error', code: 'AUTHENTICATION_ERROR' } }] } };
  }
  if (operation === 'StmaViewer') {
    return { status: 200, body: { data: { viewer: { name: 'Test Person' }, organization: { name: 'Acme', urlKey: 'acme' } } } };
  }
  if (operation === 'StmaComment') return { status: 200, body: { data: { commentCreate: { success: true } } } };
  if (operation === 'StmaIssue') {
    const found = seeded.map((row) => ({ ...row,
      id: 'ee753009-63f0-4c1a-9652-' + createHash('sha256').update(row.identifier).digest('hex').slice(0, 12) }))
      .find((issue) => issue.identifier === String(variables.id).toUpperCase() || issue.id === variables.id);
    return found
      ? { status: 200, body: { data: { issue: found } } }
      : { status: 200, body: { data: null, errors: [{ message: 'Entity not found: Issue', extensions: { code: 'INVALID_INPUT' } }] } };
  }
  if (operation === 'StmaOpenIssues') {
    const filter = (variables.filter ?? {}) as IssueFilter;
    const excluded = filter.state?.type?.nin ?? [];
    const team = filter.team?.key?.eq;
    const words = filter.title?.containsIgnoreCase?.toLowerCase();
    const nodes = seeded
      .filter((issue) => !excluded.includes(issue.state.type))
      .filter((issue) => !team || issue.team.key === team)
      .filter((issue) => !words || issue.title.toLowerCase().includes(words))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, Number(variables.first) || 50);
    return { status: 200, body: { data: { issues: { nodes } } } };
  }
  return { status: 400, body: { errors: [{ message: `Unknown operation ${operation}` }] } };
}

// --------------------------------------------------------------------- requests

async function graphql<T>(env: Env, token: string, operation: string, query: string, variables: Record<string, unknown> = {}): Promise<LinearResult<T>> {
  let status: number;
  let body: unknown;
  if (env.nodeEnv === 'test') {
    calls.push({ operation, variables, at: new Date() });
    if (calls.length > CALL_CAP) calls.splice(0, calls.length - CALL_CAP);
    ({ status, body } = fake(operation, variables));
  } else {
    try {
      const res = await fetch(LINEAR_API, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', authorization: token, 'user-agent': 'stma' },
        redirect: 'error',
        body: JSON.stringify({ query, variables, operationName: operation }),
        signal: AbortSignal.timeout(8_000),
      });
      status = res.status;
      body = await res.json().catch(() => null);
    } catch (error) {
      logLine({ evt: 'linear', a: 'error', op: operation, why: error instanceof Error ? error.name : 'unknown' });
      return { ok: false, error: 'unreachable' };
    }
  }
  const parsed = body as { data?: T | null; errors?: Array<{ message?: string; extensions?: { code?: string; type?: string } }> } | null;
  const errors = parsed?.errors ?? [];
  const auth = status === 401 || status === 403 || errors.some((item) =>
    item.extensions?.code === 'AUTHENTICATION_ERROR' || /authenticat/i.test(item.message ?? '') || /authenticat/i.test(item.extensions?.type ?? ''));
  if (auth) return { ok: false, error: 'bad_token' };
  if (errors.some((item) => /not found/i.test(item.message ?? ''))) return { ok: false, error: 'not_found' };
  if (status >= 400 || errors.length > 0 || !parsed?.data) {
    logLine({ evt: 'linear', a: 'error', op: operation, status });
    return { ok: false, error: status >= 400 ? `http_${status}` : 'graphql_error' };
  }
  return { ok: true, value: parsed.data };
}

const ISSUE_FIELDS = 'id identifier title url updatedAt state { name type } team { key }';

type WireIssue = { id?: string; identifier: string; title: string; url: string; updatedAt?: string | null; state?: { name?: string; type?: string } | null; team?: { key?: string } | null };

const issueOf = (wire: WireIssue): LinearIssue => ({
  ...(wire.id && { id: wire.id }),
  identifier: wire.identifier,
  title: wire.title,
  url: wire.url,
  updatedAt: wire.updatedAt ?? null,
  state: wire.state?.name ?? 'unknown',
  stateType: wire.state?.type ?? 'unknown',
  teamKey: wire.team?.key ?? wire.identifier.split('-')[0]!,
});

/** Who the key belongs to and which workspace it opens: what the form checks before saving. */
export async function checkLinearConnection(
  env: Env,
  token: string,
): Promise<LinearResult<{ viewer: string; organization: string; urlKey: string }>> {
  const result = await graphql<{ viewer: { name: string }; organization: { name: string; urlKey: string } }>(
    env,
    token,
    'StmaViewer',
    'query StmaViewer { viewer { name } organization { name urlKey } }',
  );
  if (!result.ok) return result;
  const urlKey = result.value.organization?.urlKey ?? '';
  if (!/^[a-z0-9-]{1,64}$/i.test(urlKey)) return { ok: false, error: 'unexpected_answer' };
  return { ok: true, value: { viewer: result.value.viewer?.name ?? 'unknown', organization: result.value.organization.name, urlKey: urlKey.toLowerCase() } };
}

/** One issue by identifier, refused when it sits outside the connection's team. */
export async function getLinearIssue(env: Env, config: LinearConfig, identifier: string): Promise<LinearResult<LinearIssue>> {
  const result = await graphql<{ issue: WireIssue | null }>(
    env,
    config.token,
    'StmaIssue',
    `query StmaIssue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`,
    { id: identifier },
  );
  if (!result.ok) return result;
  if (!result.value.issue) return { ok: false, error: 'not_found' };
  const issue = issueOf(result.value.issue);
  if (config.teamKey && issue.teamKey !== config.teamKey) return { ok: false, error: 'issue_outside_team' };
  return { ok: true, value: issue };
}

/** Linear's state types for work that is over: never offered in the picker. */
const CLOSED_STATE_TYPES = ['completed', 'canceled'];

/**
 * Open issues, most recently updated first, optionally whose title contains a
 * few words. Linear filters on its side, so a search reaches every open issue
 * in the workspace (or the connection's team), not a window of it.
 */
export async function listLinearIssues(env: Env, config: LinearConfig, limit: number, titleWords?: string): Promise<LinearResult<LinearIssue[]>> {
  const filter: IssueFilter = { state: { type: { nin: CLOSED_STATE_TYPES } } };
  if (config.teamKey) filter.team = { key: { eq: config.teamKey } };
  const words = titleWords?.replace(/[^\p{L}\p{N}\s-]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (words) filter.title = { containsIgnoreCase: words };
  const result = await graphql<{ issues: { nodes: WireIssue[] } }>(
    env,
    config.token,
    'StmaOpenIssues',
    `query StmaOpenIssues($first: Int!, $filter: IssueFilter) { issues(first: $first, filter: $filter, orderBy: updatedAt) { nodes { ${ISSUE_FIELDS} } } }`,
    { first: limit, filter },
  );
  if (!result.ok) return result;
  return { ok: true, value: (result.value.issues?.nodes ?? []).map(issueOf) };
}

export async function postLinearComment(env: Env, config: LinearConfig, id: string, body: string) {
  const result = await graphql<{ commentCreate: { success: boolean } }>(env, config.token, 'StmaComment',
    'mutation StmaComment($input: CommentCreateInput!) { commentCreate(input: $input) { success } }',
    { input: { issueId: id, body } });
  return result.ok && result.value.commentCreate?.success === true;
}

/** The sentence an owner reads at the form, by what went wrong. */
export function describeLinearFailure(error: string): string {
  switch (error) {
    case 'bad_token':
      return 'Linear refused the key. Create a personal API key under Settings → Account → Security & access in Linear and paste it whole (it starts with lin_api_).';
    case 'unreachable':
      return 'Linear did not answer. Try again in a minute.';
    case 'unexpected_answer':
      return 'Linear answered, but not with a workspace STMA could read.';
    default:
      return `Linear answered with an error (${error}).`;
  }
}
