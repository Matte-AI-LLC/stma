import { MCP_SERVER_NAME } from '@bridge/shared';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { checkWaitingRuns } from '../domain/agents';
import { eventFields, pollProjectEvents, type ProjectEventName } from '../domain/projectEvents';
import { workAccess } from '../domain/workAccess';
import { agentPrincipal } from '../domain/workTypes';
import { guardMcpToolCall, type AgentGrant } from '../lib/grants';
import { VERSION } from '../version';
import { toolProject } from './notes';
import { resolveTeam } from './shared';

// Modern discovery describes the whole authenticated endpoint. Clients
// that use it skip initialize, so they must also see the ordinary tools.
const extension = 'io.modelcontextprotocol/events';
const protocol = '2026-07-28';
const descriptions: Record<ProjectEventName, string> = {
  'work.assigned': 'An assignment for this installation is available in the inbox.',
  'handoff.created': 'A project handoff is available. Recheck its state and checkpoint.',
  'review.requested': 'A delivery awaits review. Only a human can accept it.',
  'claim.released': 'A waiting run can recheck its claims with update_run before editing.',
};
const available = Object.entries(eventFields).map(([name, field]) => ({
  name, description: descriptions[name as ProjectEventName], delivery: ['poll'],
  inputSchema: { type: 'object', properties: { team: { type: 'string' }, project: { type: 'string' } }, additionalProperties: false },
  payloadSchema: { type: 'object', properties: { [field]: { type: 'string', format: 'uuid' }, recheck: { const: true } },
    required: [field, 'recheck'], additionalProperties: false },
}));
const label = z.string().trim().min(1).max(200).optional();
const poll = z.object({
  name: z.string().min(1).max(128),
  arguments: z.object({ team: label, project: label }).strict().default({}),
  cursor: z.string().max(2048).nullable(),
  maxAgeMs: z.number().int().safe().nonnegative().optional(),
  maxEvents: z.number().int().safe().positive().optional(),
  _meta: z.record(z.unknown()).optional(),
}).strict();

export function isEventMethod(method: unknown) {
  return typeof method === 'string' && (method === 'server/discover' || method.startsWith('events/'));
}

const versionKey = 'io.modelcontextprotocol/protocolVersion';
const modern = z.object({
  jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number().int().safe()]),
  method: z.string(), params: z.object({
    _meta: z.object({
      [versionKey]: z.string(),
      'io.modelcontextprotocol/clientInfo': z.object({ name: z.string(), version: z.string() }),
      'io.modelcontextprotocol/clientCapabilities': z.record(z.unknown()),
    }).passthrough(),
  }).passthrough(),
});

type Request = z.infer<typeof modern>;

/** Legacy clients keep the SDK handshake and transport. Validate the new
 * per-request envelope before resolving a grant or dispatching any RPC. */
export function modernRequest(raw: unknown, headers: Headers) {
  const declared = headers.get('mcp-protocol-version');
  const calls: unknown[] = Array.isArray(raw) ? raw : [raw];
  if (declared !== protocol && !calls.some((candidate) => {
    const item = candidate as { method?: unknown; params?: { _meta?: Record<string, unknown> } } | null;
    return isEventMethod(item?.method) || item?.params?._meta?.[versionKey] !== undefined;
  })) return;
  const parsed = modern.safeParse(raw);
  const error = (code: number, message: string, data?: object) => ({
    error: { jsonrpc: '2.0', id: parsed.success ? parsed.data.id : null, error: { code, message, ...(data && { data }) } },
    status: code === -32601 ? 404 as const : 400 as const,
  });
  if (!parsed.success) return error(-32600, 'Invalid modern request');
  const { method, params } = parsed.data;
  const named = method === 'tools/call' || method === 'events/poll' || method === 'events/subscribe' ||
    method === 'events/stream' || method === 'events/unsubscribe';
  if (headers.get('mcp-method') !== method || declared !== params._meta[versionKey] ||
      (named ? !params.name || headers.get('mcp-name') !== params.name : headers.has('mcp-name')))
    return error(-32020, 'HeaderMismatch');
  if (declared !== protocol)
    return error(-32022, 'Unsupported protocol version', { supported: [protocol] });
  if (!isEventMethod(method) && !['tools/list', 'tools/call', 'ping'].includes(method))
    return error(-32601, 'Method not found');
  return { request: parsed.data };
}

export async function eventRequest(db: Db, userId: string, hosted: boolean, grant: AgentGrant,
  request: Request, instructions: string) {
  const base = { jsonrpc: '2.0', id: request.id };
  const error = (code: number, message: string, status: 200 | 400 | 404 = 200, data?: object) =>
    ({ body: { ...base, error: { code, message, ...(data && { data }) } }, status });
  const ok = (result: object) => ({ body: { ...base, result }, status: 200 as const });
  const { params, method } = request;
  const allowed = grant.installationId && !grant.execution && grant.accessMode !== 'analyst';
  if (method === 'server/discover') {
    return ok({ resultType: 'complete', supportedVersions: [protocol],
      capabilities: { tools: {}, extensions: allowed ? { [extension]: {} } : {} },
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: MCP_SERVER_NAME, title: 'STMA', version: VERSION } },
      instructions });
  }
  if (!allowed || !grant.installationId) return error(-32601, 'Method not found', 404);
  if (method === 'events/list') return ok({ resultType: 'complete', events: available });
  if (method !== 'events/poll') return ['events/stream', 'events/subscribe', 'events/unsubscribe'].includes(method)
    ? error(-32026, 'Only poll delivery is supported') : error(-32601, 'Method not found', 404);
  const input = poll.safeParse(params);
  if (!input.success) return error(-32602, 'Invalid polling parameters');
  const { arguments: args, name, cursor, maxEvents, maxAgeMs } = input.data;
  if (!Object.hasOwn(eventFields, name)) return error(-32023, 'Unknown event', 200, { kind: 'event' });
  const forbidden = () => error(-32024, 'Forbidden');
  if (await guardMcpToolCall(db, grant, 'list_work', args, ['team', 'project'])) return forbidden();
  const target = await resolveTeam(db, userId, args.team, hosted, grant);
  if ('error' in target) return forbidden();
  const project = await toolProject(db, target.team, grant, args.project);
  if ('error' in project || !(await workAccess(db, agentPrincipal(userId, grant), target.team.id, project.id))) return forbidden();
  if (name === 'claim.released') await checkWaitingRuns(db, userId, [target.team.id], [grant.installationId], project.id);
  return ok(await pollProjectEvents(db, { projectId: project.id, installationId: grant.installationId,
    userId, tokenId: grant.tokenId, name: name as ProjectEventName, cursor, maxEvents, maxAgeMs }));
}
