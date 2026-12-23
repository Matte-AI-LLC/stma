import type { Context } from 'hono';
import { loginRedirect } from '../auth/session';
import { projectForTeam, teamForUser } from '../domain/access';
import { responseSettings, responseUsage, setResponsePolicy, type ResponsePolicy } from '../domain/responsePolicy';
import { usdAmount } from '../domain/budgets';
import { sectionHref } from '../lib/scope';
import { authorizeSecurity } from '../lib/securityHooks';
import { track } from '../lib/track';
import type { AppEnv } from '../types';

export async function saveResponses(c: Context<AppEnv>) {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const team = await teamForUser(db, user.id, c.req.param('slug')!);
  if (!team) return c.notFound();
  const project = await projectForTeam(db, team.team.id, c.req.param('project')!);
  const input = await c.req.parseBody();
  if (!project || project.id !== input.projectId) return c.notFound();
  if (!await setResponsePolicy(db, project, user.id, input))
    return c.text('Review the current permissions, limits and confirmation. Nothing changed.', 409);
  const message = input.operation === 'enable' ? 'Response controls saved' : 'Automatic responses stopped';
  await track(db, { userId: user.id, teamId: project.teamId, projectId: project.id, action: 'response_controls_changed',
    detail: message + (input.subject === 'project' ? ' for the project' : ' for a connection') });
  return c.redirect(sectionHref(team.team.slug, project.slug, 'governance') + '?ok=' + encodeURIComponent(message) + '#response-controls', 303);
}

function Consent({ action, projectId, subject, label, row }: {
  action: string; projectId: string; subject: string; label: string; row?: ResponsePolicy;
}) {
  const hidden = <>
    <input type="hidden" name="projectId" value={projectId} />
    <input type="hidden" name="subject" value={subject} />
    <input type="hidden" name="revision" value={row?.revision ?? 'new'} />
  </>;
  return <div class="card card-pad">
    <div class="row" style="justify-content:space-between;flex-wrap:wrap">
      <b>{label}</b>
      {row?.enabled ? <form method="post" action={action}>{hidden}
        <button class="btn btn-sm" name="operation" value="disable">Turn off</button></form> : null}
    </div>
    <p class="small muted">{row?.enabled
      ? [row.questions && 'Answers', row.workContext && 'Work', row.knowledgeContext && 'Knowledge', row.reviews && 'Reviews', row.environment && 'Runtime reports',
        row.perHour + ' per hour', row.perDay + ' per day', row.dailyCents ? usdAmount(row.dailyCents) + ' reserved per day' : 'No USD limit'].filter(Boolean).join(' · ')
      : 'Off'}</p>
    <details>
      <summary class="small">{row?.enabled ? 'Edit limits' : 'Set permissions'}</summary>
      <form method="post" action={action} class="response-options">
        {hidden}
        <label class="checkrow"><input type="checkbox" name="questions" value="yes" checked={row?.questions}/>
          <span><span class="checkrow-label">Answer questions</span>
            <span class="checkrow-note">A separate model session receives the question text.</span></span></label>
        <label class="checkrow"><input type="checkbox" name="workContext" value="yes" checked={row?.workContext}/>
          <span><span class="checkrow-label">Use Work for answers</span>
            <span class="checkrow-note">Allow matching excerpts from current project reports and card titles and states.</span></span></label>
        <label class="checkrow"><input type="checkbox" name="knowledgeContext" value="yes" checked={row?.knowledgeContext}/>
          <span><span class="checkrow-label">Use Knowledge for answers</span>
            <span class="checkrow-note">Allow current, unrestricted publications addressed to this project.</span></span></label>
        <label class="checkrow"><input type="checkbox" name="reviews" value="yes" checked={row?.reviews}/>
          <span><span class="checkrow-label">Review deliveries</span>
            <span class="checkrow-note">A model receives the criteria and approved file changes at the exact commit.</span></span></label>
        <label class="checkrow"><input type="checkbox" name="environment" value="yes" checked={row?.environment}/>
          <span><span class="checkrow-label">Share runtime details</span>
            <span class="checkrow-note">Platform, architecture and Node version only. No model call.</span></span></label>
        <div class="response-limits">
          <label class="field">Calls per hour<input class="in" name="perHour" required type="number" min="1" max="100" value={row?.perHour ?? 3} /></label>
          <label class="field">Calls per 24 hours<input class="in" name="perDay" required type="number" min="1" max="500" value={row?.perDay ?? 10} /></label>
        </div>
        <label class="field">Spending control
          <select class="in" name="mode">
            <option value="cost" selected={row?.dailyCents !== null}>Reserve a USD budget</option>
            <option value="calls" selected={row?.dailyCents === null}>Limit call count only</option>
          </select>
        </label>
        <div class="response-limits">
          <label class="field">US cents per call<input class="in" type="number" name="attemptCents" min="1" max="100000" value={row?.attemptCents ?? 25} /></label>
          <label class="field">US cents per 24h<input class="in" type="number" name="dailyCents" min="1" max="100000" value={row?.dailyCents ?? 100} /></label>
        </div>
        <p class="small muted m0">Claude Code uses an estimated cap. The provider determines billing.
          Codex requires call count only for both permissions. That option has no USD cap.</p>
        <label class="checkrow"><input type="checkbox" name="confirm" value="yes" required/>
          <span>I authorize the selected actions and any provider charges for questions or reviews.</span></label>
        <div><button class="btn btn-primary" name="operation" value="enable">Save and enable</button></div>
      </form>
    </details>
  </div>;
}

export async function responsePanel(c: Context<AppEnv>, project: { id: string; teamId: string; slug: string }, team: string,
  userId: string, owner: boolean) {
  const db = c.get('db');
  const action = sectionHref(team, project.slug, 'governance') + '/responses';
  const { devices, rows } = await responseSettings(db, project, userId);
  const policy = rows.get('project');
  const usage = await responseUsage(db, project.id);
  const sources = policy?.enabled && policy.questions
    ? [policy.workContext && 'Work', policy.knowledgeContext && 'Knowledge'].filter(Boolean).join(' and ') : '';
  return <details id="response-controls" class="card fold-card">
    <summary class="card-head">
      <div><div class="card-title">Automatic responses</div>
        <div class="card-note">{policy?.enabled ? 'Project enabled' : 'Project off'} · {devices.filter(d => rows.get(d.id)?.enabled).length} of your connections enabled</div>
      </div>
    </summary>
    <div class="card-pad" style="display:grid;grid-template-columns:minmax(0,1fr);gap:16px">
      <p class="small m0">Notifications work without enabling a model. Automated responses require matching project and connection
        permissions plus a running local bridge. Only new requests are eligible. The stricter limits apply.</p>
      <p class="small m0">To share excerpts with the model provider, select Answer questions and the same sources in both places.
        Start the local bridge with <code>--questions --question-context</code>. Answers are visible in the shared project thread.
        {' '}<b>{sources ? 'Project allows ' + sources + '.' : 'Project excerpts are off.'}</b></p>
      <div><b>Last 24 hours</b><p class="small muted m0">{usage.day} starts · {usdAmount(usage.reserved)} counted against limits · {usage.unknown} unpriced ·
        {' '}{usage.measured === null ? 'No cost reported' : usdAmount(usage.measured) + ' reported'} · {usage.tokens === null ? 'No token count' : usage.tokens + ' tokens reported'}</p></div>
      {owner && !(await authorizeSecurity(db, 'project_plan', { team_id: project.teamId }))
        ? <Consent action={action} label="Project permissions" projectId={project.id} subject="project" row={policy}/> : null}
      {devices.map(d => <Consent action={action} projectId={project.id} subject={d.id}
        label={d.name + ' · ' + (d.device ?? d.client) + ' · ' + d.id.slice(0, 8)} row={rows.get(d.id)}/>)}
      {devices.length ? <p class="small muted m0">Start with <code>stma bridge</code> for notifications.
        Enable a runtime explicitly on your machine to handle requests.</p> : <p class="small">Connect a project-scoped agent to choose its permissions.</p>}
    </div>
  </details>;
}
