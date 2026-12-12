import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { memberships, projects, teams, users } from '../src/db/schema';
import { loadEnv } from '../src/env';
import { startServer, type StartedServer } from '../src/server';
import { devLogin, type Jar } from './helpers/oauthClient';

// "Or let your agent do it" beside the forms an MCP tool can fill (2026-12-02,
// the owner's word: a form like the policy editor reads as manual work and
// scares people off). Each card names a tool that exists, links its row in the
// guide, and gives a prompt the copy button carries as it is.
let srv: StartedServer;
let dataDir: string;
let owner: Jar;
let member: Jar;

const page = async (jar: Jar, address: string) => {
  const response = await fetch(`${srv.url}${address}`, { headers: jar.header() });
  expect(response.status, address).toBe(200);
  return response.text();
};

/** The card on a page, or '' when it has none. */
const card = (html: string) => {
  const at = html.indexOf('<aside class="card card-pad assist"');
  return at < 0 ? '' : html.slice(at, html.indexOf('</aside>', at));
};

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-agent-assist-'));
  srv = await startServer(
    loadEnv({ nodeEnv: 'test', port: 0, host: '127.0.0.1', baseUrl: '', databaseUrl: undefined, pgliteDir: dataDir, hosted: false, devMode: true }),
  );
  owner = await devLogin(srv.url, 'assist-owner');
  member = await devLogin(srv.url, 'assist-member');
  const [ownerRow] = await srv.db.select().from(users).where(eq(users.username, 'assist-owner'));
  const [memberRow] = await srv.db.select().from(users).where(eq(users.username, 'assist-member'));
  const [team] = await srv.db.insert(teams).values({ name: 'Assist', slug: 'assist', createdBy: ownerRow!.id }).returning();
  await srv.db.insert(memberships).values([
    { teamId: team!.id, userId: ownerRow!.id, role: 'owner' },
    { teamId: team!.id, userId: memberRow!.id, role: 'member' },
  ]);
  await srv.db.insert(projects).values({ teamId: team!.id, name: 'Payments API', slug: 'payments-api', createdBy: ownerRow!.id });
});

afterAll(async () => {
  await srv?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

it('sits beside the policy editor, in the scope being edited', async () => {
  const workspace = card(await page(owner, '/app/teams/assist/policy'));
  expect(workspace).toContain('Or let your agent do it');
  expect(workspace).toContain('href="/docs#tool-publish_policy"');
  expect(workspace).toContain('Publish the rules every agent in our STMA workspace must follow with publish_policy.');
  // The copy button carries the prompt the card shows.
  const prompt = /<code>([^<]+)<\/code>\s*<button class="copybtn" type="button" data-copy="([^"]+)"/.exec(workspace);
  expect(prompt?.[1]).toBe(prompt?.[2]);

  const project = card(await page(owner, '/app/teams/assist/policy?project=payments-api'));
  expect(project).toContain('for project payments-api');
  expect(project).toContain("Your coding agent can write Payments API&#39;s additions");
});

it('sits beside the Knowledge forms, and gives a member the agent the page gives no form to', async () => {
  const owned = card(await page(owner, '/app/teams/assist/knowledge'));
  expect(owned).toContain('href="/docs#tool-propose_knowledge"');
  expect(owned).toContain('href="/docs#tool-publish_knowledge"');
  const asMember = await page(member, '/app/teams/assist/knowledge');
  expect(asMember).toContain('Members can search current published knowledge');
  expect(card(asMember)).toContain('propose_knowledge');
  expect(card(await page(owner, '/app/teams/assist/projects/payments-api/knowledge'))).toContain('addressed to project payments-api');
});

it('sits beside the note form and the New work form', async () => {
  expect(card(await page(owner, '/app/teams/assist/projects/payments-api/notes'))).toContain('href="/docs#tool-share_project_note"');
  const work = card(await page(owner, '/app/teams/assist/projects/payments-api/work/new'));
  expect(work).toContain('href="/docs#tool-create_work"');
  expect(work).toContain('as STMA work in Payments API with create_work');
});

it('sits in the delivery designer, in the scope being designed, and only an owner has one', async () => {
  const workspace = card(await page(owner, '/app/teams/assist/delivery'));
  expect(workspace).toContain('href="/docs#tool-publish_workflow"');
  expect(workspace).toContain('href="/docs#tool-get_workflow"');
  expect(workspace).toContain('as our STMA workspace delivery flow with publish_workflow.');
  const prompt = /<code>([^<]+)<\/code>\s*<button class="copybtn" type="button" data-copy="([^"]+)"/.exec(workspace);
  expect(prompt?.[1]).toBe(prompt?.[2]);

  const project = card(await page(owner, '/app/teams/assist/projects/payments-api/delivery'));
  expect(project).toContain('as its STMA delivery flow with publish_workflow, for project payments-api.');
  expect(project).toContain('Your coding agent can write Payments API&#39;s flow');
  // A member's page draws no designer, so no card offers what the tool refuses.
  expect(card(await page(member, '/app/teams/assist/delivery'))).toBe('');
});

it('links only to tools the guide documents', async () => {
  const guide = await (await fetch(`${srv.url}/docs`)).text();
  for (const tool of ['publish_policy', 'get_workflow', 'publish_workflow', 'propose_knowledge', 'publish_knowledge', 'share_project_note', 'create_work']) {
    expect(guide, tool).toContain(`id="tool-${tool}"`);
  }
});
