import type { ownerReviews, sourceDetail } from '../domain/sourceReviews';
import { randomUUID } from 'node:crypto';
import type { Child } from 'hono/jsx';
import { actionable, INBOX_LIMIT, type InboxDetail, type InboxKind, type inboxList } from '../domain/approvalInbox';
import type { chatLinks } from '../domain/inboxChat';
import type { ChangeReport } from '../domain/changeReports';
import { timeAgo } from '../lib/format';
import { ConfirmDialog, Head, Logo } from './Layout';

type Links = Awaited<ReturnType<typeof chatLinks>>;
type List = Awaited<ReturnType<typeof inboxList>>;
export const InboxFrame = ({ user, children }: { user: string; children: Child }) => (
  <html lang="en">
    <Head title="Approval inbox" inbox />
    <body class="ib">
      <header><div class="ib-width">
        <a href="/app" aria-label="STMA home"><Logo /></a>
        <a href="/app/account">@{user}</a>
      </div></header>
      <main class="ib-width">{children}</main>
      <ConfirmDialog />
    </body>
  </html>
);

const headings = { delivery: 'Deliveries', dispatch: 'Assignments', question: 'Agent questions' };
const verbs = { delivery: 'Accept delivery', dispatch: 'Confirm and queue execution', question: 'Send answer' };
const kinds: InboxKind[] = ['delivery', 'dispatch', 'question'];

function ChangeSummary({ report, url }: { report?: ChangeReport; url: string }) {
  if (!report) return <p class="ib-meta">No local comparison reported.</p>;
  const issues = [
    !report.total_paths && 'No changes between the reported commits',
    report.skips_added && 'Added test skips · ' + report.skips_added,
    report.assertions_removed && 'Removed assertion lines · ' + report.assertions_removed,
    report.suppressions_added && 'Added type suppressions · ' + report.suppressions_added,
    report.outside_scope.length && 'Outside scope · ' + report.outside_scope.length,
    report.scope_declared && report.scope_unknown && 'Unknown scope · ' + report.scope_unknown,
    report.scanned < report.total_paths && 'Partial scan',
  ].filter(Boolean);
  return <div class="ib-changes">
    <div class="ib-meta">Client report · {report.scanned}/{report.total_paths} paths scanned{!report.scope_declared && ' · Scope unchecked'}</div>
    {issues.length ? <ul>{issues.map(issue => <li>{issue}</li>)}</ul> : null}
    <a href={url}>Review the full report</a>
  </div>;
}

export function InboxList({ list, tab, sources = [] }: { list: List; tab?: InboxKind; sources?: Awaited<ReturnType<typeof ownerReviews>> }) {
  const entries = kinds.flatMap(kind => list[kind].slice(0, INBOX_LIMIT).map(item => ({ item, kind })))
    .filter(row => !tab || row.kind === tab).sort((a, b) =>
      Number('escalated' in b.item && !!b.item.escalated) - Number('escalated' in a.item && !!a.item.escalated) ||
      +b.item.at - +a.item.at);
  return <>
    <div class="ib-top"><h1>Approval inbox</h1><a href="/app/inbox" class="btn">Refresh</a></div>
    <p class="muted">Your delivery reviews, available dispatches and open questions in shared threads.</p>
    <nav class="ib-tabs" aria-label="Filter decisions">
      <a href="/app/inbox" aria-current={!tab ? 'page' : undefined}>All</a>
      {kinds.map(k => <a href={'/app/inbox?tab=' + k} aria-current={tab === k ? 'page' : undefined}>
        {headings[k]} <span>{Math.min(list[k].length, INBOX_LIMIT)}{list[k].length > INBOX_LIMIT || (k === 'dispatch' && list.moreDispatch) ? '+' : ''}</span>
      </a>)}
    </nav>
    <section class="ib-list" aria-label="Pending decisions">
      {!tab && sources.map(source => <a class="ib-item" href={'/app/inbox/source/' + source.id}>
        <div><div class="ib-label"><span>Owner review</span><time datetime={source.at.toISOString()}>{timeAgo(source.at)}</time></div>
          <h2>Work and Knowledge disagree</h2><div class="ib-meta">{source.team} / {source.project}</div>
        </div><span class="ib-next" aria-hidden="true">›</span>
      </a>)}
      {entries.length ? entries.map(({ item, kind }) => (
        <a class="ib-item" href={'/app/inbox/' + kind + '/' + item.ref}>
          <div><div class="ib-label"><span>{kind === 'delivery' ? 'Delivery' : kind === 'dispatch' ? 'Dispatch' :
            'escalated' in item && item.escalated ? 'Human help requested' : 'Question'}</span>
            <time datetime={item.at.toISOString()}>{timeAgo(item.at)}</time></div>
            <h2>{item.title}</h2>
            <div class="ib-meta">{item.team} {item.project && ' / ' + item.project}
              {'key' in item && ' · ' + item.key + ' · Rev ' + item.revision}
              {'author' in item && ' · @' + item.author}
            </div>
          </div><span class="ib-next" aria-hidden="true">›</span>
        </a>
      )) : !tab && sources.length ? null : <div class="ib-empty"><h2>No pending items in this view</h2>
        <p>Refresh to check for new decisions or <a href="/app">return to the console</a>.</p></div>}
    </section>
    <p class="ib-meta">Up to {INBOX_LIMIT} recent candidates per category. Threads are shared. Only the recipient can answer an addressed question here.</p>
  </>;
}

export function InboxChat({ links, providers }: { links: Links; providers: string[] }) {
  if (!providers.length) return null;
  return <details class="ib-panel" id="chat">
    <summary>Chat · {links.length ? 'Manage connections' : 'Pair a private chat'}</summary>
    {links.map(link => <form method="post" action="/app/inbox/unpair" class="ib-pair">
      <input type="hidden" name="id" value={link.id} />
      <span>{link.provider} · {link.remote}</span><button class="btn" type="submit">Disconnect</button>
    </form>)}
    <p>{providers.includes('slack') && <>Send <code>/stma inbox</code> in a private Slack chat. </>}
      {providers.includes('teams') && <>Open the STMA inbox action in a personal Teams chat. </>}
      Enter your own pairing code here. Never use a code from someone else.</p>
    <p class="ib-meta">Pairing lasts up to 30 minutes in this browser. Each decision needs a separate review. Only its action and reference appear in chat.</p>
    <form method="post" action="/app/inbox/pair" class="ib-pair">
      <input aria-label="Private pairing code" name="code" class="in" autocomplete="off" required maxlength={16} minlength={16} placeholder="Pairing code" />
      <button type="submit" class="btn">Pair chat</button>
    </form>
  </details>;
}

export function InboxReview({ item: d, links }: { item: InboxDetail; links: Links }) {
  const label = d.kind === 'dispatch' ? 'Dispatch' : d.kind === 'question' ? 'Agent question' : 'Delivery review';
  return <>
    <a class="ib-back" href="/app/inbox">‹ Approval inbox</a>
    <div class="ib-label"><span>{label}</span><time datetime={d.at.toISOString()}>{timeAgo(d.at)}</time></div>
    <h1>{d.title}</h1>
    <p class="ib-meta">{d.team}{d.project && ' / ' + d.project} · <a href={d.url}>Open full review</a></p>
    <section class="ib-panel">
      {d.kind === 'delivery' ? <>
        <h2>{d.key} · Revision {d.revision}</h2>
        {d.note && <p class="ib-quote">{d.note}</p>}
        {d.artifacts.map((a, index) => <div class="ib-artifact">
          <b>{a.kind}</b><br/>
          {a.kind === 'code' ? <>{a.repository_identity}<br/><code>{a.commit_sha}</code>
            <ChangeSummary report={d.reports.find(r => r.artifact_index === index)} url={d.url} /></>
            : a.kind === 'file' ? <>{a.name}<br/><code>{a.sha256}</code></> :
              <>{a.uri}<br/><code>{a.version_id ?? a.sha256 ?? 'No exact version'}</code></>}
        </div>)}
        {d.reviews.map(r => <p class="ib-criterion">Independent {r.reviewer_client} review · {r.outcome.replaceAll('_', ' ')} · {r.blocking} blocking</p>)}
        <h2>Criteria</h2>
        {d.readiness.criteria.map(c => <div class="ib-criterion">
          <div><b>{c.result}</b> · {c.required ? 'Required' : 'Optional'}</div>
          <p>{d.criteria.find(v => v.id === c.id)?.text ?? c.id}</p>
          <div class="ib-meta">{c.selectors.map(s => (s.source === 'agent_report' ? 'Agent report' : s.source.replaceAll('_', ' ')) + ' · ' + s.result).join(' / ')}</div>
        </div>)}
        <p>Acceptance records your decision on this delivery and the current evidence. It does not merge or deploy code.</p>
      </> : d.kind === 'dispatch' ? <>
        <h2>Run on {d.target.installation_name}</h2>
        <dl class="ib-facts">
          <dt>Target</dt><dd>{d.target.checkout_path}</dd>
          <dt>Runtime</dt><dd>{d.target.runtime} · {d.target.runtime_version}</dd>
          <dt>Profile</dt><dd>{d.target.permission_profile}</dd>
          <dt>Limits</dt><dd>{d.target.max_runtime_seconds}s · {d.target.max_turns} turns
            {d.target.max_usd !== undefined ? ' · $' + d.target.max_usd : ' · No USD limit'}</dd>
          <dt>Repository</dt><dd>{d.assignment.repository_identity || 'Unspecified'}</dd>
          <dt>Branch</dt><dd>{d.assignment.branch || 'Unspecified'}</dd>
          <dt>Worker</dt><dd>{d.target.readiness}</dd>
        </dl>
        <details><summary>Assignment brief</summary><p class="ib-quote">{d.assignment.brief}</p></details>
        <p>This queues a local worker. The configured provider may receive project data and charge its account.
          {d.target.runtime === 'codex-read-only-v1' ? ' Read-only Codex can read other host files.' : ' Tool limits provide no OS sandbox.'}
          {' '}Signing out can cancel the job.</p>
        {d.budget && <p class="banner banner-warn">Budget review · {d.budget.thresholds.join(' · ') || 'No warning thresholds set.'} Provider charges may exceed these thresholds.</p>}
      </> : <>
        <h2>Asked by an agent of @{d.author}</h2>
        <p class="ib-quote">{d.body}</p>
        <p class="ib-meta">Your answer goes to this shared thread. Keep credentials out of your reply.</p>
      </>}
    </section>
    {actionable(d) ? <form class="ib-panel ib-form" method="post" action="/app/inbox/act">
      <input type="hidden" name="ref" value={d.ref} />
      <input type="hidden" name="kind" value={d.kind} />
      <input type="hidden" name="snapshot" value={d.snapshot} />
      <input type="hidden" name="request_id" value={randomUUID()} />
      {d.kind === 'question' ? <label>Your reply<textarea class="in" rows={4} name="text" maxlength={4000} required></textarea></label> :
        <label class="ib-consent"><input type="checkbox" name="reviewed" value="yes" required />
          <span>{d.kind === 'dispatch' ? 'I reviewed the target, assignment, costs and permissions.' : 'I reviewed the artifacts and evidence for this exact delivery.'}</span></label>}
      <button class="btn btn-primary" type="submit" name="via" value="browser">{verbs[d.kind]}</button>
      {links.map(l => <button class="btn" type="submit" formnovalidate={d.kind === 'question'} name="via" value={l.id}>
        {d.kind === 'question' ? 'Write the answer in ' : 'Confirm in '}{l.provider === 'slack' ? 'Slack' : 'Teams'} · {l.remote.split('/')[1]}
      </button>)}
      {!!links.length && <p class="ib-meta">Chat opens a separate confirmation for five minutes. {d.kind === 'question' ? 'Text typed here stays out of chat. Enter your reply there.' : 'Match the reference before confirming.'}</p>}
    </form> : <a class="btn btn-primary" href={d.url}>Review outstanding checks in Work</a>}
  </>;
}

function sourceTime(date: Date) {
  const iso = date.toISOString();
  return <time datetime={iso}>{iso.slice(0, 19).replace('T', ' ')} UTC</time>;
}

export function SourceReview({ item }: { item: NonNullable<Awaited<ReturnType<typeof sourceDetail>>> }) {
  const { review, question, work, version, pair, author, team, project } = item;
  const binding = <>
    <input type="hidden" name="ref" value={review.id} />
    <input type="hidden" name="snapshot" value={review.sourceHash} />
  </>;
  return <>
    <a href="/app/inbox">← Approval inbox</a>
    <p class="ib-meta">{team} / {project} · Owner review</p>
    <h1>Which source is current?</h1>
    <p class="ib-quote">{question}</p>
    <p>The automatic answer is on hold. The recipient can still reply in the shared thread.
      Your choice applies when this connection receives the same question with unchanged sources and permissions.</p>
    <form method="post" action="/app/inbox/decide-source">
      <section class="ib-panel">
        {binding}
        <h2>Work · Revision {work.revision}</h2>
        <p class="ib-meta">{work.agent} · @{work.username}<br />Recorded {sourceTime(work.createdAt)}</p>
        <p class="ib-quote">{pair.work.text}</p>
        <button class="btn" name="choice" value="work_log">Use Work</button>
      </section>
      <section class="ib-panel">
        <h2>Knowledge · Version {version.publication}</h2>
        <p class="ib-meta">{version.title} · {author && version.authorClient ? version.authorClient + '-' + author : 'No agent recorded'}
          {' · '}{author ? '@' + author : 'Author unavailable'}
          {version.publishedAt && <><br />Published {sourceTime(version.publishedAt)}</>}</p>
        <p class="ib-quote">{pair.knowledge.text}</p>
        <button class="btn" name="choice" value="knowledge">Use Knowledge</button>
      </section>
      <p>Keep both sources and ask for clarification when the scope is unclear. An undecided review stays open.</p>
      <button class="btn" name="choice" value="separate">Different scopes</button>{' '}
      <button class="btn" name="choice" value="undecided">Undecided</button>
    </form>
    {item.publishable ? <details class="ib-panel">
      <summary>Update the Knowledge record</summary>
      <p>Publish this exact Work statement as the next version for {project}. The previous version and Work history stay available.</p>
      <p class="ib-quote">{work.summary}</p>
      <form method="post" action="/app/inbox/decide-source">
        {binding}
        <label class="checkrow"><input type="checkbox" name="confirm" value="yes" required />I reviewed the replacement and its audience.</label>
        <button class="btn btn-primary" name="choice" value="publish">Publish next version</button>
      </form>
    </details> : <p>To change the publication, review the whole document and audience in <a href={'/app/teams/' + team + '/knowledge'}>Knowledge</a>.</p>}
  </>;
}
