import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectDb, type Connection, type Db } from '../src/db';
import { activity, agentInstallations, memberships, projects, teams, tokens, users } from '../src/db/schema';
import { createProjectFromAgent, credentialFreeRepositoryIdentity } from '../src/domain/projectPlanning';
import { loadEnv } from '../src/env';
import { generatePat } from '../src/auth/pat';
import { withEntitlements } from '../src/lib/entitlements';
import type { AgentGrant } from '../src/lib/grants';
import { setSecurityPrincipal, withSecurityHooks } from '../src/lib/securityHooks';

let connection: Connection;
let dataDir: string;
let ownerId: string;
let memberId: string;
let outsiderId: string;
let teamId: string;
let otherTeamId: string;
let ownerGrant: AgentGrant;

async function grantFor(userId: string, scope: 'personal' | 'team' = 'team', target = teamId): Promise<AgentGrant> {
  const generated = generatePat();
  const [credential] = await connection.db.insert(tokens).values({ userId, name: 'planning fixture', scope, teamId: scope === 'team' ? target : null, tokenHash: generated.hash, prefix: generated.prefix }).returning();
  return {
    tokenId: credential!.id, scope, teamId: scope === 'team' ? target : null,
    teamSlug: scope === 'team' ? 'planning' : null, teamName: scope === 'team' ? 'Planning' : null,
    projectId: null, projectSlug: null, projectName: null, installationId: null,
    installationName: null, deviceLabel: null, companionInstallationId: null, clientType: null,
  };
}

const input = (identity = 'github.com/example/planning', name = 'Planning project') => ({ team: 'planning', name, repository_identity: identity });
const create = (identity?: string, name?: string, grant = ownerGrant, userId = ownerId) => createProjectFromAgent(connection.db, userId, input(identity, name), grant);

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-project-planning-'));
  connection = await connectDb(loadEnv({ nodeEnv: 'test', databaseUrl: undefined, pgliteDir: dataDir }));
  const accounts = await connection.db.insert(users).values([{ username: 'planning-owner' }, { username: 'planning-member' }, { username: 'planning-outsider' }]).returning();
  [ownerId, memberId, outsiderId] = accounts.map((row) => row.id) as [string, string, string];
  const workspaces = await connection.db.insert(teams).values([{ name: 'Planning', slug: 'planning', createdBy: ownerId }, { name: 'Other', slug: 'planning-other', createdBy: outsiderId }]).returning();
  [teamId, otherTeamId] = workspaces.map((row) => row.id) as [string, string];
  await connection.db.insert(memberships).values([{ teamId, userId: ownerId, role: 'owner' }, { teamId, userId: memberId, role: 'member' }, { teamId: otherTeamId, userId: outsiderId, role: 'owner' }]);
  ownerGrant = await grantFor(ownerId);
});

afterAll(async () => { await connection?.close(); if (dataDir) rmSync(dataDir, { recursive: true, force: true }); });

describe('explicit MCP project planning', () => {
  it('converges concurrent transport aliases and never renames or duplicates activity on retry', async () => {
    const results = await Promise.all([
      create('https://GitHub.com/Example/Planning.git'),
      create('git@github.com:example/planning.git'),
      create('ssh://git@github.com:22/example/planning.git'),
    ]);
    expect(results.every((result) => !('error' in result))).toBe(true);
    const successes = results.map((result) => {
      if ('error' in result) throw Error(result.error);
      return result;
    });
    expect(new Set(successes.map((result) => result.project.id)).size).toBe(1);
    expect(successes.filter((result) => result.created)).toHaveLength(1);
    expect(successes[0]!.project.repositoryIdentity).toBe('github.com/example/planning');
    const retry = await create('github.com/example/planning', 'A changed name');
    expect(retry).toMatchObject({ created: false, reused: true, execution_requested: false, project: { name: 'Planning project' } });
    const events = await connection.db.select().from(activity).where(eq(activity.projectId, successes[0]!.project.id));
    expect(events).toHaveLength(1);
  });

  it('keeps two same-basename repositories distinct and returns stable ids/slugs', async () => {
    const first = await create('github.com/one/api', 'API');
    const second = await create('github.com/two/api', 'API');
    if ('error' in first || 'error' in second) throw Error('expected projects');
    expect(first.project.id).not.toBe(second.project.id);
    expect(first.project.slug).not.toBe(second.project.slug);
    expect(await create('https://github.com/two/api.git', 'API')).toMatchObject({ created: false, project: second.project });
  });

  it.each([
    '/Users/person/project', './project', '../project', 'C:\\src\\project', '\\\\server\\share', 'file:///tmp/repo', 'owner/repo', 'docs/backend/service',
    'https://user@github.com/one/api', 'https://git:password@github.com/one/api', 'git@github.com:one/api?token=anything',
    'https://github.com/one/api?token=anything', 'https://github.com/one/api#secret', 'https://github.com/one/%2e%2e/api',
    'github.com/one/ghp_123456789012345678901234567890', 'https://github.com/one/%73k-123456789012345678901234',
  ])('refuses unsafe or non-remote identity without storing it: %s', async (identity) => {
    const before = await connection.db.select({ n: count() }).from(projects);
    expect(await create(identity)).toHaveProperty('error');
    expect(await connection.db.select({ n: count() }).from(projects)).toEqual(before);
  });

  it('retains ports and accepts canonical and Git remote aliases without fetching them', () => {
    expect(credentialFreeRepositoryIdentity('https://git.example:8443/team/api.git')).toBe('git.example:8443/team/api');
    expect(credentialFreeRepositoryIdentity('git.example:8443/team/api')).toBe('git.example:8443/team/api');
    expect(credentialFreeRepositoryIdentity('ssh://git@git.example:7999/team/api')).toBe('git.example:7999/team/api');
  });

  it('requires current owner membership and the exact workspace grant', async () => {
    expect(await create(undefined, undefined, await grantFor(memberId), memberId)).toHaveProperty('error');
    expect(await create(undefined, undefined, await grantFor(outsiderId, 'team', otherTeamId), outsiderId)).toHaveProperty('error');
    expect(await create(undefined, undefined, { ...ownerGrant, teamId: null })).toHaveProperty('error');
    const projectGrant = { ...ownerGrant, scope: 'project' as const, projectId: randomUUID() };
    expect(await create(undefined, undefined, projectGrant)).toHaveProperty('error');
    expect(await create(undefined, undefined, { ...ownerGrant, accessMode: 'analyst' })).toHaveProperty('error');
    expect(await create(undefined, undefined, { ...ownerGrant, execution: {} as NonNullable<AgentGrant['execution']> })).toHaveProperty('error');
  });

  it('rechecks active credentials and installation after selecting the workspace', async () => {
    const expired = await grantFor(ownerId);
    await connection.db.update(tokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(tokens.id, expired.tokenId));
    expect(await create(undefined, undefined, expired)).toHaveProperty('error');
    const revoked = await grantFor(ownerId);
    await connection.db.update(tokens).set({ revokedAt: new Date() }).where(eq(tokens.id, revoked.tokenId));
    expect(await create(undefined, undefined, revoked)).toHaveProperty('error');
    const installed = await grantFor(ownerId);
    const [installation] = await connection.db.insert(agentInstallations).values({ userId: ownerId, tokenId: installed.tokenId, name: 'Revoked planner', clientType: 'codex', deviceFingerprint: 'planning-fixture', revokedAt: new Date() }).returning();
    expect(await create(undefined, undefined, { ...installed, installationId: installation!.id })).toHaveProperty('error');
  });

  it('refuses stale grant metadata and unactivated setup credentials without creating a project', async () => {
    const pending = await grantFor(ownerId);
    await connection.db.update(tokens).set({ setupExpiresAt: new Date(Date.now() + 60_000) }).where(eq(tokens.id, pending.tokenId));
    expect(await create('github.com/example/unactivated', 'Pending connection', pending)).toHaveProperty('error');
    await connection.db.update(tokens).set({ activatedAt: new Date() }).where(eq(tokens.id, pending.tokenId));
    expect(await create('github.com/example/activated', 'Activated connection', pending)).toMatchObject({ created: true });

    const moved = await grantFor(ownerId);
    await connection.db.update(tokens).set({ teamId: otherTeamId }).where(eq(tokens.id, moved.tokenId));
    expect(await create('github.com/example/moved-token', 'Changed workspace', moved)).toHaveProperty('error');

    const personal = await grantFor(ownerId, 'personal');
    await connection.db.update(tokens).set({ scope: 'team', teamId }).where(eq(tokens.id, personal.tokenId));
    expect(await create('github.com/example/changed-scope', 'Changed scope', personal)).toHaveProperty('error');
    expect(await create('github.com/example/incorrect-metadata', 'Incorrect metadata', { ...ownerGrant, projectId: randomUUID() })).toHaveProperty('error');

    for (const identity of ['unactivated', 'moved-token', 'changed-scope', 'incorrect-metadata']) {
      expect(await connection.db.select().from(projects).where(eq(projects.repositoryIdentity, `github.com/example/${identity}`))).toEqual([]);
    }
  });

  it('checks the composition project_plan action inside the transaction', async () => {
    const observed: Record<string, unknown>[] = [];
    const result = await withSecurityHooks({ authorize: async (_db, _principal, operation, args) => { observed.push({ operation, ...args }); return 'Organization planning denied.'; } }, async () => {
      setSecurityPrincipal({ userId: ownerId, tokenId: ownerGrant.tokenId, path: '/mcp', method: 'POST' });
      return create('github.com/example/denied');
    });
    expect(result).toEqual({ error: 'Organization planning denied.' });
    expect(observed).toEqual([{ operation: 'project_plan', team_id: teamId }]);
    expect(await connection.db.select().from(projects).where(eq(projects.repositoryIdentity, 'github.com/example/denied'))).toEqual([]);
  });

  it('rechecks an owner role changed after pre-resolution', async () => {
    const db = connection.db;
    const racingDb = new Proxy(db, { get(target, key, receiver) {
      if (key === 'transaction') return async (callback: Parameters<Db['transaction']>[0]) => {
        await db.update(memberships).set({ role: 'member' }).where(eq(memberships.userId, ownerId));
        return db.transaction(callback);
      };
      const value = Reflect.get(target, key, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    try { expect(await createProjectFromAgent(racingDb, ownerId, input('github.com/example/stale-owner'), ownerGrant)).toHaveProperty('error'); }
    finally { await db.update(memberships).set({ role: 'owner' }).where(eq(memberships.userId, ownerId)); }
  });

  it('keeps the hosted project ceiling and permits exact reuse at the ceiling', async () => {
    const existing = await create('github.com/example/planning');
    const [{ n }] = await connection.db.select({ n: count() }).from(projects).where(eq(projects.teamId, teamId));
    await withEntitlements(async (_db, _team, base) => ({ ...base, maxProjects: Number(n) }), async () => {
      expect(await create('github.com/example/over-limit')).toMatchObject({ error: expect.stringContaining('Project limit reached') });
      expect(await create('github.com/example/planning')).toMatchObject(existing && !('error' in existing) ? { created: false, project: existing.project } : {});
    }, true, false);
  });

  it('requires a workspace choice for a personal connection reaching several memberships', async () => {
    await connection.db.insert(memberships).values({ teamId: otherTeamId, userId: ownerId, role: 'member' });
    const personal = await grantFor(ownerId, 'personal');
    const { team: _team, ...withoutTeam } = input('github.com/example/ambiguous');
    expect(await createProjectFromAgent(connection.db, ownerId, withoutTeam, personal)).toMatchObject({ error: expect.stringContaining('more than one workspace') });
    expect(await create('github.com/example/personal', 'Personal connection', personal)).toMatchObject({ created: true });
  });
});
