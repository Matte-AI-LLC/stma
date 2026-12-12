import type { Child } from 'hono/jsx';
import type {
  parseAdminUserQuery, parseAdminWorkspaceQuery, readAdminUsers, readAdminWorkspaces,
} from '../lib/adminDirectory';
import { PLANS } from '../lib/entitlements';
import { timeAgo } from '../lib/format';

type UserQuery = ReturnType<typeof parseAdminUserQuery>;
type WorkspaceQuery = ReturnType<typeof parseAdminWorkspaceQuery>;
type UserDirectory = Awaited<ReturnType<typeof readAdminUsers>>;
type WorkspaceDirectory = Awaited<ReturnType<typeof readAdminWorkspaces>>;
const plans = Object.keys(PLANS);
const grid = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:18px';

const Metric = ({ label, value, note }: { label: string; value: number; note: string }) => (
  <div class="card card-pad"><div class="small muted">{label}</div><div style="font-size:28px;font-weight:650;line-height:1.5">{value.toLocaleString('en-US')}</div><div class="small muted">{note}</div></div>
);
const Field = ({ label, children }: { label: string; children: Child }) => (
  <label class="field" style="margin:0;min-width:145px;flex:1"><span>{label}</span>{children}</label>
);
const Choice = ({ name, value, choices }: { name: string; value: string | number; choices: [string, string][] }) => (
  <select class="in" name={name}>{choices.map(([id, label]) => <option value={id} selected={String(value) === id}>{label}</option>)}</select>
);
const Window = ({ value }: { value: number }) => <Field label="Usage window"><Choice name="window" value={value} choices={[["7", "Last 7 days"], ["30", "Last 30 days"], ["90", "Last 90 days"]]} /></Field>;
const Plan = ({ value }: { value: string }) => <Field label="Workspace plan"><Choice name="plan" value={value} choices={[["", "Any plan"], ...plans.map((id): [string, string] => [id, id])]} /></Field>;

/** Null means unrecorded, not proof that this account has never signed in. */
export const AdminTimestamp = ({ value }: { value: Date | null }) => value
  ? <time datetime={value.toISOString()} title={value.toISOString()}>{timeAgo(value)}<div class="small muted">{value.toISOString().slice(0, 16).replace('T', ' ')} UTC</div></time>
  : <span class="muted">Not recorded</span>;

export const AdminPrivacyNote = () => (
  <p class="small muted" style="margin:12px 0 18px">Account and usage metadata only. Work content, repository identities, messages and prompts are excluded. Activity counts cover retained records, including agent actions attributed to an account; they are not time worked, token spend or completed tasks.</p>
);

const Pager = ({ base, query, data }: { base: string; query: UserQuery | WorkspaceQuery; data: { page: number; pageCount: number; pageSize: number; matching: number; total: number } }) => {
  const href = (page: number) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== '') params.set(key, String(value));
    params.set('page', String(page));
    return `${base}?${params}`;
  };
  const first = data.matching === 0 ? 0 : (data.page - 1) * data.pageSize + 1;
  const last = Math.min(data.page * data.pageSize, data.matching);
  return <nav class="pager" aria-label="Directory pages" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
    <span class="pager-note">{first}–{last} of {data.matching} matching · {data.total} total · Page {data.page} of {data.pageCount}</span>
    {data.page > 1 ? <a class="btn btn-sm" rel="prev" href={href(data.page - 1)}>Previous</a> : null}
    {data.page < data.pageCount ? <a class="btn btn-sm" rel="next" href={href(data.page + 1)}>Next</a> : null}
  </nav>;
};

export const AdminUsersDirectory = ({ query, data }: { query: UserQuery; data: UserDirectory }) => (
  <>
    <div style={grid}>
      <Metric label="Accounts" value={data.total} note="Across the instance" />
      <Metric label="Signed in recently" value={data.overview.recent} note={`Successful browser sign-in · ${query.window}d`} />
      <Metric label="Verified email" value={data.overview.verified} note="Account verification, not marketing consent" />
      <Metric label="No recorded sign-in" value={data.overview.never} note="Includes accounts predating tracking" />
    </div>
    <form class="card card-pad" method="get" action="/admin/users" style="margin-bottom:14px">
      <div class="row" style="gap:12px;align-items:flex-end;flex-wrap:wrap">
        <label class="field" style="margin:0;min-width:240px;flex:2"><span>Search users</span><input class="in" type="search" name="q" maxlength={100} value={query.q} placeholder="Username, email or workspace" /></label>
        <Plan value={query.plan} />
        <Field label="Account type"><Choice name="kind" value={query.kind} choices={[["", "All accounts"], ["ordinary", "Ordinary"], ["review", "Review access"], ["test", "Test account"]]} /></Field>
        <Field label="Email status"><Choice name="verified" value={query.verified} choices={[["", "Any status"], ["yes", "Verified"], ["no", "Unverified / no email"]]} /></Field>
        <Field label="Last sign-in"><Choice name="signin" value={query.signin} choices={[["", "Any time"], ["recent", "Within usage window"], ["inactive", "Before usage window"], ["never", "Not recorded"]]} /></Field>
        <Field label="Membership"><Choice name="membership" value={query.membership} choices={[["", "Any"], ["has", "Has workspace"], ["none", "No workspace"]]} /></Field>
        <Field label="Authentication"><Choice name="auth" value={query.auth} choices={[["", "Any"], ["password", "Password"], ["github", "GitHub"], ["admin", "Admin"], ["test", "Test account"], ["blocked", "No password / GitHub"]]} /></Field>
        <Window value={query.window} />
        <Field label="Sort by"><Choice name="sort" value={query.sort} choices={[["joined", "Newest accounts"], ["signin", "Latest sign-in"], ["activity", "Latest activity"], ["workspaces", "Most memberships"]]} /></Field>
        <button class="btn btn-primary" type="submit">Filter</button><a class="btn" href="/admin/users">Clear</a>
      </div>
    </form>
    <AdminPrivacyNote />
    <div class="card scroll-x">
      {data.rows.length === 0 ? <div class="empty"><h2>No matching users</h2><p>Clear or change the filters above.</p></div> : <table class="tbl">
        <thead><tr><th>User</th><th>Email</th><th>Workspace memberships</th><th>Account / auth</th><th>Last sign-in</th><th>Usage · {query.window}d</th><th></th></tr></thead>
        <tbody>{data.rows.map((u) => <tr data-user-row={u.username}>
          <td class="name"><a href={`/admin/users/${u.id}`}>{u.username}</a><div class="small muted">{u.displayName ?? ''}</div></td>
          <td><div>{u.email ?? '—'}</div><span class={`pill ${u.emailVerifiedAt ? 'pill-active' : 'pill-member'}`}>{u.emailVerifiedAt ? 'verified' : 'unverified'}</span></td>
          <td>{u.workspaces.length === 0 ? <span class="muted">No memberships</span> : <div class="col" style="gap:6px">{u.workspaces.map((w) => <a class={`pill ${w.effectivePlan === 'free' ? 'pill-member' : 'pill-active'}`} href={`/admin/teams/${w.teamId}`} title={`${w.teamSlug} · base plan ${w.teamPlan}`}>{w.teamName} · {w.role} · {w.effectivePlan}</a>)}{u.workspaceCount > u.workspaces.length ? <a class="small" href={`/admin/users/${u.id}`}>+{u.workspaceCount - u.workspaces.length} more</a> : null}</div>}</td>
          <td><div class="row" style="gap:6px;flex-wrap:wrap">{u.isAdmin ? <span class="pill pill-owner">admin</span> : null}{u.kind !== 'ordinary' ? <span class="pill pill-open">{u.kind === 'test' ? 'test account' : 'review access'}</span> : null}{u.hasPassword ? <span class="pill pill-member">password</span> : null}{u.hasGithub ? <span class="pill pill-member">github</span> : null}</div></td>
          <td><AdminTimestamp value={u.lastSignedInAt} /></td>
          <td><strong>{u.eventCount}</strong> events<div class="small muted">{u.activeBrowserSessions} unexpired browser sessions</div></td>
          <td><a class="btn btn-sm" href={`/admin/users/${u.id}`}>Manage</a></td>
        </tr>)}</tbody>
      </table>}
      <Pager base="/admin/users" query={query} data={data} />
    </div>
  </>
);

export const AdminWorkspacesDirectory = ({ query, data }: { query: WorkspaceQuery; data: WorkspaceDirectory }) => (
  <>
    <div style={grid}>
      <Metric label="Workspaces" value={data.total} note="Across the instance" />
      <Metric label="With recent activity" value={data.overview.withActivity} note={`Retained events · ${query.window}d`} />
      <Metric label="Complimentary plans" value={data.overview.activeGrants} note="Operator grants in effect" />
      <Metric label="Matching workspaces" value={data.matching} note="Current filters" />
    </div>
    <form class="card card-pad" method="get" action="/admin/teams" style="margin-bottom:14px">
      <div class="row" style="gap:12px;align-items:flex-end;flex-wrap:wrap">
        <label class="field" style="margin:0;min-width:240px;flex:2"><span>Search workspaces</span><input class="in" type="search" name="q" maxlength={100} value={query.q} placeholder="Name or slug" /></label>
        <Plan value={query.plan} />
        <Field label="Complimentary plan"><Choice name="grant" value={query.grant} choices={[["", "Any"], ["active", "Active grant"], ["none", "No active grant"]]} /></Field>
        <Window value={query.window} />
        <Field label="Sort by"><Choice name="sort" value={query.sort} choices={[["created", "Newest workspaces"], ["activity", "Latest activity"], ["members", "Most members"]]} /></Field>
        <button class="btn btn-primary" type="submit">Filter</button><a class="btn" href="/admin/teams">Clear</a>
      </div>
    </form>
    <p class="small muted">The plan filter uses the active complimentary plan when present, otherwise the base plan. Beta, self-host and evaluation entitlements can differ. Changing a base plan records an operator change; it does not create a subscription or charge a card.</p>
    <AdminPrivacyNote />
    <div class="card scroll-x">
      {data.rows.length === 0 ? <div class="empty"><h2>{data.total ? 'No matching workspaces' : 'No workspaces yet'}</h2><p>Clear or change the filters above.</p></div> : <table class="tbl">
        <thead><tr><th>Workspace</th><th>Plan</th><th>Members</th><th>Projects / connections</th><th>Usage · {query.window}d</th><th>Last activity</th><th>Change base plan</th></tr></thead>
        <tbody>{data.rows.map((w) => <tr data-workspace-row={w.slug}>
          <td><div class="name"><a href={`/admin/teams/${w.id}`}>{w.name}</a></div><div class="small mono muted">{w.slug}</div></td>
          <td><span class={`pill ${w.effectivePlan === 'free' ? 'pill-member' : 'pill-active'}`}>{w.effectivePlan}</span>{w.hasActiveGrant ? <div class="small muted" data-grant={w.slug}>given {w.effectivePlan} · {w.grantEndsAt ? `expires ${w.grantEndsAt.toISOString().slice(0, 10)} UTC` : 'no end date'}<br />base {w.basePlan}</div> : null}</td>
          <td>{w.memberCount}</td><td>{w.projectCount} projects<div class="small muted">{w.installationCount} recorded scoped installations</div></td>
          <td><strong>{w.eventCount}</strong> events<div class="small muted">{w.openSessions} open conversations</div></td>
          <td><AdminTimestamp value={w.lastActivityAt} /></td>
          <td><form class="inline m0" method="post" action={`/admin/teams/${w.id}/plan`} data-confirm={`Change the base plan for ${w.name}? Limits and retention may change. A higher complimentary plan still takes priority. This does not change a Stripe subscription.`} style="gap:6px;flex-wrap:wrap">
            <select class="in" name="plan" aria-label={`Base plan for ${w.name}`} style="height:32px;font-size:12px">{plans.map((id) => <option value={id} selected={w.basePlan === id}>{id}</option>)}</select><button class="btn btn-sm" type="submit">Save</button>
          </form><a class="small" href={`/admin/teams/${w.id}#plan-grant`}>Manage complimentary plan</a></td>
        </tr>)}</tbody>
      </table>}
      <Pager base="/admin/teams" query={query} data={data} />
    </div>
  </>
);
