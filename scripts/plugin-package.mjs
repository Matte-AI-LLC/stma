#!/usr/bin/env node
/**
 * The ZIP OpenAI's plugin portal takes (platform.openai.com/plugins), built from
 * `plugins/stma` (2026-12-01).
 *
 * Two things differ from the folder in the repository, and both on purpose:
 *
 *   1. Only the chat-facing files go in: `plugin.json`, `mcp.json`, `skills/`,
 *      `assets/` and the README. The Claude files (`.claude-plugin/`,
 *      `.mcp.json`) stay out, so the portal reads one manifest and one MCP
 *      configuration, never a fallback. Local hooks stay in the repository plugin.
 *   2. `mcp.json` gains OpenAI's authentication declaration
 *      (`extensions["com.openai"].auth`: OAuth with dynamic client
 *      registration). The portal reads authentication from that file, while the
 *      Agent Plugins schema (1.1.0) allows no extra key on a server, and Cursor
 *      loads the repository's copy against that schema. So the repository keeps
 *      the strict file and only this package carries the extension.
 *
 *   node scripts/plugin-package.mjs [out-dir]
 *
 * Prints the path of the ZIP. Uses the system `zip`; without it, the staged
 * folder is left in place to be zipped by hand.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PLUGIN_DIR = path.join(root, 'plugins', 'stma');

/** What OpenAI's portal is told about signing in to the server. */
export const OPENAI_AUTH = { type: 'oauth', client: { mode: 'dcr' } };

/** The files of the OpenAI package, relative to the plugin folder. */
export const OPENAI_FILES = ['plugin.json', 'mcp.json', 'skills', 'assets', 'README.md'];

/**
 * Copy the portable files to `<outDir>/stma` and add the OpenAI declaration to
 * the copied `mcp.json`. Returns the staged folder.
 */
export function stageOpenAiPlugin(outDir) {
  const stage = path.join(outDir, 'stma');
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  for (const rel of OPENAI_FILES) {
    cpSync(path.join(PLUGIN_DIR, rel), path.join(stage, rel), { recursive: true });
  }
  const mcpFile = path.join(stage, 'mcp.json');
  const mcp = JSON.parse(readFileSync(mcpFile, 'utf8'));
  for (const server of Object.values(mcp.mcpServers)) {
    server.extensions = { 'com.openai': { auth: OPENAI_AUTH } };
  }
  writeFileSync(mcpFile, `${JSON.stringify(mcp, null, 2)}\n`);
  return stage;
}

function main() {
  const version = JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'plugin.json'), 'utf8')).version;
  const outDir = path.resolve(process.argv[2] ?? path.join(tmpdir(), `stma-plugin-${version}`));
  const stage = stageOpenAiPlugin(outDir);
  const zip = path.join(outDir, `stma-plugin-openai-${version}.zip`);
  rmSync(zip, { force: true });
  try {
    // -X leaves out extended attributes, so the archive holds the files and nothing else.
    execFileSync('zip', ['-r', '-X', '-q', zip, '.'], { cwd: stage, stdio: 'inherit' });
  } catch {
    console.error(`zip is not available here. The package is staged at ${stage}; zip its contents (not the folder itself).`);
    process.exit(1);
  }
  if (!existsSync(zip)) {
    console.error(`No archive was written. The package is staged at ${stage}.`);
    process.exit(1);
  }
  console.log(zip);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
