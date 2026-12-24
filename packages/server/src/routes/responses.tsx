import type { Context } from 'hono';
import { loginRedirect } from '../auth/session';
import { projectForTeam, teamForUser } from '../domain/access';
import { changeShare, shareOptions } from '../domain/checkpointShares';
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
  const input = await c.req.parseBody({ all: true });
  if (!project || project.id !== input.projectId) return c.notFound();
  const share = input.operation === 'share' || input.operation === 'revoke-share';
  if (!(share ? await changeShare(db, project, user.id, input) : await setResponsePolicy(db, project, user.id, input)))
    return c.text('Review the current permissions, limits and confirmation. Nothing changed.', 409);
  const message = share ? (input.operation === 'share' ? 'Checkpoint shared' : 'Checkpoint sharing stopped') :
    input.operation === 'enable' ? 'Response controls saved' : 'Automatic responses stopped';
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
      ? [row.questions && 'Answers', row.workContext && 'Work', row.knowledgeContext && 'Knowledge', row.checkpointContext && 'Checkpoint sharing', row.reviews && 'Reviews', row.environment && 'Runtime reports',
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
        <label class="checkrow"><input type="checkbox" name="checkpointContext" value="yes" checked={row?.checkpointContext}/>
          <span><span class="checkrow-label">Allow time-limited checkpoint sharing</span>
            <span class="checkrow-note">The connection owner must also approve an exact report and a specific asking agent below.</span></span></label>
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

function CheckpointControls({ action, projectId, data }: { action: string; projectId: string; data: Awaited<ReturnType<typeof shareOptions>> }) {
  return <section class="card card-pad">
    <h3>Timed checkpoint access</h3>
    <p class="small">Choose the agent that may ask. Everyone in the project thread can read the answer.
      The bridge returns the exact summary without a model turn. Use <code>--questions --checkpoint-context</code>.</p>
    {data.current.map(({ share, name }) => <form class="response-options" method="post" action={action}>
      <input type="hidden" name="projectId" value={projectId} />
      <input type="hidden" name="share" value={share.id} />
      <div><b>{name} · {share.sender.slice(0, 8)}</b> · Until {share.expiresAt.toISOString()} at the latest</div>
      <code>@checkpoint {share.runId}</code>
      <div><button class="btn btn-sm" name="operation" value="revoke-share">Revoke access</button></div>
    </form>)}
    {data.choices.map(option => <details>
      <summary>{option.name} · Run {option.runId.slice(0, 8)}</summary>
      <p class="small" style="overflow-wrap:anywhere">{option.text}</p>
      <p class="small muted">Valid until {option.staleAt.toISOString()} at the latest. The next report or a change to the task or access ends this grant.</p>
      <form class="response-options" method="post" action={action}>
        <input type="hidden" name="projectId" value={projectId} />
        <input type="hidden" name="run" value={option.runId} />
        <input type="hidden" name="snapshot" value={option.snapshot} />
        <label>Asking agent<select name="sender" required>
          <option value="">Choose a project connection</option>
          {data.peers.filter(peer => peer.id !== option.target).map(peer => <option value={peer.id}>
            {peer.name} · @{peer.user} · {peer.id.slice(0, 8)}</option>)}
        </select></label>
        <label>Access window<select name="minutes">
          {[5, 15, 30].map(n => <option value={n}>{n} minutes</option>)}
        </select></label>
        <label class="checkrow"><input type="checkbox" name="confirm" value="yes" required/>
          Share this report in the project thread when the selected agent asks.</label>
        <div><button class="btn" name="operation" value="share">Allow checkpoint questions</button></div>
      </form>
    </details>)}
    {!data.choices.length && <p class="muted small">Enable sharing on your connection and record a checkpoint on an active run within the last 30 minutes.</p>}
  </section>;
}

export async function responsePanel(c: Context<AppEnv>, project: { id: string; teamId: string; slug: string }, team: string,
  userId: string, owner: boolean) {
  const db = c.get('db');
  const action = sectionHref(team, project.slug, 'governance') + '/responses';
  const { devices, rows } = await responseSettings(db, project, userId);
  const policy = rows.get('project');
  const sharing = policy?.enabled && policy.questions && policy.checkpointContext
    ? await shareOptions(db, project, userId) : null;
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
      <p class="small m0">For replies without a model key, use <code>stma bridge --respond codex --reviewed-only --questions --question-context</code>.
        Use <code>claude-code</code> for a Claude connection. Only an owner-selected excerpt is returned.
        Add <code>--checkpoint-context</code> for timed shares. Other questions stay available.</p>
      <div><b>Last 24 hours</b><p class="small muted m0">{usage.day} starts · {usdAmount(usage.reserved)} counted against limits · {usage.unknown} unpriced ·
        {' '}{usage.measured === null ? 'No cost reported' : usdAmount(usage.measured) + ' reported'} · {usage.tokens === null ? 'No token count' : usage.tokens + ' tokens reported'}</p></div>
      {owner && !(await authorizeSecurity(db, 'project_plan', { team_id: project.teamId }))
        ? <Consent action={action} label="Project permissions" projectId={project.id} subject="project" row={policy}/> : null}
      {devices.map(d => <Consent action={action} projectId={project.id} subject={d.id}
        label={d.name + ' · ' + (d.device ?? d.client) + ' · ' + d.id.slice(0, 8)} row={rows.get(d.id)}/>)}
      {sharing && <CheckpointControls action={action} projectId={project.id} data={sharing}/>}
      {devices.length ? <p class="small muted m0">Start with <code>stma bridge</code> for notifications.
        Enable a runtime explicitly on your machine to handle requests.</p> : <p class="small">Connect a project-scoped agent to choose its permissions.</p>}
    </div>
  </details>;
}
