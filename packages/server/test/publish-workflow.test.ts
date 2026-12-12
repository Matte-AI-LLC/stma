import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generatePat } from '../src/auth/pat';
import { activity, agentInstallations, deliveryFlows, memberships, teams, tokens, users } from '../src/db/schema';
import { saveDeliveryFlow } from '../src/domain/delivery';
import { loadEnv } from '../src/env';
import { startServer, type StartedServer } from '../src/server';
import { devLogin } from './helpers/oauthClient';

// publish_workflow (2026-12-03): the owner's agent saves the delivery flow the
// Delivery page's designer writes, through the designer's own save function.
// Protocol tests over /mcp, not a model or native-client acceptance run.
let server: StartedServer;
let directory: string;
let owner: typeof users.$inferSelect;
let member: typeof users.$inferSelect;
let team: typeof teams.$inferSelect;
let ownerPat: string;
let memberPat: string;

async function connection(person: typeof users.$inferSelect, name: string, projectId?: string) {
  const pat = generatePat();
  const [token] = await server.db
    .insert(tokens)
    .values({
      userId: person.id,
      name,
      tokenHash: pat.hash,
      prefix: pat.prefix,
      scope: projectId ? 'project' : 'team',
      teamId: team.id,
      projectId,
    })
    .returning();
  await server.db.insert(agentInstallations).values({
    userId: person.id,
    tokenId: token!.id,
    name,
    clientType: 'claude-code',
    deviceFingerprint: randomUUID(),
  });
  return pat.token;
}

async function rpc(pat: string, method: string, params: Record<string, unknown>) {
  const response = await fetch(server.url + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + pat, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return (await response.json()) as any;
}

async function call(pat: string, name: string, args: Record<string, unknown> = {}) {
  const body = await rpc(pat, 'tools/call', { name, arguments: args });
  const text = String(body.result?.content?.[0]?.text ?? body.error?.message ?? '');
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { data, text, isError: Boolean(body.error || body.result?.isError) };
}

async function ok(pat: string, name: string, args: Record<string, unknown> = {}) {
  const result = await call(pat, name, args);
  assert.equal(result.isError, false, result.text);
  return result.data;
}

async function refused(pat: string, name: string, args: Record<string, unknown>, because: RegExp) {
  const result = await call(pat, name, args);
  assert.equal(result.isError, true, `${name} answered: ${result.text.slice(0, 300)}`);
  expect(result.text).toMatch(because);
  return result.text;
}

/** Every flow of the team as stored, active first. */
const stored = async () =>
  (await server.db.select().from(deliveryFlows).where(eq(deliveryFlows.teamId, team.id))).sort((a, b) =>
    a.status === b.status ? a.createdAt.getTime() - b.createdAt.getTime() : a.status === 'active' ? -1 : 1,
  );

/** What an agent reads out of a repository's .github/workflows and contributing guide. */
const fromCi = {
  intro: 'Every change reaches main through a reviewed pull request.',
  ticket: { system: 'github', required: true },
  branch: { pattern: '{type}/{ticket}-{slug}', from: 'main' },
  checks: ['npm ci', 'npm test'],
  review: { approvals: 1 },
  mergeStrategy: 'squash',
  environments: [
    { name: 'preview', deployOn: 'pull-request', command: 'npm run deploy:preview' },
    { name: 'prod', deployOn: 'tag', approval: true },
  ],
  notes: ['Keep migrations backwards compatible.'],
};

const workspaceFlow = { name: 'Trunk and tags', provider: 'github-actions', document: fromCi };

beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'stma-publish-workflow-'));
  server = await startServer(
    loadEnv({
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      baseUrl: '',
      databaseUrl: undefined,
      pgliteDir: directory,
      hosted: false,
      devMode: true,
    }),
  );
  const people = await server.db
    .insert(users)
    .values([
      { username: 'workflow-owner', displayName: 'Lead' },
      { username: 'workflow-member', displayName: 'Member' },
    ])
    .returning();
  [owner, member] = people as [typeof owner, typeof member];
  [team] = (await server.db
    .insert(teams)
    .values({ name: 'Flow desk', slug: 'flow-desk', createdBy: owner.id, plan: 'team' })
    .returning()) as [typeof team];
  await server.db.insert(memberships).values([
    { teamId: team.id, userId: owner.id, role: 'owner' },
    { teamId: team.id, userId: member.id, role: 'member' },
  ]);
  ownerPat = await connection(owner, 'Owner agent');
  memberPat = await connection(member, 'Member agent');
});

afterAll(async () => {
  await server?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('publish_workflow over MCP', () => {
  it('publishes the workspace flow from an owner connection, and a repeat saves nothing', async () => {
    const none = await ok(ownerPat, 'get_workflow', { team: team.slug });
    expect(none).toMatchObject({ flow: null, hash: null });
    expect(none.note).toMatch(/publish_workflow/);

    const call = { team: team.slug, ...workspaceFlow, expected_hash: none.hash };
    const first = await ok(ownerPat, 'publish_workflow', call);
    expect(first).toMatchObject({
      scope: 'team',
      project: null,
      published: true,
      name: 'Trunk and tags',
      provider: 'github-actions',
      version: 1,
      previousVersion: null,
      pipelinePath: '.github/workflows/stma-flow.yml',
      pipelineScaffold: true,
      pipelineMissing: { checks: false, deployCommands: ['prod'] },
    });
    expect(first.hash).toMatch(/^[a-f0-9]{64}$/);
    // A field the call left out takes the designer's default.
    expect(first.document.ticket).toEqual({ system: 'github', keyPattern: '', required: true });
    expect(first.document.environments[1]).toEqual({ name: 'prod', deployOn: 'tag', approval: true, command: '' });
    expect(first.brief).toContain('Branch from main, named {type}/{ticket}-{slug}.');
    expect(first.note).toMatch(/Published "Trunk and tags" as the workspace flow, v1\./);
    expect(first.note).toMatch(/still a scaffold: deploy commands for prod are missing/);
    expect(first.note).toMatch(/Nothing was written to the repository or to a CI provider/);
    expect(first.page).toMatch(new RegExp(`/app/teams/${team.slug}/delivery\\?flow=[0-9a-f-]{36}$`));

    const served = await ok(ownerPat, 'get_workflow', { team: team.slug });
    expect(served).toMatchObject({ name: 'Trunk and tags', scope: 'team', version: 1, hash: first.hash });
    expect(served.document).toEqual(first.document);

    // The same call again, retried after a lost answer: the flow already stands
    // as asked, so nothing is saved and the stale expected_hash refuses nothing.
    const repeat = await ok(ownerPat, 'publish_workflow', call);
    expect(repeat).toMatchObject({ published: false, version: 1, hash: first.hash });
    expect(repeat.note).toMatch(/Nothing changed, so nothing was published/);
    const rows = await stored();
    expect(rows.map((row) => [row.status, row.version, row.templateKey, row.projectId])).toEqual([['active', 1, 'custom', null]]);

    let logged = false;
    for (let attempt = 0; attempt < 20 && !logged; attempt += 1) {
      const lines = await server.db
        .select()
        .from(activity)
        .where(and(eq(activity.teamId, team.id), eq(activity.action, 'delivery_flow_published')));
      logged = lines.length === 1 && /Trunk and tags v1 .* by an agent/.test(lines[0]!.detail ?? '');
      if (!logged) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(logged).toBe(true);
  });

  it("updates the scope's flow in place, and refuses a call made against a flow that changed", async () => {
    const read = await ok(ownerPat, 'get_workflow', { team: team.slug });
    const [before] = await stored();
    const withCommand = {
      ...fromCi,
      environments: [fromCi.environments[0], { ...fromCi.environments[1], command: './scripts/release.sh' }],
    };
    const second = await ok(ownerPat, 'publish_workflow', {
      team: team.slug,
      ...workspaceFlow,
      document: withCommand,
      expected_hash: read.hash,
    });
    expect(second).toMatchObject({ published: true, version: 2, previousVersion: 1, pipelineScaffold: false });
    expect(second.pipelineMissing).toEqual({ checks: false, deployCommands: [] });
    expect(second.note).toMatch(/Published "Trunk and tags" v2 as the workspace flow \(it was v1\)\./);
    expect(second.hash).not.toBe(read.hash);
    const [after] = await stored();
    // In place: the same flow, its next version, still the one active answer.
    expect(after!.id).toBe(before!.id);
    expect((await stored()).filter((row) => row.status === 'active')).toHaveLength(1);

    // A second agent working from the first read is refused, and names what moved.
    await refused(
      ownerPat,
      'publish_workflow',
      { team: team.slug, ...workspaceFlow, document: { ...fromCi, checks: ['npm test'] }, expected_hash: read.hash },
      /changed after it was read: get_workflow now answers "Trunk and tags" v2 for this team and project\. Nothing was saved/,
    );
    // A person edits the flow in the designer; the agent's read is stale again.
    const edited = await saveDeliveryFlow(server.db, owner.id, {
      team: team.slug,
      name: 'Trunk and tags',
      templateKey: 'custom',
      provider: 'github-actions',
      document: { ...withCommand, notes: ['Squash the history.'] },
      flowId: before!.id,
    });
    assert.ok(!('error' in edited));
    await refused(
      ownerPat,
      'publish_workflow',
      { team: team.slug, ...workspaceFlow, document: withCommand, expected_hash: second.hash },
      /now answers "Trunk and tags" v3/,
    );
    // null means "nothing was published here", which is no longer so.
    await refused(
      ownerPat,
      'publish_workflow',
      { team: team.slug, ...workspaceFlow, document: withCommand, expected_hash: null },
      /changed after it was read/,
    );
    const [last] = await stored();
    expect(last!.version).toBe(3);
    expect((last!.document as { notes: string[] }).notes).toEqual(['Squash the history.']);
  });

  it('refuses what the designer refuses, and a misspelt field by name, and saves nothing', async () => {
    const before = (await stored()).map((row) => [row.id, row.version]);
    // `trigger` for `deployOn`: dropped, it would have been saved as deployed by hand.
    const typo = await call(ownerPat, 'publish_workflow', {
      team: team.slug,
      ...workspaceFlow,
      document: { ...fromCi, environments: [{ name: 'prod', trigger: 'tag' }] },
    });
    expect(typo.isError).toBe(true);
    expect(typo.text).toMatch(/trigger/);
    const outer = await call(ownerPat, 'publish_workflow', {
      team: team.slug,
      ...workspaceFlow,
      document: { ...fromCi, branches: { pattern: 'x/{slug}' } },
    });
    expect(outer.isError).toBe(true);
    expect(outer.text).toMatch(/branches/);
    await refused(
      ownerPat,
      'publish_workflow',
      { team: team.slug, ...workspaceFlow, document: { ...fromCi, environments: [{ name: 'prod env', deployOn: 'tag' }] } },
      /letters, digits, dots, dashes/,
    );
    await refused(ownerPat, 'publish_workflow', { team: team.slug, ...workspaceFlow, provider: 'gitlab' }, /provider/);
    await refused(ownerPat, 'publish_workflow', { team: team.slug, ...workspaceFlow, name: '  ' }, /name/);
    expect((await stored()).map((row) => [row.id, row.version])).toEqual(before);
  });

  it('refuses a project that does not exist instead of creating it', async () => {
    await refused(
      ownerPat,
      'publish_workflow',
      { team: team.slug, project: 'paymnts-api', ...workspaceFlow },
      /No project "paymnts-api" in this workspace; list_projects returns the projects there\. Nothing was saved\./,
    );
    const listed = await ok(ownerPat, 'list_projects', { team: team.slug });
    expect(JSON.stringify(listed)).not.toContain('paymnts-api');
  });

  it('refuses a member: publishing a flow is an owner act', async () => {
    await refused(memberPat, 'publish_workflow', { team: team.slug, ...workspaceFlow }, /Only a team owner can publish a delivery flow/);
  });

  it("keeps a project connection to its own project's flow, and the workspace flow as it was", async () => {
    const created = await ok(ownerPat, 'create_project', {
      team: team.slug,
      name: 'Payments API',
      repository_identity: 'github.com/flow-desk/payments-api',
    });
    const project = created.project;
    const projectPat = await connection(owner, 'Payments agent', project.id);
    const other = await ok(ownerPat, 'create_project', {
      team: team.slug,
      name: 'Web',
      repository_identity: 'github.com/flow-desk/web',
    });
    const workspaceBefore = await ok(ownerPat, 'get_workflow', { team: team.slug });

    // The project follows the workspace flow until it has its own.
    const inherited = await ok(projectPat, 'get_workflow', {});
    expect(inherited).toMatchObject({ scope: 'team', hash: workspaceBefore.hash });

    const own = await ok(projectPat, 'publish_workflow', {
      name: 'Payments releases',
      provider: 'azure-devops',
      document: { checks: ['npm test'], environments: [{ name: 'prod', deployOn: 'manual', approval: true, command: 'make deploy' }] },
      expected_hash: inherited.hash,
    });
    expect(own).toMatchObject({ scope: 'project', published: true, version: 1, previousVersion: null, pipelinePath: 'azure-pipelines.yml' });
    expect(own.project).toEqual({ slug: project.slug, name: 'Payments API' });
    expect(own.note).toMatch(/Payments API no longer follows the workspace flow "Trunk and tags"/);
    // Nothing named: the designer's defaults, which the description lists.
    expect(own.document).toMatchObject({
      ticket: { system: 'none', required: false },
      branch: { pattern: 'feature/{ticket}-{slug}', from: 'main' },
      review: { approvals: 1 },
      mergeStrategy: 'squash',
    });

    const served = await ok(projectPat, 'get_workflow', {});
    expect(served).toMatchObject({ name: 'Payments releases', scope: 'Payments API', hash: own.hash });
    const workspaceAfter = await ok(ownerPat, 'get_workflow', { team: team.slug });
    expect(workspaceAfter).toMatchObject({ version: workspaceBefore.version, hash: workspaceBefore.hash });

    await refused(
      projectPat,
      'publish_workflow',
      { project: other.project.slug, ...workspaceFlow },
      /scope|credential/i,
    );
    expect((await stored()).filter((row) => row.status === 'active').map((row) => row.projectId).sort()).toEqual(
      [project.id, null].sort(),
    );
  });

  it('lands on the Delivery page as the flow the designer opens', async () => {
    const browser = await devLogin(server.url, 'workflow-owner');
    const flowId = (await stored()).find((row) => row.status === 'active' && row.projectId === null)!.id;
    const page = await (await fetch(`${server.url}/app/teams/${team.slug}/delivery?flow=${flowId}`, { headers: browser.header() })).text();
    expect(page).toContain('Trunk and tags · v3');
    expect(page).toContain('./scripts/release.sh');
  });

  it('is listed with hints that say it writes and is safe to repeat, and a document that refuses unknown fields', async () => {
    const tools = (await rpc(ownerPat, 'tools/list', {})).result.tools as Array<{
      name: string;
      annotations?: Record<string, unknown>;
      inputSchema: any;
    }>;
    const tool = tools.find((entry) => entry.name === 'publish_workflow');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    const document = tool!.inputSchema.properties.document;
    expect(document.additionalProperties).toBe(false);
    expect(document.properties.environments.items.additionalProperties).toBe(false);
    expect(document.properties.branch.properties.pattern.description).toMatch(/\{ticket\}/);
  });
});
