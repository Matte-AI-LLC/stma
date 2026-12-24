import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { accountTestLabels, activity, memberships, teams, users } from '../src/db/schema';
import { classifyAccounts, excludedWorkspaces } from '../src/domain/activation';
import { loadEnv } from '../src/env';
import { accountCountry, setAccountCountry } from '../src/lib/accountCountry';
import { accountLabelHistory, changeAccountLabel } from '../src/lib/accountTestLabels';
import { parseAdminUserQuery, readAdminUsers, userDirectoryParams } from '../src/lib/adminDirectory';
import { countryOptions, parseCountry } from '../src/lib/countries';
import { usageWindows } from '../src/lib/usage';
import { startServer, type StartedServer } from '../src/server';

const admins = { adminUsernames: ['operator'], adminEmails: [] };
let dir: string;
let srv: StartedServer;
let operator: string;
let visitor: string;
let operatorId: string;
let visitorId: string;
const page = (path: string, cookie: string) => fetch(srv.url + path, { headers: { cookie }, redirect: 'manual' });
function post(path: string, data: Record<string, string> | URLSearchParams, cookie = '') {
  return fetch(srv.url + path, {
    method: 'POST', headers: { cookie }, body: new URLSearchParams(data), redirect: 'manual',
  });
}
function cookie(res: Response) {
  return res.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ');
}
async function byName(name: string) {
  return (await srv.db.select().from(users).where(eq(users.username, name)))[0]!;
}
const directory = (raw: Record<string, string>) => readAdminUsers(srv.db, parseAdminUserQuery(raw), admins);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'stma-account-reports-'));
  srv = await startServer(loadEnv({
    nodeEnv: 'test', port: 0, host: '127.0.0.1', devMode: true, hosted: true,
    databaseUrl: undefined, pgliteDir: dir, localAuth: true, signupsOpen: true, twoFactor: false,
    signupAccessCodes: [], ...admins,
  }));
  operator = cookie(await post('/auth/dev', { username: 'operator' }));
  visitor = cookie(await post('/auth/dev', { username: 'visitor' }));
  operatorId = (await byName('operator')).id;
  visitorId = (await byName('visitor')).id;
});
afterAll(async () => {
  await srv?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it('limits countries to the fixed vocabulary and preserves only normalized filters in return links', () => {
  expect(new Set(countryOptions.map(([code]) => code)).size).toBe(249);
  for (const [code, name] of countryOptions) {
    expect(parseCountry(code.toLowerCase())).toBe(code);
    expect(name).toBeTruthy();
  }
  for (const bad of ['ZZ', 'EU', '001', 'A', 'Turkey', 'TŘ', ' TR ', ['US'], undefined]) {
    expect(parseCountry(bad)).toBeUndefined();
  }
  expect(parseCountry('')).toBeNull();
  expect(userDirectoryParams(parseAdminUserQuery({ country: 'tr', tests: 'exclude', page: '3',
    q: 'qa&verified=yes', next: '//elsewhere', auth: 'unexpected' })))
    .toBe('?q=qa%26verified%3Dyes&page=3&country=TR&tests=exclude');
});

it('accepts country at signup, never derives it from a header and rejects duplicate or invalid input', async () => {
  const form = await (await page('/signup', '')).text();
  expect(form).toContain('name="country"');
  const signup = { email: 'country-profile@example.invalid', password: 'a local test password' };
  const bad = new URLSearchParams({ ...signup, country: 'TR' });
  bad.append('country', 'DE');
  for (const data of [bad, { ...signup, country: 'ZZ' }]) {
    expect((await post('/auth/local/signup', data)).headers.get('location')).toContain('/signup?error=');
  }
  expect(await srv.db.select().from(users).where(eq(users.email, signup.email))).toHaveLength(0);
  const created = await post('/auth/local/signup', { ...signup, country: 'tr', isTest: 'true', category: 'qa' });
  expect(created.status).toBe(302);
  const [account] = await srv.db.select().from(users).where(eq(users.email, signup.email));
  expect(account?.isTest).toBe(false);
  expect(await accountCountry(srv.db, account!.id)).toBe('TR');
  expect(await accountLabelHistory(srv.db, account!.id)).toHaveLength(0);
  const name = 'private-missing@example.invalid';
  await fetch(srv.url + '/auth/local/signup', { method: 'POST', redirect: 'manual',
    headers: { 'cf-ipcountry': 'DE', 'accept-language': 'tr' },
    body: new URLSearchParams({ ...signup, email: name }) });
  const [missing] = await srv.db.select().from(users).where(eq(users.email, name));
  expect(await accountCountry(srv.db, missing!.id)).toBeNull();
  await srv.db.delete(users).where(eq(users.id, account!.id));
  expect(await accountCountry(srv.db, account!.id)).toBeNull();
});

it('lets the session owner edit and clear only their own country', async () => {
  const path = '/app/account/country';
  expect((await post(path, { country: 'DE' })).headers.get('location')).toContain('/login');
  await post(path, { user_id: operatorId, country: 'JP' }, visitor);
  expect(await accountCountry(srv.db, visitorId)).toBe('JP');
  expect(await accountCountry(srv.db, operatorId)).toBeNull();
  for (const data of [new URLSearchParams(), { country: 'UN' }, new URLSearchParams('country=GB&country=SE')]) {
    expect((await post(path, data, visitor)).headers.get('location')).toContain('error=');
    expect(await accountCountry(srv.db, visitorId)).toBe('JP');
  }
  await post(path, { country: 'gb' }, visitor);
  expect((await directory({ country: 'GB' })).rows.map((u) => u.id)).toEqual([visitorId]);
  await post(path, { country: '' }, visitor);
  expect(await accountCountry(srv.db, visitorId)).toBeNull();
});

it('keeps reporting labels operator-only and reversible without changing authentication or account isolation', async () => {
  const { db } = srv;
  const path = `/admin/users/${visitorId}/test-label?tests=only&window=7&redirect=evil`;
  const data = { category: 'qa', revision: 'new', actorId: visitorId, userId: operatorId };
  const original = await byName('visitor');
  for (const actor of ['', visitor]) {
    expect((await post(path, data, actor)).status).toBe(404);
  }
  for (const category of ['__proto__', 'isolated', 'test', 'owner', '']) {
    expect((await post(path, { ...data, category }, operator)).status).toBe(400);
  }
  expect((await post(path, new URLSearchParams('category=qa&category=none&revision=new'), operator)).status).toBe(400);
  const [isolated] = await db.insert(users).values({ username: 'isolated', isTest: true }).returning();
  expect((await post(`/admin/users/${isolated!.id}/test-label`, data, operator)).status).toBe(404);
  expect((await directory({ tests: 'isolated' })).rows.map((u) => u.id)).toEqual([isolated!.id]);
  const saved = await post(path, data, operator);
  expect(saved.status).toBe(303);
  expect(saved.headers.get('location')).toContain(`/admin/users/${visitorId}?window=7&tests=only&ok=`);
  expect(saved.headers.get('location')).not.toContain('evil');
  const detail = await page(saved.headers.get('location')!, operator);
  expect(detail.headers.get('cache-control')).toContain('no-store');
  const html = await detail.text();
  expect(html).toContain('Label history');
  expect(html).toContain('/admin/users?window=7&amp;tests=only');
  const [revision] = await accountLabelHistory(db, visitorId);
  expect(revision).toMatchObject({ category: 'qa', operator: 'operator' });
  expect(await byName('visitor')).toEqual(original);
  expect((await page('/app/account', visitor)).status).toBe(200);
  expect(await (await page('/app/account', visitor)).text()).not.toContain('Test classification');
  expect((await directory({ tests: 'only' })).matching).toBe(2);
  expect((await directory({ tests: 'qa', q: 'visitor', country: 'unknown', joined: 'recent' })).stats)
    .toMatchObject({ n: 1, tests: 1, joined: 1 });
  expect((await directory({ tests: 'exclude', q: 'visitor' })).matching).toBe(0);
  expect((await post(path, { ...data, category: 'none' }, operator)).status).toBe(409);
  await post(path, { category: 'none', revision: revision!.id }, operator);
  expect((await post(path, data, operator)).status).toBe(409);
  expect((await directory({ tests: 'only' })).matching).toBe(1);
  expect((await directory({ tests: 'exclude', q: 'visitor' })).rows[0]?.id).toBe(visitorId);
  expect((await accountLabelHistory(db, visitorId)).map((v) => v.category)).toEqual(['none', 'qa']);
  expect(await accountLabelHistory(db, operatorId)).toHaveLength(0);
});

it('excludes only attributed test events and leaves mixed workspaces eligible', async () => {
  const { db } = srv;
  const [qa, real] = await db.insert(users).values([{ username: 'runner' }, { username: 'customer' }]).returning();
  const [team] = await db.insert(teams).values({ name: 'Mixed', slug: 'mixed', createdBy: qa!.id }).returning();
  const teamId = team!.id;
  await db.insert(memberships).values([{ teamId, userId: qa!.id, role: 'owner' }, { teamId, userId: real!.id }]);
  const before = await usageWindows(db, true);
  await db.insert(activity).values([qa!.id, real!.id, null].map((userId) => ({ userId, teamId, action: 'recorded' })));
  await changeAccountLabel(db, qa!.id, operatorId, 'automation', 'new');
  const result = await usageWindows(db, true);
  expect(result.daily.events).toBe(before.daily.events + 2);
  expect(result.monthly.humans).toBe(before.monthly.humans + 1);
  expect((await usageWindows(db)).weekly.events).toBeGreaterThanOrEqual(before.weekly.events + 3);
  expect((await classifyAccounts(db, admins, [qa!.id, real!.id])).get(qa!.id)).toBe('test');
  expect((await excludedWorkspaces(db, admins, [teamId])).has(teamId)).toBe(false);
  expect((await directory({ tests: 'exclude', engagement: 'active', q: 'customer' })).matching).toBe(1);
  await changeAccountLabel(db, real!.id, operatorId, 'demo', 'new');
  expect((await excludedWorkspaces(db, admins, [teamId])).has(teamId)).toBe(true);
  const [rev] = await accountLabelHistory(db, qa!.id);
  await changeAccountLabel(db, qa!.id, operatorId, 'none', rev!.id);
  expect((await excludedWorkspaces(db, admins, [teamId])).has(teamId)).toBe(false);
  expect((await directory({ tests: 'exclude', engagement: 'active', q: 'runner' })).matching).toBe(1);
});

it('scrubs reporting rows on self-deletion and rejects late writes to the retained principal', async () => {
  const session = cookie(await post('/auth/dev', { username: 'leaving' }));
  const { id } = await byName('leaving');
  const { db } = srv;
  await post('/app/account/country', { country: 'TR' }, session);
  expect(await accountCountry(db, id)).toBe('TR');
  await changeAccountLabel(db, id, operatorId, 'demo', 'new');
  const [other] = await db.insert(users).values({ username: 'retained-subject' }).returning();
  await changeAccountLabel(db, other!.id, id, 'qa', 'new');
  const response = await post('/app/account/delete', {}, session);
  expect(response.headers.get('location')).toBe('/');
  expect(await accountCountry(db, id)).toBeNull();
  expect(await accountLabelHistory(db, id)).toEqual([]);
  expect((await accountLabelHistory(db, other!.id))[0]?.operator).toBeNull();
  expect(await setAccountCountry(db, id, 'DE')).toBe(false);
  expect(await changeAccountLabel(db, id, operatorId, 'qa', 'new')).toBe('unavailable');
  expect(await changeAccountLabel(db, operatorId, id, 'qa', 'new')).toBe('unavailable');
  expect((await directory({ q: `deleted-${id}` })).matching).toBe(0);
  expect((await directory({ state: 'deleted' })).rows.map((row) => row.id)).toContain(id);
  expect((await directory({ q: `deleted-${id}`, state: 'all' })).matching).toBe(1);
});

it('keeps at most 30 revisions with one current label, nulls a deleted actor and removes deleted subjects', async () => {
  const { db } = srv;
  const [subject, actor] = await db.insert(users).values([{ username: 'internal' }, { username: 'past-operator' }]).returning();
  const id = subject!.id;
  const answers = await Promise.all([changeAccountLabel(db, id, actor!.id, 'demo', 'new'),
    changeAccountLabel(db, id, actor!.id, 'qa', 'new')]);
  expect(answers.sort()).toEqual(['changed', 'stale']);
  for (let n = 0; n < 32; n++) {
    const [last] = await accountLabelHistory(db, id);
    const next = n % 2 ? 'qa' : 'automation';
    expect(await changeAccountLabel(db, id, actor!.id, next, last!.id)).toBe('changed');
  }
  expect(await db.select().from(accountTestLabels).where(eq(accountTestLabels.userId, id))).toHaveLength(30);
  await db.delete(users).where(eq(users.id, actor!.id));
  const [current] = await accountLabelHistory(db, id);
  expect(current?.operator).toBeNull();
  expect(await changeAccountLabel(db, id, operatorId, 'qa', current!.id)).toBe('unchanged');
  await db.delete(users).where(eq(users.id, id));
  expect(await accountLabelHistory(db, id)).toHaveLength(0);
  const live = await db.select().from(accountTestLabels).where(isNull(accountTestLabels.supersededAt));
  expect(live.some((row) => row.userId === id)).toBe(false);
});

it('accounts for all countries, pins a selected region at zero and clears only the region filter', async () => {
  const codes = ['AU', 'CA', 'DE', 'FR', 'GB', 'JP', 'TR', 'US', 'US', null];
  const people = await srv.db.insert(users).values(codes.map((_, i) => ({ username: `geo-fixture-${i}` }))).returning();
  for (const [i, code] of codes.entries()) if (code) await setAccountCountry(srv.db, people[i]!.id, code);
  const rows = async (country: string, q = 'geo-fixture') => {
    const url = '/admin/users?' + new URLSearchParams({ q, country, tests: 'exclude', page: '2', window: '7' });
    const res = await page(url, operator);
    expect(res.status).toBe(200);
    const nav = (await res.text()).match(/<nav class="directory-regions"[^>]*>(.*?)<\/nav>/s)?.[1];
    expect(nav).toBeDefined();
    return nav!.replaceAll('&amp;', '&');
  };
  const initial = await rows('');
  expect(initial).toContain('4 more countries · 4 accounts');
  expect(initial).toContain('Unknown <b>1</b>');
  expect(initial).toContain('United States <b>2</b>');
  const counts = [...initial.matchAll(/<a [^>]+>[^<]*<b>(\d+)<\/b>/g)].map(m => Number(m[1]));
  expect(counts).toHaveLength(9);
  expect(counts.reduce((sum, n) => sum + n, 0)).toBe(10);
  const filters = 'q=geo-fixture&window=7';
  expect(initial).toContain(`href="/admin/users?${filters}&country=TR&tests=exclude"`);
  expect(initial).not.toContain('page=');
  const active = await rows('TR');
  expect(active.match(/Türkiye/g)).toHaveLength(1);
  expect(active.split('<details>')[0]).toContain(`href="/admin/users?${filters}&tests=exclude" aria-current="true">Türkiye <b>1</b>`);
  expect(active).toContain('All countries <b>10</b>');
  expect(await rows('BR')).toContain('aria-current="true">Brazil <b>0</b>');
  expect(await rows('unknown', 'no-such-geo-fixture')).toContain('aria-current="true">Unknown <b>0</b>');
});
