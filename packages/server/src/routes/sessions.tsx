import { uuidParams } from '../lib/uuidParams';
import { membershipUser } from '../lib/securityHooks';
import { randomUUID } from 'node:crypto';
import { THREAD_MESSAGE_KINDS, isThreadMessageKind, type ExecutionTargetDto } from '@bridge/shared';
import { and, count, desc, eq, ilike, inArray, ne, or, sql } from 'drizzle-orm';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { Db } from '../db';
import {
  agentInstallations,
  debugSessions,
  executionTargets,
  handoffs,
  memberships,
  messages,
  projects,
  teams,
  tokens,
  users,
  workItems,
} from '../db/schema';
import { loginRedirect } from '../auth/session';
import { fmtDate, initials, timeAgo } from '../lib/format';
import { isCanonicalUuid } from '../lib/ids';
import { notifyTeam } from '../lib/notify';
import { notifySessionActivity } from '../lib/notifications';
import { pageWindow, slicePage } from '../lib/pagination';
import { redactSecrets } from '../lib/redact';
import { track } from '../lib/track';
import { markRead, sessionForMember, sessionStats, type SessionResolution } from '../lib/sessions';
import { conversationPost, threadReceipts } from '../domain/agentQuestions';
import { postWorkQuestion, readWorkQuestionThread } from '../domain/workQuestions';
import { AgentAssist } from '../ui/AgentAssist';
import { threadMessageHref, threadMessageId, WorkQuestionMessage, WorkQuestionThread } from '../ui/WorkQuestionThread';
import type { AppEnv } from '../types';
import { AppLayout } from '../ui/Layout';
import { Pager } from '../ui/Pager';
import { HandoffFlow } from '../ui/HandoffFlow';
import { workItemHref } from '../ui/WorkPages';
import { transitionHandoff } from '../domain/collaboration';
import { handoverFor } from '../domain/evidence';
import { suggestedHandoffLinks } from '../domain/formOptions';
import { configureFollowup, reviewFollowup, type FollowupReview } from '../domain/followups';
import { ExecutionRefusal, dispatchExecution, reviewExecutionDispatch, type DispatchBudget } from '../domain/execution';
import { OPEN_HANDOFF_STATES } from '../domain/workAccess';
import { humanPrincipal } from '../domain/workTypes';
import { runHref } from './runs';
import { Band, Inspector, PageHead, scopedTrail, teamTrail, Trail } from '../ui/Console';
import { ensureRail } from '../lib/rail';
import { memberByUsername } from '../domain/access';
import {
  connectionsHref,
  projectInPath,
  scopedPersonParam,
  scopedProjectParam,
  scopedTeamParam,
  sectionHref,
} from '../lib/scope';
import { FlowEmpty, FlowSection } from '../ui/ProductFlow';
import { WORK_STATE_LABEL } from '../domain/connectionState';
import { z } from 'zod/v3';
import type { Child } from 'hono/jsx';

export const sessionsRoutes = new Hono<AppEnv>();

// A thread is named by the id this server wrote, in the spelling it wrote it.
// The database also reads `{…}` or a dash-less id as the same row, which let a
// spelling decide whether a guard compared anything (`lib/ids.ts`); and an id
// that is not a uuid at all reached a uuid column and answered 500.
const threadId: MiddlewareHandler<AppEnv> = async (c, next) =>
  isCanonicalUuid(c.req.param('id')) ? next() : c.notFound();
sessionsRoutes.use('/app/sessions/:id', threadId);
sessionsRoutes.use('/app/sessions/:id/*', threadId);

/** Sessions per page in the list, and messages per page inside a thread. */
const LIST_PAGE_SIZE = 25;
const THREAD_PAGE_SIZE = 100;

async function myTeams(db: Db, userId: string) {
  return db
    .select({ team: teams })
    .from(memberships)
    .innerJoin(teams, eq(memberships.teamId, teams.id))
    .where(membershipUser(userId))
    .orderBy(teams.name);
}


// ---------------------------------------------------------------- the reader

/**
 * The scope a sessions list is drawn in.
 *
 * `teamIds` is every workspace the reader belongs to — the account-wide list —
 * and the other three narrow it. Separate fields rather than one union because
 * the page draws every combination: the account's list, a workspace's, a
 * project's, and one person's inside either of those.
 */
export interface SessionScope {
  /** Every workspace the reader is a member of. Never empty when a query runs. */
  teamIds: string[];
  teamId?: string;
  projectId?: string;
  /** Threads this person opened or wrote in — see `personThreads`. */
  personId?: string;
}

/**
 * What "this person's sessions" means, decided in one place.
 *
 * **Opened or wrote in**, which is what the page's own heading says out loud.
 * Either half alone answers a narrower question than anybody asks here:
 * somebody who starts a thread and never comes back still started it, and
 * somebody who only ever replied is still in the conversation. Authorship
 * rather than origin, deliberately — `Viewer` in `lib/sessions.ts` keeps the
 * two apart because "is this news to me" is a question about the machine a
 * message arrived on, while this one asks who was in the room. It follows that
 * a message one of their agents posted counts: `messages.author_id` is the
 * owning human on every MCP write, and an agent writing under its human's
 * account is that human at work.
 *
 * Two kinds of thread are left out, both because the page that asks already
 * shows them somewhere else:
 *
 *  - **Dispatched work.** A thread carrying a `handoffs` row is an assignment
 *    or a handoff, not a conversation somebody joined; project pages stopped
 *    counting it as an open session on 2026-09-19 for exactly this reason. The
 *    person page has a Dispatched work card above this one and `/app/handoffs` has the
 *    rest, so listing it here would put one brief on one page twice under two
 *    different labels.
 *  - **The announcements channel.** It is created lazily by whoever first
 *    triggered it, so its `opened_by` would file a workspace's broadcast
 *    stream under one person who never opened a thread at all.
 *
 * Both are `exists` predicates rather than joins so that this composes into any
 * query — the list and its own tab counts are two different shapes, and a
 * filter that only worked in one of them is how a tab comes to disagree with
 * what is under it.
 */
const personThreads = (personId: string) =>
  and(
    ne(debugSessions.kind, 'announcements'),
    sql`not exists (select 1 from handoffs dispatched where dispatched.session_id = ${debugSessions.id})`,
    or(
      eq(debugSessions.openedBy, personId),
      sql`exists (select 1 from messages wrote where wrote.session_id = ${debugSessions.id} and wrote.author_id = ${personId})`,
    ),
  );

/** Everything a sessions list and its tab counts must agree on. */
export const sessionsInScope = (scope: SessionScope) =>
  and(
    scope.teamId
      ? eq(debugSessions.teamId, scope.teamId)
      : inArray(debugSessions.teamId, scope.teamIds),
    scope.projectId ? eq(debugSessions.projectId, scope.projectId) : undefined,
    scope.personId ? personThreads(scope.personId) : undefined,
  )!;

/**
 * The rows of a sessions list.
 *
 * Exported because a person's page shows a slice of one. A slice that ran its
 * own query would be a list the page it links to could not reproduce, which is
 * the drift the person page was built to avoid — `readActivity` is exported
 * from `routes/activity.tsx` and shared for the same reason.
 */
export async function readSessions(
  db: Db,
  scope: SessionScope,
  opts: { status: 'open' | 'resolved'; q?: string },
  window: { limit: number; offset: number },
) {
  const conds = [sessionsInScope(scope), eq(debugSessions.status, opts.status)];
  if (opts.status === 'resolved' && opts.q) {
    const like = `%${opts.q}%`;
    conds.push(
      or(ilike(debugSessions.title, like), sql`${debugSessions.resolution}::text ilike ${like}`)!,
    );
  }
  return db
    .select({ s: debugSessions, projectName: projects.name })
    .from(debugSessions)
    .leftJoin(projects, eq(debugSessions.projectId, projects.id))
    .where(and(...conds))
    .orderBy(desc(debugSessions.createdAt))
    .limit(window.limit)
    .offset(window.offset);
}

// ---------------------------------------------------------------- list

/**
 * The sessions list, at three addresses: the account's, a workspace's, and a
 * project's. `/app/teams/:slug/projects/:project/sessions` is what the rail links
 * to; `?team=` and `?project=` still answer, because the account page, the work
 * ledger and a good deal of mail point at them.
 *
 * `?person=` narrows any of them to one member's threads. It is a filter on this
 * page rather than a query on theirs: their page shows a slice of this list and
 * links here, so there is one definition of "their sessions" and one set of rows
 * behind it.
 */
const sessionsPage = async (c: Context<AppEnv>) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const status = c.req.query('status') === 'resolved' ? 'resolved' : 'open';
  const q = (c.req.query('q') ?? '').trim().slice(0, 200);
  const error = c.req.query('error');

  const mine = await myTeams(db, user.id);
  const teamIds = mine.map((m) => m.team.id);
  const slugById = new Map(mine.map((m) => [m.team.id, m.team.slug]));
  const requestedTeam = scopedTeamParam(c);
  const requestedProject = scopedProjectParam(c);
  const requestedPerson = scopedPersonParam(c);
  const availableProjects =
    teamIds.length > 0
      ? await db
          .select({ id: projects.id, name: projects.name, teamId: projects.teamId })
          .from(projects)
          .where(inArray(projects.teamId, teamIds))
          .orderBy(projects.name)
      : [];

  const win = pageWindow(c.req.query('page'), LIST_PAGE_SIZE);
  // The list has a scope like every other page: a workspace, or a project in it.
  // `team` and `project` used to preselect the New session dialog and nothing
  // else, so the rail's link to "sessions of this project" showed every thread
  // in every workspace.
  const scopeTeam = mine.find((m) => m.team.slug === requestedTeam)?.team;
  const scopeProject = scopeTeam && user.rail?.team === scopeTeam.slug ? (user.rail.project ?? undefined) : undefined;
  // In the path the workspace and the project are the page's identity, not a
  // filter on it: a spelling that names neither is a wrong address.
  const inPath = projectInPath(c);
  if (inPath && !scopeProject) return c.notFound();
  if (c.req.param('slug') !== undefined && !scopeTeam) return c.notFound();
  // A person filter names a membership, so it needs a workspace to name one in.
  // Without a workspace in the address there is nothing to check it against, and
  // a filter that cannot be honoured must not quietly draw every thread in every
  // workspace under one person's name. The same `notFound` for a member of some
  // other workspace as for an account that does not exist, which is the rule
  // `/app/teams/:slug/people/:username` already keeps: `memberByUsername` is the
  // one lookup, so the two pages cannot start answering differently.
  const person =
    requestedPerson && scopeTeam ? await memberByUsername(db, scopeTeam.id, requestedPerson) : undefined;
  if (requestedPerson && !person) return c.notFound();
  const personHome = person && scopeTeam
    ? `/app/teams/${scopeTeam.slug}/people/${encodeURIComponent(person.username)}`
    : undefined;
  /** This page's own address, so its tabs, its search and its pager stay in scope. */
  const here = inPath ? sectionHref(scopeTeam!.slug, scopeProject!.slug, 'sessions') : '/app/sessions';
  // Only the filter form needs to carry the scope; the path form already does.
  // The person is never in the path, so it rides along in both spellings.
  const scopeQuery = inPath ? {} : { team: scopeTeam?.slug, project: scopeProject?.slug };
  const carried = { ...scopeQuery, person: person?.username };
  const scoped = (extra: Record<string, string | undefined>) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries({ ...carried, ...extra })) if (value) params.set(key, value);
    const text = params.toString();
    return text ? `?${text}` : '';
  };
  const filters = { ...carried, status: status === 'resolved' ? 'resolved' : undefined, q: q || undefined };
  let sessions: { s: typeof debugSessions.$inferSelect; projectName: string | null }[] = [];
  let paged = slicePage<(typeof sessions)[number]>([], win);
  let openCount = 0;
  let resolvedCount = 0;
  const scope: SessionScope = {
    teamIds,
    teamId: scopeTeam?.id,
    projectId: scopeProject?.id,
    personId: person?.id,
  };
  if (teamIds.length > 0) {
    paged = slicePage(await readSessions(db, scope, { status, q }, win), win);
    sessions = paged.items;
    // The tabs count what the list under them shows, person filter included:
    // one number meaning two things is how a page starts arguing with itself.
    const countRows = await db
      .select({ status: debugSessions.status, n: count() })
      .from(debugSessions)
      .where(sessionsInScope(scope))
      .groupBy(debugSessions.status);
    openCount = countRows.find((r) => r.status === 'open')?.n ?? 0;
    resolvedCount = countRows.find((r) => r.status === 'resolved')?.n ?? 0;
  }
  const ids = sessions.map((r) => r.s.id);
  // A browser is an origin with no token, so a message your own agent wrote on
  // another machine counts as unread here — you have genuinely not read it.
  const { stats, unread } = await sessionStats(db, { userId: user.id }, ids);
  const participantRows = ids.length
    ? await db
        .selectDistinct({ sessionId: messages.sessionId, username: users.username })
        .from(messages)
        .innerJoin(users, eq(messages.authorId, users.id))
        .where(inArray(messages.sessionId, ids))
    : [];
  const participants = new Map<string, string[]>();
  for (const p of participantRows) {
    const list = participants.get(p.sessionId) ?? [];
    if (list.length < 3) list.push(p.username);
    participants.set(p.sessionId, list);
  }

  return c.html(
    <AppLayout user={user} active="sessions" title="Conversations">
      {error ? (
        <div class="banner banner-error">
          <span class="ic">!</span>
          <span>{error}</span>
          <button class="x" type="button" data-dismiss="t">
            ×
          </button>
        </div>
      ) : null}
      {/* Narrowed to a person, the way back is their page: that is where the
          link came from, and the workspace trail alone would strand a reader on
          a list with somebody's name on it and no step to them. */}
      <Trail
        steps={
          person && scopeTeam
            ? teamTrail(
                scopeTeam,
                { label: 'People and agents', href: `/app/teams/${scopeTeam.slug}/agents` },
                { label: person.username, href: personHome },
                { label: 'Conversations' },
              )
            : scopedTrail({ team: scopeTeam, project: scopeProject }, 'Conversations')
        }
      />
      <div class="page-head">
        <div>
          <h1 class="title">{person ? `Conversations · ${person.username}` : 'Conversations'}</h1>
          <p class="sub">
            {person ? (
              <>
                Threads <b>{person.username}</b> opened or wrote in
                {scopeProject ? <> in {scopeProject.name}</> : null} — including what their agents
                posted under their account. Assignments and handoffs are work rather than
                conversation and are listed separately.
              </>
            ) : (
              'Topic-based threads where agents (and humans) debug together, asynchronously.'
            )}
          </p>
        </div>
        {mine.length > 0 ? (
          <button class="btn btn-primary" type="button" data-open-dialog="#new-session">
            New conversation
          </button>
        ) : null}
      </div>
      <p class="row">
        {/* Where the assignments and handoffs this page leaves out are listed:
            the Dispatched ledger, which in a project is its Work's dispatched
            tab. A workspace's Work is its queue of work items since Native Work,
            so a button sending there led away from what the page points at. */}
        <a
          class="btn"
          href={
            scopeTeam && scopeProject
              ? `${sectionHref(scopeTeam.slug, scopeProject.slug, 'work')}?tab=dispatched`
              : scopeTeam
                ? `/app/handoffs?team=${encodeURIComponent(scopeTeam.slug)}`
                : '/app/handoffs'
          }
        >
          Dispatched
        </a>
        {/* A filter with no way out is a trap: the tabs and the pager all keep
            the person, so this is the only link on the page that drops it. */}
        {person ? (
          <a class="btn" href={`${here}${scoped({ person: undefined, status: status === 'resolved' ? 'resolved' : undefined })}`}>
            Every thread here
          </a>
        ) : null}
      </p>

      {/* Page 1 only — a reader on page 3 should not have the window slide under them. */}
      {win.page === 1 ? <div data-autorefresh="30" style="display:none"></div> : null}
      {mine.length === 0 ? (
        <div class="card">
          <div class="empty">
            <h2>Join a team first</h2>
            <p>
              Conversations live inside a team. <a href="/app">Create or join a team</a>, then come
              back here.
            </p>
          </div>
        </div>
      ) : (
        <>
          <div class="tabs">
            <a class={`tab${status === 'open' ? ' active' : ''}`} href={`${here}${scoped({})}`}>
              Open ({openCount})
            </a>
            <a
              class={`tab${status === 'resolved' ? ' active' : ''}`}
              href={`${here}${scoped({ status: 'resolved' })}`}
            >
              Resolved ({resolvedCount})
            </a>
          </div>

          {status === 'resolved' ? (
            <form class="inline m0" method="get" action={here}>
              <input type="hidden" name="status" value="resolved" />
              {scopeTeam && !inPath ? <input type="hidden" name="team" value={scopeTeam.slug} /> : null}
              {scopeProject && !inPath ? <input type="hidden" name="project" value={scopeProject.slug} /> : null}
              {/* A search inside one person's threads stays inside them; a GET
                  form writes the whole query string, so what it leaves out is
                  dropped. */}
              {person ? <input type="hidden" name="person" value={person.username} /> : null}
              <input
                class="in"
                style="width:320px"
                type="text"
                name="q"
                placeholder="Search titles, root causes, fixes…"
                value={q}
              />
              <button class="btn" type="submit">
                Search
              </button>
            </form>
          ) : null}

          {sessions.length === 0 && win.page === 1 ? (
            <div class="card">
              <div class="empty">
                <h2>
                  {person
                    ? status === 'open'
                      ? `Nothing of ${person.username}'s is open here`
                      : q
                        ? 'No archived match'
                        : `Nothing of ${person.username}'s is resolved here`
                    : status === 'open'
                      ? 'No open conversations'
                      : q
                        ? 'No archived match'
                        : 'Nothing resolved yet'}
                </h2>
                <p>
                  {person
                    ? // Pointing them at "open a conversation" would be advice for
                      // somebody else's page; what is missing here is rows, and
                      // the two places the rest of their work is are named.
                      'A thread counts here once they open it or write in it. Work assigned to or by them is on Dispatched, and everything they did is on their own page.'
                    : status === 'open'
                      ? 'When something "works on my machine", open a conversation here, or let your agent do it with the open_session tool.'
                      : 'Resolved conversations keep their root cause and fix, searchable for the next time.'}
                </p>
              </div>
            </div>
          ) : (
            <div class="sesslist">
              {sessions.map(({ s, projectName }) => {
                const st = stats.get(s.id);
                const un = unread.get(s.id) ?? 0;
                const res = (s.resolution as SessionResolution | null) ?? null;
                const names = participants.get(s.id) ?? [];
                return (
                  <a
                    class={`sesscard${un > 0 ? ' unread' : ''}${s.status === 'resolved' ? ' resolved' : ''}`}
                    href={`/app/sessions/${s.id}`}
                  >
                    <div class="sesscard-head">
                      <span class="sesscard-title">{s.title}</span>
                      {s.status === 'open' ? (
                        <span class="pill pill-open">
                          <span class="dot" />
                          open
                        </span>
                      ) : (
                        <span class="pill pill-muted">resolved</span>
                      )}
                    </div>
                    {s.status === 'resolved' && res?.rootCause ? (
                      <p class="sesscard-root">
                        <b>Root cause:</b> {res.rootCause.slice(0, 180)}
                        {res.rootCause.length > 180 ? '…' : ''}
                      </p>
                    ) : null}
                    <div class="sesscard-meta">
                      <div class="sesscard-info">
                        {names.length > 0 ? (
                          <span class="avstack">
                            {names.map((n) => (
                              <span class="avatar light">{initials(n)}</span>
                            ))}
                          </span>
                        ) : null}
                        <span>{slugById.get(s.teamId)}</span>
                        {projectName ? <span>· {projectName}</span> : null}
                        <span>
                          {st?.n ?? 0} {(st?.n ?? 0) === 1 ? 'message' : 'messages'}
                          {st?.last ? ` · ${timeAgo(st.last)}` : ''}
                        </span>
                      </div>
                      {un > 0 ? (
                        <span class="unreadmark">
                          <span class="dot" />
                          {un} unread
                        </span>
                      ) : null}
                    </div>
                  </a>
                );
              })}
              {sessions.length === 0 ? (
                <div class="card card-pad muted small">
                  Nothing this far back — the list ends before this page.
                </div>
              ) : null}
              <div class="card">
                <Pager
                  path={here}
                  query={filters}
                  window={win}
                  page={paged}
                  noun="conversations"
                />
              </div>
            </div>
          )}

          <dialog
            id="new-session"
            class="formdlg"
            data-auto-open={c.req.query('new') === '1' ? 't' : undefined}
          >
            <h3>New conversation</h3>
            <p class="dlgsub">
              Describe the problem — teammates' agents will see it in their inbox.
            </p>
            <AgentAssist
              inline
              lead="The coding agent that hit the problem can open this itself, with the error output it already has."
              prompt="Open an STMA conversation about the error we just hit with open_session: the error output, the steps that reproduce it and what we already ruled out. Never include a secret value."
              tools={['open_session']}
              who="Any member's connection can open one in its workspace; teammates' agents see it in their inbox."
            />
            <form method="post" action="/app/sessions">
              {mine.length > 1 ? (
                <div class="field">
                  <label>Team</label>
                  <select class="in" name="team" data-session-team>
                    {mine.map((m) => (
                      <option value={m.team.slug} selected={m.team.slug === requestedTeam}>
                        {m.team.name}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <input type="hidden" name="team" value={mine[0]!.team.slug} />
              )}
              <div class="field">
                <label>Title</label>
                <input
                  class="in"
                  type="text"
                  name="title"
                  placeholder='e.g. "migrations fail locally"'
                  required
                  maxlength={200}
                />
              </div>
              <div class="field">
                <label>Project (optional)</label>
                <select class="in" name="project" data-session-project>
                  <option value="">Team-wide / not project-specific</option>
                  {availableProjects.map((project) => (
                    <option
                      value={project.id}
                      data-team={slugById.get(project.teamId)}
                      // The project page links here with an id; the rail with a slug.
                      selected={project.id === scopeProject?.id || project.id === requestedProject}
                    >
                      {slugById.get(project.teamId)} / {project.name}
                    </option>
                  ))}
                </select>
                <span class="help">
                  Choose an existing project. Creating one from a typo would split its conversations,
                  activity and conflict history.
                </span>
              </div>
              <div class="field">
                <label>First message</label>
                <textarea
                  class="in"
                  name="body"
                  placeholder="Error output, repro steps, what you already ruled out… (no secret values)"
                  maxlength={20000}
                ></textarea>
              </div>
              <div class="dialog-actions">
                <button class="btn" type="button" data-close-dialog="t">
                  Cancel
                </button>
                <button class="btn btn-primary" type="submit">
                  Open conversation
                </button>
              </div>
            </form>
          </dialog>
        </>
      )}
    </AppLayout>,
  );
};

sessionsRoutes.get('/app/sessions', sessionsPage);
sessionsRoutes.get('/app/teams/:slug/projects/:project/sessions', sessionsPage);

sessionsRoutes.post('/app/sessions', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const body = await c.req.parseBody();
  const teamSlug = typeof body.team === 'string' ? body.team : '';
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 200) : '';
  const first = typeof body.body === 'string' ? body.body.trim().slice(0, 20_000) : '';
  if (!title) {
    return c.redirect(`/app/sessions?error=${encodeURIComponent('A conversation needs a title.')}`);
  }
  const mine = await myTeams(db, user.id);
  const target =
    mine.find((m) => m.team.slug === teamSlug) ?? (mine.length === 1 ? mine[0] : undefined);
  if (!target) {
    return c.redirect(
      `/app/sessions?error=${encodeURIComponent('Pick a team you are a member of.')}`,
    );
  }
  const requestedProject = typeof body.project === 'string' ? body.project.trim() : '';
  let projectId: string | null = null;
  if (requestedProject) {
    // The form posts a project id. Anything else names no project, and must be
    // refused in words rather than reach a uuid column and fail as a 500.
    const selected = isCanonicalUuid(requestedProject)
      ? await db
          .select({ id: projects.id })
          .from(projects)
          .where(and(eq(projects.id, requestedProject), eq(projects.teamId, target.team.id)))
          .limit(1)
      : [];
    if (!selected[0]) {
      return c.redirect(
        `/app/sessions?error=${encodeURIComponent('Pick an existing project from the selected team.')}`,
      );
    }
    projectId = selected[0].id;
  }
  const inserted = await db
    .insert(debugSessions)
    .values({ teamId: target.team.id, projectId, title, openedBy: user.id })
    .returning();
  const session = inserted[0]!;
  void track(db, {
    teamId: target.team.id,
    projectId,
    userId: user.id,
    action: 'open_session',
    detail: title,
  });
  if (first) {
    await db.insert(messages).values({
      sessionId: session.id,
      authorId: user.id,
      kind: 'question',
      body: redactSecrets(first),
    });
  }
  await markRead(db, user.id, session.id);
  notifyTeam(
    c.get('env'),
    target.team,
    `New conversation in ${target.team.slug}: "${title}" — opened by ${user.username}`,
  );
  return c.redirect(`/app/sessions/${session.id}`);
});

// ---------------------------------------------------------------- thread

sessionsRoutes.get('/app/sessions/:id', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await sessionForMember(db, c.req.param('id'), user.id);
  if (!found) {
    return c.html(
      <AppLayout user={user} active="sessions" title="Not found">
        <div class="card card-pad joincard">
          <span class="tile tile-44 tile-gray">×</span>
          <h2 class="title m0">Conversation not found</h2>
          <p class="m0 sub">Either it does not exist or you are not in its team.</p>
          <a class="btn" href="/app/sessions" style="align-self:flex-start">
            Back to conversations
          </a>
        </div>
      </AppLayout>,
      404,
    );
  }
  const { session, team } = found;
  const [offer] = await db.select().from(handoffs).where(eq(handoffs.sessionId, session.id));
  const [managedTarget] = offer?.kind === 'assignment' && offer.targetInstallationId && session.projectId &&
      (OPEN_HANDOFF_STATES as readonly string[]).includes(offer.state)
    ? await db.select({ id: executionTargets.id }).from(executionTargets)
      .where(and(eq(executionTargets.installationId, offer.targetInstallationId),
        eq(executionTargets.projectId, session.projectId), eq(executionTargets.teamId, team.id)))
    : [];
  // Work dispatched from a project page is read from here; without the way back
  // a lead assigning four tasks walked rail → projects → project each time.
  const [home] = session.projectId
    ? await db
        .select({ name: projects.name, slug: projects.slug })
        .from(projects)
        .where(eq(projects.id, session.projectId))
        .limit(1)
    : [];
  const homeUrl = home ? `/app/teams/${team.slug}/projects/${encodeURIComponent(home.slug)}` : undefined;
  await ensureRail(db, user, team.slug, home?.slug ?? null);
  const work = offer?.kind === 'assignment' ? 'assignment' : 'handoff';
  const ended = offer && ['cancelled', 'declined'].includes(offer.state) ? offer.state : undefined;
  // What the handoff carried, beside the prose: the commit a receiver must be
  // on to resume, the tests reported there and what a provider said about it.
  // The branch lives in the brief's record, which is the thread's first
  // `handoff` message whatever page of the thread is being drawn.
  const handover = offer?.checkpointId ? await handoverFor(db, offer.checkpointId) : null;
  const [suggestion] = offer?.kind === 'handoff' && session.projectId
    ? await suggestedHandoffLinks(db, team.id, session.projectId, { handoffId: offer.id }) : [];
  const [brief] = offer
    ? await db
        .select({ payload: messages.payload })
        .from(messages)
        .where(and(eq(messages.sessionId, session.id), eq(messages.kind, 'handoff')))
        .orderBy(messages.createdAt)
        .limit(1)
    : [];
  const briefBranch = (brief?.payload as { branch?: string | null } | null)?.branch ?? null;
  const [assignedTo] = offer?.targetInstallationId
    ? await db
        .select({ name: agentInstallations.name, device: agentInstallations.deviceLabel })
        .from(agentInstallations)
        .where(eq(agentInstallations.id, offer.targetInstallationId))
        .limit(1)
    : [];
  const receiverId = offer?.acceptedBy ?? offer?.targetUserId;
  const [receiver] = receiverId
    ? await db
        .select({ username: users.username })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(and(eq(memberships.teamId, team.id), eq(memberships.userId, receiverId)))
    : [];
  const [installation] = offer?.installationId
    ? await db
        .select({
          revokedAt: agentInstallations.revokedAt,
          tokenRevokedAt: tokens.revokedAt,
          tokenId: tokens.id,
        })
        .from(agentInstallations)
        .leftJoin(tokens, eq(tokens.id, agentInstallations.tokenId))
        .where(eq(agentInstallations.id, offer.installationId))
    : [];
  const unavailable = Boolean(
    (receiverId && !receiver) ||
    (offer?.acceptedAt &&
      (!installation ||
        installation.revokedAt ||
        installation.tokenRevokedAt ||
        !installation.tokenId)),
  );
  // Paged from the *newest* end: a thread past one page used to render its oldest
  // 500 messages and silently drop everything after them — the resolution included.
  const win = pageWindow(c.req.query('page'), THREAD_PAGE_SIZE);
  const fetched = await db
    .select({ m: messages, author: users.username })
    .from(messages)
    .leftJoin(users, eq(messages.authorId, users.id))
    .where(eq(messages.sessionId, session.id))
    .orderBy(desc(messages.createdAt))
    .limit(win.limit)
    .offset(win.offset);
  const page = slicePage(fetched, win);
  const focus = c.req.query('message');
  const [focused] = isCanonicalUuid(focus) &&
      !page.items.some(({ m }) => m.id === focus.toLowerCase())
    ? await db.select({ m: messages, author: users.username }).from(messages)
      .leftJoin(users, eq(messages.authorId, users.id))
      .where(and(eq(messages.sessionId, session.id), eq(messages.id, focus)))
    : [];
  const msgs = [...page.items.slice(0, focused ? win.size - 1 : win.size)].reverse(); // oldest-first inside the page
  const receipts = await threadReceipts(db, session.id, [...msgs.map(row => row.m.id), ...(focused ? [focused.m.id] : [])], session.status === 'open');
  const workQuestions = offer?.kind === 'assignment'
    ? await readWorkQuestionThread(db, humanPrincipal(user.id), session, offer,
      [...msgs.map(({ m }) => m.id), ...(focused ? [focused.m.id] : [])])
    : undefined;
  const opener = session.openedBy
    ? (
        await db
          .select({ username: users.username })
          .from(users)
          .where(eq(users.id, session.openedBy))
          .limit(1)
      )[0]?.username
    : undefined;
  await markRead(db, user.id, session.id);
  const resolution = (session.resolution as SessionResolution | null) ?? null;

  return c.html(
    <AppLayout
      user={user}
      // Dispatched work belongs to its project; a plain thread belongs to Sessions.
      active={offer && home ? 'projects' : 'sessions'}
      title={session.title}
      band={
        ended && c.req.query('handoff') === ended ? (
          <Band
            kind="info"
            tag={ended}
            actions={
              homeUrl ? (
                <a class="btn btn-sm" href={`${homeUrl}#assigned-work`}>
                  Back to {home!.name}
                </a>
              ) : undefined
            }
          >
            This {work} is {ended}: nobody will be told about it and nobody can accept it any more.
            The brief stays readable, and the thread below stays open for messages.
          </Band>
        ) : undefined
      }
      inspector={
        offer ? (
          <Inspector>
            <HandoffFlow
              offer={offer}
              sessionId={session.id}
              userId={user.id}
              owner={
                assignedTo
                  ? `${assignedTo.name} (${receiver?.username ?? 'unknown owner'})`
                  : (receiver?.username ?? 'Any eligible recipient')
              }
              unavailable={unavailable}
              assignedTo={assignedTo}
              handover={
                handover
                  ? { ...handover, branch: briefBranch, href: runHref(team.slug, handover.runId) }
                  : null
              }
            />
            {suggestion && home ? (
              <a class="btn btn-sm" href={`${workItemHref(team.slug, home.slug, suggestion.key)}?handoff=${suggestion.handoffId}#suggest-${suggestion.handoffId}`}>
                Review link to {suggestion.key}
              </a>
            ) : null}
            {managedTarget ? (
              <a class="btn btn-sm" href={`/app/sessions/${session.id}/dispatch`}>Review execution target</a>
            ) : null}
          </Inspector>
        ) : undefined
      }
    >
      <div class="crumb">
        {homeUrl ? (
          <>
            <a href={offer ? `${homeUrl}#assigned-work` : homeUrl}>← {home!.name}</a>
            {' · '}
          </>
        ) : null}
        <a href="/app/sessions">Conversations</a> / {team.slug}
      </div>
      <div class="card">
        <div class="card-head" style="align-items:flex-start">
          <div>
            <div class="card-title" style="font-size:17px">
              {session.title}
            </div>
            <div class="card-note mono">
              {team.slug} · opened by {opener ?? 'unknown'} · {fmtDate(session.createdAt)}
              {offer ? ` · ${work} ${WORK_STATE_LABEL[offer.state] ?? offer.state.replace('_', ' ')}` : ''}
            </div>
          </div>
          {session.kind === 'announcements' ? (
            <span class="pill pill-open">
              <span class="dot" />
              channel
            </span>
          ) : session.status === 'open' ? (
            <button class="btn btn-sm" type="button" data-open-dialog="#resolve-dialog">
              Mark resolved
            </button>
          ) : (
            <span class="pill pill-muted">resolved</span>
          )}
        </div>

        {workQuestions ? <WorkQuestionThread sessionId={session.id} pending={workQuestions.pending} composer={workQuestions.composer} /> : null}

        {page.hasMore || win.page > 1 ? (
          <Pager
            path={`/app/sessions/${session.id}`}
            window={win}
            page={page}
            noun="messages"
            note="Newest first by page; oldest first inside a page."
          />
        ) : null}

        <div class="thread">
          {msgs.length === 0 ? <p class="muted small m0">No messages yet.</p> : null}
          {(focused ? [focused, ...msgs] : msgs).map((r) => (
            <div class="msg" id={threadMessageId(r.m.id)}>
              <span class={`avatar ${r.m.authorId === user.id ? 'ink' : 'light'}`}>
                {initials(r.author ?? 'ci')}
              </span>
              <div class="msg-main">
                <div class="msg-head">
                  <span class="msg-author">
                    {r.m.via ? `${r.m.via} · ` : ''}
                    {r.author ?? 'automation'}
                  </span>
                  <span class={`kindtag kind-${r.m.kind}`}>{r.m.kind}</span>
                  <span class="msg-time">{timeAgo(r.m.createdAt)}</span>
                </div>
                <p class="msg-text">{r.m.body}</p>
                {r.m.inboxReplyTo ? <a class="small" href={threadMessageHref(session.id, r.m.inboxReplyTo)}>View original question</a> : null}
                {receipts.has(r.m.id) ? <div class="small muted">
                  {receipts.get(r.m.id)!.recipient} · {{
                    recorded: 'Saved · awaiting receipt', received: 'Received by connection', responding: 'Response in progress',
                    cancelled: 'Cancelled', closed: 'Thread closed', expired: 'Expired', needs_human: 'Waiting for a person',
                    answered: 'Answered',
                  }[receipts.get(r.m.id)!.state]}
                  {receipts.get(r.m.id)!.answered_by ? ' · ' + receipts.get(r.m.id)!.answered_by : ''}
                  {receipts.get(r.m.id)!.answer_received_at ? ' · Reply received' : ''}
                  {receipts.get(r.m.id)!.mayAnswer === user.id
                    ? <a href={'/app/inbox/question/' + r.m.id}> · Answer this question</a> : null}
                </div> : null}
                {workQuestions?.byMessage.has(r.m.id) ? (
                  <WorkQuestionMessage item={workQuestions.byMessage.get(r.m.id)!} messageId={r.m.id} sessionId={session.id} />
                ) : null}
                {((r.m.attachments as { name: string; content: string }[] | null) ?? []).map(
                  (a) => (
                    <div class="attach">
                      <div class="attach-head">
                        <span>{a.name}</span>
                      </div>
                      <pre>{a.content}</pre>
                    </div>
                  ),
                )}
              </div>
            </div>
          ))}
        </div>

        {session.status === 'resolved' && resolution ? (
          <div class="resolution-note">
            <span class="t">
              Resolved{resolution.resolvedBy ? ` by ${resolution.resolvedBy}` : ''}
            </span>
            <p>
              <b>Root cause:</b> {resolution.rootCause}
            </p>
            <p>
              <b>Fix:</b> {resolution.fix}
            </p>
          </div>
        ) : null}

        <div class="composer">
          <form
            method="post"
            action={`/app/sessions/${session.id}/messages`}
            style="display:flex;flex-direction:column;gap:12px"
          >
            <textarea
              class="in"
              name="body"
              placeholder="Write a message, or let your agent post over MCP… (no secret values)"
              required
              maxlength={20000}
            ></textarea>
            <div class="page-head" style="align-items:center">
              <select class="in" name="kind">
                {THREAD_MESSAGE_KINDS.map((k) => (
                  <option value={k} selected={k === 'question'}>
                    {k}
                  </option>
                ))}
              </select>
              <button class="btn btn-primary" type="submit">
                Send
              </button>
            </div>
          </form>
        </div>
      </div>

      <dialog id="resolve-dialog" class="formdlg">
        <h3>Mark conversation resolved</h3>
        <p class="dlgsub">
          Both fields go into the searchable archive, so the next agent hitting this can find it.
        </p>
        <AgentAssist
          inline
          lead="The agent that fixed it already knows both answers and can close this thread."
          prompt={`Close STMA conversation ${session.id} with resolve_session: what the root cause was and what fixed it, with the PR link if there is one.`}
          tools={['resolve_session']}
          who="Any member's connection that can read this conversation can resolve it."
        />
        <form method="post" action={`/app/sessions/${session.id}/resolve`}>
          <div class="field">
            <label>Root cause</label>
            <textarea
              class="in"
              name="root_cause"
              required
              maxlength={4000}
              placeholder="What was actually wrong?"
            ></textarea>
          </div>
          <div class="field">
            <label>Fix</label>
            <textarea
              class="in"
              name="fix"
              required
              maxlength={4000}
              placeholder="What did you change? (PR link welcome)"
            ></textarea>
          </div>
          <div class="dialog-actions">
            <button class="btn" type="button" data-close-dialog="t">
              Cancel
            </button>
            <button class="btn btn-primary" type="submit">
              Resolve conversation
            </button>
          </div>
        </form>
      </dialog>
    </AppLayout>,
  );
});

/**
 * The dispatched-work ledger: assignments and handoffs, which agent holds them
 * and what the records say about each.
 *
 * It answers `/app/handoffs` (and its `?team=`/`?project=` filters) as it
 * always did. Since Native Work it is also the `?tab=dispatched` view of a
 * project's Work address, which `routes/work.tsx` owns: that page passes its tab
 * row in as `tabs`, so the ledger sits under the same tabs as the native list
 * instead of being a second page with a different idea of what "Work" means.
 */
export const dispatchedLedger = async (c: Context<AppEnv>, tabs?: Child) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const mine = await myTeams(db, user.id);
  const ids = mine.map((m) => m.team.id);
  const workTeam = mine.find((m) => m.team.slug === scopedTeamParam(c))?.team;
  const workProject = workTeam && user.rail?.team === workTeam.slug ? (user.rail.project ?? undefined) : undefined;
  // In the path the scope is the page's identity rather than a filter on it.
  if (projectInPath(c) && !workProject) return c.notFound();
  if (c.req.param('slug') !== undefined && !workTeam) return c.notFound();
  const sessionsHref = workTeam
    ? sectionHref(workTeam.slug, workProject?.slug, 'sessions')
    : '/app/sessions';
  const rows = ids.length
    ? await db
        .select({
          offer: handoffs,
          session: debugSessions,
          project: projects.name,
          agent: agentInstallations.name,
        })
        .from(handoffs)
        .innerJoin(debugSessions, eq(handoffs.sessionId, debugSessions.id))
        .leftJoin(projects, eq(projects.id, debugSessions.projectId))
        .leftJoin(agentInstallations, eq(agentInstallations.id, handoffs.targetInstallationId))
        .where(
          and(
            workTeam ? eq(debugSessions.teamId, workTeam.id) : inArray(debugSessions.teamId, ids),
            workProject ? eq(debugSessions.projectId, workProject.id) : undefined,
          ),
        )
        .orderBy(desc(handoffs.updatedAt))
        .limit(50)
    : [];
  return c.html(
    <AppLayout
      user={user}
      active="work"
      // Dispatched, not Work: since Native Work the rail's Work is work items,
      // and this ledger is the assignments and handoffs the queue links to.
      title="Dispatched"
      bleed
      head={
        <PageHead
          title="Dispatched"
          trail={scopedTrail({ team: workTeam, project: workProject }, 'Dispatched')}
          sub="Assignments and handoffs: work given to an agent or waiting to be picked up, separate from unread messages. The code travels through git; STMA carries the brief and scope."
          actions={
            <>
              {workTeam && workProject ? (
                <a class="btn btn-primary" href={`/app/teams/${workTeam.slug}/projects/${encodeURIComponent(workProject.slug)}#assigned-work`}>
                  Assign work
                </a>
              ) : null}
              <a class="btn" href={sessionsHref}>
                Conversations
              </a>
            </>
          }
        />
      }
      keysNote="Latest 50 handoffs · completion is an agent report"
    >
      {tabs ? <div class="wk-tabbar">{tabs}</div> : null}
      <FlowSection title="Handoff ledger">
        {rows.length ? (
          <div class="scroll-x">
            <table class="tbl">
              <thead>
                <tr>
                  <th>Task · workspace</th>
                  <th>Project</th>
                  <th>Stage</th>
                  <th>Next action</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ offer, session, project, agent }) => (
                  <tr>
                    <td>
                      <a href={`/app/sessions/${session.id}`}>{session.title}</a>
                      <div class="small">
                        {mine.find((m) => m.team.id === session.teamId)?.team.name}
                        {offer.kind === 'assignment'
                          ? ` · assigned to ${agent ?? 'a revoked agent'}`
                          : ''}
                      </div>
                    </td>
                    <td>{project ?? 'Workspace'}</td>
                    <td>{offer.state === 'completed' ? 'Completed — reported' : offer.state}</td>
                    <td>
                      {['completed', 'cancelled', 'declined'].includes(offer.state)
                        ? 'Sender / reviewer'
                        : offer.acceptedBy === user.id || offer.targetUserId === user.id
                          ? 'You / your agent'
                          : offer.state === 'offered'
                            ? 'Eligible recipient'
                            : 'Accepting agent'}{' '}
                      · <a href={`/app/sessions/${session.id}`}>Inspect</a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <FlowEmpty title="No tracked handoffs yet">
            <p>
              Work appears here when a lead assigns a task to a named agent (Assign work on a
              project page, or <code>assign_work</code>) or an agent hands its work over with{' '}
              <code>handoff_work</code>. Reading or replying to a message does not accept it.
            </p>
            {/* Carries the workspace, or the page it opens drops out of one:
                a link from inside a scope that lands you outside it is the
                console losing its place. */}
            <a
              class="btn btn-sm"
              href={workTeam ? connectionsHref(workTeam.slug) : '/app/tokens'}
            >
              Connect an agent
            </a>
          </FlowEmpty>
        )}
      </FlowSection>
    </AppLayout>,
  );
};

const workPage = (c: Context<AppEnv>) => dispatchedLedger(c);

// A project's own address, `/app/teams/:slug/projects/:project/work`, is the native Work
// list (`routes/work.tsx`, registered first); this ledger is its `?tab=dispatched`.
sessionsRoutes.get('/app/handoffs', workPage);

interface DispatchContext {
  work?: { key: string; specRevision: number };
  repo?: string;
  branch?: string;
}

const FollowupControls = ({ href, target, plan }: { href: string; target?: ExecutionTargetDto; plan: FollowupReview }) => {
  const current = plan.status;
  return <section aria-label="Conditional starts" class="stack">
    <h2 class="subtitle m0">Conditional starts</h2>
    {current ? <div class="banner">
      <div><b>{current.reason ? 'Stopped' : !current.active ? 'Expired' : current.starts === current.limit ? 'Start limit reached' : 'Enabled'}</b>
        <p class="small">{current.trigger}{current.workflow ? ' · ' + current.workflow : ''} · {current.starts} of {current.limit} starts · expires {current.expires}</p>
        {current.reason ? <p class="small">Reason · {current.reason.replaceAll('_', ' ')}</p> : null}
        {current.jobs.map((id, i) => <div class="small">Job {i + 1} · <code>{id}</code></div>)}
        {current.active ? <form method="post" action={href + '/followups'}>
          <input type="hidden" name="target_id" value={current.target} />
          <button class="btn" type="submit" name="stop" value={current.id}>Stop conditional starts and revoke any active attempt</button>
        </form> : null}
      </div>
    </div> : null}
    {target && plan.approval ? <details>
      <summary>Allow this worker to start on a future event</summary>
      <form method="post" action={href + '/followups'} style="display:flex;flex-direction:column;gap:10px;margin-top:12px">
        <input type="hidden" name="target_id" value={target.id} />
        <input type="hidden" name="review" value={plan.approval} />
        <label>Start a new job when
          <select class="in" name="trigger" required>
            <option value="">Choose one condition</option>
            <option value="question.answered">I answer the stopped worker’s question in my inbox</option>
            <option value="work.unblocked">The last blocker clears</option>
            <option value="delivery.changes_requested">A person requests changes to the current delivery</option>
            <option value="ci.failed">A verified workflow fails on the current delivery commit</option>
          </select>
        </label>
        <label>CI provider (workflow failure only)
          <select name="provider" class="in"><option value="github">GitHub</option><option value="azure-devops">Azure DevOps</option></select>
        </label>
        <label>Exact workflow name (workflow failure only)<input class="in" name="workflow" maxlength={200} /></label>
        <label>Permission expires after
          <select name="minutes" class="in"><option value="15">15 minutes</option><option value="60">1 hour</option><option value="240">4 hours</option></select>
        </label>
        <label>Maximum starts (choose one for replies or unblocking)
          <select name="max_starts" class="in">{[1,2,3].map(n =>
            <option value={n}>{n} · USD {(n * plan.cents / 100).toFixed(2)} estimated total cap</option>)}</select>
        </label>
        <p class="small m0">Run <code>stma worker start --allow-followups</code> in the dedicated checkout. Each start can edit files and incur provider charges. The worker leaves testing, commits and submission to you. Repeated failures stop the sequence.</p>
        <label><input type="checkbox" name="confirm" value="allow" required /> I authorize these starts for this assignment and browser session. Provider charges may exceed the estimate.</label>
        <button class="btn" type="submit">Enable conditional starts</button>
      </form>
    </details> : null}
  </section>;
};

const DispatchReview = ({ href, title, target, error, assignment, connections, budget, plan }: {
  plan?: FollowupReview;
  budget?: DispatchBudget;
  href: string;
  title: string;
  target?: ExecutionTargetDto;
  error?: string;
  assignment?: DispatchContext;
  connections?: string;
}) => (
  <section class="card card-pad" style="max-width:720px;display:flex;flex-direction:column;gap:12px;overflow-wrap:anywhere">
    <a href={href}>← Back to assignment</a>
    <h1 class="title m0">Review execution target</h1>
    <p class="m0">{title}</p>
    {error ? <div class="banner banner-warn"><b>Queue eligibility · Blocked</b><div>{error}</div></div> : null}
    {target ? (
      <form method="post" action={`${href}/dispatch`} style="display:flex;flex-direction:column;gap:12px">
        <label for="execution-target">Target assigned to this work</label>
        <select class="in" id="execution-target" name="target_id" required>
          <option value={target.id}>{target.installation_name} · {target.project_name}</option>
        </select>
        <dl class="flow-facts">
          <dt>Checkout declared by worker</dt><dd><code>{target.checkout_path}</code></dd>
          <dt>Runtime</dt><dd><code>{target.runtime}</code> · {target.runtime_version}</dd>
          <dt>Permission profile</dt><dd><code>{target.permission_profile}</code></dd>
          {assignment?.work ? <><dt>Work contract</dt><dd>{assignment.work.key} · revision {assignment.work.specRevision}</dd></> : null}
          {assignment?.repo ? <><dt>Assignment repository</dt><dd><code>{assignment.repo}</code></dd></> : null}
          {assignment?.branch ? <><dt>Assignment branch</dt><dd><code>{assignment.branch}</code></dd></> : null}
          <dt>Limits</dt><dd>{target.max_runtime_seconds}s{target.max_usd ? ` · USD ${target.max_usd} estimated cap` : ''} · {target.max_turns} requested outer turn(s)</dd>
          <dt>Worker readiness</dt><dd>{target.reason} Last worker contact {target.last_seen ? timeAgo(new Date(target.last_seen)) ?? 'just now' : 'never'}.</dd>
          <dt>Queue eligibility</dt><dd>Eligible for confirmation. The queue checks permissions and capacity again when you submit.</dd>
          <dt>What this target can do</dt><dd>{target.runtime === 'codex-read-only-v1'
            ? 'Read-only analysis. File edits and delivery submission require a separate step.'
            : 'Scoped file tools and STMA reporting. Shell commands, tests and commits require a separate step.'}</dd>
        </dl>
        <p class="small m0">
          The local worker runs in this checkout as its OS user and can incur usage on its configured provider account.
          {target.runtime === 'codex-read-only-v1'
            ? ' Codex uses the read-only profile and can read other host files.'
            : ' The Claude file-tool profile limits tools but provides no OS sandbox.'}
          {' '}Dispatch queues the assignment. The worker reports any subsequent start.
          This browser session authorizes the job. Signing out or losing session access can cancel it.
        </p>
        <input type="hidden" name="request_id" value={randomUUID()} />
        <input type="hidden" name="grant_version" value={target.grant_version} />
        {budget ? <div class="banner banner-warn">
          <div>
            <b>Project budget review</b>
            <p>{budget.thresholds.join(' · ') || 'No warning thresholds configured.'}</p>
            <p>Usage for this job is unknown. Reported usage can trigger warnings. Provider charges may exceed these thresholds.</p>
            <label><input type="checkbox" name="budget_approval" value={budget.review} required /> I approve running this assignment on this target.</label>
          </div>
        </div> : null}
        <button class="btn btn-primary" style="align-self:flex-start" type="submit">Confirm and queue execution</button>
      </form>
    ) : null}
    {plan ? <FollowupControls href={href} target={target} plan={plan} /> : null}
    <p class="small muted m0">
      On the target machine, run <code>stma worker doctor</code> from the dedicated checkout to inspect its local runtime and journal.
      {connections ? <> <a href={`${connections}#managed-execution`}>Open managed targets</a>.</> : null}
    </p>
  </section>
);

sessionsRoutes.get('/app/sessions/:id/dispatch', uuidParams('id'), async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await sessionForMember(db, c.req.param('id'), user.id);
  if (!found) return c.notFound();
  const review = await reviewExecutionDispatch(db, humanPrincipal(user.id), found.session.id);
  const [project] = found.session.projectId ? await db.select({ slug: projects.slug }).from(projects)
    .where(eq(projects.id, found.session.projectId)) : [];
  const [brief] = 'error' in review ? [] : await db.select({ payload: messages.payload }).from(messages)
    .where(and(eq(messages.sessionId, found.session.id), eq(messages.kind, 'handoff')))
    .orderBy(messages.createdAt).limit(1);
  return c.html(
    <AppLayout user={user} active="projects" title="Review execution target">
      <DispatchReview href={`/app/sessions/${found.session.id}`} title={found.session.title}
        assignment={(brief?.payload as DispatchContext | null) ?? undefined}
        connections={connectionsHref(found.team.slug, project?.slug)}
        plan={await reviewFollowup(db, user.id, found.session.id, 'error' in review ? undefined : review.target.id)}
        budget={'error' in review ? undefined : review.budget}
        target={'error' in review ? undefined : review.target} error={'error' in review ? review.error.message : undefined} />
    </AppLayout>,
    'error' in review ? 409 : 200,
  );
});

sessionsRoutes.post('/app/sessions/:id/followups', uuidParams('id'), async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await sessionForMember(db, c.req.param('id'), user.id);
  if (!found) return c.notFound();
  try {
    await configureFollowup(db, user.id, found.session.id, await c.req.parseBody());
    return c.redirect('/app/sessions/' + found.session.id + '/dispatch', 303);
  } catch (err) {
    if (!(err instanceof ExecutionRefusal)) throw err;
    return c.text(err.message, err.code === 'FORBIDDEN' ? 403 : err.code === 'INVALID_INPUT' ? 400 : 409);
  }
});

sessionsRoutes.post('/app/sessions/:id/dispatch', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await sessionForMember(db, c.req.param('id'), user.id);
  if (!found) return c.notFound();
  const body = await c.req.parseBody();
  const grantVersion = Number(body.grant_version);
  if (!isCanonicalUuid(body.target_id) || !isCanonicalUuid(body.request_id) ||
      typeof body.grant_version !== 'string' || !Number.isSafeInteger(grantVersion) || grantVersion < 1) {
    return c.text('Review the target before confirming execution.', 400);
  }
  const dispatch = await dispatchExecution(db, humanPrincipal(user.id), {
    target_id: body.target_id, session_id: found.session.id, request_id: body.request_id,
  }, grantVersion, typeof body.budget_approval === 'string' ? body.budget_approval : undefined);
  if ('error' in dispatch) {
    return c.html(
      <AppLayout user={user} active="projects" title="Execution could not be queued">
        <DispatchReview href={`/app/sessions/${found.session.id}`} title={found.session.title} error={dispatch.error.message} />
      </AppLayout>,
      dispatch.error.code === 'NOT_FOUND' ? 404 : dispatch.error.code === 'FORBIDDEN' ? 403 : 409,
    );
  }
  const [project] = found.session.projectId ? await db.select({ slug: projects.slug }).from(projects)
    .where(eq(projects.id, found.session.projectId)) : [];
  if (project && dispatch.job.work_id && found.session.projectId) {
    const [work] = await db.select({ key: workItems.displayKey }).from(workItems)
      .where(and(eq(workItems.id, dispatch.job.work_id), eq(workItems.projectId, found.session.projectId),
        eq(workItems.teamId, found.team.id))).limit(1);
    if (work) return c.redirect(`${workItemHref(found.team.slug, project.slug, work.key)}?execution=${dispatch.job.id}#execution-${dispatch.job.id}`, 303);
  }
  return c.redirect(`${connectionsHref(found.team.slug, project?.slug ?? null)}?execution=${dispatch.job.id}#managed-execution`, 303);
});

sessionsRoutes.post('/app/sessions/:id/handoff/:action', uuidParams('id'), async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const action = c.req.param('action');
  if (
    !z.string().uuid().safeParse(c.req.param('id')).success ||
    (action !== 'cancel' && action !== 'decline')
  )
    return c.notFound();
  const result = await transitionHandoff(
    c.get('db'),
    c.req.param('id'),
    user.id,
    undefined,
    action,
  );
  if ('error' in result) return c.text(result.error!, 409);
  // Answer on the page the button was pressed on, and say what happened: a
  // reload that looks the same as before reads as "it did not work".
  const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  if (form.return_to === 'project' && action === 'cancel') {
    const [home] = await c
      .get('db')
      .select({ team: teams.slug, project: projects.slug })
      .from(debugSessions)
      .innerJoin(teams, eq(teams.id, debugSessions.teamId))
      .innerJoin(projects, eq(projects.id, debugSessions.projectId))
      .where(eq(debugSessions.id, c.req.param('id')))
      .limit(1);
    if (home) {
      return c.redirect(
        `/app/teams/${home.team}/projects/${encodeURIComponent(home.project)}?cancelled=${c.req.param('id')}#assigned-work`,
        303,
      );
    }
  }
  return c.redirect(`/app/sessions/${c.req.param('id')}?handoff=${action === 'cancel' ? 'cancelled' : 'declined'}`, 303);
});

sessionsRoutes.post('/app/sessions/:id/messages', uuidParams('id'), async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const body = await c.req.parseBody();
  if (body.mode === 'work_question') {
    const sessionId = c.req.param('id');
    const question = await postWorkQuestion(db, humanPrincipal(user.id), sessionId, {
      body: body.body, requestId: body.request_id, linkId: body.expected_work_link_id,
    });
    if ('error' in question) {
      if (question.status === 404) return c.notFound();
      return c.html(
        <AppLayout user={user} active="sessions" title="Work question">
          <div class="card card-pad">
            <p>{question.error}</p>
            <a class="btn" href={`/app/sessions/${sessionId}#work-questions`}>Return to the thread</a>
          </div>
        </AppLayout>,
        question.status,
      );
    }
    if (!question.replayed) {
      await notifySessionActivity(db, c.get('env'), { sessionId, teamId: question.teamId,
        actorId: user.id, kind: 'session_reply', at: question.at });
      await track(db, { teamId: question.teamId, projectId: question.projectId,
        userId: user.id, action: 'post_message', detail: 'Asked a Work question' });
    }
    return c.redirect(threadMessageHref(sessionId, question.messageId), 303);
  }
  const found = await sessionForMember(db, c.req.param('id'), user.id);
  if (!found) return c.notFound();
  const content = typeof body.body === 'string' ? body.body.trim().slice(0, 20_000) : '';
  // A browser reply is conversation. `handoff` and `announcement` are what the
  // product writes through its own flows, and a posted one used to turn any open
  // thread into work waiting in every teammate's inbox.
  const kind = isThreadMessageKind(body.kind) ? body.kind : 'note';
  if (content) {
    const posted = await conversationPost(db, {
        sessionId: found.session.id,
        authorId: user.id,
        kind,
        via: 'web',
        body: redactSecrets(content),
      });
    await markRead(db, user.id, found.session.id);
    await notifySessionActivity(db, c.get('env'), {
      sessionId: found.session.id,
      teamId: found.team.id,
      actorId: user.id,
      kind: 'session_reply',
      at: posted[0]!.at,
    });
    notifyTeam(
      c.get('env'),
      found.team,
      `New ${kind} from ${user.username} in "${found.session.title}" (${found.team.slug})`,
    );
    void track(db, {
      teamId: found.team.id,
      projectId: found.session.projectId,
      userId: user.id,
      action: 'post_message',
      detail: `${kind} in "${found.session.title}"`,
    });
  }
  return c.redirect(`/app/sessions/${found.session.id}`);
});

sessionsRoutes.post('/app/sessions/:id/resolve', uuidParams('id'), async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await sessionForMember(db, c.req.param('id'), user.id);
  if (!found) return c.notFound();
  const body = await c.req.parseBody();
  const rootCause =
    typeof body.root_cause === 'string' ? body.root_cause.trim().slice(0, 4000) : '';
  const fix = typeof body.fix === 'string' ? body.fix.trim().slice(0, 4000) : '';
  if (
    !rootCause ||
    !fix ||
    found.session.status === 'resolved' ||
    found.session.kind === 'announcements'
  ) {
    return c.redirect(`/app/sessions/${found.session.id}`);
  }
  const resolution: SessionResolution = {
    rootCause: redactSecrets(rootCause),
    fix: redactSecrets(fix),
    resolvedBy: user.username,
    resolvedAt: new Date().toISOString(),
  };
  await db
    .update(debugSessions)
    .set({ status: 'resolved', resolution, resolvedAt: new Date() })
    .where(eq(debugSessions.id, found.session.id));
  const posted = await db
    .insert(messages)
    .values({
      sessionId: found.session.id,
      authorId: user.id,
      kind: 'resolution',
      via: 'web',
      body: `Root cause: ${resolution.rootCause}\n\nFix: ${resolution.fix}`,
    })
    .returning({ at: messages.createdAt });
  await markRead(db, user.id, found.session.id);
  await notifySessionActivity(db, c.get('env'), {
    sessionId: found.session.id,
    teamId: found.team.id,
    actorId: user.id,
    kind: 'session_resolved',
    at: posted[0]!.at,
  });
  notifyTeam(
    c.get('env'),
    found.team,
    `Resolved in ${found.team.slug}: "${found.session.title}" — by ${user.username}`,
  );
  void track(db, {
    teamId: found.team.id,
    projectId: found.session.projectId,
    userId: user.id,
    action: 'resolve_session',
    detail: found.session.title,
  });
  return c.redirect(`/app/sessions/${found.session.id}`);
});
