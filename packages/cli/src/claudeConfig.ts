import path from 'node:path';
import { setupDigest, setupJson } from './terminalSetup.js';

const plain = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const key = (value: string) => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
function document(source: string): Record<string, any> {
  let config: unknown;
  try { config = source ? JSON.parse(source) : {}; } catch { throw new Error('Claude configuration is not valid JSON. Nothing was changed.'); }
  if (!plain(config) || (config.projects !== undefined && !plain(config.projects)) || (config.mcpServers !== undefined && !plain(config.mcpServers))) throw new Error('Claude configuration has an unexpected projects value. Nothing was changed.');
  return config;
}
function local(config: Record<string, any>, checkout: string, alternate = checkout): { name: string; project: Record<string, any> } | undefined {
  const paths = new Set([key(checkout), key(alternate)]);
  const matches = Object.entries(config.projects ?? {}).filter(([name]) => paths.has(key(name)));
  if (matches.length > 1) throw new Error('Claude configuration has ambiguous checkout aliases. Nothing was changed.');
  if (!matches.length) return undefined;
  const [name, project] = matches[0]!;
  if (!plain(project) || (project.mcpServers !== undefined && !plain(project.mcpServers))) throw new Error('Claude checkout configuration is not an object. Nothing was changed.');
  return { name, project };
}
function entry(source: string, checkout: string, alias: string, alternate?: string): unknown {
  return local(document(source), checkout, alternate)?.project.mcpServers?.[alias];
}
export function claudeEntryBearer(source: string, checkout: string, alias: string, endpoint: string, alternate = checkout): string | null | undefined {
  let candidate: unknown;
  try { candidate = entry(source, checkout, alias, alternate); } catch { return null; }
  if (candidate === undefined) return undefined;
  if (!plain(candidate) || candidate.type !== 'http' || candidate.url !== endpoint || !plain(candidate.headers) ||
      Object.keys(candidate).some((name) => !['type', 'url', 'headers'].includes(name)) || Object.keys(candidate.headers).length !== 1) return null;
  const header = candidate.headers.Authorization ?? candidate.headers.authorization;
  return typeof header === 'string' ? /^Bearer (stma_[a-f0-9]{40})$/.exec(header)?.[1] ?? null : null;
}
export function claudeLocalEntries(source: string, checkout: string, alternate = checkout): Record<string, unknown> | null | undefined {
  try { return local(document(source), checkout, alternate)?.project.mcpServers; } catch { return null; }
}
/** Data-only native HTTP registration: no credential ever enters a child argv. */
export function appendClaudeEntry(source: string, checkout: string, alias: string, endpoint: string, token: string, alternate = checkout): string {
  if (!/^stma-[a-z0-9-]{1,40}$/.test(alias) || !/^stma_[a-f0-9]{40}$/.test(token)) throw new Error('Invalid Claude connection identity.');
  const config = document(source);
  const at = local(config, checkout, alternate);
  const project = at?.project ?? {};
  if (Object.hasOwn(project.mcpServers ?? {}, alias) || Object.hasOwn(config.mcpServers ?? {}, alias)) throw new Error('Claude already has this MCP entry. Nothing was changed.');
  const visible = [config.mcpServers, project.mcpServers].filter(plain);
  if (visible.some((servers) => Object.values(servers).some((value) => plain(value) && value.url?.replace?.(/\/+$/, '') === endpoint))) throw new Error('Claude already connects to this endpoint. Nothing was changed.');
  config.projects ??= {};
  config.projects[at?.name ?? checkout] = { ...project, mcpServers: { ...(project.mcpServers ?? {}), [alias]: { type: 'http', url: endpoint, headers: { Authorization: `Bearer ${token}` } } } };
  const next = setupJson(config);
  if (claudeEntryBearer(next, checkout, alias, endpoint, alternate) !== token) throw new Error('Claude connection could not be verified.');
  return next;
}
/** Remove only the exact static-header entry; changed/foreign entries survive. */
export function removeClaudeEntry(source: string, checkout: string, alias: string, endpoint: string, bearerDigest: string, alternate = checkout): string | undefined {
  const candidate = claudeEntryBearer(source, checkout, alias, endpoint, alternate);
  if (candidate === undefined) return source;
  if (!candidate || setupDigest(candidate) !== bearerDigest) return undefined;
  const config = document(source); const at = local(config, checkout, alternate)!;
  delete at.project.mcpServers[alias];
  if (!Object.keys(at.project.mcpServers).length) delete at.project.mcpServers;
  if (!Object.keys(at.project).length) delete config.projects[at.name];
  if (!Object.keys(config.projects).length) delete config.projects;
  return setupJson(config);
}
