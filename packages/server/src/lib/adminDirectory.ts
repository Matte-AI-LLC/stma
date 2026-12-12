import {
  and, asc, count, desc, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, lte, max, not, or,
  sql, type SQL,
} from 'drizzle-orm';
import type { Db } from '../db';
import {
  activity, agentInstallations, debugSessions, memberships, planGrants, projects, teams, tokens,
  users, webSessions,
} from '../db/schema';
import type { Env } from '../env';
import { PLAN_IDS } from './entitlements';
import { planRankSql } from './planGrants';

const PAGE_SIZE = 25;
const WORKSPACE_PREVIEW_SIZE = 5;
const DAY_MS = 86_400_000;
const READ_SNAPSHOT = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

export type AdminDirectoryWindow = 7 | 30 | 90;
type QueryParams = Record<string, string | undefined>;
type AdminEnv = Pick<Env, 'adminUsernames' | 'adminEmails'>;

function choose<const T extends string>(raw: string | undefined, allowed: readonly T[], fallback: T): T {
  return allowed.find((value) => value === raw) ?? fallback;
}

function parseCommonQuery(raw: QueryParams) {
  return {
    q: (raw.q ?? '').replace(/\0/g, '').trim().slice(0, 100),
    plan: choose(raw.plan, ['', ...PLAN_IDS], ''),
    window: Number(choose(raw.window, ['7', '30', '90'], '30')) as AdminDirectoryWindow,
    page: raw.page && /^\d+$/.test(raw.page)
      ? Math.max(1, Math.min(Number(raw.page), Number.MAX_SAFE_INTEGER))
      : 1,
  };
}

export function parseAdminUserQuery(raw: QueryParams) {
  return {
    ...parseCommonQuery(raw),
    kind: choose(raw.kind, ['', 'ordinary', 'review', 'test'], ''),
    verified: choose(raw.verified, ['', 'yes', 'no'], ''),
    signin: choose(raw.signin, ['', 'recent', 'never', 'inactive'], ''),
    membership: choose(raw.membership, ['', 'has', 'none'], ''),
    auth: choose(raw.auth, ['', 'password', 'github', 'admin', 'test', 'blocked'], ''),
    sort: choose(raw.sort, ['joined', 'signin', 'workspaces', 'activity'], 'joined'),
  };
}

export function parseAdminWorkspaceQuery(raw: QueryParams) {
  return {
    ...parseCommonQuery(raw),
    grant: choose(raw.grant, ['', 'active', 'none'], ''),
    sort: choose(raw.sort, ['created', 'activity', 'members'], 'created'),
  };
}

export type AdminUserQuery = ReturnType<typeof parseAdminUserQuery>;
export type AdminWorkspaceQuery = ReturnType<typeof parseAdminWorkspaceQuery>;

const since = (now: Date, days: AdminDirectoryWindow) => new Date(now.getTime() - days * DAY_MS);
const contains = (column: typeof users.username | typeof users.email | typeof users.displayName | typeof teams.name | typeof teams.slug, q: string) =>
  sql`strpos(lower(${column}), lower(${q})) > 0`;
const countWhere = (predicate: SQL) => sql<number>`count(*) filter (where ${predicate})`.mapWith(Number);

function pagination(requested: number, matching: number) {
  const pageCount = Math.max(1, Math.ceil(matching / PAGE_SIZE));
  const page = Math.min(requested, pageCount);
  return { page, pageCount, pageSize: PAGE_SIZE };
}

// Same grant-or-base rule as grantedOrOwnPlanSql, with an explicit clock so
// the expiry boundary is identical in the overview, filters and projections.
const activeGrantJoin = (now: Date) => and(
  eq(planGrants.teamId, teams.id),
  or(isNull(planGrants.endsAt), gt(planGrants.endsAt, now)),
);
const hasActiveGrant = and(isNotNull(planGrants.teamId), sql`${planRankSql(planGrants.plan)} >= ${planRankSql(teams.plan)}`)!;
const effectivePlan = sql<string>`case when ${hasActiveGrant} then ${planGrants.plan} else ${teams.plan} end`;

// OIDC/service account markers are not usable password credentials.
const hasPassword = sql<boolean>`coalesce(${users.passwordHash} like 'scrypt:%', false)`;
const hasGithub = isNotNull(users.githubId);
const isTest = eq(users.isTest, true);
const isVerified = isNotNull(users.emailVerifiedAt);

function userPredicates(env: AdminEnv, now: Date) {
  const activeReview = gt(users.reviewAccessUntil, now);
  const ordinary = and(not(isTest), or(isNull(users.reviewAccessUntil), lte(users.reviewAccessUntil, now)))!;
  const review = and(not(isTest), activeReview)!;
  // The same rules as isAdminUser, for filtering before paging. Authorization
  // continues to use the admin route's existing guard.
  const listed = or(
    env.adminUsernames.length ? inArray(sql`lower(${users.username})`, env.adminUsernames) : undefined,
    env.adminEmails.length
      ? and(isVerified, inArray(sql`lower(trim(${users.email}))`, env.adminEmails))
      : undefined,
  );
  const isAdmin = and(ordinary, sql`coalesce(${listed ?? sql`false`}, false)`)!;
  const kind = sql<'ordinary' | 'review' | 'test'>`
    case when ${isTest} then 'test' when ${activeReview} then 'review' else 'ordinary' end`;
  return { ordinary, review, isAdmin, kind };
}

function userUsageById(db: Db, ids: string[], window: AdminDirectoryWindow, now: Date) {
  return Promise.all([
    db.select({ id: memberships.userId, n: count() }).from(memberships)
      .where(inArray(memberships.userId, ids)).groupBy(memberships.userId),
    db.select({ id: webSessions.userId, n: count() }).from(webSessions)
      .where(and(inArray(webSessions.userId, ids), gt(webSessions.expiresAt, now)))
      .groupBy(webSessions.userId),
    db.select({ id: activity.userId, n: countWhere(gte(activity.createdAt, since(now, window))), last: max(activity.createdAt) })
      .from(activity).where(and(inArray(activity.userId, ids), lte(activity.createdAt, now)))
      .groupBy(activity.userId),
  ]).then(([members, sessions, events]) => ({
    members: new Map(members.map(({ id, n }) => [id, n])),
    sessions: new Map(sessions.map(({ id, n }) => [id, n])),
    events: new Map(events.map(({ id, n, last }) => [id, { n, last }])),
  }));
}

function userUsage(usage: Awaited<ReturnType<typeof userUsageById>>, id: string) {
  return {
    workspaceCount: usage.members.get(id) ?? 0,
    activeBrowserSessions: usage.sessions.get(id) ?? 0,
    eventCount: usage.events.get(id)?.n ?? 0,
    lastActivityAt: usage.events.get(id)?.last ?? null,
  };
}

export async function readAdminUserUsage(db: Db, userId: string, window: AdminDirectoryWindow, now = new Date()) {
  return db.transaction(async (tx) => {
    const usage = await userUsageById(tx as unknown as Db, [userId], window, now);
    return userUsage(usage, userId);
  }, READ_SNAPSHOT);
}

async function membershipPreviews(db: Db, ids: string[], now: Date) {
  const ranked = db.select({
    userId: memberships.userId,
    teamId: teams.id,
    teamName: teams.name,
    teamSlug: teams.slug,
    teamPlan: teams.plan,
    effectivePlan: effectivePlan.as('effective_plan'),
    role: memberships.role,
    position: sql<number>`row_number() over (partition by ${memberships.userId} order by ${teams.name}, ${teams.id})`.as('position'),
  }).from(memberships).innerJoin(teams, eq(memberships.teamId, teams.id))
    .leftJoin(planGrants, activeGrantJoin(now)).where(inArray(memberships.userId, ids)).as('ranked_memberships');
  const rows = await db.select({
    userId: ranked.userId,
    teamId: ranked.teamId,
    teamName: ranked.teamName,
    teamSlug: ranked.teamSlug,
    teamPlan: ranked.teamPlan,
    effectivePlan: ranked.effectivePlan,
    role: ranked.role,
  }).from(ranked).where(lte(ranked.position, WORKSPACE_PREVIEW_SIZE)).orderBy(ranked.position);
  const byUser = new Map<string, Omit<(typeof rows)[number], 'userId'>[]>();
  for (const { userId, ...workspace } of rows) {
    const list = byUser.get(userId) ?? [];
    list.push(workspace);
    byUser.set(userId, list);
  }
  return byUser;
}

export async function readAdminUsers(db: Db, query: AdminUserQuery, env: AdminEnv, now = new Date()) {
  return db.transaction(async (tx) => {
    const read = tx as unknown as Db;
    const { ordinary, review, isAdmin, kind } = userPredicates(env, now);
    const recent = gte(users.lastSignedInAt, since(now, query.window));
    const never = isNull(users.lastSignedInAt);
    const hasMembership = exists(read.select({ id: memberships.userId }).from(memberships)
      .where(eq(memberships.userId, users.id)));
    const search = query.q ? or(
      contains(users.username, query.q), contains(users.email, query.q), contains(users.displayName, query.q),
      exists(read.select({ id: teams.id }).from(memberships).innerJoin(teams, eq(memberships.teamId, teams.id))
        .where(and(eq(memberships.userId, users.id), or(contains(teams.name, query.q), contains(teams.slug, query.q))))),
    ) : undefined;
    const plan = query.plan ? exists(read.select({ id: teams.id }).from(memberships)
      .innerJoin(teams, eq(memberships.teamId, teams.id)).leftJoin(planGrants, activeGrantJoin(now))
      .where(and(eq(memberships.userId, users.id), eq(effectivePlan, query.plan)))) : undefined;
    const matchingFilter = and(
      search, plan,
      query.kind ? { ordinary, review, test: isTest }[query.kind] : undefined,
      query.verified ? (query.verified === 'yes' ? isVerified : not(isVerified)) : undefined,
      query.signin ? { recent, never, inactive: lt(users.lastSignedInAt, since(now, query.window)) }[query.signin] : undefined,
      query.membership ? (query.membership === 'has' ? hasMembership : not(hasMembership)) : undefined,
      query.auth ? { password: hasPassword, github: hasGithub, admin: isAdmin, test: isTest,
        blocked: and(not(hasPassword), not(hasGithub)) }[query.auth] : undefined,
    );
    const [summary] = await read.select({
      total: count(), matching: matchingFilter ? countWhere(matchingFilter) : count(),
      verified: countWhere(isVerified), recent: countWhere(recent), never: countWhere(never),
      review: countWhere(review), test: countWhere(isTest),
    }).from(users);
    const { total, matching, ...overview } = summary!;
    const pages = pagination(query.page, matching);

    const list = read.select({
      id: users.id, username: users.username, displayName: users.displayName,
      email: users.email, emailVerifiedAt: users.emailVerifiedAt, createdAt: users.createdAt,
      lastSignedInAt: users.lastSignedInAt, isTest: users.isTest, reviewAccessUntil: users.reviewAccessUntil,
      kind, hasPassword: sql<boolean>`${hasPassword}`, hasGithub: sql<boolean>`${hasGithub}`,
      isAdmin: sql<boolean>`${isAdmin}`,
    }).from(users).where(matchingFilter).$dynamic();
    let order = desc(users.createdAt);
    if (query.sort === 'signin') order = sql`${users.lastSignedInAt} desc nulls last`;
    if (query.sort === 'workspaces') {
      const totals = read.select({ id: memberships.userId, n: sql<number>`count(*)`.as('membership_count') })
        .from(memberships).groupBy(memberships.userId).as('user_membership_totals');
      list.leftJoin(totals, eq(totals.id, users.id));
      order = sql`coalesce(${totals.n}, 0) desc`;
    }
    if (query.sort === 'activity') {
      const latest = read.select({ id: activity.userId, at: sql`max(${activity.createdAt})`.as('last_activity') })
        .from(activity).where(and(isNotNull(activity.userId), lte(activity.createdAt, now)))
        .groupBy(activity.userId).as('user_activity_order');
      list.leftJoin(latest, eq(latest.id, users.id));
      order = sql`${latest.at} desc nulls last`;
    }
    const accounts = await list.orderBy(order, asc(users.id)).limit(PAGE_SIZE).offset((pages.page - 1) * PAGE_SIZE);
    if (!accounts.length) return { ...pages, total, matching, overview, rows: [] };

    const ids = accounts.map(({ id }) => id);
    const [usage, previews] = await Promise.all([
      userUsageById(read, ids, query.window, now), membershipPreviews(read, ids, now),
    ]);
    const rows = accounts.map((account) => ({
      ...account, ...userUsage(usage, account.id), workspaces: previews.get(account.id) ?? [],
    }));
    return { ...pages, total, matching, overview, rows };
  }, READ_SNAPSHOT);
}

export async function readAdminWorkspaces(db: Db, query: AdminWorkspaceQuery, now = new Date()) {
  return db.transaction(async (tx) => {
    const read = tx as unknown as Db;
    const grant = activeGrantJoin(now);
    const matchingFilter = and(
      query.q ? or(contains(teams.name, query.q), contains(teams.slug, query.q)) : undefined,
      query.plan ? eq(effectivePlan, query.plan) : undefined,
      query.grant ? (query.grant === 'active' ? hasActiveGrant : not(hasActiveGrant)) : undefined,
    );
    const [summary] = await read.select({
      total: count(), matching: matchingFilter ? countWhere(matchingFilter) : count(),
      activeGrants: countWhere(hasActiveGrant),
      withActivity: countWhere(exists(read.select({ id: activity.teamId }).from(activity).where(and(
        eq(activity.teamId, teams.id), gte(activity.createdAt, since(now, query.window)), lte(activity.createdAt, now),
      )))),
    }).from(teams).leftJoin(planGrants, grant);
    const { total, matching, ...overview } = summary!;
    const pages = pagination(query.page, matching);

    const list = read.select({
      id: teams.id, name: teams.name, slug: teams.slug, createdAt: teams.createdAt, basePlan: teams.plan,
      effectivePlan, hasActiveGrant: sql<boolean>`${hasActiveGrant}`, grantEndsAt: planGrants.endsAt,
    }).from(teams).leftJoin(planGrants, grant).where(matchingFilter).$dynamic();
    let order = desc(teams.createdAt);
    if (query.sort === 'members') {
      const totals = read.select({ id: memberships.teamId, n: sql<number>`count(*)`.as('member_count') })
        .from(memberships).groupBy(memberships.teamId).as('workspace_member_totals');
      list.leftJoin(totals, eq(totals.id, teams.id));
      order = sql`coalesce(${totals.n}, 0) desc`;
    }
    if (query.sort === 'activity') {
      const latest = read.select({ id: activity.teamId, at: sql`max(${activity.createdAt})`.as('last_activity') })
        .from(activity).where(lte(activity.createdAt, now)).groupBy(activity.teamId).as('workspace_activity_order');
      list.leftJoin(latest, eq(latest.id, teams.id));
      order = sql`${latest.at} desc nulls last`;
    }
    const workspaces = await list.orderBy(order, asc(teams.id)).limit(PAGE_SIZE).offset((pages.page - 1) * PAGE_SIZE);
    if (!workspaces.length) return { ...pages, total, matching, overview, rows: [] };

    const ids = workspaces.map(({ id }) => id);
    const [members, projectRows, installations, sessions, events] = await Promise.all([
      read.select({ id: memberships.teamId, n: count() }).from(memberships)
        .where(inArray(memberships.teamId, ids)).groupBy(memberships.teamId),
      read.select({ id: projects.teamId, n: count() }).from(projects)
        .where(inArray(projects.teamId, ids)).groupBy(projects.teamId),
      // A workspace scope is recorded on the bound credential. A personal
      // installation has no such scope and does not multiply by memberships.
      read.select({ id: tokens.teamId, n: count() }).from(tokens)
        .innerJoin(agentInstallations, eq(agentInstallations.tokenId, tokens.id))
        .where(inArray(tokens.teamId, ids)).groupBy(tokens.teamId),
      read.select({ id: debugSessions.teamId, n: count() }).from(debugSessions)
        .where(and(inArray(debugSessions.teamId, ids), eq(debugSessions.status, 'open'))).groupBy(debugSessions.teamId),
      read.select({
        id: activity.teamId, lastActivityAt: max(activity.createdAt),
        events7d: countWhere(gte(activity.createdAt, since(now, 7))),
        events30d: countWhere(gte(activity.createdAt, since(now, 30))),
        events90d: countWhere(gte(activity.createdAt, since(now, 90))),
      }).from(activity).where(and(inArray(activity.teamId, ids), lte(activity.createdAt, now)))
        .groupBy(activity.teamId),
    ]);
    const counts = (rows: { id: string | null; n: number }[]) => new Map(rows.map(({ id, n }) => [id, n]));
    const memberCounts = counts(members);
    const projectCounts = counts(projectRows);
    const installationCounts = counts(installations);
    const sessionCounts = counts(sessions);
    const eventCounts = new Map(events.map(({ id, ...row }) => [id, row]));
    const rows = workspaces.map((workspace) => {
      const stats = eventCounts.get(workspace.id) ?? { lastActivityAt: null, events7d: 0, events30d: 0, events90d: 0 };
      return {
        ...workspace, ...stats,
        memberCount: memberCounts.get(workspace.id) ?? 0,
        projectCount: projectCounts.get(workspace.id) ?? 0,
        installationCount: installationCounts.get(workspace.id) ?? 0,
        openSessions: sessionCounts.get(workspace.id) ?? 0,
        eventCount: stats[`events${query.window}d`],
      };
    });
    return { ...pages, total, matching, overview, rows };
  }, READ_SNAPSHOT);
}
