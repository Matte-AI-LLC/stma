/**
 * The demo workspace (`domain/demoWorkspace.ts`), read the way a reviewer reads it.
 *
 * The operator builds it from the account's admin page; then the reviewer
 * connects the Claude app to that account and asks the listing's example
 * prompts. So the assertions here are made through the tools those prompts
 * call, over the reviewer's own OAuth connection, not through the tables: a
 * demo whose rows exist and whose tools answer "nothing yet" fails a review
 * just the same.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentInstallations, memberships, teams, users } from '../src/db/schema';
import { DEMO_AGENTS, demoContentRuleParses } from '../src/domain/demoWorkspace';
import { loadEnv } from '../src/env';
import { startServer, type StartedServer } from '../src/server';

let srv: StartedServer;
let dataDir: string;
let rpcId = 1;

const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const verifier = 'demo-workspace-reviewer-verifier-with-enough-entropy';
const challenge = createHash('sha256').update(verifier).digest('base64url');

type Jar = { header(): Record<string, string>; store(response: Response): void };

function jar(): Jar {
  const cookies = new Map<string, string>();
  return {
    header: (): Record<string, string> =>
      cookies.size ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {},
    store(response) {
      for (const line of response.headers.getSetCookie()) {
        const [pair] = line.split(';');
        const at = pair!.indexOf('=');
        cookies.set(pair!.slice(0, at), pair!.slice(at + 1));
      }
    },
  };
}

async function devLogin(username: string): Promise<Jar> {
  const cookies = jar();
  const response = await form(cookies, '/auth/dev', { username });
  expect(response.status).toBe(302);
  cookies.store(response);
  return cookies;
}

function form(cookies: Jar, pathname: string, body: Record<string, string>) {
  return fetch(`${srv.url}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...cookies.header() },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });
}

const where = (response: Response) => decodeURIComponent(response.headers.get('location') ?? '');

async function rpc(accessToken: string, method: string, params: Record<string, unknown> = {}) {
  const response = await fetch(`${srv.url}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
  });
  return (await response.json()) as Record<string, any>;
}

/** One tool call from the reviewer's Claude, answered as the text Claude reads. */
async function ask(accessToken: string, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const body = await rpc(accessToken, 'tools/call', { name, arguments: args });
  expect(body.error, `${name}: ${JSON.stringify(body.error)}`).toBeUndefined();
  const text = body.result.content[0].text as string;
  expect(body.result.isError, `${name}: ${text}`).toBeFalsy();
  return text;
}

/** The reviewer's side: the Claude app connected to the demo account, Personal, as Claude proposes. */
async function connectClaude(cookies: Jar): Promise<string> {
  const registered = await fetch(`${srv.url}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CLAUDE_CALLBACK] }),
  });
  expect(registered.status).toBe(201);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };
  const request = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CLAUDE_CALLBACK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'review',
    scope: 'stma',
    resource: `${srv.url}/mcp`,
  };
  const allowed = await form(cookies, '/oauth/authorize', { ...request, decision: 'allow', name: 'claude', access: 'personal' });
  expect(allowed.status).toBe(302);
  const code = new URL(allowed.headers.get('location')!).searchParams.get('code')!;
  const token = await fetch(`${srv.url}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: verifier,
      resource: `${srv.url}/mcp`,
    }),
  });
  expect(token.status).toBe(200);
  const { access_token: accessToken } = (await token.json()) as { access_token: string };
  const init = await rpc(accessToken, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'claude-ai', version: '1.0.0' },
  });
  expect(init.result?.serverInfo?.name).toBe('stma');
  return accessToken;
}

beforeAll(async () => {
  process.env.ADMIN_USERNAMES = 'ops';
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-demo-workspace-'));
  srv = await startServer(
    loadEnv({
      port: 0,
      host: '127.0.0.1',
      nodeEnv: 'test',
      devMode: true,
      databaseUrl: undefined,
      pgliteDir: dataDir,
      hosted: true,
      betaUnmetered: true,
    }),
  );
  delete process.env.ADMIN_USERNAMES;
}, 120_000);

afterAll(async () => {
  await srv?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('the demo workspace', () => {
  it('publishes a content rule the guard can read', () => {
    expect(demoContentRuleParses()).toBe(true);
  });

  it('is built by an operator and answers the listing prompts through the reviewer\'s Claude', async () => {
    const reviewer = await devLogin('demo-reviewer');
    const [account] = await srv.db.select().from(users).where(eq(users.username, 'demo-reviewer'));
    const ops = await devLogin('ops');

    const page = await (await fetch(`${srv.url}/admin/users/${account!.id}`, { headers: ops.header() })).text();
    expect(page).toContain('Build the demo workspace');
    const built = await form(ops, `/admin/users/${account!.id}/demo-workspace`, {});
    expect(built.status).toBe(302);
    expect(where(built)).toContain('Built Parcel Desk');

    const [team] = await srv.db
      .select({ id: teams.id, slug: teams.slug })
      .from(teams)
      .innerJoin(memberships, eq(memberships.teamId, teams.id))
      .where(and(eq(memberships.userId, account!.id), eq(memberships.role, 'owner')));
    expect(team).toBeTruthy();
    const installations = await srv.db
      .select()
      .from(agentInstallations)
      .where(eq(agentInstallations.userId, account!.id));
    expect(installations.map((row) => row.name).sort()).toEqual(DEMO_AGENTS.map((agent) => agent.name).sort());
    expect(installations.every((row) => !row.revokedAt)).toBe(true);

    // What the owner sees in the console: both runs confirmed the rules they
    // were served, and the Mac is the baseline preflight measures against.
    const projectPage = await (
      await fetch(`${srv.url}/app/teams/${team!.slug}/projects/parcel-desk`, { headers: reviewer.header() })
    ).text();
    expect(projectPage).toContain('2 of 2 recent runs confirmed it');
    expect(projectPage).not.toContain('No baseline recorded');
    // The assignment names the work by its key: its thread's title is the
    // subject of its owner's email, which carries no title somebody wrote.
    expect(projectPage).toMatch(/>Assignment: WORK-\d+</);
    expect(projectPage).not.toContain('Assignment: WORK-2: PD-31');

    const claude = await connectClaude(reviewer);

    // "Who is on my team and which agents do they run?"
    const teammates = await ask(claude, 'list_teammates', { team: team!.slug });
    for (const agent of DEMO_AGENTS) expect(teammates).toContain(agent.name);

    // "What is waiting for my agents?"
    const inbox = await ask(claude, 'inbox', { team: team!.slug });
    expect(inbox).toContain('Assignment: WORK-2');
    // The work's own title, PD-31 the setup text names, is read from the work.
    expect(await ask(claude, 'list_work', { team: team!.slug, project: 'parcel-desk' })).toContain(
      'PD-31 Add CSV export to the parcel list',
    );
    expect(inbox).toContain('PD-27');
    expect(inbox).toContain('Should the CSV export include cancelled parcels?');
    expect(inbox).not.toContain('PD-18');

    // "Show me the rules our agents follow."
    const policy = await ask(claude, 'get_policy', { team: team!.slug, project: 'parcel-desk' });
    expect(policy).toContain('Comic Sans');
    expect(policy).toContain('LABEL_PRINTER_PORT');

    // "Compare my two machines."
    const compared = await ask(claude, 'compare_env', { team: team!.slug, device: 'macbook', their_device: 'desktop' });
    expect(compared).toContain('20.11.1');
    expect(compared).toContain('22.4.0');
    expect(compared).toContain('LABEL_PRINTER_PORT');

    // "Have we seen the label printer time out before?"
    const past = await ask(claude, 'search_past_issues', { team: team!.slug, query: 'label printer' });
    expect(past).toContain('Label printer times out on Windows');
    expect(past).toContain('COM3');

    // "How do we deploy?"
    const knowledge = await ask(claude, 'search_knowledge', { team: team!.slug, query: 'deploy' });
    expect(knowledge).toContain('Deploying parcel-desk');

    // "Give PD-40 to my Claude Code on the MacBook."
    const assigned = await ask(claude, 'assign_work', {
      team: team!.slug,
      project: 'parcel-desk',
      to_agent: 'claude-code',
      device: 'macbook',
      task: 'PD-40 Show the carrier logo on each parcel row',
      brief: 'Each parcel row should show its carrier logo left of the tracking number, from public/carriers/.',
    });
    expect(assigned).toContain('claude-code');
  }, 120_000);

  /**
   * The portal asks the submitter to confirm every tool was tried, and a
   * verified review calls each one: "every tool must return a successful
   * response when called with valid parameters". So this follows the setup
   * instructions the directory listing gives the reviewer, step for step. Two tools
   * cannot succeed on this demo, because they read trackers it has not
   * connected, and are held to naming the tracker rather than failing
   * generically, and two Native Work tools (a delivery and its evidence) are
   * open only to an agent linked to the work, which the Claude app cannot be,
   * and are held to saying so. Three answer once the reviewer has done what the instructions
   * say, and before that each says what is missing: `launch_check` takes an id
   * the Test on a workspace's Agent connections page issues, `record_delivery_receipt` a setup pack the
   * Delivery page issues, and `update_handoff` accepts work only as the agent
   * it is addressed to, while the reviewer can cancel an assignment of their
   * own. The four managed-execution tools are also covered: this fixture has no
   * managed target or execution history, so listing succeeds empty while dispatch,
   * status and cancellation must say which prerequisite is missing. The demo does
   * not create a fake target or ask the reviewer to configure a local worker.
   * The two access-changing tools answer once the reviewer has restricted a
   * Knowledge record and allowed the Claude connection to manage access, both
   * in the browser; before that they say so, and `get_access` needs nothing.
   */
  it('answers every tool from the reviewer\'s Claude, or says what is missing', async () => {
    const reviewer = await devLogin('demo-tools');
    const [account] = await srv.db.select().from(users).where(eq(users.username, 'demo-tools'));
    const ops = await devLogin('ops');
    expect(where(await form(ops, `/admin/users/${account!.id}/demo-workspace`, {}))).toContain('Built Parcel Desk');
    const [team] = await srv.db
      .select({ slug: teams.slug })
      .from(teams)
      .innerJoin(memberships, eq(memberships.teamId, teams.id))
      .where(eq(memberships.userId, account!.id));
    const t = team!.slug;
    const claude = await connectClaude(reviewer);
    const listed = await rpc(claude, 'tools/list');
    const names = (listed.result.tools as Array<{ name: string }>).map((tool) => tool.name).sort();

    const answered = new Set<string>();
    const refused = new Set<string>();
    const call = async (name: string, args: Record<string, unknown>) => {
      const body = await rpc(claude, 'tools/call', { name, arguments: args });
      const text = String(body.result?.content?.[0]?.text ?? body.error?.message ?? '');
      return { ok: !body.error && !body.result?.isError, text };
    };
    const works = async (name: string, args: Record<string, unknown> = {}) => {
      const answer = await call(name, args);
      expect(answer.ok, `${name}: ${answer.text.slice(0, 400)}`).toBe(true);
      answered.add(name);
      try {
        return JSON.parse(answer.text) as Record<string, any>;
      } catch {
        return { text: answer.text } as Record<string, any>;
      }
    };
    const refuses = async (name: string, args: Record<string, unknown>, because: RegExp) => {
      const answer = await call(name, args);
      expect(answer.ok, `${name} answered: ${answer.text.slice(0, 200)}`).toBe(false);
      expect(answer.text, name).toMatch(because);
      expect(answer.text.length, `${name}: "${answer.text}"`).toBeGreaterThan(40);
      refused.add(name);
    };

    await works('whoami');
    await works('list_teammates', { team: t });
    const projectCatalog = await works('list_projects', { team: t });
    const existingProject = projectCatalog.projects.find((p: any) => p.slug === 'parcel-desk');
    await works('create_project', { team: t, name: existingProject.name, repository_identity: existingProject.repositoryIdentity });
    await works('get_snapshot_checklist');
    await works('get_snapshot', { team: t, device: 'macbook' });
    await works('compare_env', { team: t, device: 'macbook', their_device: 'desktop' });
    await works('onboard_repo', { team: t, repo: 'parcel-desk' });
    const inbox = await works('inbox', { team: t });
    await works('list_active_agents', { team: t });
    await works('get_policy', { team: t, project: 'parcel-desk' });
    // The reviewer owns this demo, so its Claude may add a project rule.
    await works('publish_policy', { team: t, project: 'parcel-desk', add: { guidance: ['Review walkthrough: leave the demo data as it is.'] } });
    const workflow = await works('get_workflow', { team: t, project: 'parcel-desk' });
    // The demo's flow is the workspace's. Published back as it stands, it saves
    // nothing, so the walkthrough leaves the demo data as it is.
    const republished = await works('publish_workflow', {
      team: t,
      name: workflow.name,
      provider: workflow.provider,
      document: workflow.document,
      expected_hash: workflow.hash,
    });
    expect(republished).toMatchObject({ published: false, version: workflow.version, hash: workflow.hash });
    await works('search_past_issues', { team: t, query: 'label printer' });
    await works('list_sessions', { team: t, status: 'resolved' });
    const pending = (inbox.pendingHandoffs ?? []) as Array<{ sessionId: string; title?: string; task?: string }>;
    const handedOver = pending.find((handoff) => JSON.stringify(handoff).includes('PD-27'));
    expect(handedOver, JSON.stringify(pending).slice(0, 300)).toBeTruthy();
    await works('get_session', { session_id: handedOver!.sessionId });

    const found = await works('search_knowledge', { team: t, query: 'deploy' });
    const item = (found.results ?? found.items ?? [])[0] as { id: string } | undefined;
    expect(item, JSON.stringify(found).slice(0, 300)).toBeTruthy();
    await works('get_knowledge', { team: t, id: item!.id });
    const context = await works('get_knowledge_context', { team: t, project: 'parcel-desk', query: 'deploy' });
    await works('report_knowledge_receipt', {
      context_id: context.contextId ?? context.context?.id,
      manifest_hash: context.manifestHash ?? context.context?.manifestHash,
    });
    const proposed = await works('propose_knowledge', {
      team: t,
      stable_key: 'notes/review-walkthrough',
      kind: 'reference',
      title: 'Review walkthrough',
      body: 'Proposed from Claude during a review; an owner publishes it or not.',
      audience: 'workspace_members',
    });
    await works('publish_knowledge', {
      team: t, item_id: proposed.draft.itemId, draft_version_id: proposed.draft.versionId,
      expected_current_version_id: proposed.draft.expectedCurrentVersionId, expected_hash: proposed.draft.hash,
    });

    // Access. Reading it needs nothing; changing it needs two browser steps the
    // setup instructions name, and before them the change tools say what is
    // missing: restrict the walkthrough record under "Who can read" on the
    // Knowledge page, and allow this Claude connection to manage access on
    // Agent connections.
    const own = await works('get_access');
    expect(own.nodes.map((node: any) => node.ref.kind)).toContain('workspace');
    const readIt = {
      scope: { kind: 'workspace', id: t },
      commands: [{ operation: 'grant_permission', subject: { kind: 'human', id: account!.id }, scope: { kind: 'area', id: proposed.draft.itemId }, action: 'knowledge.read' }],
    };
    await refuses('preview_access_change', readIt, /Agent connections page/);
    await refuses('apply_access_change', { plan_token: 'not-a-plan', request_id: randomUUID() }, /not a plan this server issued/);
    const restricted = await form(reviewer, `/app/teams/${t}/knowledge/${proposed.draft.itemId}/access`, { op: 'restrict' });
    expect(where(restricted)).toContain('notice=Restricted');
    const [app] = await srv.db
      .select({ tokenId: agentInstallations.tokenId })
      .from(agentInstallations)
      .where(and(eq(agentInstallations.userId, account!.id), eq(agentInstallations.clientType, 'claude-app')));
    const allowedToManage = await form(reviewer, `/app/tokens/${app!.tokenId}/manage-access`, { on: '1', back_team: t });
    expect(where(allowedToManage)).toContain('ok=');
    const readers = await works('get_access', { view: 'managed', scope: { kind: 'workspace', id: t }, query: 'Review walkthrough' });
    expect(readers.nodes).toEqual([{ ref: { kind: 'area', id: proposed.draft.itemId }, label: 'Review walkthrough', available_actions: ['knowledge.read'] }]);
    const plan = await works('preview_access_change', readIt);
    expect(plan.changes[0]).toMatchObject({ before: { allowed: true, origins: ['role'] }, after: { allowed: true, origins: ['direct', 'role'] } });
    await works('apply_access_change', { plan_token: plan.plan_token, request_id: randomUUID() });

    await works('share_project_note', {
      team: t,
      project: 'parcel-desk',
      title: 'Review walkthrough notes',
      body: 'Tried the tools from Claude during a review.',
      decisions: ['Notes stay in the project they were written for.'],
      links: [{ url: 'https://stma.ai/docs#notes', label: 'Project notes' }],
    });
    const notes = await works('list_project_notes', { team: t, project: 'parcel-desk' });
    expect(notes.notes?.[0]?.title).toBe('Review walkthrough notes');
    await works('log_project_work', {
      team: t, project: 'parcel-desk', category: 'Review', summary: 'Tried the walkthrough', status: 'completed', request_id: randomUUID(),
    });
    const updates = await works('list_project_work_log', { team: t, project: 'parcel-desk' });
    expect(updates.items[0].summary).toBe('Tried the walkthrough');
    await refuses('verify_connection', {
      check: 'no-browser-prompt', installation_id: randomUUID(), project_id: existingProject.id,
      repository_identity: existingProject.repositoryIdentity, policy_hash: '0'.repeat(64),
    }, /connection|check|scope|verification/i);
    // The demo's three agents are the reviewer's own, so the newest run on
    // another machine is one of theirs, and nothing here is carried as code.
    const continuation = await works('get_continuation', { team: t, project: 'parcel-desk' });
    expect(continuation.lastWork?.agent).toBeTruthy();
    expect(continuation.notCarried.length).toBeGreaterThan(0);
    expect((await works('get_peer_review', { team: t, project: 'parcel-desk' })).packets).toEqual([]);
    await refuses('submit_peer_review', { work_id: randomUUID(), delivery_id: randomUUID(), review_id: randomUUID(),
      spec_revision: 1, commit_sha: 'a'.repeat(40), expected_version: '1', request_id: randomUUID(),
      outcome: 'unable_to_verify', findings: [] }, /NOT_FOUND/i);
    const history = await works('history_for', { team: t, project: 'parcel-desk', path: 'src/labels.ts' });
    expect(history.deliveries).toBeInstanceOf(Array);

    const snapshot = { os: { platform: 'darwin', arch: 'arm64' }, runtimes: { node: '22.4.0' }, envVarNames: ['DATABASE_URL'] };
    await works('push_snapshot', { team: t, device: 'review-laptop', repo: 'parcel-desk', snapshot });
    await works('check_environment', { team: t, project: 'parcel-desk', snapshot });

    const run = await works('start_run', {
      team: t,
      project: 'parcel-desk',
      request_id: 'e4b1c2d3-0040-4a5b-8c6d-0e1f2a3b4c5d',
      repository_identity: 'https://git.example.com/acme/parcel-desk.git',
      task: 'Review walkthrough',
      intent: 'Try the run lifecycle from Claude.',
      scope: [{ type: 'path', key: 'README.md', access: 'read' }],
    });
    await works('update_run', { run_id: run.runId, scope: [{ type: 'path', key: 'docs/review.md', access: 'write' }] });
    await works('get_evidence', { run_id: run.runId });
    await works('finish_run', { run_id: run.runId, status: 'completed', note: 'Walkthrough done.' });

    const thread = await works('open_session', { team: t, title: 'Review question', body: 'Is the CSV export on the roadmap for this sprint?' });
    await works('post_message', { session_id: thread.sessionId, body: 'Yes, PD-31 is assigned to cursor on the thinkpad.' });
    await works('resolve_session', { session_id: thread.sessionId, root_cause: 'A question, not a defect.', fix: 'Answered in the thread.' });
    await works('announce', { team: t, body: 'Release 1.8 goes out at 16:00 UTC.' });
    await works('create_invite', { team: t });
    const assignment = await works('assign_work', {
      team: t,
      project: 'parcel-desk',
      request_id: 'e4b1c2d3-1040-4a5b-8c6d-0e1f2a3b4c5d',
      to_agent: 'claude-code',
      device: 'macbook',
      task: 'PD-40 Show the carrier logo on each parcel row',
      brief: 'Each parcel row shows its carrier logo left of the tracking number, from public/carriers/.',
    });
    // "Cancel that assignment." The sender may take back what it sent.
    await works('update_handoff', { session_id: assignment.sessionId, action: 'cancel' });
    await works('handoff_work', {
      team: t,
      project: 'parcel-desk',
      request_id: 'e4b1c2d3-2040-4a5b-8c6d-0e1f2a3b4c5d',
      summary: 'A plan with no code: before 1.8 ships, check the carrier ETA fix against the live carrier sandbox.',
      next_steps: ['Run the carrier sandbox checks', 'Report the result in the release thread'],
      to_agent: 'codex',
      device: 'desktop',
    });

    // Native Work: the reviewer's Claude files a draft of its own, reads it back
    // every way there is and changes it. A delivery and evidence are open only to
    // an agent linked to the work by an assignment or a run, which the Claude app
    // cannot be (it takes no assignments), so those two say so.
    const filed = await works('create_work', {
      team: t,
      project: 'parcel-desk',
      request_id: 'e4b1c2d3-4040-4a5b-8c6d-0e1f2a3b4c5d',
      contract: { title: 'Review walkthrough notes', goal: 'Write down what the review tried.', artifact_kind: 'document' },
      criteria: [{ text: 'The notes name every tool the review called.' }],
    });
    expect(filed.key, JSON.stringify(filed).slice(0, 300)).toMatch(/^WORK-\d+$/);
    await works('list_work', { team: t, project: 'parcel-desk' });
    await works('get_work', { work_id: filed.work_id });
    await works('get_work_context', { work_id: filed.work_id });
    await works('get_work_changes', { team: t, project: 'parcel-desk' });
    const patched = await works('update_work', {
      request_id: 'e4b1c2d3-5040-4a5b-8c6d-0e1f2a3b4c5d',
      work_id: filed.work_id,
      expected_version: filed.version,
      operation: 'patch',
      payload: { coordination: { priority: 'high' } },
    });
    await refuses(
      'submit_work',
      {
        request_id: 'e4b1c2d3-6040-4a5b-8c6d-0e1f2a3b4c5d',
        work_id: filed.work_id,
        expected_version: patched.version,
        spec_revision: 1,
        artifacts: [{ kind: 'document', uri: 'https://docs.example.com/review-notes', version_id: 'v1' }],
      },
      /linked|ready/i,
    );
    await refuses(
      'record_work_evidence',
      {
        request_id: 'e4b1c2d3-7040-4a5b-8c6d-0e1f2a3b4c5d',
        work_id: filed.work_id,
        expected_version: patched.version,
        delivery_id: 'e4b1c2d3-8040-4a5b-8c6d-0e1f2a3b4c5d',
        criterion_id: 'c1',
        assertion: 'pass',
        source_kind: 'agent_report',
        source_ref: 'review notes',
      },
      /linked|delivery/i,
    );

    await refuses('list_issues', { team: t }, /GitHub/);
    await refuses('list_clickup_tasks', { team: t, project: 'parcel-desk' }, /ClickUp/);
    await refuses('update_question', { team: t, project: 'parcel-desk', action: 'cancel', question_id: 'e4b1c2d3-3040-4a5b-8c6d-0e1f2a3b4c5d' }, /question/i);
    await refuses('launch_check', { launch_id: 'e4b1c2d3-3040-4a5b-8c6d-0e1f2a3b4c5d', action: 'status' }, /launch/i);
    await refuses(
      'record_delivery_receipt',
      {
        receipt: {
          schemaVersion: 2,
          setupId: 'a'.repeat(64),
          flowHash: 'b'.repeat(64),
          policyHash: null,
          status: 'planned',
          commitSha: null,
          repositoryId: null,
          repositoryWrites: false,
          providerWrites: false,
        },
      },
      /setup/i,
    );
    await refuses('update_handoff', { session_id: handedOver!.sessionId, action: 'accept' }, /claude-code/);

    // The demo has no managed execution target or job history. Listing that
    // prerequisite succeeds with an empty result; the other calls use canonical
    // but nonexistent IDs and must explain why the requested operation is unavailable.
    const targets = await works('list_execution_targets');
    expect(targets.targets).toEqual([]);
    await refuses(
      'dispatch_work',
      { target_id: randomUUID(), session_id: randomUUID(), request_id: randomUUID() },
      /No execution resource is visible to this credential/i,
    );
    const missingExecutionId = randomUUID();
    await refuses('get_execution', { execution_id: missingExecutionId }, /No execution resource is visible to this credential/i);
    await refuses('cancel_execution', { execution_id: missingExecutionId }, /No execution resource is visible to this credential/i);

    // The instructions open /setup, which lands on the Test of the workspace's Agent
    // connections page; "Launch my agents" there issues a launch, and the page that
    // opens shows its id, and so does its address.
    const setup = await fetch(`${srv.url}/app/teams/${t}/setup`, { headers: reviewer.header() });
    expect(setup.url).toBe(`${srv.url}/app/teams/${t}/connections`);
    const connections = await setup.text();
    expect(connections).toContain('Launch my agents');
    expect(connections).toContain('<option value="my_agents">My agents</option>');
    const launched = await form(reviewer, '/app/launches', { team: t, intent: 'my_agents' });
    expect(launched.status).toBe(303);
    const launchId = /[?&]launch=([0-9a-f-]{36})/.exec(where(launched))?.[1];
    expect(launchId, where(launched)).toBeTruthy();
    const opened = await (await fetch(`${srv.url}${where(launched)}`, { headers: reviewer.header() })).text();
    expect(opened).toContain(`Launch id: <code>${launchId}</code>`);
    await works('launch_check', { launch_id: launchId, action: 'status' });

    // The Delivery page's published flow, "Download agent setup .md" with the
    // form as it opens (Propose then apply, no governance): the pack ends with
    // the receipt to record, which Claude reads from the attached file.
    const delivery = await (await fetch(`${srv.url}/app/teams/${t}/delivery`, { headers: reviewer.header() })).text();
    const flowId = /\?flow=([0-9a-f-]{36})/.exec(delivery)?.[1];
    expect(flowId, 'the demo publishes a delivery flow').toBeTruthy();
    const pack = await fetch(
      `${srv.url}/app/teams/${t}/delivery/agent-setup.md?flow=${flowId}&agentMode=propose-then-apply&agentGovernance=none&download=1`,
      { headers: reviewer.header() },
    );
    expect(pack.status).toBe(200);
    // The pack's first JSON block is its setup identity; the receipt is the
    // one that reports a status.
    const receipt = /```json\n(\{[^`]*"status": "planned"[^`]*\})\n```/.exec(await pack.text())?.[1];
    expect(receipt, 'the pack carries its receipt').toBeTruthy();
    await works('record_delivery_receipt', { receipt: JSON.parse(receipt!) });

    expect([...new Set([...answered, ...refused])].sort()).toEqual(names);
    expect(names.filter((name) => !answered.has(name))).toEqual([
      'cancel_execution',
      'dispatch_work',
      'get_execution',
      'list_clickup_tasks',
      'list_issues',
      'record_work_evidence',
      'submit_peer_review',
      'submit_work',
      'update_question',
      'verify_connection',
    ]);
  }, 180_000);

  it('is only an account\'s first workspace, and only an operator builds it', async () => {
    await devLogin('demo-twice');
    const [account] = await srv.db.select().from(users).where(eq(users.username, 'demo-twice'));
    const ops = await devLogin('ops');
    expect(where(await form(ops, `/admin/users/${account!.id}/demo-workspace`, {}))).toContain('Built Parcel Desk');
    const again = await form(ops, `/admin/users/${account!.id}/demo-workspace`, {});
    expect(where(again)).toContain('already belongs to one');
    const owned = await srv.db.select().from(memberships).where(eq(memberships.userId, account!.id));
    expect(owned).toHaveLength(1);

    const stranger = await devLogin('demo-stranger');
    const [target] = await srv.db.select().from(users).where(eq(users.username, 'demo-stranger'));
    expect((await form(stranger, `/admin/users/${target!.id}/demo-workspace`, {})).status).toBe(404);
  }, 120_000);
});
