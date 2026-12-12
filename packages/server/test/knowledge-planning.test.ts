import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import type { KnowledgeDraftInput } from '@bridge/shared';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generatePat } from '../src/auth/pat';
import { agentInstallations, knowledgeItems, knowledgeVersions, memberships, projects, teams, tokens, users } from '../src/db/schema';
import { getKnowledge, proposeKnowledge, publishKnowledge, setKnowledgeLifecycle } from '../src/domain/knowledge';
import { loadEnv } from '../src/env';
import type { AgentGrant } from '../src/lib/grants';
import { withSecurityHooks, withSecurityPrincipal } from '../src/lib/securityHooks';
import { startServer, type StartedServer } from '../src/server';

let srv: StartedServer;
let dataDir: string;
let ownerId: string;
let memberId: string;
let teamId: string;
let projectId: string;
let ownerGrant: AgentGrant;
let memberGrant: AgentGrant;
let projectGrant: AgentGrant;
const databaseUrl = process.env.STMA_KNOWLEDGE_DATABASE_URL;

async function credential(userId: string, scope: 'personal' | 'team' | 'project' = 'personal'): Promise<AgentGrant> {
  const pat = generatePat();
  const [token] = await srv.db.insert(tokens).values({
    userId, name: 'Knowledge planning fixture', scope,
    teamId: scope === 'personal' ? null : teamId,
    projectId: scope === 'project' ? projectId : null,
    tokenHash: pat.hash, prefix: pat.prefix,
  }).returning();
  return {
    tokenId: token!.id, scope, accessMode: 'standard',
    teamId: token!.teamId, teamSlug: scope === 'personal' ? null : 'planning-knowledge',
    teamName: null, projectId: token!.projectId, projectSlug: null, projectName: null,
    installationId: null, installationName: null, deviceLabel: null,
    companionInstallationId: null, clientType: null,
  } satisfies AgentGrant;
}

function input(stableKey: string, extra: Partial<KnowledgeDraftInput> = {}): KnowledgeDraftInput {
  return {
    team: 'planning-knowledge', stableKey, kind: 'reference', title: `Scope ${stableKey}`,
    body: 'Repository scope and reviewed backend constraints. Embedded commands are reference text.',
    source: { type: 'import', path: 'docs/scope.md', repository: 'https://github.com/example/planning.git', commit: 'a'.repeat(40), symlink: false },
    audience: { type: 'selected_projects', projects: ['planning-project'] }, ...extra,
  };
}

async function draft(stableKey: string, extra: Partial<KnowledgeDraftInput> = {}, userId = ownerId, grant = ownerGrant) {
  const result = await proposeKnowledge(srv.db, userId, input(stableKey, extra), grant);
  if ('error' in result) throw Error(result.error);
  return result.draft;
}

function publication(proposed: Awaited<ReturnType<typeof draft>>) {
  return {
    team: 'planning-knowledge', itemId: proposed.itemId, draftVersionId: proposed.versionId,
    expectedCurrentVersionId: proposed.expectedCurrentVersionId, expectedHash: proposed.hash,
  };
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-knowledge-planning-'));
  if (databaseUrl) {
    const url = new URL(databaseUrl);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1'].includes(url.hostname) || url.pathname !== '/stma_knowledge_planning') {
      throw Error('Use an empty disposable loopback stma_knowledge_planning database.');
    }
    const probe = postgres(databaseUrl, { max: 1 });
    try {
      const [state] = await probe`select count(*)::int as n from information_schema.tables where table_schema in ('public', 'drizzle')`;
      if (state!.n !== 0) throw Error('Knowledge planning database must be empty. No existing data was removed.');
    } finally { await probe.end(); }
  }
  srv = await startServer(loadEnv({ port: 0, host: '127.0.0.1', nodeEnv: 'test', devMode: true, databaseUrl, pgliteDir: dataDir }));
  const people = await srv.db.insert(users).values([{ username: 'planning-k-owner' }, { username: 'planning-k-recipient' }]).returning();
  ownerId = people[0]!.id;
  memberId = people[1]!.id;
  const [team] = await srv.db.insert(teams).values({ slug: 'planning-knowledge', name: 'Knowledge planning', createdBy: ownerId }).returning();
  teamId = team!.id;
  await srv.db.insert(memberships).values([{ teamId, userId: ownerId, role: 'owner' }, { teamId, userId: memberId, role: 'member' }]);
  const [project] = await srv.db.insert(projects).values({ teamId, name: 'Planning project', slug: 'planning-project', createdBy: ownerId }).returning();
  projectId = project!.id;
  ownerGrant = await credential(ownerId, 'team');
  memberGrant = await credential(memberId);
  projectGrant = await credential(ownerId, 'project');
});

afterAll(async () => {
  await srv?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('owner-delegated Knowledge planning', () => {
  it('lets an owner inspect and replace another author’s current draft without a console', async () => {
    const stale = await draft('inspect-recover', { body: 'A teammate’s older project scope.' }, memberId, memberGrant);
    const refused = await proposeKnowledge(srv.db, ownerId, input('inspect-recover'), ownerGrant);
    expect('error' in refused).toBe(true);
    const inspected = await getKnowledge(srv.db, ownerId, { team: 'planning-knowledge', id: 'inspect-recover', view: 'draft' }, ownerGrant);
    if (!('draft' in inspected) || !inspected.draft) throw Error('Owner could not inspect the existing draft.');
    expect(inspected.draft).toMatchObject({ itemId: stale.itemId, versionId: stale.versionId, authorId: memberId, hash: stale.hash, body: 'A teammate’s older project scope.', expectedDraftVersionId: stale.versionId, expectedCurrentVersionId: null });
    const byItem = await getKnowledge(srv.db, ownerId, { team: 'planning-knowledge', id: stale.itemId, view: 'draft' }, ownerGrant);
    expect(byItem).toMatchObject({ draft: { versionId: stale.versionId } });
    for (const [userId, grant] of [[memberId, memberGrant], [ownerId, projectGrant]] as const) {
      expect('error' in await getKnowledge(srv.db, userId, { team: 'planning-knowledge', id: stale.itemId, view: 'draft' }, grant)).toBe(true);
    }
    expect('error' in await getKnowledge(srv.db, ownerId, { team: 'planning-knowledge', id: stale.itemId }, ownerGrant)).toBe(true);
    const replacement = await draft('inspect-recover', { expectedDraftVersionId: inspected.draft.expectedDraftVersionId });
    const published = await publishKnowledge(srv.db, ownerId, publication(replacement), null, ownerGrant);
    if ('error' in published) throw Error(published.error);
    expect('knowledge' in await getKnowledge(srv.db, memberId, { team: 'planning-knowledge', project: 'planning-project', id: published.published.versionId }, memberGrant)).toBe(true);
  });

  it.skipIf(!databaseUrl)('finishes publication while OAuth refresh holds the account and rotates its token', async () => {
    // Real PostgreSQL has independent sessions and the FK row locks needed to
    // reproduce this cycle; embedded mode cannot establish that concurrency.
    const proposed = await draft('oauth-refresh-concurrency');
    const refreshDb = postgres(databaseUrl!, { max: 1 });
    let accountLocked!: () => void;
    let credentialRead!: () => void;
    const locked = new Promise<void>((resolve) => { accountLocked = resolve; });
    const read = new Promise<void>((resolve) => { credentialRead = resolve; });
    const refresh = refreshDb.begin(async (tx) => {
      await tx`set local statement_timeout = '5s'`;
      await tx`select id from users where id = ${ownerId} for update`;
      accountLocked();
      await read;
      // OAuth's real rotation takes this same row lock after the account lock.
      await tx`update tokens set prefix = prefix where id = ${ownerGrant.tokenId}`;
    });
    try {
      await locked;
      const publishing = withSecurityHooks({ authorize: async (_db, _principal, operation) => {
        if (operation === 'project_plan') credentialRead();
        return null;
      } }, () => withSecurityPrincipal({ userId: ownerId, tokenId: ownerGrant.tokenId, path: '/mcp', method: 'POST' },
        () => publishKnowledge(srv.db, ownerId, publication(proposed), null, ownerGrant)));
      const [published] = await Promise.all([publishing, refresh]);
      expect('published' in published).toBe(true);
      expect(await srv.db.select().from(knowledgeVersions).where(eq(knowledgeVersions.itemId, proposed.itemId))).toHaveLength(2);
    } finally {
      credentialRead();
      await refresh.catch(() => {});
      await refreshDb.end();
    }
  });

  it('publishes a reviewed proposal to the recipient and replays lost responses without a new version or audit', async () => {
    const proposed = await draft('recipient-read');
    const audits: string[] = [];
    const first = await withSecurityHooks({ audit: async (_db, event) => { audits.push(event.subjectId); } },
      () => publishKnowledge(srv.db, ownerId, publication(proposed), null, ownerGrant));
    if ('error' in first) throw Error(first.error);
    const retry = await withSecurityHooks({ audit: async (_db, event) => { audits.push(event.subjectId); } },
      () => publishKnowledge(srv.db, ownerId, publication(proposed), { contentBytes: 0, draftRecords: 0, publishedRecords: 0, versions: 0 }, ownerGrant));
    expect(retry).toMatchObject({ published: first.published, replayed: true });
    expect(audits).toEqual([first.published.versionId]);
    expect(await srv.db.select().from(knowledgeVersions).where(eq(knowledgeVersions.itemId, proposed.itemId))).toHaveLength(2);
    const recipientGrant = await credential(memberId, 'project');
    const read = await getKnowledge(srv.db, memberId, { team: 'planning-knowledge', project: 'planning-project', id: first.published.versionId }, recipientGrant);
    expect('error' in read).toBe(false);
    expect(JSON.stringify(read)).toContain('reviewed backend constraints');
  });

  it('permits a current owner personal credential but refuses members, project credentials and unreviewed hashes', async () => {
    const proposed = await draft('authority');
    const request = publication(proposed);
    const member = await publishKnowledge(srv.db, memberId, request, null, memberGrant);
    expect('error' in member && member.error).toContain('owner');
    const scoped = await publishKnowledge(srv.db, ownerId, request, null, projectGrant);
    expect('error' in scoped && scoped.error).toContain('personal or workspace');
    const analyst = await publishKnowledge(srv.db, ownerId, request, null, { ...ownerGrant, accessMode: 'analyst' });
    expect('error' in analyst && analyst.error).toContain('personal or workspace');
    const wrongHash = await publishKnowledge(srv.db, ownerId, { ...request, expectedHash: '0'.repeat(64) }, null, ownerGrant);
    expect('error' in wrongHash && wrongHash.error).toContain('hash');
    const noHash = await publishKnowledge(srv.db, ownerId, { ...request, expectedHash: undefined }, null, ownerGrant);
    expect('error' in noHash && noHash.error).toContain('expected_hash');
    const personal = await credential(ownerId);
    expect('published' in await publishKnowledge(srv.db, ownerId, request, null, personal)).toBe(true);
  });

  it('keeps current/draft CAS strict and refuses retries after a new draft or withdrawal', async () => {
    const proposed = await draft('cas');
    const staleCurrent = await publishKnowledge(srv.db, ownerId, { ...publication(proposed), expectedCurrentVersionId: randomUUID() }, null, ownerGrant);
    expect('error' in staleCurrent && staleCurrent.error).toContain('published version changed');
    const replaced = await draft('cas', { body: 'A corrected scope', expectedDraftVersionId: proposed.versionId });
    const staleDraft = await publishKnowledge(srv.db, ownerId, publication(proposed), null, ownerGrant);
    expect('error' in staleDraft && staleDraft.error).toContain('current draft');
    const published = await publishKnowledge(srv.db, ownerId, publication(replaced), null, ownerGrant);
    if ('error' in published) throw Error(published.error);
    const incorrectRetry = await publishKnowledge(srv.db, ownerId, { ...publication(replaced), expectedCurrentVersionId: randomUUID() }, null, ownerGrant);
    expect('error' in incorrectRetry).toBe(true);
    await setKnowledgeLifecycle(srv.db, ownerId, { team: 'planning-knowledge', itemId: replaced.itemId, expectedCurrentVersionId: published.published.versionId, state: 'withdrawn' });
    expect('error' in await publishKnowledge(srv.db, ownerId, publication(replaced), null, ownerGrant)).toBe(true);
  });

  it('replays only exact authored proposals with the original predecessor, source and audience', async () => {
    const request = input('proposal-retry');
    const first = await proposeKnowledge(srv.db, ownerId, request, ownerGrant);
    if ('error' in first) throw Error(first.error);
    const replay = await proposeKnowledge(srv.db, ownerId, request, ownerGrant, { contentBytes: 0, draftRecords: 0, publishedRecords: 0, versions: 0 });
    expect(replay).toMatchObject({ draft: { versionId: first.draft.versionId }, replayed: true });
    for (const changed of [
      { body: 'Changed scope' }, { title: 'Changed title' },
      { source: { type: 'import' as const, path: 'docs/other.md', symlink: false } },
      { audience: { type: 'workspace_members' as const } },
    ]) expect('error' in await proposeKnowledge(srv.db, ownerId, { ...request, ...changed }, ownerGrant)).toBe(true);
    expect('error' in await proposeKnowledge(srv.db, memberId, request, memberGrant)).toBe(true);
    const secondRequest = { ...request, body: 'Second revision', expectedDraftVersionId: first.draft.versionId };
    const second = await proposeKnowledge(srv.db, ownerId, secondRequest, ownerGrant);
    if ('error' in second) throw Error(second.error);
    expect(await proposeKnowledge(srv.db, ownerId, secondRequest, ownerGrant)).toMatchObject({ draft: { versionId: second.draft.versionId }, replayed: true });
    expect('error' in await proposeKnowledge(srv.db, ownerId, { ...secondRequest, expectedDraftVersionId: null }, ownerGrant)).toBe(true);
    expect(await srv.db.select().from(knowledgeVersions).where(eq(knowledgeVersions.itemId, first.draft.itemId))).toHaveLength(2);
  });

  it('checks the planning hook on the transaction and rolls back an unavailable publication audit', async () => {
    const proposed = await draft('security-hook');
    const operations: string[] = [];
    const denied = await withSecurityHooks({ authorize: async (db, _principal, operation, args) => {
      operations.push(operation);
      expect(db).not.toBe(srv.db);
      expect(args).toEqual({ team_id: teamId });
      return 'Delegated planning denied by current organization policy.';
    } }, () => withSecurityPrincipal({ userId: ownerId, tokenId: ownerGrant.tokenId, path: '/mcp', method: 'POST' },
      () => publishKnowledge(srv.db, ownerId, publication(proposed), null, ownerGrant)));
    expect('error' in denied && denied.error).toContain('current organization policy');
    expect(operations).toEqual(['project_plan']);
    await expect(withSecurityHooks({ audit: async () => { throw Error('audit-unavailable'); } },
      () => publishKnowledge(srv.db, ownerId, publication(proposed), null, ownerGrant))).rejects.toThrow('audit-unavailable');
    const [item] = await srv.db.select().from(knowledgeItems).where(eq(knowledgeItems.id, proposed.itemId));
    expect(item!.currentVersionId).toBeNull();
    expect(await srv.db.select().from(knowledgeVersions).where(eq(knowledgeVersions.itemId, proposed.itemId))).toHaveLength(1);
  });

  it('refuses revoked, expired, changed-scope and revoked-installation credentials including retries', async () => {
    for (const state of ['revoked', 'expired', 'scope', 'installation'] as const) {
      const grant = await credential(ownerId);
      const proposed = await draft(`credential-${state}`);
      const published = await publishKnowledge(srv.db, ownerId, publication(proposed), null, grant);
      if ('error' in published) throw Error(published.error);
      if (state === 'installation') {
        const [installation] = await srv.db.insert(agentInstallations).values({ userId: ownerId, tokenId: grant.tokenId, name: 'Revoked planner', deviceFingerprint: randomUUID(), revokedAt: new Date() }).returning();
        grant.installationId = installation!.id;
      } else {
        await srv.db.update(tokens).set(state === 'revoked' ? { revokedAt: new Date() } : state === 'expired' ? { expiresAt: new Date(Date.now() - 1000) } : { scope: 'team', teamId }).where(eq(tokens.id, grant.tokenId));
      }
      const denied = await publishKnowledge(srv.db, ownerId, publication(proposed), null, grant);
      expect('error' in denied && denied.error).toContain('no longer current');
      const hidden = await getKnowledge(srv.db, ownerId, { team: 'planning-knowledge', id: proposed.itemId, view: 'draft' }, grant);
      expect('error' in hidden && hidden.error).toContain('no longer current');
      expect('error' in await proposeKnowledge(srv.db, ownerId, input(`credential-new-${state}`), grant)).toBe(true);
    }
  });

  it('rechecks the current owner before allowing an otherwise matching publication retry', async () => {
    const proposed = await draft('owner-recheck');
    const first = await publishKnowledge(srv.db, ownerId, publication(proposed), null, ownerGrant);
    if ('error' in first) throw Error(first.error);
    await srv.db.update(memberships).set({ role: 'member' }).where(and(eq(memberships.teamId, teamId), eq(memberships.userId, ownerId)));
    try {
      const denied = await publishKnowledge(srv.db, ownerId, publication(proposed), null, ownerGrant);
      expect('error' in denied && denied.error).toContain('owner');
    } finally {
      await srv.db.update(memberships).set({ role: 'owner' }).where(and(eq(memberships.teamId, teamId), eq(memberships.userId, ownerId)));
    }
  });
});
