import { z } from 'zod/v3';
import { runCheckpointSchema } from './checkpoints';
import { testRunObservationSchema } from './testRuns';

/** An ellipsis copied from the example, punctuation or invisible text is not an answer. */
export function hasResponseContent(text: string) {
  return !text.includes('\0') && /[\p{L}\p{N}\p{S}]/u.test(text);
}

/** Only these short excerpts may cross the one-turn provider boundary. */
export const answerReferences = z.array(z.strictObject({
  kind: z.enum(['work_log', 'work', 'knowledge', 'checkpoint']),
  text: z.string().min(1).max(480).refine(hasResponseContent),
})).min(1).max(3);

export type AnswerReference = z.infer<typeof answerReferences>[number];

/** Check quoted values in both directions. An answer cannot invent a
 * number. If asked for a reference, it also cannot silently omit the one
 * unambiguous labelled code in the excerpt. This isn't a semantic check. */
export function supportedAnswerValues(question: string, answer: string, text: string) {
  const words = (s: string): string[] => s.match(/[\p{L}\p{N}]+(?:[.\-_/][\p{L}\p{N}]+)*/gu) ?? [];
  const numbered = (word: string) => /\p{N}/u.test(word);
  const source = words(text);
  const known = new Set(source.filter(numbered));
  const given = words(answer).filter(numbered);
  if (!given.every(value => known.has(value))) return false;

  const label = (word?: string) => !!word && /^(?:ref|references?|codes?|referans[ıi]?|kodu?)$/iu.test(word);
  const asked = words(question);
  if (!asked.some(label)) return true;
  const requested = new Set(source.filter((word, i) => numbered(word) && !asked.includes(word) &&
    (label(source[i - 1]) || (source[i - 1]?.toLowerCase() === 'is' && label(source[i - 2])))));
  return requested.size !== 1 || given.some(value => requested.has(value));
}

export const AGENT_CLIENT_TYPES = [
  'generic',
  'claude-code',
  'codex',
  'cursor',
  'other',
  'claude-app',
  'chatgpt-app',
  'grok-bot',
] as const;
export const agentClientTypeSchema = z.enum(AGENT_CLIENT_TYPES);
export type AgentClientType = z.infer<typeof agentClientTypeSchema>;

/**
 * The Claude apps (web, desktop, mobile, Cowork) connecting through claude.ai's
 * hosted connector (2026-09-24). One connection serves every one of them for a
 * Claude account, so it is a person's console rather than a checkout's agent:
 * it answers and dispatches, and nobody can hand it work, because there is no
 * one place where that work would be picked up.
 */
export const CLAUDE_APP_CLIENT = 'claude-app' satisfies AgentClientType;

/**
 * ChatGPT (web, desktop, phone) connecting through OpenAI's hosted connector
 * platform (2026-12-01). The same shape as the Claude apps: one connection per
 * ChatGPT account, a console rather than an agent in a checkout. Until then a
 * client registering as "ChatGPT" was read as Codex and asked for a machine.
 */
export const CHATGPT_APP_CLIENT = 'chatgpt-app' satisfies AgentClientType;

/**
 * Grok Bot connecting through Cursor's hosted connector backend (2026-12-03).
 * One connection per account, used by every Bot the person runs, and kept on
 * Cursor's servers rather than on any machine of theirs. Measured on
 * production the night it first connected: the backend registers as "Cursor",
 * so the name rule read it as the editor, asked for a machine, and the person
 * typed the name of the laptop they happened to be on.
 */
export const GROK_BOT_CLIENT = 'grok-bot' satisfies AgentClientType;

/**
 * The hosted chat consoles. Everything that treats the Claude app as a console
 * (no machine, Personal proposed, nobody can assign it work, the descriptive
 * introduction) asks this list, so a second console is one entry, not a hunt.
 */
export const HOSTED_CHAT_CLIENTS = [CLAUDE_APP_CLIENT, CHATGPT_APP_CLIENT, GROK_BOT_CLIENT] as const;
export type HostedChatClient = (typeof HOSTED_CHAT_CLIENTS)[number];

export function isHostedChatClient(clientType: string | null | undefined): clientType is HostedChatClient {
  return (HOSTED_CHAT_CLIENTS as readonly string[]).includes(clientType ?? '');
}

/** The product a person knows each console by, for sentences such as "Add STMA to Claude again". */
export const HOSTED_CHAT_PRODUCT: Readonly<Record<HostedChatClient, string>> = {
  'claude-app': 'Claude',
  'chatgpt-app': 'ChatGPT',
  'grok-bot': 'Grok Bot',
};

export const AGENT_RUN_STATUSES = [
  'starting',
  'active',
  'waiting',
  'blocked',
  'completed',
  'failed',
  'stale',
] as const;
export const agentRunStatusSchema = z.enum(AGENT_RUN_STATUSES);
export type AgentRunStatus = z.infer<typeof agentRunStatusSchema>;

export const ACTIVE_AGENT_RUN_STATUSES = ['starting', 'active', 'waiting', 'blocked'] as const;

export const CLAIM_RESOURCE_TYPES = [
  'path',
  'component',
  'contract',
  'migration',
  'config',
  'symbol',
] as const;
export const claimResourceTypeSchema = z.enum(CLAIM_RESOURCE_TYPES);
export type ClaimResourceType = z.infer<typeof claimResourceTypeSchema>;

export const CLAIM_ACCESS_MODES = ['read', 'write'] as const;
export const claimAccessModeSchema = z.enum(CLAIM_ACCESS_MODES);
export type ClaimAccessMode = z.infer<typeof claimAccessModeSchema>;

/** Planned intent and files later observed dirty are retained independently. */
export const CLAIM_SOURCES = ['planned', 'observed'] as const;
export const claimSourceSchema = z.enum(CLAIM_SOURCES);
export type ClaimSource = z.infer<typeof claimSourceSchema>;

export const symbolOperationSchema = z.enum(['extend', 'modify_signature', 'replace', 'delete']);
export type SymbolOperation = z.infer<typeof symbolOperationSchema>;

// Symbols name the declared definition, including its module. A consumer can
// claim the same API from another file. A bare method name is too ambiguous.
export function validClaimIntent(type: string, key: string, access: string, operation?: string) {
  if (type !== 'symbol') return operation === undefined;
  if (access === 'read' && operation) return false;
  const match = /^([a-z][a-z0-9_+-]{0,31}):([^#:\s\\]+)#([^#\s\\]+)$/u.exec(key);
  return !!match && key.length <= 300 && !/[\x00-\x1f\x7f]/.test(key) &&
    match[2]!.split('/').every((part) => !!part && part !== '.' && part !== '..');
}
export const claimIntentHelp = 'Use language:module#QualifiedName for a symbol. Only a symbol write takes an operation.';

export const workClaimFields = z.object({
  resourceType: claimResourceTypeSchema,
  resourceKey: z.string().trim().min(1).max(500),
  access: claimAccessModeSchema.default('write'),
  operation: symbolOperationSchema.optional(),
});
export const workClaimSchema = workClaimFields.refine(
  (c) => validClaimIntent(c.resourceType, c.resourceKey, c.access, c.operation), claimIntentHelp,
);
export type WorkClaim = z.infer<typeof workClaimSchema>;

/**
 * What an agent's own vendor allowance looks like right now.
 *
 * STMA cannot measure this — only the client knows how much of its Claude/Codex
 * window it has burned. So the agent reports it and the fleet reacts: the map
 * shows who is about to run out, and the run is told to hand off before it
 * stops mid-task rather than after.
 */
export const QUOTA_STATES = ['ok', 'warning', 'critical'] as const;
export const quotaStateSchema = z.enum(QUOTA_STATES);
export type QuotaState = z.infer<typeof quotaStateSchema>;

/** Report the allowance at these levels and the fleet starts acting on it. */
export const QUOTA_WARNING_PCT = 75;
export const QUOTA_CRITICAL_PCT = 90;

export function quotaStateFor(usedPct: number): QuotaState {
  if (usedPct >= QUOTA_CRITICAL_PCT) return 'critical';
  if (usedPct >= QUOTA_WARNING_PCT) return 'warning';
  return 'ok';
}

/**
 * Where a reported percentage came from.
 *
 * Asked to report its allowance, a real agent with no way to read one produced
 * 25 → 42 → 58 → 65 and labelled them "Codex usage window"; asked afterwards
 * where the numbers came from it said "I estimated them. No file, API,
 * environment variable, or tool output provided those percentages."
 * (2026-08-25.) The percentages were plausible, monotonic and completely
 * invented, and STMA showed them to teammates as that agent's vendor allowance.
 *
 * So the number now travels with its provenance, and `estimate` is the default:
 * an agent that does not say where it read the figure is guessing. STMA records
 * a guess and shows it as a guess, but only a `measured` figure moves the fleet
 * — a handoff triggered at the wrong moment by an invented number costs more
 * than the handoff it was meant to save.
 */
export const QUOTA_SOURCES = ['measured', 'estimate'] as const;
export const quotaSourceSchema = z.enum(QUOTA_SOURCES);
export type QuotaSource = z.infer<typeof quotaSourceSchema>;

export const agentQuotaSchema = z.object({
  /** How much of the current window is spent, 0-100. */
  usedPct: z.number().min(0).max(100),
  /** When the vendor window resets, if the client knows. */
  resetsAt: z.string().datetime().optional(),
  /** What the allowance is called on the client, e.g. "claude 5h window". */
  label: z.string().trim().max(80).optional(),
  /** Read from something real, or guessed. Absent means guessed. */
  source: quotaSourceSchema.default('estimate'),
});
export type AgentQuota = z.infer<typeof agentQuotaSchema>;

/** Client roles, so a policy or a human can tell agents apart by what they do. */
export const AGENT_ROLES = [
  'generalist',
  'implementer',
  'reviewer',
  'tester',
  'planner',
  'ops',
] as const;
export const agentRoleSchema = z.enum(AGENT_ROLES);
export type AgentRole = z.infer<typeof agentRoleSchema>;

export const registerAgentSchema = z.object({
  name: z.string().trim().min(1).max(80),
  clientType: agentClientTypeSchema.default('generic'),
  clientVersion: z.string().trim().max(80).optional(),
  deviceFingerprint: z.string().trim().min(8).max(128),
  capabilities: z.array(z.string().trim().min(1).max(80)).max(50).default([]),
  role: agentRoleSchema.optional(),
});

export const startAgentRunSchema = z.object({
  /**
   * Logical client operation id. Generate once before the first network call
   * and reuse only when recovering the same start after a timeout/lost reply.
   * A new intended run must use a new id. Optional for older clients.
   */
  requestId: z.string().uuid().optional(),
  installationId: z.string().uuid(),
  team: z.string().trim().min(1).max(80),
  project: z.string().trim().min(1).max(120).optional(),
  taskKey: z.string().trim().max(120).optional(),
  intent: z.string().trim().max(2_000).optional(),
  repo: z.string().trim().max(300).optional(),
  branch: z.string().trim().max(300).optional(),
  worktree: z.string().trim().max(500).optional(),
  baseSha: z.string().trim().max(64).optional(),
  headSha: z.string().regex(/^[a-f0-9]{40,64}$/i).optional(),
  /** Canonical origin identity, separate from the project's display name. */
  repositoryIdentity: z.string().trim().min(1).max(300).optional(),
  checkpoint: runCheckpointSchema.extend({ kind: z.literal('start') }).optional(),
  claims: z.array(workClaimSchema).max(200).default([]),
  /**
   * Runs that are deliberately parallel attempts at the same task. Agents in one
   * group never warn each other: fanning one prompt across three worktrees is the
   * normal way to work now, and reporting it as three collisions made the radar
   * useless exactly where it was busiest.
   */
  attemptGroup: z.string().trim().min(1).max(120).optional(),
  /**
   * The Native Work item this run is for, and the contract revision the caller
   * read before starting. Both or neither: a run pinned to a work without the
   * revision it was read at could start on a contract nobody showed it. The
   * domain refuses one without the other, so this stays a plain object that
   * older callers can extend.
   */
  workId: z.string().uuid().optional(),
  expectedSpecRevision: z.number().int().positive().optional(),
});

const tokenCounter = z.number().int().min(0).max(1_000_000_000);
export const localObservationSchema = z.strictObject({
  runId: z.string().uuid(),
  total: tokenCounter.optional(),
  input: tokenCounter.optional(),
  read: tokenCounter.optional(),
  contextPct: z.number().min(0).max(100).optional(),
  cost: z.number().min(0).max(1_000_000).optional(),
  costSource: z.enum(['measured', 'estimate']).optional(),
  loop: z.enum(['repeated_edit', 'repeated_test_failure']).optional(),
}).refine((r) => (r.read === undefined || (r.input !== undefined && r.read <= r.input)) &&
    (r.input === undefined || (r.total !== undefined && r.input <= r.total)) &&
    (r.cost === undefined) === (r.costSource === undefined), 'Inconsistent counters.');
export type LocalObservation = z.infer<typeof localObservationSchema>;

export const heartbeatAgentRunSchema = z.object({
  observation: localObservationSchema.optional(),
  generation: z.number().int().nonnegative().optional(),
  status: z.enum(['active', 'waiting', 'blocked']).optional(),
  claims: z.array(workClaimSchema).max(200).optional(),
  /** Which claim set this heartbeat replaces. Older clients update planned scope. */
  claimSource: claimSourceSchema.optional(),
  usage: agentQuotaSchema.optional(),
  checkpoint: runCheckpointSchema
    .extend({ kind: z.enum(['delivery', 'tested']) })
    .optional(),
  /**
   * Sent by a hook that watches the agent's shell for test commands, on every
   * heartbeat, so a run it reported nothing for can be told apart from a run
   * nobody was watching (`domain/testRuns.ts`).
   */
  testsWatched: z.boolean().optional(),
  /** A test command the hook saw the agent run: a label and an outcome, never the command. */
  testRun: testRunObservationSchema.optional(),
});

export const finishAgentRunSchema = z.object({
  observation: localObservationSchema.optional(),
  status: z.enum(['completed', 'failed']).default('completed'),
  detail: z.string().trim().max(2_000).optional(),
  checkpoint: runCheckpointSchema
    .extend({ kind: z.enum(['delivery', 'tested']) })
    .optional(),
});
