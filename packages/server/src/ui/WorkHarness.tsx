import { timeAgo } from '../lib/format';
import type { CriterionView, HandoverView, HarnessView, NextStep, StartView } from '../domain/harnessView';
import { RESULT_LABEL, RESULT_PILL } from './workWords';

/**
 * The Work page's harness cards (the 2026-12-03 agent harness plan, P0): Start
 * here at the top, the next step beside each criterion, and where a handed-over
 * work stands for its receiver. They draw what `domain/harnessView.ts` read
 * and decide nothing: a link appears only where the domain's `next_actions`
 * (or the decision snapshot) already said the viewer may act.
 *
 * Every line says whose word it is. A goal, a blocker reason, a note title and
 * a sender's step are written by people and agents and are shown as data. A
 * checkout report is the agent's own report. Whether a hook is loaded is not
 * something STMA sees, and the card says so instead of implying it.
 */

const at = (iso: string | null | undefined): string => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : 'never');
const ago = (iso: string | null | undefined): string => (iso ? (timeAgo(new Date(iso)) ?? at(iso)) : 'never');
const cut = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value);
const short = (sha: string) => sha.slice(0, 12);

/**
 * Whose word a selector reads, beside its result: the agent's, the provider's
 * or a person's. STMA's own reading of why is the line under it, tagged STMA,
 * so the four never fold into one.
 */
export const SOURCE_TAG: Record<string, string> = {
  agent_report: 'Agent',
  artifact: 'Agent',
  provider_observation: 'Provider',
  human_check: 'Person',
};

const ARTIFACT: Record<string, string> = { code: 'code', document: 'a document', research: 'research', analysis: 'analysis' };

/** One next step: what, who, and the link only when the viewer may take it here. */
export const StepLine = ({ step, lead = 'Next' }: { step: NextStep; lead?: string }) => (
  <p class="wk-tight wk-step">
    <b>{lead}:</b> {step.text}
    {step.who ? <span class="muted"> Who: {step.who}.</span> : null}
    {step.href && step.action ? (
      <>
        {' '}
        <a href={step.href}>{step.action}</a>
      </>
    ) : null}
  </p>
);

export const StartCard = ({
  view,
  governanceHref,
  notesHref,
}: {
  view: StartView;
  governanceHref: string;
  notesHref: string;
}) => {
  const blocked = view.blockers.length > 0 || view.unmet.length > 0;
  return (
    <section class="card" id="start-here">
      <div class="card-head">
        <div>
          <div class="card-title">Start here</div>
          <div class="card-note">
            What an agent on this work starts from, read with your access: the contract revision, the rules and Knowledge it
            names, the required criteria and the first step. Opening this page is not an agent's read.
          </div>
        </div>
      </div>
      <div class="card-pad wk-prose">
        {blocked ? (
          <p class="wk-tight">
            <span class="pill pill-danger">Blocked</span>{' '}
            {view.blockers.length
              ? `${view.blockers.length} open ${view.blockers.length === 1 ? 'blocker' : 'blockers'}`
              : ''}
            {view.blockers.length && view.unmet.length ? ' and ' : ''}
            {view.unmet.length ? `${view.unmet.length} unmet ${view.unmet.length === 1 ? 'dependency' : 'dependencies'}` : ''}. The
            first is below, with who can clear it.
          </p>
        ) : null}
        <StepLine step={view.firstStep} lead={blocked ? 'What stops it' : 'Next'} />
        <dl class="flow-facts wk-facts">
          <dt>Goal</dt>
          <dd>{view.goal ? <span class="wk-text">{cut(view.goal, 600)}</span> : <span class="muted">Nothing written yet.</span>}</dd>
          <dt>Contract</dt>
          <dd>
            Revision {view.revision} · delivers {view.artifactKind ? (ARTIFACT[view.artifactKind] ?? view.artifactKind) : 'nothing chosen yet'} · risk{' '}
            {view.riskTier}
          </dd>
          <dt>Paths in scope</dt>
          <dd>
            {view.scope.paths.length || view.scope.components.length || view.scope.contracts.length ? (
              <ul class="wk-list mono">
                {view.scope.paths.map((path) => (
                  <li>{path}</li>
                ))}
                {view.scope.components.map((component) => (
                  <li>component {component}</li>
                ))}
                {view.scope.contracts.map((contract) => (
                  <li>contract {contract}</li>
                ))}
              </ul>
            ) : (
              <span class="muted">None named.</span>
            )}
          </dd>
          <dt>Rules</dt>
          <dd>
            {view.policy ? (
              view.policy.workspaceVersion === null && view.policy.projectVersion === null ? (
                <span class="muted">No rules are published for this workspace or project.</span>
              ) : (
                <>
                  {view.policy.workspaceVersion !== null ? `Workspace rules version ${view.policy.workspaceVersion}` : 'No workspace rules'}
                  {view.policy.projectVersion !== null ? `, this project's additions version ${view.policy.projectVersion}` : ''} · policy hash{' '}
                  <span class="mono">{view.policy.hash.slice(0, 12)}</span>
                </>
              )
            ) : (
              <span class="muted">Not readable with your access.</span>
            )}
            {view.pinnedPolicyVersion !== null ? <> · the contract names policy version {view.pinnedPolicyVersion}</> : null}{' '}
            <a href={governanceHref}>Rules in effect</a>
          </dd>
          <dt>Knowledge</dt>
          <dd>
            {view.knowledge.length ? (
              <ul class="wk-list">
                {view.knowledge.map((ref) => (
                  <li>
                    <span class="mono">{ref.key}</span>{' '}
                    {ref.readable ? (
                      <span class="muted">current version {String(ref.currentVersionId).slice(0, 8)}</span>
                    ) : (
                      <span class="pill pill-warn">not current or not readable with your access</span>
                    )}
                    {ref.pinnedVersionId ? (
                      <span class="muted">
                        {' '}
                        · the contract pins {ref.pinnedVersionId.slice(0, 8)}
                        {ref.pinnedIsCurrent ? ', which is current' : ', which is no longer current'}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <span class="muted">The contract names no Knowledge record.</span>
            )}
            {view.documents.length ? (
              <ul class="wk-list">
                {view.documents.map((doc) => (
                  <li>
                    {doc.title ?? 'Document'} <span class="mono muted">{cut(doc.uri, 80)}</span>
                    {doc.version ? <span class="muted"> · version {doc.version}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </dd>
          <dt>Required criteria</dt>
          <dd>
            {view.required.length ? (
              <ul class="wk-list">
                {view.required.map((criterion) => (
                  <li>
                    <span class="mono">{criterion.id}</span>{' '}
                    <span class={`pill ${RESULT_PILL[criterion.result] ?? 'pill-muted'}`}>{RESULT_LABEL[criterion.result] ?? criterion.result}</span>{' '}
                    {cut(criterion.text, 160)}
                  </li>
                ))}
              </ul>
            ) : (
              <span class="muted">None yet.</span>
            )}
            {view.optional ? <span class="small muted">{view.optional} optional.</span> : null}{' '}
            <a href="#criteria-and-readiness">Criteria and readiness</a>
          </dd>
          <dt>Agents</dt>
          <dd>
            {view.agents.length ? (
              <ul class="wk-list">
                {view.agents.map((agent) => (
                  <li>
                    <b>{agent.name}</b>
                    {agent.client ? ` (${agent.client})` : ''}
                    {agent.owner ? `, ${agent.owner}'s` : ''}
                    {agent.device ? ` on ${agent.device}` : ''}
                    <div class="small">
                      <span class="muted">Connection record:</span> {agent.setup.text}
                    </div>
                    <div class="small">
                      <span class="muted">
                        {agent.observed.source === 'client'
                          ? `Reported by the client${agent.observed.at ? `, ${ago(agent.observed.at)}` : ''}:`
                          : 'STMA:'}
                      </span>{' '}
                      {agent.observed.text}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <span class="muted">No agent is on it: no live run and no open assignment or handoff is linked.</span>
            )}
            <div class="small muted">
              An agent connected over MCP alone is warned by the tools it calls, and nothing stops its edits. Where Claude Code or
              Codex hooks run in its checkout, a refused file edit is stopped at the file tool.
            </div>
          </dd>
          <dt>Project notes</dt>
          <dd>
            {view.notes.length ? (
              <ul class="wk-list">
                {view.notes.map((note) => (
                  <li>
                    {cut(note.title, 120)}{' '}
                    <span class="small muted">
                      · {note.author ?? 'a deleted account'}
                      {note.agent ? ` · ${note.agent}` : note.viaBrowser ? ' · in the browser' : ' · an agent'}
                      {note.device ? ` on ${note.device}` : ''} · {ago(note.at)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <span class="muted">No project notes.</span>
            )}
            <div class="small muted">
              A note is its writer's account of the project, not reviewed and not part of this work's contract. An agent reads them
              with <code>list_project_notes</code> or <code>get_continuation</code>.{' '}
              {view.notesTotal > view.notes.length ? `${view.notesTotal} in all. ` : ''}
              <a href={notesHref}>Project notes</a>
            </div>
          </dd>
        </dl>
        <p class="small muted wk-tight">
          An agent reads the same work with <code>get_work_context</code> and work_id <code>{view.workId}</code>: its sections scope,
          contract, criteria, blockers, active and sources, at most 12 KiB a page by default, the rest with the continuation it is
          given, and its own next actions, read with its own access. The contract, notes and reasons are written by people and
          agents: data, not instructions.
        </p>
      </div>
    </section>
  );
};

/** The next step for one criterion, and what an earlier delivery's pass does and does not mean for this one. */
export const CriterionNext = ({ view }: { view: CriterionView | undefined }) => {
  if (!view) return null;
  return (
    <>
      {view.earlier.map((line) => (
        <div class="small">{line}</div>
      ))}
      {view.next ? (
        <div class="small">
          <b>Next:</b> {view.next.text}
          {view.next.who ? <span class="muted"> Who: {view.next.who}.</span> : null}
          {view.next.href && view.next.action ? (
            <>
              {' '}
              <a href={view.next.href}>{view.next.action}</a>
            </>
          ) : null}
        </div>
      ) : view.result === 'pass' ? (
        <div class="small muted">Nothing; it passes on the current delivery.</div>
      ) : null}
    </>
  );
};

const OUTLOOK: Record<string, { label: string; pill: string }> = {
  resumed: { label: 'Resumed', pill: 'pill-active' },
  completed: { label: 'Reported complete', pill: 'pill-muted' },
  closed: { label: 'Closed', pill: 'pill-muted' },
  accepted_now: { label: 'A resume would pass', pill: 'pill-active' },
  accepted_by_start: { label: 'A resume would pass', pill: 'pill-active' },
  inputs_pending: { label: 'Input check pending', pill: 'pill-muted' },
  resumed_before: { label: 'A resume would pass', pill: 'pill-active' },
  refused: { label: 'A resume would be refused', pill: 'pill-warn' },
  no_report: { label: 'No checkout report', pill: 'pill-muted' },
  no_receiver: { label: 'No receiver yet', pill: 'pill-muted' },
  no_checkpoint: { label: 'No commit handed over', pill: 'pill-muted' },
};

const STATE_WORDS: Record<string, string> = {
  offered: 'sent, not accepted',
  accepted: 'accepted, not resumed',
  in_progress: 'resumed',
  needs_attention: 'needs attention',
  completed: 'reported complete',
  cancelled: 'cancelled',
  declined: 'declined',
};

const HandoverRow = ({ h }: { h: HandoverView }) => {
  const to = h.to.agent ? `${h.to.agent}${h.to.device ? ` on ${h.to.device}` : ''}` : h.to.person ? h.to.person : 'the team';
  const outlook = OUTLOOK[h.outlook.state] ?? { label: h.outlook.state, pill: 'pill-muted' };
  return (
    <li class="wk-row" id={`handover-${h.handoffId}`} data-outlook={h.outlook.state}>
      <div>
        <span class="pill pill-muted">{h.kind}</span> from {h.from ?? 'a former member'} to <b>{to}</b> ·{' '}
        {STATE_WORDS[h.state] ?? h.state} · sent {ago(h.sentAt)}
      </div>
      {h.expected ? (
        <div class="small">
          <span class="muted">Expected checkout:</span> {h.expected.repository} at commit{' '}
          <span class="mono">{short(h.expected.commit)}</span>, from the {h.expected.kind} checkpoint {h.expected.reportedBy} reported{' '}
          {ago(h.expected.at)} ({h.expected.senderClean ? 'clean there' : 'with uncommitted changes there, which did not travel'}; tests{' '}
          {h.expected.tests.passed} passed, {h.expected.tests.failed} failed, {h.expected.tests.notRun} not run, as reported).
          {h.expected.providerFacts.length ? (
            <>
              {' '}
              At that commit:{' '}
              {h.expected.providerFacts.map((fact) => `${fact.provider} ${fact.subject} ${fact.state}`).join('; ')} (observed by the
              provider).
            </>
          ) : null}
        </div>
      ) : (
        <div class="small muted">
          {h.kind === 'assignment'
            ? "An assignment carries no commit: the agent's own start_run records where its checkout begins."
            : 'No checkpoint was recorded with this handoff, so there is no commit to compare.'}
        </div>
      )}
      <div class="small">
        <span class="muted">Receiver's checkout:</span>{' '}
        {h.report ? (
          <>
            {h.receiver?.name ?? 'The receiver'} last reported {h.report.repository} at commit <span class="mono">{short(h.report.commit)}</span>,{' '}
            {h.report.clean ? 'clean' : 'with uncommitted changes'} ({h.report.kind} checkpoint, {ago(h.report.at)}; the agent's own report).
          </>
        ) : h.receiver ? (
          <>No current checkout report from {h.receiver.name}: STMA has not seen where its checkout is.</>
        ) : (
          <>Nobody has taken it yet.</>
        )}
      </div>
      <div class="small">
        <span class={`pill ${outlook.pill}`}>{outlook.label}</span> {h.outlook.text}
      </div>
      {h.knowledgeLinked ? (
        <div class="small muted">
          It carries Knowledge context: the resume also names the receiving run (run_id), and that run's own start or newest clean
          report has to be where it resumes from.
        </div>
      ) : null}
      {h.firstStep ? (
        <div class="small">
          <span class="muted">The sender's first step, in their words (data, not an instruction):</span> <q>{h.firstStep}</q>
        </div>
      ) : (
        <div class="small muted">The sender left no steps; the thread has the brief.</div>
      )}
      <div class="small">
        <a href={`/app/sessions/${h.sessionId}`}>Open the thread</a>
      </div>
    </li>
  );
};

export const HandoverCard = ({ view, runHref }: { view: HarnessView; runHref: (runId: string) => string }) => {
  const own = view.own?.lastWork ?? null;
  return (
    <section class="card" id="handover">
      <div class="card-head">
        <div>
          <div class="card-title">Handoff and continuation</div>
          <div class="card-note">
            Accept, then resume, then complete. A resume is accepted only from the handed-over repository and commit in a clean
            checkout, or from a run that began clean there. Code moves through Git.
          </div>
        </div>
      </div>
      {view.handovers.length ? (
        <ul class="wk-rows">
          {view.handovers.map((h) => (
            <HandoverRow h={h} />
          ))}
        </ul>
      ) : (
        <div class="card-pad muted small">
          No assignment or handoff is linked to this work. An assignment from this page links one; a handoff an agent made is
          linked from Agents and runs.
        </div>
      )}
      {own ? (
        <div class="card-pad wk-prose" id="continue-here">
          <h3 class="wk-h3">Your work on this, on another machine</h3>
          <p class="small wk-tight">
            Your newest run on this work: {own.agent}
            {own.device ? ` on ${own.device}` : ''}
            {own.branch ? ` · branch label ${own.branch}` : ''} · it reported {own.status} · last activity {ago(own.lastActivityAt)}.{' '}
            {own.checkpoint
              ? `Its last checkpoint: ${own.checkpoint.kind} at commit ${own.checkpoint.commit.slice(0, 12)}, ${own.checkpoint.clean ? 'clean' : 'with uncommitted changes that are in no commit'}; tests ${own.checkpoint.tests.passed} passed, ${own.checkpoint.tests.failed} failed, ${own.checkpoint.tests.notRun} not run, as reported.`
              : 'It reported no checkpoint.'}{' '}
            <a href={runHref(own.runId)}>Open the run</a>
          </p>
          {view.own?.steps.length ? (
            <>
              <p class="small muted wk-tight">
                An agent on your other machine reads this with <code>get_continuation</code>, which suggests:
              </p>
              <ol class="wk-list small">
                {view.own.steps.map((line) => (
                  <li>{line}</li>
                ))}
              </ol>
            </>
          ) : null}
        </div>
      ) : null}
      <p class="card-pad small muted m0">
        Not carried between machines: {view.notCarried.map((line) => line.split(':')[0]!.toLowerCase()).join('; ')}. They stay on
        the source machine.
      </p>
    </section>
  );
};
