import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { agentInstallations, users } from '../src/db/schema';
import { loadEnv } from '../src/env';
import { productAgentName } from '../src/routes/oauth';
import { startServer, type StartedServer } from '../src/server';
import { authorizeParams, devLogin, postForm, rpc, verifier } from './helpers/oauthClient';

/**
 * Hermes Agent (Nous Research) as an OAuth client of STMA (2026-12-01), the way
 * its MCP client runs the flow for a server configured with `auth: oauth`,
 * which is what `hermes mcp install` writes: protected-resource and
 * authorization-server discovery, Dynamic Client Registration (STMA offers no
 * Client ID Metadata Document, so Hermes falls back to it), a loopback callback
 * on one of its pinned ports, PKCE with the resource indicator, and an RFC 9207
 * check that rejects a redirect whose `iss` does not match the metadata.
 */

let srv: StartedServer;
let dataDir: string;

const CALLBACK = 'http://127.0.0.1:27890/callback';

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-hermes-client-'));
  srv = await startServer(loadEnv({
    port: 0,
    host: '127.0.0.1',
    nodeEnv: 'test',
    devMode: true,
    databaseUrl: undefined,
    pgliteDir: dataDir,
    hosted: true,
    betaUnmetered: true,
  }));
}, 120_000);

afterAll(async () => {
  await srv?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('Hermes Agent connects with OAuth', () => {
  it('discovers, registers, is named after itself, and gets a code whose issuer matches', async () => {
    const resource = (await (await fetch(`${srv.url}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, any>;
    expect(resource.resource).toBe(`${srv.url}/mcp`);
    const metadata = (await (await fetch(`${srv.url}/.well-known/oauth-authorization-server`)).json()) as Record<string, any>;
    expect(resource.authorization_servers).toContain(metadata.issuer);
    expect(metadata.code_challenge_methods_supported).toContain('S256');
    expect(metadata.registration_endpoint).toBe(`${srv.url}/oauth/register`);
    expect(metadata.authorization_response_iss_parameter_supported).toBe(true);
    // No CIMD offered, so Hermes registers dynamically.
    expect(metadata.client_id_metadata_document_supported).toBeUndefined();

    // The registration body an MCP SDK client sends.
    const registered = await fetch(metadata.registration_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Hermes Agent',
        redirect_uris: [CALLBACK],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
    expect(registered.status).toBe(201);
    const { client_id: clientId } = (await registered.json()) as { client_id: string };

    const owner = await devLogin(srv.url, 'hermes-owner');
    expect((await postForm(srv.url, owner, '/app/teams', { name: 'Hermes Desk' })).status).toBe(302);
    const params = authorizeParams(srv.url, clientId, CALLBACK, 'hermes-state');
    const page = await (await fetch(`${srv.url}/oauth/authorize?${new URLSearchParams(params)}`, { headers: owner.header() })).text();
    expect(page).toContain('value="hermes-agent"');
    expect(page).not.toContain('value="agent-agent"');
    // Hermes runs on a machine of the person's choosing, so the page asks which.
    expect(page).toContain('id="oauth-device"');
    expect(page).toContain('<code>generic</code>');

    const allowed = await postForm(srv.url, owner, '/oauth/authorize', {
      ...params,
      decision: 'allow',
      name: 'hermes-agent',
      device: 'hermes-box',
      access: 'personal',
    });
    expect(allowed.status).toBe(302);
    const location = new URL(allowed.headers.get('location')!);
    expect(`${location.origin}${location.pathname}`).toBe(CALLBACK);
    expect(location.searchParams.get('state')).toBe('hermes-state');
    expect(location.searchParams.get('iss')).toBe(metadata.issuer);

    const token = await fetch(`${srv.url}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code: location.searchParams.get('code')!,
        redirect_uri: CALLBACK,
        code_verifier: verifier,
        resource: `${srv.url}/mcp`,
      }),
    });
    expect(token.status).toBe(200);
    const { access_token: accessToken, refresh_token: refreshToken } = (await token.json()) as Record<string, string>;
    expect(refreshToken).toBeTruthy();

    const init = await rpc(srv.url, accessToken!, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'hermes-agent', version: '0.23.5' },
    });
    expect(init.status).toBe(200);

    const [owned] = await srv.db.select({ id: users.id }).from(users).where(eq(users.username, 'hermes-owner'));
    const [installation] = await srv.db.select().from(agentInstallations).where(eq(agentInstallations.userId, owned!.id));
    expect(installation).toMatchObject({ clientType: 'generic', name: 'hermes-agent', deviceLabel: 'hermes-box' });

    // Hermes's trust gate asks before any tool not marked readOnlyHint: true;
    // every STMA tool says which it is.
    const listed = await rpc(srv.url, accessToken!, 'tools/list');
    const tools = listed.body.result.tools as Array<{ name: string; annotations?: Record<string, unknown> }>;
    expect(tools.length).toBeGreaterThan(30);
    for (const tool of tools) expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe('boolean');
  });

  it('names an unknown client after its product, and falls back when it has none', () => {
    expect(productAgentName('Hermes Agent')).toBe('hermes-agent');
    expect(productAgentName('CodeRabbit (review)')).toBe('coderabbit');
    expect(productAgentName('  ---  ')).toBeUndefined();
    expect(productAgentName('x'.repeat(60))).toHaveLength(40);
  });
});
