import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generatePat } from '../src/auth/pat';
import { activity, agentInstallations, memberships, policyBundles, teams, tokens, users } from '../src/db/schema';
import { applyPolicyChanges } from '../src/domain/policyChanges';
import { EMPTY_POLICY } from '../src/domain/policies';
import { loadEnv } from '../src/env';
import { startServer, type StartedServer } from '../src/server';

// publish_policy (2026-12-02): the owner's agent writes the rulebook the policy
// editor writes, through the editor's checks. Protocol tests over /mcp, not a
// model or native-client acceptance run.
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

async function call(pat: string, name: string, args: Record<string, unknown> = {}) {
  const response = await fetch(server.url + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + pat, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const rpc = (await response.json()) as any;
  const text = String(rpc.result?.content?.[0]?.text ?? rpc.error?.message ?? '');
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { data, text, isError: Boolean(rpc.error || rpc.result?.isError) };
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

const versions = async (scopeKey = 'team') =>
  (
    await server.db
      .select({ version: policyBundles.version })
      .from(policyBundles)
      .where(and(eq(policyBundles.teamId, team.id), eq(policyBundles.scopeKey, scopeKey)))
  )
    .map((row) => row.version)
    .sort((a, b) => a - b);

beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'stma-publish-policy-'));
  server = await startServer(
    loadEnv({ nodeEnv: 'test', port: 0, host: '127.0.0.1', baseUrl: '', databaseUrl: undefined, pgliteDir: directory, hosted: false }),
  );
  const people = await server.db
    .insert(users)
    .values([
      { username: 'policy-owner', displayName: 'Lead' },
      { username: 'policy-member', displayName: 'Member' },
    ])
    .returning();
  [owner, member] = people as [typeof owner, typeof member];
  [team] = (await server.db
    .insert(teams)
    .values({ name: 'Policy desk', slug: 'policy-desk', createdBy: owner.id, plan: 'team' })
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

describe('applyPolicyChanges', () => {
  it('removes before it adds, compares exact lines and leaves the input alone', () => {
    const start = applyPolicyChanges(EMPTY_POLICY, { add: { deny: ['push to main'], runtimes: { node: '22.18.0' } } }).document;
    const { document, applied } = applyPolicyChanges(start, {
      remove: { deny: ['push to main', 'never there'], runtimes: ['python'] },
      add: { deny: ['push to main', 'force push'], runtimes: { node: '24.11.0' } },
      changeBudget: { max_paths: 12 },
    });
    expect(document.permissions.deny).toEqual(['push to main', 'force push']);
    expect(document.environment.runtimes).toEqual({ node: '24.11.0' });
    expect(document.changeBudget.maxPaths).toBe(12);
    expect(applied.removed).toEqual({ deny: ['push to main'], runtimes: ['node=22.18.0'] });
    expect(applied.added).toEqual({ deny: ['push to main', 'force push'], runtimes: ['node=24.11.0'] });
    expect(applied.notFound).toEqual({ deny: ['never there'], runtimes: ['python'] });
    expect(applied.changeBudget).toEqual({ max_paths: { from: 0, to: 12 } });
    expect(EMPTY_POLICY.permissions.deny).toEqual([]);
    expect(start.permissions.deny).toEqual(['push to main']);
  });

  it('reports a change already in place as no change', () => {
    const start = applyPolicyChanges(EMPTY_POLICY, { add: { guidance: ['Keep migrations backwards compatible.'] } }).document;
    const again = applyPolicyChanges(start, { add: { guidance: ['Keep migrations backwards compatible.'] }, changeBudget: { max_paths: 0 } });
    expect(again.applied.changed).toBe(false);
    expect(again.applied.alreadyThere).toEqual({ guidance: ['Keep migrations backwards compatible.'] });
  });
});

describe('publish_policy over MCP', () => {
  it('publishes the workspace policy from an owner connection, and a repeat publishes nothing', async () => {
    const change = {
      team: team.slug,
      add: {
        guidance: ['Keep migrations backwards compatible.'],
        deny: ['push to main', 'content: "Comic Sans" in public/** - not in the design system'],
        required_checks: ['npm test'],
        require_approval_for: ['migration'],
      },
      change_budget: { max_paths: 20 },
      expected_version: 0,
    };
    const first = await ok(ownerPat, 'publish_policy', change);
    expect(first).toMatchObject({ scope: 'team', project: null, published: true, version: 1, previousVersion: 0 });
    expect(first.added.deny).toEqual(['push to main', 'content: "Comic Sans" in public/** - not in the design system']);
    expect(first.contentRules).toMatch(/file-tool guard/);
    expect(first.note).toMatch(/Published workspace policy v1/);

    const served = await ok(ownerPat, 'get_policy', { team: team.slug });
    expect(served.hash).toBe(first.hash);
    expect(served.document.requiredChecks).toEqual(['npm test']);
    expect(served.document.changeBudget.maxPaths).toBe(20);

    // The same call again, retried after a lost answer: nothing is published,
    // and the expected version it carries is now stale, so the retry says so.
    await refused(ownerPat, 'publish_policy', change, /at v1, not v0: it was published again/);
    const { expected_version: _ignored, ...withoutVersion } = change;
    const repeat = await ok(ownerPat, 'publish_policy', withoutVersion);
    expect(repeat).toMatchObject({ published: false, version: 1 });
    expect(repeat.alreadyThere.deny).toHaveLength(2);
    expect(await versions()).toEqual([1]);

    let logged = false;
    for (let attempt = 0; attempt < 20 && !logged; attempt += 1) {
      const rows = await server.db.select().from(activity).where(and(eq(activity.teamId, team.id), eq(activity.action, 'policy_published')));
      logged = rows.some((row) => /v1 .* by an agent/.test(row.detail ?? ''));
      if (!logged) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(logged).toBe(true);
  });

  it('removes and replaces lines, and names the ones it could not find', async () => {
    const changed = await ok(ownerPat, 'publish_policy', {
      team: team.slug,
      remove: { deny: ['push to main', 'delete the database'] },
      add: { deny: ['push to a release branch'], runtimes: { node: '22.18.0' } },
      expected_version: 1,
    });
    expect(changed).toMatchObject({ published: true, version: 2, previousVersion: 1 });
    expect(changed.removed).toEqual({ deny: ['push to main'] });
    expect(changed.notFound).toEqual({ deny: ['delete the database'] });
    expect(changed.document.permissions.deny).toContain('push to a release branch');
    expect(changed.document.permissions.deny).not.toContain('push to main');
  });

  it('refuses what the editor refuses, in its words, and publishes nothing', async () => {
    const before = await versions();
    await refused(
      ownerPat,
      'publish_policy',
      { team: team.slug, add: { deny: ['content: Comic Sans in public/**'] } },
      /starts with content: but is not a valid content rule/,
    );
    await refused(ownerPat, 'publish_policy', { team: team.slug }, /Nothing to change/);
    await refused(ownerPat, 'publish_policy', { team: team.slug, add: { runtimes: { 'node js': '22' } } }, /is not a runtime name/);
    // A misspelled list is an input error, not a silently ignored key.
    const typo = await call(ownerPat, 'publish_policy', { team: team.slug, add: { denied: ['x'] } });
    expect(typo.isError).toBe(true);
    expect(typo.text).toMatch(/denied/);
    expect(await versions()).toEqual(before);
  });

  it('refuses to empty the rulebook', async () => {
    const current = await ok(ownerPat, 'get_policy', { team: team.slug });
    const doc = current.document;
    await refused(
      ownerPat,
      'publish_policy',
      {
        team: team.slug,
        remove: {
          guidance: doc.guidance,
          deny: doc.permissions.deny,
          required_checks: doc.requiredChecks,
          require_approval_for: doc.autonomy.requireApprovalFor,
          runtimes: Object.keys(doc.environment.runtimes),
        },
        change_budget: { max_paths: 0, max_scope_items: 0 },
      },
      /no rules at all/,
    );
  });

  it('refuses a project that does not exist instead of creating it', async () => {
    await refused(
      ownerPat,
      'publish_policy',
      { team: team.slug, project: 'paymnts-api', add: { guidance: ['A typo must not open a project.'] } },
      /No project "paymnts-api" in this workspace/,
    );
    const listed = await ok(ownerPat, 'list_projects', { team: team.slug });
    expect(JSON.stringify(listed)).not.toContain('paymnts-api');
  });

  it('refuses a member: publishing is an owner act', async () => {
    await refused(memberPat, 'publish_policy', { team: team.slug, add: { guidance: ['A member rule.'] } }, /Only a team owner can publish policies/);
  });

  it('keeps a project connection to its own project, and a workspace rule out of its reach', async () => {
    const created = await ok(ownerPat, 'create_project', {
      team: team.slug,
      name: 'Payments API',
      repository_identity: 'github.com/policy-desk/payments-api',
    });
    const project = created.project;
    const projectPat = await connection(owner, 'Payments agent', project.id);
    const other = await ok(ownerPat, 'create_project', {
      team: team.slug,
      name: 'Web',
      repository_identity: 'github.com/policy-desk/web',
    });

    const added = await ok(projectPat, 'publish_policy', {
      add: { protected_paths: ['db/migrations/**'] },
      remove: { deny: ['push to a release branch'] },
    });
    expect(added).toMatchObject({ scope: 'project', published: true, version: 1 });
    expect(added.project.slug).toBe(project.slug);
    expect(added.notFound).toEqual({ deny: ['push to a release branch'] });
    expect(added.document.protectedPaths).toEqual(['db/migrations/**']);
    expect(added.document.permissions.deny).toEqual([]);

    const merged = await ok(projectPat, 'get_policy', {});
    expect(merged.document.protectedPaths).toContain('db/migrations/**');
    expect(merged.document.permissions.deny).toContain('push to a release branch');

    await refused(
      projectPat,
      'publish_policy',
      { project: other.project.slug, add: { guidance: ['Not mine.'] } },
      /scope|credential/i,
    );
    expect(await versions()).toEqual([1, 2]);
  });

  it('lets only owners choose a handoff mode, validates names and supports returning to the default', async () => {
    const change = {
      team: team.slug,
      handoff_mode: 'reproducible',
      add: { handoff_required: ['fixtures:data/orders.json', 'envVarNames:API_KEY'] },
    };
    await refused(memberPat, 'publish_policy', change, /Only a team owner/);
    for (const entry of ['envVarNames:API_KEY=leak', 'fixtures:../secret.json', 'fixtures:.env']) {
      const bad = await call(ownerPat, 'publish_policy', { team: team.slug, add: { handoff_required: [entry] } });
      expect(bad.isError).toBe(true);
    }
    const configured = await ok(ownerPat, 'publish_policy', change);
    expect(configured).toMatchObject({
      published: true,
      handoffMode: { from: 'inherit', to: 'reproducible' },
      added: change.add,
    });
    expect((await ok(ownerPat, 'publish_policy', change)).published).toBe(false);
    expect((await ok(ownerPat, 'get_policy', { team: team.slug })).document.environment).toMatchObject({
      handoffMode: 'reproducible',
      handoffRequired: change.add.handoff_required,
    });
    const cleared = await ok(ownerPat, 'publish_policy', {
      team: team.slug, handoff_mode: 'inherit', remove: change.add,
    });
    expect(cleared.document.environment).not.toHaveProperty('handoffMode');
    expect(cleared.document.environment).not.toHaveProperty('handoffRequired');
    const strict = await ok(ownerPat, 'publish_policy', { team: team.slug, handoff_mode: 'strict' });
    expect(strict.document.environment.handoffMode).toBe('strict');
  });

  it('is listed with hints that say it writes and is safe to repeat', async () => {
    const response = await fetch(server.url + '/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ownerPat, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const tools = ((await response.json()) as any).result.tools as Array<{ name: string; annotations?: Record<string, unknown> }>;
    const tool = tools.find((entry) => entry.name === 'publish_policy');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  });
});
