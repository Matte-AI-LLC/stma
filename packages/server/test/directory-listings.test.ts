import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { challengeToken, loadEnv } from '../src/env';
import { TOOL_ANNOTATIONS } from '../src/mcp/annotations';
import { TOOL_PARAMS } from '../src/routes/mcp';
import { startServer, type StartedServer } from '../src/server';

/**
 * What STMA hands to the directories that list it (2026-12-01): the MCP
 * Registry entry (`server.json`), the plugin in `plugins/stma` (Claude's
 * manifest and the portable Agent Plugins manifest that OpenAI and Cursor
 * read), the repository marketplace, the ZIP OpenAI's portal takes, and the
 * domain challenge OpenAI fetches back. Each directory has limits and a
 * reviewer; these tests hold the files to the limits so a later edit cannot
 * break a listing that nobody re-submits by hand, and hold the skills to the
 * tools and parameters that exist.
 */

const repo = path.join(__dirname, '..', '..', '..');
const readJson = (rel: string) => JSON.parse(readFileSync(path.join(repo, rel), 'utf8')) as Record<string, any>;
const version = readJson('packages/server/package.json').version as string;
const PLUGIN = path.join(repo, 'plugins', 'stma');

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

const isHttps = (value: unknown) => typeof value === 'string' && value.startsWith('https://') && value.length <= 1024;

describe('the MCP Registry entry', () => {
  it("names the hosted server under stma.ai's namespace, at the train's version", () => {
    const server = readJson('server.json');
    expect(server.$schema).toBe('https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
    expect(server.name).toMatch(/^ai\.stma\/[a-zA-Z0-9._-]+$/);
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.title.length).toBeLessThanOrEqual(100);
    expect(server.version).toBe(version);
    expect(server.remotes).toEqual([{ type: 'streamable-http', url: 'https://stma.ai/mcp' }]);
    expect(server.repository).toEqual({ url: 'https://github.com/Matte-AI-LLC/stma', source: 'github' });
    for (const icon of server.icons) expect(isHttps(icon.src)).toBe(true);
    expect(Object.keys(server).sort()).toEqual(
      ['$schema', 'description', 'icons', 'name', 'remotes', 'repository', 'title', 'version', 'websiteUrl'].sort(),
    );
  });
});

describe('the Claude plugin', () => {
  it('points at the same server and carries what the directory reads', () => {
    const manifest = readJson('plugins/stma/.claude-plugin/plugin.json');
    expect(manifest.name).toBe('stma');
    expect(manifest.version).toBe(version);
    expect(manifest.license).toBeTruthy();
    for (const key of ['documentationUrl', 'supportUrl', 'privacyPolicyUrl', 'termsOfServiceUrl', 'homepage']) {
      expect(isHttps(manifest[key]), key).toBe(true);
    }
    expect(existsSync(path.join(PLUGIN, manifest.icon))).toBe(true);
    expect(readJson('plugins/stma/.mcp.json')).toEqual({ mcpServers: { stma: { type: 'http', url: 'https://stma.ai/mcp' } } });

    const market = readJson('.claude-plugin/marketplace.json');
    expect(market.name).toBe('stma');
    expect(market.plugins).toEqual([expect.objectContaining({ name: 'stma', source: './plugins/stma' })]);
    // The directory needs a README of at least 40 words.
    expect(readFileSync(path.join(PLUGIN, 'README.md'), 'utf8').split(/\s+/).length).toBeGreaterThanOrEqual(40);
  });
});

describe('the portable plugin (OpenAI, Codex, Cursor)', () => {
  it("meets OpenAI's listing limits", () => {
    const manifest = readJson('plugins/stma/plugin.json');
    expect(manifest.$schema).toBe('https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
    expect(manifest.name).toBe('stma');
    expect(manifest.version).toBe(version);
    const openai = manifest.extensions['com.openai'];
    const ui = openai.interface;
    expect(ui.displayName.length).toBeLessThanOrEqual(30);
    expect(ui.shortDescription.length).toBeLessThanOrEqual(30);
    expect(ui.longDescription.length).toBeLessThanOrEqual(4000);
    expect(ui.developerName.length).toBeLessThanOrEqual(80);
    for (const key of ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL']) expect(isHttps(ui[key]), key).toBe(true);
    expect(ui.defaultPrompt.length).toBeLessThanOrEqual(3);
    expect(new Set(ui.defaultPrompt).size).toBe(ui.defaultPrompt.length);
    for (const prompt of ui.defaultPrompt) expect(prompt.length).toBeLessThanOrEqual(128);
    expect(ui.capabilities.length).toBeLessThanOrEqual(20);
    expect(ui.brandColor).toMatch(/^#[0-9A-Fa-f]{6}$/);
    for (const key of ['composerIcon', 'logo']) {
      expect(ui[key]).toMatch(/^\.\/assets\//);
      expect(existsSync(path.join(PLUGIN, ui[key]))).toBe(true);
    }
    expect(existsSync(path.join(PLUGIN, openai.onboardingSkill))).toBe(true);
  });

  it('has exactly the review cases an initial MCP review needs, each naming real tools', () => {
    const cases = readJson('plugins/stma/plugin.json').extensions['com.openai'].review.test_cases;
    expect(cases.positive).toHaveLength(5);
    expect(cases.negative).toHaveLength(3);
    for (const item of cases.positive) {
      for (const key of ['description', 'prompt', 'tools_triggered', 'expected_behavior']) expect(item[key], key).toBeTruthy();
      for (const tool of String(item.tools_triggered).split(/[\s,]+/).filter(Boolean)) {
        expect(TOOL_ANNOTATIONS[tool], tool).toBeDefined();
      }
    }
    for (const item of cases.negative) expect(item.description && item.prompt).toBeTruthy();
    // Reviewer access goes through the portal's secure form, never the package.
    const raw = readFileSync(path.join(PLUGIN, 'plugin.json'), 'utf8');
    expect(raw).not.toMatch(/test_credentials|reviewer_instructions|password/i);
  });

  it('keeps mcp.json to the Agent Plugins schema, which allows no extra key on a server', () => {
    const mcp = readJson('plugins/stma/mcp.json');
    expect(Object.keys(mcp).sort()).toEqual(['$schema', 'mcpServers']);
    expect(mcp.mcpServers).toEqual({ stma: { type: 'streamable-http', url: 'https://stma.ai/mcp' } });
  });

  it("asks Hermes to gate the server's writes, on a server the package declares", () => {
    // Hermes reads `trust` per server from plugin.json, not mcp.json; `untrusted`
    // asks the person before any tool not marked readOnlyHint: true, as the
    // Claude app does before a write. Other harnesses ignore the namespace.
    const hermes = readJson('plugins/stma/plugin.json').extensions['com.nousresearch.hermes'];
    expect(hermes).toEqual({ servers: { stma: { trust: 'untrusted' } } });
    expect(Object.keys(readJson('plugins/stma/mcp.json').mcpServers)).toEqual(Object.keys(hermes.servers));
  });
});

describe('the skills', () => {
  const skillDirs = readdirSync(path.join(PLUGIN, 'skills'));

  it('each has its directory as its name and one line of description', () => {
    expect(skillDirs.sort()).toEqual(['continue-work', 'coordinate-work', 'get-started', 'hand-off', 'team-status']);
    for (const dir of skillDirs) {
      // A Windows checkout has CRLF line endings (git's autocrlf), which a
      // frontmatter reader accepts; the nightly Windows lane failed here alone.
      const text = readFileSync(path.join(PLUGIN, 'skills', dir, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
      const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
      expect(front, dir).toBeTruthy();
      expect(front).toMatch(new RegExp(`^name: ${dir}$`, 'm'));
      expect(front).toMatch(/^description: \S.{20,}$/m);
      expect(text.split('\n').length).toBeLessThan(500);
    }
  });

  it('name only tools and parameters that exist', () => {
    const parameters = new Set(Object.values(TOOL_PARAMS).flat());
    for (const dir of skillDirs) {
      const text = readFileSync(path.join(PLUGIN, 'skills', dir, 'SKILL.md'), 'utf8');
      for (const [, word] of text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
        expect(word in TOOL_ANNOTATIONS || parameters.has(word!), `${dir}: ${word}`).toBe(true);
      }
    }
  });
});

describe('every file handed to a directory', () => {
  it('carries no em dash, no private identifier and no credential', () => {
    const files = [
      ...filesUnder(PLUGIN).filter((file) => !file.endsWith('.png')),
      path.join(repo, 'server.json'),
      path.join(repo, '.claude-plugin', 'marketplace.json'),
    ];
    // Joined here, as the mirror's own scan spells them: this file ships in the
    // public tree, which refuses the literals.
    const privateNames = ['stma-' + 'internal', 'docs/' + 'business'];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toContain('—');
      for (const name of privateNames) expect(text, file).not.toContain(name);
      expect(text, file).not.toMatch(/stma_(?:pat|oauth|enroll)_[a-z0-9]{8,}/i);
    }
  });
});

describe("OpenAI's package", () => {
  it('holds the portable files only, and only its mcp.json declares OAuth', async () => {
    const script = await import(pathToFileURL(path.join(repo, 'scripts', 'plugin-package.mjs')).href);
    const out = mkdtempSync(path.join(tmpdir(), 'stma-plugin-package-'));
    try {
      const stage = script.stageOpenAiPlugin(out) as string;
      const shipped = filesUnder(stage).map((file) => path.relative(stage, file).split(path.sep).join('/'));
      expect(shipped.some((file) => file.startsWith('.claude-plugin') || file === '.mcp.json')).toBe(false);
      for (const top of script.OPENAI_FILES as string[]) expect(shipped.some((file) => file === top || file.startsWith(`${top}/`)), top).toBe(true);
      const packaged = JSON.parse(readFileSync(path.join(stage, 'mcp.json'), 'utf8'));
      expect(packaged.mcpServers.stma.extensions).toEqual({ 'com.openai': { auth: { type: 'oauth', client: { mode: 'dcr' } } } });
      // The repository's copy stays strict for Cursor.
      expect(readJson('plugins/stma/mcp.json').mcpServers.stma.extensions).toBeUndefined();
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("OpenAI's domain challenge", () => {
  let withToken: StartedServer;
  let without: StartedServer;
  const dirs: string[] = [];
  const boot = (openaiAppsChallenge: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stma-challenge-'));
    dirs.push(dir);
    return startServer(loadEnv({
      port: 0,
      host: '127.0.0.1',
      nodeEnv: 'test',
      devMode: true,
      databaseUrl: undefined,
      pgliteDir: dir,
      openaiAppsChallenge,
    }));
  };

  beforeAll(async () => {
    [withToken, without] = await Promise.all([boot('oa-chal_7f3K.9x'), boot('')]);
  }, 120_000);

  afterAll(async () => {
    await Promise.all([withToken?.close(), without?.close()]);
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it('serves exactly the token, as plain text, only when one is configured', async () => {
    const served = await fetch(`${withToken.url}/.well-known/openai-apps-challenge`);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe('oa-chal_7f3K.9x');
    expect(served.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(served.headers.get('cache-control')).toBe('no-store');
    expect((await fetch(`${without.url}/.well-known/openai-apps-challenge`)).status).toBe(404);
  });

  it('refuses a token it would serve wrong', () => {
    expect(challengeToken('OPENAI_APPS_CHALLENGE', undefined)).toBe('');
    expect(challengeToken('OPENAI_APPS_CHALLENGE', '  abc-123  ')).toBe('abc-123');
    for (const bad of ['two words', 'x'.repeat(513), 'tökén']) {
      expect(() => challengeToken('OPENAI_APPS_CHALLENGE', bad), bad).toThrow(/OPENAI_APPS_CHALLENGE/);
    }
  });
});
