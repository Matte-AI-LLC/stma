import { z } from 'zod/v3';

/**
 * The delivery-flow document: how work is supposed to move in this team, from
 * "where does a change start" to "how does it reach production".
 *
 * Modelled after a real onboarding document — a team lead writes "Jira ticket →
 * branch named after it → PR → approval → merge → stage → UAT → prod" in a
 * markdown file and every new person (and now every agent) is expected to obey
 * it. This schema is that page as data, so STMA can hand agents the same rules
 * as prose, draw them as a picture, render the matching CI pipeline, and build
 * an agent setup handoff — four views of one document instead of four documents
 * that drift.
 *
 * It lives in the shared package for the same reason the policy schema does:
 * the server stores and serves it, agents receive it over MCP, and the CLI may
 * grow a `stma flow` verb — one schema, every boundary.
 */

export const TICKET_SYSTEMS = ['jira', 'github', 'azure-boards', 'none'] as const;
export type TicketSystem = (typeof TICKET_SYSTEMS)[number];

export const DEPLOY_TRIGGERS = ['pull-request', 'merge', 'tag', 'manual'] as const;
export type DeployTrigger = (typeof DEPLOY_TRIGGERS)[number];

export const MERGE_STRATEGIES = ['merge', 'squash', 'rebase'] as const;
export type MergeStrategy = (typeof MERGE_STRATEGIES)[number];

/** CI providers a flow can render a pipeline for. */
export const FLOW_PROVIDERS = ['azure-devops', 'github-actions'] as const;
export type FlowProvider = (typeof FLOW_PROVIDERS)[number];

// The `.describe()` texts are what an agent reads in `publish_workflow`'s input
// schema, the one place this document is written from outside the designer.
export const flowEnvironmentSchema = z.object({
  /** "stage", "uat", "prod" — also the CI environment name. */
  name: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[a-zA-Z0-9._-]+$/, 'letters, digits, dots, dashes')
    .describe('The environment, such as stage, uat or prod; also its name in CI.'),
  /** What sends a build here: a pull request, every merge, a version tag, or a person. */
  deployOn: z
    .enum(DEPLOY_TRIGGERS)
    .default('manual')
    .describe('What deploys here: each pull request, every merge to the base branch, a version tag, or a person.'),
  /** Somebody signs off before the deploy runs (approval gate on the CI environment). */
  approval: z.boolean().default(false).describe('Somebody signs off before the deploy runs.'),
  /** Real command CI runs; empty keeps this environment an explicit scaffold. */
  command: z
    .string()
    .trim()
    .max(300)
    .default('')
    .describe('The deploy command CI runs here. Empty keeps the rendered pipeline a scaffold. Secrets by name only, never their values.'),
});
export type FlowEnvironment = z.infer<typeof flowEnvironmentSchema>;

export const deliveryFlowSchema = z.object({
  /** One sentence a newcomer reads first. */
  intro: z.string().trim().max(300).default('').describe('One sentence a newcomer reads first.'),
  ticket: z
    .object({
      system: z
        .enum(TICKET_SYSTEMS)
        .default('none')
        .describe('The tracker a change starts from: jira, github (issues), azure-boards, or none.'),
      /** Example key, e.g. "PROJ-123" — the shape, not a real ticket. */
      keyPattern: z
        .string()
        .trim()
        .max(60)
        .default('')
        .describe('An example key such as PROJ-123: the shape, not a real ticket.'),
      /** Work must not start without a ticket. */
      required: z.boolean().default(false).describe('Work does not start without a ticket.'),
    })
    .default({})
    .describe('Where a change starts.'),
  branch: z
    .object({
      /** Naming rule with placeholders: {ticket}, {slug}, {type}. */
      pattern: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .default('feature/{ticket}-{slug}')
        .describe('Branch naming rule with the placeholders {ticket}, {slug} and {type}, such as feature/{ticket}-{slug}.'),
      /** The branch work forks from and merges back to. */
      from: z
        .string()
        .trim()
        .min(1)
        .max(60)
        .default('main')
        .describe('The branch work forks from and merges back to.'),
    })
    .default({})
    .describe('How a working branch is named and where it starts.'),
  /** Commands that must pass before a PR is opened; also the CI check stage. */
  checks: z
    .array(z.string().trim().min(1).max(200))
    .max(20)
    .default([])
    .describe('Commands that pass before a pull request is opened, such as npm test; they become the CI check stage.'),
  review: z
    .object({
      /** Approvals a PR needs before merge. 0 means none required. */
      approvals: z
        .number()
        .int()
        .min(0)
        .max(10)
        .default(1)
        .describe('Approvals a pull request needs before merge; 0 for none.'),
    })
    .default({})
    .describe('What a pull request needs before merge.'),
  mergeStrategy: z.enum(MERGE_STRATEGIES).default('squash').describe('How a pull request is merged.'),
  /** The road to production, in order. Empty means CI-only, no deploys. */
  environments: z
    .array(flowEnvironmentSchema)
    .max(8)
    .default([])
    .describe('The road to production, in order; empty for a flow that only runs checks.'),
  /** Extra house rules that fit no field above. */
  notes: z
    .array(z.string().trim().min(1).max(300))
    .max(20)
    .default([])
    .describe('House rules that fit no field above; each becomes a line of the brief.'),
});
export type DeliveryFlow = z.infer<typeof deliveryFlowSchema>;

export const EMPTY_DELIVERY_FLOW: DeliveryFlow = deliveryFlowSchema.parse({});

/** "PAY-421" — the shape of a Jira/Azure Boards ticket key, case-tolerant. */
export const TICKET_KEY_RE = /[A-Za-z][A-Za-z0-9]+-\d+/;

/**
 * The flow's branch naming rule as a regex. Placeholders become character
 * classes ({ticket} the ticket shape, everything else a slug segment); the
 * literal parts must match literally. Tolerant of case in the ticket half,
 * because "feature/pay-421-fix" is how the key actually gets typed.
 */
export function branchPatternToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const holes = escaped
    .replace(/\\\{ticket\\\}/g, '[A-Za-z][A-Za-z0-9]*-\\d+')
    .replace(/\\\{[a-zA-Z]+\\\}/g, '[A-Za-z0-9._-]+');
  return new RegExp(`^${holes}$`);
}

/**
 * What the delivery flow would say about this run, at the moment starting it is
 * still cheap to change. Advice, never refusal — the same stance as readiness:
 * a gate an agent can route around is worse than a sentence it can read.
 */
export function flowAdvice(
  flow: DeliveryFlow,
  run: { taskKey?: string | null; branch?: string | null },
): string[] {
  const warnings: string[] = [];
  const task = run.taskKey?.trim() ?? '';
  if (flow.ticket.required && flow.ticket.system !== 'none') {
    const ticketish =
      flow.ticket.system === 'github' ? /#\d+/.test(task) : TICKET_KEY_RE.test(task);
    if (!ticketish) {
      const shape =
        flow.ticket.system === 'github' ? '"#42"' : `"${flow.ticket.keyPattern || 'PROJ-123'}"`;
      warnings.push(
        `This team's delivery flow says work starts from a ticket (key like ${shape}) and this run names none. Ask your human which ticket this is, then restart the run with it as the task — the tracker is how the rest of the team finds this work.`,
      );
    }
  }
  const branch = run.branch?.trim();
  if (branch && flow.branch.pattern && !branchPatternToRegex(flow.branch.pattern).test(branch)) {
    warnings.push(
      `Branch "${branch}" does not follow this team's naming rule "${flow.branch.pattern}" (from ${flow.branch.from}). Rename it before opening the PR, or say out loud why this one is an exception.`,
    );
  }
  return warnings;
}
