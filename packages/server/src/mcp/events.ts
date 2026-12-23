import type { Context } from 'hono';
import type { AppEnv } from '../types';
import { subscribe, unsubscribe } from '../domain/eventWebhooks';
import { callbacksFor, callbackUrl, signingSecret } from '../lib/eventCallback';
import { streamEvents } from './eventStream';
import { MCP_SERVER_NAME } from '@bridge/shared';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { checkWaitingRuns } from '../domain/agents';
import { eventAccess } from '../domain/eventDelivery';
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
  'project.activity': 'A project event visible to this connection. Check event and subject_id, then reload the current record.',
  'question.escalated': 'A queued question needs its owner. Automatic processing must stop.',
  'snapshot.requested': 'A current platform report was requested. Only explicitly enabled local fields can be shared automatically.',
  'conflict.detected': 'An overlap was detected. Check current claims before editing.',
  'conflict.resolved': 'An overlap changed. Recheck ownership and remaining conflicts.',
  'contract.changed': 'Reload the Work contract and its revision.',
  'policy.published': 'Refresh the effective project policy.',
  'knowledge.changed': 'Check current authorized Knowledge context.',
  'note.shared': 'A project note is available.',
  'ci.completed': 'A workflow observation arrived. Check the bound repository and commit.',
  'ci.failed': 'A workflow failure was observed. Recheck its current state.',
  'delivery.decided': 'A delivery decision was recorded.',
  'delivery.changes_requested': 'The reviewer requested changes to a delivery.',
  'work.unblocked': 'A dependency cleared. Verify current readiness and execution authority.',
  'question.asked': 'A question for this connection. Read it with inbox and the question_id.',
  'question.received': 'The destination acknowledged receipt. A response may still be pending.',
  'question.answered': 'A reply is available. Read the exact answer with inbox and the question_id.',
  'question.cancelled': 'The sender withdrew this question. Stop any response in progress.',
  'message.posted': 'A note for this connection is available in inbox. No response requested.',
  'work.assigned': 'An assignment for this installation is available in the inbox.',
  'handoff.created': 'A project handoff is available. Recheck its state and checkpoint.',
  'review.requested': 'A delivery awaits review. Only a human can accept it.',
  'claim.released': 'A waiting run can recheck its claims with update_run before editing.',
};
const available = Object.entries(eventFields).map(([name, field]) => ({
  name, description: descriptions[name as ProjectEventName], delivery: ['poll', 'push'],
  inputSchema: { type: 'object', properties: { team: { type: 'string' }, project: { type: 'string' } }, additionalProperties: false },
  payloadSchema: { type: 'object', properties: { [field]: { type: 'string', format: 'uuid' }, recheck: { const: true },
      ...(name === 'project.activity' ? { event: { type: 'string', enum: Object.keys(eventFields).filter(n => n !== name) } } : {}) },
    required: [field, 'recheck', ...(name === 'project.activity' ? ['event'] : [])], additionalProperties: false },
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

const push = poll.omit({ maxEvents: true }).extend({ heartbeatMs: z.number().int().safe().positive().optional() });

const url = z.string().max(512).refine(callbackUrl);
const register = poll.omit({ maxEvents: true }).extend({
  delivery: z.object({ url, secret: z.string().max(100).refine(signingSecret) }).strict(),
  ttlMs: z.number().int().safe().nonnegative().nullable().optional(),
});
const deregister = poll.omit({ maxEvents: true, cursor: true, maxAgeMs: true }).extend({
  delivery: z.object({ url }).strict(),
});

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
  request: Request, instructions: string, c: Context<AppEnv>) {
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
  const callbacks = grant.scope === 'project' ? callbacksFor(grant.projectId) : [];
  if (method === 'events/list') return ok({ resultType: 'complete', events: callbacks.length
    ? available.map(event => ({ ...event, delivery: [...event.delivery, 'webhook'] })) : available });
  if (!['events/subscribe', 'events/unsubscribe', 'events/poll', 'events/stream'].includes(method))
    return error(-32601, 'Method not found', 404);
  if (method === 'events/subscribe' && !callbacks.length) return error(-32026, 'Webhook delivery is disabled');
  const input = method === 'events/stream' ? push.safeParse(params) :
    method === 'events/subscribe' ? register.safeParse(params) :
    method === 'events/unsubscribe' ? deregister.safeParse(params) : poll.safeParse(params);
  if (!input.success) return error(-32602, 'Invalid subscription parameters');
  const { arguments: args, name } = input.data;
  const keyArgs = params.arguments as object | undefined ?? {};
  const cursor = 'cursor' in input.data ? input.data.cursor : null;
  const maxAgeMs = 'maxAgeMs' in input.data ? input.data.maxAgeMs : undefined;
  if (!Object.hasOwn(eventFields, name)) return error(-32023, 'Unknown event', 200, { kind: 'event' });
  const forbidden = () => error(-32024, 'Forbidden');
  if (await guardMcpToolCall(db, grant, 'list_work', args, ['team', 'project'])) return forbidden();
  const target = await resolveTeam(db, userId, args.team, hosted, grant);
  if ('error' in target) return forbidden();
  const project = await toolProject(db, target.team, grant, args.project);
  if ('error' in project || !(await workAccess(db, agentPrincipal(userId, grant), target.team.id, project.id))) return forbidden();
  if (name === 'claim.released' || name === 'project.activity')
    await checkWaitingRuns(db, userId, [target.team.id], [grant.installationId], project.id);
  const source = { teamId: target.team.id, projectId: project.id, installationId: grant.installationId,
    userId, tokenId: grant.tokenId, name: name as ProjectEventName, cursor, maxAgeMs,
    // Only the aggregate local stream may carry a paired agent's references.
    // Callbacks, named subscriptions and every write keep the original actor.
    ...(!('delivery' in input.data) && name === 'project.activity' && grant.scope === 'project'
      ? { companionId: grant.companionInstallationId ?? null } : {}) };
  if (source.companionId && !await eventAccess(db, source, c.get('env').baseUrl)) return forbidden();
  if ('delivery' in input.data) {
    if (grant.scope !== 'project' || grant.projectId !== project.id) return forbidden();
    const { delivery } = input.data;
    if (method === 'events/unsubscribe') return await unsubscribe(db, source, delivery.url, keyArgs)
      ? ok({ resultType: 'complete' }) : error(-32023, 'Subscription not found', 200, { kind: 'subscription' });
    if (!callbacks.includes(delivery.url)) return forbidden();
    const result = await subscribe(db, source, delivery, keyArgs, 'ttlMs' in input.data && typeof input.data.ttlMs === 'number' ? input.data.ttlMs : undefined);
    if (!result) return forbidden();
    if ('exhausted' in result) return error(-32025, 'Subscription limit', 200,
      { limit: 'subscriptions', max: result.exhausted });
    return ok({ resultType: 'complete', ...result });
  }
  if (method === 'events/stream') {
    if (!c.req.header('accept')?.includes('text/event-stream')) return error(-32602, 'Accept text/event-stream');
    return (await streamEvents(c, source, request.id, 'heartbeatMs' in input.data ? input.data.heartbeatMs : undefined))
      ?? error(-32026, 'No stream available. Retry with events/poll.');
  }
  return ok(await pollProjectEvents(db, { ...source, maxEvents: 'maxEvents' in input.data ? input.data.maxEvents : undefined }));
}
