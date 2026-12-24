import { Hono } from 'hono';
import { loginRedirect } from '../auth/session';
import { memberByUsername, projectForTeam, teamForUser } from '../domain/access';
import { connectionEvidence, filters as evidenceFilters } from '../domain/connectionEvidence';
import { getAccess } from '../domain/accessManagement';
import {
  agentRoster,
  rosterByPerson,
  runsForPerson,
  workForPerson,
  type RosterEntry,
} from '../domain/roster';
import { WORK_STATE_LABEL, describeWork, runNamedFor } from '../domain/connectionState';
import { historyRetentionNote } from '../lib/cleanup';
import { grantedOrOwnPlan } from '../lib/planGrants';
import { fmtDate, timeAgo } from '../lib/format';
import { pageWindow, slicePage } from '../lib/pagination';
import { connectionsHref, personSessionsHref } from '../lib/scope';
import type { AppEnv } from '../types';
import { PageHead, teamTrail } from '../ui/Console';
import { WorkSteps } from '../ui/ConnectionStatus';
import { AppLayout } from '../ui/Layout';
import { runHref } from './runs';
import { Pager } from '../ui/Pager';
import { noActivityFilters, readActivity } from './activity';
import { readSessions } from './sessions';
import { reportedUsage, usageFor } from '../domain/usageReadout';
import { UsageCard } from '../ui/UsageCard';

/**
 * Agents, where a person looks for them.
 *
 * Three pages over one reader (`domain/roster.ts`). Inside a project: the agents
 * that can work there, what each is doing, and the way to connect another one,
 * which is the project's own Agent connections page, so connecting never leaves
 * the project ("Connect agent" used to land in personal settings with no way
 * back, the owner, 2026-09-20; a copy of the connect form lived here until one
 * page took over connecting, 2026-09-27). In the workspace: the same rows
 * grouped by person, because the question there is who did what with which
 * agent. And one person at a time, because a name in that list was a link to a
 * filtered log and nothing else. None of them writes anything, and none
 * re-derives a fact another page owns: a run's detail is the agent map's
 * inspector, a thread is its own page, the log is Activity.
 */
export const rosterRoutes = new Hono<AppEnv>();

/** How a run ended, in a reader's words: `stale` is what the sweep calls a run that stopped reporting. */
const ENDED: Record<string, string> = { completed: 'finished', failed: 'failed', stale: 'stopped reporting' };
/** The thread title carries the kind as a prefix; beside an agent the kind is already plain. */
const workTitle = (title: string) => title.replace(/^(Assignment|Handoff):\s*/i, '');


/** A person's page shows a slice of the trail and links to the page that owns it. */
const TRAIL_SHOWN = 20;
/** Same rule for their threads: a window, and a link to the list that owns it. */
const SESSIONS_SHOWN = 10;

const Row = ({
  entry,
  team,
  here,
  showOwner,
  runNamed,
}: {
  entry: RosterEntry;
  team: string;
  /** The project this page is inside, when it is inside one. */
  here?: { id: string; slug: string };
  showOwner: boolean;
  /** When a run was named for each session's work: what ties an agent's run to it. */
  runNamed: Map<string, Date>;
}) => {
  const { agent, live, last } = entry;
  const scoped = (run: string, project?: { slug: string } | null) =>
    `/app/agents?run=${run}&team=${encodeURIComponent(team)}${project ? `&project=${encodeURIComponent(project.slug)}` : ''}`;
  const elsewhere = Boolean(live && here && live.project?.id !== here.id);
  return (
    <tr>
      <td>
        <div class="name">{agent.name}</div>
        <div class="small muted">
          {showOwner ? (
            <>
              <a href={`/app/teams/${team}/people/${encodeURIComponent(agent.owner)}`}>{agent.owner}</a>
              {' · '}
            </>
          ) : (
            ''
          )}
          {agent.device ?? 'no device label'} · {agent.client}
          {agent.role ? ` · ${agent.role}` : ''}
        </div>
      </td>
      <td>
        {entry.reach === 'project' ? (
          <span class="pill pill-active" title="Its credential is bound to one project and can work nowhere else.">
            {here && entry.boundProject?.id === here.id ? 'this project' : (entry.boundProject?.name ?? 'one project')}
          </span>
        ) : (
          <span class="pill pill-muted" title="Its credential reaches every project of this workspace.">
            workspace-wide
          </span>
        )}
      </td>
      <td>
        {live ? (
          <>
            <a href={scoped(live.runId, live.project)}>{live.name ?? 'untitled run'}</a>
            <div class="small muted">
              {elsewhere ? `in ${live.project?.name ?? 'another project'} · ` : ''}
              {live.status}
              {live.branch ? ` · ${live.branch}` : ''}
              {live.holding > 0 ? ` · holding ${live.holding}` : ''} · {timeAgo(live.lastHeartbeatAt)}
            </div>
          </>
        ) : (
          <span
            class="muted"
            title="STMA has no live run from this agent. It cannot see whether the client is open."
          >
            no run reported
          </span>
        )}
      </td>
      <td>
        {entry.work.length === 0 ? (
          <span class="muted">none</span>
        ) : (
          entry.work.slice(0, 3).map((work, index) => (
            <div>
              <a href={`/app/sessions/${work.sessionId}`}>{workTitle(work.title)}</a>{' '}
              <span class="small muted">{WORK_STATE_LABEL[work.state] ?? work.state}</span>
              {index === 0 ? (
                <WorkSteps
                  work={describeWork({
                    handoff: {
                      kind: work.kind,
                      state: work.state,
                      createdAt: work.createdAt,
                      acceptedAt: work.acceptedAt,
                      resumedAt: work.resumedAt,
                      completedAt: work.completedAt,
                      updatedAt: work.updatedAt,
                    },
                    runNamedAt: runNamed.get(work.sessionId) ?? null,
                    agentRun: live ? { status: live.status, lastHeartbeatAt: live.lastHeartbeatAt } : null,
                    hookWillAnnounce: undefined,
                  })}
                />
              ) : null}
            </div>
          ))
        )}
        {entry.work.length > 3 ? <div class="small muted">+{entry.work.length - 3} more</div> : null}
      </td>
      <td>
        {last ? (
          <>
            <a href={runHref(team, last.runId)}>{last.name ?? 'untitled run'}</a>
            <div class="small muted">
              {!here && last.project ? `${last.project.name} · ` : ''}
              {ENDED[last.status] ?? last.status} {timeAgo(last.endedAt ?? new Date())}
            </div>
          </>
        ) : (
          <span class="muted">nothing yet</span>
        )}
      </td>
      <td class="mono" title="The last request or run heartbeat this agent's credential made. It does not show that the client is open.">
        {timeAgo(entry.lastContactAt) ?? 'never recorded'}
      </td>
    </tr>
  );
};

const Head = ({ project }: { project: boolean }) => (
  <thead>
    <tr>
      <th>Agent</th>
      <th>Reach</th>
      <th>Now</th>
      <th>Work given to it</th>
      <th>{project ? 'Last finished here' : 'Last finished'}</th>
      <th title="The last authenticated request or run heartbeat from this agent. Not proof that its client is open.">
        Last contact
      </th>
    </tr>
  </thead>
);

/**
 * A project's agents. Connecting another one is the project's Agent connections
 * page: the same page as the workspace's, inside this project, so the command it
 * issues is for this project and the way back leads here.
 */
rosterRoutes.get('/app/teams/:slug/projects/:project/agents', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const access = await teamForUser(db, user.id, c.req.param('slug'));
  if (!access) return c.notFound();
  const { team } = access;
  const project = await projectForTeam(db, team.id, decodeURIComponent(c.req.param('project')));
  if (!project) return c.notFound();
  const entries = await agentRoster(db, team.id, { projectId: project.id });
  const runNamed = await runNamedFor(db, entries.flatMap((entry) => entry.work.map((w) => w.sessionId)));
  const working = entries.filter((entry) => entry.live && entry.live.project?.id === project.id).length;
  const inScope = `?team=${encodeURIComponent(team.slug)}&project=${encodeURIComponent(project.slug)}`;
  const home = `/app/teams/${team.slug}/projects/${encodeURIComponent(project.slug)}`;
  const connect = connectionsHref(team.slug, project.slug);
  return c.html(
    <AppLayout
      user={user}
      active="agents"
      title={`Agents · ${project.name}`}
      bleed
      head={
        <PageHead
          trail={teamTrail(
            team,
            { label: 'Projects', href: `/app/teams/${team.slug}/projects` },
            { label: project.name, href: home },
            { label: 'Agents' },
          )}
          title="Agents"
          sub={`The agents that can work in ${project.name}: what each is doing now, the work given to it, and what it last finished here.`}
          actions={
            <>
              <a class="btn btn-sm" href={`/app/agents${inScope}`}>
                Live map
              </a>
              <a class="btn btn-sm" href={`${home}#assigned-work`}>
                Assign work
              </a>
              <a class="btn btn-sm btn-primary" href={connect}>
                Connect agent
              </a>
            </>
          }
        />
      }
      keysNote={`${entries.length} agent${entries.length === 1 ? '' : 's'} can work here · ${working} working now`}
    >
      {entries.length === 0 ? (
        <div class="empty">
          <h2>No agent can work here yet</h2>
          <p>
            Connect one from the checkout of this project: it takes one command in that folder's
            terminal, and the agent appears here as soon as its client confirms.
          </p>
          <p class="m0">
            <a class="btn btn-primary" href={connect}>
              Connect agent
            </a>
          </p>
        </div>
      ) : (
        <div class="card scroll-x" style="margin:16px">
          <table class="tbl">
            <Head project />
            <tbody>
              {entries.map((entry) => (
                <Row entry={entry} team={team.slug} here={project} showOwner runNamed={runNamed} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </AppLayout>,
  );
});

rosterRoutes.get('/app/teams/:slug/agents', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const access = await teamForUser(db, user.id, c.req.param('slug'));
  if (!access) return c.notFound();
  const { team } = access;
  const entries = await agentRoster(db, team.id);
  const runNamed = await runNamedFor(db, entries.flatMap((entry) => entry.work.map((w) => w.sessionId)));
  const people = rosterByPerson(entries);
  const working = entries.filter((entry) => entry.live).length;
  const usage = await reportedUsage(db, team.id);
  return c.html(
    <AppLayout
      user={user}
      active="people"
      title={`People and agents · ${team.name}`}
      bleed
      head={
        <PageHead
          trail={teamTrail(team, { label: 'People and agents' })}
          title="People and agents"
          sub="Who has which agent, where it can work, what it is doing now and what it last finished. A person's name opens everything they and their agents did."
          actions={
            <>
              {/* The page somebody opens to add a person, so the way to do it
                  starts here even though the invitations live on Members. */}
              {access.role === 'owner' ? (
                <a class="btn btn-sm" href={`/app/teams/${team.slug}?tab=people#invites`}>
                  Invite people
                </a>
              ) : null}
              <a class="btn btn-sm" href={`/app/agents?team=${encodeURIComponent(team.slug)}`}>
                Agent map
              </a>
              <a class="btn btn-sm btn-primary" href={connectionsHref(team.slug)}>
                Connect agent
              </a>
            </>
          }
        />
      }
      keysNote={`${people.length} ${people.length === 1 ? 'person' : 'people'} · ${entries.length} agents · ${working} working now`}
    >
      {people.length === 0 ? (
        <div class="empty">
          <h2>No agents in this workspace yet</h2>
          <p>
            An agent appears here once somebody connects one. Connecting takes one command in a
            checkout's terminal.
          </p>
          <p class="m0">
            <a class="btn btn-primary" href={connectionsHref(team.slug)}>
              Connect agent
            </a>
          </p>
        </div>
      ) : (
        people.map((person) => (
          <div class="card scroll-x" style="margin:16px">
            <div class="card-head">
              <div>
                <div class="card-title">
                  <a href={`/app/teams/${team.slug}/people/${encodeURIComponent(person.owner)}`}>
                    {person.owner}
                  </a>
                </div>
                <div class="card-note">
                  {person.entries.length} agent{person.entries.length === 1 ? '' : 's'} ·{' '}
                  {person.entries.filter((entry) => entry.live).length} working now
                </div>
              </div>
              <a class="btn btn-sm" href={`/app/teams/${team.slug}/people/${encodeURIComponent(person.owner)}`}>
                Everything {person.owner} did
              </a>
            </div>
            <table class="tbl">
              <Head project={false} />
              <tbody>
                {person.entries.map((entry) => (
                  <Row entry={entry} team={team.slug} showOwner={false} runNamed={runNamed} />
                ))}
              </tbody>
            </table>
          </div>
        ))
      )}
      {entries.length > 0 ? <UsageCard agents={entries.map((entry) => entry.agent)} usage={usage} showOwner /> : null}
    </AppLayout>,
  );
});

/**
 * One person, in this workspace.
 *
 * Until now the answer to "what has this person been doing" was Activity with
 * `?actor=`, which is a log and says nothing about their agents, their runs or
 * the work they dispatched. This page puts the four beside each other and owns
 * none of them: the agents come from `agentRoster`, the runs and the work from
 * the readers next to it, and the trail from the reader Activity itself uses, so
 * this page and the pages it links to cannot tell different stories.
 *
 * Any member may read it about any other member. That is the same boundary the
 * team directory and the agent map already draw, and narrowing it here would
 * leave People and agents listing rows nobody could open.
 */
rosterRoutes.get('/app/teams/:slug/people/:username', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const access = await teamForUser(db, user.id, c.req.param('slug'));
  if (!access) return c.notFound();
  const { team } = access;
  const username = decodeURIComponent(c.req.param('username'));
  // Not a member of this workspace, or no such account: the same 404, because a
  // console that distinguishes them answers "does this person exist" to anybody
  // holding a workspace slug. `memberByUsername` is shared with the sessions
  // list's `?person=` filter, so the page and the list it links to cannot start
  // disagreeing about who is a member here.
  const person = await memberByUsername(db, team.id, username);
  if (!person) return c.notFound();

  const home = `/app/teams/${team.slug}/people/${encodeURIComponent(person.username)}`;
  const entries = (await agentRoster(db, team.id)).filter((entry) => entry.agent.ownerId === person.id);
  const runNamed = await runNamedFor(db, entries.flatMap((entry) => entry.work.map((w) => w.sessionId)));
  const runs = await runsForPerson(db, team.id, person.id);
  const usage = usageFor(await reportedUsage(db, team.id), entries.map((entry) => entry.agent.installationId));
  const work = await workForPerson(
    db,
    team.id,
    person.id,
    entries.map((entry) => entry.agent.installationId),
  );
  const win = pageWindow(c.req.query('page'), TRAIL_SHOWN);
  // The rule the sweep applies, which follows an operator's grant while it lasts.
  const retentionPlan = await grantedOrOwnPlan(db, team);
  const trail = slicePage(
    await readActivity(db, team.id, undefined, { ...noActivityFilters(), actor: person.username }, win),
    win,
  );
  // The threads, read through the Sessions list's own reader under the Sessions
  // list's own filter, so this card and the page it links to are the same rows
  // — the reason the filter went on Sessions first rather than a second query
  // here. Open ones, because that is the tab `?person=` lands on.
  const threadWindow = pageWindow('1', SESSIONS_SHOWN);
  const threads = slicePage(
    await readSessions(db, { teamIds: [team.id], teamId: team.id, personId: person.id }, { status: 'open' }, threadWindow),
    threadWindow,
  );
  const activityHref = `/app/teams/${team.slug}/activity?actor=${encodeURIComponent(person.username)}`;
  const sessionsHref = personSessionsHref(team.slug, null, person.username);
  const live = entries.filter((entry) => entry.live).length;
  // Their access, read through the same reader as get_access: an owner sees
  // anybody's, a member only their own, and nobody else gets the card.
  const accessGraph =
    access.role === 'owner' || person.id === user.id
      ? await getAccess(
          db,
          { userId: user.id, label: user.username, channel: 'browser' },
          access.role === 'owner'
            ? { view: 'managed', scope: { kind: 'workspace', id: team.id }, subject: { kind: 'human', id: person.id }, limit: 100 }
            : { view: 'self', scope: { kind: 'workspace', id: team.id }, limit: 100 },
        )
      : null;

  const evidence = accessGraph && accessGraph.status !== 'error' ? await connectionEvidence(db, team.id, user.id, person.id, {
    project: c.req.query('connectionProject'), status: c.req.query('connectionState'), page: c.req.query('connectionPage'),
  }) : undefined;
  return c.html(
    <AppLayout
      user={user}
      active="people"
      title={`${person.username} · ${team.name}`}
      bleed
      head={
        <PageHead
          trail={teamTrail(
            team,
            { label: 'People and agents', href: `/app/teams/${team.slug}/agents` },
            { label: person.username },
          )}
          title={person.username}
          sub={`${person.role} in ${team.name} since ${fmtDate(person.joinedAt)}. Their agents, their runs, the work they sent and were given, and their trail.`}
          actions={
            <>
              <a class="btn btn-sm" href={`/app/teams/${team.slug}/agents`}>
                Everyone here
              </a>
              <a class="btn btn-sm" href={`/app/agents?team=${encodeURIComponent(team.slug)}`}>
                Agent map
              </a>
            </>
          }
        />
      }
      keysNote={`${entries.length} agent${entries.length === 1 ? '' : 's'} · ${live} working now · ${runs.filter((run) => run.live).length} live runs`}
    >
      <div class="card scroll-x" style="margin:16px">
        <div class="card-head">
          <div>
            <div class="card-title">Agents</div>
            <div class="card-note">
              What {person.username} has connected in {team.name}, and what each one is doing.
            </div>
          </div>
          <a class="btn btn-sm" href={`/app/teams/${team.slug}/agents`}>
            People and agents
          </a>
        </div>
        {entries.length === 0 ? (
          <div class="card-pad muted small">
            No agent of theirs is connected here. An agent appears once its client confirms the
            connection.
          </div>
        ) : (
          <table class="tbl">
            <Head project={false} />
            <tbody>
              {entries.map((entry) => (
                <Row entry={entry} team={team.slug} showOwner={false} runNamed={runNamed} />
              ))}
            </tbody>
          </table>
        )}
      </div>

      {entries.length > 0 ? <UsageCard agents={entries.map((entry) => entry.agent)} usage={usage} showOwner={false} /> : null}

      {evidence && <ConnectionEvidence data={evidence} home={home} username={person.username}/>}
      {accessGraph ? <PersonAccess graph={accessGraph} person={person.username} team={team.name} owner={access.role === 'owner'} /> : null}
      <div class="card scroll-x" style="margin:16px">
        <div class="card-head">
          <div>
            <div class="card-title">Runs</div>
            <div class="card-note">
              Live first, then the newest that ended. The map owns a run's scope, collisions and
              evidence.
            </div>
          </div>
          <a class="btn btn-sm" href={`/app/agents?team=${encodeURIComponent(team.slug)}`}>
            Agent map
          </a>
        </div>
        {runs.length === 0 ? (
          <div class="card-pad muted small">
            Nothing has run here under this name. A run starts when one of their agents calls{' '}
            <code>start_run</code>.
          </div>
        ) : (
          <table class="tbl">
            <thead>
              <tr>
                <th>Run</th>
                <th>Agent</th>
                <th>Project</th>
                <th>Branch</th>
                <th>State</th>
                <th>When</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr style={run.live ? '' : 'color:var(--mut-2)'}>
                  <td class="name">
                    {/* A live run is on the map; an ended one keeps its evidence on its run page. */}
                    <a
                      href={
                        run.live
                          ? `/app/agents?run=${run.runId}&team=${encodeURIComponent(team.slug)}${run.project ? `&project=${encodeURIComponent(run.project.slug)}` : ''}`
                          : runHref(team.slug, run.runId)
                      }
                    >
                      {run.name ?? 'untitled run'}
                    </a>
                  </td>
                  <td class="mono muted">{run.agent ?? '—'}</td>
                  <td class="muted">{run.project?.name ?? '—'}</td>
                  <td class="mono muted">{run.branch ?? '—'}</td>
                  <td>
                    <span class={`pill ${run.live ? 'pill-active' : 'pill-muted'}`}>
                      {run.live ? run.status : (ENDED[run.status] ?? run.status)}
                    </span>
                  </td>
                  <td class="muted">
                    {run.live
                      ? `heartbeat ${timeAgo(run.lastHeartbeatAt)}`
                      : `ended ${timeAgo(run.endedAt ?? run.lastHeartbeatAt)}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div class="card scroll-x" style="margin:16px">
        <div class="card-head">
          <div>
            {/* Dispatched, not Work: since Native Work the rail's Work is the
                workspace's work items, and this card and its link are the
                assignment and handoff ledger. */}
            <div class="card-title">Dispatched work</div>
            <div class="card-note">
              Assignments and handoffs {person.username} sent, or that were given to them and their
              agents. Completion is an agent's report.
            </div>
          </div>
          <a class="btn btn-sm" href={`/app/handoffs?team=${encodeURIComponent(team.slug)}`}>
            All dispatched
          </a>
        </div>
        {work.length === 0 ? (
          <div class="card-pad muted small">
            Nothing dispatched to or by them here. Assign work names one agent; only that agent can
            accept it.
          </div>
        ) : (
          <table class="tbl">
            <thead>
              <tr>
                <th>Task</th>
                <th>Direction</th>
                <th>Project</th>
                <th>State</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {work.map((item) => (
                <tr>
                  <td class="name">
                    <a href={`/app/sessions/${item.sessionId}`}>{workTitle(item.title)}</a>
                  </td>
                  <td class="small muted">
                    {item.side === 'sent'
                      ? `${item.kind === 'assignment' ? 'assigned to' : 'handed to'} ${item.agent ?? 'the team'}`
                      : `given to ${item.agent ?? 'them'}`}
                  </td>
                  <td class="muted">{item.project ?? 'Workspace'}</td>
                  <td>
                    <span
                      class={`pill ${['completed', 'cancelled', 'declined'].includes(item.state) ? 'pill-muted' : 'pill-active'}`}
                    >
                      {WORK_STATE_LABEL[item.state] ?? item.state}
                    </span>
                  </td>
                  <td class="muted">{timeAgo(item.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div class="card scroll-x" style="margin:16px">
        <div class="card-head">
          <div>
            <div class="card-title">Conversations</div>
            <div class="card-note">
              Open threads {person.username} opened or wrote in — their agents write under their
              account, so that counts too. The same filter Conversations applies, read through the same
              query, so this slice and the full list there are the same rows. Assignments and
              handoffs are work, not conversation, and are in the card above.
            </div>
          </div>
          <a class="btn btn-sm" href={sessionsHref}>
            Open in Conversations
          </a>
        </div>
        {threads.items.length === 0 ? (
          <div class="card-pad muted small">
            Nothing they opened or wrote in is open here. Resolved threads stay searchable under{' '}
            <a href={`${sessionsHref}&status=resolved`}>the same filter</a>.
          </div>
        ) : (
          <table class="tbl">
            <thead>
              <tr>
                <th>Thread</th>
                <th>Their part</th>
                <th>Project</th>
                <th>Started</th>
              </tr>
            </thead>
            <tbody>
              {threads.items.map(({ s, projectName }) => (
                <tr>
                  <td class="name">
                    <a href={`/app/sessions/${s.id}`}>{s.title}</a>
                  </td>
                  {/* The definition, visible on the row rather than only in the
                      note above it: this is the whole of what the filter asks. */}
                  <td class="small muted">{s.openedBy === person.id ? 'opened it' : 'wrote in it'}</td>
                  <td class="muted">{projectName ?? 'Workspace'}</td>
                  <td class="muted">{timeAgo(s.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {threads.hasMore ? (
          <div class="card-pad muted small">
            Showing the newest {SESSIONS_SHOWN}; older ones are on{' '}
            <a href={sessionsHref}>Conversations</a>.
          </div>
        ) : null}
      </div>

      <div class="card scroll-x" style="margin:16px">
        <div class="card-head">
          <div>
            <div class="card-title">Trail</div>
            <div class="card-note">
              The workspace log under the same <code>actor</code> filter Activity applies, so this
              slice and the full log there are the same rows. Activity owns the other filters, the
              export and the retention.
            </div>
          </div>
          <a class="btn btn-sm" href={activityHref}>
            Open in Activity
          </a>
        </div>
        {trail.items.length === 0 ? (
          <div class="card-pad muted small">Nothing logged under this name in this workspace.</div>
        ) : (
          <table class="tbl">
            <thead>
              <tr>
                <th>When</th>
                <th>Agent</th>
                <th>Action</th>
                <th>Project</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              {trail.items.map((row) => (
                <tr>
                  <td class="muted" style="white-space:nowrap">
                    {timeAgo(row.a.createdAt)}
                  </td>
                  <td class="mono">{row.tokenName ?? '—'}</td>
                  <td>
                    <span class="pill pill-member">{row.a.action}</span>
                  </td>
                  <td class="muted">{row.projectName ?? '—'}</td>
                  <td class="muted">{row.a.detail ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <Pager
          path={home}
          window={win}
          page={trail}
          noun="events"
          note={`· ${historyRetentionNote(c.get('env'), retentionPlan)}`}
        />
      </div>
    </AppLayout>,
  );
});

/**
 * A person's access in this workspace, read-only (2026-12-05): their role,
 * their connections here and the restricted Knowledge records they may read,
 * with why. It is the graph `get_access` returns; changes are made on the
 * record's Knowledge page, the People tab, Agent connections, or by an
 * owner's agent with preview_access_change.
 */
function PersonAccess(props: { graph: Awaited<ReturnType<typeof getAccess>>; person: string; team: string; owner: boolean }) {
  const { graph } = props;
  if (graph.status === 'error') {
    return (
      <div class="card" style="margin:16px">
        <div class="card-head"><div><div class="card-title">Access</div><div class="card-note">{graph.message}</div></div></div>
      </div>
    );
  }
  const role = graph.edges.find((edge) => edge.relation === 'member_of')?.role ?? null;
  const connections = graph.nodes.filter((node) => node.ref.kind === 'installation');
  const areas = graph.nodes.filter((node) => node.ref.kind === 'area');
  const why = (areaId: string) =>
    graph.edges
      .filter((edge) => edge.relation === 'permission' && edge.target.id === areaId)
      .map((edge) => (edge.origin === 'role' ? 'workspace owner' : edge.origin === 'direct' ? 'given read access' : edge.origin));
  return (
    <div class="card scroll-x" style="margin:16px">
      <div class="card-head">
        <div>
          <div class="card-title">Access</div>
          <div class="card-note">
            {role ? `${role === 'owner' ? 'Owner' : 'Member'} of ${props.team}. ` : ''}
            Restricted Knowledge {props.person} may read, and the connections their agents use here. Read only: a restricted record's readers
            change on its Knowledge page{props.owner ? ', or through an owner’s agent allowed to manage access' : ''}.
          </div>
        </div>
      </div>
      <table class="tbl">
        <tr>
          <th>Restricted record</th>
          <th>Why</th>
        </tr>
        {areas.length === 0 ? (
          <tr>
            <td class="muted small" colspan={2}>No restricted record. Unrestricted records reach them through their audience.</td>
          </tr>
        ) : (
          areas.map((area) => (
            <tr>
              <td class="name">{area.label}</td>
              <td class="muted small">{why(area.ref.id).join(', ')}</td>
            </tr>
          ))
        )}
      </table>
      <div class="card-pad small muted">
        {connections.length
          ? `Connections reaching ${props.team}: ${connections.map((node) => node.label).join('; ')}.`
          : `No connection of theirs reaches ${props.team}.`}
        {graph.truncated ? ' More than this page shows; an owner’s agent can page through get_access.' : ''}
      </div>
    </div>
  );
}

function ConnectionEvidence({ data, home, username }: {
  data: NonNullable<Awaited<ReturnType<typeof connectionEvidence>>>; home: string; username: string;
}) {
  const date = (value: Date | null) => value ? <time datetime={value.toISOString()} title={value.toISOString()}>{timeAgo(value)}</time> : 'Unknown';
  const link = (page: number) => home + '?' + new URLSearchParams({
    connectionState: data.status, connectionProject: data.project?.slug ?? '', connectionPage: String(page),
  }) + '#connection-evidence';
  return <details id="connection-evidence" class="card fold-card" style="margin:16px"
    open={!!data.project || data.status !== 'all' || data.page > 1}>
    <summary class="card-head"><div><div class="card-title">Connection access and use</div>
      <div class="card-note">@{username} · Grants, authenticated activity and client reports</div></div></summary>
    <div class="card-pad">
      <form method="get" action={home + '#connection-evidence'} class="row" style="flex-wrap:wrap;align-items:end">
        <label class="field">Project<select name="connectionProject"><option value="">All projects</option>
          {data.list.map(p => <option value={p.slug} selected={p.id === data.project?.id}>{p.name}</option>)}</select></label>
        <label class="field">Connection status<select name="connectionState">
          {evidenceFilters.map(f => <option value={f} selected={f === data.status}>{f[0]!.toUpperCase() + f.slice(1)}</option>)}
        </select></label>
        <button class="btn" type="submit">Filter</button>
        <a class="btn" href={home + '#connection-evidence'}>Clear</a>
      </form>
      <p class="small muted">Grants describe the connection's scope. Project and role checks still apply.
        Last authentication covers the whole credential and stays private for personal connections.
        Actions reflect retained STMA records. Tool results are optional client reports from the past seven days.
        Unknown means there is no matching observation.</p>
      {data.rows.length ? <div class="scroll-x"><table class="tbl">
        <thead><tr><th>Agent and device</th><th>Grant</th><th>STMA activity</th><th>Reported tool result</th></tr></thead>
        <tbody>{data.rows.map(row => <tr>
          <td><b>{row.name}</b> · <code>{row.ref}</code><br/>{row.client}<br/>
            <span class="muted">{row.device ?? 'Device unknown'}</span></td>
          <td><b>{row.state}</b> · {row.mode}<br/>{row.grant}
            {row.access && <><br/>Access management consent</>}
            {row.execution && <><br/>Execution · {row.execution}</>}
            <div class="muted small">Issued {fmtDate(row.created)}<br/>{row.revoked ? <>Revoked {date(row.revoked)}</> :
              row.expires ? <>Expires {row.expires.toISOString()}</> : 'No scheduled expiry'}</div></td>
          <td>Last authentication · {date(row.authenticated)}<br/>
            {row.observed ? <><b>{row.observed.action}</b> · {row.observed.project}<br/>{date(row.observed.date)}</> :
              <span class="muted">Last action · Unknown</span>}</td>
          <td>{row.result ? <><b>{row.result.tool ?? 'Unknown'} · {row.result.outcome ?? 'Unknown'}</b><br/>{row.result.label}
            <div class="muted small">Reported {date(row.result.reported)}<br/>Received {date(row.result.received)}</div></> :
            <span class="muted">Unknown</span>}</td>
        </tr>)}</tbody>
      </table></div> : <p class="muted">No matching agent connections.</p>}
      <div class="row">{data.page > 1 && <a href={link(data.page - 1)}>Previous connections</a>}
        {data.more && <a href={link(data.page + 1)}>More connections</a>}</div>
    </div>
  </details>;
}
