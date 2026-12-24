import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { collectSkills, type ScanOptions } from './skills.js';
import { parse } from 'smol-toml';
import { agentSurfaceSchema, fingerprintJson, type AgentSurface } from '@bridge/shared';

type Item = AgentSurface['items'][number];
type Json = Record<string, unknown>;
type Query = (method: 'initialize' | 'tools/list', params: Json) => Promise<unknown>;

function record(input: unknown): Json {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Invalid descriptor');
  return input as Json;
}
const opaque = (key: string) => fingerprintJson(key).slice(0, 16);
// Exclude secret-bearing transport and process settings even from the hash.
// Only digests and fixed labels leave this module.
function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).filter(([key]) => !/(env|header|auth|password|token|secret|cookie|api.?key|credential)/i.test(key))
      .map(([key, child]) => [key, scrub(child)]));
  return value;
}

function boundedRead(root: string, name: string): string {
  const file = path.resolve(root, name);
  if (!file.startsWith(root + path.sep) || realpathSync(file) !== file || !lstatSync(file).isFile()) throw Error('Unsafe input');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (info.nlink !== 1 || !info.isFile() || info.size > 1_048_576) throw Error('Invalid input');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

export function toolDigest(label: string, version: unknown, tools: unknown): Item {
  if (!Array.isArray(tools) || tools.length > 500) throw Error('Invalid tools');
  const sorted = tools.map((tool) => {
    const row = record(tool);
    if (typeof row.name !== 'string' || !row.name || row.name.length > 256) throw Error('Invalid tool name');
    record(row.inputSchema);
    return { name: row.name, description: row.description, title: row.title, inputSchema: row.inputSchema,
      outputSchema: row.outputSchema, annotations: row.annotations, execution: row.execution };
  }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  if (new Set(sorted.map((tool) => tool.name)).size !== sorted.length) throw Error('Duplicate tool');
  return { kind: 'tools', key: label === 'stma' ? label : opaque(label), hash: fingerprintJson(sorted),
    ...(typeof version === 'string' && version.length <= 50 && /^[0-9]+(?:\.[0-9]+){1,3}(?:-[A-Za-z0-9.-]+)?$/.test(version) ? { version } : {}) };
}

async function liveCatalog(query: Query) {
  const init = record(await query('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'stma-surface', version: '1.0.0' } }));
  const tools: unknown[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const page = record(await query('tools/list', cursor ? { cursor } : {}));
    if (!Array.isArray(page.tools) || page.tools.length + tools.length > 500) throw Error('Incomplete catalog');
    tools.push(...page.tools);
    if (page.nextCursor === undefined) return toolDigest('stma', record(init.serverInfo).version, tools);
    if (typeof page.nextCursor !== 'string' || !page.nextCursor || page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  throw Error('Incomplete catalog');
}

/** No command or server from a repository config is ever invoked. Other
 * catalogs are explicit local exports, scoped to the checkout by the operator. */
export async function collectAgentSurface(root: string, query?: Query, catalogs: string[] = [], scan?: ScanOptions): Promise<AgentSurface> {
  root = realpathSync(root);
  const items: Item[] = [];
  let partial = false;
  const add = (item: Item) => {
    if (items.length >= 120 || items.some((row) => row.kind === item.kind && row.key === item.key)) partial = true;
    else items.push(item);
  };
  if (query) {
    try { add(await liveCatalog(query)); } catch { partial = true; }
  }
  for (const file of catalogs.slice(0, 20)) {
    try {
      const data = record(JSON.parse(boundedRead(root, file)));
      if (typeof data.server !== 'string' || data.server === 'stma' || !data.server || data.nextCursor != null) throw Error();
      add(toolDigest(data.server, data.version, data.tools));
    } catch { partial = true; }
  }
  if (catalogs.length > 20) partial = true;
  const configs = ['.claude/settings.json', '.claude/settings.local.json', '.cursor/hooks.json', '.codex/hooks.json',
    '.codex/config.toml', '.cursor/mcp.json', '.mcp.json', 'hooks.json'];
  for (const [dir, allowed] of [['.cursor/rules', /\.(md|mdc)$/i], ['.claude', /^settings\..+\.json$/i]] as const) {
    try {
      const absolute = path.join(root, dir);
      if (realpathSync(absolute) !== absolute) throw Error();
      const names = readdirSync(absolute).filter((name) => allowed.test(name)).sort();
      if (names.length > 40) partial = true;
      for (const file of names.slice(0, 40)) configs.push(dir + '/' + file);
    } catch (error: any) { if (error?.code !== 'ENOENT') partial = true; }
  }
  for (const file of new Set(configs)) {
    try {
      const source = boundedRead(root, file);
      const rule = file.startsWith('.cursor/rules/');
      const data = rule ? { rule: source } : record(file.endsWith('.toml') ? parse(source) : JSON.parse(source));
      add({ kind: 'config', key: opaque(file), hash: fingerprintJson(scrub(data)) });
      for (const [name, value] of Object.entries(record(data.hooks ?? {})).slice(0, 121)) {
        add({ kind: 'hook', key: opaque(file + '/' + name), hash: fingerprintJson(scrub(value)) });
      }
      for (const [name, value] of Object.entries(record(data.mcpServers ?? data.mcp_servers ?? {})).slice(0, 121)) {
        add({ kind: 'mcp', key: opaque(file + '/' + name), hash: fingerprintJson(scrub(value)) });
      }
    } catch (error: any) { if (error?.code !== 'ENOENT') partial = true; }
  }
  const skills = collectSkills(root, scan);
  for (const { item } of skills.entries) add(item);
  partial ||= skills.partial;
  items.sort((a, b) => (a.kind + a.key).localeCompare(b.kind + b.key));
  return agentSurfaceSchema.parse({ schemaVersion: 1, skillInventory: 1, coverage: partial ? 'partial' : 'complete', items });
}
