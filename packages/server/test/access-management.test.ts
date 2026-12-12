import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generatePat } from '../src/auth/pat';
import {
  accessChanges,
  activity,
  agentInstallations,
  knowledgeItems,
  knowledgeReadGrants,
  memberships,
  projects,
  teams,
  tokens,
  users,
  workLinks,
} from '../src/db/schema';
import { applyAccessChange, applyFromConsole, setManagesAccess } from '../src/domain/accessManagement';
import { proposeKnowledge, publishKnowledge, searchKnowledge } from '../src/domain/knowledge';
import { loadEnv } from '../src/env';
import { mailOutbox } from '../src/lib/mailer';
import { startServer, type StartedServer } from '../src/server';

// Access management over MCP (2026-12-05, PRODUCT_FLOWS.md F6e):
// get_access, preview_access_change and apply_access_change, the restricted
// Knowledge gate and the console doors that share the domain. Protocol tests
// over /mcp against embedded PGlite, not a model or native-client run.
let server: StartedServer;
let directory: string;
let lead: typeof users.$inferSelect;
let deniz: typeof users.$inferSelect;
let ozan: typeof users.$inferSelect;
let team: typeof teams.$inferSelect;
let atlas: typeof projects.$inferSelect;
let other: typeof projects.$inferSelect;
const pats: Record<string, string> = {};
const tokenIds: Record<string, string> = {};
const installs: Record<string, string> = {};
let vision: { itemId: string; versionId: string };
let open: { itemId: string; versionId: string };

async function connection(
  key: string,
  person: typeof users.$inferSelect,
  name: string,
  scope: 'personal' | 'team' | 'project',
  projectId?: string,
) {
  const pat = generatePat();
  const [token] = await server.db
    .insert(tokens)
    .values({
      userId: person.id,
      name,
      tokenHash: pat.hash,
      prefix: pat.prefix,
      scope,
      teamId: scope === 'personal' ? null : team.id,
      projectId: scope === 'project' ? projectId : null,
    })
    .returning();
  const [installation] = await server.db
    .insert(agentInstallations)
    .values({ userId: person.id, tokenId: token!.id, name, deviceLabel: name, clientType: 'claude-code', deviceFingerprint: randomUUID() })
    .returning();
  pats[key] = pat.token;
  tokenIds[key] = token!.id;
  installs[key] = installation!.id;
}

async function rpc(pat: string, method: string, params: Record<string, unknown> = {}) {
  const response = await fetch(server.url + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + pat, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await response.text();
  try {
    return JSON.parse(body) as any;
  } catch {
    return { error: { message: `HTTP ${response.status}: ${body.slice(0, 200)}` } };
  }
}

async function call(key: string, name: string, args: Record<string, unknown> = {}) {
  const answer = await rpc(pats[key]!, 'tools/call', { name, arguments: args });
  const text = String(answer.result?.content?.[0]?.text ?? answer.error?.message ?? '');
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { data, text, structured: answer.result?.structuredContent, isError: Boolean(answer.error || answer.result?.isError) };
}

async function ok(key: string, name: string, args: Record<string, unknown> = {}) {
  const result = await call(key, name, args);
  assert.equal(result.isError, false, result.text);
  return result.data;
}

async function refusedWith(key: string, name: string, args: Record<string, unknown>, code: string) {
  const result = await call(key, name, args);
  assert.equal(result.isError, true, `${name} answered: ${result.text.slice(0, 300)}`);
  expect(result.structured?.status).toBe('error');
  expect(result.structured?.code).toBe(code);
  return result.structured as { code: string; message: string };
}

async function record(stableKey: string, title: string, audience: { type: 'workspace_members' } | { type: 'selected_projects'; projects: string[] }) {
  const proposed = await proposeKnowledge(server.db, lead.id, {
    team: team.slug,
    stableKey,
    kind: 'decision',
    title,
    body: `${title}: the body only its readers may see.`,
    audience,
    source: { type: 'native' },
  });
  if ('error' in proposed) throw new Error(proposed.error);
  const published = await publishKnowledge(server.db, lead.id, {
    team: team.slug,
    itemId: proposed.draft.itemId,
    draftVersionId: proposed.draft.versionId,
    expectedCurrentVersionId: null,
  });
  if ('error' in published) throw new Error(published.error);
  return { itemId: published.published.itemId, versionId: published.published.versionId };
}

const restrict = async (itemId: string, restricted = true) => {
  const result = await applyFromConsole(
    server.db,
    { userId: lead.id, label: lead.username },
    { kind: 'workspace', id: team.id },
    [{ operation: 'set_restriction', scope: { kind: 'area', id: itemId }, restricted }],
  );
  assert.equal(result.status, 'ok', JSON.stringify(result));
};

const grantDeniz = (action: 'grant_permission' | 'revoke_permission' = 'grant_permission') => ({
  scope: { kind: 'workspace', id: team.id },
  commands: [{ operation: action, subject: { kind: 'human', id: deniz.id }, scope: { kind: 'area', id: vision.itemId }, action: 'knowledge.read' }],
});

beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'stma-access-'));
  server = await startServer(
    loadEnv({ nodeEnv: 'test', port: 0, host: '127.0.0.1', baseUrl: '', databaseUrl: undefined, pgliteDir: directory, hosted: false, devMode: true }),
  );
  [lead, deniz, ozan] = (await server.db
    .insert(users)
    .values([
      { username: 'atolye-lead', displayName: 'Lead', email: 'lead@example.com' },
      { username: 'deniz', displayName: 'Deniz', email: 'deniz@example.com' },
      { username: 'ozan', displayName: 'Ozan', email: 'ozan@example.com' },
    ])
    .returning()) as [typeof lead, typeof deniz, typeof ozan];
  [team] = (await server.db.insert(teams).values({ name: 'Atolye', slug: 'atolye', createdBy: lead.id, plan: 'team' }).returning()) as [typeof team];
  await server.db.insert(memberships).values([
    { teamId: team.id, userId: lead.id, role: 'owner' },
    { teamId: team.id, userId: deniz.id, role: 'member' },
    { teamId: team.id, userId: ozan.id, role: 'member' },
  ]);
  [atlas, other] = (await server.db
    .insert(projects)
    .values([
      { teamId: team.id, name: 'Atlas', slug: 'atlas' },
      { teamId: team.id, name: 'Other', slug: 'other' },
    ])
    .returning()) as [typeof atlas, typeof other];
  // The owner's two machines, Deniz's three connections, Ozan's two.
  await connection('leadLaptop', lead, 'Lead laptop', 'team');
  await connection('leadDesktop', lead, 'Lead desktop', 'team');
  await connection('denizLaptop', deniz, 'Deniz laptop', 'team');
  await connection('denizAtlas', deniz, 'Deniz atlas agent', 'project', atlas.id);
  await connection('denizOther', deniz, 'Deniz other agent', 'project', other.id);
  await connection('ozanTeam', ozan, 'Ozan team', 'team');
  await connection('ozanPersonal', ozan, 'Ozan personal', 'personal');
  vision = await record('project-vision', 'Project vision', { type: 'selected_projects', projects: ['atlas'] });
  open = await record('open-notes', 'Open notes', { type: 'workspace_members' });
});

afterAll(async () => {
  await server?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('the three tools', () => {
  it('are listed with an output schema, and answer with structured content and the same JSON as text', async () => {
    const listed = await rpc(pats.leadLaptop!, 'tools/list');
    for (const name of ['get_access', 'preview_access_change', 'apply_access_change']) {
      const tool = listed.result.tools.find((candidate: any) => candidate.name === name);
      expect(tool, name).toBeTruthy();
      expect(tool.outputSchema?.type).toBe('object');
      expect(tool.annotations?.readOnlyHint).toBe(name !== 'apply_access_change');
    }
    const self = await call('denizLaptop', 'get_access');
    expect(self.isError).toBe(false);
    expect(self.structured).toEqual(self.data);
    // Edges only join nodes on the page.
    const keys = new Set(self.data.nodes.map((node: any) => `${node.ref.kind}:${node.ref.id}`));
    for (const edge of self.data.edges) {
      expect(keys.has(`${edge.source.kind}:${edge.source.id}`)).toBe(true);
      expect(keys.has(`${edge.target.kind}:${edge.target.id}`)).toBe(true);
    }
  });

  it('refuse managing access until the owner turns it on for that connection, in the browser', async () => {
    const off = await refusedWith('leadLaptop', 'get_access', { view: 'managed', scope: { kind: 'workspace', id: team.id } }, 'forbidden');
    expect(off.message).toMatch(/Agent connections page/);
    await refusedWith('leadLaptop', 'preview_access_change', grantDeniz(), 'forbidden');
    const project = await refusedWith('denizAtlas', 'get_access', { view: 'managed' }, 'forbidden');
    expect(project.message).toMatch(/project connection/i);
    // A project connection can never carry the switch.
    expect(await setManagesAccess(server.db, deniz.id, tokenIds.denizAtlas!, true)).toMatchObject({ error: expect.stringMatching(/project/) });
    // A member's connection with the switch is still not an owner.
    expect(await setManagesAccess(server.db, ozan.id, tokenIds.ozanTeam!, true)).toMatchObject({ ok: true });
    await refusedWith('ozanTeam', 'get_access', { view: 'managed', scope: { kind: 'workspace', id: team.id } }, 'forbidden');
    await setManagesAccess(server.db, ozan.id, tokenIds.ozanTeam!, false);
    // Somebody else's connection cannot be switched.
    expect(await setManagesAccess(server.db, lead.id, tokenIds.ozanTeam!, true)).toMatchObject({ error: expect.any(String) });
    expect(await setManagesAccess(server.db, lead.id, tokenIds.leadLaptop!, true)).toMatchObject({ ok: true });
    expect(await setManagesAccess(server.db, lead.id, tokenIds.leadDesktop!, true)).toMatchObject({ ok: true });
  });

  it('let a managing owner find people and records by label', async () => {
    const workspaces = await ok('leadLaptop', 'get_access', { view: 'managed' });
    expect(workspaces.nodes.map((node: any) => node.ref)).toEqual([{ kind: 'workspace', id: team.id }]);
    const people = await ok('leadLaptop', 'get_access', { view: 'managed', scope: { kind: 'workspace', id: team.slug }, query: 'Deniz' });
    const kinds = people.nodes.map((node: any) => node.ref.kind).sort();
    expect(kinds).toEqual(['human', 'installation', 'installation', 'installation']);
    expect(people.edges.filter((edge: any) => edge.relation === 'owned_by')).toHaveLength(3);
    const records = await ok('leadLaptop', 'get_access', { view: 'managed', scope: { kind: 'workspace', id: team.id }, query: 'Project vision' });
    expect(records.nodes).toEqual([{ ref: { kind: 'area', id: vision.itemId }, label: 'Project vision' }]);
    // Paging: a cursor continues the same read and nothing else.
    const first = await ok('leadLaptop', 'get_access', { view: 'managed', scope: { kind: 'workspace', id: team.id }, limit: 2 });
    expect(first.next_cursor).toEqual(expect.any(String));
    expect(first.truncated).toBe(true);
    const second = await ok('leadLaptop', 'get_access', { cursor: first.next_cursor });
    expect(second.nodes[0].ref).not.toEqual(first.nodes[0].ref);
    await refusedWith('leadLaptop', 'get_access', { cursor: first.next_cursor, query: 'x' }, 'invalid_request');
    await refusedWith('denizLaptop', 'get_access', { cursor: first.next_cursor }, 'invalid_request');
  });
});

describe('a restricted record (acceptance scenario 2)', () => {
  it('reaches nobody but owners, through any channel', async () => {
    await restrict(vision.itemId);
    const asDeniz = { scope: 'team' as const, teamId: team.id, projectId: null, tokenId: tokenIds.denizLaptop!, installationId: installs.denizLaptop! };
    // Search, its count, the key, the item id and the old version id.
    const search = await ok('denizLaptop', 'search_knowledge', { team: team.slug, project: 'atlas', query: 'vision' });
    expect(JSON.stringify(search)).not.toMatch(/Project vision|project-vision/);
    expect(search.total ?? search.count ?? 0).toBe(0);
    for (const id of ['project-vision', vision.itemId, vision.versionId]) {
      const read = await call('denizLaptop', 'get_knowledge', { team: team.slug, project: 'atlas', id });
      expect(read.isError, id).toBe(true);
      expect(read.text).not.toMatch(/Project vision/);
    }
    const context = await ok('denizAtlas', 'get_knowledge_context', { team: team.slug, project: 'atlas' });
    expect(JSON.stringify(context)).not.toMatch(/Project vision|project-vision|the body only/);
    expect(JSON.stringify(context)).not.toContain(vision.itemId);
    // The domain search the console uses for members.
    const console = await searchKnowledge(server.db, deniz.id, { team: team.slug, project: 'atlas', query: 'vision', page: 1, pageSize: 20 }, asDeniz);
    expect(JSON.stringify(console)).not.toMatch(/Project vision/);
    // The graph of Deniz's own view.
    const self = await ok('denizLaptop', 'get_access');
    expect(JSON.stringify(self)).not.toContain(vision.itemId);
    expect(JSON.stringify(self)).not.toMatch(/Project vision/);
    // The owner still reads it.
    const owner = await ok('leadLaptop', 'get_knowledge', { team: team.slug, project: 'atlas', id: 'project-vision' });
    expect(owner.knowledge.title).toBe('Project vision');
  });

  it('is unreadable through Work context and the link picker, and names nothing there', async () => {
    const created = await ok('leadLaptop', 'create_work', {
      request_id: randomUUID(),
      team: team.slug,
      project: 'atlas',
      contract: {
        title: 'Ship the Atlas page',
        goal: 'Build the page the vision describes.',
        artifact_kind: 'code',
        context_refs: [{ kind: 'knowledge', key: 'project-vision' }, { kind: 'knowledge', key: 'open-notes' }],
      },
      criteria: [{ text: 'The page renders.' }],
    });
    const asDeniz = await ok('denizLaptop', 'get_work_context', { work_id: created.work_id });
    const pointers = asDeniz.content.sources.knowledge as Array<Record<string, unknown>>;
    expect(pointers.find((pointer) => pointer.key === 'project-vision')).toEqual({ key: 'project-vision', readable: false, current_version_id: null });
    expect(pointers.find((pointer) => pointer.key === 'open-notes')).toMatchObject({ readable: true, current_version_id: open.versionId });
    expect(JSON.stringify(asDeniz)).not.toContain(vision.versionId);
    // Deniz cannot link it either, and the refusal names nothing.
    const link = await call('denizLaptop', 'update_work', {
      request_id: randomUUID(),
      work_id: created.work_id,
      expected_version: String(created.version ?? '1'),
      operation: 'link',
      payload: { kind: 'knowledge', target_id: vision.itemId },
    });
    expect(link.text).not.toMatch(/Project vision|project-vision/);
    const knowledgeLinks = await server.db.select().from(workLinks).where(and(eq(workLinks.workId, created.work_id), eq(workLinks.kind, 'knowledge')));
    expect(knowledgeLinks).toEqual([]);
  });

  it('keeps its stable key from being reused, without saying more', async () => {
    const taken = await proposeKnowledge(server.db, deniz.id, {
      team: team.slug,
      stableKey: 'project-vision',
      kind: 'decision',
      title: 'My draft',
      body: 'Something else.',
      audience: { type: 'workspace_members' },
      source: { type: 'native' },
    });
    expect(taken).toEqual({ error: 'That stable key is not available. Choose a new stable key.' });
  });
});

describe('granting and taking back knowledge.read (scenarios 3 and 4)', () => {
  it('previews per connection, applies once, and replays the recorded result', async () => {
    const preview = await ok('leadLaptop', 'preview_access_change', grantDeniz());
    expect(preview.changes).toEqual([
      {
        command_index: 0,
        subject: { kind: 'human', id: deniz.id },
        scope: { kind: 'area', id: vision.itemId },
        action: 'knowledge.read',
        before: { allowed: false, origins: [] },
        after: { allowed: true, origins: ['direct'] },
      },
    ]);
    const outcome = (installation: string) => preview.connection_coverage.items.find((item: any) => item.installation.id === installation);
    expect(outcome(installs.denizLaptop!)).toMatchObject({ outcome: 'gains_access', reason: 'inherited_human_access' });
    expect(outcome(installs.denizAtlas!)).toMatchObject({ outcome: 'gains_access', reason: 'inherited_human_access' });
    // The narrower connection does not widen.
    expect(outcome(installs.denizOther!)).toMatchObject({ outcome: 'excluded', reason: 'credential_scope', after_allowed: false });
    expect(preview.impact).toEqual({ status: 'complete', people: 1, connections: 2, scopes: 1 });
    expect(preview.role_changes).toEqual([]);
    // A preview writes nothing.
    expect(await server.db.select().from(knowledgeReadGrants)).toEqual([]);

    // Another connection cannot spend the plan.
    const requestId = randomUUID();
    await refusedWith('leadDesktop', 'apply_access_change', { plan_token: preview.plan_token, request_id: requestId }, 'invalid_plan');
    const applied = await ok('leadLaptop', 'apply_access_change', { plan_token: preview.plan_token, request_id: requestId });
    expect(applied).toMatchObject({ status: 'ok', request_id: requestId, replayed: false, changes: preview.changes });
    const [receipt] = await server.db.select().from(accessChanges).where(eq(accessChanges.id, applied.audit_id));
    expect(receipt).toMatchObject({ actorId: lead.id, tokenId: tokenIds.leadLaptop, installationId: installs.leadLaptop, channel: 'mcp' });
    const replay = await ok('leadLaptop', 'apply_access_change', { plan_token: preview.plan_token, request_id: requestId });
    expect(replay).toMatchObject({ replayed: true, audit_id: applied.audit_id, revision: applied.revision });
    // The same request id with another plan is a conflict, and writes nothing.
    const again = await ok('leadLaptop', 'preview_access_change', grantDeniz());
    await refusedWith('leadLaptop', 'apply_access_change', { plan_token: again.plan_token, request_id: requestId }, 'idempotency_conflict');
    expect(await server.db.select().from(accessChanges)).toHaveLength(2); // the console restriction and this grant

    // Deniz reads it now, through a connection that reaches its audience.
    const read = await ok('denizAtlas', 'get_knowledge', { team: team.slug, project: 'atlas', id: 'project-vision' });
    expect(read.knowledge.title).toBe('Project vision');
    const self = await ok('denizLaptop', 'get_access');
    expect(self.edges).toContainEqual({
      source: { kind: 'human', id: deniz.id },
      target: { kind: 'area', id: vision.itemId },
      relation: 'permission',
      action: 'knowledge.read',
      effect: 'allow',
      origin: 'direct',
    });
    // Reading it gives no right to manage it.
    await refusedWith('denizLaptop', 'preview_access_change', grantDeniz(), 'forbidden');
  });

  it('shows the second path when a role still gives the read, and a removed member does not get an old grant back', async () => {
    const promote = await ok('leadLaptop', 'preview_access_change', {
      scope: { kind: 'workspace', id: team.id },
      commands: [{ operation: 'set_role', subject: { kind: 'human', id: deniz.id }, scope: { kind: 'workspace', id: team.id }, role: 'owner' }],
    });
    expect(promote.role_changes).toEqual([
      { command_index: 0, subject: { kind: 'human', id: deniz.id }, scope: { kind: 'workspace', id: team.id }, before_role: 'member', after_role: 'owner' },
    ]);
    await ok('leadLaptop', 'apply_access_change', { plan_token: promote.plan_token, request_id: randomUUID() });
    const revoke = await ok('leadLaptop', 'preview_access_change', grantDeniz('revoke_permission'));
    expect(revoke.changes[0]).toMatchObject({ before: { allowed: true, origins: ['direct', 'role'] }, after: { allowed: true, origins: ['role'] } });
    expect(revoke.connection_coverage.items.find((item: any) => item.installation.id === installs.denizLaptop)).toMatchObject({
      outcome: 'unchanged',
      reason: 'role_inheritance',
    });
    await ok('leadLaptop', 'apply_access_change', { plan_token: revoke.plan_token, request_id: randomUUID() });
    // Back to member: now the read is gone, and the next request is refused.
    const demote = await ok('leadLaptop', 'preview_access_change', {
      scope: { kind: 'workspace', id: team.id },
      commands: [{ operation: 'set_role', subject: { kind: 'human', id: deniz.id }, scope: { kind: 'workspace', id: team.id }, role: 'member' }],
    });
    expect(demote.changes).toContainEqual(
      expect.objectContaining({ scope: { kind: 'area', id: vision.itemId }, before: { allowed: true, origins: ['role'] }, after: { allowed: false, origins: [] } }),
    );
    await ok('leadLaptop', 'apply_access_change', { plan_token: demote.plan_token, request_id: randomUUID() });
    expect((await call('denizAtlas', 'get_knowledge', { team: team.slug, project: 'atlas', id: 'project-vision' })).isError).toBe(true);

    // Grant again, remove Deniz, invite again: the old grant does not come back.
    const grant = await ok('leadLaptop', 'preview_access_change', grantDeniz());
    await ok('leadLaptop', 'apply_access_change', { plan_token: grant.plan_token, request_id: randomUUID() });
    const remove = await ok('leadLaptop', 'preview_access_change', {
      scope: { kind: 'workspace', id: team.id },
      commands: [{ operation: 'remove_membership', subject: { kind: 'human', id: deniz.id }, scope: { kind: 'workspace', id: team.id } }],
    });
    expect(remove.role_changes[0]).toMatchObject({ before_role: 'member', after_role: null });
    expect(remove.connection_coverage.items.filter((item: any) => item.reason === 'membership_removed')).toHaveLength(3);
    await ok('leadLaptop', 'apply_access_change', { plan_token: remove.plan_token, request_id: randomUUID() });
    // A grant row written before the new membership (a re-invite) does not count.
    await server.db.insert(knowledgeReadGrants).values({ itemId: vision.itemId, teamId: team.id, userId: deniz.id, grantedBy: lead.id, grantedAt: new Date(Date.now() - 60_000) });
    await server.db.insert(memberships).values({ teamId: team.id, userId: deniz.id, role: 'member' });
    expect((await call('denizAtlas', 'get_knowledge', { team: team.slug, project: 'atlas', id: 'project-vision' })).isError).toBe(true);
    const self = await ok('denizLaptop', 'get_access');
    expect(JSON.stringify(self)).not.toContain(vision.itemId);
    await server.db.delete(knowledgeReadGrants).where(eq(knowledgeReadGrants.userId, deniz.id));
  });

  it('refuses what v1 does not offer, by code', async () => {
    const preview = (commands: unknown[]) => call('leadLaptop', 'preview_access_change', { scope: { kind: 'workspace', id: team.id }, commands });
    const only = async (commands: unknown[], code: string) => {
      const result = await preview(commands);
      expect(result.isError, result.text).toBe(true);
      expect(result.structured.code).toBe(code);
    };
    await only([{ operation: 'grant_permission', subject: { kind: 'human', id: deniz.id }, scope: { kind: 'area', id: vision.itemId }, action: 'knowledge.edit' }], 'invalid_request');
    await only([{ operation: 'grant_permission', subject: { kind: 'human', id: deniz.id }, scope: { kind: 'area', id: open.itemId }, action: 'knowledge.read' }], 'invalid_request');
    await only([{ operation: 'set_role', subject: { kind: 'human', id: deniz.id }, scope: { kind: 'project', id: atlas.id }, role: 'member' }], 'invalid_request');
    await only([{ operation: 'set_role', subject: { kind: 'human', id: deniz.id }, scope: { kind: 'workspace', id: team.id }, role: 'admin' }], 'invalid_request');
    await only([{ operation: 'set_role', subject: { kind: 'human', id: lead.id }, scope: { kind: 'workspace', id: team.id }, role: 'member' }], 'protected_membership');
    await only([{ operation: 'grant_permission', subject: { kind: 'human', id: randomUUID() }, scope: { kind: 'area', id: vision.itemId }, action: 'knowledge.read' }], 'not_found_or_not_visible');
    await only([{ operation: 'grant_permission', subject: { kind: 'human', id: deniz.id }, scope: { kind: 'area', id: randomUUID() }, action: 'knowledge.read' }], 'not_found_or_not_visible');
    await only([{ operation: 'revoke_connection', subject: { kind: 'installation', id: installs.ozanPersonal! }, scope: { kind: 'workspace', id: team.id } }], 'forbidden');
    await only([{ operation: 'remove_membership', subject: { kind: 'human', id: lead.id }, scope: { kind: 'workspace', id: team.id } }], 'forbidden');
    // A batch is all or nothing: one bad command refuses the plan.
    await only(
      [
        grantDeniz().commands[0],
        { operation: 'set_role', subject: { kind: 'human', id: lead.id }, scope: { kind: 'workspace', id: team.id }, role: 'member' },
      ],
      'protected_membership',
    );
  });
});

describe('a plan meets the workspace as it is (scenario 5)', () => {
  it('is stale when access moved, expired after five minutes, and invalid when edited', async () => {
    const fromLaptop = await call('leadLaptop', 'preview_access_change', grantDeniz());
    expect(fromLaptop.isError).toBe(false);
    // Access moves under it: Ozan is given the read from the console.
    const console = await applyFromConsole(
      server.db,
      { userId: lead.id, label: lead.username },
      { kind: 'workspace', id: team.id },
      [{ operation: 'grant_permission', subject: { kind: 'human', id: ozan.id }, scope: { kind: 'area', id: vision.itemId }, action: 'knowledge.read' }],
    );
    expect(console.status).toBe('ok');
    await refusedWith('leadLaptop', 'apply_access_change', { plan_token: fromLaptop.data.plan_token, request_id: randomUUID() }, 'stale_plan');
    expect(await server.db.select().from(knowledgeReadGrants).where(eq(knowledgeReadGrants.userId, deniz.id))).toEqual([]);

    const fresh = await ok('leadLaptop', 'preview_access_change', grantDeniz());
    // The same connection, five minutes and a minute later.
    const grant = { scope: 'team', teamId: team.id, projectId: null, tokenId: tokenIds.leadLaptop!, installationId: installs.leadLaptop!, accessMode: 'standard' } as any;
    const later = new Date(Date.now() + 6 * 60_000);
    expect(await applyAccessChange(server.db, { userId: lead.id, label: lead.username, channel: 'mcp', grant }, { plan_token: fresh.plan_token, request_id: randomUUID() }, undefined, later)).toMatchObject({ status: 'error', code: 'expired_plan' });
    const edited = fresh.plan_token.slice(0, -4) + (fresh.plan_token.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await refusedWith('leadLaptop', 'apply_access_change', { plan_token: edited, request_id: randomUUID() }, 'invalid_plan');

    // The manager loses the switch between preview and apply.
    await setManagesAccess(server.db, lead.id, tokenIds.leadLaptop!, false);
    await refusedWith('leadLaptop', 'apply_access_change', { plan_token: fresh.plan_token, request_id: randomUUID() }, 'forbidden');
    await setManagesAccess(server.db, lead.id, tokenIds.leadLaptop!, true);
    // Two machines apply the same fresh state: the second meets a moved revision.
    const a = await ok('leadLaptop', 'preview_access_change', grantDeniz());
    const b = await ok('leadDesktop', 'preview_access_change', grantDeniz());
    const [first, second] = await Promise.all([
      call('leadLaptop', 'apply_access_change', { plan_token: a.plan_token, request_id: randomUUID() }),
      call('leadDesktop', 'apply_access_change', { plan_token: b.plan_token, request_id: randomUUID() }),
    ]);
    expect([first.isError, second.isError].sort()).toEqual([false, true]);
    expect([first, second].find((result) => result.isError)!.structured.code).toBe('stale_plan');
  });

  it('works from either of the owner’s machines, and one revoked leaves the other working (scenario 1)', async () => {
    const preview = await ok('leadDesktop', 'preview_access_change', grantDeniz('revoke_permission'));
    await ok('leadDesktop', 'apply_access_change', { plan_token: preview.plan_token, request_id: randomUUID() });
    const revokeOwn = await ok('leadLaptop', 'preview_access_change', {
      scope: { kind: 'workspace', id: team.id },
      commands: [{ operation: 'revoke_connection', subject: { kind: 'installation', id: installs.leadDesktop! }, scope: { kind: 'workspace', id: team.id } }],
    });
    expect(revokeOwn.connection_coverage.items).toEqual([
      expect.objectContaining({ installation: { kind: 'installation', id: installs.leadDesktop }, outcome: 'revoked', reason: 'connection_revoked' }),
    ]);
    mailOutbox.clear();
    await ok('leadLaptop', 'apply_access_change', { plan_token: revokeOwn.plan_token, request_id: randomUUID() });
    expect((await call('leadDesktop', 'whoami')).isError).toBe(true);
    expect((await call('leadLaptop', 'get_access', { view: 'managed' })).isError).toBe(false);
    // Revoking one's own connection mails nobody.
    expect(mailOutbox.all()).toHaveLength(0);
  });
});

describe('revoking a member’s connection', () => {
  it('ends that connection only, tells its owner and writes the activity line', async () => {
    mailOutbox.clear();
    const preview = await ok('leadLaptop', 'preview_access_change', {
      scope: { kind: 'project', id: other.id },
      commands: [{ operation: 'revoke_connection', subject: { kind: 'installation', id: installs.denizOther! }, scope: { kind: 'project', id: other.id } }],
    });
    await ok('leadLaptop', 'apply_access_change', { plan_token: preview.plan_token, request_id: randomUUID() });
    const [installation] = await server.db.select().from(agentInstallations).where(eq(agentInstallations.id, installs.denizOther!));
    expect(installation!.revokedAt).not.toBeNull();
    expect((await call('denizLaptop', 'whoami')).isError).toBe(false);
    const mail = mailOutbox.latest('deniz@example.com');
    expect(mail?.kind).toBe('connection_revoked');
    expect(mail?.text).toMatch(/Deniz other agent/);
    const lines = await server.db.select().from(activity).where(and(eq(activity.teamId, team.id), eq(activity.action, 'connection_revoked')));
    expect(lines.some((line) => /Deniz other agent/.test(line.detail ?? ''))).toBe(true);
    // A project-scoped plan cannot reach a workspace-wide connection.
    const wide = await call('leadLaptop', 'preview_access_change', {
      scope: { kind: 'project', id: atlas.id },
      commands: [{ operation: 'revoke_connection', subject: { kind: 'installation', id: installs.ozanTeam! }, scope: { kind: 'workspace', id: team.id } }],
    });
    expect(wide.structured.code).toBe('invalid_request');
  });

  it('writes no activity line naming a restricted record', async () => {
    const lines = await server.db.select().from(activity).where(eq(activity.teamId, team.id));
    expect(lines.some((line) => /Project vision|project-vision/.test(line.detail ?? ''))).toBe(false);
  });
});

describe('the console doors', () => {
  it('turn the switch on from Agent connections, restrict from the Knowledge page, and show a person their access', async () => {
    const { devLogin, postForm, pageText } = await import('./helpers/oauthClient');
    const cookies = await devLogin(server.url, lead.username);
    // Off, then on again, through the browser route.
    const off = await postForm(server.url, cookies, `/app/tokens/${tokenIds.leadLaptop}/manage-access`, { on: '0', back_team: team.slug });
    expect(off.status).toBe(302);
    expect((await server.db.select().from(tokens).where(eq(tokens.id, tokenIds.leadLaptop!)))[0]!.managesAccessAt).toBeNull();
    await postForm(server.url, cookies, `/app/tokens/${tokenIds.leadLaptop}/manage-access`, { on: '1', back_team: team.slug });
    expect((await server.db.select().from(tokens).where(eq(tokens.id, tokenIds.leadLaptop!)))[0]!.managesAccessAt).not.toBeNull();
    const connections = await pageText(server.url, cookies, `/app/teams/${team.slug}/connections`);
    expect(connections).toMatch(/Stop managing access/);

    await postForm(server.url, cookies, `/app/teams/${team.slug}/knowledge/${open.itemId}/access`, { op: 'restrict' });
    expect((await server.db.select().from(knowledgeItems).where(eq(knowledgeItems.id, open.itemId)))[0]!.restrictedAt).not.toBeNull();
    await postForm(server.url, cookies, `/app/teams/${team.slug}/knowledge/${open.itemId}/access`, { op: 'grant', user_id: ozan.id });
    const page = await pageText(server.url, cookies, `/app/teams/${team.slug}/knowledge`);
    expect(page).toMatch(/Who can read/);
    expect(page).toMatch(/given read access/);
    const person = await pageText(server.url, cookies, `/app/teams/${team.slug}/people/ozan`);
    expect(person).toMatch(/Open notes/);
    // A member sees their own card, not another person's.
    const ozanCookies = await devLogin(server.url, ozan.username);
    expect(await pageText(server.url, ozanCookies, `/app/teams/${team.slug}/people/ozan`)).toMatch(/Open notes/);
    expect(await pageText(server.url, ozanCookies, `/app/teams/${team.slug}/people/deniz`)).not.toMatch(/Restricted record/);
    // A member cannot restrict.
    const denied = await postForm(server.url, ozanCookies, `/app/teams/${team.slug}/knowledge/${open.itemId}/access`, { op: 'unrestrict' });
    expect(denied.headers.get('location') ?? '').toMatch(/error=/);
    await postForm(server.url, cookies, `/app/teams/${team.slug}/knowledge/${open.itemId}/access`, { op: 'unrestrict' });
    expect((await server.db.select().from(knowledgeItems).where(eq(knowledgeItems.id, open.itemId)))[0]!.restrictedAt).toBeNull();
  });
});
