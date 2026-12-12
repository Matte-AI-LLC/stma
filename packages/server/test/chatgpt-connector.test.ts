import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { agentInstallations, teams } from '../src/db/schema';
import { assignableAgents } from '../src/domain/assignments';
import { loadEnv } from '../src/env';
import { startServer, type StartedServer } from '../src/server';
import {
  CLAUDE_CALLBACK,
  authorizeParams,
  devLogin,
  pageText,
  postForm,
  registerClient,
  rpc,
  verifier,
} from './helpers/oauthClient';

/**
 * ChatGPT as a console (2026-12-01). OpenAI's plugin directory puts STMA in
 * front of ChatGPT the way Anthropic's directory put it in front of the Claude
 * apps, and until this change ChatGPT would have arrived the way the Claude app
 * first did: the name rule read "ChatGPT" as Codex, so it was asked for a
 * machine and could have been given work it has nowhere to pick up. ChatGPT's
 * callbacks decide it now, and every authorization response names its issuer
 * (RFC 9207), which is what gets ChatGPT's stable callback in the first place.
 */

let srv: StartedServer;
let dataDir: string;

const STABLE = 'https://chatgpt.com/connector_platform_oauth_redirect';
const PER_CONNECTION = 'https://chatgpt.com/connector/oauth/cb_7Hq-2x';

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-chatgpt-connector-'));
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

async function issuer(): Promise<string> {
  const metadata = (await (await fetch(`${srv.url}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
  expect(metadata.authorization_response_iss_parameter_supported).toBe(true);
  return metadata.issuer as string;
}

async function consentFor(cookies: Awaited<ReturnType<typeof devLogin>>, clientName: string, callback: string) {
  const clientId = await registerClient(srv.url, clientName, callback);
  const params = authorizeParams(srv.url, clientId, callback, 'look');
  const page = await fetch(`${srv.url}/oauth/authorize?${new URLSearchParams(params)}`, { headers: cookies.header() });
  expect(page.status).toBe(200);
  return page.text();
}

describe('ChatGPT connects as a console, not an agent', () => {
  it('asks for no machine, proposes Personal, names the issuer, and is nobody to give work to', async () => {
    const owner = await devLogin(srv.url, 'gpt-owner');
    expect((await postForm(srv.url, owner, '/app/teams', { name: 'GPT Console' })).status).toBe(302);
    const [team] = await srv.db.select().from(teams).where(eq(teams.slug, 'gpt-console'));

    const clientId = await registerClient(srv.url, 'ChatGPT', STABLE);
    const params = authorizeParams(srv.url, clientId, STABLE, 'gpt-state');
    const html = await (await fetch(`${srv.url}/oauth/authorize?${new URLSearchParams(params)}`, { headers: owner.header() })).text();
    expect(html).toContain('This is ChatGPT as a console');
    expect(html).not.toContain('This is the Claude app');
    expect(html).not.toContain('id="oauth-device"');
    expect(html).toContain('value="chatgpt-app"');
    expect(html).toMatch(/<option value="personal" selected/);
    expect(html).toContain('<code>chatgpt-app</code>');

    const allowed = await postForm(srv.url, owner, '/oauth/authorize', {
      ...params,
      decision: 'allow',
      name: 'chatgpt-app',
      access: 'personal',
      // A posted machine cannot rename where a console lives.
      device: 'somebody-laptop',
    });
    expect(allowed.status).toBe(302);
    const location = new URL(allowed.headers.get('location')!);
    expect(`${location.origin}${location.pathname}`).toBe(STABLE);
    expect(location.searchParams.get('state')).toBe('gpt-state');
    expect(location.searchParams.get('iss')).toBe(await issuer());

    const exchanged = await fetch(`${srv.url}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code: location.searchParams.get('code')!,
        redirect_uri: STABLE,
        code_verifier: verifier,
        resource: `${srv.url}/mcp`,
      }),
    });
    expect(exchanged.status).toBe(200);
    const token = (await exchanged.json()) as { access_token: string };
    await checkConsole(token.access_token, team!.id, team!.createdBy!);

    // A second one is allowed, and the page counts the first in ChatGPT's name.
    const again = await consentFor(owner, 'ChatGPT', STABLE);
    expect(again).toContain('You already have 1 live ChatGPT');
    expect(again).not.toContain('live Claude app');
  });

  it('knows a per-connection callback, and nothing that only looks like one', async () => {
    const owner = await devLogin(srv.url, 'gpt-lookalikes');
    expect((await postForm(srv.url, owner, '/app/teams', { name: 'GPT Lookalikes' })).status).toBe(302);
    expect(await consentFor(owner, 'ChatGPT', PER_CONNECTION)).toContain('This is ChatGPT as a console');
    for (const lookalike of [
      'https://chatgpt.com/connector/oauth/cb_7Hq-2x/extra',
      'https://chatgpt.com/connector/oauth/cb?x=1',
      'https://chatgpt.com.example.net/connector_platform_oauth_redirect',
      'https://example.net/connector_platform_oauth_redirect',
    ]) {
      const html = await consentFor(owner, 'ChatGPT', lookalike);
      expect(html, lookalike).not.toContain('This is ChatGPT as a console');
      expect(html, lookalike).toContain('id="oauth-device"');
    }
    // The Claude app is still the Claude app.
    expect(await consentFor(owner, 'Claude', CLAUDE_CALLBACK)).toContain('This is the Claude app');
  });

  it('names the issuer on a refusal too', async () => {
    const owner = await devLogin(srv.url, 'gpt-refuses');
    expect((await postForm(srv.url, owner, '/app/teams', { name: 'GPT Refuses' })).status).toBe(302);
    const clientId = await registerClient(srv.url, 'ChatGPT', STABLE);
    const params = authorizeParams(srv.url, clientId, STABLE, 'no-thanks');
    const denied = await postForm(srv.url, owner, '/oauth/authorize', { ...params, decision: 'deny' });
    expect(denied.status).toBe(302);
    const location = new URL(denied.headers.get('location')!);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('state')).toBe('no-thanks');
    expect(location.searchParams.get('iss')).toBe(await issuer());
  });
});

async function checkConsole(accessToken: string, teamId: string, ownerId: string) {
  const [app] = await srv.db.select().from(agentInstallations).where(eq(agentInstallations.userId, ownerId));
  expect(app).toMatchObject({ clientType: 'chatgpt-app', deviceLabel: 'chatgpt.com', name: 'chatgpt-app' });

  // The descriptive introduction, the one a chat gets, not the coding agent's.
  const init = await rpc(srv.url, accessToken, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'chatgpt-connector-test', version: '1.0.0' },
  });
  expect(init.status).toBe(200);
  const instructions = init.body.result.instructions as string;
  expect(instructions).toContain('nothing about it lives in the repository');
  expect(instructions).not.toContain('never look for it on disk');

  expect((await assignableAgents(srv.db, teamId)).map((agent) => agent.name)).not.toContain('chatgpt-app');

  // Agent connections lists it under its own card, not under the Claude app's.
  const owner = await devLogin(srv.url, 'gpt-owner');
  const page = await pageText(srv.url, owner, '/app/teams/gpt-console/connections');
  const chatgptCard = page.slice(page.indexOf('id="chatgpt"'), page.indexOf('id="connect"'));
  expect(chatgptCard).toContain('Use STMA from ChatGPT');
  expect(chatgptCard).toContain('chatgpt-app');
  expect(page).toContain('No Claude app connection of yours can work here yet.');
}
