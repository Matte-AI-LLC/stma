import { ACTIVE_AGENT_RUN_STATUSES, type HandoffMode, type WorkArtifact } from '@bridge/shared';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../db';
import {
  agentInstallations,
  agentRuns,
  handoffs,
  messages,
  runCheckpoints,
  users,
  workDeliveries,
  workItems,
  workLinks,
} from '../db/schema';
import { canonicalRepositoryIdentity } from '../lib/projects';
import { verifyCheckpointResume } from './checkpoints';
import { isLocalAdapter } from './companions';
import { NOT_CARRIED, continuationFor } from './continuation';
import { TERMINAL_CONNECT_CAPABILITY } from './enrollments';
import { handoverFor } from './evidence';
import { getKnowledge } from './knowledge';
import { effectivePolicy } from './policies';
import { countProjectNotes, recentProjectNotes } from './projectNotes';
import { OPEN_HANDOFF_STATES } from './workAccess';
import { evaluateReadiness, type CriterionOutcome, type Readiness, type SelectorOutcome } from './workEvidence';
import type { RevisionContent } from './workRevisions';

/**
 * The Work page's harness readings (the 2026-12-03 agent harness plan, P0): what
 * an agent starts with, what each criterion is missing and who acts next, and
 * where work that changes hands stands for its receiver.
 *
 * Everything here is a read the page already had the right to make, with the
 * signed-in person's own access: the revision, evidence and `next_actions` the
 * route loaded, the effective policy and the Knowledge pointers through the
 * same reads `get_work_context` makes for an agent, and the handoff and
 * checkpoint rows of records linked to the work. Nothing is written. In
 * particular this never calls `getWorkContext`, which records a
 * `work_context_reads` row on every answer: a person opening the page is not an
 * agent reading its package, and a pilot that counts those rows must not count
 * page loads. Nothing marks a note read, accepts a handoff or starts a run.
 *
 * It is `consoleOnly` (acceptance/tiers.json): the Work detail page reads it,
 * and no tool, hook or domain write does. It deliberately does not live under
 * a `work*.ts` name, which is the agents surface.
 */

type Rec = Record<string, any>;

/** A step somebody takes next: what, who, and where on this page when the viewer may take it. */
export interface NextStep {
  text: string;
  /** Optional mechanics, separate from the state and the action to take. */
  help?: string;
  /** A name or a role; null when nobody in particular is meant. */
  who: string | null;
  /** An anchor on the Work page or a console address, only when the viewer may act there. */
  href: string | null;
  /** The link's words. */
  action: string | null;
}

export interface AgentLine {
  installationId: string;
  name: string;
  device: string | null;
  owner: string | null;
  client: string | null;
  /** What the connection record says about local hooks, and the record it comes from. */
  setup: { state: 'terminal_connect' | 'local_adapter' | 'paired_adapter' | 'none'; text: string };
  /**
   * What is known about this agent's work here and whose word it is: the
   * client's own reports (a run's status and checkout reports), or STMA's
   * reading of its records when no run of it is linked and live.
   */
  observed: { text: string; at: string | null; source: 'client' | 'stma' };
}

export interface StartView {
  workId: string;
  revision: number;
  goal: string;
  scope: { paths: string[]; components: string[]; contracts: string[] };
  artifactKind: string | null;
  riskTier: string;
  /** The effective policy the agent is served, by its hash and the versions it is merged from. */
  policy: { hash: string; workspaceVersion: number | null; projectVersion: number | null } | null;
  pinnedPolicyVersion: number | null;
  knowledge: { key: string; readable: boolean; currentVersionId: string | null; pinnedVersionId: string | null; pinnedIsCurrent: boolean | null }[];
  documents: { uri: string; title: string | null; version: string | null }[];
  required: { id: string; text: string; result: string }[];
  optional: number;
  blockers: { kind: string; reason: string; owner: string | null; nextAction: string; derived: boolean }[];
  unmet: { key: string; why: string }[];
  firstStep: NextStep;
  agents: AgentLine[];
  notes: { id: string; title: string; author: string | null; agent: string | null; device: string | null; viaBrowser: boolean; at: string }[];
  notesTotal: number;
}

export interface LastPass {
  /** The selector it was read for, in the page's words. */
  label: string;
  sequence: number;
  commit: string | null;
  at: string;
}

export interface CriterionView {
  id: string;
  required: boolean;
  result: string;
  /** Each selector as a separate source, its result now, and STMA's reading of why when it is not a pass. */
  sources: { source: string; label: string; result: string; reading: string | null }[];
  /** Sentences that tie an earlier delivery's pass to the current delivery's missing one. */
  earlier: string[];
  next: NextStep | null;
}

export type ResumeOutlook =
  | 'resumed'
  | 'completed'
  | 'closed'
  | 'accepted_now'
  | 'accepted_by_start'
  | 'inputs_pending'
  | 'resumed_before'
  | 'refused'
  | 'no_report'
  | 'no_receiver'
  | 'no_checkpoint';

export interface HandoverView {
  handoffId: string;
  sessionId: string;
  kind: 'handoff' | 'assignment';
  state: string;
  from: string | null;
  /** The named recipient: one agent, or one person, or nobody (offered to the team). */
  to: { agent: string | null; device: string | null; person: string | null };
  sentAt: string;
  acceptedAt: string | null;
  resumedAt: string | null;
  /** What the receiver must be on: the handoff's checkpoint, as the thread's "What was handed over" reads it. */
  expected: {
    repository: string;
    commit: string;
    kind: string;
    senderClean: boolean;
    tests: { passed: number; failed: number; notRun: number };
    reportedBy: string;
    at: string;
    providerFacts: { provider: string; subject: string; state: string }[];
  } | null;
  /** The sender's first step, as they wrote it: data, never an instruction. */
  firstStep: string | null;
  knowledgeLinked: boolean;
  receiver: { name: string; device: string | null } | null;
  /** The newest checkout report of the receiver's live runs in this project. */
  report: { kind: string; repository: string; commit: string; clean: boolean; at: string; runId: string } | null;
  outlook: { state: ResumeOutlook; text: string };
}

export interface HarnessView {
  start: StartView;
  criteria: CriterionView[];
  handovers: HandoverView[];
  /** The viewer's own newest run on this work and what it last reported: the `get_continuation` summary, scoped to the work. */
  own: Awaited<ReturnType<typeof continuationFor>> | null;
  notCarried: readonly string[];
  /** Earlier deliveries read for "the last pass": at most this many. */
  earlierRead: number;
}

export interface HarnessInput {
  viewer: { userId: string; username: string; workspaceOwner: boolean };
  team: { id: string; slug: string };
  project: { id: string; slug: string; name: string };
  /** The detail reply the page draws (`getWork`, view detail), read with the viewer's access. */
  work: Rec;
  /** `readEvidence` for the same work, read with the viewer's access. */
  evidence: Rec;
  /** The contract revision the page draws. */
  revision: RevisionContent;
}

/** Earlier deliveries read back for a criterion's last pass; each is one readiness evaluation. */
export const EARLIER_DELIVERIES_READ = 5;
const NOTES_SHOWN = 3;
const HANDOVERS_SHOWN = 5;

const PROVIDER_NAMES: Record<string, string> = { github: 'GitHub', 'azure-devops': 'Azure DevOps' };
const providerName = (provider: string | undefined) => (provider ? (PROVIDER_NAMES[provider] ?? provider) : 'the provider');
const CLIENT_NAMES: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex', cursor: 'Cursor' };
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 12) : null);
const cut = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value);

// ---------------------------------------------------------------------------
// Words. Pure, so the vocabulary is a table under test.
// ---------------------------------------------------------------------------

/** A selector, named the way the criteria table names it. */
export function selectorLabel(selector: Pick<SelectorOutcome, 'source' | 'provider' | 'subject' | 'artifact_kind'>): string {
  switch (selector.source) {
    case 'agent_report':
      return "The agent's report";
    case 'artifact':
      return `The agent's report on the delivered ${selector.artifact_kind ?? 'artifact'}`;
    case 'human_check':
      return "A person's check, in the decision";
    case 'provider_observation':
      return `${providerName(selector.provider)} observation of ${selector.subject ?? 'a check'}`;
    default:
      return String(selector.source);
  }
}

/**
 * Which of the four kinds of word a selector reads. The plan names them apart:
 * what an agent reported, what STMA itself read, what a provider observed and a
 * person's decision. STMA's own reading is the `reading` beside each result.
 */
export function sourceKind(source: string): 'agent' | 'provider' | 'person' {
  if (source === 'provider_observation') return 'provider';
  if (source === 'human_check') return 'person';
  return 'agent';
}

/** STMA's own reading of why a selector is not a pass: the reasons readiness gives, in words. */
export const STMA_READING: Record<string, string> = {
  no_delivery: 'no delivery has been submitted',
  delivery_for_older_revision: 'the delivery is for an older contract revision',
  no_evidence: 'nothing is recorded for the current delivery',
  older_than_max_age: 'the result is older than the rule allows',
  unversioned: 'the artifact names no exact version',
  reported_inconclusive: 'the report says it is inconclusive',
  no_verified_binding: 'no verified repository of this provider is bound to the project',
  repository_not_bound: 'the delivered repository is not one bound to this project',
  no_code_artifact: 'the delivery has no code artifact to check',
  not_observed: 'no result is recorded for the delivered commit',
  conflicting_observations: 'the observations disagree',
  provider_state_unknown: 'the provider reported neither a pass nor a failure',
  observations_truncated: 'more provider results match than one read holds',
  source_deleted: 'the checkpoint the evidence names no longer exists',
};

const deliveryWords = (delivery: { sequence: number; commit: string | null }) =>
  delivery.commit ? `commit ${delivery.commit} (delivery ${delivery.sequence})` : `delivery ${delivery.sequence}`;

/**
 * The sentence that ties an earlier pass to the current delivery, as the plan
 * puts it: "The last passing check was on A. No result is recorded for B."
 * An earlier pass never counts for the current delivery, and the sentence says
 * which delivery each half is about so nobody reads one as the other.
 */
export function earlierPassSentence(
  pass: LastPass,
  current: { sequence: number; commit: string | null },
  now: Pick<SelectorOutcome, 'result' | 'reason'>,
): string {
  const was = `${pass.label}: the last passing result was on ${deliveryWords(pass)}.`;
  const b = deliveryWords(current);
  if (now.result === 'fail') return `${was} It fails on ${b}.`;
  if (now.result === 'stale') return `${was} The result for ${b} is older than the rule allows.`;
  if (now.result === 'inconclusive') return `${was} The result for ${b} is inconclusive.`;
  if (now.reason === 'not_observed' || now.reason === 'no_evidence') return `${was} No result is recorded for ${b}.`;
  return `${was} For ${b}: ${STMA_READING[now.reason ?? ''] ?? 'it does not pass'}.`;
}

/** Comma-joined names, "an agent linked to this work" when there are none. */
const linkedWho = (agents: readonly string[]) => (agents.length ? agents.join(', ') : 'an agent linked to this work');

export interface ActionContext {
  /** `next_actions` the domain answered for the viewer. */
  actions: readonly string[];
  /** May decide on the current delivery (`readEvidence.may_decide` on the matching snapshot). */
  mayDecide: boolean;
  workspaceOwner: boolean;
  acceptor: string | null;
  /** Names of the agents on this work now: live linked runs, then open assignments and handoffs. */
  agents: readonly string[];
  teamSlug: string;
}

/**
 * What a criterion that does not pass needs next, who takes that step and,
 * only when the viewer may take it, the form or page where it is taken. A hint,
 * never authority: every write checks again, and a link drawn here never opens
 * a door `next_actions` keeps shut.
 */
export function criterionNext(outcome: Pick<CriterionOutcome, 'result' | 'reasons' | 'selectors'>, ctx: ActionContext): NextStep | null {
  if (outcome.result === 'pass') return null;
  const can = (name: string) => ctx.actions.includes(name);
  const agents = linkedWho(ctx.agents);
  const reasons = new Set(outcome.reasons);
  const decideLink = ctx.mayDecide ? { href: '#decision', action: 'Open the decision' } : { href: null, action: null };
  if (reasons.has('no_delivery')) {
    const assign = ctx.agents.length === 0 && can('assign');
    return {
      text: 'Needs a delivery: an agent linked to this work submits one with submit_work.',
      who: agents,
      href: assign ? '#assign-card' : null,
      action: assign ? 'Assign it to an agent' : null,
    };
  }
  if (reasons.has('delivery_for_older_revision')) {
    return { text: 'The delivery is for an older contract revision; a new delivery for the current one is needed.', who: agents, href: null, action: null };
  }
  if (outcome.result === 'fail') {
    const failing = outcome.selectors.find((s) => s.result === 'fail');
    return {
      text: `${failing ? selectorLabel(failing) : 'The evidence'} says it fails on the current delivery. A fix is a new delivery; this failure stays on record for this one.`,
      who: ctx.acceptor ? `${agents}; ${ctx.acceptor} may request changes` : agents,
      ...decideLink,
    };
  }
  if (reasons.has('no_verified_binding') || reasons.has('repository_not_bound')) {
    const selector = outcome.selectors.find((s) => s.reason === 'no_verified_binding' || s.reason === 'repository_not_bound');
    const owner = ctx.workspaceOwner;
    return {
      text: reasons.has('no_verified_binding')
        ? `STMA cannot observe ${selector?.subject ?? 'this check'}: no verified ${providerName(selector?.provider)} repository is bound to this project.`
        : `STMA cannot observe ${selector?.subject ?? 'this check'} on the delivered repository: it is not the one bound to this project. Bind it, or deliver from the bound repository.`,
      who: 'a workspace owner',
      href: owner ? `/app/teams/${ctx.teamSlug}/repositories` : null,
      action: owner ? 'Open Repositories' : null,
    };
  }
  const waiting = outcome.selectors.filter((s) => s.result !== 'pass');
  const human = waiting.find((s) => s.source === 'human_check');
  const provider = waiting.find((s) => s.source === 'provider_observation');
  const agent = waiting.find((s) => s.source === 'agent_report' || s.source === 'artifact');
  if (provider && (provider.reason === 'not_observed' || provider.reason === 'no_code_artifact')) {
    return {
      text:
        provider.reason === 'no_code_artifact'
          ? `${provider.subject ?? 'The check'} reads a delivered commit, and the delivery has none.`
          : `Waiting for ${providerName(provider.provider)} to report ${provider.subject ?? 'the check'} on the delivered commit. Run it, or run it again, on that commit.`,
      who: provider.reason === 'no_code_artifact' ? agents : `CI on ${providerName(provider.provider)}`,
      href: '#delivery-review',
      action: 'See the evidence',
    };
  }
  if (outcome.result === 'stale' || reasons.has('older_than_max_age')) {
    return { text: 'The result is older than the rule allows; run the check again on the delivered change.', who: agents, href: '#delivery-review', action: 'See the evidence' };
  }
  if (outcome.result === 'inconclusive' || reasons.has('conflicting_observations') || reasons.has('provider_state_unknown')) {
    return { text: 'No single result stands; run the check again so one does.', who: provider ? `CI on ${providerName(provider.provider)}` : agents, href: '#delivery-review', action: 'See the evidence' };
  }
  if (reasons.has('unversioned')) {
    return { text: 'The delivered artifact names no exact version (a commit, a version id or a sha256), so nothing about it counts.', who: agents, href: null, action: null };
  }
  if (reasons.has('source_deleted')) {
    return { text: 'The evidence names a checkpoint that no longer exists; it is reported again against one that does.', who: agents, href: null, action: null };
  }
  if (reasons.has('observations_truncated')) {
    return { text: 'More provider results match the delivered commits than STMA reads at once, so it reads this as unknown.', who: null, href: '#delivery-review', action: 'See the evidence' };
  }
  if (agent) {
    return {
      text: `Waiting for the agent's report on the current delivery (record_work_evidence). People do not record an agent's evidence.`,
      who: agents,
      href: null,
      action: null,
    };
  }
  if (human) {
    return {
      text: 'Waiting for a person to check it; the check is recorded inside the decision, against an exact artifact.',
      who: ctx.acceptor ?? 'the acceptor',
      ...decideLink,
    };
  }
  return { text: 'It does not pass yet.', who: agents, href: null, action: null };
}

const BLOCKER_WORDS = (kind: string) => kind.replace(/_/g, ' ');

export interface FirstStepInput {
  state: string;
  archived: boolean;
  missingForReady: readonly string[];
  blockers: StartView['blockers'];
  unmet: StartView['unmet'];
  owner: string | null;
  acceptor: string | null;
  needsDecision: boolean;
  /** The newest decision on the current delivery, when there is one. */
  currentDecision: { decision: string; sequence: number; criteria: string[] } | null;
  /** Live linked runs: the agent, its reported status. */
  runs: { agent: string; status: string }[];
  /** Open assignments and handoffs linked to the work, newest first. */
  offers: { kind: string; state: string; agent: string | null; person: string | null }[];
  ctx: ActionContext;
}

/**
 * The first step on this work: one sentence, who takes it, and where, for the
 * viewer, when they may. A blocker comes before everything else, because a
 * work that cannot move says why first; then the lifecycle in its own order.
 * The tool names are the ones the agent's own replies use.
 */
export function firstStep(input: FirstStepInput): NextStep {
  const can = (name: string) => input.ctx.actions.includes(name);
  const authority = [input.owner, input.acceptor].filter(Boolean).join(', ');
  const people = authority ? `${authority} or a workspace owner` : 'the owner, the acceptor or a workspace owner';
  if (input.archived) {
    return {
      text: 'Archived and read-only.',
      help: 'A person must reopen the work before an agent can continue.',
      who: people,
      href: can('reopen') ? '#reopen' : null,
      action: can('reopen') ? 'Reopen' : null,
    };
  }
  if (input.state === 'cancelled') {
    return { text: 'Cancelled.', help: 'A person must reopen the work before an agent can continue.', who: people, href: can('reopen') ? '#reopen' : null, action: can('reopen') ? 'Reopen' : null };
  }
  if (input.state === 'accepted') {
    return { text: 'Accepted by a person\'s recorded decision.', who: null, href: '#delivery-decisions', action: 'See the decision' };
  }
  const blocker = input.blockers[0];
  if (blocker) {
    return {
      text: `Blocked by ${BLOCKER_WORDS(blocker.kind)}: ${cut(blocker.reason, 240)} Next: ${cut(blocker.nextAction, 200)}`,
      who: blocker.owner ?? (blocker.derived ? people : 'whoever recorded it, the owner or the acceptor'),
      href: '#blockers',
      action: 'See the blockers',
    };
  }
  const waitOn = input.unmet[0];
  if (waitOn) {
    return {
      text: `Waits on ${waitOn.key} (${waitOn.why}). Accepting this work is refused until it is met.`,
      who: `${waitOn.key}'s acceptor`,
      href: '#blockers',
      action: 'See the dependency',
    };
  }
  if (input.state === 'draft') {
    if (input.missingForReady.length) {
      return {
        text: `Missing before it can be ready: ${input.missingForReady.join(', ')}.`,
        help: 'Complete the draft and mark it ready before assigning an agent.',
        who: people,
        href: can('patch') && can('transition:ready') ? '#edit-card' : null,
        action: can('patch') && can('transition:ready') ? 'Complete the contract' : null,
      };
    }
    return {
      text: 'The draft is complete.',
      help: 'Mark the draft ready before assigning an agent.',
      who: people,
      href: can('transition:ready') ? '#to-ready' : null,
      action: can('transition:ready') ? 'Mark it ready' : null,
    };
  }
  if (input.state === 'in_review' && input.needsDecision) {
    return {
      text: 'A delivery waits for a decision.',
      help: 'Acceptance requires every required criterion to pass. You can request changes either way.',
      who: input.acceptor ?? 'the acceptor',
      href: input.ctx.mayDecide ? '#decision' : '#delivery-review',
      action: input.ctx.mayDecide ? 'Open the decision' : 'See the delivery',
    };
  }
  if (input.currentDecision?.decision === 'request_changes') {
    const named = input.currentDecision.criteria.length ? ` (not met: ${input.currentDecision.criteria.join(', ')})` : '';
    return {
      text: `Changes were requested on delivery ${input.currentDecision.sequence}${named}.`,
      help: 'The linked agent submits a new delivery with submit_work.',
      who: linkedWho(input.ctx.agents),
      href: '#delivery-decisions',
      action: 'See the decision',
    };
  }
  const run = input.runs[0];
  if (run) {
    return {
      text: `${run.agent} has a run linked to this work (it reported ${run.status}).`,
      help: 'The agent delivers with submit_work. STMA checks each criterion against the evidence for that delivery.',
      who: input.runs.map((r) => r.agent).join(', '),
      href: '#criteria-and-readiness',
      action: 'See the criteria',
    };
  }
  const offer = input.offers[0];
  if (offer?.state === 'needs_attention') {
    const to = offer.agent ?? offer.person ?? 'The receiving agent';
    return {
      text: `${to} marked it as needing attention: it waits for a person before it goes on.`,
      who: 'the sender, or whoever can clear what the thread names',
      href: '#handover',
      action: 'See the handoff',
    };
  }
  if (offer?.state === 'offered') {
    const to = offer.agent ?? offer.person ?? 'the team';
    return {
      text: `Sent to ${to}, not accepted yet.`,
      help: 'The agent accepts with update_handoff, then works in a run linked to this work.',
      who: to,
      href: '#handover',
      action: 'See the handoff',
    };
  }
  if (offer) {
    const to = offer.agent ?? offer.person ?? 'an agent';
    return {
      text: `${to} accepted it. The agent can now resume in a linked run.`,
      help: 'The agent uses start_run with work_id or the run linked at acceptance, then update_handoff with resume.',
      who: to,
      href: '#handover',
      action: 'See the handoff',
    };
  }
  return {
    text: 'No agent assigned.',
    help: 'An assignment goes to one agent by name. The agent accepts it and starts a run linked to this work.',
    who: 'any member',
    href: can('assign') ? '#assign-card' : null,
    action: can('assign') ? 'Assign agent' : null,
  };
}

/**
 * What a resume would answer, from the receiver's newest checkout report. The
 * same comparison `transitionHandoff` makes (`verifyCheckpointResume`), and the
 * same one exception: a clean checkout of the right repository whose commit has
 * moved on is accepted when the receiving run began clean at the handed-over
 * commit. The page can only read what the receiver last reported; the resume
 * itself compares what the agent sends at that moment, and says so. A handoff
 * that was resumed once is not compared again: its way back from needs
 * attention is accepted on that first resume.
 */
export function resumeOutlook(input: {
  checkpoint: { repositoryIdentity: string; commitSha: string } | null;
  inputMode?: HandoffMode;
  report: { repositoryIdentity: string; commitSha: string; worktreeClean: boolean } | null;
  /** Start checkpoints of the receiver's live runs here, newest per run. */
  starts: { runId: string; repositoryIdentity: string; commitSha: string; worktreeClean: boolean }[];
  liveRuns: number;
  /** It was resumed before (and marked as needing attention since). */
  resumedBefore?: boolean;
}): { state: ResumeOutlook; text: string } {
  if (!input.checkpoint) {
    return { state: 'no_checkpoint', text: 'No commit was handed over, so nothing is compared at resume: the agent\'s own start_run records where it begins.' };
  }
  if (input.resumedBefore) {
    return {
      state: 'resumed_before',
      text: 'It was resumed on the handed-over commit before it was marked as needing attention: a resume back is accepted without comparing the commit again.',
    };
  }
  if (!input.report) {
    return {
      state: 'no_report',
      text: 'No current checkout report from the receiving agent: STMA has not seen where its checkout is. The resume compares what the agent reports when it sends it.',
    };
  }
  const pending = (git: string) => ({
    state: 'inputs_pending' as const,
    text: `${git} The first resume compares the receiver’s fixture and environment report under the pinned ${input.inputMode} policy.`,
  });
  const checked = verifyCheckpointResume(input.checkpoint, input.report);
  if (!('error' in checked)) {
    if (input.inputMode) return pending('The reported checkout matches.');
    return { state: 'accepted_now', text: 'Its newest report is the handed-over repository and commit in a clean checkout: a resume from there is accepted.' };
  }
  const sameRepository = canonicalRepositoryIdentity(input.report.repositoryIdentity) === input.checkpoint.repositoryIdentity;
  if (!sameRepository) {
    return {
      state: 'refused',
      text: `Its newest report is another repository (${canonicalRepositoryIdentity(input.report.repositoryIdentity)}): a resume from there is refused, and the handoff stays where it is.`,
    };
  }
  if (!input.report.worktreeClean) {
    return {
      state: 'refused',
      text: 'Its newest report has uncommitted changes: a resume needs a clean checkout, and the handoff stays where it is until one is reported.',
    };
  }
  // Same repository, clean, the commit moved on: the receiving run's start. With
  // one live run that run is meant; with several, only the run a resume names
  // (run_id) is read, so the page says which one proves it.
  const began = input.starts.filter((start) => !('error' in verifyCheckpointResume(input.checkpoint!, start)));
  if (began.length) {
    if (input.inputMode) return pending('The run start can prove the commit. Name that run on resume.');
    return {
      state: 'accepted_by_start',
      text:
        input.liveRuns === 1
          ? 'Its checkout has moved past the handed-over commit, and its run began clean at that commit: a resume is accepted on the run\'s start checkpoint.'
          : `Its checkout has moved past the handed-over commit. Of its ${input.liveRuns} live runs here, the one that began clean at that commit proves it: a resume naming that run (run_id) is accepted on its start checkpoint.`,
    };
  }
  return {
    state: 'refused',
    text: `Its newest report is commit ${short(input.report.commitSha)}, not the handed-over ${short(input.checkpoint.commitSha)}, and no live run of it began there: a resume is refused, and the handoff stays where it is.`,
  };
}

// ---------------------------------------------------------------------------
// The reads.
// ---------------------------------------------------------------------------

const codeCommit = (artifacts: unknown): string | null => {
  const code = ((artifacts as WorkArtifact[] | null) ?? []).find((artifact) => artifact.kind === 'code') as
    | Extract<WorkArtifact, { kind: 'code' }>
    | undefined;
  return short(code?.commit_sha);
};

/**
 * For each selector of each criterion that does not pass on the current
 * delivery, the newest earlier delivery of the same contract revision on which
 * it did, read by the same readiness rules as if that delivery were current
 * (the same repository binding, workflow grouping and attempts), as of the
 * moment the next delivery replaced it. Bounded: the newest few deliveries.
 */
async function earlierPasses(
  db: Db,
  workRow: typeof workItems.$inferSelect,
  readiness: Readiness,
): Promise<{ passes: Map<string, (LastPass | null)[]>; read: number }> {
  const passes = new Map<string, (LastPass | null)[]>();
  const wanted = readiness.criteria.filter((criterion) => criterion.selectors.some((selector) => selector.result !== 'pass'));
  // Anchored on the delivery the readiness was read for, not on a row read a
  // moment later: a delivery landing in between must not make "earlier" mean
  // earlier than some other delivery than the one the page draws.
  if (!wanted.length || !readiness.delivery_id || workRow.specRevision !== readiness.spec_revision) return { passes, read: 0 };
  const deliveries = await db
    .select({ id: workDeliveries.id, sequence: workDeliveries.sequence, specRevision: workDeliveries.specRevision, artifacts: workDeliveries.artifacts, submittedAt: workDeliveries.submittedAt })
    .from(workDeliveries)
    .where(eq(workDeliveries.workId, workRow.id))
    .orderBy(desc(workDeliveries.sequence))
    .limit(EARLIER_DELIVERIES_READ + 2);
  const currentIndex = deliveries.findIndex((delivery) => delivery.id === readiness.delivery_id);
  if (currentIndex < 0) return { passes, read: 0 };
  // Older than the current one, of the current revision: evidence never moves
  // across revisions, so an older revision's pass is about another contract.
  const older = deliveries
    .slice(currentIndex + 1)
    .filter((delivery) => delivery.specRevision === workRow.specRevision)
    .slice(0, EARLIER_DELIVERIES_READ);
  let read = 0;
  for (const [index, delivery] of older.entries()) {
    // Read as it stood while current: until the delivery after it was submitted.
    const replacedAt = (index === 0 ? deliveries[currentIndex] : older[index - 1])!.submittedAt;
    const then = await evaluateReadiness(db, { ...workRow, currentDeliveryId: delivery.id }, { asOf: replacedAt });
    read += 1;
    for (const criterion of wanted) {
      const was = then.criteria.find((entry) => entry.id === criterion.id);
      if (!was || was.selectors.length !== criterion.selectors.length) continue;
      const found = passes.get(criterion.id) ?? criterion.selectors.map(() => null);
      criterion.selectors.forEach((selector, i) => {
        if (selector.result === 'pass' || found[i] || was.selectors[i]?.result !== 'pass') return;
        found[i] = { label: selectorLabel(selector), sequence: delivery.sequence, commit: codeCommit(delivery.artifacts), at: delivery.submittedAt.toISOString() };
      });
      passes.set(criterion.id, found);
    }
    if (wanted.every((criterion) => (passes.get(criterion.id) ?? []).every((pass, i) => pass || criterion.selectors[i]?.result === 'pass'))) break;
  }
  return { passes, read };
}

/** What a connection record says about local hooks, without claiming they ran. */
function setupOf(
  installation: { capabilities: unknown; companionName: string | null },
  pairedAdapters: string[],
): AgentLine['setup'] {
  if (isLocalAdapter(installation.capabilities)) {
    return {
      state: 'local_adapter',
      text: `This is a local adapter${installation.companionName ? ` that listens for ${installation.companionName}` : ''}: its hooks started the run. Whether they are still loaded is not checked from here.`,
    };
  }
  if (Array.isArray(installation.capabilities) && installation.capabilities.includes(TERMINAL_CONNECT_CAPABILITY)) {
    return {
      state: 'terminal_connect',
      text: 'Connected with stma connect, which installs hooks in one checkout. STMA has not verified that they are loaded, trusted or executed.',
    };
  }
  if (pairedAdapters.length) {
    return {
      state: 'paired_adapter',
      text: `Local adapter ${pairedAdapters.join(', ')} is paired with it. STMA has not verified that its hooks are loaded, trusted or executed.`,
    };
  }
  return {
    state: 'none',
    text: 'No local hook setup is recorded. STMA sees what this agent sends and warns it in the replies; nothing stops its file edits.',
  };
}

export async function readHarnessView(db: Db, input: HarnessInput): Promise<HarnessView> {
  const { work, evidence, revision } = input;
  const workId = String(work.id);
  const [workRow] = await db.select().from(workItems).where(eq(workItems.id, workId)).limit(1);
  if (!workRow) throw new Error(`Work ${workId} disappeared between two reads.`);

  const sections: Rec = work.sections ?? {};
  const deliveries: Rec[] = sections.deliveries?.items ?? [];
  const current = deliveries.find((delivery) => delivery.current) ?? null;
  // The same guard as the page: two reads, and a delivery that landed between
  // them must not be read against the other read's readiness.
  const matches = evidence.delivery_id === (current?.id ?? null) && evidence.version === work.version;
  const readiness: Readiness | null = matches ? (evidence.readiness as Readiness) : null;
  const byId = new Map((readiness?.criteria ?? []).map((criterion) => [criterion.id, criterion]));

  // --- Who is on it: live linked runs, and open or completed offers. -------
  const links = await db
    .select({ kind: workLinks.kind, runId: workLinks.runId, handoffId: workLinks.handoffId, createdAt: workLinks.createdAt })
    .from(workLinks)
    .where(and(eq(workLinks.workId, workId), isNull(workLinks.supersededAt)))
    .orderBy(desc(workLinks.createdAt))
    .limit(100);
  const runIds = links.flatMap((link) => (link.kind === 'run' && link.runId ? [link.runId] : []));
  const offerIds = links.flatMap((link) => ((link.kind === 'assignment' || link.kind === 'handoff') && link.handoffId ? [link.handoffId] : []));

  const runs = runIds.length
    ? await db
        .select({
          id: agentRuns.id,
          status: agentRuns.status,
          lastHeartbeatAt: agentRuns.lastHeartbeatAt,
          installationId: agentRuns.installationId,
        })
        .from(agentRuns)
        .where(and(inArray(agentRuns.id, runIds), inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES])))
        .orderBy(desc(agentRuns.lastHeartbeatAt))
    : [];
  const offers = offerIds.length
    ? await db.select().from(handoffs).where(inArray(handoffs.id, offerIds)).orderBy(desc(handoffs.createdAt))
    : [];

  const installationIds = [
    ...new Set([
      ...runs.map((run) => run.installationId),
      ...offers.flatMap((offer) => [offer.installationId, offer.targetInstallationId].filter((id): id is string => Boolean(id))),
    ]),
  ];
  const installations = installationIds.length
    ? await db
        .select({
          id: agentInstallations.id,
          name: agentInstallations.name,
          device: agentInstallations.deviceLabel,
          clientType: agentInstallations.clientType,
          capabilities: agentInstallations.capabilities,
          companionOf: agentInstallations.companionOf,
          owner: users.username,
        })
        .from(agentInstallations)
        .leftJoin(users, eq(users.id, agentInstallations.userId))
        .where(inArray(agentInstallations.id, installationIds))
    : [];
  const installationOf = new Map(installations.map((row) => [row.id, row]));
  const companionIds = installations.flatMap((row) => (row.companionOf ? [row.companionOf] : []));
  const companions = companionIds.length
    ? await db.select({ id: agentInstallations.id, name: agentInstallations.name }).from(agentInstallations).where(inArray(agentInstallations.id, companionIds))
    : [];
  const paired = installationIds.length
    ? await db
        .select({ name: agentInstallations.name, companionOf: agentInstallations.companionOf })
        .from(agentInstallations)
        .where(and(inArray(agentInstallations.companionOf, installationIds), isNull(agentInstallations.revokedAt)))
    : [];
  const nameOf = (id: string | null | undefined) => (id ? (installationOf.get(id)?.name ?? null) : null);

  // The newest checkout report of each live run, read once.
  const reports = runs.length
    ? await db
        .select()
        .from(runCheckpoints)
        .where(inArray(runCheckpoints.runId, runs.map((run) => run.id)))
        .orderBy(desc(runCheckpoints.createdAt), desc(runCheckpoints.id))
        .limit(200)
    : [];
  const newestReport = (runId: string) => reports.find((report) => report.runId === runId) ?? null;

  const agentNames: string[] = [];
  const agentLines: AgentLine[] = [];
  const seen = new Set<string>();
  const addAgent = (installationId: string, observed: AgentLine['observed']) => {
    if (seen.has(installationId)) return;
    const row = installationOf.get(installationId);
    if (!row) return;
    seen.add(installationId);
    agentNames.push(row.name);
    agentLines.push({
      installationId,
      name: row.name,
      device: row.device,
      owner: row.owner,
      client: CLIENT_NAMES[row.clientType] ?? null,
      setup: setupOf(
        { capabilities: row.capabilities, companionName: row.companionOf ? (companions.find((c) => c.id === row.companionOf)?.name ?? null) : null },
        paired.filter((adapter) => adapter.companionOf === installationId).map((adapter) => adapter.name),
      ),
      observed,
    });
  };
  for (const run of runs) {
    const report = newestReport(run.id);
    addAgent(run.installationId, {
      text: `Its run reported ${run.status}${report ? `; its newest checkout report is ${report.kind} at commit ${short(report.commitSha)}, ${report.worktreeClean ? 'clean' : 'with uncommitted changes'}` : '; it has reported no checkout yet'}.`,
      at: run.lastHeartbeatAt.toISOString(),
      source: 'client',
    });
  }
  for (const offer of offers) {
    if (!(OPEN_HANDOFF_STATES as readonly string[]).includes(offer.state)) continue;
    const id = offer.installationId ?? offer.targetInstallationId;
    if (id) addAgent(id, { text: 'No live run of it is linked to this work.', at: null, source: 'stma' });
  }

  // --- The contract's pointers, read as an agent's package reads them. -----
  const effective = await effectivePolicy(db, input.viewer.userId, { team: input.team.slug, projectId: input.project.id });
  const policy =
    'error' in effective
      ? null
      : {
          hash: effective.hash,
          workspaceVersion: effective.sources.find((source) => source.scope === 'team')?.version ?? null,
          projectVersion: effective.sources.find((source) => source.scope !== 'team')?.version ?? null,
        };
  const knowledge: StartView['knowledge'] = [];
  const documents: StartView['documents'] = [];
  let pinnedPolicyVersion: number | null = null;
  for (const ref of revision.contextRefs) {
    if (ref.kind === 'knowledge') {
      const read = await getKnowledge(db, input.viewer.userId, { team: input.team.slug, project: input.project.id, id: ref.key });
      const now = 'knowledge' in read && read.knowledge?.availability === 'current' ? read.knowledge : null;
      knowledge.push({
        key: ref.key,
        readable: Boolean(now),
        currentVersionId: now?.versionId ?? null,
        pinnedVersionId: ref.version_id ?? null,
        pinnedIsCurrent: ref.version_id ? now?.versionId === ref.version_id : null,
      });
    } else if (ref.kind === 'policy') {
      pinnedPolicyVersion = ref.version ?? null;
    } else if (ref.kind === 'document') {
      documents.push({ uri: ref.uri, title: ref.title ?? null, version: ref.version ?? null });
    }
  }

  // --- Blockers, every open one with its whole reason. ----------------------
  const stored: Rec[] = sections.blockers?.items ?? [];
  const blockers: StartView['blockers'] = [
    ...((work.open_blockers?.items ?? []) as Rec[]).filter((blocker) => blocker.derived),
    ...stored.filter((blocker) => !blocker.resolved_at),
  ].map((blocker) => ({
    kind: String(blocker.kind),
    reason: String(blocker.reason ?? ''),
    owner: (blocker.owner as string | null) ?? null,
    nextAction: String(blocker.next_action ?? ''),
    derived: Boolean(blocker.derived),
  }));
  const WHY: Record<string, string> = {
    not_accepted: 'not accepted yet',
    reopened_since: 'accepted, then reopened',
    revision_below_required: 'accepted at a revision below the one required',
    acceptance_stale: 'its acceptance is stale',
    upstream_unmet: 'it waits on something further up',
  };
  const unmet = ((work.unmet_dependencies?.items ?? []) as Rec[]).map((dependency) => ({
    key: String(dependency.key),
    why: WHY[String(dependency.why)] ?? String(dependency.why),
  }));

  // --- What the viewer may do. -----------------------------------------------
  const acceptances: Rec[] = sections.acceptances?.items ?? [];
  const decisionOnCurrent = current ? acceptances.find((acceptance) => acceptance.delivery_id === current.id) : undefined;
  const ctx: ActionContext = {
    actions: (work.next_actions as string[] | undefined) ?? [],
    mayDecide: matches && Boolean(evidence.may_decide),
    workspaceOwner: input.viewer.workspaceOwner,
    acceptor: (work.acceptor as string | null) ?? null,
    agents: agentNames,
    teamSlug: input.team.slug,
  };

  const required = revision.criteria
    .filter((criterion) => criterion.required)
    .map((criterion) => ({ id: criterion.id, text: criterion.text, result: byId.get(criterion.id)?.result ?? 'unknown' }));

  // The people the offers name: who sent each, and the person one is addressed to.
  const people = offers.length
    ? new Map(
        (
          await db
            .select({ id: users.id, username: users.username })
            .from(users)
            .where(inArray(users.id, [...new Set(offers.flatMap((offer) => [offer.offeredBy, offer.targetUserId].filter((id): id is string => Boolean(id))))]))
        ).map((row) => [row.id, row.username]),
      )
    : new Map<string, string>();
  const openOffers = offers.filter((offer) => (OPEN_HANDOFF_STATES as readonly string[]).includes(offer.state));

  const step = firstStep({
    state: String(work.state),
    archived: Boolean(work.archived),
    missingForReady: (work.readiness?.missing_for_ready as string[] | undefined) ?? [],
    blockers,
    unmet,
    owner: (work.owner as string | null) ?? null,
    acceptor: ctx.acceptor,
    needsDecision: Boolean(work.flags?.needs_decision),
    currentDecision: decisionOnCurrent && current
      ? { decision: String(decisionOnCurrent.decision), sequence: Number(current.sequence), criteria: (decisionOnCurrent.criteria as string[] | undefined) ?? [] }
      : null,
    runs: runs.map((run) => ({ agent: nameOf(run.installationId) ?? 'An agent', status: run.status })),
    offers: openOffers.map((offer) => ({
      kind: offer.kind,
      state: offer.state,
      agent: nameOf(offer.installationId ?? offer.targetInstallationId),
      person: offer.targetUserId ? (people.get(offer.targetUserId) ?? null) : null,
    })),
    ctx,
  });

  // --- Project notes: the writer's account, newest first. Read, never marked read.
  const noteRows = await recentProjectNotes(db, input.project.id, NOTES_SHOWN);
  const notesTotal = noteRows.length ? await countProjectNotes(db, input.project.id) : 0;

  // --- Each criterion: its sources, an earlier pass and the next step. -------
  const { passes, read } = readiness ? await earlierPasses(db, workRow, readiness) : { passes: new Map(), read: 0 };
  const currentDelivery = current ? { sequence: Number(current.sequence), commit: codeCommit(current.artifacts) } : null;
  const criteria: CriterionView[] = revision.criteria.map((criterion) => {
    const outcome = byId.get(criterion.id);
    const sources = (outcome?.selectors ?? []).map((selector) => ({
      source: selector.source,
      label: selectorLabel(selector),
      result: selector.result,
      reading: selector.result === 'pass' ? null : (selector.detail ?? STMA_READING[selector.reason ?? ''] ?? null),
    }));
    const found: (LastPass | null)[] = passes.get(criterion.id) ?? [];
    const earlier = currentDelivery
      ? (outcome?.selectors ?? []).flatMap((selector, i) => {
          const pass = found[i];
          return pass ? [earlierPassSentence(pass, currentDelivery, selector)] : [];
        })
      : [];
    return {
      id: criterion.id,
      required: criterion.required,
      result: outcome?.result ?? 'unknown',
      sources,
      earlier,
      next: outcome && String(work.state) !== 'draft' && !work.archived && String(work.state) !== 'cancelled' && String(work.state) !== 'accepted'
        ? criterionNext(outcome, ctx)
        : null,
    };
  });

  // --- Work changing hands. --------------------------------------------------
  const shownOffers = offers.slice(0, HANDOVERS_SHOWN);
  const briefs = shownOffers.length
    ? await db
        .select({ sessionId: messages.sessionId, payload: messages.payload, createdAt: messages.createdAt })
        .from(messages)
        .where(and(inArray(messages.sessionId, shownOffers.map((offer) => offer.sessionId)), eq(messages.kind, 'handoff')))
        .orderBy(asc(messages.createdAt))
    : [];
  const handovers: HandoverView[] = [];
  for (const offer of shownOffers) {
    const payload = (briefs.find((brief) => brief.sessionId === offer.sessionId)?.payload ?? null) as Rec | null;
    const steps = Array.isArray(payload?.steps) ? (payload!.steps as unknown[]).filter((step): step is string => typeof step === 'string' && step.trim().length > 0) : [];
    const handover = offer.checkpointId ? await handoverFor(db, offer.checkpointId) : null;
    const receiverId = offer.installationId ?? offer.targetInstallationId;
    const receiverRow = receiverId ? installationOf.get(receiverId) : undefined;
    const liveRuns = receiverId
      ? await db
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.installationId, receiverId),
              eq(agentRuns.teamId, input.team.id),
              eq(agentRuns.projectId, input.project.id),
              inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES]),
            ),
          )
      : [];
    const theirs = liveRuns.length
      ? await db
          .select()
          .from(runCheckpoints)
          .where(and(inArray(runCheckpoints.runId, liveRuns.map((run) => run.id)), eq(runCheckpoints.installationId, receiverId!)))
          .orderBy(desc(runCheckpoints.createdAt), desc(runCheckpoints.id))
          .limit(100)
      : [];
    const report = theirs[0] ?? null;
    const starts = liveRuns.flatMap((run) => {
      const start = theirs.find((row) => row.runId === run.id && row.kind === 'start');
      return start ? [{ runId: run.id, repositoryIdentity: start.repositoryIdentity, commitSha: start.commitSha, worktreeClean: start.worktreeClean }] : [];
    });
    let outlook: HandoverView['outlook'];
    if (offer.state === 'in_progress') {
      outlook = {
        state: 'resumed',
        text: handover
          ? 'Resumed. STMA accepted the resume only on the handed-over repository and commit in a clean checkout.'
          : 'Resumed. No commit was handed over, so none was compared.',
      };
    } else if (offer.state === 'completed') {
      outlook = { state: 'completed', text: 'Reported complete by the receiving agent. That is the agent\'s word, not an acceptance of the work.' };
    } else if (offer.state === 'cancelled' || offer.state === 'declined') {
      outlook = { state: 'closed', text: offer.state === 'cancelled' ? 'Cancelled by the sender.' : 'Declined by the receiver.' };
    } else if (!receiverId) {
      outlook = { state: 'no_receiver', text: 'Offered without a named agent, and nobody has accepted it: there is no receiving checkout to compare yet.' };
    } else {
      outlook = resumeOutlook({
        checkpoint: handover ? { repositoryIdentity: handover.checkpoint.repositoryIdentity, commitSha: handover.checkpoint.commitSha } : null,
        report: report ? { repositoryIdentity: report.repositoryIdentity, commitSha: report.commitSha, worktreeClean: report.worktreeClean } : null,
        starts,
        liveRuns: liveRuns.length,
        resumedBefore: Boolean(offer.resumedAt),
        inputMode: handover?.checkpoint.reproducibility ? offer.reproducibilityPolicy?.mode ?? 'strict' : undefined,
      });
    }
    if (offer.reproducibilityPolicy && !offer.checkpointId && !['completed', 'cancelled', 'declined'].includes(offer.state)) {
      outlook = { state: 'refused', text: 'The original checkpoint is unavailable. Ask the sender to reissue this handoff.' };
    }
    if (offer.reproducibilityResult) {
      const { mode, status } = offer.reproducibilityResult;
      outlook.text += ` Fixture and environment check (${mode}) was ${status === 'unchecked' ? 'skipped because the sender supplied no manifest' : status === 'warning' ? 'accepted with differences' : 'a match for the reported inputs'}.`;
    }
    const tests = handover?.checkpoint.tests ?? [];
    handovers.push({
      handoffId: offer.id,
      sessionId: offer.sessionId,
      kind: offer.kind === 'assignment' ? 'assignment' : 'handoff',
      state: offer.state,
      from: people.get(offer.offeredBy) ?? null,
      to: {
        agent: nameOf(offer.targetInstallationId),
        device: offer.targetInstallationId ? (installationOf.get(offer.targetInstallationId)?.device ?? null) : null,
        person: offer.targetUserId ? (people.get(offer.targetUserId) ?? null) : null,
      },
      sentAt: offer.createdAt.toISOString(),
      acceptedAt: offer.acceptedAt?.toISOString() ?? null,
      resumedAt: offer.resumedAt?.toISOString() ?? null,
      expected: handover
        ? {
            repository: handover.checkpoint.repositoryIdentity,
            commit: handover.checkpoint.commitSha,
            kind: handover.checkpoint.kind,
            senderClean: handover.checkpoint.worktreeClean,
            tests: {
              passed: tests.filter((test) => test.state === 'passed').length,
              failed: tests.filter((test) => test.state === 'failed').length,
              notRun: tests.filter((test) => test.state === 'not_run').length,
            },
            reportedBy: handover.reportedBy,
            at: handover.checkpoint.createdAt.toISOString(),
            providerFacts: handover.providerFacts.map((row) => ({
              provider: providerName(row.provider),
              subject: row.fact.kind === 'pull_request' ? 'pull request' : String(row.fact.subjectName ?? row.fact.subjectId),
              state: row.fact.state,
            })),
          }
        : null,
      firstStep: steps[0] ? cut(steps[0], 500) : null,
      knowledgeLinked: Boolean(offer.knowledgeContextId),
      receiver: receiverRow ? { name: receiverRow.name, device: receiverRow.device } : null,
      report: report
        ? { kind: report.kind, repository: report.repositoryIdentity, commit: report.commitSha, clean: report.worktreeClean, at: report.createdAt.toISOString(), runId: report.runId }
        : null,
      outlook,
    });
  }

  // --- The viewer's own work on this item, on another machine. -----------------
  const allRunIds = [...new Set(runIds)];
  const continuation = allRunIds.length
    ? await continuationFor(db, {
        userId: input.viewer.userId,
        teamId: input.team.id,
        project: { id: input.project.id, slug: input.project.slug, name: input.project.name },
        // The browser is no machine and no connection: nothing here is "this machine".
        tokenId: null,
        installationId: null,
        ownInstallationIds: [],
        deviceLabel: null,
        lean: true,
        runIds: allRunIds,
      })
    : null;

  return {
    start: {
      workId,
      revision: Number(work.spec_revision),
      goal: revision.goal,
      scope: {
        paths: revision.scope.paths ?? [],
        components: revision.scope.components ?? [],
        contracts: revision.scope.contracts ?? [],
      },
      artifactKind: revision.artifactKind,
      riskTier: revision.riskTier,
      policy,
      pinnedPolicyVersion,
      knowledge,
      documents,
      required,
      optional: revision.criteria.length - required.length,
      blockers,
      unmet,
      firstStep: step,
      agents: agentLines,
      notes: noteRows.map((row) => ({
        id: row.note.id,
        title: row.note.title,
        author: row.author,
        agent: row.note.agentName,
        device: row.note.deviceLabel,
        viaBrowser: !row.note.tokenId,
        at: row.note.createdAt.toISOString(),
      })),
      notesTotal,
    },
    criteria,
    handovers,
    own: continuation?.lastWork ? continuation : null,
    notCarried: NOT_CARRIED,
    earlierRead: read,
  };
}
