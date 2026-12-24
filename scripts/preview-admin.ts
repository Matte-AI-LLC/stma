/** Capture offline HTML from the real operator routes using a disposable synthetic database. */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Db } from '../packages/server/src/db';
import {
  activity, agentInstallations, debugSessions, memberships, planGrants, projects, teams, tokens, users,
  webSessions, accountTestLabels, userCountries,
} from '../packages/server/src/db/schema';
import { loadEnv } from '../packages/server/src/env';
import { startServer } from '../packages/server/src/server';
import { FONT_MONO_URL, FONT_SANS_URL, fontMono, fontSans, stylesheet } from '../packages/server/src/ui/assets';

const hidden = {
  password: 'scrypt:preview-private-password-hash',
  webhook: 'preview-private-webhook',
  inbound: 'preview-private-inbound-token',
  project: 'preview-private-project',
  repo: 'preview-private-repository',
  token: 'preview-private-token-hash',
  tokenName: 'preview-private-credential-name',
  installation: 'preview-private-installation-name',
  device: 'preview-private-device-label',
  session: 'preview-private-web-session',
  userAgent: 'preview-private-browser',
  thread: 'preview-private-collaboration-thread',
  action: 'preview-private-activity-action',
  detail: 'preview-private-activity-detail',
};
const DAY_MS = 86_400_000;
const FILTERED_USERS = {
  q: 'mara', country: 'TR', plan: 'team', verified: 'yes', signin: 'recent', window: '7', sort: 'activity',
};

async function seed(db: Db) {
  const now = Date.now();
  const daysAgo = (days: number) => new Date(now - days * DAY_MS);
  const [mara, reviewer, demo] = await db.insert(users).values([
    { username: 'mara-ng', displayName: 'Mara Ng', email: 'mara@example.invalid',
      createdAt: daysAgo(5), emailVerifiedAt: daysAgo(5), lastSignedInAt: daysAgo(1), passwordHash: hidden.password },
    { username: 'elliot-review', displayName: 'Elliot Reyes', email: 'elliot@example.invalid',
      createdAt: daysAgo(6), lastSignedInAt: daysAgo(3), reviewAccessUntil: daysAgo(-8) },
    { username: 'demo-fixture', displayName: 'Demo Fixture', email: 'preview@demo.stma.invalid',
      createdAt: daysAgo(7), reviewAccessUntil: daysAgo(-12), isTest: true },
  ]).returning({ id: users.id });
  const cohort = await db.insert(users).values(Array.from({ length: 30 }, (_, i) => {
    const number = i + 1;
    return {
      username: `fixture-member-${String(number).padStart(2, '0')}`,
      displayName: `Fixture Member ${number}`,
      email: i % 5 === 0 ? null : `member-${number}@example.invalid`,
      emailVerifiedAt: i % 5 === 0 || i % 3 === 0 ? null : daysAgo(i + 8),
      lastSignedInAt: i % 4 === 0 ? null : daysAgo(Math.min(i + 8, i * 3 % 55)),
      createdAt: daysAgo(i + 9),
    };
  })).returning({ id: users.id });

  const [free, team, granted] = await db.insert(teams).values([
    { name: 'Harbor Lab', slug: 'harbor-lab', plan: 'free', createdAt: daysAgo(36) },
    { name: 'Cedar Studio', slug: 'cedar-studio', plan: 'team', createdAt: daysAgo(24) },
    { name: 'Atlas Workshop', slug: 'atlas-workshop', plan: 'free', createdAt: daysAgo(9),
      webhookUrl: `https://example.invalid/${hidden.webhook}`, inboundToken: hidden.inbound },
  ]).returning({ id: teams.id });
  assert(mara && reviewer && demo && free && team && granted && cohort[0]);
  await db.insert(userCountries).values([
    { userId: mara.id, countryCode: 'TR' }, { userId: reviewer.id, countryCode: 'DE' },
    ...cohort.slice(1).map(({ id }, i) => ({ userId: id, countryCode: ['TR', 'GB', 'JP', 'CA'][i % 4]! })),
  ]);
  await db.insert(accountTestLabels).values({ userId: cohort[0].id, category: 'qa' });
  await db.insert(memberships).values([
    { teamId: free.id, userId: reviewer.id, role: 'owner' },
    { teamId: team.id, userId: mara.id, role: 'member' },
    { teamId: granted.id, userId: mara.id, role: 'owner' },
    ...cohort.slice(0, 10).map(({ id }, i) => ({ teamId: team.id, userId: id, role: i === 0 ? 'owner' : 'member' })),
  ]);
  await db.insert(planGrants).values({ teamId: granted.id, plan: 'team', endsAt: daysAgo(-21) });

  const [project] = await db.insert(projects).values({
    teamId: granted.id, name: hidden.project, slug: hidden.project,
    repositoryIdentity: `github.com/fixture/${hidden.repo}`,
  }).returning({ id: projects.id });
  assert(project);
  const [credential] = await db.insert(tokens).values({
    userId: mara.id, teamId: granted.id, projectId: project.id, scope: 'project',
    name: hidden.tokenName, tokenHash: hidden.token, prefix: 'fixture-prefix', lastUsedAt: daysAgo(1),
  }).returning({ id: tokens.id });
  assert(credential);
  await db.insert(agentInstallations).values({
    userId: mara.id, tokenId: credential.id, name: hidden.installation, deviceLabel: hidden.device,
    deviceFingerprint: 'fixture-device-fingerprint', clientType: 'codex', lastSeenAt: daysAgo(1),
  });
  await db.insert(webSessions).values({ id: hidden.session, userId: mara.id, userAgent: hidden.userAgent, expiresAt: daysAgo(-2) });
  await db.insert(debugSessions).values({ teamId: granted.id, projectId: project.id, title: hidden.thread });
  await db.insert(activity).values([
    ...[1, 4, 9, 20, 35].map((days) => ({
      teamId: granted.id, userId: mara.id, tokenId: credential.id, projectId: project.id,
      createdAt: daysAgo(days), action: hidden.action, detail: hidden.detail,
    })),
    { teamId: free.id, userId: reviewer.id, createdAt: daysAgo(5), action: hidden.action },
    { teamId: team.id, createdAt: daysAgo(22), action: hidden.action },
  ]);
  return { userId: mara.id, teamId: granted.id };
}

interface Capture {
  route: string;
  file: string;
  label: string;
  markers: string[];
  userRows?: number;
}

function routeKey(url: URL) {
  const query = new URLSearchParams(url.search);
  for (const [key, value] of url.searchParams) if (value === '') query.delete(key);
  if (query.get('page') === '1') query.delete('page');
  if (query.get('window') === '30') query.delete('window');
  if (query.get('state') === 'current') query.delete('state');
  const defaultSort = url.pathname === '/admin/users' ? 'joined' : 'created';
  if (query.get('sort') === defaultSort) query.delete('sort');
  query.sort();
  return query.size ? `${url.pathname}?${query}` : url.pathname;
}

const offlineCss = stylesheet
  .replaceAll(FONT_SANS_URL, `data:font/woff2;base64,${fontSans.toString('base64')}`)
  .replaceAll(FONT_MONO_URL, `data:font/woff2;base64,${fontMono.toString('base64')}`);

function offlineHtml(html: string, captures: Capture[], origin: string) {
  const files = new Map(captures.map(({ route, file }) => [routeKey(new URL(route, origin)), file]));
  const policy = "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:; form-action 'none'; base-uri 'none'";
  const links = captures.map(({ file, label }) => `<a class="btn btn-sm" href="${file}">${label}</a>`).join(' ');
  const notice = `<aside class="card card-pad" style="margin-bottom:14px"><strong>Synthetic admin preview</strong> · Captured HTML for visual review. Forms are disabled.<nav class="row" style="gap:6px;flex-wrap:wrap;margin-top:8px" aria-label="Captured pages">${links}</nav></aside>`;
  const offline = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<link\b[^>]*>/gi, '')
    .replace(/\s(?:action|formaction)="[^"]*"/gi, '')
    .replace(/<a\b[^>]*>/gi, (tag) => tag.replace(/\shref="([^"]*)"/i, (attribute, href: string) => {
      if (href.startsWith('#')) return attribute;
      const target = new URL(href.replaceAll('&amp;', '&'), origin);
      const file = target.origin === origin ? files.get(routeKey(target)) : undefined;
      return file ? ` href="${file}${target.hash}"` : '';
    }))
    .replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="${policy}">`)
    .replace('</head>', `<style>${offlineCss}</style></head>`)
    .replace('<div class="cpad">', `<div class="cpad">${notice}`);
  assert(offline.includes(notice), 'Admin preview notice insertion point is missing');
  assert(offline.includes(policy), 'Admin preview CSP insertion point is missing');
  return /^<!doctype html>/i.test(offline) ? offline : `<!doctype html>\n${offline}`;
}

interface PreviewRequestRoute {
  request(): { method(): string; url(): string };
  continue(): Promise<void>;
  abort(): Promise<void>;
}

async function captureScreenshots(
  modulePath: string, output: string, origin: string, session: string, userId: string, teamId: string,
) {
  assert(path.isAbsolute(modulePath), 'STMA_ADMIN_BROWSER_MODULE must point to the isolated absolute module path');
  const { chromium } = await import(pathToFileURL(modulePath).href);
  const browser = await chromium.launch({ headless: true });
  const screenshots: { file: string; route: string; viewport: { width: number; height: number } }[] = [];
  try {
    const viewports = { desktop: { width: 1440, height: 1000 }, mobile: { width: 390, height: 844 } };
    for (const [size, viewport] of Object.entries(viewports)) {
      const context = await browser.newContext({
        viewport, deviceScaleFactor: 1, isMobile: size === 'mobile', hasTouch: size === 'mobile',
        serviceWorkers: 'block',
      });
      try {
        await context.addCookies([{ name: 'sid', value: session, url: origin, httpOnly: true }]);
        await context.route('**/*', (route: PreviewRequestRoute) => {
          const request = route.request();
          const url = new URL(request.url());
          return request.method() === 'GET' && url.origin === origin && url.pathname !== '/app/stream'
            ? route.continue() : route.abort();
        });
        const page = await context.newPage();
        const navigate = async (route: string) => {
          const response = await page.goto(`${origin}${route}`, { waitUntil: 'load' });
          assert.equal(response?.status(), 200, `${size} ${route} response status`);
        };
        const screenshot = async (name: string) => {
          await page.evaluate('document.fonts.ready.then(() => true)');
          const pageWidth = await page.evaluate('document.documentElement.scrollWidth');
          assert(pageWidth <= viewport.width + 1, `${name}-${size} overflows the page (${pageWidth}px)`);
          const file = `${name}-${size}.png`;
          const png = await page.screenshot({ path: path.join(output, file), animations: 'disabled', scale: 'css' });
          assert(png.length > 1024, `${file} image data`);
          screenshots.push({ file, route: routeKey(new URL(page.url())), viewport });
        };
        const rows = page.locator('[data-user-row]');
        await navigate('/admin/users');
        assert.equal(await rows.count(), 25, `${size} initial page row count`);
        await screenshot('users');

        // A single fifth country must remain visible alongside the four leaders.
        const regions = page.locator('nav.directory-regions');
        await regions.getByRole('link', { name: 'Germany 1', exact: true }).click();
        assert.equal(await rows.count(), 1, `${size} smaller country row count`);
        await regions.locator('a[aria-current="true"]').click();
        assert.equal(await rows.count(), 25, `${size} country reset`);

        await Promise.all([
          page.waitForURL((url: URL) => url.pathname === '/admin/users' && url.searchParams.get('page') === '2'),
          page.locator('a[rel="next"]').click(),
        ]);
        assert.equal(await rows.count(), 9, `${size} second page row count`);
        await screenshot('users-page-2');
        await Promise.all([
          page.waitForURL((url: URL) => routeKey(url) === '/admin/users'),
          page.locator('a[rel="prev"]').click(),
        ]);

        await page.getByRole('link', { name: 'Tests only', exact: true }).click();
        assert.equal(await rows.count(), 2, 'Isolated and operator-labelled accounts');
        await screenshot('users-tests');
        await page.getByRole('link', { name: 'Hide tests', exact: true }).click();
        assert.equal(await page.locator('[data-user-row="demo-fixture"],[data-user-row="fixture-member-01"]').count(), 0);
        await navigate('/admin/users');
        const filters = page.locator('form[method="get"][action="/admin/users"]');
        if (size === 'mobile') await filters.getByRole('checkbox', { name: 'Show search and filters' }).check();
        await filters.locator('details summary').click();
        await filters.locator('input[name="q"]').fill(FILTERED_USERS.q);
        for (const [name, value] of Object.entries(FILTERED_USERS)) {
          if (name !== 'q') await filters.locator(`select[name="${name}"]`).selectOption(value);
        }
        await Promise.all([
          page.waitForURL((url: URL) => url.pathname === '/admin/users'
            && Object.entries(FILTERED_USERS).every(([name, value]) => url.searchParams.get(name) === value)),
          filters.getByRole('button', { name: 'Apply filters', exact: true }).click(),
        ]);
        assert.equal(await rows.count(), 1, `${size} filtered row count`);
        assert.equal(await rows.first().getAttribute('data-user-row'), 'mara-ng');
        if (size === 'desktop') {
          const action = await rows.first().getByRole('link', { name: 'Manage', exact: true }).boundingBox();
          const table = await page.locator('.directory-results').first().boundingBox();
          assert(action && table && action.x + action.width <= table.x + table.width,
            'Desktop account management action must fit within its table');
        }
        await screenshot('users-filtered');
        if (size === 'mobile') {
          await page.locator('[data-user-row="mara-ng"]').scrollIntoViewIfNeeded();
          await screenshot('users-filtered-table');
        }

        const detailRoute = `/admin/users/${userId}`;
        await navigate(detailRoute);
        const window = page.locator('form:has(#account-usage-window)');
        await window.locator('#account-usage-window').selectOption('7');
        await Promise.all([
          page.waitForURL((url: URL) => url.pathname === detailRoute && url.searchParams.get('window') === '7'),
          window.getByRole('button', { name: 'Update', exact: true }).click(),
        ]);
        assert(await page.getByText('Activity events (7d)', { exact: true }).isVisible(), `${size} updated usage window`);
        await screenshot('user-detail');

        await navigate('/admin/teams');
        assert(await page.locator('[data-grant="atlas-workshop"]').isVisible(), `${size} complimentary plan row`);
        await screenshot('workspaces');
        await navigate(`/admin/teams/${teamId}`);
        await screenshot('workspace-detail');
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  return screenshots;
}

const output = process.argv[2];
assert(output, 'Usage: tsx --tsconfig packages/server/tsconfig.json scripts/preview-admin.ts <output-directory>');
const sourceSha = process.env.GITHUB_SHA ?? null;
assert(sourceSha === null || /^[0-9a-f]{40}$/.test(sourceSha), 'Expected a Git commit SHA');
const dataDir = await mkdtemp(path.join(tmpdir(), 'stma-admin-preview-'));
try {
  const server = await startServer(loadEnv({
    nodeEnv: 'test', host: '127.0.0.1', port: 0, baseUrl: '', pgliteDir: dataDir,
    migrationsDir: fileURLToPath(new URL('../packages/server/drizzle', import.meta.url)),
    databaseUrl: undefined, github: undefined, clickup: undefined, resendApiKey: undefined,
    devMode: true, localAuth: true, twoFactor: false, signupsOpen: false,
    hosted: false, publicMode: 'full', adminUsernames: ['preview-operator'], adminEmails: [],
  }));
  try {
    const { userId, teamId } = await seed(server.db);
    const login = await fetch(`${server.url}/auth/dev`, {
      method: 'POST', redirect: 'manual',
      body: new URLSearchParams({ username: 'preview-operator', next: '/admin' }),
    });
    assert.equal(login.status, 302, 'Fixture operator sign-in');
    assert.equal(login.headers.get('location'), '/admin', 'Fixture operator sign-in redirect');
    const session = login.headers.getSetCookie().map((header) => /^sid=([^;]+);/.exec(header)?.[1]).find(Boolean);
    assert(session, 'Fixture operator sign-in cookie');

    const captures: Capture[] = [
      { route: '/admin', file: 'index.html', label: 'Overview', markers: ['<h1 class="title">Admin</h1>', 'Atlas Workshop'] },
      { route: '/admin/users', file: 'users.html', label: 'Users', markers: ['data-user-row="mara-ng"', 'rel="next"'], userRows: 25 },
      { route: `/admin/users?${new URLSearchParams(FILTERED_USERS)}`,
        file: 'users-filtered.html', label: 'Filtered users', markers: ['data-user-row="mara-ng"'], userRows: 1 },
      { route: '/admin/users?tests=only', file: 'users-tests.html', label: 'Test accounts', markers: ['QA test', 'Isolated test'], userRows: 2 },
      { route: '/admin/users?page=2', file: 'users-page-2.html', label: 'Users page 2', markers: ['rel="prev"'], userRows: 9 },
      { route: `/admin/users/${userId}`, file: 'user-detail.html', label: 'User detail', markers: ['Mara Ng', 'Last successful sign-in'] },
      { route: '/admin/teams', file: 'workspaces.html', label: 'Workspaces', markers: ['Harbor Lab', 'Cedar Studio', 'Atlas Workshop'] },
      { route: `/admin/teams/${teamId}`, file: 'workspace-detail.html', label: 'Workspace detail', markers: ['Atlas Workshop', 'Agent connections'] },
      { route: `/admin/teams/${teamId}/pilot`, file: 'pilot.html', label: 'Pilot sheet', markers: ['Pilot sheet: Atlas Workshop'] },
    ];
    await mkdir(output, { recursive: true });
    const manifest = [];
    for (const { route, file, label, markers, userRows } of captures) {
      const response = await fetch(`${server.url}${route}`, { redirect: 'manual', headers: { cookie: `sid=${session}` } });
      assert.equal(response.status, 200, `${label} response status`);
      assert.match(response.headers.get('content-type') ?? '', /^text\/html\b/, `${label} response type`);
      const html = await response.text();
      for (const marker of markers) assert(html.includes(marker), `${label} expected ${marker}`);
      for (const sentinel of Object.values(hidden)) assert(!html.includes(sentinel), `${label} exposed a private fixture field`);
      assert(!html.includes(session), `${label} included the operator session identifier`);
      if (userRows !== undefined) assert.equal([...html.matchAll(/\bdata-user-row=/g)].length, userRows, `${label} row count`);
      await writeFile(path.join(output, file), offlineHtml(html, captures, server.url), 'utf8');
      manifest.push({ route, file, label, status: response.status });
    }
    const browserModule = process.env.STMA_ADMIN_BROWSER_MODULE;
    const screenshots = browserModule
      ? await captureScreenshots(browserModule, output, server.url, session, userId, teamId) : [];
    await writeFile(path.join(output, 'manifest.json'), `${JSON.stringify({ sourceSha, synthetic: true, captures: manifest, screenshots }, null, 2)}\n`, 'utf8');
    console.log(`Captured ${manifest.length} admin pages and ${screenshots.length} screenshots from the synthetic fixture`);
  } finally {
    await server.close();
  }
} finally {
  await rm(dataDir, { recursive: true, force: true });
}
