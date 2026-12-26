import { humanCheckCanPass } from '@bridge/shared';
import type { CriterionOutcome } from '../domain/workEvidence';
import type { DetailProps } from './WorkPages';
import { StepHeading } from './WorkHarness';
import { RESULT_LABEL } from './workWords';

type Row = Record<string, any>;

/** Read the same snapshot for the overview and the decision. In particular, a
 * human check that can be supplied in the decision is not missing evidence. */
export function reviewState(page: DetailProps, criteria: Row[], byId: Map<string, Row>) {
  const required = criteria.filter((c) => c.required);
  const outstanding = required.filter((c) => byId.get(c.id)?.result !== 'pass');
  const byCheck = outstanding.filter((c) => humanCheckCanPass(byId.get(c.id)));
  const unmet = outstanding.filter((c) => !byCheck.includes(c));
  const waitingForTemplate = Boolean(page.checkTemplate &&
    (!page.managedCheckId || byId.get(page.managedCheckId)?.result !== 'pass' || unmet.length));
  const locked = Boolean(page.work.flags?.blocked || waitingForTemplate || unmet.length);
  return { required, passed: required.length - outstanding.length, byCheck, unmet, waitingForTemplate, locked };
}

const preview = (value: string, max = 250) => value.length <= max ? value : value.slice(0, max).trimEnd() + '…';

interface Props {
  page: DetailProps;
  review: ReturnType<typeof reviewState>;
  byId: Map<string, Row>;
  current: Row | null;
  deliveryMatches: boolean;
  mayDecide: boolean;
  decision: string | null;
  rows: Row[];
  submittedBy: string;
  priority: string;
  risk: string;
}

/** An excerpt only explains a result if the evaluator used it. Do not substitute
 * another report for a missing page, a provider observation or a newer fact. */
function reasonFor(outcome: CriterionOutcome | undefined, rows: Row[]) {
  if (!outcome) return;
  const ids = new Set(outcome.selectors.flatMap((s) => s.result === outcome.result ? s.evidence_ids : []));
  return rows.find((r) => ids.has(r.id) && r.criterion_id === outcome?.id && r.validity === 'current' &&
    !r.withdrawn_at && r.assertion === outcome.result && r.excerpt);
}

export function WorkSummary({ page, review, byId, current, deliveryMatches, mayDecide, decision,
  rows, submittedBy, priority, risk }: Props) {
  const { work, harness } = page;
  const { passed, required, unmet, byCheck } = review;
  const step = harness?.start.firstStep;
  const agents = harness?.start.agents ?? [];
  const submitted = deliveryMatches ? current : null;
  const focus = submitted && !decision && !work.archived && work.state === 'in_review' ? unmet[0] : undefined;
  const result = focus ? byId.get(focus.id) as CriterionOutcome | undefined : undefined;
  const report = reasonFor(result, rows);
  const body = submitted?.note || work.sections?.contract?.goal;
  const artifacts: Row[] = submitted?.artifacts ?? [];
  const files = artifacts.every((a) => a.kind === 'file');
  const canAssign = work.next_actions?.includes('assign');
  return (
    <div class="wk-overview">
      <section class="wk-brief" aria-label="Work summary">
        <div class="wk-brief-heading">
          <h2>{submitted ? `Delivery ${submitted.sequence}` : 'Goal'}</h2>
          {submitted ? <span class="muted small">{submittedBy} · {submitted.submitted_at?.slice(0, 10)}</span> : null}
        </div>
        {body ? <p>{submitted && !submitted.note ? <b>Goal </b> : null}{preview(body)}
          {body.length > 250 ? <> <a href={submitted?.note ? '#delivery-review' : '#contract'}>Read more</a></> : null}</p> : null}
        {!deliveryMatches ? (
          <p class="wk-hint">The delivery or evidence changed. <a href="#delivery-review">Check the review</a> before deciding.</p>
        ) : null}
        {required.length ? (
          <div class="wk-summary-checks">
            <div class="wk-brief-heading">
              <b>Required criteria</b>
              {submitted ? <span><b>{passed} of {required.length}</b> passed</span> : <span>{required.length} required</span>}
            </div>
            {submitted ? <div class="wk-meter" aria-hidden="true">{required.map((c) =>
              <span data-result={byId.get(c.id)?.result ?? 'unknown'} />)}</div> : null}
          </div>
        ) : null}
        {work.flags?.blocked ? (
          <div class="wk-hint"><b>Resolve the blockers first</b>
            <a href="#blockers">View blockers and dependencies</a>
          </div>
        ) : focus ? (
          <div class="wk-hint wk-attention">
            <b>{focus.id} · {RESULT_LABEL[result?.result ?? 'unknown']}{unmet.length > 1 ? ` · +${unmet.length - 1} more` : ''}</b>
            <p>{preview(report?.excerpt || focus.text, 210)}</p>
            {report ? <span class="small muted">{report.provenance === 'agent_reported' ? 'Agent report' : 'Reported evidence'} · {preview(report.source_ref, 60)}</span> : null}
            {mayDecide ? <span class="small">Acceptance locked · <b>Actions → Request changes</b></span> :
              <span class="small">Evidence needed before acceptance</span>}
          </div>
        ) : mayDecide ? (
          <div class="wk-hint">
            <b>{review.locked ? 'Review requirements pending' : byCheck.length ? 'Needs your check' : 'Your decision is next'}</b>
            <p>{review.locked ? 'Actions → Request changes' : byCheck.length ?
              'Record your checks in Actions → Accept delivery, or request changes.' :
              'Review the evidence, then use Actions to accept or request changes.'}</p>
          </div>
        ) : submitted && decision && work.state === 'in_progress' && !work.archived ? (
          <div class="wk-hint">
            <b>{decision === 'accept' ? 'The current delivery was accepted, and the work was reopened since.' :
              'Changes were requested on the current delivery.'}</b>
            <p>A new delivery from the agent moves it back to review.</p>
            <a href="#delivery-decisions">See the decision</a>
          </div>
        ) : deliveryMatches && step ? (
          <div class="wk-hint">
            <StepHeading step={step} />
            <p>{preview(step.text)}</p>
            {step.href && step.action ? <a href={step.href}>{step.action}</a> : null}
          </div>
        ) : null}
        <div class="wk-brief-heading wk-summary-links">
          <a href="#criteria-and-readiness">{submitted ? 'Review evidence' : 'View criteria'} →</a>
          {artifacts.length ? <a href="#delivery-artifacts">{artifacts.length} {files ? 'file' : 'artifact'}{artifacts.length === 1 ? '' : 's'} →</a> : null}
        </div>
      </section>
      <aside class="wk-properties">
        <h2>Work details</h2>
        <dl>
          <dt>Owner</dt><dd>{work.owner ?? 'Unassigned'}</dd>
          <dt>Acceptor</dt><dd>{work.acceptor ?? 'Unassigned'}</dd>
          <dt>Agent</dt><dd>{agents.length ? <a href="#execution">{agents[0]!.name}{agents.length > 1 ? ` +${agents.length - 1}` : ''}</a> :
            canAssign ? 'Unassigned' : 'None active'}</dd>
          <dt>Priority</dt><dd>{priority}</dd>
          {work.due_at ? <><dt>Due</dt><dd>{work.due_at.slice(0, 10)}</dd></> : null}
          <dt>Risk</dt><dd>{risk}</dd>
          <dt>Contract</dt><dd><a href="#contract">Revision {work.spec_revision}</a></dd>
        </dl>
      </aside>
    </div>
  );
}
