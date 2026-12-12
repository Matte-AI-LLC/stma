import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The public manifests, the registry and plugin manifests that carry the same
 * number, plus the hosted composition when this is the private development
 * tree. The generated public mirror has no ee/ directory, so the
 * optional entry disappears there without changing its release commands.
 */
const manifests = [
  'package.json',
  'packages/shared/package.json',
  'packages/server/package.json',
  'packages/cli/package.json',
  // Not npm packages, but each names the hosted server's version: the MCP
  // Registry entry and the two plugin manifests (2026-12-01). The registry
  // refuses a version it already has, and the directories read the plugin's
  // version to tell one release from the next, so they move with the train.
  'server.json',
  'plugins/stma/.claude-plugin/plugin.json',
  'plugins/stma/plugin.json',
];
if (existsSync(fileURLToPath(new URL('../ee/package.json', import.meta.url)))) {
  manifests.push('ee/package.json');
}
export const MANIFESTS = manifests;

/** Packages that are actually published to npm. */
export const PUBLISHED = ['packages/server/package.json', 'packages/cli/package.json'];
