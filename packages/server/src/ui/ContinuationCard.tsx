import type { continuationFor } from '../domain/continuation';

type Continuation = Awaited<ReturnType<typeof continuationFor>>;

const VERDICT_PILL: Record<string, string> = {
  consistent: 'pill-active',
  recorded: 'pill-muted',
  stale: 'pill-warn',
  unproven: 'pill-warn',
  contradicted: 'pill-danger',
};

/**
 * Where this person's work in a project stands (research package S4), for the
 * project page. The browser is no machine, so it shows the newest run and what
 * it last reported; an agent asks `get_continuation` and also gets its own
 * machine's environment compared with that one.
 */
export const ContinuationCard = ({ view, runHref }: { view: Continuation; runHref: (runId: string) => string }) => {
  const work = view.lastWork;
  if (!work) return null;
  const checkpoint = work.checkpoint;
  return (
    <div class="card" id="continue-here">
      <div class="card-head">
        <div>
          <div class="card-title">Where your work stands</div>
          <div class="card-note">
            Your newest run in this project and what it last reported. An agent on your other machine reads the same with{' '}
            <code>get_continuation</code>, with its environment compared against this one.
          </div>
        </div>
        <a class="btn btn-sm" href={runHref(work.runId)}>
          Open the run
        </a>
      </div>
      <div class="introw">
        <div class="who">
          <div class="t">{work.task ?? work.intent ?? 'Untitled run'}</div>
          <div class="s">
            {work.agent}
            {work.device ? ` on ${work.device}` : ''}
            {work.branch ? ` · branch ${work.branch}` : ''} · {work.status} · last activity {work.lastActivityAt.slice(0, 16).replace('T', ' ')} UTC
          </div>
        </div>
      </div>
      <div class="introw">
        <div class="who">
          <div class="t">Last checkpoint</div>
          <div class="s">
            {checkpoint
              ? `${checkpoint.kind} at ${checkpoint.commit.slice(0, 12)} · ${checkpoint.clean ? 'clean worktree' : 'uncommitted changes, not in any commit'} · tests ${checkpoint.tests.passed} passed, ${checkpoint.tests.failed} failed, ${checkpoint.tests.notRun} not run`
              : 'No checkpoint reported by this run.'}
          </div>
        </div>
        {work.testsClaim ? (
          <span class={`pill ${VERDICT_PILL[work.testsClaim.verdict] ?? 'pill-muted'}`} title={work.testsClaim.detail}>
            tests claim: {work.testsClaim.verdict}
          </span>
        ) : null}
      </div>
      <p class="card-pad small muted m0">
        Not carried between machines: {view.notCarried.map((line) => line.split(':')[0]!.toLowerCase()).join('; ')}. Code moves through git.
      </p>
    </div>
  );
};
