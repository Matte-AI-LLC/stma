import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { agentInstallations, teams } from '../src/db/schema';
import { assignableAgents } from '../src/domain/assignments';
import { loadEnv } from '../src/env';
import { startServer, type StartedServer } from '../src/server';
import { CLAUDE_CALLBACK, authorizeParams, devLogin, pageText, postForm, rpc, verifier } from './helpers/oauthClient';

/**
 * Grok Bot as a console (2026-12-03). The first time Grok Bot connected to
 * production it came through Cursor's hosted connector backend, which
 * registers as "Cursor": the name rule read it as the editor, the consent page
 * asked for a machine, and the person typed the name of the laptop they were
 * on, although the connection lives on Cursor's servers. The callback decides
 * it now. These are the registrations the docs and that night's production
 * log describe: the backend names only the hosted callback, the editor's
 * desktop app names it beside its loopback one.
 */

let srv: StartedServer;
let dataDir: string;

const HOSTED = 'https://www.cursor.com/agents/mcp/oauth/callback';
const DESKTOP = 'http://localhost:8787/callback';

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-grok-bot-connector-'));
  srv = await startServer(loadEnv({
    port: 0,
    host: '127.0.0.1',
    nodeEnv: 'test',
    devMode: true,
    databaseUrl: undefined,
    pgliteDir: dataDir,
    hosted: true,
    betaUnmetered: true,
    trustedProxyHops: 1,
  }));
}, 120_000);

afterAll(async () => {
  await srv?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function register(clientName: string, callbacks: string[], forwardedFor?: string) {
  return fetch(`${srv.url}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}) },
    body: JSON.stringify({ client_name: clientName, redirect_uris: callbacks }),
  });
}

async function registered(clientName: string, callbacks: string[]): Promise<string> {
  const response = await register(clientName, callbacks);
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

async function consentFor(cookies: Awaited<ReturnType<typeof devLogin>>, callbacks: string[], callback = callbacks[0]!) {
  const clientId = await registered('Cursor', callbacks);
  const params = authorizeParams(srv.url, clientId, callback, 'look');
  const page = await fetch(`${srv.url}/oauth/authorize?${new URLSearchParams(params)}`, { headers: cookies.header() });
  expect(page.status).toBe(200);
  return page.text();
}

describe("Cursor's hosted connector is the Grok Bot console", () => {
  it('asks for no machine, proposes Personal, lives on cursor.com and is nobody to give work to', async () => {
    const owner = await devLogin(srv.url, 'grok-owner');
    expect((await postForm(srv.url, owner, '/app/teams', { name: 'Grok Console' })).status).toBe(302);
    const [team] = await srv.db.select().from(teams).where(eq(teams.slug, 'grok-console'));

    // The backend's own registration, as production logged it: named "Cursor".
    const clientId = await registered('Cursor', [HOSTED]);
    const params = authorizeParams(srv.url, clientId, HOSTED, 'grok-state');
    const html = await (await fetch(`${srv.url}/oauth/authorize?${new URLSearchParams(params)}`, { headers: owner.header() })).text();
    expect(html).toContain('This is Grok Bot as a console');
    expect(html).not.toContain('This is ChatGPT as a console');
    expect(html).not.toContain('This is the Claude app');
    expect(html).not.toContain('id="oauth-device"');
    expect(html).toContain('value="grok-bot"');
    expect(html).toMatch(/<option value="personal" selected/);

    const allowed = await postForm(srv.url, owner, '/oauth/authorize', {
      ...params,
      decision: 'allow',
      name: 'grok-bot',
      access: 'personal',
      // What the person typed that night, before the page stopped asking.
      device: 'macbook-air',
    });
    expect(allowed.status).toBe(302);
    const location = new URL(allowed.headers.get('location')!);
    expect(`${location.origin}${location.pathname}`).toBe(HOSTED);
    expect(location.searchParams.get('state')).toBe('grok-state');

    const exchanged = await fetch(`${srv.url}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code: location.searchParams.get('code')!,
        redirect_uri: HOSTED,
        code_verifier: verifier,
        resource: `${srv.url}/mcp`,
      }),
    });
    expect(exchanged.status).toBe(200);
    const token = (await exchanged.json()) as { access_token: string };

    const [bot] = await srv.db.select().from(agentInstallations).where(eq(agentInstallations.userId, team!.createdBy!));
    expect(bot).toMatchObject({ clientType: 'grok-bot', deviceLabel: 'cursor.com', name: 'grok-bot' });

    // The descriptive introduction, the one a chat gets, not the coding agent's.
    const init = await rpc(srv.url, token.access_token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'grok-bot-connector-test', version: '1.0.0' },
    });
    expect(init.status).toBe(200);
    const instructions = init.body.result.instructions as string;
    expect(instructions).toContain('nothing about it lives in the repository');
    expect(instructions).not.toContain('never look for it on disk');

    expect((await assignableAgents(srv.db, team!.id)).map((agent) => agent.name)).not.toContain('grok-bot');

    // Agent connections lists it under its own card, not under another console's.
    const page = await pageText(srv.url, owner, '/app/teams/grok-console/connections');
    const grokCard = page.slice(page.indexOf('id="grok-bot"'), page.indexOf('id="connect"'));
    expect(grokCard).toContain('Use STMA from Grok Bot');
    expect(grokCard).toContain('Add a custom connector');
    expect(grokCard).toContain('grok-bot');
    expect(page).toContain('No ChatGPT connection of yours can work here yet.');
    expect(page).toContain('No Claude app connection of yours can work here yet.');

    // A second one is allowed, and the page counts the first in Grok Bot's name.
    const again = await consentFor(owner, [HOSTED]);
    expect(again).toContain('You already have 1 live Grok Bot');
  });

  it("leaves the editor's desktop registration, and anything that only looks hosted, as Cursor", async () => {
    const owner = await devLogin(srv.url, 'grok-lookalikes');
    expect((await postForm(srv.url, owner, '/app/teams', { name: 'Grok Lookalikes' })).status).toBe(302);
    // The desktop app registers both callbacks and may still come back through the hosted one.
    const desktop = await consentFor(owner, [HOSTED, DESKTOP], HOSTED);
    expect(desktop).not.toContain('This is Grok Bot as a console');
    expect(desktop).toContain('id="oauth-device"');
    for (const lookalike of [
      'https://www.cursor.com/agents/mcp/oauth/callback/extra',
      'https://www.cursor.com/agents/mcp/oauth/callback?x=1',
      'https://cursor.com/agents/mcp/oauth/callback',
      'https://www.cursor.com.example.net/agents/mcp/oauth/callback',
    ]) {
      const html = await consentFor(owner, [lookalike]);
      expect(html, lookalike).not.toContain('This is Grok Bot as a console');
      expect(html, lookalike).toContain('id="oauth-device"');
    }
    // The other consoles are still themselves.
    expect(await consentFor(owner, [CLAUDE_CALLBACK])).toContain('This is the Claude app');
  });
});

describe("Cursor's connector egress", () => {
  it('shares three addresses, so it gets ten times the per-address ceiling on /oauth', async () => {
    const statuses = async (address: string) => {
      const seen: number[] = [];
      for (let i = 0; i < 61; i++) seen.push((await register(`Burst ${i}`, [HOSTED], address)).status);
      return seen;
    };
    const elsewhere = await statuses('198.51.100.9');
    expect(elsewhere.slice(0, 60).every((status) => status === 201)).toBe(true);
    expect(elsewhere[60]).toBe(429);
    const cursor = await statuses('52.44.113.131');
    expect(cursor.every((status) => status === 201)).toBe(true);
  });
});
