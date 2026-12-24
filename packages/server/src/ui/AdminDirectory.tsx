import type { Child } from 'hono/jsx';
import { userDirectoryParams } from '../lib/adminDirectory';
import { countryName, countryOptions } from '../lib/countries';
import { labelNames } from '../lib/accountTestLabels';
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
  <p class="small muted" style="margin:12px 0 18px">Account and usage metadata only. Work content, repository identities, messages and prompts are excluded. Activity counts cover retained records, including agent actions attributed to an account. Event counts do not measure time worked, spend or completed tasks.</p>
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

const accountGroups: [UserQuery['tests'], string][] = [
  ['', 'All accounts'], ['exclude', 'Hide tests'], ['only', 'Tests only'],
];
const testGroups: [string, string][] = [
  ['only', 'All tests'], ['isolated', 'Isolated accounts'], ['qa', 'QA'], ['demo', 'Demo'], ['automation', 'Automation'],
];

export const AdminUsersDirectory = ({ query, data, children }: { query: UserQuery; data: UserDirectory; children: Child }) => {
  const { stats, geography, matching, total } = data;
  const params = userDirectoryParams(query, { page: data.page });
  const link = (change: Partial<UserQuery>) => '/admin/users' + userDirectoryParams(query, { page: 1, ...change });
  const advanced = [query.state === 'current' ? '' : query.state, query.verified, query.signin, query.membership, query.auth, query.joined, query.connection, query.engagement, query.kind].filter(Boolean).length;
  const showAdvanced = Boolean(query.state !== 'current' || query.signin || query.auth || query.kind || query.sort !== 'joined'
    || query.joined === 'before' || query.verified === 'yes' || query.membership === 'has'
    || query.connection === 'has' || query.engagement === 'active');
  const testGroup = query.tests !== '' && query.tests !== 'exclude';
  const countries = new Map(geography.map(({ code, n }) => [code, n]));
  const countryCount = (code: string | null) => countries.has(code) ? ` (${countries.get(code)})` : '';
  // Keep the chosen country visible even when other filters leave it with no accounts.
  const codes = [...countries.keys()].filter((code): code is string => code !== null);
  const leading = codes.slice(0, 4);
  if (query.country && query.country !== 'unknown' && !leading.includes(query.country)) leading.push(query.country);
  const remaining = codes.slice(4).filter(code => code !== query.country);
  const countryLink = (code: string | null) => {
    const key = code ?? 'unknown';
    const active = query.country === key;
    return <a href={link({ country: active ? '' : key })} aria-current={active ? 'true' : undefined}>
      {countryName(code)} <b>{countries.get(code) ?? 0}</b>
    </a>;
  };
  const quick: [keyof UserQuery, string, string][] = [
    ['joined', 'recent', 'New signups'], ['verified', 'no', 'Unverified'], ['membership', 'none', 'No workspace'],
    ['connection', 'none', 'No agent'], ['engagement', 'quiet', 'No recent activity'],
  ];
  return <section class="account-directory" aria-label="User directory">
    <div class="directory-tools">
    <nav class="account-segment" aria-label="Test accounts">
      {accountGroups.map(([tests, label]) =>
        <a href={link({ tests })} aria-current={(query.tests === tests || tests === 'only' && testGroup) ? 'page' : undefined}>{label}</a>)}
      <span class="group-total">{data.overview.test} tests across {total} accounts</span>
    </nav>
    {children}
    </div>
    <form class="card directory-filters" method="get" action="/admin/users">
      <label class="directory-filter-toggle">
        <input type="checkbox" checked={Boolean(showAdvanced || testGroup || query.country || query.plan || query.q || query.window !== 30)} />
        <span>Show search and filters</span>
      </label>
      <div class="filter-primary">
        <label class="field"><span>Search users</span><input class="in" type="search" name="q" maxlength={100} value={query.q} placeholder="Name, email or workspace" /></label>
        <label class="field"><span>Country or region</span>
          <select class="in" name="country">
            <option value="">All countries</option>
            <option value="unknown" selected={query.country === 'unknown'}>Unknown{countryCount(null)}</option>
            {countryOptions.map(([code, label]) =>
              <option value={code} selected={query.country === code}>{label}{countryCount(code)}</option>)}
          </select>
        </label>
        <Plan value={query.plan} />
        <Window value={query.window} />
        <div class="filter-actions"><button class="btn btn-primary" type="submit">Apply</button><a href="/admin/users" class="btn">Clear</a></div>
      </div>
      <div class="filter-quick">
        {testGroup ? <select class="in" name="tests" aria-label="Test category">
          {testGroups.map(([value, label]) => <option value={value} selected={value === query.tests}>{label}</option>)}
        </select> : <input type="hidden" name="tests" value={query.tests} />}
        {quick.map(([key, value, label]) => {
          const on = query[key] === value;
          return <a href={link({ [key]: on ? '' : value })} aria-current={on ? 'true' : undefined}>{label}{on ? ' ×' : ''}</a>;
        })}
      </div>
      <details open={showAdvanced}>
        <summary>More filters and sorting{advanced ? ` · ${advanced} active` : ''}</summary>
        <div class="filter-grid">
          <Field label="Joined"><Choice name="joined" value={query.joined} choices={[['', 'Any time'], ['recent', 'Within usage window'], ['before', 'Before usage window']]} /></Field>
          <Field label="Email status"><Choice name="verified" value={query.verified} choices={[['', 'Any status'], ['yes', 'Verified'], ['no', 'Unverified / no email']]} /></Field>
          <Field label="Membership"><Choice name="membership" value={query.membership} choices={[['', 'Any'], ['has', 'Has workspace'], ['none', 'No workspace']]} /></Field>
          <Field label="Agent installation"><Choice name="connection" value={query.connection} choices={[['', 'Any'], ['has', 'Has linked credentials'], ['none', 'No linked credentials']]} /></Field>
          <Field label="Last sign-in"><Choice name="signin" value={query.signin} choices={[['', 'Any time'], ['recent', 'Within usage window'], ['inactive', 'Before usage window'], ['never', 'Not recorded']]} /></Field>
          <Field label="Recorded activity"><Choice name="engagement" value={query.engagement} choices={[['', 'Any'], ['active', 'Within usage window'], ['quiet', 'None in window']]} /></Field>
          <Field label="Account status"><Choice name="state" value={query.state} choices={[['current', 'Current accounts'], ['deleted', 'Deleted accounts'], ['all', 'Include deleted']]} /></Field>
          <Field label="Access type"><Choice name="kind" value={query.kind} choices={[['', 'Any access'], ['ordinary', 'Ordinary'], ['review', 'Review access'], ['test', 'Isolated test']]} /></Field>
          <Field label="Authentication"><Choice name="auth" value={query.auth} choices={[['', 'Any'], ['password', 'Password'], ['github', 'GitHub'], ['admin', 'Admin'], ['test', 'Isolated test'], ['blocked', 'No password / GitHub']]} /></Field>
          <Field label="Sort by"><Choice name="sort" value={query.sort} choices={[['joined', 'Newest accounts'], ['signin', 'Latest sign-in'], ['activity', 'Latest activity'], ['workspaces', 'Most memberships']]} /></Field>
        </div>
        <button type="submit" class="btn btn-sm">Apply filters</button>
      </details>
    </form>
    <div class="directory-stats">
      <div><span>Matching accounts</span><strong>{matching}</strong>{' '}of {total}</div>
      <div><span>New · {query.window}d</span><strong>{stats.joined}</strong></div>
      <div><span>Signed in · {query.window}d</span><strong>{stats.recent}</strong></div>
      <div><span>Verified email</span><strong>{stats.verified}</strong></div>
      <div><span>Test accounts</span><strong>{stats.tests}</strong></div>
    </div>
    {geography.length || query.country ? <nav class="directory-regions" aria-label="Filter by country">
      <span>By country</span>
      {query.country ? <a href={link({ country: '' })}>All countries <b>{geography.reduce((sum, row) => sum + row.n, 0)}</b></a> : null}
      {leading.map(countryLink)}
      {remaining.length === 1 ? countryLink(remaining[0]!) : null}
      {countries.has(null) || query.country === 'unknown' ? countryLink(null) : null}
      {remaining.length > 1 ? <details>
        <summary>{remaining.length} more countries · {remaining.reduce((sum, code) => sum + (countries.get(code) ?? 0), 0)} accounts</summary>
        <div>{remaining.map(countryLink)}</div>
      </details> : null}
    </nav> : null}
    <div class="card directory-results">
      {data.rows.length === 0 ? <div class="empty"><h2>No matching users</h2><p><a href="/admin/users">Clear all filters</a> or try another search.</p></div> : <table class="tbl">
        <thead><tr><th>User</th><th>Country</th><th>Workspace memberships</th><th>Last sign-in</th><th>Usage · {query.window}d</th><th>Account</th></tr></thead>
        <tbody>{data.rows.map((u) => {
          const detail = `/admin/users/${u.id}${params}`;
          return <tr data-user-row={u.username}>
            <td>
              <div class="name"><a href={detail}>{u.username}</a>{u.displayName && u.displayName !== u.username ? <span class="small muted"> · {u.displayName}</span> : null}</div>
              <div class="directory-email">{u.email ?? 'No email'}</div>
              <div class="directory-badges">
                <span class={`pill ${u.emailVerifiedAt ? 'pill-active' : 'pill-member'}`}>{u.emailVerifiedAt ? 'verified' : 'unverified'}</span>
                {u.deleted ? <span class="pill pill-member">Deleted</span> : null}
                {u.isAdmin ? <span class="pill pill-owner">admin</span> : null}
                {u.kind !== 'ordinary' ? <span class="pill pill-open">{u.kind === 'test' ? 'Isolated test' : 'Review access'}</span> : null}
                {u.label ? <span class="pill pill-open">{labelNames[u.label]} test</span> : null}
                {u.hasPassword ? <span>password</span> : null}{u.hasGithub ? <span>github</span> : null}
              </div>
            </td>
            <td data-field="Country"><a href={link({ country: u.country ?? 'unknown' })}>{countryName(u.country)}</a></td>
            <td data-field="Workspaces">{u.workspaces.length === 0 ? <span class="muted">No memberships</span> :
              <div class="directory-memberships">{u.workspaces.map((w) =>
                <a href={`/admin/teams/${w.teamId}`} title={`${w.teamSlug} · base plan ${w.teamPlan}`}>{w.teamName} · {w.role} · {w.effectivePlan}</a>)}
                {u.workspaceCount > u.workspaces.length ? <a class="small" href={detail}>+{u.workspaceCount - u.workspaces.length} more</a> : null}</div>}
            </td>
            <td data-field="Last sign-in"><AdminTimestamp value={u.lastSignedInAt} />
              <div class="small muted">Joined <time datetime={u.createdAt.toISOString()}>{u.createdAt.toISOString().slice(0, 10)}</time></div>
            </td>
            <td data-field={`Usage · ${query.window}d`}>
              <div><strong>{u.eventCount}</strong> {u.eventCount === 1 ? 'event' : 'events'}</div>
              <div class="small muted">{u.activeBrowserSessions} browser {u.activeBrowserSessions === 1 ? 'session' : 'sessions'}</div>
              <div class="small">{u.connected ? 'Agent linked' : 'No agent'}</div>
            </td>
            <td><a class="btn btn-sm" href={detail}>Manage</a>
              {!u.isTest && !u.deleted ? <a class="small" href={detail + '#classification'}>{u.label ? 'Edit label' : 'Mark test'}</a> : null}
            </td>
          </tr>;
        })}</tbody>
      </table>}
      <Pager base="/admin/users" query={query} data={data} />
    </div>
    <p class="small muted">Country is self-reported. Country counts apply all other filters across every page. Select the highlighted country again to clear it. Linked agents have an installation with unrevoked, unexpired credentials and no pending setup. Service accounts are included. Deleted accounts are hidden by default.</p>
    <AdminPrivacyNote />
  </section>;
};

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
