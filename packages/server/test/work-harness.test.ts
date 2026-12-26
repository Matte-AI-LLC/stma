import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  agentInstallations,
  handoffs,
  knowledgeContexts,
  projectNoteReads,
  projects,
  repositoryBindings,
  teamIntegrations,
  teams,
  users,
  workAcceptances,
  workContextReads,
  workItems,
} from '../src/db/schema';
import { loadEnv, type Env } from '../src/env';
import { startServer, type StartedServer } from '../src/server';
import { TERMINAL_CONNECT_CAPABILITY } from '../src/domain/enrollments';
import {
  EARLIER_DELIVERIES_READ,
  criterionNext,
  earlierPassSentence,
  firstStep,
  resumeOutlook,
  type ActionContext,
  type FirstStepInput,
} from '../src/domain/harnessView';
import { proposeKnowledge, publishKnowledge } from '../src/domain/knowledge';
import { publishPolicy } from '../src/domain/policies';
import { recordProviderObservation } from '../src/domain/providerEvidence';
import { createWork, updateWork } from '../src/domain/work';
import { readEvidence } from '../src/domain/workEvidence';
import { getWork } from '../src/domain/workRead';
import { humanPrincipal, type WorkPrincipal, type WorkResult } from '../src/domain/workTypes';

/**
 * The agent harness on the Work page (the 2026-12-03 plan, P0), driven the way
 * the plan's one demo goes: a Parcel Desk fix starts with a Claude Code agent on
 * a Mac, is handed over at an exact commit to a Codex agent on a Windows desktop,
 * and reaches the person who decides on it. Agents act through `/mcp` with their
 * own credentials; people through the pages and the domain's human principal;
 * the provider through the function its webhook calls.
 *
 * What it holds: Agent context shows what an agent starts from with the reader's
 * own access and never records an agent's read; an earlier delivery's pass is
 * named beside a criterion and never counted for the current one; a link to act
 * appears only where `next_actions` or the decision snapshot allows it; and the
 * handoff card predicts a resume exactly the way `update_handoff` then answers.
 */

let srv: StartedServer;
let env: Env;
let dataDir: string;
let teamId = '';
let parcelId = '';
let otherId = '';
let bindingId = '';
let leadId = '';
let lead: WorkPrincipal;
let leadCookie: Record<string, string> = {};
let bobCookie: Record<string, string> = {};
let daveCookie: Record<string, string> = {};
let eveCookie: Record<string, string> = {};
let claudeMac = { token: '', installationId: '' };
let codexWin = { token: '', installationId: '' };
let otherAgent = { token: '', installationId: '' };

const REPO = 'github.com/acme/parcel-desk';
const REMOTE = 'https://github.com/acme/parcel-desk.git';
const sha = () => randomBytes(20).toString('hex');
const BASE = sha();
const A = sha();
const B = sha();
const D = sha();
const E = sha();
const X = sha();

function jar() {
  const cookies = new Map<string, string>();
  return {
    header: (): Record<string, string> =>
      cookies.size ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {},
    store(res: Response) {
      for (const line of res.headers.getSetCookie()) {
        const [kv] = line.split(';');
        const i = kv!.indexOf('=');
        cookies.set(kv!.slice(0, i), kv!.slice(i + 1));
      }
    },
  };
}

/** fetch, retried once on a connection-level failure: the runner shares one event loop with the server. */
async function fetchRetrying(url: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url, init);
    } catch (error) {
      if (attempt > 0) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

const post = (url: string, fields: Record<string, string> | [string, string][], headers: Record<string, string> = {}) =>
  fetchRetrying(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(Array.isArray(fields) ? fields : Object.entries(fields)),
    redirect: 'manual',
  });

const unescapeHtml = (value: string) =>
  value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const get = (urlPath: string, cookie: Record<string, string>) =>
  fetchRetrying(`${srv.url}${urlPath}`, { headers: cookie, redirect: 'manual' });
const page = async (urlPath: string, cookie: Record<string, string>) => unescapeHtml(await (await get(urlPath, cookie)).text());

/** One card of a page, by its element id, up to the next card. */
function card(html: string, id: string): string {
  const at = html.indexOf(`id="${id}"`);
  if (at < 0) return '';
  const end = html.indexOf('<section class="card"', at + 1);
  return html.slice(at, end < 0 ? undefined : end);
}

/** The criteria table rows of one criterion: its own row and the next-step row under it. */
function criterionRow(html: string, id: string): string {
  const at = html.indexOf(`id="criterion-${id}"`);
  if (at < 0) return '';
  const next = html.indexOf(`id="criterion-${id}-next"`, at);
  return html.slice(at, html.indexOf('</tr>', next < 0 ? at : next));
}

/** What a browser would submit for one form: every named control, checked boxes and the selected option only. */
function formFields(html: string, id: string): [string, string][] {
  const at = html.indexOf(`id="${id}"`);
  if (at < 0) throw new Error(`no form ${id} on the page`);
  const open = html.lastIndexOf('<form', at);
  const close = html.indexOf('</form>', at);
  const body = html.slice(open, close);
  const attrs = (tag: string): Record<string, string> =>
    Object.fromEntries([...tag.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((m) => [m[1]!, m[2] ?? '']));
  const out: [string, string][] = [];
  for (const m of body.matchAll(/<input\b([^>]*)>/g)) {
    const a = attrs(m[1]!);
    if (!a.name) continue;
    if (a.type === 'checkbox' || a.type === 'radio') {
      if ('checked' in a) out.push([a.name, a.value ?? 'on']);
      continue;
    }
    out.push([a.name, a.value ?? '']);
  }
  for (const m of body.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/g)) {
    const a = attrs(m[1]!);
    if (a.name) out.push([a.name, m[2]!]);
  }
  for (const m of body.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/g)) {
    const a = attrs(m[1]!);
    if (!a.name) continue;
    const options = [...m[2]!.matchAll(/<option\b([^>]*)>/g)].map((o) => attrs(o[1]!));
    const chosen = options.find((o) => 'selected' in o) ?? options[0];
    if (chosen) out.push([a.name, chosen.value ?? '']);
  }
  return out;
}
function withFields(fields: [string, string][], changes: Record<string, string>): [string, string][] {
  return [...fields.filter(([name]) => !(name in changes)), ...Object.entries(changes)];
}

let rpcId = 1;
async function call(tool: string, args: Record<string, unknown>, token: string) {
  const res = await fetchRetrying(`${srv.url}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name: tool, arguments: args } }),
  });
  const json = (await res.json()) as { result?: { content?: { text: string }[]; isError?: boolean }; error?: { message?: string } };
  const text = json.result?.content?.[0]?.text ?? json.error?.message ?? '';
  const isError = json.result?.isError === true || json.error !== undefined;
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { text, isError, body };
}
async function ok(tool: string, args: Record<string, unknown>, token: string) {
  const answer = await call(tool, args, token);
  expect(answer.isError, `${tool}: ${answer.text}`).toBe(false);
  return answer.body;
}

const okResult = <T>(result: WorkResult<T>): T => {
  if (result && typeof result === 'object' && 'error' in result) {
    throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`);
  }
  return result as T;
};

async function connectAgent(name: string, device: string, access: string, client: string) {
  const html = await (await post(`${srv.url}/app/tokens`, { name, device, access, client, role: 'generalist' }, leadCookie)).text();
  const code = /(?:&quot;|")STMA_ENROLLMENT_CODE(?:&quot;|")\s*:\s*(?:&quot;|")([^"&<]+)/.exec(html)?.[1];
  expect(code, `enrollment code for ${name}`).toMatch(/^stma_enroll_/);
  const redeemed = (await (
    await fetchRetrying(`${srv.url}/api/agent-enrollments/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    })
  ).json()) as { token: string };
  const who = await ok('whoami', {}, redeemed.token);
  return { token: redeemed.token, installationId: String(who.credential.installationId) };
}

const userId = async (username: string) =>
  (await srv.db.select({ id: users.id }).from(users).where(eq(users.username, username)))[0]!.id;
const work = async (id: string) => (await srv.db.select().from(workItems).where(eq(workItems.id, id)))[0]!;
const version = async (id: string) => (await work(id)).version.toString();

async function step(id: string, operation: string, payload: Record<string, unknown>, assignee?: string) {
  return okResult(
    await updateWork(
      srv.db,
      lead,
      { request_id: randomUUID(), work_id: id, expected_version: await version(id), operation, payload } as never,
      { env, ...(assignee ? { assignee } : {}) },
    ),
  ) as Record<string, any>;
}

const checkpoint = (kind: 'start' | 'delivery' | 'tested', commit: string, clean = true, tests: { name: string; state: string }[] = []) => ({
  request_id: randomUUID(),
  kind,
  repository_identity: REMOTE,
  commit_sha: commit,
  worktree_clean: clean,
  tests,
});

const observe = (commit: string, state: 'success' | 'failure') =>
  recordProviderObservation(srv.db, teamId, 'github', {
    bindingId,
    repositoryId: 'gh-parcel-desk',
    deliveryId: randomUUID(),
    subjectId: 'workflow:4040',
    subjectName: 'carrier-tests',
    subjectDefinition: '77',
    commitSha: commit,
    kind: 'workflow',
    state,
    attempt: 1,
    observedAt: new Date(Date.now() - 1_000),
  });

const submit = async (token: string, workId: string, commit: string, runId?: string) =>
  ok(
    'submit_work',
    {
      request_id: randomUUID(),
      work_id: workId,
      expected_version: await version(workId),
      spec_revision: 1,
      artifacts: [{ kind: 'code', repository_identity: REMOTE, commit_sha: commit }],
      ...(runId ? { run_id: runId } : {}),
    },
    token,
  );

const reportPass = async (token: string, workId: string) => {
  const row = await work(workId);
  return ok(
    'record_work_evidence',
    {
      request_id: randomUUID(),
      work_id: workId,
      expected_version: row.version.toString(),
      delivery_id: row.currentDeliveryId,
      criterion_id: 'agent-report',
      assertion: 'pass',
      source_kind: 'agent_report',
      source_ref: 'npm test -- carrier',
    },
    token,
  );
};

const counted = async () => ({
  contextReads: (await srv.db.select({ id: workContextReads.id }).from(workContextReads)).length,
  noteReads: (await srv.db.select({ credential: projectNoteReads.tokenId }).from(projectNoteReads)).length,
  knowledgeContexts: (await srv.db.select({ id: knowledgeContexts.id }).from(knowledgeContexts)).length,
});

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-work-harness-'));
  env = loadEnv({ port: 0, host: '127.0.0.1', nodeEnv: 'test', devMode: true, databaseUrl: undefined, pgliteDir: dataDir });
  srv = await startServer(env);
  const signIn = async (username: string) => {
    const j = jar();
    j.store(await post(`${srv.url}/auth/dev`, { username }));
    return j.header();
  };
  leadCookie = await signIn('lead');
  await post(`${srv.url}/app/teams`, { name: 'Harness' }, leadCookie);
  const [team] = await srv.db.select().from(teams).where(eq(teams.slug, 'harness'));
  teamId = team!.id;
  await post(`${srv.url}/app/projects`, { team: 'harness', project: 'parcel-desk' }, leadCookie);
  await post(`${srv.url}/app/projects`, { team: 'harness', project: 'other' }, leadCookie);
  const rows = await srv.db.select().from(projects).where(eq(projects.teamId, teamId));
  parcelId = rows.find((p) => p.name === 'parcel-desk')!.id;
  otherId = rows.find((p) => p.name === 'other')!.id;
  await srv.db.update(projects).set({ repositoryIdentity: REPO }).where(eq(projects.id, parcelId));

  await post(`${srv.url}/app/teams/harness/invites`, {}, leadCookie);
  const people = await page('/app/teams/harness?tab=people', leadCookie);
  const invite = /\/join\/([A-Za-z0-9_-]+)/.exec(people)?.[1] ?? '';
  expect(invite, 'invite code').toBeTruthy();
  bobCookie = await signIn('bob');
  await post(`${srv.url}/join/${invite}`, {}, bobCookie);
  daveCookie = await signIn('dave');
  await post(`${srv.url}/join/${invite}`, {}, daveCookie);
  eveCookie = await signIn('eve');
  await post(`${srv.url}/app/teams`, { name: 'Elsewhere' }, eveCookie);

  leadId = await userId('lead');
  lead = humanPrincipal(leadId);
  claudeMac = await connectAgent('claude-mac', 'mac', `team:${teamId}`, 'claude-code');
  codexWin = await connectAgent('codex-win', 'win', `team:${teamId}`, 'codex');
  otherAgent = await connectAgent('codex-other', 'linux', `project:${otherId}`, 'codex');

  const [connection] = await srv.db
    .insert(teamIntegrations)
    .values({ teamId, provider: 'github', repo: 'acme/parcel-desk', token: 'fixture-only' })
    .returning();
  const [binding] = await srv.db
    .insert(repositoryBindings)
    .values({
      connectionId: connection!.id,
      teamId,
      projectId: parcelId,
      provider: 'github',
      repositoryId: 'gh-parcel-desk',
      fullName: 'acme/parcel-desk',
      verifiedAt: new Date(),
    })
    .returning();
  bindingId = binding!.id;

  const policy = await publishPolicy(srv.db, leadId, {
    team: 'harness',
    document: { permissions: { deny: ['Never push to main.'] } } as never,
  });
  if ('error' in policy) throw new Error(String(policy.error));
  const proposed = await proposeKnowledge(srv.db, leadId, {
    team: 'harness',
    stableKey: 'carrier-rules',
    kind: 'procedure',
    title: 'How carrier labels retry',
    body: 'A timeout is retried once with the same idempotency key.',
    audience: { type: 'selected_projects', projects: ['parcel-desk'] },
    source: { type: 'native' },
  } as never);
  if ('error' in proposed) throw new Error(String(proposed.error));
  const published = await publishKnowledge(srv.db, leadId, {
    team: 'harness',
    itemId: proposed.draft.itemId,
    draftVersionId: proposed.draft.versionId,
    expectedCurrentVersionId: proposed.draft.expectedCurrentVersionId,
  });
  if ('error' in published) throw new Error(String(published.error));
});

afterAll(async () => {
  await srv?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const WORK = '/app/teams/harness/projects/parcel-desk/work';

describe('the Parcel Desk fix changes hands', () => {
  let workId = '';
  let key = '';
  let assignmentSession = '';
  let claudeRun = '';
  let handoffSession = '';
  let handoffId = '';
  const url = () => `${WORK}/${key}`;

  beforeAll(async () => {
    const created = okResult(
      await createWork(
        srv.db,
        lead,
        {
          request_id: randomUUID(),
          project: 'parcel-desk',
          contract: {
            title: 'Retry the carrier label on timeout',
            goal: 'A label request that times out is retried once with the same idempotency key, then reported.',
            artifact_kind: 'code',
            scope: { paths: ['src/carrier.mjs', 'test/carrier.test.mjs'] },
            context_refs: [{ kind: 'knowledge', key: 'carrier-rules' }, { kind: 'policy' }],
          },
          criteria: [
            {
              id: 'carrier-tests',
              text: 'The carrier-tests workflow passes on the delivered commit.',
              evidence_kinds: ['provider_observation'],
              verification_rule: { mode: 'all', selectors: [{ source: 'provider_observation', provider: 'github', subject: 'carrier-tests' }] },
            },
            { id: 'agent-report', text: 'The agent reports the retry test it ran.', evidence_kinds: ['agent_report'] },
            { id: 'review', text: 'A person reads the retry change.', evidence_kinds: ['human_check'] },
          ],
          owner: 'lead',
          acceptor: 'bob',
        } as never,
        { teamId },
      ),
    );
    workId = created.work_id;
    key = created.key;
    await step(workId, 'transition', { to: 'ready' });
  });

  it('starts with what an agent starts from, the same revision, rules and Knowledge get_work_context serves, and records no agent read', async () => {
    const before = await counted();
    const html = await page(url(), leadCookie);
    const start = card(html, 'start-here');
    expect(start).toContain('Agent context');
    expect(start).not.toContain('Start here');
    expect(start).toContain('aria-label="About Agent context"');
    expect(start).toContain('aria-label="About Next step"');
    expect(start).toContain('An assignment goes to one agent by name.');
    expect(start).not.toContain('class="card-note"');
    expect(start).toContain('Opening this page does not count as an agent read.');
    expect(start).toContain('A label request that times out is retried once');
    expect(start).toContain('Revision 1 · delivers code · risk medium');
    expect(start).toContain('<li>src/carrier.mjs</li>');
    expect(start).toContain('<li>test/carrier.test.mjs</li>');
    expect(start).toContain('Workspace rules version 1');
    expect(start).toContain('carrier-rules');
    for (const id of ['carrier-tests', 'agent-report', 'review']) expect(start).toContain(`<span class="mono">${id}</span>`);
    // Nobody is on it, and a member may assign: the link is the Assign card.
    expect(start).toContain('No agent assigned.');
    expect(start).toContain('href="#assign-card"');
    expect(start).toContain('get_work_context');
    expect(start).toContain(workId);
    // A page load is a person reading, never an agent's package read.
    expect(await counted()).toEqual(before);

    // The agent's own package: the same revision, the same paths, the same
    // required criteria, the same policy hash and the same Knowledge version.
    const pkg = await ok('get_work_context', { work_id: workId }, claudeMac.token);
    expect(pkg.spec_revision).toBe(1);
    expect(pkg.content.contract.scope.paths).toEqual(['src/carrier.mjs', 'test/carrier.test.mjs']);
    const required = (pkg.content.criteria.items as { id: string; required: boolean }[]).filter((c) => c.required).map((c) => c.id);
    expect(required).toEqual(['carrier-tests', 'agent-report', 'review']);
    expect(start).toContain(String(pkg.manifest.policy.hash).slice(0, 12));
    expect(pkg.manifest.knowledge_version_ids).toHaveLength(1);
    expect(start).toContain(`current version ${String(pkg.manifest.knowledge_version_ids[0]).slice(0, 8)}`);
    // The agent's read is the one that is recorded.
    expect((await counted()).contextReads).toBe(before.contextReads + 1);
  });

  it('says first what stops the work, and who can clear it', async () => {
    await step(workId, 'set_blocker', {
      kind: 'access',
      reason: 'No sandbox carrier credentials yet.',
      next_action: 'Ask the platform team for a sandbox key.',
      owner: 'dave',
    });
    const start = card(await page(url(), bobCookie), 'start-here');
    expect(start).toContain('Blocked');
    expect(start).not.toContain('aria-label="About Next step"');
    expect(start).toContain('Blocked by access: No sandbox carrier credentials yet. Next: Ask the platform team for a sandbox key.');
    expect(start).toContain('Resolution · dave');
    const detail = okResult(await getWork(srv.db, lead, workId, { view: 'detail', sections: ['blockers'] })) as any;
    const blocker = (detail.sections.blockers.items as { id: string; resolved_at: string | null }[]).find((b) => !b.resolved_at)!;
    await step(workId, 'resolve_blocker', { blocker_id: blocker.id, reason: 'The platform team issued a sandbox key.' });
    const cleared = card(await page(url(), bobCookie), 'start-here');
    expect(cleared).toContain('Agent context');
    expect(cleared).not.toContain('Resolution ·');
  });

  it('labels what the connection record says apart from what the client reported', async () => {
    const assigned = await step(workId, 'assign', { to_agent: 'claude-mac', expected_spec_revision: 1 }, claudeMac.installationId);
    assignmentSession = String(assigned.session_id);
    let start = card(await page(url(), leadCookie), 'start-here');
    expect(start).toContain('Sent to claude-mac, not accepted yet.');
    expect(start).toContain('Connection record:');
    expect(start).toContain('No local hook setup is recorded.');
    expect(start).toContain('<span class="muted">STMA:</span> No live run of it is linked to this work.');
    // Connected with stma connect, which is what the record can say and no more.
    await srv.db
      .update(agentInstallations)
      .set({ capabilities: [TERMINAL_CONNECT_CAPABILITY] })
      .where(eq(agentInstallations.id, claudeMac.installationId));
    await ok('update_handoff', { session_id: assignmentSession, action: 'accept' }, claudeMac.token);
    const started = await ok(
      'start_run',
      { team: 'harness', project: 'parcel-desk', work_id: workId, expected_spec_revision: 1, checkpoint: checkpoint('start', BASE) },
      claudeMac.token,
    );
    claudeRun = String(started.runId);
    await ok('update_handoff', { session_id: assignmentSession, action: 'resume', run_id: claudeRun }, claudeMac.token);
    start = card(await page(url(), leadCookie), 'start-here');
    expect(start).toContain('Connected with stma connect');
    expect(start).toContain('STMA has not verified that they are loaded, trusted or executed.');
    expect(start).toContain('Reported by the client');
    expect(start).toContain(`its newest checkout report is start at commit ${BASE.slice(0, 12)}, clean`);
    expect(start).toContain('claude-mac has a run linked to this work');
    // A record is never called "running": nothing STMA observed would justify the word.
    expect(start).not.toMatch(/\brunning\b/i);
  });

  it('names the pass on commit A beside the criterion and leaves it open on commit B until the provider reports B', async () => {
    await submit(claudeMac.token, workId, A, claudeRun);
    await reportPass(claudeMac.token, workId);
    await observe(A, 'success');
    let html = await page(url(), bobCookie);
    expect(criterionRow(html, 'carrier-tests')).toContain('Passes');
    expect(criterionRow(html, 'carrier-tests')).toContain(`About delivery 1 at commit <span class="mono">${A.slice(0, 12)}</span>.`);
    expect(criterionRow(html, 'carrier-tests')).toContain('<span class="muted">Provider:</span> github check "carrier-tests"');
    expect(criterionRow(html, 'agent-report')).toContain('<span class="muted">Agent:</span> an agent report');
    expect(criterionRow(html, 'review')).toContain('<span class="muted">Person:</span> a human check at the decision');
    // STMA's own reading of why is a fourth word, tagged apart.
    expect(criterionRow(html, 'review')).toContain('STMA: Nothing has been reported for it.');

    // The fix moves on: delivery 2 at commit B. Nothing about A counts for B.
    await submit(claudeMac.token, workId, B, claudeRun);
    html = await page(url(), bobCookie);
    const ci = criterionRow(html, 'carrier-tests');
    expect(ci).toContain('Unknown');
    expect(ci).toContain(
      `GitHub observation of carrier-tests: the last passing result was on commit ${A.slice(0, 12)} (delivery 1). No result is recorded for commit ${B.slice(0, 12)} (delivery 2).`,
    );
    expect(ci).toContain('Waiting for GitHub to report carrier-tests on the delivered commit.');
    expect(ci).toContain('Who: CI on GitHub.');
    const agent = criterionRow(html, 'agent-report');
    expect(agent).toContain(`The agent's report: the last passing result was on commit ${A.slice(0, 12)} (delivery 1). No result is recorded for commit ${B.slice(0, 12)} (delivery 2).`);
    expect(agent).toContain('Who: claude-mac.');
    // The criterion stays open: readiness counts nothing from A.
    const seen = okResult(await readEvidence(srv.db, humanPrincipal(await userId('bob')), workId)) as any;
    const result = (id: string) => (seen.readiness.criteria as { id: string; result: string }[]).find((c) => c.id === id)?.result;
    expect(result('carrier-tests')).toBe('unknown');
    expect(seen.readiness.ready_for_review).toBe(false);
  });

  it('keeps the agent saying its tests passed apart from the provider record the criterion asks for', async () => {
    await reportPass(claudeMac.token, workId);
    const html = await page(url(), bobCookie);
    expect(criterionRow(html, 'agent-report')).toContain('Passes');
    expect(criterionRow(html, 'agent-report')).toContain('<span class="muted">Agent:</span> an agent report');
    const ci = criterionRow(html, 'carrier-tests');
    expect(ci).toContain('Unknown');
    expect(ci).toContain(`No result is recorded for commit ${B.slice(0, 12)} (delivery 2).`);
    const seen = okResult(await readEvidence(srv.db, lead, workId)) as any;
    expect((seen.readiness.criteria as { id: string; result: string }[]).find((c) => c.id === 'carrier-tests')?.result).toBe('unknown');
    expect(seen.readiness.ready_for_review).toBe(false);
  });

  it('links an action only for a viewer who may take it', async () => {
    // A person's check is recorded in the decision: bob may decide, dave may not.
    const bobs = criterionRow(await page(url(), bobCookie), 'review');
    expect(bobs).toContain('Waiting for a person to check it');
    expect(bobs).toContain('Who: bob.');
    expect(bobs).toContain('href="#decision"');
    const daves = criterionRow(await page(url(), daveCookie), 'review');
    expect(daves).toContain('Waiting for a person to check it');
    expect(daves).toContain('Who: bob.');
    expect(daves).not.toContain('href="#decision"');
    // A binding nobody verified is a workspace owner's to fix; only an owner gets the link.
    await srv.db.update(repositoryBindings).set({ verifiedAt: null }).where(eq(repositoryBindings.id, bindingId));
    try {
      const owners = criterionRow(await page(url(), leadCookie), 'carrier-tests');
      expect(owners).toContain('no verified GitHub repository is bound to this project');
      expect(owners).toContain('href="/app/teams/harness/repositories"');
      const members = criterionRow(await page(url(), daveCookie), 'carrier-tests');
      expect(members).toContain('no verified GitHub repository is bound to this project');
      expect(members).toContain('Who: a workspace owner.');
      expect(members).not.toContain('/repositories');
    } finally {
      await srv.db.update(repositoryBindings).set({ verifiedAt: new Date() }).where(eq(repositoryBindings.id, bindingId));
    }
  });

  it('shows the receiver the expected commit, says when it has no checkout report, and quotes the sender\'s first step as data', async () => {
    const handed = await ok(
      'handoff_work',
      {
        request_id: randomUUID(),
        branch: 'fix/carrier-retry',
        summary: 'The retry is in; the label test passes locally. Out of allowance on this machine.',
        next_steps: ['Run npm test -- carrier before you change the retry delay.'],
        reason: 'usage_limit',
        to_agent: 'codex-win',
        run_id: claudeRun,
        checkpoint: checkpoint('delivery', B, true, [{ name: 'carrier retry', state: 'passed' }]),
      },
      claudeMac.token,
    );
    handoffSession = String(handed.sessionId ?? handed.session_id);
    const [row] = await srv.db.select().from(handoffs).where(eq(handoffs.sessionId, handoffSession));
    handoffId = row!.id;
    const threadUrl = `/app/sessions/${handoffSession}`;
    const suggestedUrl = `${url()}?handoff=${handoffId}#suggest-${handoffId}`;
    expect(await page(threadUrl, leadCookie)).toContain(`href="${suggestedUrl}"`);
    const suggested = await page(suggestedUrl, leadCookie);
    const fields = formFields(suggested, `link-${handoffId}`);
    expect(fields).toContainEqual(['record', `handoff:${handoffId}`]);
    const saved = await post(`${srv.url}${url()}/command`, fields, leadCookie);
    expect(saved.status).toBe(303);
    expect(await page(threadUrl, leadCookie)).not.toContain('Review link to');

    const html = await page(url(), leadCookie);
    const view = card(html, 'handover');
    expect(view).toContain('Handoff and continuation');
    const handoff = view.slice(view.indexOf(`id="handover-${handoffId}"`));
    expect(handoff).toContain('to <b>codex-win on win</b>');
    expect(handoff).toContain(`${REPO} at commit <span class="mono">${B.slice(0, 12)}</span>`);
    expect(handoff).toContain('from the delivery checkpoint claude-mac reported');
    expect(handoff).toContain('tests 1 passed, 0 failed, 0 not run, as reported');
    expect(handoff).toContain('No current checkout report from codex-win: STMA has not seen where its checkout is.');
    expect(handoff).toContain('data-outlook="no_report"');
    expect(handoff).toContain('<q>Run npm test -- carrier before you change the retry delay.</q>');
    expect(view).toContain('Code moves through Git.');
    expect(view).toContain('Not carried between machines: uncommitted changes on the other machine; the other client\'s conversation and session files.');
    // The assignment the work started with is listed too, and carries no commit.
    expect(view).toContain('An assignment carries no commit');
  });

  it('predicts a refused resume the way update_handoff refuses it, and the handoff stays accepted', async () => {
    const before = await counted();
    // Opening the page accepts nothing for the agent.
    await page(url(), leadCookie);
    expect((await srv.db.select().from(handoffs).where(eq(handoffs.id, handoffId)))[0]!.state).toBe('offered');
    expect(await counted()).toEqual(before);
    await ok('update_handoff', { session_id: handoffSession, action: 'accept' }, codexWin.token);

    const outlook = async () => {
      const view = card(await page(url(), leadCookie), 'handover');
      return new RegExp(`id="handover-${handoffId}" data-outlook="([a-z_]+)"`).exec(view)?.[1];
    };
    const state = async () => (await srv.db.select().from(handoffs).where(eq(handoffs.id, handoffId)))[0]!.state;

    // On the wrong commit, with no run of it begun at the handed-over one.
    const wrong = await ok(
      'start_run',
      { team: 'harness', project: 'parcel-desk', work_id: workId, expected_spec_revision: 1, checkpoint: checkpoint('start', X) },
      codexWin.token,
    );
    expect(await outlook()).toBe('refused');
    expect(card(await page(url(), leadCookie), 'handover')).toContain(`Its newest report is commit ${X.slice(0, 12)}, not the handed-over ${B.slice(0, 12)}`);
    const refused = await call('update_handoff', { session_id: handoffSession, action: 'resume', repository_identity: REMOTE, commit_sha: X, worktree_clean: true }, codexWin.token);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Resume commit mismatch');
    expect(await state()).toBe('accepted');
    await ok('finish_run', { run_id: wrong.runId, status: 'completed' }, codexWin.token);

    // On the handed-over commit, with uncommitted changes.
    const dirty = await ok(
      'start_run',
      { team: 'harness', project: 'parcel-desk', work_id: workId, expected_spec_revision: 1, checkpoint: checkpoint('start', B, false) },
      codexWin.token,
    );
    expect(await outlook()).toBe('refused');
    expect(card(await page(url(), leadCookie), 'handover')).toContain('Its newest report has uncommitted changes');
    const dirtyResume = await call('update_handoff', { session_id: handoffSession, action: 'resume', repository_identity: REMOTE, commit_sha: B, worktree_clean: false }, codexWin.token);
    expect(dirtyResume.isError).toBe(true);
    expect(dirtyResume.text).toContain('clean checkout');
    expect(await state()).toBe('accepted');
    // In another repository: refused the same way.
    const elsewhere = await call(
      'update_handoff',
      { session_id: handoffSession, action: 'resume', repository_identity: 'https://github.com/acme/other-desk.git', commit_sha: B, worktree_clean: true },
      codexWin.token,
    );
    expect(elsewhere.isError).toBe(true);
    expect(elsewhere.text).toContain('Resume repository mismatch');
    expect(await state()).toBe('accepted');
    await ok('finish_run', { run_id: dirty.runId, status: 'completed' }, codexWin.token);
  });

  it('accepts a resume from a run that began clean at the handed-over commit, as the page said it would', async () => {
    const run = await ok(
      'start_run',
      { team: 'harness', project: 'parcel-desk', work_id: workId, expected_spec_revision: 1, checkpoint: checkpoint('start', B) },
      codexWin.token,
    );
    // It committed on top before it resumed: the checkout moved on to D.
    await ok('update_run', { run_id: run.runId, checkpoint: checkpoint('delivery', D) }, codexWin.token);
    let view = card(await page(url(), leadCookie), 'handover');
    let row = view.slice(view.indexOf(`id="handover-${handoffId}"`));
    expect(row).toContain('data-outlook="accepted_by_start"');
    expect(row).toContain('A resume would pass');
    expect(row).toContain('its run began clean at that commit');
    expect(row).toContain(`codex-win last reported ${REPO} at commit <span class="mono">${D.slice(0, 12)}</span>, clean`);
    const resumed = await ok(
      'update_handoff',
      { session_id: handoffSession, action: 'resume', repository_identity: REMOTE, commit_sha: D, worktree_clean: true, run_id: run.runId },
      codexWin.token,
    );
    expect(resumed.verification?.basis ?? resumed.handoff?.verification?.basis ?? JSON.stringify(resumed)).toContain('receiving_run_start');
    view = card(await page(url(), leadCookie), 'handover');
    row = view.slice(view.indexOf(`id="handover-${handoffId}"`));
    expect(row).toContain('data-outlook="resumed"');
    expect(row).toContain('STMA accepted the resume only on the handed-over repository and commit in a clean checkout.');

    // Codex delivers D. The carrier check passed last on A, never on B.
    await submit(codexWin.token, workId, D, String(run.runId));
    await reportPass(codexWin.token, workId);
    const ci = criterionRow(await page(url(), bobCookie), 'carrier-tests');
    expect(ci).toContain(`the last passing result was on commit ${A.slice(0, 12)} (delivery 1). No result is recorded for commit ${D.slice(0, 12)} (delivery 3).`);
  });

  it('shows the person their own newest run on the work, as get_continuation reads it, and nobody else', async () => {
    const leads = card(await page(url(), leadCookie), 'handover');
    expect(leads).toContain('Your latest run');
    expect(leads).toContain('Your newest run on this work: codex-win on win');
    expect(leads).toContain('get_continuation');
    const bobs = card(await page(url(), bobCookie), 'handover');
    expect(bobs).toContain('Handoff and continuation');
    expect(bobs).not.toContain('Your latest run');
  });

  it('refuses a decision made on the delivery the reviewer opened once a newer one arrived, then decides on the current one', async () => {
    const bobs = await page(url(), bobCookie);
    const opened = withFields(formFields(bobs, 'decision'), {
      decision: 'accept',
      reason: 'Read the retry change.',
      h0_assertion: 'pass',
      h0_note: 'Read src/carrier.mjs at the delivered commit; the retry keeps the idempotency key.',
    });
    // A newer delivery lands while the reviewer reads the old one.
    await submit(codexWin.token, workId, E, undefined);
    const refused = await post(`${srv.url}${url()}/decision`, opened, bobCookie);
    expect(refused.status).toBe(422);
    expect(await srv.db.select().from(workAcceptances).where(eq(workAcceptances.workId, workId))).toHaveLength(0);
    const redrawn = unescapeHtml(await refused.text());
    // Redrawn on the delivery that is current now, with the old pass named and not counted.
    expect(criterionRow(redrawn, 'carrier-tests')).toContain(`No result is recorded for commit ${E.slice(0, 12)} (delivery 4).`);
    expect(criterionRow(redrawn, 'agent-report')).toContain(`the last passing result was on commit ${D.slice(0, 12)} (delivery 3). No result is recorded for commit ${E.slice(0, 12)} (delivery 4).`);
    expect(criterionRow(redrawn, 'review')).toContain(`About delivery 4 at commit <span class="mono">${E.slice(0, 12)}</span>.`);
    // The current delivery passes once its own evidence is in, and then a person decides.
    await reportPass(codexWin.token, workId);
    await observe(E, 'success');
    const fresh = await page(url(), bobCookie);
    expect(criterionRow(fresh, 'carrier-tests')).toContain('Passes');
    expect(criterionRow(fresh, 'carrier-tests')).toContain(`About delivery 4 at commit <span class="mono">${E.slice(0, 12)}</span>.`);
    expect(criterionRow(fresh, 'carrier-tests')).not.toContain('the last passing result');
    const decided = await post(
      `${srv.url}${url()}/decision`,
      withFields(formFields(fresh, 'decision'), {
        decision: 'accept',
        reason: 'Read the retry change.',
        h0_assertion: 'pass',
        h0_note: 'Read src/carrier.mjs at the delivered commit; the retry keeps the idempotency key.',
      }),
      bobCookie,
    );
    expect(decided.status, await decided.clone().text()).toBe(303);
    expect((await work(workId)).state).toBe('accepted');
    const start = card(await page(url(), bobCookie), 'start-here');
    expect(start).toContain('Accepted by a person\'s recorded decision.');
  });

  it("reads with each caller's own access: an agent of another project sees nothing, a stranger gets a 404", async () => {
    const elsewhere = await call('get_work_context', { work_id: workId }, otherAgent.token);
    expect(elsewhere.isError).toBe(true);
    expect(elsewhere.text).toContain('No work with that id is visible');
    expect((await get(url(), eveCookie)).status).toBe(404);
    // A member who is neither owner nor acceptor reads the same Agent context.
    expect(card(await page(url(), daveCookie), 'start-here')).toContain('Agent context');
  });
});

describe('project notes on Agent context', () => {
  it('shows a note as its writer\'s account and reads nothing on anybody\'s behalf', async () => {
    await ok(
      'share_project_note',
      {
        team: 'harness',
        project: 'parcel-desk',
        title: 'Carrier sandbox: decisions',
        body: 'We agreed the retry keeps the idempotency key.',
        request_id: randomUUID(),
      },
      claudeMac.token,
    );
    const created = okResult(
      await createWork(
        srv.db,
        lead,
        {
          request_id: randomUUID(),
          project: 'parcel-desk',
          contract: { title: 'Label the sandbox carrier', goal: 'Name the sandbox carrier in the label.', artifact_kind: 'code' },
          criteria: [{ id: 'named', text: 'The label names the sandbox carrier.' }],
          owner: 'lead',
          acceptor: 'bob',
        } as never,
        { teamId },
      ),
    );
    const before = await counted();
    const start = card(await page(`${WORK}/${created.key}`, daveCookie), 'start-here');
    expect(start).toContain('Carrier sandbox: decisions');
    expect(start).toContain('· lead · claude-mac on mac');
    expect(start).toContain('A note is its writer\'s account of the project, not reviewed and not part of this work\'s contract.');
    expect(start).toContain('list_project_notes');
    // A draft: nothing for an agent yet, said with who completes it.
    expect(start).toContain('The draft is complete.');
    expect(await counted()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Originating run when a handoff carries no checkpoint.
// ---------------------------------------------------------------------------

it('suggests a branchless handoff only after its exact sender run is linked to work', async () => {
  const draft = okResult(await createWork(srv.db, lead, {
    request_id: randomUUID(), project: 'other', contract: { title: 'Review the release notes' },
  }, { teamId }));
  const run = await ok('start_run', { team: 'harness', project: 'other', task: 'Review the release notes' }, otherAgent.token);
  const sent = await ok('handoff_work', {
    request_id: randomUUID(), run_id: run.runId, summary: 'The release notes are ready to review.',
    next_steps: ['Read the notes and check the examples.'],
  }, otherAgent.token);
  const thread = `/app/sessions/${sent.sessionId ?? sent.session_id}`;
  expect(await page(thread, leadCookie)).not.toContain('Review link to');
  await step(draft.work_id, 'link', { kind: 'run', target_id: run.runId });
  expect(await page(thread, leadCookie)).toContain(`Review link to ${draft.key}`);
});

// ---------------------------------------------------------------------------
// The words, as tables.
// ---------------------------------------------------------------------------

const ctx = (over: Partial<ActionContext> = {}): ActionContext => ({
  actions: [],
  mayDecide: false,
  workspaceOwner: false,
  acceptor: 'bob',
  agents: [],
  teamSlug: 'harness',
  ...over,
});

describe('the resume outlook, the same comparison update_handoff makes', () => {
  const checkpointAt = { repositoryIdentity: REPO, commitSha: B };
  const report = (over: Partial<{ repositoryIdentity: string; commitSha: string; worktreeClean: boolean }> = {}) => ({
    repositoryIdentity: REMOTE,
    commitSha: B,
    worktreeClean: true,
    ...over,
  });
  it.each([
    ['no commit was handed over', { checkpoint: null, report: report(), starts: [], liveRuns: 1 }, 'no_checkpoint'],
    ['no checkout report', { checkpoint: checkpointAt, report: null, starts: [], liveRuns: 0 }, 'no_report'],
    ['exactly the handed-over commit, clean', { checkpoint: checkpointAt, report: report(), starts: [], liveRuns: 1 }, 'accepted_now'],
    ['clean checkout with an input check outstanding', { checkpoint: checkpointAt, inputMode: 'strict', report: report(), starts: [], liveRuns: 1 }, 'inputs_pending'],
    ['matching start with an input check outstanding', { checkpoint: checkpointAt, inputMode: 'strict', report: report({ commitSha: D }), starts: [{ runId: 'r', ...report() }], liveRuns: 1 }, 'inputs_pending'],
    ['another repository', { checkpoint: checkpointAt, report: report({ repositoryIdentity: 'github.com/acme/other' }), starts: [], liveRuns: 1 }, 'refused'],
    ['uncommitted changes', { checkpoint: checkpointAt, report: report({ worktreeClean: false }), starts: [], liveRuns: 1 }, 'refused'],
    ['moved on, no run began there', { checkpoint: checkpointAt, report: report({ commitSha: D }), starts: [{ runId: 'r', repositoryIdentity: REPO, commitSha: X, worktreeClean: true }], liveRuns: 1 }, 'refused'],
    ['moved on, the run began there clean', { checkpoint: checkpointAt, report: report({ commitSha: D }), starts: [{ runId: 'r', repositoryIdentity: REPO, commitSha: B, worktreeClean: true }], liveRuns: 1 }, 'accepted_by_start'],
    ['moved on, the run began there dirty', { checkpoint: checkpointAt, report: report({ commitSha: D }), starts: [{ runId: 'r', repositoryIdentity: REPO, commitSha: B, worktreeClean: false }], liveRuns: 1 }, 'refused'],
    ['resumed before, needing attention since, its commit moved on with no run there', { checkpoint: checkpointAt, report: report({ commitSha: D, worktreeClean: false }), starts: [], liveRuns: 0, resumedBefore: true }, 'resumed_before'],
  ] as const)('%s', (_name, input, state) => {
    expect(resumeOutlook(input as never).state).toBe(state);
  });
  it('names the run to send when several are live', () => {
    const several = resumeOutlook({
      checkpoint: checkpointAt,
      report: report({ commitSha: D }),
      starts: [{ runId: 'r1', repositoryIdentity: REPO, commitSha: B, worktreeClean: true }],
      liveRuns: 2,
    });
    expect(several.state).toBe('accepted_by_start');
    expect(several.text).toContain('a resume naming that run (run_id)');
  });
});

describe('an earlier pass beside the current delivery', () => {
  const pass = { label: 'GitHub observation of ci', sequence: 1, commit: 'aaaaaaaaaaaa', at: new Date().toISOString() };
  const now = { sequence: 2, commit: 'bbbbbbbbbbbb' };
  it.each([
    [{ result: 'unknown', reason: 'not_observed' }, 'No result is recorded for commit bbbbbbbbbbbb (delivery 2).'],
    [{ result: 'unknown', reason: 'no_evidence' }, 'No result is recorded for commit bbbbbbbbbbbb (delivery 2).'],
    [{ result: 'fail', reason: null }, 'It fails on commit bbbbbbbbbbbb (delivery 2).'],
    [{ result: 'stale', reason: 'older_than_max_age' }, 'is older than the rule allows'],
    [{ result: 'inconclusive', reason: 'conflicting_observations' }, 'is inconclusive'],
  ] as const)('%o', (outcome, expected) => {
    const sentence = earlierPassSentence(pass, now, outcome as never);
    expect(sentence).toContain('the last passing result was on commit aaaaaaaaaaaa (delivery 1).');
    expect(sentence).toContain(expected);
    expect(sentence).not.toContain('\u2014');
  });
  it('reads a delivery with no commit by its number', () => {
    expect(earlierPassSentence({ ...pass, commit: null }, { sequence: 2, commit: null }, { result: 'unknown', reason: 'no_evidence' })).toContain(
      'the last passing result was on delivery 1. No result is recorded for delivery 2.',
    );
  });
});

describe('the next step of a criterion, limited by what the viewer may do', () => {
  const selector = (over: Record<string, unknown>) => ({ evidence_ids: [], observation_ids: [], reason: null, ...over }) as never;
  it('sends the decision link only to somebody who may decide', () => {
    const outcome = { result: 'unknown', reasons: ['no_evidence'], selectors: [selector({ source: 'human_check', result: 'unknown', reason: 'no_evidence' })] } as never;
    expect(criterionNext(outcome, ctx({ mayDecide: true }))?.href).toBe('#decision');
    expect(criterionNext(outcome, ctx({ mayDecide: false }))?.href).toBeNull();
    expect(criterionNext(outcome, ctx())?.who).toBe('bob');
  });
  it('offers the assign card for a missing delivery only when nobody is on it and the viewer may assign', () => {
    const outcome = { result: 'unknown', reasons: ['no_delivery'], selectors: [] } as never;
    expect(criterionNext(outcome, ctx({ actions: ['assign'] }))?.href).toBe('#assign-card');
    expect(criterionNext(outcome, ctx({ actions: ['assign'], agents: ['codex-win'] }))?.href).toBeNull();
    expect(criterionNext(outcome, ctx())?.href).toBeNull();
  });
  it('gives the repository link to a workspace owner only', () => {
    const outcome = {
      result: 'unknown',
      reasons: ['no_verified_binding'],
      selectors: [selector({ source: 'provider_observation', provider: 'github', subject: 'ci', result: 'unavailable', reason: 'no_verified_binding' })],
    } as never;
    expect(criterionNext(outcome, ctx({ workspaceOwner: true }))?.href).toBe('/app/teams/harness/repositories');
    expect(criterionNext(outcome, ctx())?.href).toBeNull();
  });
  it('never asks a person to record an agent\'s evidence', () => {
    const outcome = { result: 'unknown', reasons: ['no_evidence'], selectors: [selector({ source: 'agent_report', result: 'unknown', reason: 'no_evidence' })] } as never;
    const step = criterionNext(outcome, ctx({ agents: ['codex-win'], mayDecide: true, actions: ['decision', 'assign'] }))!;
    expect(step.text).toContain('People do not record an agent\'s evidence.');
    expect(step.who).toBe('codex-win');
    expect(step.href).toBeNull();
  });
  it('says nothing for a pass', () => {
    expect(criterionNext({ result: 'pass', reasons: [], selectors: [] } as never, ctx())).toBeNull();
  });
});

describe('the first step', () => {
  const base = (over: Partial<FirstStepInput> = {}): FirstStepInput => ({
    state: 'ready',
    archived: false,
    missingForReady: [],
    blockers: [],
    unmet: [],
    owner: 'lead',
    acceptor: 'bob',
    needsDecision: false,
    currentDecision: null,
    runs: [],
    offers: [],
    ctx: ctx(),
    ...over,
  });
  it.each([
    ['archived', base({ archived: true }), 'Archived and read-only'],
    ['cancelled', base({ state: 'cancelled' }), 'Cancelled.'],
    ['accepted', base({ state: 'accepted' }), 'Accepted by a person\'s recorded decision'],
    ['blocked', base({ blockers: [{ kind: 'access', reason: 'No key.', owner: 'dave', nextAction: 'Ask ops.', derived: false }] }), 'Blocked by access: No key. Next: Ask ops.'],
    ['waits on a dependency', base({ unmet: [{ key: 'WORK-3', why: 'not accepted yet' }] }), 'Waits on WORK-3 (not accepted yet).'],
    ['an incomplete draft', base({ state: 'draft', missingForReady: ['acceptor'] }), 'Missing before it can be ready: acceptor.'],
    ['a complete draft', base({ state: 'draft' }), 'The draft is complete.'],
    ['a decision due', base({ state: 'in_review', needsDecision: true }), 'A delivery waits for a decision.'],
    ['changes requested', base({ state: 'in_progress', currentDecision: { decision: 'request_changes', sequence: 2, criteria: ['ci'] } }), 'Changes were requested on delivery 2 (not met: ci).'],
    ['a linked run', base({ state: 'in_progress', runs: [{ agent: 'codex-win', status: 'active' }] }), 'codex-win has a run linked to this work (it reported active).'],
    ['sent, not accepted', base({ offers: [{ kind: 'assignment', state: 'offered', agent: 'codex-win', person: 'lead' }] }), 'Sent to codex-win, not accepted yet.'],
    ['accepted, not begun', base({ offers: [{ kind: 'handoff', state: 'accepted', agent: 'codex-win', person: null }] }), 'codex-win accepted it.'],
    ['needs attention', base({ offers: [{ kind: 'handoff', state: 'needs_attention', agent: 'codex-win', person: null }] }), 'codex-win marked it as needing attention'],
    ['nobody on it', base(), 'No agent assigned.'],
  ] as const)('%s', (_name, input, expected) => {
    const step = firstStep(input);
    expect(step.text).toContain(expected);
    expect(step.text).not.toContain('\u2014');
    expect(step.text).not.toMatch(/\brunning\b/i);
  });
  it('links only what the viewer may do', () => {
    expect(firstStep(base({ ctx: ctx({ actions: ['assign'] }) })).href).toBe('#assign-card');
    expect(firstStep(base()).href).toBeNull();
    expect(firstStep(base({ state: 'draft', ctx: ctx({ actions: ['transition:ready'] }) })).href).toBe('#to-ready');
    expect(firstStep(base({ state: 'in_review', needsDecision: true, ctx: ctx({ mayDecide: true }) })).href).toBe('#decision');
    expect(firstStep(base({ state: 'in_review', needsDecision: true })).href).toBe('#delivery-review');
  });
  it('reads at most a bounded number of earlier deliveries', () => {
    expect(EARLIER_DELIVERIES_READ).toBeGreaterThan(0);
    expect(EARLIER_DELIVERIES_READ).toBeLessThanOrEqual(10);
  });
});
