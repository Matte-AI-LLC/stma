import { Hono } from 'hono';
import { loginRedirect } from '../auth/session';
import type { Db } from '../db';
import { projectForTeam, teamForUser } from '../domain/access';
import { calendar, listWorkLog, logDay, logZone } from '../domain/projectWorkLog';
import { timeAgo } from '../lib/format';
import { isCanonicalUuid } from '../lib/ids';
import { pageHref, pageWindow, type PageWindow } from '../lib/pagination';
import { ensureRail } from '../lib/rail';
import { sectionHref } from '../lib/scope';
import type { AppEnv } from '../types';
import { AgentAssist } from '../ui/AgentAssist';
import { PageHead, teamTrail } from '../ui/Console';
import { AppLayout } from '../ui/Layout';
import { CardTitle } from '../ui/SectionInfo';
import { Pager } from '../ui/Pager';
import { runHref } from './runs';

export const projectWorkLogRoutes = new Hono<AppEnv>();
type Entry = Awaited<ReturnType<typeof listWorkLog>>['items'][number];
export const WORK_LOG_PREVIEW_SIZE = 4;

/** Both project Home and Work show the same latest revision of each report. */
export async function projectWorkPreview(db: Db, team: string, project: { id: string; slug: string }, showEmpty = false) {
  const { items } = await listWorkLog(db, project.id, pageWindow(undefined, WORK_LOG_PREVIEW_SIZE));
  if (!items.length && !showEmpty) return null;
  return <WorkLogCard rows={items} href={`${sectionHref(team, project.slug, 'work')}-log`} team={team} />;
}

function Details({ label, items }: { label: string; items: string[] }) {
  if (!items.length) return null;
  return <div style="margin-top:8px">
    <span class="overline">{label}</span>
    <ul class="small" style="margin:4px 0 0;padding-left:18px">
      {items.map(item => <li><bdi>{item}</bdi></li>)}
    </ul>
  </div>;
}

export function WorkLogCard({ rows, href, team, full, history, zone, day, workspace }: {
  rows: (Entry & { project?: { name: string; slug: string } })[];
  href: string; team: string; full?: boolean; history?: boolean; zone?: string; day?: string;
  workspace?: { window: PageWindow; hasMore: boolean };
}) {
  const local = calendar(zone);
  const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: zone ?? 'UTC' });
  const link = (params: Record<string, string>, project?: { slug: string }) =>
    pageHref(project ? `${sectionHref(team, project.slug, 'work')}-log` : href, { time_zone: zone, ...params }, 1);
  return (
    <div class="card" id="work-log">
      <div class="card-head" style="flex-wrap:wrap">
        <div>
          <CardTitle title={history ? 'Revision history' : day ? `Progress on ${day}` : 'Work log'}>{full
            ? 'STMA identifies the agent and owner. The agent reports progress.'
            : workspace ? 'Agent reports across projects. Select a project to see its full log.'
            : 'Recent outcomes and ongoing work reported by your agents.'}</CardTitle>
          {full ? <div class="card-note">Times in {zone}.</div> : null}
        </div>
        <div class="row" style="flex-wrap:wrap">
          {workspace ? <>
            {workspace.window.page > 1 ? <a class="btn btn-sm" href={pageHref(href, {}, workspace.window.page - 1)}>← Newer</a> : null}
            {workspace.hasMore ? <a class="btn btn-sm" href={pageHref(href, {}, workspace.window.page + 1)}>Older →</a> : null}
          </> : <>
            <a class="btn btn-sm" data-log-zone="" href={link({ day: 'today' })}>Today</a>
            <a class="btn btn-sm" data-log-zone="" href={link({})}>All updates</a>
          </>}
        </div>
      </div>
      {rows.length === 0 ? (
        <div class="card-pad muted small">{full || workspace ? 'No updates match this view.' : 'No updates yet. A connected agent can record results without a ticket.'}</div>
      ) : rows.map((row, index) => (
        <>
          {full && !day && (index === 0 || local(row.createdAt) !== local(rows[index - 1]!.createdAt)) ? (
            <div class="card-head">
              <a class="overline" href={link({ day: local(row.createdAt) })}>{local(row.createdAt)}</a>
            </div>
          ) : null}
          <div class="introw" style="align-items:flex-start">
            <div class="who">
              <div class="t"><bdi>{row.summary}</bdi></div>
              <div class="s" style="margin-top:5px">
                {row.project ? <><a data-log-zone="" href={link({}, row.project)}><bdi>{row.project.name}</bdi></a> · </> : null}
                <bdi>{row.category}</bdi> · <bdi>{row.agent}</bdi>
                {' '}<span class="mono" title={row.installationId ?? undefined}>{row.installationId?.slice(0, 8) ?? 'removed'}</span>
                {' · '}<bdi>{row.username}</bdi>{row.userId ? '' : ' (account removed)'}
                {' · '}<time datetime={row.createdAt.toISOString()} title={row.createdAt.toISOString()}>
                  {full ? clock.format(row.createdAt) : timeAgo(row.createdAt) ?? 'just now'}
                </time>
              </div>
              <div class="s">
                {row.link ? <a href={row.link} target="_blank" rel="noopener noreferrer nofollow">{new URL(row.link).hostname} ↗ </a> : null}
                {row.runId ? <a href={runHref(team, row.runId)}>Run evidence </a> : null}
                {history ? `Revision ${row.revision}` : row.revision > 1 || (!full && (row.decisions.length || row.outputs.length)) ? (
                  <a data-log-zone="" href={link({ log_id: row.logId }, row.project)}>
                    {row.revision > 1 ? `${row.revision} revisions` : 'View details'}
                  </a>
                ) : null}
              </div>
              {full ? <>
                <Details label="Decisions" items={row.decisions} />
                <Details label="Outputs" items={row.outputs} />
              </> : null}
            </div>
            <span class={row.status === 'completed' ? 'pill pill-active' : 'pill pill-info'}>{row.status === 'completed' ? 'Completed' : 'In progress'}</span>
          </div>
        </>
      ))}
    </div>
  );
}

projectWorkLogRoutes.get('/app/teams/:slug/projects/:project/work-log', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const access = await teamForUser(db, user.id, c.req.param('slug'));
  if (!access) return c.notFound();
  const { team } = access;
  const project = await projectForTeam(db, team.id, c.req.param('project'));
  if (!project) return c.notFound();
  const root = `/app/teams/${team.slug}/projects/${encodeURIComponent(project.slug)}`;
  const href = root + '/work-log';
  const w = pageWindow(c.req.query('page'), 30);
  const log_id = c.req.query('log_id');
  if (log_id && !isCanonicalUuid(log_id)) return c.notFound();
  const status = c.req.query('status');
  const time_zone = c.req.query('time_zone') || 'UTC';
  const selected = c.req.query('day');
  if (!logZone.safeParse(time_zone).success || (selected && !logDay.safeParse(selected).success)) {
    return c.text('Invalid date or time zone.', 400);
  }
  const day = selected === 'today' ? calendar(time_zone)(new Date()) : selected;
  const filters = {
    log_id, day, time_zone,
    status: status === 'completed' || status === 'in_progress' ? status : undefined,
    category: c.req.query('category')?.trim().slice(0, 48),
    username: c.req.query('username')?.trim().slice(0, 200),
    agent: c.req.query('agent')?.trim().slice(0, 200),
  } as const;
  const page = await listWorkLog(db, project.id, w, filters);
  await ensureRail(db, user, team.slug, project.slug);
  return c.html(
    <AppLayout user={user} active="work" title={`Work log · ${project.name}`}
      head={<PageHead trail={teamTrail(team, { label: project.name, href: root }, { label: 'Work', href: sectionHref(team.slug, project.slug, 'work') }, { label: 'Work log' })}
        title="Project work log" help="Find what the team delivered, what it decided and what remains in progress. Completion is separate from review."
        actions={<a class="btn btn-sm" href={sectionHref(team.slug, project.slug, 'activity')}>Project activity</a>} />}>
      <div class="col">
        {!log_id ? <form method="get" action={href} class="card card-pad activity-filters">
          <input type="hidden" name="time_zone" value={time_zone} />
          <label>Date<input type="date" name="day" value={day} /></label>
          <label>Status<select name="status">
            <option value="">Any status</option>
            <option value="in_progress" selected={status === 'in_progress'}>In progress</option>
            <option value="completed" selected={status === 'completed'}>Completed</option>
          </select></label>
          <label>Category<input name="category" value={filters.category} placeholder="Design" /></label>
          <label>Owner<input name="username" value={filters.username} placeholder="Account handle" /></label>
          <label>Agent<input name="agent" value={filters.agent} placeholder="Agent handle" /></label>
          <div class="activity-filter-actions">
            <button class="btn btn-sm btn-primary" type="submit">Filter</button>
            <a class="btn btn-sm" href={pageHref(href, { time_zone }, 1)}>Clear</a>
          </div>
        </form> : null}
        <WorkLogCard href={href} team={team.slug} rows={page.items} full history={Boolean(log_id)} zone={time_zone} day={day} />
        <Pager path={href} query={filters} window={w} page={page} noun={log_id ? 'revisions' : 'updates'} />
        <AgentAssist lead="Ask the agent doing the work to keep this project up to date."
          prompt={`In STMA team ${team.slug}, project ${project.slug}, record meaningful outcomes as we work. Include actual decisions, outputs and a category. Use finish_run with outcome and explicit run_id when closing a run, or log_project_work for work without a run. Check list_project_work_log before creating duplicates. Update your own entry with log_id and expected_revision. Keep credentials and private details out.`}
          tools={['log_project_work', 'list_project_work_log', 'finish_run']} who="Only the original agent connection can update its report." />
      </div>
    </AppLayout>,
  );
});
