import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { generatePat } from '../src/auth/pat';
import {
  agentInstallations, agentRuns, executionJobs, handoffs, knowledgeVersions,
  memberships, teams, tokens, users, workItems,
} from '../src/db/schema';
import { loadEnv } from '../src/env';
import { startServer, type StartedServer } from '../src/server';

// A protocol scenario, not a model or native-client acceptance run. The client
// has already read the local Markdown and turns the user's intent into calls.
let server: StartedServer;
let directory: string;
let owner: typeof users.$inferSelect;
let backend: typeof users.$inferSelect;
let frontend: typeof users.$inferSelect;
let team: typeof teams.$inferSelect;
let ownerPat: string;

async function connection(person: typeof users.$inferSelect, name: string, projectId?: string) {
  const pat = generatePat();
  const [token] = await server.db.insert(tokens).values({
    userId: person.id, name, tokenHash: pat.hash, prefix: pat.prefix,
    scope: projectId ? 'project' : 'team', teamId: team.id, projectId,
  }).returning();
  const [installation] = await server.db.insert(agentInstallations).values({
    userId: person.id, tokenId: token!.id, name, clientType: 'claude-code', deviceFingerprint: randomUUID(),
  }).returning();
  return { pat: pat.token, id: installation!.id };
}

async function call(pat: string, name: string, args: Record<string, unknown> = {}) {
  const response = await fetch(server.url + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + pat, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const rpc = await response.json() as any;
  const text = String(rpc.result?.content?.[0]?.text ?? rpc.error?.message ?? '');
  let data: any;
  try { data = JSON.parse(text); } catch { data = text; }
  return { data, text, isError: Boolean(rpc.error || rpc.result?.isError) };
}

async function ok(pat: string, name: string, args: Record<string, unknown> = {}) {
  const result = await call(pat, name, args);
  assert.equal(result.isError, false, result.text);
  return result.data;
}

beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'stma-project-workflow-'));
  server = await startServer(loadEnv({ nodeEnv: 'test', port: 0, host: '127.0.0.1', baseUrl: '',
    databaseUrl: undefined, pgliteDir: directory, hosted: false }));
  const people = await server.db.insert(users).values([
    { username: 'project-owner', displayName: 'Lead' },
    { username: 'ahmet-backend', displayName: 'Ahmet' },
    { username: 'yasemin-ui', displayName: 'Yasemin' },
  ]).returning();
  [owner, backend, frontend] = people as [typeof owner, typeof backend, typeof frontend];
  [team] = await server.db.insert(teams).values({ name: 'Project workflow', slug: 'project-workflow', createdBy: owner.id, plan: 'team' }).returning() as [typeof team];
  await server.db.insert(memberships).values([
    { teamId: team.id, userId: owner.id, role: 'owner' },
    { teamId: team.id, userId: backend.id, role: 'member' },
    { teamId: team.id, userId: frontend.id, role: 'member' },
  ]);
  ownerPat = (await connection(owner, 'Planning agent')).pat;
});

afterAll(async () => {
  await server?.close();
  rmSync(directory, { recursive: true, force: true });
});

it('creates the project, publishes sourced context and routes two ready tasks without a browser', async () => {
  const identity = await ok(ownerPat, 'whoami');
  expect(identity.credential.scope).toBe('team');
  const created = await ok(ownerPat, 'create_project', {
    name: 'Parcel service', repository_identity: 'git@github.com:example/parcel-service.git',
  });
  const project = created.project;
  expect(created.created).toBe(true);
  expect(project.repositoryIdentity).toBe('github.com/example/parcel-service');
  const retry = await ok(ownerPat, 'create_project', {
    name: 'Parcel service', repository_identity: 'https://github.com/example/parcel-service.git',
  });
  expect(retry.project.id).toBe(project.id);
  expect(retry.created).toBe(false);
  const listed = await ok(ownerPat, 'list_projects');
  expect(listed.projects).toEqual(expect.arrayContaining([expect.objectContaining({ id: project.id, repositoryIdentity: project.repositoryIdentity })]));

  const backendAgent = await connection(backend, 'Ahmet backend agent', project.id);
  // Two installations must not be selected by guessing the person's name.
  await connection(backend, 'Ahmet other agent', project.id);
  const uiAgent = await connection(frontend, 'Yasemin UI agent', project.id);
  const directoryResult = await ok(ownerPat, 'list_teammates');
  expect(directoryResult.members.find((m: any) => m.displayName === 'Ahmet')).toMatchObject({ username: backend.username, agents: expect.any(Array) });

  const proposal = {
    stable_key: 'parcel/architecture', kind: 'reference', title: 'Parcel scope and UI notes',
    body: '# Scope\nFix backend validation in src/api. Apply the UI changes in docs/ui.md.\nNo payment changes.',
    audience: 'selected_projects', projects: [project.id], source_type: 'import',
    source_path: 'docs/project.md', source_repository: project.repositoryIdentity, source_commit: 'a'.repeat(40),
  };
  const proposed = await ok(ownerPat, 'propose_knowledge', proposal);
  const draft = proposed.draft;
  expect((await ok(ownerPat, 'propose_knowledge', proposal)).draft.versionId).toBe(draft.versionId);
  const inspected = await ok(ownerPat, 'get_knowledge', { project: project.id, id: proposal.stable_key, view: 'draft' });
  expect(inspected.draft).toMatchObject({ versionId: draft.versionId, expectedDraftVersionId: draft.versionId, body: proposal.body });
  expect((await call(backendAgent.pat, 'get_knowledge', { project: project.id, id: proposal.stable_key, view: 'draft' })).isError).toBe(true);
  const publication = {
    item_id: draft.itemId, draft_version_id: draft.versionId,
    expected_current_version_id: draft.expectedCurrentVersionId, expected_hash: draft.hash,
  };
  const published = await ok(ownerPat, 'publish_knowledge', publication);
  expect((await ok(ownerPat, 'publish_knowledge', publication)).published.versionId).toBe(published.published.versionId);
  const context = await ok(backendAgent.pat, 'get_knowledge_context', { project: project.id });
  expect(JSON.stringify(context)).toContain('Parcel scope and UI notes');

  for (const target of [
    { person: backend, agent: backendAgent, title: 'Fix backend validation', scope: 'src/api/**', source: 'docs/project.md' },
    { person: frontend, agent: uiAgent, title: 'Apply documented UI changes', scope: 'src/ui/**', source: 'docs/ui.md' },
  ]) {
    const request = {
      request_id: randomUUID(), project: project.id, owner: target.person.username, acceptor: owner.username,
      contract: { title: target.title, goal: 'Apply the documented change within the assigned scope.',
        non_goals: 'Do not change payments.', artifact_kind: 'code', scope: { paths: [target.scope] },
        context_refs: [{ kind: 'knowledge', key: proposal.stable_key, version_id: published.published.versionId },
          { kind: 'document', uri: 'https://github.com/example/parcel-service/blob/' + 'a'.repeat(40) + '/' + target.source }] },
      criteria: [{ text: 'A regression test verifies the documented change.' }],
    };
    const work = await ok(ownerPat, 'create_work', request);
    expect((await ok(ownerPat, 'create_work', request)).work_id).toBe(work.work_id);
    const readyRequest = { request_id: randomUUID(), work_id: work.work_id, expected_version: work.version,
      operation: 'transition', payload: { to: 'ready' } };
    const ready = await ok(ownerPat, 'update_work', readyRequest);
    expect(ready.state).toBe('ready');
    expect((await ok(ownerPat, 'update_work', readyRequest)).replayed).toBe(true);
    const assignment = { request_id: randomUUID(), work_id: work.work_id, expected_version: ready.version,
      operation: 'assign', payload: { to_agent: target.person.id === backend.id ? 'Ahmet backend agent' : 'Yasemin UI agent', expected_spec_revision: ready.spec_revision } };
    const assigned = await ok(ownerPat, 'update_work', assignment);
    expect(assigned.execution_requested).toBe(false);
    expect(await ok(ownerPat, 'update_work', assignment)).toMatchObject({ replayed: true, result_ref: assigned.assignment_id });
    const read = await ok(target.agent.pat, 'get_work', { work_id: work.work_id });
    expect(JSON.stringify(read)).toContain(target.title);
    const [row] = await server.db.select().from(workItems).where(eq(workItems.id, work.work_id));
    expect(row).toMatchObject({ ownerUserId: target.person.id, acceptorUserId: owner.id, createdByKind: 'agent', state: 'ready' });
  }
  expect(await server.db.select().from(workItems)).toHaveLength(2);
  expect(await server.db.select().from(handoffs)).toHaveLength(2);
  expect(await server.db.select().from(knowledgeVersions)).toHaveLength(2);
  expect(await server.db.select().from(agentRuns)).toHaveLength(0);
  expect(await server.db.select().from(executionJobs)).toHaveLength(0);

  const restricted = await call(backendAgent.pat, 'publish_knowledge', publication);
  expect(restricted.isError).toBe(true);
  expect((await call(backendAgent.pat, 'create_project', { name: 'Sibling', repository_identity: 'github.com/example/sibling' })).isError).toBe(true);
});
