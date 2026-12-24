import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { connectDb, type Connection } from '../src/db';
import {
  activity, agentInstallations, debugSessions, memberships, planGrants, projects, teams, tokens,
  users, webSessions, accountTestLabels, userCountries,
} from '../src/db/schema';
import { loadEnv } from '../src/env';
import {
  parseAdminUserQuery, parseAdminWorkspaceQuery, readAdminUsers, readAdminUserUsage, readAdminWorkspaces,
} from '../src/lib/adminDirectory';

const NOW = new Date('2026-11-10T12:00:00.000Z');
const at = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
const admins = {
  adminUsernames: ['active-reviewer', 'test-account'],
  adminEmails: ['alice@example.invalid', 'bob@example.invalid'],
};

let directory: string;
let connection: Connection;
let alice: string;
let bob: string;
let granted: string;

beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'stma-admin-directory-'));
  connection = await connectDb(loadEnv({ nodeEnv: 'test', databaseUrl: undefined, pgliteDir: directory }));
  const { db } = connection;
  const accounts = await db.insert(users).values([
    { username: 'alice', displayName: 'Alice Example 100%', email: 'alice@example.invalid',
      emailVerifiedAt: at(-59), createdAt: at(-60), lastSignedInAt: at(-7), passwordHash: 'scrypt:private-password-hash' },
    { username: 'bob', email: 'bob@example.invalid', createdAt: at(-50), lastSignedInAt: at(-40), githubId: 2_140_003 },
    { username: 'active-reviewer', reviewAccessUntil: at(1), createdAt: at(-25), passwordHash: 'scrypt:private-reviewer-hash' },
    { username: 'expired-reviewer', reviewAccessUntil: NOW, createdAt: at(-24), passwordHash: '!oidc-only:marker' },
    { username: 'test-account', isTest: true, reviewAccessUntil: at(2), createdAt: at(-12) },
  ]).returning({ id: users.id, username: users.username });
  alice = accounts.find(({ username }) => username === 'alice')!.id;
  bob = accounts.find(({ username }) => username === 'bob')!.id;

  const workspaces = await db.insert(teams).values([
    { name: 'A Granted Workspace', slug: 'granted-workspace', createdAt: at(-50),
      webhookUrl: 'https://example.invalid/private-webhook', inboundToken: 'private-inbound-token' },
    { name: 'B Ended Workspace', slug: 'ended-workspace', createdAt: at(-40) },
    { name: 'C Solo Workspace', slug: 'solo-workspace', plan: 'solo', createdAt: at(-35) },
    { name: 'D Other Workspace', slug: 'other-workspace', createdAt: at(-30) },
    { name: 'E Other Workspace', slug: 'another-workspace', createdAt: at(-20) },
    { name: 'F Last Workspace', slug: 'last-workspace', createdAt: at(-10) },
  ]).returning({ id: teams.id, slug: teams.slug });
  granted = workspaces.find(({ slug }) => slug === 'granted-workspace')!.id;
  const ended = workspaces.find(({ slug }) => slug === 'ended-workspace')!.id;
  await db.insert(memberships).values([
    ...workspaces.map(({ id }) => ({ teamId: id, userId: alice, role: id === granted ? 'owner' : 'member' })),
    { teamId: ended, userId: bob },
  ]);
  await db.insert(planGrants).values([
    { teamId: granted, plan: 'team', endsAt: at(1), note: 'private-grant-note' },
    { teamId: ended, plan: 'team', endsAt: NOW },
  ]);

  const [project] = await db.insert(projects).values({
    teamId: granted, name: 'Private Project Name', slug: 'private-project',
    repositoryIdentity: 'github.com/private/repository',
  }).returning({ id: projects.id });
  await db.insert(debugSessions).values([
    { teamId: granted, projectId: project!.id, title: 'Private open work title', status: 'open' },
    { teamId: granted, projectId: project!.id, title: 'Private closed work title', status: 'resolved' },
  ]);
  const credentials = await db.insert(tokens).values([
    { userId: alice, scope: 'team', teamId: granted, name: 'private-token-name',
      tokenHash: 'private-team-token-hash', prefix: 'private-team-prefix' },
    { userId: alice, scope: 'project', teamId: granted, projectId: project!.id, name: 'private-project-token',
      tokenHash: 'private-project-token-hash', prefix: 'private-project-prefix', revokedAt: at(-1) },
    { userId: alice, scope: 'team', teamId: granted, name: 'private-unbound-token',
      tokenHash: 'private-unbound-token-hash', prefix: 'private-unbound-prefix' },
    { userId: alice, name: 'private-personal-token', tokenHash: 'private-personal-token-hash', prefix: 'private-personal-prefix' },
  ]).returning({ id: tokens.id, name: tokens.name });
  await db.insert(agentInstallations).values(credentials.filter(({ name }) => name !== 'private-unbound-token')
    .map(({ id, name }) => ({ userId: alice, tokenId: id, name, deviceFingerprint: `private-device-${name}` })));

  await db.insert(webSessions).values([
    { id: 'private-browser-session-id', userId: alice, expiresAt: at(1),
      userAgent: 'private-user-agent', lastIp: '192.0.2.10' },
    { id: 'expired-browser-session-id', userId: alice, expiresAt: NOW },
  ]);
  await db.insert(activity).values([
    { teamId: granted, projectId: project!.id, userId: alice, createdAt: at(-7), action: 'private-action', detail: 'private-activity-detail' },
    { teamId: granted, userId: alice, createdAt: at(-30), action: 'older' },
    { teamId: granted, userId: alice, createdAt: at(-90), action: 'oldest-in-window' },
    { teamId: granted, userId: alice, createdAt: at(-91), action: 'outside-window' },
    { teamId: granted, userId: alice, createdAt: at(1), action: 'future' },
    { teamId: granted, createdAt: at(-2), action: 'anonymous' },
    { teamId: ended, userId: bob, createdAt: at(-91), action: 'old' },
  ]);
});

afterAll(async () => {
  await connection?.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

const accounts = (query: Record<string, string> = {}, now = NOW) =>
  readAdminUsers(connection.db, parseAdminUserQuery(query), admins, now);
const workspaces = (query: Record<string, string> = {}, now = NOW) =>
  readAdminWorkspaces(connection.db, parseAdminWorkspaceQuery(query), now);
const usernames = async (query: Record<string, string>) => (await accounts(query)).rows.map(({ username }) => username);

it('searches literally, combines identity filters, and preserves supported operator and membership filters', async () => {
  expect(await usernames({ q: ' ALICE@EXAMPLE ' })).toEqual(['alice']);
  expect(await usernames({ q: 'example 100%' })).toEqual(['alice']);
  expect(await usernames({ q: 'GRANTED-WORKSPACE' })).toEqual(['alice']);
  expect(await usernames({ q: ' %_ ' })).toEqual([]);
  expect(await usernames({ q: "%' or true --" })).toEqual([]);
  expect(await usernames({ q: 'alice', kind: 'ordinary', verified: 'yes', membership: 'has', auth: 'password' })).toEqual(['alice']);
  expect(await usernames({ q: 'alice', verified: 'no' })).toEqual([]);
  expect(await usernames({ kind: 'review' })).toEqual(['active-reviewer']);
  expect(await usernames({ kind: 'test', auth: 'test' })).toEqual(['test-account']);
  expect(await usernames({ kind: 'ordinary', membership: 'none', auth: 'blocked' })).toEqual(['expired-reviewer']);
  expect(await usernames({ auth: 'github' })).toEqual(['bob']);
  expect(await usernames({ auth: 'admin' })).toEqual(['alice']);
  expect(await usernames({ plan: 'team' })).toEqual(['alice']);
  expect(await usernames({ plan: 'free' })).toEqual(['bob', 'alice']);
});

it('distinguishes recorded sign-ins and attributed events without returning underlying records', async () => {
  expect(await usernames({ signin: 'recent', window: '7' })).toEqual(['alice']);
  expect(await usernames({ signin: 'inactive', window: '30' })).toEqual(['bob']);
  expect(await usernames({ signin: 'recent', window: '90', sort: 'signin' })).toEqual(['alice', 'bob']);
  expect(await usernames({ signin: 'never' })).toEqual(['test-account', 'expired-reviewer', 'active-reviewer']);
  expect((await accounts({ sort: 'activity' })).rows.slice(0, 2).map(({ username }) => username)).toEqual(['alice', 'bob']);
  expect((await accounts({ sort: 'workspaces' })).rows.slice(0, 2).map(({ username }) => username)).toEqual(['alice', 'bob']);

  const result = await accounts({ q: 'alice', window: '30' });
  expect(result).toMatchObject({
    total: 5, matching: 1, page: 1, pageCount: 1, pageSize: 25,
    overview: { recent: 1, never: 3, verified: 1, review: 1, test: 1 },
  });
  const [row] = result.rows;
  expect(row?.workspaces).toHaveLength(5);
  const { workspaces: previews, ...identity } = row!;
  expect(identity).toEqual({
    id: alice, username: 'alice', displayName: 'Alice Example 100%', email: 'alice@example.invalid',
    createdAt: at(-60), emailVerifiedAt: at(-59), lastSignedInAt: at(-7), isTest: false, reviewAccessUntil: null,
    kind: 'ordinary', hasPassword: true, hasGithub: false, isAdmin: true,
    connected: true, label: null, country: null, deleted: false,
    workspaceCount: 6, activeBrowserSessions: 1, eventCount: 2, lastActivityAt: at(-7),
  });
  expect(previews.map(({ teamName }) => teamName)).toEqual([
    'A Granted Workspace', 'B Ended Workspace', 'C Solo Workspace', 'D Other Workspace', 'E Other Workspace',
  ]);
  expect(previews[0]).toEqual({ teamId: granted, teamName: 'A Granted Workspace', teamSlug: 'granted-workspace',
    teamPlan: 'free', effectivePlan: 'team', role: 'owner' });
  expect((await accounts({ q: 'last-workspace' })).matching).toBe(1);
  expect(await readAdminUserUsage(connection.db, alice, 90, NOW)).toEqual({
    workspaceCount: 6, activeBrowserSessions: 1, eventCount: 3, lastActivityAt: at(-7),
  });
  expect(await readAdminUserUsage(connection.db, bob, 7, NOW)).toEqual({
    workspaceCount: 1, activeBrowserSessions: 0, eventCount: 0, lastActivityAt: at(-91),
  });
});

it('reports workspace inventory and retained activity, applying grant expiry at the same boundary for both directories', async () => {
  const result = await workspaces({ q: 'granted WORKSPACE', plan: 'team', grant: 'active', window: '7' });
  expect(result).toMatchObject({ total: 6, matching: 1, overview: { activeGrants: 1, withActivity: 1 } });
  expect(result.rows).toEqual([{
    id: granted, name: 'A Granted Workspace', slug: 'granted-workspace', createdAt: at(-50),
    basePlan: 'free', effectivePlan: 'team', hasActiveGrant: true, grantEndsAt: at(1),
    memberCount: 1, projectCount: 1, installationCount: 2, openSessions: 1,
    events7d: 2, events30d: 3, events90d: 4, eventCount: 2, lastActivityAt: at(-2),
  }]);
  expect((await workspaces({ plan: 'free', grant: 'none', sort: 'members' })).rows[0]?.slug).toBe('ended-workspace');
  expect((await workspaces({ sort: 'activity', window: '90' })).rows.slice(0, 2)
    .map(({ slug, eventCount }) => ({ slug, eventCount }))).toEqual([
    { slug: 'granted-workspace', eventCount: 4 }, { slug: 'ended-workspace', eventCount: 0 },
  ]);
  expect((await workspaces({ q: 'granted-workspace', plan: 'team' }, at(1))).rows).toEqual([]);
  expect((await workspaces({ q: 'granted-workspace', plan: 'free', grant: 'none' }, at(1))).rows[0])
    .toMatchObject({ effectivePlan: 'free', hasActiveGrant: false, grantEndsAt: null });
  expect((await accounts({ plan: 'team' }, at(1))).rows).toEqual([]);
  expect((await accounts({ q: 'alice' }, at(1))).rows[0]?.workspaces[0]?.effectivePlan).toBe('free');
});

it('normalizes query input and caps each directory page with stable ID ordering for ties', async () => {
  expect(parseAdminUserQuery({ q: `\0 ${'A'.repeat(120)} `, page: '-5', plan: 'other', window: '31', sort: 'other' }))
    .toMatchObject({ q: 'A'.repeat(100), page: 1, plan: '', window: 30, sort: 'joined' });
  const fixtures = Array.from({ length: 27 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    name: `page-fixture-${i}`,
    createdAt: NOW,
  }));
  const { db } = connection;
  await db.insert(users).values(fixtures.map(({ id, name, createdAt }) => ({ id, username: name, createdAt })).reverse());
  await db.insert(teams).values(fixtures.map(({ id, name, createdAt }) => ({ id, name, slug: name, createdAt })).reverse());

  await db.insert(userCountries).values(fixtures.map(({ id }, i) => ({ userId: id, countryCode: i < 26 ? 'TR' : 'US' })));
  await db.insert(accountTestLabels).values({ userId: fixtures[0]!.id, actorId: alice, category: 'demo' });
  const results = await accounts({ q: 'page-fixture', joined: 'recent', tests: 'exclude', country: 'TR', page: '2' });
  expect(results).toMatchObject({ matching: 25, page: 1, pageCount: 1,
    stats: { n: 25, joined: 25, tests: 0 }, geography: [{ code: 'TR', n: 25 }, { code: 'US', n: 1 }] });
  expect(results.rows.map((r) => r.id)).toEqual(fixtures.slice(1, 26).map(({ id }) => id));
  expect((await accounts({ q: 'page-fixture', tests: 'only', country: 'TR' })).matching).toBe(1);

  for (const read of [accounts, workspaces]) {
    const first = await read({ q: 'page-fixture', page: '1' });
    const last = await read({ q: 'page-fixture', page: '9'.repeat(1000) });
    expect(first).toMatchObject({ matching: 27, page: 1, pageCount: 2, pageSize: 25 });
    expect(last).toMatchObject({ matching: 27, page: 2, pageCount: 2, pageSize: 25 });
    expect(first.rows.map(({ id }) => id)).toEqual(fixtures.slice(0, 25).map(({ id }) => id));
    expect(last.rows.map(({ id }) => id)).toEqual(fixtures.slice(25).map(({ id }) => id));
    expect(await read({ q: 'no such fixture', page: '3' }))
      .toMatchObject({ matching: 0, page: 1, pageCount: 1, rows: [] });
  }
});

it('keeps directory filters and summaries on a higher paid plan than its complimentary grant', async () => {
  const [workspace] = await connection.db.insert(teams).values({ name: 'Higher paid plan', slug: 'higher-paid-plan', createdBy: alice, plan: 'enterprise' }).returning();
  await connection.db.insert(memberships).values({ teamId: workspace!.id, userId: alice, role: 'owner' });
  await connection.db.insert(planGrants).values({ teamId: workspace!.id, plan: 'solo', endsAt: null });
  const listed = await workspaces({ q: 'higher-paid-plan', plan: 'enterprise' });
  expect(listed.rows).toHaveLength(1);
  expect(listed.rows[0]).toMatchObject({ effectivePlan: 'enterprise', basePlan: 'enterprise', hasActiveGrant: false });
  expect((await workspaces({ q: 'higher-paid-plan', plan: 'solo' })).rows).toHaveLength(0);
  expect(await usernames({ q: 'alice', plan: 'enterprise' })).toEqual(['alice']);
});

it('distinguishes pending setup, expiry and revocation from a linked installation', async () => {
  const { db } = connection;
  const [holder] = await db.insert(users).values({ username: 'new-connection' }).returning();
  const userId = holder!.id;
  const [token] = await db.insert(tokens).values({
    userId, name: 'setup', prefix: 'setup', tokenHash: 'setup-only-fixture', setupExpiresAt: at(1),
  }).returning();
  const filter = { q: 'new-connection', connection: 'has' };
  expect((await accounts(filter)).matching).toBe(0);
  const [install] = await db.insert(agentInstallations).values({
    userId, tokenId: token!.id, name: 'setup', deviceFingerprint: 'new-connection',
  }).returning();
  expect((await accounts(filter)).matching).toBe(0);
  const where = eq(tokens.id, token!.id);
  await db.update(tokens).set({ activatedAt: NOW, expiresAt: at(7) }).where(where);
  expect((await accounts(filter, at(2))).rows[0]?.connected).toBe(true);
  expect((await accounts(filter, at(7))).matching).toBe(0);
  await db.update(tokens).set({ revokedAt: NOW }).where(where);
  expect((await accounts(filter)).matching).toBe(0);
  await db.update(tokens).set({ revokedAt: null }).where(where);
  await db.update(agentInstallations).set({ revokedAt: NOW }).where(eq(agentInstallations.id, install!.id));
  expect((await accounts({ ...filter, connection: 'none' })).rows[0]?.connected).toBe(false);
});
