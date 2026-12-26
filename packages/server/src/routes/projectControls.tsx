import { CardTitle } from '../ui/SectionInfo';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { loginRedirect } from '../auth/session';
import { projectBudgets, teams } from '../db/schema';
import { projectForTeam, teamForUser } from '../domain/access';
import { describeThresholds, projectBudget, projectUsage, usdAmount } from '../domain/budgets';
import { lockExecutionWorkspace } from '../domain/execution';
import { decideImprovement, improvements } from '../domain/improvements';
import { effectiveLimits, type PlanLimits } from '../lib/entitlements';
import { sectionHref } from '../lib/scope';
import { authorizeSecurity, criticalAudit } from '../lib/securityHooks';
import { track } from '../lib/track';
import type { AppEnv } from '../types';
import { workItemHref } from '../ui/WorkPages';
import { runHref } from './runs';

const fields = [
  ['runCents', 'USD per run'], ['runTokens', 'Tokens per run'],
  ['agentCents', 'USD per agent · 7 days'], ['agentTokens', 'Tokens per agent · 7 days'],
] as const;

// A per-run limit above the largest accepted update_run report can never fire.
const fieldMaximum = (key: typeof fields[number][0]) =>
  key === 'runCents' ? 100_000 : key === 'agentCents' ? 10_000_000 : 1_000_000_000;

function parseLimits(form: Record<string, unknown>) {
  const limits = { runCents: null, runTokens: null, agentCents: null, agentTokens: null } as Record<typeof fields[number][0], number | null>;
  for (const [key, label] of fields) {
    const raw = form[key];
    if (typeof raw !== 'string') return { error: 'Review all four thresholds before saving.' };
    if (!raw.trim()) continue;
    const usd = key.endsWith('Cents');
    const pattern = usd ? /^\d+(?:\.\d{1,2})?$/ : /^\d+$/;
    const value = usd ? Math.round(Number(raw) * 100) : Number(raw);
    if (!pattern.test(raw.trim()) || !Number.isSafeInteger(value) || value <= 0 || Number(raw) > fieldMaximum(key)) {
      const max = fieldMaximum(key).toLocaleString('en-US');
      return { error: label + ' must be positive, up to ' + (usd ? '$' + max + ' with at most two decimals.' : max + ' whole tokens.') };
    }
    limits[key] = value;
  }
  return { limits };
}

export async function changeProjectControls(c: Context<AppEnv>) {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const slug = c.req.param('slug')!;
  const found = await teamForUser(db, user.id, slug);
  if (!found || found.role !== 'owner') return c.notFound();
  const env = c.get('env');
  const form = await c.req.parseBody();
  const project = await projectForTeam(db, found.team.id, c.req.param('project')!);
  if (!project || form.projectId !== project.id) return c.notFound();
  const action = form.action;
  const result = await db.transaction(async transaction => {
    const tx = transaction as unknown as import('../db').Db;
    await lockExecutionWorkspace(tx, found.team.id);
    await tx.select({ id: teams.id }).from(teams).where(eq(teams.id, found.team.id)).for('update');
    const owner = await teamForUser(tx, user.id, slug);
    const current = await projectForTeam(tx, found.team.id, project.id);
    if (!current || current.id !== project.id || owner?.role !== 'owner' || owner.team.id !== project.teamId ||
        await authorizeSecurity(tx, 'project_plan', { team_id: found.team.id })) {
      return { error: 'Only a current workspace owner can review project controls.' };
    }
    const limits = await effectiveLimits(tx, owner.team, env.hosted);
    if (!limits.governance || limits.readOnly) return { error: 'An active Policy entitlement is required.' };
    if (action === 'budget') {
      const parsed = parseLimits(form);
      if (!parsed.limits) return { error: parsed.error };
      const previous = await projectBudget(tx, project.id);
      if (form.revision !== (previous?.revision ?? 'new')) return { error: 'Budget settings changed. Review the new thresholds before saving.' };
      const approveDispatch = form.approveDispatch === 'yes';
      if (approveDispatch && (!limits.executionControls || limits.fleet !== 'full')) {
        return { error: 'Managed dispatch approval requires execution controls.' };
      }
      if (previous && previous.approveDispatch === approveDispatch && fields.every(([key]) => previous[key] === parsed.limits[key])) {
        return { notice: 'Budget settings unchanged.' };
      }
      const values = { ...parsed.limits, approveDispatch, updatedBy: user.id, revision: randomUUID(), updatedAt: new Date() };
      await tx.insert(projectBudgets).values({ projectId: project.id, ...values })
        .onConflictDoUpdate({ target: projectBudgets.projectId, set: values });
      await criticalAudit(tx, { teamId: project.teamId, actorId: user.id, action: 'project_budget_changed', subjectId: project.id });
      return { notice: 'Project budget settings saved.' };
    }
    if (typeof form.review !== 'string' || (action !== 'knowledge' && action !== 'policy' && action !== 'dismissed')) {
      return { error: 'Select a current suggestion to review.' };
    }
    return decideImprovement(tx, project, user.id, slug, env, form.review, action);
  });
  if (result.notice) {
    await track(db, { teamId: project.teamId, projectId: project.id, userId: user.id,
      action: action === 'budget' ? 'project_budget_reviewed' : 'improvement_reviewed', detail: result.notice });
  }
  const query = result.error ? 'error=' + encodeURIComponent(result.error) : 'ok=' + encodeURIComponent(result.notice!);
  return c.redirect(sectionHref(slug, project.slug, 'governance') + '?' + query + '#project-controls', 303);
}

const valueCell = (amount: number | null, source: string | null, at: Date | null, limit?: number | null, usd = false) =>
  amount == null ? <span class="muted">Unknown</span> : (
    <span class={source === 'measured' && limit && amount >= limit ? 'pill pill-warn' : ''} title={at?.toISOString()}>
      {usd ? usdAmount(amount) : amount.toLocaleString('en-US')} · {source || 'unknown'}
    </span>
  );

export async function renderProjectControls(c: Context<AppEnv>, project: { id: string; teamId: string; slug: string },
  team: string, userId: string, isOwner: boolean, limits: PlanLimits) {
  const db = c.get('db');
  const owner = isOwner && !limits.readOnly && !(await authorizeSecurity(db, 'project_plan', { team_id: project.teamId }));
  const action = sectionHref(team, project.slug, 'governance') + '/controls';
  const { budget, recent, totals } = await projectUsage(db, project.id);
  const items = owner ? await improvements(db, project, userId, team) : [];
  const thresholds = budget && describeThresholds(budget);
  return (
    <details class="card fold-card" id="project-controls">
      <summary class="card-head">
        <div>
          <div class="card-title">Usage thresholds and review suggestions</div>
          <div class="card-note">{thresholds?.length ? thresholds.join(' · ') : 'No usage thresholds set'}
            {budget?.approveDispatch ? ' · Human dispatch approval required' : ''}</div>
        </div>
        {owner ? <span class="fold-count">{items.length}</span> : null}
      </summary>
      <div class="card-pad" style="display:grid;gap:16px;min-width:0">
        <div>
          <CardTitle title="Reported usage">The last ten active or recently updated runs. Seven-day totals include measured reports from runs
            started in this project during that window. A client marks its own measurements. Missing reports and estimates
            stay out of totals.</CardTitle>
          <p class="small muted">Warnings cannot stop an external client or cap its invoice.</p>
          {recent.length ? <div class="scroll-x">
            <table class="tbl">
              <thead><tr><th>Run · Agent</th><th>Run USD</th><th>Run tokens</th><th>Agent USD · 7 days</th><th>Agent tokens · 7 days</th></tr></thead>
              <tbody>{recent.map(row => {
                const sum = totals.find(s => s.agentId === row.seat);
                return (
                  <tr>
                    <td><a href={runHref(team, row.id)}>{row.key || row.id.slice(0, 8)}</a> · {row.name} ({row.owner})</td>
                    <td>{valueCell(row.cents, row.costSource, row.costAt, budget?.runCents, true)}</td>
                    <td>{valueCell(row.tokens, row.tokenSource, row.tokensAt, budget?.runTokens)}
                      {row.usageInput && row.cacheRead !== null ? <div class="muted small">{Math.round(row.cacheRead * 100 / row.usageInput)}% cache reads · {row.usageInput} input tokens</div> : null}
                      {row.loopAlert ? <div class="small">Retry warning · {row.loopAlert.replaceAll('_', ' ')}</div> : null}
                    </td>
                    <td>{valueCell(sum?.cents ?? null, 'measured', null, budget?.agentCents, true)}
                      {sum && sum.costReports !== sum.runs ? <div class="small muted">{sum.costReports} of {sum.runs} runs</div> : null}</td>
                    <td>{valueCell(sum?.tokens ?? null, 'measured', null, budget?.agentTokens)}
                      {sum && sum.tokenReports !== sum.runs ? <div class="small muted">{sum.tokenReports} of {sum.runs} runs</div> : null}</td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div> : <p class="small muted">No runs in this project yet.</p>}
        </div>
        {owner ? (
          <form method="post" action={action} class="authform">
            <input type="hidden" name="projectId" value={project.id} />
            <input type="hidden" name="revision" value={budget?.revision ?? 'new'} />
            <CardTitle title="Usage alerts">
              These thresholds apply to each run and each agent in this project.
            </CardTitle>
            <div class="card-note">Leave a field empty to disable it.</div>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));gap:12px">
              {fields.map(([key, label]) => {
                const value = budget?.[key];
                const usd = key.endsWith('Cents');
                return <div class="field">
                  <label for={'budget-' + key}>{label}</label>
                  <input class="in" type="number" id={'budget-' + key} name={key}
                    min={usd ? '0.01' : '1'} step={usd ? '0.01' : '1'} max={fieldMaximum(key)}
                    value={value == null ? '' : usd ? (value / 100).toFixed(2) : String(value)} placeholder="Off" />
                </div>;
              })}
            </div>
            {(limits.executionControls && limits.fleet === 'full') || budget?.approveDispatch ? (
              <label class="small"><input type="checkbox" name="approveDispatch" value="yes" checked={budget?.approveDispatch} />{' '}
                Require a person to approve every new managed dispatch. Future spend is unknown. Already queued jobs keep their approval.</label>
            ) : null}
            <button type="submit" name="action" value="budget" class="btn btn-sm">Save thresholds</button>
          </form>
        ) : null}
        {owner ? (
          <div>
            <CardTitle title="Review suggestions">Recurring findings from up to 100 returned deliveries (300 criteria) and 50 policy mismatches.
              Two distinct deliveries or runs are required. Nothing is published automatically.</CardTitle>
            {items.length === 0 ? <p class="small muted">No new suggestions.</p> : null}
            {items.map(item => (
              <form class="card card-pad" method="post" action={action} style="margin-top:12px;overflow-wrap:anywhere">
                <input type="hidden" name="projectId" value={project.id} />
                <input type="hidden" name="review" value={item.review} />
                <b>{item.title}</b>
                {item.sources.map(source => (
                  <p class="small muted">
                    <a href={source.work ? workItemHref(team, project.slug, source.work) : runHref(team, source.run!)}>{source.label}</a>
                    {' · '}{source.at.toISOString().slice(0, 10)} · {source.detail}
                  </p>
                ))}
                <div class="overline">Proposed text</div>
                <p>{item.guidance}</p>
                <div class="row" style="flex-wrap:wrap">
                  <button class="btn btn-sm" name="action" value="knowledge">Save Knowledge draft</button>
                  {!item.diagnosisOnly ? <button class="btn btn-sm" name="action" value="policy">Publish as project guidance · v{item.version + 1}</button> : null}
                  <button class="btn btn-sm" name="action" value="dismissed">Dismiss</button>
                </div>
              </form>
            ))}
          </div>
        ) : null}
      </div>
    </details>
  );
}
