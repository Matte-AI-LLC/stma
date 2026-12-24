import { uuidParams } from '../lib/uuidParams';
import { parseCountry } from '../lib/countries';
import { CountryField } from '../ui/CountryField';
import { accountCountry, setAccountCountry } from '../lib/accountCountry';
import { randomUUID } from 'node:crypto';
import { accountDeleted, beforeAccountDeletion, membershipUser } from '../lib/securityHooks';
import { ACTIVE_AGENT_RUN_STATUSES } from '@bridge/shared';
import { and, count, countDistinct, desc, eq, gt, inArray, isNull, lt, max, or, sql } from 'drizzle-orm';
import { mutateWorkspaceMembership } from '../domain/membershipMutation';
import { azureRepositories, githubRepositories, repositoryIdentities } from '../domain/formOptions';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Context } from 'hono';
import type { Db } from '../db';
import {
  activity,
  userCountries,
  inboxPushDevices,
  accountTestLabels,
  authCodes,
  agentEvents,
  agentInstallations,
  agentRuns,
  debugSessions,
  deliveryFlows,
  environmentBaselines,
  invites,
  membershipChanges,
  accessChanges,
  knowledgeReadGrants,
  memberships,
  mfaChallenges,
  policyBundles,
  policyReceipts,
  projects,
  readState,
  recoveryCodes,
  snapshots,
  teams,
  tokens,
  userAuthenticators,
  users,
  webSessions,
  workClaims,
} from '../db/schema';
import { accessCodeRequired } from '../auth/accessCodes';
import {
  currentSessionCreatedAt,
  currentSessionId,
  destroySession,
  invalidateAllSessions,
  invalidateOtherSessions,
  loginRedirect,
  markSessionMfa,
  revokeSession,
  sanitizeNext,
  sessionHandle,
  sessionsFor,
  type BrowserSession,
} from '../auth/session';
import { deleteWorkspaceSessions } from '../lib/sessions';
import { checkUserCode, CODE_TTL_MINUTES, issueAuthCode } from '../auth/codes';
import {
  authenticatorStatus,
  beginEnrollment,
  confirmEnrollment,
  factorLockedMessage,
  regenerateRecoveryCodes,
  removeAuthenticator,
  verifySecondFactor,
  type AuthenticatorStatus,
} from '../auth/secondFactor';
import { FACTOR_KEY_UNAVAILABLE, MALFORMED_FACTOR, WRONG_FACTOR } from '../auth/signIn';
import { qrSvg } from '../auth/totp';
import { AUTH_SECRETS_UNAVAILABLE, authSecretsAvailable } from '../lib/secretStore';
import { AuthenticatorCard, EnrollPage, RecoveryCodesPage } from '../ui/Authenticator';
import { hashPassword, randomCode, randomHex, verifyPassword } from '../lib/crypto';
import {
  DEFAULT_DEVICE,
  devicesByMember,
  lastSnapshotOf,
  type DeviceSummary,
} from '../lib/devices';
import { effectiveLimits, effectivePlanLabel } from '../lib/entitlements';
import { workspaceWorkOverview } from '../lib/workspaceWorkOverview';
import { WorkspaceWorkOverview } from '../ui/WorkspaceWorkOverview';
import { hitCounter } from '../lib/counters';
import { humanMembership } from '../lib/seats';
import type { AppCapabilities } from '../extensions';
import { logLine } from '../lib/log';
import {
  hasNoOwner,
  recordMembershipChange,
  recordMembershipChanges,
} from '../lib/memberships';
import {
  authenticatorLockedEmail,
  authenticatorNoticeEmail,
  emailChangeCodeEmail,
  emailChangedNotice,
  emailVerifyCodeEmail,
  failedSignInsEmail,
  passwordChangeCodeEmail,
  passwordChangedEmail,
  sendMail,
  workspaceInviteEmail,
} from '../lib/mailer';
import {
  LOGIN_FAIL_WINDOW_MS,
  clearLoginFailures,
  lockedMessage,
  loginGate,
  recordLoginFailure,
} from '../auth/attempts';
 import { addressesIn, emailIsFree, isEmail, normalizeEmail } from '../lib/email';
import {
  githubForTeam,
  adoForTeam,
  countIntegrations,
  clickupBindingsForTeam,
  clickupConnectionForTeam,
  clickupForTeam,
  integrationFor,
  jiraForTeam,
  linearForTeam,
  recordClickupCheck,
  removeClickupBinding,
  removeGithubIntegration,
  removeIntegration,
  saveGithubIntegration,
  saveClickupBinding,
  saveIntegration,
  setClickupCommentOnFinish,
  setClickupPaused,
} from '../domain/integrations';
import {
  INVITE_TTL_DAYS,
  LINK_USES,
  MAX_INVITE_ADDRESSES,
  claimInviteMembership,
  createLinkInvite,
  inviteCodeFromNext,
  issueEmailInvites,
  liveInvite,
  memberCapacity,
  type LinkUses,
} from '../domain/invites';
import { adoHealth, adoLocator, describeAdoFailure, parseAdoLocator } from '../lib/azureDevops';
import { checkJiraConnection, describeJiraFailure, normalizeJiraSite } from '../lib/jira';
import { configureLinearHook, linearConnection } from '../domain/linearSync';
import { checkLinearConnection, describeLinearFailure, normalizeLinearTeamKey } from '../lib/linear';
import { AdoTokenHelp, JiraTokenHelp } from '../ui/TokenHelp';
import { listOpenIssues } from '../lib/github';
import {
  clickupAuthorizeUrl,
  exchangeClickupCode,
  getClickupWorkspaces,
  listClickupLists,
  openClickupPending,
  sealClickupPending,
} from '../lib/clickup';
import { isSafeWebhookUrl } from '../lib/notify';
import { notifyJoinRefused, notifyMemberJoined, notifyTeamJoined } from '../lib/notifications';
import { fmtDate, initials, timeAgo } from '../lib/format';
import { REVIEW_ACCOUNT_LOCKED, reviewAccessActive, reviewAccessLastDay } from '../lib/reviewAccess';
import { TEST_ACCOUNT_LOCKED } from '../lib/testAccounts';
import { ensureRail, workspaceCounters } from '../lib/rail';
import { connectionsHref } from '../lib/scope';
import { entryAnchor, parseEntry } from '../lib/entry';
import { TwoWaysIn } from '../ui/TwoWaysIn';
import { slugify } from '../lib/slug';
import { track } from '../lib/track';
import type { Env } from '../env';
import type { AppEnv, User } from '../types';
import { Field, Lead, PageHead, teamTrail, Vr } from '../ui/Console';
import { AppLayout, Head, Logo } from '../ui/Layout';
import { NoScan } from '../ui/Mail';
import { Landing } from '../ui/Landing';
import { siteInfo } from '../ui/Site';
import { Mail } from '../ui/Mail';

export const dashboardRoutes = new Hono<AppEnv>();

dashboardRoutes.use('/app/account/*', async (c, next) => {
  if (c.req.method === 'POST' && c.get('user')?.isTest && /^\/app\/account\/(email|password|delete|security)(?:\/|$)/.test(c.req.path)) {
    return c.redirect(`/app/account?error=${encodeURIComponent(TEST_ACCOUNT_LOCKED)}`);
  }
  await next();
});

const DAY = 24 * 60 * 60 * 1000;

async function teamForMember(db: Db, slug: string, userId: string) {
  const rows = await db
    .select({ team: teams, role: memberships.role })
    .from(teams)
    .innerJoin(memberships, eq(memberships.teamId, teams.id))
    .where(and(eq(teams.slug, slug), membershipUser(userId)))
    .limit(1);
  return rows[0];
}

/**
 * Member ids arrive as path parameters. Comparing a non-uuid against a uuid column
 * is a database error, not an empty result, so shape is checked before querying:
 * "not a member id" and "no such member" are the same 404 to the caller.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function ownerCount(db: Db, teamId: string) {
  const rows = await db
    .select({ n: count() })
    .from(memberships)
    .where(and(eq(memberships.teamId, teamId), eq(memberships.role, 'owner')));
  return rows[0]?.n ?? 0;
}

const Banner = ({ kind, text }: { kind: 'error' | 'success'; text: string }) => (
  <div class={`banner banner-${kind}`}>
    <span class="ic">{kind === 'error' ? '!' : '✓'}</span>
    <span>{text}</span>
    <button class="x" type="button" data-dismiss="t">
      ×
    </button>
  </div>
);

/**
 * Promote a member to owner, or hand ownership back down. Ownership is the only
 * exit from a one-owner team: without it the sole owner can neither leave nor be
 * replaced, and deleting the team is the only way out.
 */
const RoleForm = ({
  teamSlug,
  teamName,
  member,
  memberId,
  to,
  self = false,
}: {
  teamSlug: string;
  teamName: string;
  member: string;
  memberId: string;
  to: 'owner' | 'member';
  /** The viewer stepping down from their own ownership. */
  self?: boolean;
}) => {
  const label = to === 'owner' ? 'Make owner' : self ? 'Step down' : 'Demote';
  const body =
    to === 'owner'
      ? `${member} will be able to invite and remove people, publish policy, change workspace settings and delete the workspace.`
      : self
        ? `You keep access to ${teamName} as a member, but lose owner-only actions. Another owner has to promote you back.`
        : `${member} keeps access to ${teamName} as a member, but loses owner-only actions.`;
  return (
    <form
      class="m0"
      method="post"
      action={`/app/teams/${teamSlug}/members/${memberId}/role`}
      data-confirm={body}
      data-confirm-title={
        to === 'owner' ? `Make ${member} an owner of ${teamName}?` : self ? 'Step down to member?' : `Demote ${member} to member?`
      }
      data-confirm-action={label}
    >
      <input type="hidden" name="role" value={to} />
      <button class="linklike plain" type="submit">
        {label}
      </button>
    </form>
  );
};

const SnapshotCell = ({ last }: { last: Date | null | undefined }) =>
  last ? (
    <span class="with-dot">
      <span class={`dot${Date.now() - last.getTime() < DAY ? '' : ' gray'}`} />
      <span class="muted">{timeAgo(last)}</span>
    </span>
  ) : (
    <span style="color:var(--mut-2)">No snapshot yet</span>
  );

/** Named machines behind a member's snapshots — silent for a single unnamed one. */
const DeviceNames = ({ devices }: { devices: DeviceSummary[] }) =>
  devices.length > 1 || (devices[0] && devices[0].device !== DEFAULT_DEVICE) ? (
    <div class="mono" style="font-size:11px;color:var(--mut-2);margin-top:2px">
      {devices.map((d) => d.device).join(' · ')}
    </div>
  ) : null;


// ---------------------------------------------------------------- invitations

/** `$12`, the way the pricing page prints it. */
const dollars = (cents: number): string => `$${(cents / 100).toLocaleString('en-US')}`;

/**
 * An emailed invitation that was refused, handed back where it was typed.
 *
 * Up to ten addresses is too much typing to lose to one mistake, and the
 * addresses must not travel back through a redirect's query string, which is
 * where this page's other refusals go. `renderPolicyEditor` set the shape: the
 * POST answers with the page itself, 422, every field as typed.
 */
type InviteRefusal = { error: string; emails: string; role: 'owner' | 'member' };

type WaitingInvite = { invite: typeof invites.$inferSelect; creator: string | null };
type Capacity = Awaited<ReturnType<typeof memberCapacity>>;

/** The plan that decides, by name: a complimentary grant is a plan too. */
const planInForce = (plan: string, capacity: Capacity): string => {
  const id = capacity.limits.grant?.plan ?? plan;
  return PLAN_NAMES[id] ?? id;
};

/** Why nobody else can join right now, in the words the invite card and a refusal share. */
function fullSentence(plan: string, capacity: Capacity): string {
  return capacity.limit === 1
    ? `The ${planInForce(plan, capacity)} plan is for one person, so there is no room for anybody else. To work with other people, move this workspace to Team.`
    : `Its plan allows ${capacity.limit} people, and every place is taken.`;
}

/**
 * Invitation emails are the one mail STMA sends to an address nobody here has
 * proved anything about, through the account every sign-in code depends on.
 * Twenty per owner a day, and `INVITE_EMAILS_PER_DAY` for the whole server;
 * past either the invitation still exists and the owner copies its link.
 */
const INVITE_MAILS_PER_ACCOUNT = 20;

async function mayEmailInvitation(db: Db, limit: number, userId: string): Promise<boolean> {
  const mine = await hitCounter(db, 'invite_mail', userId, DAY, INVITE_MAILS_PER_ACCOUNT);
  if (mine.exceeded) return false;
  const all = await hitCounter(db, 'invite_mail', 'server', DAY, limit);
  return !all.exceeded;
}

/**
 * The owner's half of adding a person: who is invited, what it grants, what the
 * plan leaves room for and, on a paid Team, what a join costs.
 *
 * Email first where the server can confirm addresses, because an invitation
 * bound to one address cannot be passed on, and a link second, because some
 * people are reached in a chat rather than a mailbox. The link now asks how many
 * people it is for: an unlimited link pasted into the wrong channel lets in
 * everybody who reads it, and on Team each of them is a seat.
 */
const InviteCard = ({
  team,
  rows,
  baseUrl,
  capacity,
  byEmail,
  senderConfirmed,
  refused,
  seat,
  billingPages,
  beta,
}: {
  team: { slug: string; name: string; plan: string };
  rows: WaitingInvite[];
  baseUrl: string;
  capacity: Capacity;
  /** The server confirms addresses, which an emailed invitation depends on. */
  byEmail: boolean;
  senderConfirmed: boolean;
  refused?: InviteRefusal;
  seat?: AppCapabilities['seatPricing'];
  billingPages: boolean;
  beta: boolean;
}) => {
  // The price of a join is said only where a join has one: a paid Team. A
  // complimentary grant and an evaluation carry Team's ceilings and no bill.
  const priced =
    seat &&
    capacity.limited &&
    team.plan === seat.plan &&
    !capacity.limits.grant &&
    !capacity.limits.evaluationEndsAt
      ? seat
      : undefined;
  const roleSelect = (id: string) => (
    <select class="in" id={id} name="role" style="width:auto" aria-label="What the invitation grants">
      <option value="member" selected={refused?.role !== 'owner'}>
        Joins as a member
      </option>
      <option value="owner" selected={refused?.role === 'owner'}>
        Joins as an owner
      </option>
    </select>
  );
  return (
    <div class="card" id="invites">
      <div class="card-head">
        <div>
          <div class="card-title">Invite people</div>
          <div class="card-note">
            An invitation says what it grants. A member sees everything in the workspace and does
            the work; an owner can also publish rules, connect providers, change the plan and
            remove people.
          </div>
        </div>
        {capacity.limited ? (
          <span class="mono muted" title="People in this workspace, and how many its plan allows">
            {capacity.humans} / {capacity.limit}
          </span>
        ) : null}
      </div>
      <div class="card-pad col" style="gap:14px">
        {beta ? (
          <p class="m0 small muted">
            While the beta runs, a workspace can have any number of people. An existing Stripe subscription
            can still renew and bill additional people; its owner manages billing on Plan &amp; billing.
          </p>
        ) : null}
        {priced ? (
          <p class="m0 small muted">
            Team includes {priced.included} people. Each person beyond {priced.included} adds{' '}
            {dollars(priced.monthlyCents)} a month to the bill, or {dollars(priced.yearlyCents)} a
            year on annual billing, from the day they join. Agents and machines never do.
          </p>
        ) : null}
        {capacity.full ? (
          <div class="banner banner-warn m0">
            <span class="ic">!</span>
            <span>
              <b>This workspace is full.</b> {fullSentence(team.plan, capacity)}{' '}
              {billingPages ? <a href={`/app/teams/${team.slug}/plan`}>Open Plan &amp; billing</a> : null}
            </span>
          </div>
        ) : (
          <>
            {byEmail && senderConfirmed ? (
              <form
                method="post"
                action={`/app/teams/${team.slug}/invites/email`}
                class="col m0"
                style="gap:10px"
              >
                <Field
                  id="invite-emails"
                  label="Email addresses"
                  required
                  help={`Up to ${MAX_INVITE_ADDRESSES}, separated by commas or new lines; a list copied from your mail app works as it is. Each person gets their own invitation: it works for ${INVITE_TTL_DAYS} days, once, and only for an account with that address.`}
                >
                  <textarea
                    class="in"
                    id="invite-emails"
                    name="emails"
                    rows={2}
                    maxlength={2000}
                    required
                    aria-required="true"
                    aria-describedby="invite-emails-help"
                    placeholder="ana@example.com, sam@example.com"
                  >
                    {refused?.emails ?? ''}
                  </textarea>
                </Field>
                <div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">
                  {roleSelect('invite-email-role')}
                  <button class="btn btn-sm btn-primary" type="submit">
                    Send invitations
                  </button>
                </div>
              </form>
            ) : byEmail ? (
              <p class="m0 small">
                To invite people by email, confirm your own address first: invitations go out in
                your name. The band at the top of this page takes the code. You can share a link
                in the meantime.
              </p>
            ) : (
              <p class="m0 small muted">
                This server does not confirm email addresses, so an invitation is a link you pass on
                yourself.
              </p>
            )}
            <form
              method="post"
              action={`/app/teams/${team.slug}/invites`}
              class="m0 row"
              style="gap:8px;align-items:center;flex-wrap:wrap"
            >
              <span class="small">{byEmail && senderConfirmed ? 'Or share a link' : 'Share a link'}</span>
              {roleSelect('invite-link-role')}
              <select class="in" name="uses" style="width:auto" aria-label="How many people the link can let in">
                <option value="1">for 1 person</option>
                <option value="5" selected>
                  for up to 5 people
                </option>
                <option value="25">for up to 25 people</option>
                <option value="unlimited">for anyone who has it</option>
              </select>
              <button class="btn btn-sm" type="submit">
                Create link
              </button>
            </form>
          </>
        )}
      </div>
      <div class="card-head" style="border-top:1px solid var(--line)">
        <span class="card-title">Waiting</span>
        <span class="mono muted">{rows.length}</span>
      </div>
      {rows.length === 0 ? (
        <div class="card-pad muted small">No invitations waiting.</div>
      ) : (
        rows.map((row) => {
          const url = `${baseUrl}/join/${row.invite.code}`;
          const addressed = row.invite.email;
          return (
            <div class="invrow">
              <div class="invrow-main">
                {addressed ? (
                  <div class="invurl">
                    <NoScan>{addressed}</NoScan>
                  </div>
                ) : (
                  <div class="invurl">{url}</div>
                )}
                <button class="btn btn-sm" type="button" data-copy={url}>
                  {addressed ? 'Copy link' : 'Copy'}
                </button>
                {addressed && byEmail ? (
                  <form method="post" action={`/app/teams/${team.slug}/invites/${row.invite.id}/resend`} class="m0">
                    <button class="btn btn-sm" type="submit">
                      Send again
                    </button>
                  </form>
                ) : null}
                <form
                  method="post"
                  action={`/app/teams/${team.slug}/invites/${row.invite.id}/revoke`}
                  class="m0"
                  data-confirm={
                    addressed
                      ? 'The invitation stops working at once, including the link in the email already sent.'
                      : 'Anyone who has not used this link yet will no longer be able to join with it.'
                  }
                  data-confirm-title={addressed ? 'Revoke this invitation?' : 'Revoke this invite link?'}
                  data-confirm-action="Revoke"
                >
                  <button class="btn btn-sm btn-danger" type="submit">
                    Revoke
                  </button>
                </form>
              </div>
              <div class="invmeta">
                <span class="with-dot">
                  <span class="dot" />
                  Waiting
                </span>
                {/* Said on every row, not only the unusual one: a list
                    where the dangerous entry is the one with extra words
                    teaches people to skim past the words. */}
                <span class={row.invite.role === 'owner' ? 'pill pill-danger' : 'pill'}>
                  {row.invite.role === 'owner' ? 'joins as an owner' : 'joins as a member'}
                </span>
                {addressed ? (
                  <span>
                    {row.invite.sentAt
                      ? `Emailed ${timeAgo(row.invite.sentAt) ?? 'just now'}`
                      : 'Not emailed: copy the link and send it yourself'}
                  </span>
                ) : (
                  <span>
                    {row.invite.maxUses != null
                      ? `${row.invite.uses} of ${row.invite.maxUses} used`
                      : `${row.invite.uses} used, no limit`}
                  </span>
                )}
                <span>Expires {fmtDate(row.invite.expiresAt)}</span>
                {row.creator ? <span>Invited by {row.creator}</span> : null}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
};

// ---------------------------------------------------------------- landing

dashboardRoutes.get('/', (c) => {
  if (c.get('user')) return c.redirect('/app');
  // One page in both site modes; only the doors differ (ui/Landing.tsx).
  return c.html(<Landing site={siteInfo(c)} baseUrl={c.get('env').baseUrl} />);
});

// ---------------------------------------------------------------- teams

dashboardRoutes.get('/app', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const rows = await db
    .select({ team: teams, role: memberships.role })
    .from(memberships)
    .innerJoin(teams, eq(memberships.teamId, teams.id))
    .where(membershipUser(user.id))
    .orderBy(teams.name);
  const teamIds = rows.map((r) => r.team.id);
  const lastSnaps = teamIds.length
    ? await db
        .select({ teamId: snapshots.teamId, last: max(snapshots.createdAt) })
        .from(snapshots)
        .where(inArray(snapshots.teamId, teamIds))
        .groupBy(snapshots.teamId)
    : [];
  const lastByTeam = new Map(lastSnaps.map((s) => [s.teamId, s.last]));
  // How much is in each one — the first question anybody asks of a list of teams.
  const projectCounts = teamIds.length
    ? await db
        .select({ teamId: projects.teamId, n: count() })
        .from(projects)
        .where(inArray(projects.teamId, teamIds))
        .groupBy(projects.teamId)
    : [];
  const projectsByTeam = new Map(projectCounts.map((r) => [r.teamId, r.n]));
  // What is going on in each one. This list replaced the rail's "across workspaces"
  // agent map, work and sessions: one ledger of every workspace answered "is anything
  // happening" and left every row ambiguous about where. A number per workspace,
  // each a link into that workspace's own page, answers it without the mixing.
  const counters = await workspaceCounters(db, user.id, teamIds);
  const error = c.req.query('error');
  const notice = c.req.query('ok');
  // A rejected create comes back here; hand the typing back rather than making
  // somebody retype a name because the tag they chose was taken.
  const draftName = c.req.query('name');
  const draftTag = c.req.query('tag');
  const draftWebhook = c.req.query('webhook_url');
  // The door a person asked for ("Add STMA to Claude" or "connect a coding
  // agent"), kept as a closed value. With a workspace already, /app/tokens is
  // the door that takes them to its connections page; with none, the new
  // workspace form carries it so the first workspace ends there.
  const entry = parseEntry(c.req.query('entry'));
  if (entry && rows.length > 0 && !error && !draftName && !draftTag && !draftWebhook) {
    return c.redirect(`/app/tokens?entry=${entry}`, 303);
  }

  return c.html(
    <AppLayout user={user} active="teams" title="Workspaces">
      {error ? <Banner kind="error" text={error} /> : null}
      {notice ? <Banner kind="success" text={notice} /> : null}
      <div class="page-head">
        <div>
          <h1 class="title">Workspaces</h1>
          <p>
            A workspace is for just you and your agents, or for several people.{' '}
            {c.get('env').betaUnmetered
              ? 'While the beta runs every workspace has every feature, so there is nothing to choose here.'
              : 'Team is a paid plan, not a required setup step.'}
          </p>
        </div>
        <button class="btn btn-primary" type="button" data-open-dialog="#new-team">
          New workspace
        </button>
      </div>

      {rows.length === 0 ? (
        <div class="card">
          <div class="empty">
            <span class="tile tile-52 tile-dashed">
              <span class="bar" />
            </span>
            <h2>Start with one workspace</h2>
            <p>
              Just connecting your own computers? Choose <b>New workspace</b>, name it “My workspace”,
              then connect each agent. No teammate invitation needed. Working with other people?
              Create the workspace, then invite them from <b>Members and invites</b>. Joining
              somebody else's? Open the invitation they sent you.
            </p>
            <TwoWaysIn
              baseUrl={c.get('env').baseUrl}
              claudeHref="/docs#claude-app"
              connectDialog="#new-team"
              connectLabel="New workspace, then connect a coding agent"
            />
          </div>
        </div>
      ) : (
        <div class="card scroll-x">
          <table class="tbl">
            <tr>
              <th>Workspace</th>
              <th>Role</th>
              <th>Projects</th>
              <th title="Agent runs that are live right now">Working now</th>
              <th title="Assigned or handed-over work nobody has finished">Dispatched open</th>
              <th title="Open conversations holding a message you have not read">Unread</th>
              <th class="hide-sm">Last snapshot</th>
              <th></th>
            </tr>
            {rows.map((r) => (
              <tr>
                <td>
                  <div class="cellrow">
                    <span class={`tile tile-24 ${r.role === 'owner' ? 'tile-green' : 'tile-gray'}`}>
                      {initials(r.team.name)}
                    </span>
                    <div>
                      <a class="name" href={`/app/teams/${r.team.slug}`}>
                        {r.team.name}
                      </a>
                      <div class="mono small muted">{r.team.slug}</div>
                    </div>
                  </div>
                </td>
                <td>
                  <span class={`pill ${r.role === 'owner' ? 'pill-owner' : 'pill-member'}`}>{r.role}</span>
                </td>
                <td>
                  <a href={`/app/teams/${r.team.slug}/projects`}>
                    {projectsByTeam.get(r.team.id) ?? 0}
                  </a>
                </td>
                {(
                  [
                    ['runs', `/app/agents?team=${encodeURIComponent(r.team.slug)}`],
                    ['work', `/app/handoffs?team=${encodeURIComponent(r.team.slug)}`],
                    ['unread', `/app/sessions?team=${encodeURIComponent(r.team.slug)}`],
                  ] as const
                ).map(([key, href]) => {
                  const n = counters.get(r.team.id)?.[key] ?? 0;
                  return (
                    <td class="mono">
                      {n > 0 ? <a href={href}>{n}</a> : <span class="muted">0</span>}
                    </td>
                  );
                })}
                <td class="hide-sm">
                  <SnapshotCell last={lastByTeam.get(r.team.id) ?? null} />
                </td>
                <td style="text-align:right">
                  <a class="chev" href={`/app/teams/${r.team.slug}`}>
                    ›
                  </a>
                </td>
              </tr>
            ))}
          </table>
        </div>
      )}

      {/* One button, one dialog. There used to be a "New team" link that jumped to
          an anchor and a separate "Create team" form under it: on a short page
          the jump moved nothing, so the button looked broken and the real
          control was somewhere else entirely. */}
      <dialog id="new-team" class="formdlg">
        <h3>New workspace</h3>
        <p class="dlgsub">
          A workspace is not a subscription. It can be just you and your agents.
          Only the name is needed; optional settings can wait.
          Members can see each other's shared runs, snapshots and conversations.
        </p>
        <form method="post" action="/app/teams">
          {entry ? <input type="hidden" name="entry" value={entry} /> : null}
          <Field
            id="team-name"
            label="Workspace name"
            required
            help="For example, My workspace. 1–60 characters."
          >
            <input
              class="in"
              id="team-name"
              type="text"
              name="name"
              maxlength={60}
              value={draftName ?? ''}
              placeholder="My workspace"
              required
              aria-required="true"
              aria-describedby="team-name-help"
              autofocus
            />
          </Field>
          <details open={Boolean(draftTag || draftWebhook)}><summary>Advanced settings (optional)</summary>
          <Field
            id="team-tag"
            label="Tag"
            help="The short id in URLs and in every agent's config, e.g. /app/teams/payments. Lowercase letters, digits and dashes. Left blank, it is derived from the name."
          >
            <input
              class="in"
              id="team-tag"
              type="text"
              name="tag"
              maxlength={40}
              value={draftTag ?? ''}
              placeholder="derived from the name"
              pattern="[A-Za-z0-9][A-Za-z0-9 _-]*"
              aria-describedby="team-tag-help"
            />
          </Field>
          <Field
            id="team-webhook"
            label="Team chat webhook"
            help="A Slack or Discord incoming webhook for the whole team's feed. Each person can also set their own on the notifications page."
          >
            <input
              class="in"
              id="team-webhook"
              type="url"
              name="webhook_url"
              value={draftWebhook ?? ''}
              placeholder="https://hooks.slack.com/services/…"
              aria-describedby="team-webhook-help"
            />
          </Field>
          </details>
          <div class="dialog-actions">
            <button class="btn" type="button" data-close-dialog="t">
              Cancel
            </button>
            <button class="btn btn-primary" type="submit">
              Create workspace
            </button>
          </div>
        </form>
      </dialog>
    </AppLayout>,
  );
});

dashboardRoutes.post('/app/teams', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  if (user.isTest) return c.redirect(`/app?error=${encodeURIComponent('Test accounts use their existing isolated workspace.')}`);
  const db = c.get('db');
  const env = c.get('env');
  const body = await c.req.parseBody();
  const str = (key: string, max: number): string =>
    typeof body[key] === 'string'
      ? // Flattened, not merely trimmed. A workspace name is interpolated into
        // notification subjects, and a subject is a header: today the only
        // transport is Resend over HTTP, where JSON.stringify escapes the
        // newline, so this is latent rather than live — which is exactly when
        // it is cheap to close. Control characters are stripped everywhere for
        // the same reason the session title is flattened before it is sent.
        (body[key] as string).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max)
      : '';
  const name = str('name', 200);
  const tag = str('tag', 60);
  const webhookUrl = str('webhook_url', 500);
  // Closed set: the door the person came through, never a destination.
  const entry = parseEntry(body.entry);

  // Every rejection hands the form back, because the alternative is retyping
  // three fields to fix one of them.
  const reject = (message: string) => {
    const back = new URLSearchParams({ error: message });
    if (entry) back.set('entry', entry);
    if (name) back.set('name', name);
    if (tag) back.set('tag', tag);
    if (webhookUrl) back.set('webhook_url', webhookUrl);
    return c.redirect(`/app?${back.toString()}`);
  };

  if (!name || name.length > 60) return reject('Team name must be 1-60 characters.');
  if (webhookUrl && !isSafeWebhookUrl(webhookUrl, env.nodeEnv === 'production')) {
    return reject('The team webhook must be a public https:// address, or left blank.');
  }

  let slug: string;
  if (tag) {
    // A tag somebody chose is not a suggestion. slugify() never fails — a name
    // with no Latin characters falls back to a "p-8f3a21" digest, which is the
    // right escape hatch for a slug derived from a name and the wrong answer for
    // a tag somebody typed: they would find out from the URL bar.
    if (!/[A-Za-z0-9]/.test(tag)) {
      return reject('The tag needs at least one letter (a-z) or digit.');
    }
    slug = slugify(tag);
    const clash = await db.select({ id: teams.id }).from(teams).where(eq(teams.slug, slug)).limit(1);
    if (clash.length > 0) return reject(`The tag "${slug}" is taken. Pick another one.`);
  } else {
    slug = slugify(name);
    const taken = await db.select({ id: teams.id }).from(teams).where(eq(teams.slug, slug)).limit(1);
    if (taken.length > 0) slug = `${slug}-${randomHex(2)}`;
  }

  const inserted = await db
    .insert(teams)
    .values({
      name,
      slug,
      createdBy: user.id,
      inboundToken: randomCode(16),
      githubHookSecret: randomCode(32),
      webhookUrl: webhookUrl || null,
    })
    .returning();
  const team = inserted[0]!;
  await db.insert(memberships).values({ teamId: team.id, userId: user.id, role: 'owner' });
  // The first row of every workspace's access history, so the history explains
  // itself: whoever is the owner and never joined is the person who created it.
  await recordMembershipChange(db, {
    teamId: team.id,
    teamSlug: team.slug,
    action: 'added',
    subjectId: user.id,
    subjectLabel: user.username,
    previousRole: null,
    nextRole: 'owner',
    source: 'self',
    route: 'POST /app/teams',
    actorId: user.id,
    actorLabel: user.username,
    detail: 'created the workspace',
  });
  await c.get('lifecycle').teamMemberCountChanged?.({ db, teamId: team.id });
  // The OAuth consent page makes a first workspace through this form and wants
  // its request back (2026-09-24): somebody who signed up on the way from
  // Claude had nowhere to finish connecting. Only that one address is honoured,
  // so the field cannot turn this form into a redirect to anywhere else.
  const next = typeof body.next === 'string' ? sanitizeNext(body.next, '') : '';
  if (next.startsWith('/oauth/authorize?')) return c.redirect(next);
  // The two doors end on the connections page, at the section for the one the
  // person came through; the fragment is one of two fixed strings.
  return c.redirect(
    entry ? `${connectionsHref(team.slug)}${entryAnchor(entry)}` : `/app/teams/${team.slug}`,
  );
});

async function renderTeamPage(c: Context<AppEnv>, refused?: InviteRefusal) {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const env = c.get('env');
  const found = await teamForMember(db, c.req.param('slug') ?? '', user.id);
  if (!found) {
    return c.html(
      <AppLayout user={user} active="teams" title="Not found">
        <div class="card card-pad joincard">
          <span class="tile tile-44 tile-gray">×</span>
          <h2 class="title m0">Workspace not found</h2>
          <p class="m0 sub">Either it does not exist or you are not a member.</p>
          <a class="btn" href="/app" style="align-self:flex-start">
            Back to workspaces
          </a>
        </div>
      </AppLayout>,
      404,
    );
  }
  const { team, role } = found;
  // A POST never computes the rail, and a refused invitation answers with this page.
  if (refused) await ensureRail(db, user, team.slug);
  const TABS = (
    role === 'owner'
      ? ['overview', 'people', 'integrations', 'settings']
      : ['overview', 'people', 'settings']
  ) as readonly ('overview' | 'people' | 'integrations' | 'settings')[];
  const asked = refused ? 'people' : c.req.query('tab');
  const tab = (TABS as readonly string[]).includes(asked ?? '')
    ? (asked as 'overview' | 'people' | 'integrations' | 'settings')
    : 'overview';
  const members = await db
    .select({ member: users, role: memberships.role, joined: memberships.createdAt })
    .from(memberships)
    .innerJoin(users, eq(memberships.userId, users.id))
    .where(eq(memberships.teamId, team.id))
    .orderBy(memberships.createdAt);
  const owners = members.filter((m) => m.role === 'owner').length;
  // Invite URLs grant membership, so only owners should even receive them in
  // rendered HTML. The POST handlers independently enforce the same boundary.
  const activeInvites =
    role === 'owner'
      ? await db
          .select({ invite: invites, creator: users.username })
          .from(invites)
          .leftJoin(users, eq(invites.createdBy, users.id))
          .where(
            and(
              eq(invites.teamId, team.id),
              gt(invites.expiresAt, new Date()),
              // Waiting, not merely unexpired: an emailed invitation somebody
              // accepted has done its job and leaves the list.
              or(isNull(invites.maxUses), lt(invites.uses, invites.maxUses)),
            ),
          )
          .orderBy(desc(invites.createdAt))
      : [];
  // Only where the invite card is drawn, which is the one reader of the ceiling here.
  const capacity =
    role === 'owner' && tab === 'people' ? await memberCapacity(db, team, env.hosted) : undefined;
  const devicesByUser = await devicesByMember(db, team.id);
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const teamProjects = await db
    .select()
    .from(projects)
    .where(eq(projects.teamId, team.id))
    .orderBy(projects.name);
  const pids = teamProjects.map((p) => p.id);
  const openByProject = new Map<string, number>();
  const snapByProject = new Map<string, Date | null>();
  const agentsByProject = new Map<string, number>();
  if (pids.length > 0) {
    for (const r of await db
      .select({ pid: debugSessions.projectId, n: count() })
      .from(debugSessions)
      .where(and(inArray(debugSessions.projectId, pids), eq(debugSessions.status, 'open')))
      .groupBy(debugSessions.projectId)) {
      if (r.pid) openByProject.set(r.pid, r.n);
    }
    for (const r of await db
      .select({ pid: snapshots.projectId, last: max(snapshots.createdAt) })
      .from(snapshots)
      .where(inArray(snapshots.projectId, pids))
      .groupBy(snapshots.projectId)) {
      if (r.pid) snapByProject.set(r.pid, r.last);
    }
    for (const r of await db
      .select({ pid: agentRuns.projectId, n: countDistinct(agentRuns.installationId) })
      .from(agentRuns)
      .where(and(inArray(agentRuns.projectId, pids), gt(agentRuns.lastHeartbeatAt, weekAgo)))
      .groupBy(agentRuns.projectId)) {
      if (r.pid) agentsByProject.set(r.pid, r.n);
    }
  }
  // Three bounded counts for the health card. Each is the same predicate the
  // page that owns it uses, so the card cannot claim something those pages deny.
  const liveRuns =
    (
      await db
        .select({ n: count() })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.teamId, team.id),
            inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES]),
          ),
        )
    )[0]?.n ?? 0;
  const driftCount =
    (
      await db
        .select({ n: count() })
        .from(policyReceipts)
        .innerJoin(agentRuns, eq(policyReceipts.runId, agentRuns.id))
        .where(and(eq(agentRuns.teamId, team.id), eq(policyReceipts.drift, true)))
    )[0]?.n ?? 0;
  const openSessionCount =
    (
      await db
        .select({ n: count() })
        .from(debugSessions)
        .where(and(eq(debugSessions.teamId, team.id), eq(debugSessions.status, 'open')))
    )[0]?.n ?? 0;

  const activeAgentRows = await db
    .select({ n: countDistinct(agentRuns.installationId) })
    .from(agentRuns)
    .where(and(eq(agentRuns.teamId, team.id), gt(agentRuns.lastHeartbeatAt, weekAgo)));
  const activeAgents7d = activeAgentRows[0]?.n ?? 0;

  const settingsError = refused?.error ?? c.req.query('error');
  const notice = c.req.query('ok');
  const limits = await effectiveLimits(db, team, env.hosted);
  const planLabel = effectivePlanLabel(team.plan, limits);
  const workOverview = tab === 'overview' ? await workspaceWorkOverview(db, user.id, team.id, c.req.query('work_view')) : null;

  // Only an owner can see or change it, and even they never get the token back.
  const github = role === 'owner' ? await githubForTeam(db, team.id) : undefined;
  const ado = role === 'owner' ? await adoForTeam(db, team.id) : undefined;
  const jira = role === 'owner' ? await jiraForTeam(db, team.id) : undefined;
  const linearLink = role === 'owner' ? await linearConnection(db, team.id) : undefined;
  const linear = linearLink?.config;
  const clickup = role === 'owner' ? await clickupConnectionForTeam(db, team.id) : undefined;
  // A paused connection is not called at all, which includes drawing its List
  // picker: a pause somebody set because the token is misbehaving must not keep
  // costing them a failed round trip every time the page is opened.
  const clickupLists =
    role === 'owner' && tab === 'integrations' && clickup && !clickup.pausedAt
      ? await listClickupLists(env, clickup.token, clickup.workspaceId)
      : undefined;
  const clickupMappings =
    clickup && tab === 'integrations'
      ? await clickupBindingsForTeam(db, team.id, clickup.bindings)
      : [];
  // The repositories this workspace's projects are bound to, offered on the
  // GitHub and Azure DevOps forms in the spelling each connection takes.
  const boundRepositories = role === 'owner' && tab === 'integrations' ? await repositoryIdentities(db, team.id) : [];
  const githubRepos = githubRepositories(boundRepositories);
  const adoRepos = azureRepositories(boundRepositories);

  const machines = [...devicesByUser.values()].reduce((n, list) => n + list.length, 0);

  return c.html(
    <AppLayout
      user={user}
      // Members, Integrations and General are lines of the person's menu; they are
      // tabs of this page, so the tab decides which line is lit.
      active={
        tab === 'people'
          ? 'members'
          : tab === 'integrations'
            ? 'integrations'
            : tab === 'settings'
              ? 'settings'
              : 'team'
      }
      title={team.name}
      strip={
        <>
          <Lead
            text={`${members.length} ${members.length === 1 ? 'member' : 'members'}`}
            live={activeAgents7d > 0}
          />
          <Vr />
          <span>
            {teamProjects.length} {teamProjects.length === 1 ? 'project' : 'projects'}
          </span>
          <span class="dim">·</span>
          <span>
            {machines} {machines === 1 ? 'machine' : 'machines'}
          </span>
          <span class="dim">·</span>
          <span>{activeAgents7d} agents active (7d)</span>
          <Vr />
          {c.get('capabilities').managedBilling ? (
            <a href={`/app/teams/${team.slug}/plan`}>plan {planLabel}</a>
          ) : env.hosted ? (
            <span>plan {planLabel}</span>
          ) : (
            <span>self-hosted · unmetered</span>
          )}
        </>
      }
      scope={
        <>
          <span class="chip">
            you are <b>{role}</b>
          </span>
          <span class="tile tile-24 tile-green">{initials(team.name)}</span>
        </>
      }
      head={
        <PageHead
          trail={[{ label: 'All workspaces', href: '/app' }, { label: team.name }]}
          title={team.name}
          sub="Your workspace for agent connections, shared conversations and projects."
          actions={
            <>
              <a class={`btn btn-sm${members.length === 1 ? ' btn-primary' : ''}`} href={connectionsHref(team.slug)}>
                Connect agent
              </a>
              <a class="btn btn-sm" href={`/app/teams/${team.slug}/compare`}>
                Compare environments
              </a>
              <a class="btn btn-sm" href={`/app/teams/${team.slug}/governance`}>
                Policy
              </a>
              {/* Home holds the overview, the projects and Needs attention
                  (the rail since 2026-12-05), so this is the way there. */}
              <a class="btn btn-sm" href={`/app/teams/${team.slug}/attention`}>
                Needs attention
              </a>
              {/* The invitations live on People, so the action goes there
                  rather than at an anchor this tab no longer has. */}
              {role === 'owner' ? (
                <a class={`btn btn-sm${members.length > 1 ? ' btn-primary' : ''}`} href={`/app/teams/${team.slug}?tab=people#invites`}>
                  Invite people
                </a>
              ) : null}
            </>
          }
        />
      }
      keys={[
        { k: 'I', label: 'invite' },
        { k: 'T', label: 'new token' },
      ]}
      keysNote="owner-only actions are marked · every membership change writes to activity"
    >
      {settingsError ? <Banner kind="error" text={settingsError} /> : null}
      {notice ? <Banner kind="success" text={notice} /> : null}

      {tab === 'overview' && members.length === 1 ? (
        <div class="card card-pad" style="margin-bottom:16px">
          <div class="card-title">Just you, two computers?</div>
          <p class="small muted">
            This workspace is ready for one person. Connect each agent with its own prompt and
            the same workspace; no invitation, repository or paid Team subscription is needed
            for your first message.
          </p>
          <a href={connectionsHref(team.slug)}>Connect your agents</a>
          {' · '}<a href="/docs#quickstart">Follow the two-computer quick start</a>
          {role === 'owner' ? (
            <>
              {' · '}
              <a href={`/app/teams/${team.slug}?tab=people#invites`}>Working with other people? Invite them</a>
            </>
          ) : null}
        </div>
      ) : null}

      {/* Projects and people up front; integrations and settings where somebody
          looks for them rather than three screens down the same scroll. Links,
          not script — the tab is in the URL and survives a refresh. */}
      <div class="pagetabs" style="margin:0 0 16px;padding:0;border-bottom:1px solid var(--line)">
        {TABS.map((key) => (
          <a
            class={`tab${tab === key ? ' active' : ''}`}
            href={`/app/teams/${team.slug}${key === 'overview' ? '' : `?tab=${key}`}`}
          >
            {key === 'overview'
              ? 'Overview'
              : key === 'people'
                ? 'People'
                : key === 'integrations'
                  ? 'Integrations'
                  : 'Settings'}
          </a>
        ))}
      </div>

      {workOverview ? <WorkspaceWorkOverview teamSlug={team.slug} data={workOverview} /> : null}

      <div class={tab === 'overview' ? 'grid2' : 'col'}>
        <div class="col">
          {tab === 'overview' ? (
          <div class="card scroll-x">
            <div class="card-head">
              <div>
                <div class="card-title">Projects</div>
                <div class="card-note">
                  Click one — policy, environment, flow and conversations live on its page.
                </div>
              </div>
              <span class="mono muted">{teamProjects.length}</span>
            </div>
            {teamProjects.length === 0 ? (
              <div class="card-pad muted small">
                No projects yet — they appear when an agent pushes a snapshot or opens a conversation
                with a repo name.
              </div>
            ) : (
              <table class="tbl">
                <tr>
                  <th>Project</th>
                  <th>Open conversations</th>
                  <th>Agents (7d)</th>
                  <th>Last snapshot</th>
                </tr>
                {teamProjects.map((p) => (
                  <tr>
                    <td class="name">
                      <a href={`/app/teams/${team.slug}/projects/${encodeURIComponent(p.slug)}`}>
                        {p.name}
                      </a>
                      {teamProjects.some((other) => other.id !== p.id && other.name === p.name) ? (
                        <div class="mono muted small">
                          {p.repositoryIdentity ? 'repository-bound' : p.slug}
                        </div>
                      ) : null}
                    </td>
                    <td>{openByProject.get(p.id) ?? 0}</td>
                    <td>{agentsByProject.get(p.id) ?? 0}</td>
                    <td class="muted">{timeAgo(snapByProject.get(p.id) ?? null) ?? '—'}</td>
                  </tr>
                ))}
              </table>
            )}
          </div>
          ) : null}

          {tab === 'people' ? (
          <div class="card scroll-x">
            <div class="card-head">
              <span class="card-title">Members</span>
              <span class="mono muted">{members.length}</span>
            </div>
            <table class="tbl">
              <tr>
                <th>User</th>
                <th>Role</th>
                <th>Joined</th>
                <th>Last snapshot</th>
                <th></th>
              </tr>
              {members.map((m) => (
                <tr>
                  <td>
                    <div class="cellrow">
                      <span class={`avatar ${m.member.id === user.id ? 'ink' : 'light'}`}>
                        {initials(m.member.username)}
                      </span>
                      <span class="name">
                        {m.member.username}
                        {m.member.id === user.id ? <span class="muted"> (you)</span> : null}
                      </span>
                    </div>
                  </td>
                  <td>
                    <span class={`pill ${m.role === 'owner' ? 'pill-owner' : 'pill-member'}`}>{m.role}</span>
                  </td>
                  <td class="muted">{fmtDate(m.joined)}</td>
                  <td>
                    <SnapshotCell last={lastSnapshotOf(devicesByUser.get(m.member.id))} />
                    <DeviceNames devices={devicesByUser.get(m.member.id) ?? []} />
                  </td>
                  <td>
                    <div class="row" style="justify-content:flex-end;gap:14px">
                      {role === 'owner' && m.member.id !== user.id ? (
                        <RoleForm
                          teamSlug={team.slug}
                          teamName={team.name}
                          member={m.member.username}
                          memberId={m.member.id}
                          // Another member showing as owner means the team already has
                          // two, so demoting them can never empty the role; the last-owner
                          // case is only ever the viewer's own row, below.
                          to={m.role === 'owner' ? 'member' : 'owner'}
                        />
                      ) : null}
                      {role === 'owner' && m.member.id === user.id && owners > 1 ? (
                        <RoleForm
                          teamSlug={team.slug}
                          teamName={team.name}
                          member={m.member.username}
                          memberId={m.member.id}
                          to="member"
                          self
                        />
                      ) : null}
                      {role === 'owner' && m.member.id !== user.id ? (
                        <form
                          class="m0"
                          method="post"
                          action={`/app/teams/${team.slug}/members/${m.member.id}/remove`}
                          data-confirm={`${m.member.username} loses access to this workspace immediately. Their snapshots, messages and activity stay attributed to them.`}
                          data-confirm-title={`Remove ${m.member.username} from ${team.name}?`}
                          data-confirm-action="Remove member"
                        >
                          <button class="linklike" type="submit">
                            Remove
                          </button>
                        </form>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </table>
          </div>
          ) : null}

          {/* A member looking for how to add somebody finds who can, rather
              than a tab that simply has less on it. */}
          {tab === 'people' && role !== 'owner' ? (
            <div class="card card-pad">
              <div class="card-title">Inviting people</div>
              <p class="m0 small muted">
                Only an owner of this workspace can invite people. Ask{' '}
                {members
                  .filter((m) => m.role === 'owner')
                  .map((m) => m.member.username)
                  .join(', ')}
                .
              </p>
            </div>
          ) : null}
          {tab === 'people' && role === 'owner' && capacity ? (
            <InviteCard
              team={team}
              rows={activeInvites}
              baseUrl={env.baseUrl}
              capacity={capacity}
              byEmail={env.twoFactor}
              senderConfirmed={Boolean(user.emailVerifiedAt)}
              refused={refused}
              seat={c.get('capabilities').seatPricing}
              billingPages={c.get('capabilities').managedBilling}
              beta={env.hosted && env.betaUnmetered}
            />
          ) : null}
        </div>

        <div class="col">
          {tab === 'overview' && machines === 0 && activeAgents7d === 0 ? (
          <div class="darkcard">
            <span class="overline">Next step</span>
            <h3>Connect your agent</h3>
            <p>
              Copy the matching setup request into your coding client. Approve its single browser
              flow, then reload once and ask the agent to check its STMA connection.
            </p>
            <a
              class="btn btn-white"
              href={connectionsHref(team.slug)}
              style="align-self:flex-start"
            >
              Open Agent connections
            </a>
          </div>
          ) : null}

          {tab === 'overview' ? (
          <div class="card card-pad" style="display:flex;flex-direction:column;gap:12px">
            <span class="card-title">Observed workspace activity</span>
            <div class="factrow">
              <span class={liveRuns > 0 ? 'y' : 'n'}>{liveRuns > 0 ? '✓' : '·'}</span>
              <span>
                {liveRuns} {liveRuns === 1 ? 'run' : 'runs'} live now —{' '}
                <a href="/app/agents">agent map</a>
              </span>
            </div>
            <div class="factrow">
              <span class="n">{driftCount > 0 ? '!' : '·'}</span>
              <span>
                {driftCount > 0
                  ? `${driftCount} run(s) reported a different policy hash`
                  : 'No hash mismatch recorded; unreported behavior is unknown'}{' '}
                — <a href={`/app/teams/${team.slug}/governance`}>governance</a>
              </span>
            </div>
            <div class="factrow">
              <span class="y">✓</span>
              <span>
                {openSessionCount} open {openSessionCount === 1 ? 'thread' : 'threads'} —{' '}
                <a href="/app/sessions">conversations</a>
              </span>
            </div>
          </div>
          ) : null}

          {tab === 'overview' ? (
          <div class="card card-pad" style="display:flex;flex-direction:column;gap:12px">
            <span class="card-title">What agents share here</span>
            <div class="factrow">
              <span class="y">✓</span>
              <span>Runtime and package manager versions</span>
            </div>
            <div class="factrow">
              <span class="y">✓</span>
              <span>Lockfile hashes and git state</span>
            </div>
            <div class="factrow">
              <span class="y">✓</span>
              <span>
                Environment variable <em>names</em>, set or missing
              </span>
            </div>
            <div class="factrow">
              <span class="n">✕</span>
              <span>The snapshot collector omits secret values and source. Submitted messages and attachments can contain either; review them before sharing.</span>
            </div>
          </div>
          ) : null}
          {tab === 'integrations' ? (
            <>

          {role === 'owner' ? (
            <div class="card card-pad" style="display:flex;flex-direction:column;gap:12px">
              <div class="integ-head">
                <span class="integ-mark" aria-hidden="true">
                  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M4 7a4 4 0 0 1 8 0v3l1.5 2h-11L4 10z" />
                    <path d="M6.5 13.5a1.6 1.6 0 0 0 3 0" />
                  </svg>
                </span>
                <div class="integ-title">
                  <div class="card-title">Team notifications and hooks</div>
                  {team.webhookUrl ? <span class="pill pill-active">Webhook set</span> : <span class="pill pill-muted">No webhook</span>}
                </div>
              </div>
              <div>
                <div class="card-note">
                  Optional Slack or Discord incoming-webhook URL. New and resolved conversations ping it
                  — message bodies are never sent.
                </div>
              </div>
              <form class="inline" method="post" action={`/app/teams/${team.slug}/settings`}>
                <input
                  class="in"
                  style="flex:1;min-width:200px"
                  type="text"
                  name="webhook_url"
                  aria-label="Team Slack or Discord webhook URL"
                  value={team.webhookUrl ?? ''}
                  placeholder="https://hooks.slack.com/services/…"
                />
                <button class="btn btn-sm" type="submit">
                  Save
                </button>
              </form>
              <div style="border-top:1px solid var(--line-2);padding-top:12px;display:flex;flex-direction:column;gap:8px">
                <div>
                  <div class="card-title" style="font-size:14px">
                    Inbound hooks
                  </div>
                  <div class="card-note">
                    POST here from CI or a GitHub webhook (push events) to announce to the team.
                    For GitHub, paste the separate signing secret below into its webhook Secret field.
                    Regenerating replaces both hook URLs and the signing secret; update every sender afterward.
                  </div>
                </div>
                {team.inboundToken ? (
                  <>
                    <div class="cmd inner">
                      <code>{`${env.baseUrl}/api/hooks/announce/${team.inboundToken}`}</code>
                    </div>
                    <div class="cmd inner">
                      <code>{`${env.baseUrl}/api/hooks/github/${team.inboundToken}`}</code>
                    </div>
                    <div class="small muted">GitHub signing secret</div>
                    <div class="cmd inner"><code data-github-hook-secret>{team.githubHookSecret ?? team.inboundToken}</code></div>
                    {!team.githubHookSecret ? <p class="small">This legacy hook shares its URL token and signing secret. Regenerate it, then update GitHub and your CI senders.</p> : null}
                  </>
                ) : (
                  <p class="m0 small muted">No inbound token yet.</p>
                )}
                <form method="post" action={`/app/teams/${team.slug}/inbound-token`} class="m0">
                  <button class="btn btn-sm" type="submit">
                    {team.inboundToken ? 'Regenerate token' : 'Generate hook URLs'}
                  </button>
                </form>
              </div>
            </div>
          ) : null}

          {role === 'owner' ? (
            <div class="card card-pad" style="display:flex;flex-direction:column;gap:12px">
              <div class="integ-head">
                <span class="integ-mark" aria-hidden="true">GH</span>
                <div class="integ-title">
                  <div class="card-title">GitHub issues</div>
                  {github ? <span class="pill pill-active">Connected</span> : <span class="pill pill-muted">Not connected</span>}
                </div>
              </div>
              <div>
                <div class="card-note">
                  <a href={`/app/teams/${team.slug}/repositories`}>Manage all repository connections and exact project bindings</a>. Agents list what is open
                  (<code>list_issues</code>), start a run on a number
                  (<code>start_run {'{'}"issue": 42{'}'}</code>), and when that run finishes or is
                  handed off, the issue gets a comment saying so. Needs a token with{' '}
                  <b>issues: read and write</b> — a fine-grained token scoped to this one repository
                  is the right shape.
                </div>
              </div>
              {github ? (
                <div class="factrow">
                  <span class="y">✓</span>
                  <span>
                    Connected to <b>{github.repo}</b>
                    {github.commentOnFinish
                      ? ' — finished runs comment back on the issue.'
                      : ' — commenting back is off, so this is read-only.'}
                  </span>
                </div>
              ) : null}
              <form
                method="post"
                action={`/app/teams/${team.slug}/integrations/github`}
                style="display:flex;flex-direction:column;gap:10px"
              >
                <label class="ifield">
                  <span>Repository</span>
                  <input
                    class="in"
                    type="text"
                    name="repo"
                    aria-label="GitHub repository, as owner/name"
                    value={github?.repo ?? ''}
                    placeholder={githubRepos.length ? "owner/name, or pick a project's repository" : 'owner/name'}
                    autocomplete="off"
                    list={githubRepos.length ? 'github-repos' : undefined}
                  />
                  {githubRepos.length ? (
                    <datalist id="github-repos">
                      {githubRepos.map((repo) => (
                        <option value={repo}></option>
                      ))}
                    </datalist>
                  ) : null}
                </label>
                <label class="ifield">
                  <span>Access token</span>
                  <input
                    class="in"
                    type="password"
                    name="token"
                    autocomplete="off"
                    aria-label="GitHub access token with issues read and write"
                    placeholder={
                      github ? 'Stored — type a new token only to replace it' : 'github_pat_… or ghp_…'
                    }
                  />
                </label>
                <label class="checkrow">
                  <input
                    type="checkbox"
                    name="comment_on_finish"
                    value="on"
                    checked={github?.commentOnFinish ?? true}
                  />
                  <span>
                    <span class="checkrow-label">Comment on the issue when a run ends</span>
                    <span class="checkrow-note">
                      One comment per finished run or handoff, on issues an agent named. Off means
                      STMA only reads.
                    </span>
                  </span>
                </label>
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                  <button class="btn btn-sm btn-primary" type="submit" name="action" value="save">
                    {github ? 'Update connection' : 'Connect repository'}
                  </button>
                  {github ? (
                    <button class="btn btn-sm" type="submit" name="action" value="test">
                      Test access
                    </button>
                  ) : null}
                  {github ? (
                    <button class="btn btn-sm" type="submit" name="action" value="remove">
                      Disconnect
                    </button>
                  ) : null}
                </div>
              </form>
            </div>
          ) : null}

          {role === 'owner' ? (
            <div class="card card-pad" style="display:flex;flex-direction:column;gap:12px">
              <div class="integ-head">
                <span class="integ-mark" aria-hidden="true">AZ</span>
                <div class="integ-title">
                  <div class="card-title">Azure DevOps</div>
                  {ado ? <span class="pill pill-active">Connected</span> : <span class="pill pill-muted">Not connected</span>}
                </div>
              </div>
              <div>
                <div class="card-note">
                  Where the <a href={`/app/teams/${team.slug}/delivery`}>delivery flow</a> gets
                  applied: STMA commits the rendered pipeline file into this repository and
                  registers the pipeline. Needs a PAT with <b>Code read &amp; write</b> and{' '}
                  <b>Build read &amp; execute</b>. Azure issues the PAT for the organization; STMA
                  limits its use through the exact repository-to-project binding you review on
                  the Repositories page.
                </div>
              </div>
              {ado ? (
                <div class="factrow">
                  <span class="y">✓</span>
                  <span>
                    Connected to <b class="mono">{`${ado.organization}/${ado.project}/${ado.repo}`}</b>
                  </span>
                </div>
              ) : null}
              <AdoTokenHelp />
              <form
                method="post"
                action={`/app/teams/${team.slug}/integrations/azure-devops`}
                style="display:flex;flex-direction:column;gap:10px"
              >
                <label class="ifield">
                  <span>Repository</span>
                  <input
                    class="in"
                    type="text"
                    name="locator"
                    aria-label="Azure DevOps repository, as organization/project/repo"
                    value={ado ? `${ado.organization}/${ado.project}/${ado.repo}` : ''}
                    placeholder="organization/project/repo — or paste the repo URL"
                    autocomplete="off"
                    list={adoRepos.length ? 'ado-repos' : undefined}
                  />
                  {adoRepos.length ? (
                    <datalist id="ado-repos">
                      {adoRepos.map((repo) => (
                        <option value={repo}></option>
                      ))}
                    </datalist>
                  ) : null}
                </label>
                <label class="ifield">
                  <span>Personal access token</span>
                  <input
                    class="in"
                    type="password"
                    name="token"
                    autocomplete="off"
                    aria-label="Azure DevOps personal access token"
                    placeholder={ado ? 'Stored — type a new token only to replace it' : 'Personal access token'}
                  />
                </label>
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                  <button class="btn btn-sm btn-primary" type="submit" name="action" value="save">
                    {ado ? 'Update connection' : 'Connect Azure DevOps'}
                  </button>
                  {ado ? (
                    <button class="btn btn-sm" type="submit" name="action" value="test">
                      Test access
                    </button>
                  ) : null}
                  {ado ? (
                    <button class="btn btn-sm" type="submit" name="action" value="remove">
                      Disconnect
                    </button>
                  ) : null}
                </div>
              </form>
            </div>
          ) : null}

          {role === 'owner' ? (
            <div class="card card-pad" style="display:flex;flex-direction:column;gap:12px">
              <div class="integ-head">
                <span class="integ-mark" aria-hidden="true">JI</span>
                <div class="integ-title">
                  <div class="card-title">Jira</div>
                  {jira ? <span class="pill pill-active">Connected</span> : <span class="pill pill-muted">Not connected</span>}
                </div>
              </div>
              <div>
                <div class="card-note">
                  For delivery flows whose tickets live in Jira: STMA verifies the connection and
                  reads issue titles — it never writes to the tracker. Needs the site, the account
                  email, and an API token from{' '}
                  <span class="mono">id.atlassian.com/manage-profile/security/api-tokens</span>.
                </div>
              </div>
              {jira ? (
                <div class="factrow">
                  <span class="y">✓</span>
                  <span>
                    Connected to <b class="mono">{jira.site}</b> as {jira.email}
                  </span>
                </div>
              ) : null}
              <JiraTokenHelp />
              <form
                method="post"
                action={`/app/teams/${team.slug}/integrations/jira`}
                style="display:flex;flex-direction:column;gap:10px"
              >
                <label class="ifield">
                  <span>Site</span>
                  <input
                    class="in"
                    type="text"
                    name="site"
                    aria-label="Jira site, like acme.atlassian.net"
                    value={jira?.site ?? ''}
                    placeholder="acme.atlassian.net"
                  />
                </label>
                <label class="ifield">
                  <span>Account email</span>
                  <input
                    class="in"
                    type="email"
                    name="email"
                    aria-label="Atlassian account email"
                    value={jira?.email ?? ''}
                    placeholder="you@example.com"
                  />
                </label>
                <label class="ifield">
                  <span>API token</span>
                  <input
                    class="in"
                    type="password"
                    name="token"
                    autocomplete="off"
                    aria-label="Jira API token"
                    placeholder={jira ? 'Stored — type a new token only to replace it' : 'API token'}
                  />
                </label>
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                  <button class="btn btn-sm btn-primary" type="submit" name="action" value="save">
                    {jira ? 'Update connection' : 'Connect Jira'}
                  </button>
                  {jira ? (
                    <button class="btn btn-sm" type="submit" name="action" value="test">
                      Test access
                    </button>
                  ) : null}
                  {jira ? (
                    <button class="btn btn-sm" type="submit" name="action" value="remove">
                      Disconnect
                    </button>
                  ) : null}
                </div>
              </form>
            </div>
          ) : null}

          {role === 'owner' ? (
            <div class="card card-pad" style="display:flex;flex-direction:column;gap:12px" id="linear">
              <div class="integ-head">
                <span class="integ-mark" aria-hidden="true">LI</span>
                <div class="integ-title">
                  <div class="card-title">Linear</div>
                  {linear ? <span class="pill pill-active">Connected</span> : <span class="pill pill-muted">Not connected</span>}
                </div>
              </div>
              <div>
                <div class="card-note">
                  Browse open issues when assigning work and link an issue from Work. Only an owner can send
                  a previewed status or verification comment. Use a personal key from Linear's Settings → Account
                  → Security &amp; access. A team key narrows access to one team.
                </div>
              </div>
              {linear ? (
                <div class="factrow">
                  <span class="y">✓</span>
                  <span>
                    Connected to the <b class="mono">{linear.urlKey}</b> workspace
                    {linear.teamKey ? <>, team <b class="mono">{linear.teamKey}</b></> : ', every team the key can see'}
                  </span>
                </div>
              ) : null}
              <form
                method="post"
                action={`/app/teams/${team.slug}/integrations/linear`}
                style="display:flex;flex-direction:column;gap:10px"
              >
                <label class="ifield">
                  <span>API key</span>
                  <input
                    class="in"
                    type="password"
                    name="token"
                    autocomplete="off"
                    aria-label="Linear personal API key"
                    placeholder={linear ? 'Stored. Type a new key only to replace it' : 'lin_api_…'}
                  />
                </label>
                <label class="ifield">
                  <span>Team key (optional)</span>
                  <input
                    class="in"
                    type="text"
                    name="team_key"
                    aria-label="Linear team key, like ENG"
                    value={linear?.teamKey ?? ''}
                    placeholder="ENG"
                    maxlength={10}
                  />
                </label>
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                  <button class="btn btn-sm btn-primary" type="submit" name="action" value="save">
                    {linear ? 'Update connection' : 'Connect Linear'}
                  </button>
                  {linear ? (
                    <button class="btn btn-sm" type="submit" name="action" value="test">
                      Test access
                    </button>
                  ) : null}
                  {linear ? (
                    <button class="btn btn-sm" type="submit" name="action" value="remove">
                      Disconnect
                    </button>
                  ) : null}
                </div>
              </form>
              {linearLink ? <details><summary>Signed updates for linked Linear issues</summary>
                <p class="muted small">Create an Issue webhook in Linear for this endpoint. STMA rechecks each linked issue and leaves the Work contract unchanged.</p>
                <code style="overflow-wrap:anywhere">{env.baseUrl}/api/hooks/linear/{linearLink.id}</code>
                <form method="post" action={`/app/teams/${team.slug}/integrations/linear`}>
                  <label>Webhook signing secret<input class="in" name="secret" type="password" autocomplete="new-password" maxlength={512} /></label>
                  <button class="btn btn-sm" name="action" value="webhook">Enable signed updates</button>{' '}
                  <button class="btn btn-sm" name="action" value="disable_webhook">Disable updates</button>
                </form>
              </details> : null}
            </div>
          ) : null}

          {role === 'owner' ? (
            <div class="card card-pad" style="display:flex;flex-direction:column;gap:12px">
              <div class="integ-head">
                <span class="integ-mark" aria-hidden="true">CU</span>
                <div class="integ-title">
                  <div class="card-title">ClickUp</div>
                  {!env.clickup ? <span class="pill pill-muted">Not configured</span> : clickup ? (clickup.pausedAt ? <span class="pill pill-warn">Paused</span> : <span class="pill pill-active">Connected</span>) : <span class="pill pill-muted">Not connected</span>}
                </div>
              </div>
              <div>
                <div class="card-note">
                  Connect in ClickUp's own consent screen, then map each STMA project to one exact
                  ClickUp List. Agents can pick up tasks and report finishes or handoffs without
                  receiving your ClickUp credential.
                </div>
              </div>
              {!env.clickup ? (
                <div class="factrow">
                  <span class="n">·</span>
                  <span>ClickUp OAuth is not configured on this STMA server.</span>
                </div>
              ) : !clickup ? (
                <a
                  class="btn btn-sm btn-primary"
                  style="align-self:flex-start"
                  href={`/app/teams/${team.slug}/integrations/clickup/start`}
                >
                  Connect ClickUp
                </a>
              ) : (
                <>
                  <div class="factrow">
                    <span class={clickup.pausedAt ? 'n' : 'y'}>{clickup.pausedAt ? '·' : '✓'}</span>
                    <span>
                      {clickup.pausedAt ? (
                        <>
                          <b>Paused</b> since {new Date(clickup.pausedAt).toLocaleString()} —
                          connected to <b>{clickup.workspaceName}</b>, mappings kept, and STMA makes
                          no ClickUp call for this workspace until you resume.
                        </>
                      ) : (
                        <>
                          Connected to <b>{clickup.workspaceName}</b>. The access token is stored
                          encrypted and is never rendered or sent to an agent.
                        </>
                      )}
                    </span>
                  </div>
                  <div class="small muted">
                    {clickup.lastCheck ? (
                      <div>
                        Last checked {new Date(clickup.lastCheck.at).toLocaleString()} —{' '}
                        {clickup.lastCheck.ok
                          ? 'ClickUp answered.'
                          : `ClickUp refused (${clickup.lastCheck.error ?? 'unknown'}).`}
                      </div>
                    ) : (
                      <div>Not checked yet — press Test access.</div>
                    )}
                    {clickup.lastComment ? (
                      <div>
                        Last comment {new Date(clickup.lastComment.at).toLocaleString()} on{' '}
                        <span class="mono">{clickup.lastComment.task}</span> in{' '}
                        {clickup.lastComment.list} —{' '}
                        {clickup.lastComment.ok
                          ? 'delivered.'
                          : `not delivered (${clickup.lastComment.error ?? 'unknown'}).`}
                      </div>
                    ) : (
                      <div>No comment has been sent from this connection yet.</div>
                    )}
                    <div>
                      Comments are one attempt, after STMA has already recorded the run's own
                      event. ClickUp's comment endpoint takes no idempotency key, so a failed
                      delivery is reported here rather than retried — two comments about one finish
                      would be worse than none. A tracker never fails a run.
                    </div>
                  </div>
                  {clickupMappings.length ? (
                    <div class="small muted">
                      {clickupMappings.map((binding) => {
                        const project = teamProjects.find((row) => row.id === binding.projectId);
                        return (
                          <div class="row" style="justify-content:space-between;gap:8px">
                            <span>
                              <b>{project?.name ?? 'Deleted project'}</b> → {binding.listName}{' '}
                              <span class="mono">({binding.listId})</span>
                              {binding.projectExists ? null : (
                                <span style="color:var(--red)">
                                  {' '}
                                  — its STMA project is gone, so this mapping resolves to nothing.
                                </span>
                              )}
                            </span>
                            <form
                              method="post"
                              action={`/app/teams/${team.slug}/integrations/clickup/binding/remove`}
                              class="m0"
                            >
                              <input type="hidden" name="project_id" value={binding.projectId} />
                              <button class="btn btn-sm" type="submit">Remove mapping</button>
                            </form>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div class="small muted">Connected, but no project is mapped yet.</div>
                  )}
                  <form
                    method="post"
                    action={`/app/teams/${team.slug}/integrations/clickup/comments`}
                    class="row"
                  >
                    <button class="btn btn-sm" type="submit" name="comment_on_finish" value={clickup.commentOnFinish ? 'off' : 'on'}>
                      {clickup.commentOnFinish ? 'Stop commenting on finish' : 'Comment on finish'}
                    </button>
                    <span class="small muted">
                      {clickup.commentOnFinish
                        ? 'A finished or handed-off run comments on its mapped ClickUp task.'
                        : 'STMA reads ClickUp here but writes nothing back.'}
                    </span>
                  </form>
                  {clickupLists?.ok && teamProjects.length ? (
                    <form
                      method="post"
                      action={`/app/teams/${team.slug}/integrations/clickup/binding`}
                      style="display:flex;flex-direction:column;gap:10px"
                    >
                      <label class="small" for="clickup-project">STMA project</label>
                      <select class="in" id="clickup-project" name="project_id" required>
                        {teamProjects.map((project) => (
                          <option value={project.id}>{project.name}</option>
                        ))}
                      </select>
                      <label class="small" for="clickup-list">ClickUp List</label>
                      <select class="in" id="clickup-list" name="list_id" required>
                        {clickupLists.value.map((list) => (
                          <option value={list.id}>{list.path}</option>
                        ))}
                      </select>
                      <button class="btn btn-sm btn-primary" style="align-self:flex-start" type="submit">
                        Save project mapping
                      </button>
                    </form>
                  ) : clickup.pausedAt ? (
                    <div class="small muted">
                      Resume the connection to choose a List — a paused connection is not read.
                    </div>
                  ) : clickupLists && !clickupLists.ok ? (
                    <div class="small" style="color:var(--red)">
                      ClickUp Lists could not be loaded ({clickupLists.error}). Test or reconnect the connection.
                    </div>
                  ) : teamProjects.length === 0 ? (
                    <div class="small muted">Create an STMA project before choosing its ClickUp List.</div>
                  ) : null}
                  <form method="post" action={`/app/teams/${team.slug}/integrations/clickup`} class="row">
                    <button class="btn btn-sm" type="submit" name="action" value="test">Test access</button>
                    <button class="btn btn-sm" type="submit" name="action" value={clickup.pausedAt ? 'resume' : 'pause'}>
                      {clickup.pausedAt ? 'Resume' : 'Pause'}
                    </button>
                    <button class="btn btn-sm" type="submit" name="action" value="remove">Disconnect</button>
                  </form>
                  <div class="small muted">
                    Pausing keeps every mapping and the credential; disconnecting removes both.
                    Test access still calls ClickUp while paused — it is how you decide whether to
                    resume.
                  </div>
                </>
              )}
            </div>
          ) : null}
            </>
          ) : null}

          {tab === 'settings' ? (
          <div class="card card-pad" style="display:flex;flex-direction:column;gap:12px">
            <div>
              <div class="card-title">Danger zone</div>
              <div class="card-note">These actions take effect immediately.</div>
            </div>
            <div class="row" style="justify-content:space-between">
              <span class="small" style="color:var(--txt-2)">
                Leave this workspace. Everything you shared stays attributed to you.
              </span>
              <form
                method="post"
                action={`/app/teams/${team.slug}/leave`}
                class="m0"
                data-confirm={`You lose access to ${team.name} until someone invites you again. Snapshots, messages and activity you shared stay attributed to you.`}
                data-confirm-title={`Leave ${team.name}?`}
                data-confirm-action="Leave workspace"
              >
                <button class="btn btn-sm btn-danger" type="submit">
                  Leave workspace
                </button>
              </form>
            </div>
            {role === 'owner' ? (
              <div
                class="row"
                style="justify-content:space-between;border-top:1px solid var(--line-2);padding-top:12px"
              >
                <span class="small" style="color:var(--txt-2)">
                  Delete this workspace for all {members.length}{' '}
                  {members.length === 1 ? 'member' : 'members'}.
                </span>
                <form
                  method="post"
                  action={`/app/teams/${team.slug}/delete`}
                  class="m0"
                  data-confirm={`Every project, conversation, snapshot and the activity trail of ${team.name} is permanently deleted for all members. Personal tokens are not touched. This cannot be undone.`}
                  data-confirm-title={`Delete ${team.name}?`}
                  data-confirm-action="Delete workspace"
                >
                  <button class="btn btn-sm btn-danger" type="submit">
                    Delete workspace
                  </button>
                </form>
              </div>
            ) : null}
          </div>
          ) : null}
        </div>
      </div>
    </AppLayout>,
    refused ? 422 : 200,
  );
}

dashboardRoutes.get('/app/teams/:slug', (c) => renderTeamPage(c));

// ------------------------------------------------------- membership lifecycle

dashboardRoutes.post('/app/teams/:slug/leave', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found) return c.notFound();
  if (found.role === 'owner' && (await ownerCount(db, found.team.id)) <= 1) {
    return c.redirect(
      `/app/teams/${found.team.slug}?tab=settings&error=${encodeURIComponent(
        'You are the only owner of this workspace. Delete it instead, or make another member an owner first.',
      )}`,
    );
  }
  const mutation = await mutateWorkspaceMembership(db, { teamId: found.team.id, actorId: user.id, targetId: user.id, nextRole: null });
  if (!mutation.ok) return c.redirect(`/app/teams/${found.team.slug}?tab=settings&error=${encodeURIComponent('The membership changed, or you are the last owner. Refresh and try again.')}`);
  await recordMembershipChange(db, {
    teamId: found.team.id,
    teamSlug: found.team.slug,
    action: 'removed',
    subjectId: user.id,
    subjectLabel: user.username,
    previousRole: found.role,
    nextRole: null,
    source: 'self',
    route: 'POST /app/teams/:slug/leave',
    actorId: user.id,
    actorLabel: user.username,
    // Asked even though the route refuses a last owner two checks up: a member
    // can still leave a workspace that the organization path already left with
    // no owner, and the column must mean the same thing whichever route wrote
    // the row.
    leftOwnerless: await hasNoOwner(db, found.team.id),
  });
  await c.get('lifecycle').teamMemberCountChanged?.({ db, teamId: found.team.id });
  await track(db, {
    teamId: found.team.id,
    userId: user.id,
    action: 'member_left',
    detail: `${user.username} left the workspace`,
  });
  return c.redirect(`/app?ok=${encodeURIComponent(`You left ${found.team.name}.`)}`);
});

/**
 * Promotion and demotion. Only owners may call it, and the team must always keep
 * at least one owner — checked against the database, not the rendered page, so a
 * stale tab or a hand-rolled POST cannot empty the role.
 */
dashboardRoutes.post('/app/teams/:slug/members/:userId/role', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found) return c.notFound();
  if (found.role !== 'owner') return c.text('Only an owner of the workspace can change roles.', 403);
  const body = await c.req.parseBody();
  const role = body.role === 'owner' ? 'owner' : body.role === 'member' ? 'member' : null;
  if (!role) return c.notFound();
  const targetId = c.req.param('userId');
  if (!UUID_RE.test(targetId)) return c.notFound();
  const targetRows = await db
    .select({ username: users.username, role: memberships.role })
    .from(memberships)
    .innerJoin(users, eq(memberships.userId, users.id))
    .where(and(eq(memberships.teamId, found.team.id), eq(memberships.userId, targetId)))
    .limit(1);
  const target = targetRows[0];
  if (!target) return c.notFound();
  const back = `/app/teams/${found.team.slug}?tab=people`;
  if (target.role === role) return c.redirect(back);
  // Demoting the last owner — themselves or anyone else — would leave the team
  // with no one able to invite, remove, publish policy or delete it.
  if (role === 'member' && (await ownerCount(db, found.team.id)) <= 1) {
    return c.redirect(
      `${back}&error=${encodeURIComponent(
        'A workspace needs at least one owner. Make another member an owner first.',
      )}`,
    );
  }
  const mutation = await mutateWorkspaceMembership(db, { teamId: found.team.id, actorId: user.id, targetId, nextRole: role });
  if (!mutation.ok) return c.redirect(`${back}&error=${encodeURIComponent('The membership changed, or this would remove the last owner. Refresh and try again.')}`);
  target.role = mutation.previousRole;
  const self = targetId === user.id;
  await recordMembershipChange(db, {
    teamId: found.team.id,
    teamSlug: found.team.slug,
    action: 'role_changed',
    subjectId: targetId,
    subjectLabel: target.username,
    previousRole: target.role,
    nextRole: role,
    source: self ? 'self' : 'owner',
    route: 'POST /app/teams/:slug/members/:userId/role',
    actorId: user.id,
    actorLabel: user.username,
  });
  await track(db, {
    teamId: found.team.id,
    userId: user.id,
    action: role === 'owner' ? 'member_promoted' : 'member_demoted',
    detail:
      role === 'owner'
        ? `${target.username} was made an owner by ${user.username}`
        : self
          ? `${user.username} stepped down to member`
          : `${target.username} was demoted to member by ${user.username}`,
  });
  const ok =
    role === 'owner'
      ? `${target.username} is now an owner.`
      : self
        ? `You are now a member of ${found.team.name}.`
        : `${target.username} is now a member.`;
  return c.redirect(`${back}&ok=${encodeURIComponent(ok)}`);
});

dashboardRoutes.post('/app/teams/:slug/members/:userId/remove', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found) return c.notFound();
  if (found.role !== 'owner') return c.text('Only an owner of the workspace can remove people.', 403);
  const targetId = c.req.param('userId');
  if (!UUID_RE.test(targetId)) return c.notFound();
  if (targetId === user.id) {
    return c.redirect(
      `/app/teams/${found.team.slug}?tab=people&error=${encodeURIComponent(
        'You cannot remove yourself. Leave the workspace or delete it instead.',
      )}`,
    );
  }
  const targetRows = await db
    .select({ username: users.username, role: memberships.role })
    .from(memberships)
    .innerJoin(users, eq(memberships.userId, users.id))
    .where(and(eq(memberships.teamId, found.team.id), eq(memberships.userId, targetId)))
    .limit(1);
  const target = targetRows[0];
  if (!target) return c.notFound();
  const mutation = await mutateWorkspaceMembership(db, { teamId: found.team.id, actorId: user.id, targetId, nextRole: null });
  if (!mutation.ok) return c.redirect(`/app/teams/${found.team.slug}?tab=people&error=${encodeURIComponent('The membership changed, or this would remove the last owner. Refresh and try again.')}`);
  target.role = mutation.previousRole;
  await recordMembershipChange(db, {
    teamId: found.team.id,
    teamSlug: found.team.slug,
    action: 'removed',
    subjectId: targetId,
    subjectLabel: target.username,
    previousRole: target.role,
    nextRole: null,
    source: 'owner',
    route: 'POST /app/teams/:slug/members/:userId/remove',
    actorId: user.id,
    actorLabel: user.username,
    leftOwnerless: await hasNoOwner(db, found.team.id),
  });
  await c.get('lifecycle').teamMemberCountChanged?.({ db, teamId: found.team.id });
  await track(db, {
    teamId: found.team.id,
    userId: user.id,
    action: 'member_removed',
    detail: `${target.username} was removed by ${user.username}`,
  });
  return c.redirect(
    `/app/teams/${found.team.slug}?tab=people&ok=${encodeURIComponent(`${target.username} was removed from the workspace.`)}`,
  );
});

dashboardRoutes.post('/app/teams/:slug/delete', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found) return c.notFound();
  if (found.role !== 'owner') return c.text('Only an owner of the workspace can delete it.', 403);
  const teamId = found.team.id;
  const deletion = await c.get('lifecycle').beforeTeamDelete?.({ db, teamId });
  if (deletion && !deletion.ok) {
    return c.redirect(
      `/app/teams/${found.team.slug}?tab=settings&error=${encodeURIComponent(deletion.message)}`,
    );
  }
  await db.transaction(async (tx) => {
    await deleteWorkspaceSessions(tx, teamId);
    await tx.delete(snapshots).where(eq(snapshots.teamId, teamId));
    await tx.delete(activity).where(eq(activity.teamId, teamId));
    await tx.delete(invites).where(eq(invites.teamId, teamId));
    const teamRunIds = tx
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(eq(agentRuns.teamId, teamId));
    await tx.delete(workClaims).where(inArray(workClaims.runId, teamRunIds));
    await tx.delete(agentEvents).where(inArray(agentEvents.runId, teamRunIds));
    await tx.delete(policyReceipts).where(inArray(policyReceipts.runId, teamRunIds));
    await tx.delete(agentRuns).where(eq(agentRuns.teamId, teamId));
    await tx.delete(policyBundles).where(eq(policyBundles.teamId, teamId));
    await tx.delete(environmentBaselines).where(eq(environmentBaselines.teamId, teamId));
    // Delete before projects: project FKs become NULL on deletion, which could
    // transiently collide with the unique team-wide active-flow scope.
    await tx.delete(deliveryFlows).where(eq(deliveryFlows.teamId, teamId));
    await tx.delete(projects).where(eq(projects.teamId, teamId));
    // Every membership goes, and this is the one removal `lib/memberships`
    // deliberately does not record: `membership_changes` cascades with `teams`,
    // so a row written here would be deleted three statements later by this
    // same transaction. Writing it anyway would put a lie in the code and a
    // promise of completeness on the operator's page that nothing keeps. The
    // workspace's absence is the answer to why nobody is in it.
    await tx.delete(memberships).where(eq(memberships.teamId, teamId));
    await tx.delete(teams).where(eq(teams.id, teamId));
  });
  return c.redirect(`/app?ok=${encodeURIComponent(`The workspace ${found.team.name} was deleted.`)}`);
});

dashboardRoutes.post('/app/teams/:slug/settings', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const env = c.get('env');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  const body = await c.req.parseBody();
  const raw = typeof body.webhook_url === 'string' ? body.webhook_url.trim().slice(0, 500) : '';
  if (raw && !isSafeWebhookUrl(raw, env.nodeEnv === 'production')) {
    return c.redirect(
      `/app/teams/${found.team.slug}?tab=integrations&error=${encodeURIComponent('Webhook URL must be a public https:// address.')}`,
    );
  }
  await db.update(teams).set({ webhookUrl: raw || null }).where(eq(teams.id, found.team.id));
  return c.redirect(`/app/teams/${found.team.slug}?tab=integrations`);
});

/**
 * Connect, test or disconnect the team's GitHub repository.
 *
 * "Test access" is a real request against the repository rather than a format
 * check: a token that cannot read the issues fails silently at exactly the
 * moment an agent needed it, and an owner deserves to learn that here.
 */
dashboardRoutes.post('/app/teams/:slug/integrations/github', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const env = c.get('env');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  const body = await c.req.parseBody();
  const action = typeof body.action === 'string' ? body.action : 'save';
  const slug = found.team.slug;
  const back = (query: string) => c.redirect(`/app/teams/${slug}?tab=integrations&${query}`);
  const existing = await githubForTeam(db, found.team.id);

  if (action === 'remove') {
    await removeGithubIntegration(db, found.team.id, user.id);
    void track(db, {
      teamId: found.team.id,
      userId: user.id,
      action: 'integration_removed',
      detail: 'github',
    });
    return back(`ok=${encodeURIComponent('GitHub repository disconnected.')}`);
  }

  if (action === 'test') {
    if (!existing) return back(`error=${encodeURIComponent('Connect a repository first.')}`);
    const issues = await listOpenIssues(env, existing, 1);
    return issues.ok
      ? back(
          `ok=${encodeURIComponent(`${existing.repo} is reachable — ${issues.value.length > 0 ? `newest open issue is #${issues.value[0]!.number}` : 'nothing open right now'}.`)}`,
        )
      : back(
          `error=${encodeURIComponent(`GitHub refused the request (${issues.error}). Check the repository name and that the token can read its issues.`)}`,
        );
  }

  const repo = typeof body.repo === 'string' ? body.repo : '';
  // An empty token field on an existing connection means "keep the one you have" —
  // the field is a password input that never renders its value back.
  const typed = typeof body.token === 'string' ? body.token.trim() : '';
  const token = typed || existing?.token || '';
  const githubLimits = await effectiveLimits(db, found.team, env.hosted);
  if (githubLimits.readOnly) return back('error=Evaluation%20ended.%20Connections%20remain%20readable.');
  if (repo !== existing?.repo && githubLimits.maxIntegrations !== null && await countIntegrations(db, found.team.id) >= githubLimits.maxIntegrations) return back('error=Repository%20connection%20limit%20reached.');
  const saved = await saveGithubIntegration(db, {
    teamId: found.team.id,
    userId: user.id,
    repo,
    token,
    commentOnFinish: typeof body.comment_on_finish === 'string' && body.comment_on_finish !== '',
  });
  if (!saved.ok) return back(`error=${encodeURIComponent(saved.error)}`);
  void track(db, {
    teamId: found.team.id,
    userId: user.id,
    action: 'integration_saved',
    detail: `github: ${saved.repo}`,
  });
  return back(
    `ok=${encodeURIComponent(`Connected to ${saved.repo}. Ask an agent to call list_issues to confirm.`)}`,
  );
});

/**
 * The Azure DevOps and Jira connections, same shape as GitHub's: owner-only,
 * empty token means keep the stored one, and the token never renders back.
 * A *new* provider counts against the plan's maxIntegrations; updating or
 * removing an existing one never does.
 */
async function integrationRoomFor(
  db: Db,
  hosted: boolean,
  teamId: string,
  plan: string | null,
  provider: 'azure-devops' | 'jira' | 'clickup' | 'linear',
): Promise<string | null> {
  const existing = await integrationFor(db, teamId, provider);
  if ((await effectiveLimits(db, { id: teamId, plan }, hosted)).readOnly) return 'Evaluation ended. Existing integrations remain readable; new paid work requires an explicit upgrade.';
  if (existing) return null;
  const allowance = (await effectiveLimits(db, { id: teamId, plan }, hosted)).maxIntegrations;
  if (allowance === null) return null;
  const used = await countIntegrations(db, teamId);
  if (used < allowance) return null;
  return `This team's ${plan ?? 'free'} plan connects ${allowance} provider${allowance === 1 ? '' : 's'} and ${used} ${used === 1 ? 'is' : 'are'} already connected. Disconnect one first, or upgrade.`;
}

const CLICKUP_CONNECT_COOKIE = 'clickup_connect';
const CLICKUP_PENDING_COOKIE = 'clickup_pending';

async function persistClickupWorkspace(
  db: Db,
  input: {
    teamId: string;
    userId: string;
    workspaceId: string;
    workspaceName: string;
    token: string;
  },
) {
  const existing = await clickupConnectionForTeam(db, input.teamId);
  if (existing && existing.workspaceId !== input.workspaceId) {
    await removeIntegration(db, input.teamId, 'clickup', existing.workspaceId, {
      actorId: input.userId,
      action: 'integration_disconnected',
    });
  }
  const sameWorkspace = existing?.workspaceId === input.workspaceId;
  await saveIntegration(db, {
    teamId: input.teamId,
    userId: input.userId,
    provider: 'clickup',
    locator: input.workspaceId,
    token: input.token,
    commentOnFinish: existing?.commentOnFinish ?? true,
    config: {
      workspaceName: input.workspaceName,
      // A re-authorization of the same workspace keeps explicit mappings. A
      // different workspace cannot inherit list IDs that mean something else.
      bindings: sameWorkspace ? existing.bindings : [],
      // Re-authorizing is how somebody fixes a connection they paused, so it
      // resumes. Nothing else would: the pause has no expiry and the Resume
      // button sits under a card they just replaced.
      pausedAt: null,
    },
    audit: { actorId: input.userId, action: 'integration_connected' },
  });
}

dashboardRoutes.get('/app/teams/:slug/integrations/clickup/start', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const env = c.get('env');
  if (!env.clickup) return c.notFound();
  const found = await teamForMember(c.get('db'), c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  const full = await integrationRoomFor(
    c.get('db'),
    env.hosted,
    found.team.id,
    found.team.plan,
    'clickup',
  );
  if (full) {
    return c.redirect(
      `/app/teams/${found.team.slug}?tab=integrations&error=${encodeURIComponent(full)}`,
    );
  }
  const state = randomCode(18);
  setCookie(
    c,
    CLICKUP_CONNECT_COOKIE,
    Buffer.from(
      JSON.stringify({ state, teamId: found.team.id, teamSlug: found.team.slug, userId: user.id }),
    ).toString('base64url'),
    {
      httpOnly: true,
      sameSite: 'Lax',
      secure: env.baseUrl.startsWith('https://'),
      path: '/',
      maxAge: 600,
    },
  );
  return c.redirect(clickupAuthorizeUrl(env, state));
});

dashboardRoutes.get('/auth/clickup/callback', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const env = c.get('env');
  if (!env.clickup) return c.notFound();
  const raw = getCookie(c, CLICKUP_CONNECT_COOKIE);
  deleteCookie(c, CLICKUP_CONNECT_COOKIE, { path: '/' });
  let saved:
    | { state: string; teamId: string; teamSlug: string; userId: string }
    | undefined;
  try {
    saved = raw
      ? (JSON.parse(Buffer.from(raw, 'base64url').toString()) as typeof saved)
      : undefined;
  } catch {
    saved = undefined;
  }
  const back = (message: string) =>
    c.redirect(
      `/app/teams/${saved?.teamSlug ?? ''}?tab=integrations&error=${encodeURIComponent(message)}`,
    );
  if (
    !saved ||
    saved.userId !== user.id ||
    saved.state !== c.req.query('state') ||
    !c.req.query('code')
  ) {
    return back('ClickUp authorization was cancelled or expired. Nothing was changed.');
  }
  const found = await teamForMember(c.get('db'), saved.teamSlug, user.id);
  if (!found || found.role !== 'owner' || found.team.id !== saved.teamId) return c.notFound();
  const token = await exchangeClickupCode(env, c.req.query('code')!);
  if (!token.ok) return back(`ClickUp authorization failed (${token.error}). Nothing was saved.`);
  const workspaces = await getClickupWorkspaces(env, token.value);
  if (!workspaces.ok || workspaces.value.length === 0) {
    return back(
      `ClickUp did not return an authorized workspace${workspaces.ok ? '' : ` (${workspaces.error})`}. Nothing was saved.`,
    );
  }
  if (workspaces.value.length === 1) {
    const workspace = workspaces.value[0]!;
    await persistClickupWorkspace(c.get('db'), {
      teamId: found.team.id,
      userId: user.id,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      token: token.value,
    });
    void track(c.get('db'), {
      teamId: found.team.id,
      userId: user.id,
      action: 'integration_saved',
      detail: `clickup: ${workspace.name}`,
    });
    return c.redirect(
      `/app/teams/${found.team.slug}?tab=integrations&ok=${encodeURIComponent(`Connected to ClickUp workspace ${workspace.name}. Now map a project to a List.`)}`,
    );
  }

  setCookie(
    c,
    CLICKUP_PENDING_COOKIE,
    sealClickupPending(env, {
      token: token.value,
      userId: user.id,
      teamId: found.team.id,
      teamSlug: found.team.slug,
      workspaces: workspaces.value,
      expiresAt: Date.now() + 10 * 60_000,
    }),
    {
      httpOnly: true,
      sameSite: 'Lax',
      secure: env.baseUrl.startsWith('https://'),
      path: '/',
      maxAge: 600,
    },
  );
  return c.html(
    <AppLayout user={user} active="team" title="Choose ClickUp workspace">
      <div class="card card-pad" style="max-width:640px;display:flex;flex-direction:column;gap:14px">
        <h2 class="title m0">Choose one ClickUp workspace</h2>
        <p class="m0 sub">Only the workspace you choose will be connected to {found.team.name}.</p>
        <form method="post" action={`/app/teams/${found.team.slug}/integrations/clickup/workspace`}>
          {workspaces.value.map((workspace, index) => (
            <label class="checkrow">
              <input type="radio" name="workspace_id" value={workspace.id} checked={index === 0} />
              <span class="checkrow-label">{workspace.name}</span>
            </label>
          ))}
          <button class="btn btn-primary" type="submit">Connect selected workspace</button>
        </form>
      </div>
    </AppLayout>,
  );
});

dashboardRoutes.post('/app/teams/:slug/integrations/clickup/workspace', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const env = c.get('env');
  const raw = getCookie(c, CLICKUP_PENDING_COOKIE);
  deleteCookie(c, CLICKUP_PENDING_COOKIE, { path: '/' });
  const pending = raw ? openClickupPending(env, raw) : null;
  const found = await teamForMember(c.get('db'), c.req.param('slug'), user.id);
  if (
    !pending ||
    !found ||
    found.role !== 'owner' ||
    pending.userId !== user.id ||
    pending.teamId !== found.team.id ||
    pending.teamSlug !== found.team.slug
  ) {
    return c.notFound();
  }
  const body = await c.req.parseBody();
  const workspace = pending.workspaces.find((row) => row.id === body.workspace_id);
  if (!workspace) {
    return c.redirect(
      `/app/teams/${found.team.slug}?tab=integrations&error=${encodeURIComponent('Choose one of the workspaces ClickUp authorized. Nothing was saved.')}`,
    );
  }
  await persistClickupWorkspace(c.get('db'), {
    teamId: found.team.id,
    userId: user.id,
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    token: pending.token,
  });
  void track(c.get('db'), { teamId: found.team.id, userId: user.id, action: 'integration_saved', detail: `clickup: ${workspace.name}` });
  return c.redirect(
    `/app/teams/${found.team.slug}?tab=integrations&ok=${encodeURIComponent(`Connected to ClickUp workspace ${workspace.name}. Now map a project to a List.`)}`,
  );
});

dashboardRoutes.post('/app/teams/:slug/integrations/clickup/binding', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const env = c.get('env');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  const connection = await clickupConnectionForTeam(db, found.team.id);
  if (!connection) return c.notFound();
  const body = await c.req.parseBody();
  const lists = await listClickupLists(env, connection.token, connection.workspaceId);
  const list = lists.ok ? lists.value.find((row) => row.id === body.list_id) : undefined;
  if (!list) {
    return c.redirect(
      `/app/teams/${found.team.slug}?tab=integrations&error=${encodeURIComponent('That List is not available in the connected ClickUp workspace. Refresh and choose again.')}`,
    );
  }
  const savedBinding = await saveClickupBinding(db, {
    teamId: found.team.id,
    userId: user.id,
    projectId: typeof body.project_id === 'string' ? body.project_id : '',
    listId: list.id,
    listName: list.name,
  });
  if (!savedBinding.ok) {
    return c.redirect(
      `/app/teams/${found.team.slug}?tab=integrations&error=${encodeURIComponent(savedBinding.error)}`,
    );
  }
  void track(db, { teamId: found.team.id, userId: user.id, action: 'integration_binding_saved', detail: `clickup: ${list.id}` });
  return c.redirect(
    `/app/teams/${found.team.slug}?tab=integrations&ok=${encodeURIComponent(`Project mapped to ClickUp List ${list.name}.`)}`,
  );
});

/** Drop one project's ClickUp mapping, keeping the connection and the rest. */
dashboardRoutes.post('/app/teams/:slug/integrations/clickup/binding/remove', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  const body = await c.req.parseBody();
  const removed = await removeClickupBinding(db, {
    teamId: found.team.id,
    userId: user.id,
    projectId: typeof body.project_id === 'string' ? body.project_id : '',
  });
  const back = (key: 'ok' | 'error', message: string) =>
    c.redirect(`/app/teams/${found.team.slug}?tab=integrations&${key}=${encodeURIComponent(message)}`);
  if (!removed.ok) return back('error', removed.error);
  void track(db, {
    teamId: found.team.id,
    userId: user.id,
    action: 'integration_binding_removed',
    detail: 'clickup',
  });
  return back('ok', `Mapping to ClickUp List ${removed.listName} removed. The connection is untouched.`);
});

/**
 * Commenting on its own switch.
 *
 * It used to ride the mapping form, so turning writes off meant re-choosing a
 * project and a List — the one moment somebody wants to stop STMA writing into
 * their tracker was the moment they had to reconfigure it.
 */
dashboardRoutes.post('/app/teams/:slug/integrations/clickup/comments', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  const body = await c.req.parseBody();
  const on = body.comment_on_finish === 'on';
  const saved = await setClickupCommentOnFinish(db, {
    teamId: found.team.id,
    userId: user.id,
    commentOnFinish: on,
  });
  const back = (key: 'ok' | 'error', message: string) =>
    c.redirect(`/app/teams/${found.team.slug}?tab=integrations&${key}=${encodeURIComponent(message)}`);
  if (!saved.ok) return back('error', saved.error);
  void track(db, {
    teamId: found.team.id,
    userId: user.id,
    action: 'integration_scope_changed',
    detail: `clickup: comments ${on ? 'on' : 'off'}`,
  });
  return back(
    'ok',
    on
      ? 'STMA will comment on the mapped ClickUp task when a run finishes or is handed off.'
      : 'STMA will not write to ClickUp. Reads and task pickers are unchanged.',
  );
});

dashboardRoutes.post('/app/teams/:slug/integrations/clickup', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const env = c.get('env');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  const body = await c.req.parseBody();
  const back = (key: 'ok' | 'error', message: string) =>
    c.redirect(`/app/teams/${found.team.slug}?tab=integrations&${key}=${encodeURIComponent(message)}`);
  if (body.action === 'remove') {
    await removeIntegration(db, found.team.id, 'clickup', undefined, {
      actorId: user.id,
      action: 'integration_disconnected',
    });
    void track(db, { teamId: found.team.id, userId: user.id, action: 'integration_removed', detail: 'clickup' });
    return back('ok', 'ClickUp disconnected from STMA. You can also revoke the app in ClickUp settings.');
  }
  if (body.action === 'pause' || body.action === 'resume') {
    const paused = body.action === 'pause';
    const saved = await setClickupPaused(db, { teamId: found.team.id, userId: user.id, paused });
    if (!saved.ok) return back('error', saved.error);
    void track(db, {
      teamId: found.team.id,
      userId: user.id,
      // The same word the tamper-evident chain writes, so a reader comparing
      // the feed with the audit export is not told two different stories.
      action: 'integration_scope_changed',
      detail: `clickup: ${paused ? 'paused' : 'resumed'}`,
    });
    return back(
      'ok',
      paused
        ? 'ClickUp paused. Mappings and the credential are kept; STMA makes no ClickUp call for this workspace until you resume.'
        : 'ClickUp resumed. Existing project mappings are in effect again.',
    );
  }
  const connection = await clickupConnectionForTeam(db, found.team.id);
  if (!connection) return back('error', 'Connect ClickUp first.');
  // Deliberately still called while paused: this is the button somebody presses
  // to decide whether to resume, and it is a person acting rather than STMA
  // acting on their behalf.
  const workspaces = await getClickupWorkspaces(env, connection.token);
  const ok = workspaces.ok && workspaces.value.some((row) => row.id === connection.workspaceId);
  const error = workspaces.ok ? 'workspace_not_authorized' : workspaces.error;
  // Stored, not just flashed — the same rule Azure DevOps and Jira follow, so
  // the card can say when it was last known good instead of nothing at all.
  await recordClickupCheck(db, {
    teamId: found.team.id,
    userId: user.id,
    check: { ok, at: new Date().toISOString(), ...(ok ? {} : { error }) },
  });
  return ok
    ? back('ok', `${connection.workspaceName} is reachable; ${connection.bindings.length} project mapping(s) are stored.`)
    : back('error', `ClickUp refused the connection (${error}). Reconnect it.`);
});

dashboardRoutes.post('/app/teams/:slug/integrations/azure-devops', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const env = c.get('env');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  const body = await c.req.parseBody();
  const action = typeof body.action === 'string' ? body.action : 'save';
  // The same form lives on the team page and the delivery page (where the PAT
  // is needed at the moment of applying); come back to whichever sent it.
  const returnFlow =
    typeof body.flow_id === 'string' && UUID_RE.test(body.flow_id) ? body.flow_id : null;
  const back = (query: string) =>
    c.redirect(
      body.return_to === 'delivery'
        ? `/app/teams/${found.team.slug}/delivery?${returnFlow ? `flow=${returnFlow}&` : ''}${query}`
        : `/app/teams/${found.team.slug}?tab=integrations&${query}`,
    );
  const existing = await integrationFor(db, found.team.id, 'azure-devops');

  if (action === 'remove') {
    await removeIntegration(db, found.team.id, 'azure-devops', undefined, {
      actorId: user.id,
      action: 'integration_disconnected',
    });
    void track(db, { teamId: found.team.id, userId: user.id, action: 'integration_removed', detail: 'azure-devops' });
    return back(`ok=${encodeURIComponent('Azure DevOps disconnected.')}`);
  }
  if (action === 'test') {
    const config = await adoForTeam(db, found.team.id);
    if (!config) return back(`error=${encodeURIComponent('Connect Azure DevOps first.')}`);
    const health = await adoHealth(env, config);
    // The verdict is stored, not just flashed: the delivery page shows the
    // connection's last known state next to the Apply button.
    await saveIntegration(db, {
      teamId: found.team.id,
      userId: user.id,
      provider: 'azure-devops',
      locator: adoLocator(config),
      token: config.token,
      config: { lastCheck: health },
    });
    return health.ok
      ? back(
          `ok=${encodeURIComponent(
            health.empty
              ? `${adoLocator(config)} is reachable. The repository is empty — applying a flow will create the branch with the pipeline file as its first commit.`
              : `${adoLocator(config)} is reachable — default branch ${health.defaultBranch}.`,
          )}`,
        )
      : back(`error=${encodeURIComponent(describeAdoFailure(health.error ?? 'request_failed'))}`);
  }

  const parsed = parseAdoLocator(typeof body.locator === 'string' ? body.locator : '');
  if (!parsed) {
    return back(
      `error=${encodeURIComponent('The repository must look like organization/project/repo — all three, or a pasted dev.azure.com URL.')}`,
    );
  }
  const typed = typeof body.token === 'string' ? body.token.trim() : '';
  const token = typed || existing?.token || '';
  if (!token) return back(`error=${encodeURIComponent('A personal access token is required.')}`);
  const full = await integrationRoomFor(db, env.hosted, found.team.id, found.team.plan, 'azure-devops');
  if (full) return back(`error=${encodeURIComponent(full)}`);
  // Verify at the moment of saving — a connection that fails three days later
  // at apply time is this exact check, deferred to the worst moment. A failed
  // check still saves (retyping a 90-character locator is the wrong penance);
  // the message and the stored health say plainly what is wrong.
  const health = await adoHealth(env, { ...parsed, token });
  await saveIntegration(db, {
    teamId: found.team.id,
    userId: user.id,
    provider: 'azure-devops',
    locator: adoLocator(parsed),
    token,
    config: { lastCheck: health },
    audit: { actorId: user.id, action: 'integration_connected' },
  });
  void track(db, {
    teamId: found.team.id,
    userId: user.id,
    action: 'integration_saved',
    detail: `azure-devops: ${adoLocator(parsed)} (${health.ok ? 'verified' : health.error})`,
  });
  if (!health.ok) {
    return back(
      `error=${encodeURIComponent(`Saved, but the connection check failed. ${describeAdoFailure(health.error ?? 'request_failed')}`)}`,
    );
  }
  return back(
    `ok=${encodeURIComponent(
      health.empty
        ? `Connected to ${adoLocator(parsed)} and verified. The repository is empty — applying a flow will create the branch with the pipeline file as its first commit.`
        : `Connected to ${adoLocator(parsed)} and verified — default branch ${health.defaultBranch}. Apply a delivery flow when ready.`,
    )}`,
  );
});

/**
 * Linear, same shape as Jira: owner-only, verified at the form, an empty key
 * keeps the stored one, and the key never renders back. One connection per
 * workspace, stored under the Linear workspace the key opens.
 */
dashboardRoutes.post('/app/teams/:slug/integrations/linear', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const env = c.get('env');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  const body = await c.req.parseBody();
  const action = typeof body.action === 'string' ? body.action : 'save';
  const back = (query: string) => c.redirect(`/app/teams/${found.team.slug}?tab=integrations&${query}#linear`);
  const existing = await linearForTeam(db, found.team.id);
  if (action === 'webhook' || action === 'disable_webhook') {
    const secret = action === 'disable_webhook' ? null : typeof body.secret === 'string' ? body.secret.trim() : '';
    const saved = await configureLinearHook(db, found.team.id, secret).catch(() => false);
    if (!saved) return back('error=Check+the+Linear+connection%2C+signing+secret+and+server+integration+encryption+key.');
    void track(db, { teamId: found.team.id, userId: user.id, action: 'integration_saved', detail: 'linear webhook ' + (secret ? 'enabled' : 'disabled') });
    return back('ok=Linear+webhook+settings+updated.');
  }

  if (action === 'remove') {
    await removeIntegration(db, found.team.id, 'linear', undefined, { actorId: user.id, action: 'integration_disconnected' });
    void track(db, { teamId: found.team.id, userId: user.id, action: 'integration_removed', detail: 'linear' });
    return back(`ok=${encodeURIComponent('Linear disconnected.')}`);
  }
  if (action === 'test') {
    if (!existing) return back(`error=${encodeURIComponent('Connect Linear first.')}`);
    const check = await checkLinearConnection(env, existing.token);
    await saveIntegration(db, {
      teamId: found.team.id,
      userId: user.id,
      provider: 'linear',
      locator: existing.urlKey,
      token: existing.token,
      config: { teamKey: existing.teamKey, lastCheck: { ok: check.ok, at: new Date().toISOString(), ...(check.ok ? {} : { error: check.error }) } },
    });
    return check.ok
      ? back(`ok=${encodeURIComponent(`Linear answered: the key belongs to ${check.value.viewer} in ${check.value.organization}.`)}`)
      : back(`error=${encodeURIComponent(describeLinearFailure(check.error))}`);
  }

  const typedTeam = typeof body.team_key === 'string' ? body.team_key : '';
  const teamKey = normalizeLinearTeamKey(typedTeam);
  if (typedTeam.trim() && !teamKey) {
    return back(`error=${encodeURIComponent('A Linear team key is letters and digits, starting with a letter, like ENG.')}`);
  }
  const typed = typeof body.token === 'string' ? body.token.trim() : '';
  const token = typed || existing?.token || '';
  if (!token) return back(`error=${encodeURIComponent('A Linear API key is required.')}`);
  const full = await integrationRoomFor(db, env.hosted, found.team.id, found.team.plan, 'linear');
  if (full) return back(`error=${encodeURIComponent(full)}`);
  // Verified while the person is still at the form, and the workspace the key
  // opens is what the connection is stored under, so it cannot be typed wrong.
  const check = await checkLinearConnection(env, token);
  if (!check.ok) return back(`error=${encodeURIComponent(`Not saved. ${describeLinearFailure(check.error)}`)}`);
  if (existing && existing.urlKey !== check.value.urlKey) {
    await removeIntegration(db, found.team.id, 'linear', existing.urlKey, { actorId: user.id, action: 'integration_disconnected' });
  }
  await saveIntegration(db, {
    teamId: found.team.id,
    userId: user.id,
    provider: 'linear',
    locator: check.value.urlKey,
    token,
    config: { teamKey, lastCheck: { ok: true, at: new Date().toISOString() } },
    audit: { actorId: user.id, action: existing ? 'integration_scope_changed' : 'integration_connected' },
  });
  void track(db, { teamId: found.team.id, userId: user.id, action: 'integration_saved', detail: `linear: ${check.value.urlKey}${teamKey ? ` (${teamKey})` : ''}` });
  return back(
    `ok=${encodeURIComponent(`Connected to the ${check.value.organization} Linear workspace as ${check.value.viewer}${teamKey ? `, reading the ${teamKey} team` : ''}.`)}`,
  );
});

dashboardRoutes.post('/app/teams/:slug/integrations/jira', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const env = c.get('env');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  const body = await c.req.parseBody();
  const action = typeof body.action === 'string' ? body.action : 'save';
  const back = (query: string) =>
    c.redirect(`/app/teams/${found.team.slug}?tab=integrations&${query}`);
  const existing = await integrationFor(db, found.team.id, 'jira');

  if (action === 'remove') {
    await removeIntegration(db, found.team.id, 'jira', undefined, {
      actorId: user.id,
      action: 'integration_disconnected',
    });
    void track(db, { teamId: found.team.id, userId: user.id, action: 'integration_removed', detail: 'jira' });
    return back(`ok=${encodeURIComponent('Jira disconnected.')}`);
  }
  if (action === 'test') {
    const config = await jiraForTeam(db, found.team.id);
    if (!config) return back(`error=${encodeURIComponent('Connect Jira first.')}`);
    const check = await checkJiraConnection(env, config);
    await saveIntegration(db, {
      teamId: found.team.id,
      userId: user.id,
      provider: 'jira',
      locator: config.site,
      token: config.token,
      config: {
        email: config.email,
        // Which API door answered: a scoped token's cloudId is remembered so
        // issue reads go straight there instead of re-failing the site door.
        ...(check.ok && check.value.cloudId ? { cloudId: check.value.cloudId } : {}),
        lastCheck: { ok: check.ok, at: new Date().toISOString(), ...(check.ok ? {} : { error: check.error }) },
      },
    });
    return check.ok
      ? back(
          `ok=${encodeURIComponent(
            `${config.site} answered — the token belongs to ${check.value.displayName}.${check.value.cloudId ? ' (Scoped token detected; calls route via api.atlassian.com.)' : ''}`,
          )}`,
        )
      : back(`error=${encodeURIComponent(describeJiraFailure(check.error, config.token))}`);
  }

  const site = normalizeJiraSite(typeof body.site === 'string' ? body.site : '');
  if (!site) {
    return back(
      `error=${encodeURIComponent('The site must be a *.atlassian.net host, like acme.atlassian.net.')}`,
    );
  }
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (!email.includes('@')) return back(`error=${encodeURIComponent('The Atlassian account email is required.')}`);
  const typed = typeof body.token === 'string' ? body.token.trim() : '';
  const token = typed || existing?.token || '';
  if (!token) return back(`error=${encodeURIComponent('An API token is required.')}`);
  const full = await integrationRoomFor(db, env.hosted, found.team.id, found.team.plan, 'jira');
  if (full) return back(`error=${encodeURIComponent(full)}`);
  // Same rule as Azure DevOps: verify while the person is still at the form.
  const check = await checkJiraConnection(env, { site, email, token });
  await saveIntegration(db, {
    teamId: found.team.id,
    userId: user.id,
    provider: 'jira',
    locator: site,
    token,
    config: {
      email,
      ...(check.ok && check.value.cloudId ? { cloudId: check.value.cloudId } : {}),
      lastCheck: { ok: check.ok, at: new Date().toISOString(), ...(check.ok ? {} : { error: check.error }) },
    },
    audit: { actorId: user.id, action: 'integration_connected' },
  });
  void track(db, {
    teamId: found.team.id,
    userId: user.id,
    action: 'integration_saved',
    detail: `jira: ${site} (${check.ok ? 'verified' : check.error})`,
  });
  if (!check.ok) {
    return back(
      `error=${encodeURIComponent(`Saved, but the connection check failed. ${describeJiraFailure(check.error, token)}`)}`,
    );
  }
  return back(
    `ok=${encodeURIComponent(
      `Connected to ${site} and verified — the token belongs to ${check.value.displayName}.${check.value.cloudId ? ' (Scoped token detected; calls route via api.atlassian.com.)' : ''}`,
    )}`,
  );
});

dashboardRoutes.post('/app/teams/:slug/inbound-token', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  await db
    .update(teams)
    .set({ inboundToken: randomCode(16), githubHookSecret: randomCode(32) })
    .where(eq(teams.id, found.team.id));
  return c.redirect(`/app/teams/${found.team.slug}?tab=integrations`);
});

/** Where an invitation action answers: the People tab, at the invitation card. */
const invitesBack = (c: Context<AppEnv>, slug: string, said: { ok?: string; error?: string } = {}) =>
  c.redirect(
    `/app/teams/${slug}?tab=people${said.ok ? `&ok=${encodeURIComponent(said.ok)}` : ''}${
      said.error ? `&error=${encodeURIComponent(said.error)}` : ''
    }#invites`,
  );

dashboardRoutes.post('/app/teams/:slug/invites', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  // Two roles, and anything else is the safer one. A role is authority, so it
  // is read from a closed set rather than trusted from the form; only an owner
  // reaches this handler at all, which is what makes granting one legitimate.
  // How many people the link may let in is read the same way. A caller that
  // posts nothing at all still gets the link this route always made, a member
  // one with no limit, because that is what the old shape meant; the form
  // sends its own default.
  let grants: 'owner' | 'member' = 'member';
  let uses: LinkUses = 'unlimited';
  try {
    const body = await c.req.parseBody();
    if (body.role === 'owner') grants = 'owner';
    if (typeof body.uses === 'string' && (LINK_USES as readonly string[]).includes(body.uses)) {
      uses = body.uses as LinkUses;
    }
  } catch { /* no body is the old shape */ }
  // A link into a workspace with no room would be refused at the door, and the
  // person refused there is the one who can do nothing about it.
  const capacity = await memberCapacity(db, found.team, c.get('env').hosted);
  if (capacity.full) {
    return invitesBack(c, found.team.slug, {
      error: `This workspace is full. ${fullSentence(found.team.plan, capacity)}`,
    });
  }
  await createLinkInvite(db, { teamId: found.team.id, createdBy: user.id, role: grants, uses });
  void track(db, {
    teamId: found.team.id,
    userId: user.id,
    action: 'invite_created',
    detail: `link, joins as ${grants}${uses === 'unlimited' ? '' : uses === '1' ? ', for 1 person' : `, for up to ${uses} people`}`,
  });
  return invitesBack(c, found.team.slug);
});

/** What one "Send invitations" did, in a sentence for the band. */
function sendReport(sent: number, held: number, failed: number): { ok?: string; error?: string } {
  const total = sent + held + failed;
  if (held + failed === 0) {
    return {
      ok: `${total === 1 ? 'Invitation sent. It works' : `${total} invitations sent. Each works`} for ${INVITE_TTL_DAYS} days.`,
    };
  }
  const unsent = held + failed;
  const why =
    held && failed
      ? 'the daily allowance for invitation emails ran out and the mail provider refused the rest'
      : held
        ? 'the daily allowance for invitation emails is used up'
        : `the mail provider refused ${unsent === 1 ? 'it' : 'them'}`;
  const copy = `Copy ${unsent === 1 ? 'its link' : 'each link'} from the list below and send it yourself, or use Send again later.`;
  return sent
    ? { ok: `${sent} of ${total} invitations were emailed. ${unsent} ${unsent === 1 ? 'was' : 'were'} not, because ${why}. ${copy}` }
    : { error: `${total === 1 ? 'The invitation was' : 'The invitations were'} created but not emailed, because ${why}. ${copy}` };
}

/**
 * Invite people by address (2026-09-24).
 *
 * Until then the only way in was a link the owner had to carry to people
 * themselves, which on a paid Team made a forwarded link a seat on their bill.
 * An emailed invitation is for one address, works once and is sent by STMA.
 *
 * Two things are asked of the sender before anything goes out: that this server
 * can confirm addresses at all, because the invitation is redeemable only by an
 * account whose address is confirmed, and that the sender's own address is
 * confirmed, because the mail goes out in their name to somebody who may never
 * have heard of STMA. The mail budget comes after the invitation is written, so
 * running out of it costs a copied link, never the invitation.
 */
dashboardRoutes.post('/app/teams/:slug/invites/email', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const env = c.get('env');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  const body = await c.req.parseBody();
  const typed = typeof body.emails === 'string' ? body.emails.slice(0, 2000) : '';
  const role: 'owner' | 'member' = body.role === 'owner' ? 'owner' : 'member';
  const refuse = (error: string) => renderTeamPage(c, { error, emails: typed, role });
  if (!env.twoFactor) {
    return refuse(
      'This server does not confirm email addresses, so it cannot send an invitation only one address can use. Share a link instead.',
    );
  }
  if (!user.emailVerifiedAt) {
    return refuse(
      'Confirm your own email address first: invitations go out in your name. The band at the top of this page takes the code.',
    );
  }
  // A list copied from a mail app (`Ana <ana@example.com>, ...`) is taken as
  // it is: the display names are dropped, a word meant as an address is not.
  const { addresses: emails, notAddresses: bad } = addressesIn(typed);
  const asked = emails.length + bad.length;
  if (asked === 0) return refuse('Enter at least one email address.');
  if (asked > MAX_INVITE_ADDRESSES) {
    return refuse(`Up to ${MAX_INVITE_ADDRESSES} addresses at a time, and this was ${asked}. Nothing was sent.`);
  }
  if (bad.length) {
    return refuse(
      `Nothing was sent: ${bad.map((email) => `"${email}"`).join(', ')} ${bad.length === 1 ? 'is not an email address' : 'are not email addresses'}.`,
    );
  }
  const capacity = await memberCapacity(db, found.team, env.hosted);
  if (capacity.full) return refuse(`This workspace is full. ${fullSentence(found.team.plan, capacity)}`);

  const issued = await issueEmailInvites(db, { teamId: found.team.id, createdBy: user.id, role, emails });
  const outcomes = await Promise.all(
    issued.map(async ({ invite }) => {
      if (!(await mayEmailInvitation(db, env.inviteEmailsPerDay, user.id))) return 'held' as const;
      const sent = await sendMail(env, {
        to: invite.email!,
        ...workspaceInviteEmail({
          inviter: user.username,
          workspace: found.team.name,
          role: invite.role === 'owner' ? 'owner' : 'member',
          url: `${env.baseUrl}/join/${invite.code}`,
          days: INVITE_TTL_DAYS,
        }),
      });
      if (!sent.ok) return 'failed' as const;
      await db.update(invites).set({ sentAt: new Date() }).where(eq(invites.id, invite.id));
      return 'sent' as const;
    }),
  );
  // Counts, never addresses: every member reads the feed, and whom an owner
  // has asked in is theirs to tell until the person accepts.
  void track(db, {
    teamId: found.team.id,
    userId: user.id,
    action: 'invite_created',
    detail: `emailed ${issued.length === 1 ? 'an invitation' : `${issued.length} invitations`}, joins as ${role}`,
  });
  return invitesBack(
    c,
    found.team.slug,
    sendReport(
      outcomes.filter((o) => o === 'sent').length,
      outcomes.filter((o) => o === 'held').length,
      outcomes.filter((o) => o === 'failed').length,
    ),
  );
});

/**
 * Send an emailed invitation again, which also renews it: somebody reading a
 * week-old invitation today should not find it dead tomorrow. Same code, so the
 * first email's link keeps working too.
 */
dashboardRoutes.post('/app/teams/:slug/invites/:id/resend', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const env = c.get('env');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  const id = c.req.param('id');
  if (!UUID_RE.test(id)) return c.notFound();
  const slug = found.team.slug;
  const [row] = await db
    .select()
    .from(invites)
    .where(and(eq(invites.id, id), eq(invites.teamId, found.team.id)))
    .limit(1);
  if (!row || !row.email || row.expiresAt <= new Date() || row.uses >= (row.maxUses ?? 1)) {
    return invitesBack(c, slug, { error: 'That invitation is no longer waiting, so there is nothing to send again.' });
  }
  if (!env.twoFactor) return invitesBack(c, slug, { error: 'This server does not send invitation emails.' });
  if (!user.emailVerifiedAt) {
    return invitesBack(c, slug, {
      error: 'Confirm your own email address first: invitations go out in your name.',
    });
  }
  if (!(await mayEmailInvitation(db, env.inviteEmailsPerDay, user.id))) {
    return invitesBack(c, slug, {
      error:
        'The daily allowance for invitation emails is used up. Copy the link and send it yourself, or try again tomorrow.',
    });
  }
  const sent = await sendMail(env, {
    to: row.email,
    ...workspaceInviteEmail({
      inviter: user.username,
      workspace: found.team.name,
      role: row.role === 'owner' ? 'owner' : 'member',
      url: `${env.baseUrl}/join/${row.code}`,
      days: INVITE_TTL_DAYS,
    }),
  });
  if (!sent.ok) {
    return invitesBack(c, slug, { error: 'The mail provider refused it. Copy the link and send it yourself.' });
  }
  await db
    .update(invites)
    .set({ sentAt: new Date(), expiresAt: new Date(Date.now() + INVITE_TTL_DAYS * DAY) })
    .where(eq(invites.id, row.id));
  return invitesBack(c, slug, { ok: `Sent again. It works for another ${INVITE_TTL_DAYS} days.` });
});

dashboardRoutes.post('/app/teams/:slug/invites/:id/revoke', uuidParams('id'), async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const found = await teamForMember(db, c.req.param('slug'), user.id);
  if (!found || found.role !== 'owner') return c.notFound();
  await db
    .update(invites)
    .set({ expiresAt: new Date() })
    .where(and(eq(invites.id, c.req.param('id')), eq(invites.teamId, found.team.id)));
  return c.redirect(`/app/teams/${found.team.slug}?tab=people#invites`);
});

// ---------------------------------------------------------------- join

/**
 * Somebody holding an invitation who is not signed in.
 *
 * This used to be a redirect to the sign-in form, which told a person with no
 * account nothing about what they had been sent, and a small link under a
 * password field is not a door. Now the page says whose workspace it is, what
 * it grants and, for an emailed invitation, which address it is for, then
 * offers the two ways in, both of which come back here.
 */
const InvitationLanding = ({
  code,
  found,
  inviter,
  canCreate,
}: {
  code: string;
  found?: { team: { name: string }; invite: { role: string; email: string | null } };
  inviter?: string;
  canCreate: boolean;
}) => {
  const next = encodeURIComponent(`/join/${code}`);
  return (
    <html lang="en">
      <Head title="Invitation" />
      <body>
        <div class="auth-wrap">
          <div class="auth-card">
            <a class="auth-home" href="/" aria-label="STMA home">
              <Logo lg />
            </a>
            {found ? (
              <>
                <div>
                  <h1>Join {found.team.name} on STMA</h1>
                  <p class="lede">
                    {inviter ? `${inviter} invited you` : 'You were invited'} to this workspace as{' '}
                    {found.invite.role === 'owner' ? 'an owner' : 'a member'}. STMA is AgentOps for
                    people who build with coding agents.
                  </p>
                </div>
                {found.invite.email ? (
                  <p class="m0 small">
                    This invitation is for{' '}
                    <b>
                      <NoScan>{found.invite.email}</NoScan>
                    </b>
                    . Sign in or create your account with that address.
                  </p>
                ) : null}
                {canCreate ? (
                  <a class="btn btn-primary wide" href={`/signup?next=${next}`}>
                    Create an account
                  </a>
                ) : null}
                <a class={`btn wide${canCreate ? '' : ' btn-primary'}`} href={`/login?next=${next}`}>
                  {canCreate ? 'I already have an account' : 'Sign in'}
                </a>
              </>
            ) : (
              <>
                <div>
                  <h1>This invitation is no longer valid</h1>
                  <p class="lede">
                    It expired, was revoked, or has been used as many times as it allows. Ask an
                    owner of the workspace for a new one.
                  </p>
                </div>
                <a class="btn wide" href="/login">
                  Sign in
                </a>
              </>
            )}
            <p class="m0 small muted" style="text-align:center">
              Stuck? <a href="/help#signin">Help</a> covers invitations.
            </p>
          </div>
        </div>
      </body>
    </html>
  );
};

async function usernameOf(db: Db, id: string | null): Promise<string | undefined> {
  if (!id) return undefined;
  return (await db.select({ username: users.username }).from(users).where(eq(users.id, id)).limit(1))[0]
    ?.username;
}

/**
 * A join the plan refused: written to the workspace's feed and told to its
 * owners, once an hour per person, because they are the only people who can
 * act on it and until 2026-09-24 nobody told them.
 */
async function recordRefusedJoin(db: Db, env: Env, teamId: string, user: User): Promise<void> {
  const [recent] = await db
    .select({ id: activity.id })
    .from(activity)
    .where(
      and(
        eq(activity.teamId, teamId),
        eq(activity.userId, user.id),
        eq(activity.action, 'join_refused'),
        gt(activity.createdAt, new Date(Date.now() - 60 * 60 * 1000)),
      ),
    )
    .limit(1);
  if (recent) return;
  await track(db, {
    teamId,
    userId: user.id,
    action: 'join_refused',
    detail: `${user.username} could not join: the workspace is at its plan's member limit`,
  });
  await notifyJoinRefused(db, env, { teamId, userId: user.id });
}

dashboardRoutes.get('/join/:code', async (c) => {
  const code = c.req.param('code');
  const user = c.get('user');
  const db = c.get('db');
  const env = c.get('env');
  const row = await liveInvite(db, code);
  if (!user) {
    return c.html(
      <InvitationLanding
        code={code}
        found={row}
        inviter={row ? await usernameOf(db, row.invite.createdBy) : undefined}
        // Signup opens for an invitation even where it is otherwise shut
        // (`auth.tsx`), so a server with local accounts can always offer it.
        canCreate={env.localAuth}
      />,
      row ? 200 : 404,
    );
  }
  if (!row) {
    return c.html(
      <AppLayout user={user} title="Invitation">
        <div class="card card-pad joincard">
          <span class="overline">Workspace invitation</span>
          <span class="tile tile-44 tile-gray" style="font:500 20px/1 var(--sans)">
            ×
          </span>
          <h2 class="title m0" style="font-size:20px">
            This invitation is no longer valid
          </h2>
          <p class="m0" style="color:var(--txt-2)">
            It expired, was revoked, or has been used as many times as it allows. Ask an owner of
            the workspace for a new one.
          </p>
          <a class="btn" href="/app" style="align-self:flex-start">
            Back to workspaces
          </a>
        </div>
      </AppLayout>,
      404,
    );
  }
  const already = await teamForMember(db, row.team.slug, user.id);
  if (already) return c.redirect(`/app/teams/${row.team.slug}`);
  const memberCount =
    (await db.select({ n: count() }).from(memberships).where(eq(memberships.teamId, row.team.id)))[0]
      ?.n ?? 0;
  const creator = await usernameOf(db, row.invite.createdBy);
  const forAddress = row.invite.email;
  const wrongAddress = Boolean(forAddress) && (user.email ?? '').trim().toLowerCase() !== forAddress;
  const unconfirmed = Boolean(forAddress) && !wrongAddress && !user.emailVerifiedAt;
  const capacity = await memberCapacity(db, row.team, env.hosted);
  const error = c.req.query('error');
  const notice = c.req.query('ok');
  const back = `/join/${code}`;

  return c.html(
    // The address band would offer a second code field on a page that already
    // has one, and send whoever used it to Account instead of back here.
    <AppLayout user={user} title="Join workspace" addressControls={!unconfirmed}>
      {error ? <Banner kind="error" text={error} /> : null}
      {notice ? <Banner kind="success" text={notice} /> : null}
      <div class="card card-pad joincard">
        <span class="overline">Workspace invitation</span>
        <div class="join-team">
          <span class="tile tile-44 tile-green">{initials(row.team.name)}</span>
          <div>
            <div class="join-name">{row.team.name}</div>
            <div class="mono muted">
              {row.team.slug} · {memberCount} {memberCount === 1 ? 'member' : 'members'}
            </div>
          </div>
        </div>
        {/* What the invitation grants, before it is accepted. The person
            opening it had no say in which one it is, so the page has to be the
            one that says so, and an owner invitation says what ownership is,
            because "owner" on its own is a word, not an informed yes. */}
        <p class="m0" style="color:var(--txt-2)">
          {creator ? `${creator} invited you` : 'You were invited'} to join as{' '}
          {row.invite.role === 'owner' ? (
            <>
              an <b style="color:var(--ink)">owner</b>. As well as seeing the workspace's agent map,
              work and conversations and connecting your own agents, you will be able to publish the
              rules every agent in it is given, connect providers, change the plan and remove
              people.
            </>
          ) : (
            <>
              a <b style="color:var(--ink)">member</b>. You'll see the workspace's agent map, work
              and conversations, and connect your own agents to it.
            </>
          )}
        </p>
        {wrongAddress ? (
          <>
            <div class="banner banner-warn m0">
              <span class="ic">!</span>
              <span>
                This invitation was sent to{' '}
                <b>
                  <NoScan>{forAddress}</NoScan>
                </b>
                , and you are signed in as{' '}
                <b>
                  <NoScan>{user.email ?? user.username}</NoScan>
                </b>
                . It only works for an account with that address.
              </span>
            </div>
            <p class="m0 small muted">
              Sign out, then sign in or create an account with that address; you come straight back
              here. Or ask {creator ?? 'whoever invited you'} to invite the address you are signed in
              with.
            </p>
            <div class="row">
              <form method="post" action="/logout" class="m0">
                <input type="hidden" name="next" value={back} />
                <button class="btn btn-primary" type="submit">
                  Sign out and use that address
                </button>
              </form>
              <a class="btn" href="/app">
                Back to workspaces
              </a>
            </div>
          </>
        ) : unconfirmed ? (
          <>
            <p class="m0">
              This invitation is for{' '}
              <b>
                <NoScan>{forAddress}</NoScan>
              </b>
              . Confirm that the address is yours to accept it:{' '}
              {user.verifyCodeExpiresAt
                ? 'enter the 6-digit code we emailed to it.'
                : 'we email it a 6-digit code.'}
            </p>
            {user.verifyCodeExpiresAt ? (
              <form class="inline m0" method="post" action="/app/account/email/verify">
                <input type="hidden" name="back" value={back} />
                <input
                  class="in"
                  style="max-width:160px"
                  type="text"
                  name="code"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxlength={6}
                  placeholder="000000"
                  aria-label="Confirmation code"
                  required
                />
                <button class="btn btn-primary" type="submit">
                  Confirm and continue
                </button>
              </form>
            ) : null}
            <form class="inline m0" method="post" action="/app/account/email/code">
              <input type="hidden" name="back" value={back} />
              <button class={`btn btn-sm${user.verifyCodeExpiresAt ? '' : ' btn-primary'}`} type="submit">
                {user.verifyCodeExpiresAt ? 'Email me a new code' : 'Email me a code'}
              </button>
            </form>
          </>
        ) : capacity.full ? (
          <>
            <div class="banner banner-warn m0">
              <span class="ic">!</span>
              <span>
                {row.team.name} is full: its plan allows{' '}
                {capacity.limit === 1 ? 'one person' : `${capacity.limit} people`}, and there is no
                room left. An owner can make room by moving it to a bigger plan or removing somebody.
              </span>
            </div>
            <div class="row">
              <form method="post" action={`/join/${code}`} class="m0">
                <button class="btn btn-primary" type="submit">
                  Tell the owners I tried
                </button>
              </form>
              <a class="btn" href="/app">
                Back to workspaces
              </a>
            </div>
          </>
        ) : (
          <div class="row">
            <form method="post" action={`/join/${code}`} class="m0">
              <button class="btn btn-primary" type="submit">
                Join workspace
              </button>
            </form>
            <a class="btn" href="/app">
              Decline
            </a>
          </div>
        )}
        <span class="mono muted small">
          Expires {fmtDate(row.invite.expiresAt)} ·{' '}
          {forAddress
            ? 'works once'
            : `used ${row.invite.uses}${row.invite.maxUses != null ? ` of ${row.invite.maxUses}` : ''} times`}
        </span>
      </div>
    </AppLayout>,
  );
});

dashboardRoutes.post('/join/:code', async (c) => {
  const code = c.req.param('code');
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const env = c.get('env');
  const claimed = await claimInviteMembership(db, { code, userId: user.id });
  if (!claimed.ok) {
    if (claimed.reason === 'member_limit') {
      await recordRefusedJoin(db, env, claimed.team.id, user);
      return c.html(
        <AppLayout user={user} title="Workspace is full">
          <div class="card card-pad joincard">
            <span class="overline">Workspace invitation</span>
            <h2 class="title m0" style="font-size:20px">
              {claimed.team.name} is full
            </h2>
            <p class="m0" style="color:var(--txt-2)">
              Its plan allows {claimed.maxMembers === 1 ? 'one person' : `${claimed.maxMembers} people`},
              and there is no room left, so you were not added. Its owners have been told you tried.
            </p>
            <p class="m0 small muted">
              Your invitation still works: once an owner makes room, open it again.
            </p>
            <a class="btn" href="/app" style="align-self:flex-start">
              Back to workspaces
            </a>
          </div>
        </AppLayout>,
        409,
      );
    }
    // An invitation for another address, one waiting for its address to be
    // confirmed, or one that no longer works: the invitation page says which.
    return c.redirect(`/join/${code}`);
  }
  if (claimed.joined) {
    await notifyTeamJoined(db, env, { teamId: claimed.team.id, userId: user.id });
    await notifyMemberJoined(db, env, { teamId: claimed.team.id, userId: user.id });
    // The terminal door has always written this line and the browser door
    // never did, so "every membership change writes to activity" was true of
    // one of the two ways in (found 2026-09-24).
    void track(db, {
      teamId: claimed.team.id,
      userId: user.id,
      action: 'member_joined',
      detail: user.username,
    });
    await c.get('lifecycle').teamMemberCountChanged?.({ db, teamId: claimed.team.id });
    return c.redirect(
      `/app/teams/${claimed.team.slug}?ok=${encodeURIComponent(`You joined ${claimed.team.name}.`)}`,
    );
  }
  // Already in this workspace, and the invitation said owner. An invitation
  // adds a membership; it does not change one, and quietly redirecting to the
  // workspace would let somebody believe it had promoted them. Saying so beats
  // both silently promoting on a link and leaving them to find out later.
  const [existing] = await db
    .select({ role: memberships.role })
    .from(memberships)
    .where(and(eq(memberships.teamId, claimed.team.id), eq(memberships.userId, user.id)))
    .limit(1);
  const stale = claimed.invite.role === 'owner' && existing?.role !== 'owner';
  return c.redirect(
    stale
      ? `/app/teams/${claimed.team.slug}?ok=${encodeURIComponent(
          'You are already in this workspace, so the invitation did not change anything. An invitation adds a membership; it does not change one. An owner can promote you on the People tab.',
        )}`
      : `/app/teams/${claimed.team.slug}`,
  );
});

// ---------------------------------------------------------------- account

/** A browser, as its own owner would recognise it. */
const clientName = (ua: string | null): string => {
  if (!ua) return 'Unknown browser';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : /Firefox\//.test(ua)
            ? 'Firefox'
            : 'Browser';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Macintosh|Mac OS/.test(ua)
      ? 'macOS'
      : /Android/.test(ua)
        ? 'Android'
        : /iPhone|iPad/.test(ua)
          ? 'iOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} on ${os}` : browser;
};

/**
 * Which plan each of a person's workspaces is on, for Account.
 *
 * A plan is a workspace's, not a person's, and until 2026-09-24 the only way to
 * see one was a small "plan …" link in a workspace's status strip. Account, the
 * page people open to look for their subscription, said nothing about it at all
 * (the owner's word). Owners first, because a person on their own owns exactly
 * one workspace and that row is their plan. Bounded: somebody in more workspaces
 * than this is an operator's case, and the page says where the rest are.
 */
const ACCOUNT_PLAN_ROWS = 25;
type WorkspacePlans = {
  rows: { slug: string; name: string; role: string; plan: string; people: number }[];
  more: boolean;
};

async function workspacePlans(db: Db, userId: string, hosted: boolean): Promise<WorkspacePlans> {
  const found = await db
    .select({ team: teams, role: memberships.role })
    .from(memberships)
    .innerJoin(teams, eq(memberships.teamId, teams.id))
    .where(membershipUser(userId))
    .orderBy(teams.name)
    .limit(ACCOUNT_PLAN_ROWS + 1);
  const listed = found.slice(0, ACCOUNT_PLAN_ROWS);
  // People, because a plan's first ceiling is how many of them a workspace
  // holds, and the column is the way to where they are added.
  const counted = listed.length
    ? await db
        .select({ teamId: memberships.teamId, n: count() })
        .from(memberships)
        .where(and(inArray(memberships.teamId, listed.map((row) => row.team.id)), humanMembership()))
        .groupBy(memberships.teamId)
    : [];
  const people = new Map(counted.map((row) => [row.teamId, row.n]));
  const rows = await Promise.all(
    listed.map(async ({ team, role }) => ({
      slug: team.slug,
      name: team.name,
      role,
      people: people.get(team.id) ?? 0,
      // The label every other page prints, so Account cannot name a plan the
      // workspace's own page would not: the beta, a grant, an evaluation.
      plan: effectivePlanLabel(team.plan, await effectiveLimits(db, team, hosted)),
    })),
  );
  rows.sort((a, b) => Number(b.role === 'owner') - Number(a.role === 'owner'));
  return { rows, more: found.length > ACCOUNT_PLAN_ROWS };
}

/** The label's plan id is a word in a sentence elsewhere; on this card it is a name. */
const PLAN_NAMES: Record<string, string> = {
  free: 'Cloud Free',
  solo: 'Solo',
  team: 'Team',
  enterprise: 'Enterprise',
};
const planTitle = (label: string): string =>
  label.replace(/^(free|solo|team|enterprise)\b/, (id) => PLAN_NAMES[id] ?? id);

const PlanCard = ({ user, plans, beta }: { user: User; plans: WorkspacePlans; beta: boolean }) => (
  <div class="card card-pad" id="plan" style="display:flex;flex-direction:column;gap:14px">
    <div>
      <div class="card-title">
        Plan and billing{' '}
        {beta ? <span class="pill pill-active">beta</span> : null}
      </div>
      <div class="card-note">
        A plan belongs to a workspace: its owner chooses and pays for it, and everybody in it shares
        it. Using STMA on your own, that is simply your workspace. Its owners invite people from
        Members and invites.{' '}
        {beta
          ? 'STMA is in beta, so feature limits are lifted and new subscriptions are unavailable. Existing Stripe subscriptions can continue billing; their owners manage payment methods, invoices and cancellation on Plan & billing.'
          : user.plans === 'billing'
            ? 'An owner buys, changes or cancels a plan, and finds payment methods and invoices, on its Plan & billing page.'
            : 'On this server plans are set by its operator.'}
      </div>
    </div>
    {plans.rows.length ? (
      <table class="tbl">
        <thead>
          <tr>
            <th>Workspace</th>
            <th>Your role</th>
            <th>People</th>
            <th>Plan</th>
            {user.plans === 'billing' ? <th aria-label="Manage"></th> : null}
          </tr>
        </thead>
        <tbody>
          {plans.rows.map((row) => (
            <tr>
              <td>
                <a href={`/app/teams/${row.slug}`}>{row.name}</a>
              </td>
              <td>{row.role}</td>
              <td>
                <a href={`/app/teams/${row.slug}?tab=people`}>{row.people}</a>
              </td>
              <td>
                <b>{planTitle(row.plan)}</b>
              </td>
              {user.plans === 'billing' ? (
                <td style="text-align:right">
                  <a class="btn btn-sm" href={`/app/teams/${row.slug}/plan`}>
                    {row.role === 'owner' ? 'Plan & billing' : 'View plan'}
                  </a>
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    ) : (
      <p class="m0 small muted">You are not in a workspace yet, so there is no plan to show.</p>
    )}
    {plans.more ? (
      <p class="m0 small muted">
        Showing the first {ACCOUNT_PLAN_ROWS}. <a href="/app">All workspaces</a> lists every one.
      </p>
    ) : null}
  </div>
);

const AccountPage = (props: {
  user: User;
  country: string | null;
  confirmByEmail: boolean;
  support: string;
  sessions: BrowserSession[];
  plans?: WorkspacePlans;
  beta: boolean;
  pendingEmail?: string;
  /** Absent for a test identity, which has no authenticator of its own. */
  security?: { status: AuthenticatorStatus; keysAvailable: boolean; passwordless: boolean; recentSignIn: boolean };
  error?: string;
  notice?: string;
}) => {
  const { user, confirmByEmail, support, sessions, plans, beta, pendingEmail, security, error, notice } = props;
  const unconfirmed = confirmByEmail && Boolean(user.email) && !user.emailVerifiedAt;
  const codeWaiting = unconfirmed ? user.verifyCodeExpiresAt : undefined;
  return (
    <AppLayout user={user} active="account" title="Account">
      {error ? <Banner kind="error" text={error} /> : null}
      {notice ? <Banner kind="success" text={notice} /> : null}
      <PageHead
        trail={[{ label: 'All workspaces', href: '/app' }, { label: 'Account' }]}
        title="Account"
        sub="Your sign-in and the end of the road. Agent credentials and machines live on Agent connections."
      />

      {/*
       * The address, first, because everything else on this page depends on it.
       * With sign-in codes on it is where the second factor and every password
       * reset go, so an address nobody has proved is an account nobody can get
       * back into — and a typo at signup used to mean exactly that, with an
       * operator as the only way out.
       */}
      {confirmByEmail && user.email && !user.isTest ? (
        <div class="card card-pad" style="display:flex;flex-direction:column;gap:14px">
          <div>
            <div class="card-title">
              Email address{' '}
              <span class={`pill ${unconfirmed ? 'pill-open' : 'pill-active'}`}>
                {unconfirmed ? 'not confirmed' : 'confirmed'}
              </span>
            </div>
            <div class="card-note">
              <b>{user.email}</b> is where your sign-in codes and password resets go. Nowhere else.
              {unconfirmed
                ? codeWaiting
                  ? ' We emailed a 6-digit code to it to confirm it is yours. Enter it below, or correct the address if it is wrong.'
                  : ' Nobody has shown they can read it yet, so confirm it or correct it while you are still signed in.'
                : ''}
            </div>
          </div>
          {unconfirmed ? (
            <form class="inline m0" method="post" action="/app/account/email/verify">
              <input
                class="in"
                style="max-width:160px"
                type="text"
                name="code"
                inputmode="numeric"
                pattern="[0-9]{6}"
                maxlength={6}
                placeholder="000000"
                aria-label="Confirmation code"
                required
              />
              <button class="btn btn-primary" type="submit">
                Confirm this address
              </button>
            </form>
          ) : null}
          {unconfirmed ? (
            <form class="inline m0" method="post" action="/app/account/email/code">
              <button class="btn btn-sm" type="submit">
                {codeWaiting ? 'Email me a new code' : 'Email me a code'}
              </button>
            </form>
          ) : null}

          <details open={Boolean(pendingEmail)}>
            <summary class="small muted">Use a different address</summary>
            {pendingEmail ? (
              <form
                method="post"
                action="/app/account/email/change/confirm"
                style="display:flex;flex-direction:column;gap:12px;margin-top:12px"
              >
                <input type="hidden" name="email" value={pendingEmail} />
                <Field
                  id="email-change-code"
                  label={`Code sent to ${pendingEmail}`}
                  required
                  help="Nothing has changed yet. Entering this code is what moves the account."
                >
                  <input
                    class="in"
                    id="email-change-code"
                    type="text"
                    name="code"
                    inputmode="numeric"
                    pattern="[0-9]{6}"
                    maxlength={6}
                    placeholder="000000"
                    aria-describedby="email-change-code-help"
                    required
                  />
                </Field>
                <button class="btn btn-primary" type="submit" style="align-self:flex-start">
                  Move the account
                </button>
              </form>
            ) : (
              <form
                method="post"
                action="/app/account/email/change"
                style="display:flex;flex-direction:column;gap:12px;margin-top:12px"
              >
                <Field
                  id="email-new"
                  label="New address"
                  required
                  help="We mail a code there. The account moves only once you enter it, and the old address is told."
                >
                  <input
                    class="in"
                    id="email-new"
                    type="email"
                    name="email"
                    autocomplete="email"
                    aria-describedby="email-new-help"
                    required
                  />
                </Field>
                <Field
                  id="email-current-password"
                  label="Current password"
                  required
                  help="A borrowed session must not be able to redirect where this account's recovery goes."
                >
                  <input
                    class="in"
                    id="email-current-password"
                    type="password"
                    name="current_password"
                    autocomplete="current-password"
                    aria-describedby="email-current-password-help"
                    required
                  />
                </Field>
                <button class="btn" type="submit" style="align-self:flex-start">
                  Email a code to the new address
                </button>
              </form>
            )}
          </details>
        </div>
      ) : null}
      {plans ? <PlanCard user={user} plans={plans} beta={beta} /> : null}
      {user.passwordHash && !user.isTest ? (
        <div class="card card-pad" style="display:flex;flex-direction:column;gap:14px">
          <div>
            <div class="card-title">Account</div>
            <div class="card-note">
              Change the password for <b>{user.email ?? user.username}</b>. Other signed-in browser
              sessions are signed out; agent tokens keep working.
            </div>
          </div>
          {confirmByEmail ? (
            <form class="inline m0" method="post" action="/app/account/password/code">
              <button class="btn" type="submit">
                Email me a confirmation code
              </button>
              <span class="help">
                Required to change the password. The code is valid for {CODE_TTL_MINUTES} minutes.
              </span>
            </form>
          ) : null}
          <form class="authform" method="post" action="/app/account/password" style="max-width:360px">
            <div class="field">
              <label>Current password</label>
              <input
                class="in"
                type="password"
                name="current_password"
                autocomplete="current-password"
                required
              />
            </div>
            <div class="field">
              <label>New password</label>
              <input
                class="in"
                type="password"
                name="new_password"
                autocomplete="new-password"
                minlength={8}
                required
              />
              <span class="help">At least 8 characters.</span>
            </div>
            <div class="field">
              <label>Repeat new password</label>
              <input
                class="in"
                type="password"
                name="new_password_confirm"
                autocomplete="new-password"
                minlength={8}
                required
              />
            </div>
            {confirmByEmail ? (
              <div class="field">
                <label>Confirmation code</label>
                <input
                  class="in"
                  type="text"
                  name="code"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxlength={6}
                  placeholder="000000"
                  required
                />
                <span class="help">The 6 digits we emailed you.</span>
              </div>
            ) : null}
            <button class="btn btn-primary" type="submit" style="align-self:flex-start">
              Change password
            </button>
          </form>
        </div>
      ) : null}

      {security ? <AuthenticatorCard {...security} /> : null}

      {!user.isTest ? (
        <form method="post" action="/app/account/country" class="card card-pad">
          <CountryField code={props.country} />
          <button class="btn" type="submit">Save country or region</button>
        </form>
      ) : null}

      {/*
       * "Signed out everywhere" was a claim with no screen behind it. Somebody
       * who suspects their account has been taken over needs to see where it is
       * open and be able to close it, and a password change alone answers
       * neither question — it ends browser sessions silently and leaves agent
       * connections untouched.
       */}
      <div class="card card-pad" style="display:flex;flex-direction:column;gap:14px">
        <div>
          <div class="card-title">Where you are signed in</div>
          <div class="card-note">
            Browser sessions on this account, most recent first. Agent connections are separate and
            a password never touched them; they live on{' '}
            <a href="/app/tokens">Agent connections</a>.
          </div>
        </div>
        {sessions.length === 0 ? (
          <p class="m0 sub">Only this browser.</p>
        ) : (
          <div class="ledger">
            {sessions.map((s) => (
              <div class="lrow" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
                <div style="flex:1;min-width:200px">
                  <div>
                    <b>{clientName(s.userAgent)}</b>
                    {s.current ? <span class="pill pill-active" style="margin-left:8px">this browser</span> : null}
                  </div>
                  {/*
                    A session that started before this page existed has no
                    address and no last-seen, and saying "never" about a live
                    session reads as broken. Say what is known and stop.
                  */}
                  <div class="small muted mono">
                    {s.lastSeenAt
                      ? `${s.lastIp ?? 'unknown address'} · last seen ${timeAgo(s.lastSeenAt)} · started ${timeAgo(s.createdAt)}`
                      : `started ${timeAgo(s.createdAt)} · nothing recorded since`}
                  </div>
                </div>
                <form class="m0" method="post" action="/app/account/sessions/revoke">
                  <input type="hidden" name="handle" value={s.handle} />
                  <button class="btn btn-sm" type="submit">
                    {s.current ? 'Sign out here' : 'Sign out'}
                  </button>
                </form>
              </div>
            ))}
          </div>
        )}
        <form
          class="m0"
          method="post"
          action="/app/account/sessions/revoke-all"
          data-confirm="Every browser signed in to this account is signed out, including this one. Agent connections are not affected."
          data-confirm-title="Sign out everywhere?"
          data-confirm-action="Sign out everywhere"
        >
          <button class="btn btn-danger" type="submit" style="align-self:flex-start">
            Sign out everywhere
          </button>
        </form>
      </div>

      {user.isTest ? (
        <div class="card card-pad">
          <div class="card-title">Test account</div>
          <p class="card-note">
            Operator-managed test identity. Password-only access through{' '}
            {user.reviewAccessUntil ? reviewAccessLastDay(user.reviewAccessUntil) : '—'} (UTC).
            {' '}Use synthetic data only.
          </p>
          <div class="card-note">
            {user.email} is a synthetic sign-in address, not a mailbox. Ask the operator to renew
            access or generate a new password. Email recovery and self-service identity changes
            are unavailable.
          </div>
        </div>
      ) : null}

      {support && !user.isTest ? (
        <div class="card card-pad">
          <div class="card-title">Get help</div>
          <div class="card-note">
            Write to{' '}
            <Mail to={support} /> from the address on this account. Never put a
            password, an access code or an agent token in that mail.
          </div>
        </div>
      ) : null}

      <div class="card card-pad" style="display:flex;flex-direction:column;gap:12px">
        <div>
          <div class="card-title">Danger zone</div>
          <div class="card-note">
            Deleting your account signs you out everywhere, revokes all tokens and removes you from
            every team. Messages and snapshots you shared stay with their teams, attributed to a
            deleted account.
          </div>
        </div>
        <form
          method="post"
          action="/app/account/delete"
          class="m0"
          data-confirm="All your browser sessions, agent credentials, installations and team memberships are removed and your username is scrubbed. Content you shared with teams stays. This cannot be undone."
          data-confirm-title="Delete your account?"
          data-confirm-action="Delete account"
        >
          <button class="btn btn-danger" type="submit" style="align-self:flex-start" disabled={user.isTest}>
            Delete account
          </button>
        </form>
      </div>
    </AppLayout>
  );
};

dashboardRoutes.get('/app/account', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const pending = normalizeEmail(c.req.query('pending_email'));
  return c.html(
    <AccountPage
      user={user}
      country={user.isTest ? null : await accountCountry(c.get('db'), user.id)}
      confirmByEmail={c.get('env').twoFactor}
      support={c.get('env').supportEmail}
      sessions={await sessionsFor(c.get('db'), user.id, currentSessionId(c))}
      plans={user.plans ? await workspacePlans(c.get('db'), user.id, c.get('env').hosted) : undefined}
      beta={c.get('env').betaUnmetered}
      // Only ever an address this account just asked to move to, and only for
      // as long as the code lives; it names the form, it authorizes nothing.
      pendingEmail={isEmail(pending) ? pending : undefined}
      security={
        user.isTest
          ? undefined
          : {
              status: await authenticatorStatus(c.get('db'), user.id),
              keysAvailable: authSecretsAvailable(),
              passwordless: !hasPassword(user),
              recentSignIn: await recentSignIn(c),
            }
      }
      error={c.req.query('error')}
      notice={c.req.query('ok')}
    />,
  );
});

// ---------------------------------------------------------------- account

dashboardRoutes.post('/app/account/country', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  if (user.isTest) return c.notFound();
  const code = parseCountry((await c.req.parseBody({ all: true })).country);
  if (code === undefined) return accountBack(c, 'Choose a country or region from the list.');
  if (!await setAccountCountry(c.get('db'), user.id, code)) return c.notFound();
  return accountBack(c, code ? 'Country or region saved.' : 'Country or region cleared.', true);
});

/**
 * Where the address forms answer: Account, or the invitation they were sent
 * from. An emailed invitation asks for the address to be confirmed first, and
 * landing on Account afterwards would lose the page the person came for.
 */
const accountBack = (c: Context<AppEnv>, msg: string, ok = false, back?: unknown) =>
  c.redirect(
    `${typeof back === 'string' && inviteCodeFromNext(back) ? back : '/app/account'}?${ok ? 'ok' : 'error'}=${encodeURIComponent(msg)}`,
  );

/**
 * The same lock the sign-in form and the invite door apply, for the two places
 * on this page that ask for the current password.
 *
 * `PRODUCT_FLOWS` F0a says the throttle belongs to the password rather than to
 * the sign-in form, and these were the remaining exceptions: `/app/*` carries
 * no per-IP limit of any kind, so a borrowed session could guess the account's
 * password without limit and, on a hit, either lock the real owner out or move
 * the address every future reset goes to. That is escalation from a stolen
 * cookie to permanent ownership, which is the thing the password is still
 * standing in the way of.
 *
 * Deliberately the same counter as the sign-in form, not a separate one: two
 * counters would let an attacker spend five guesses at each door. The cost is
 * that fumbling your own password here can lock you out of `/login` for the
 * rest of the window — which is exactly what it already does at the other two
 * doors, and a reset lifts it.
 */
async function checkAccountPassword(
  c: Context<AppEnv>,
  user: User,
  password: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const db = c.get('db');
  const email = user.email ?? '';
  const gate = await loginGate(db, email);
  if (gate.locked) {
    logLine({ evt: 'auth', a: 'account_locked', u: user.username });
    return { ok: false, message: lockedMessage(gate.resetAt) };
  }
  if (await verifyPassword(password, user.passwordHash!)) {
    await clearLoginFailures(db, email);
    return { ok: true };
  }
  const failed = await recordLoginFailure(db, email);
  logLine({ evt: 'auth', a: 'account_password_fail', u: user.username, n: failed.attempts });
  if (failed.justLocked && user.email) {
    void sendMail(c.get('env'), {
      to: user.email,
      ...failedSignInsEmail(c.get('env').baseUrl, Math.round(LOGIN_FAIL_WINDOW_MS / 60_000)),
    });
  }
  return {
    ok: false,
    message: failed.locked ? lockedMessage(failed.resetAt) : 'Current password is incorrect.',
  };
}

/** Email a fresh code proving the address already on the account. */
dashboardRoutes.post('/app/account/email/code', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const env = c.get('env');
  let back: unknown;
  try {
    back = (await c.req.parseBody()).back;
  } catch { /* no body: the Account page's own button */ }
  if (!env.twoFactor) return accountBack(c, 'This server does not use email confirmation codes.', false, back);
  if (!user.email) return accountBack(c, 'This account has no email address yet.', false, back);
  if (user.emailVerifiedAt) return accountBack(c, 'That address is already confirmed.', true, back);
  const issued = await issueAuthCode(c.get('db'), user.id, 'email_verify', user.email);
  if (!issued.ok) {
    return accountBack(c, 'Too many codes requested. Wait a few minutes, then try again.', false, back);
  }
  const sent = await sendMail(env, {
    to: user.email,
    ...emailVerifyCodeEmail(issued.code, CODE_TTL_MINUTES),
  });
  if (!sent.ok) {
    logLine({ evt: 'auth', a: 'verify_code_fail', u: user.username, why: sent.error });
    return accountBack(c, 'We could not email the code. Try again in a minute.', false, back);
  }
  return accountBack(c, `Code sent to ${user.email}. It is valid for ${CODE_TTL_MINUTES} minutes.`, true, back);
});

/** Confirm the address on the account by entering the code mailed to it. */
dashboardRoutes.post('/app/account/email/verify', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const body = await c.req.parseBody();
  const back = body.back;
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!/^\d{6}$/.test(code)) return accountBack(c, 'Enter the 6-digit code we emailed you.', false, back);
  if (!user.email) return accountBack(c, 'This account has no email address yet.', false, back);
  // Bound to the address on the account now: a code mailed before an operator
  // moved the account elsewhere proves the old mailbox, not this one.
  const result = await checkUserCode(db, user.id, 'email_verify', code, user.email);
  if (result.status === 'invalid') {
    return accountBack(
      c,
      `That code is not right. ${result.attemptsLeft} attempt${result.attemptsLeft === 1 ? '' : 's'} left.`,
      false,
      back,
    );
  }
  if (result.status !== 'ok') {
    return accountBack(c, 'That code has expired or was already used. Request a new one.', false, back);
  }
  await db.update(users).set({ emailVerifiedAt: new Date() }).where(eq(users.id, user.id));
  logLine({ evt: 'auth', a: 'email_verified', u: user.username });
  return accountBack(
    c,
    typeof back === 'string' && inviteCodeFromNext(back)
      ? 'Address confirmed. You can accept the invitation now.'
      : 'Address confirmed. This is where your sign-in codes and password resets go.',
    true,
    back,
  );
});

/**
 * Start moving the account to a different address.
 *
 * The code goes to the NEW address, because the point is to prove somebody can
 * read it before anything depends on it. The current password is required for
 * the same reason it is required to change a password: a borrowed session must
 * not be able to redirect the account's own recovery channel.
 */
dashboardRoutes.post('/app/account/email/change', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  if (reviewAccessActive(user)) return accountBack(c, REVIEW_ACCOUNT_LOCKED);
  const env = c.get('env');
  const db = c.get('db');
  if (!env.twoFactor) return accountBack(c, 'This server does not use email confirmation codes.');
  const body = await c.req.parseBody();
  const wanted = normalizeEmail(body.email);
  const current = typeof body.current_password === 'string' ? body.current_password : '';
  if (!user.passwordHash) return accountBack(c, 'This account has no password, so its address is an operator change.');
  const proved = await checkAccountPassword(c, user, current);
  if (!proved.ok) return accountBack(c, proved.message);
  if (!isEmail(wanted)) return accountBack(c, 'Enter a valid email address.');
  if (wanted === user.email) return accountBack(c, 'That is already the address on this account.');
  // Checked now for a clear answer, and again at confirm time, because the
  // window between the two is long enough for somebody else to take it.
  if (!(await emailIsFree(db, wanted))) {
    return accountBack(c, 'An account already uses that address.');
  }
  const issued = await issueAuthCode(db, user.id, 'email_change', wanted);
  if (!issued.ok) return accountBack(c, 'Too many codes requested. Wait a few minutes, then try again.');
  const sent = await sendMail(env, { to: wanted, ...emailChangeCodeEmail(issued.code, CODE_TTL_MINUTES) });
  if (!sent.ok) return accountBack(c, 'We could not email that address. Check it and try again.');
  logLine({ evt: 'auth', a: 'email_change_code', u: user.username });
  // The pending address rides the form rather than a column: it is only useful
  // for the next ten minutes, and a row would outlive the code that justifies it.
  return c.redirect(
    `/app/account?pending_email=${encodeURIComponent(wanted)}&ok=${encodeURIComponent(
      `Code sent to ${wanted}. Enter it below to finish; nothing changes until you do.`,
    )}`,
  );
});

dashboardRoutes.post('/app/account/email/change/confirm', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  if (reviewAccessActive(user)) return accountBack(c, REVIEW_ACCOUNT_LOCKED);
  const env = c.get('env');
  const db = c.get('db');
  const body = await c.req.parseBody();
  const wanted = normalizeEmail(body.email);
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!isEmail(wanted)) return accountBack(c, 'Start the change again — the new address was lost.');
  if (!/^\d{6}$/.test(code)) return accountBack(c, 'Enter the 6-digit code we emailed you.');
  // The address comes back from the form, so the code has to vouch for it: it
  // was mailed to one address and counts beside that one only.
  const result = await checkUserCode(db, user.id, 'email_change', code, wanted);
  if (result.status === 'invalid') {
    return accountBack(
      c,
      `That code is not right. ${result.attemptsLeft} attempt${result.attemptsLeft === 1 ? '' : 's'} left.`,
    );
  }
  if (result.status !== 'ok') return accountBack(c, 'That code has expired or was already used. Start again.');
  if (!(await emailIsFree(db, wanted))) return accountBack(c, 'An account already uses that address.');
  const leaving = user.email;
  try {
    await db
      .update(users)
      // Proved by the code that reached it, so it lands confirmed.
      .set({ email: wanted, emailVerifiedAt: new Date() })
      .where(eq(users.id, user.id));
  } catch {
    return accountBack(c, 'An account already uses that address.');
  }
  logLine({ evt: 'auth', a: 'email_changed', u: user.username });
  // The address being left is the only warning it will ever get, and losing it
  // is how an account is quietly taken over.
  if (leaving) void sendMail(env, { to: leaving, ...emailChangedNotice(wanted, env.baseUrl) });
  return accountBack(c, `This account now signs in as ${wanted}.`, true);
});

/** End one browser session, named by the digest the page rendered. */
dashboardRoutes.post('/app/account/sessions/revoke', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const body = await c.req.parseBody();
  const handle = typeof body.handle === 'string' ? body.handle.trim() : '';
  const mine = currentSessionId(c);
  const gone = await revokeSession(c.get('db'), user.id, handle);
  if (!gone) return accountBack(c, 'That session has already ended.');
  logLine({ evt: 'auth', a: 'session_revoked', u: user.username });
  // Revoking the one you are holding is a sign-out, and pretending otherwise
  // would leave the next page load answering 302 with no explanation.
  if (mine && sessionHandle(mine) === handle) {
    return c.redirect(`/login?ok=${encodeURIComponent('Signed out of this browser.')}`);
  }
  return accountBack(c, 'That browser is signed out.', true);
});

dashboardRoutes.post('/app/account/sessions/revoke-all', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  await invalidateAllSessions(c.get('db'), user.id);
  logLine({ evt: 'auth', a: 'sessions_revoked_all', u: user.username });
  return c.redirect(
    `/login?ok=${encodeURIComponent('Signed out of every browser. Your agent connections were not touched.')}`,
  );
});

/** Email a fresh password-change code to the signed-in account. */
dashboardRoutes.post('/app/account/password/code', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const env = c.get('env');
  if (!env.twoFactor) return accountBack(c, 'This server does not use email confirmation codes.');
  if (!user.passwordHash) return accountBack(c, 'This account has no password to change.');
  if (!user.email) {
    return accountBack(
      c,
      'Your account has no email address yet — ask an operator to set one before changing the password.',
    );
  }
  const issued = await issueAuthCode(c.get('db'), user.id, 'password_change');
  if (!issued.ok) {
    return accountBack(c, 'Too many codes requested. Wait a few minutes, then try again.');
  }
  const sent = await sendMail(env, {
    to: user.email,
    ...passwordChangeCodeEmail(issued.code, CODE_TTL_MINUTES),
  });
  if (!sent.ok) {
    logLine({ evt: 'auth', a: 'pwchange_code_fail', u: user.username, why: sent.error });
    return accountBack(c, 'We could not email the confirmation code. Try again in a minute.');
  }
  logLine({ evt: 'auth', a: 'pwchange_code', u: user.username });
  return accountBack(c, `Code sent. It is valid for ${CODE_TTL_MINUTES} minutes.`, true);
});

dashboardRoutes.post('/app/account/password', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const env = c.get('env');
  const db = c.get('db');
  const back = (msg: string, ok = false) => accountBack(c, msg, ok);
  if (!user.passwordHash) return back('This account has no password to change.');
  const body = await c.req.parseBody();
  const current = typeof body.current_password === 'string' ? body.current_password : '';
  const next = typeof body.new_password === 'string' ? body.new_password : '';
  const confirm = typeof body.new_password_confirm === 'string' ? body.new_password_confirm : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  const proved = await checkAccountPassword(c, user, current);
  if (!proved.ok) return back(proved.message);
  if (next.length < 8 || next.length > 128) return back('New password must be 8-128 characters.');
  if (next !== confirm) return back('New passwords do not match.');

  // Same second factor as sign-in: knowing the current password is not enough.
  if (env.twoFactor) {
    if (!user.email) {
      return back(
        'Your account has no email address yet — ask an operator to set one before changing the password.',
      );
    }
    if (!/^\d{6}$/.test(code)) {
      return back('Enter the 6-digit code we emailed you — request one with "Email me a confirmation code".');
    }
    const result = await checkUserCode(db, user.id, 'password_change', code);
    if (result.status === 'invalid') {
      return back(
        `That code is not right. ${result.attemptsLeft} attempt${result.attemptsLeft === 1 ? '' : 's'} left.`,
      );
    }
    if (result.status !== 'ok') {
      logLine({ evt: 'auth', a: 'pwchange_code_bad', u: user.username, why: result.status });
      return back('That code has expired or was already used. Request a new one.');
    }
  }

  await db
    .update(users)
    .set({ passwordHash: await hashPassword(next) })
    .where(eq(users.id, user.id));
  await invalidateOtherSessions(c, user.id);
  logLine({ evt: 'auth', a: 'pwchange', u: user.username });
  if (user.email) {
    // Best effort: the change already happened, so a failed notice must not undo it.
    void sendMail(env, { to: user.email, ...passwordChangedEmail(env.baseUrl, env.supportEmail) });
  }
  return back('Password updated. Other browser sessions were signed out.', true);
});

// ---------------------------------------------------------- authenticator app

/** How recent a sign-in stands in for a password, for accounts that have none. */
const RECENT_SIGN_IN_MS = 10 * 60_000;
const SIGN_IN_AGAIN =
  'Sign in again to do this. Without a password, a sign-in from the last 10 minutes is what proves it is you.';

/** A password this server can check. An organization-only account carries a marker, not a hash. */
const hasPassword = (user: User): boolean => Boolean(user.passwordHash?.startsWith('scrypt:'));

async function recentSignIn(c: Context<AppEnv>): Promise<boolean> {
  const at = await currentSessionCreatedAt(c);
  return Boolean(at && Date.now() - at.getTime() <= RECENT_SIGN_IN_MS);
}

/**
 * Proof that the person at this browser is the account holder, not somebody
 * holding a borrowed cookie: the current password where there is one (with the
 * sign-in throttle it shares), otherwise a sign-in from the last ten minutes,
 * which a stolen old cookie cannot satisfy. Never an emailed code: that would
 * make the mailbox enough again.
 */
async function strongReauth(
  c: Context<AppEnv>,
  user: User,
  password: unknown,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (hasPassword(user)) return checkAccountPassword(c, user, typeof password === 'string' ? password : '');
  return (await recentSignIn(c)) ? { ok: true } : { ok: false, message: SIGN_IN_AGAIN };
}

/**
 * A current code from the app, or a recovery code, for the changes that need both.
 *
 * A recovery code spent here means what it means at sign-in, that the phone
 * may be gone, so it has the same consequences: every other browser is signed
 * out and the address is told. Without that, spending one here would be the
 * quiet way to use a recovery code.
 */
async function accountFactor(
  c: Context<AppEnv>,
  user: User,
  code: unknown,
): Promise<{ ok: true; via: 'totp' | 'recovery' } | { ok: false; message: string }> {
  const env = c.get('env');
  const checked = await verifySecondFactor(c.get('db'), user, typeof code === 'string' ? code.slice(0, 64) : '');
  switch (checked.status) {
    case 'ok':
      if (checked.via === 'recovery') {
        await invalidateOtherSessions(c, user.id);
        if (user.email) {
          void sendMail(env, {
            to: user.email,
            ...authenticatorNoticeEmail('recovery_code_used', {
              ...noticeFor(c),
              codesLeft: checked.recoveryCodesLeft,
              usedOn: 'account',
            }),
          });
        }
      }
      return { ok: true, via: checked.via };
    case 'locked':
      if (checked.justLocked && user.email) {
        void sendMail(env, {
          to: user.email,
          ...authenticatorLockedEmail(env.baseUrl, checked.resetAt, 'browser', { hasPassword: hasPassword(user) }),
        });
      }
      return { ok: false, message: factorLockedMessage(checked.resetAt) };
    case 'key_unavailable':
      return { ok: false, message: FACTOR_KEY_UNAVAILABLE };
    case 'malformed':
      return { ok: false, message: MALFORMED_FACTOR };
    case 'not_enabled':
      return { ok: false, message: 'No authenticator app is on for this account.' };
    default:
      return { ok: false, message: WRONG_FACTOR };
  }
}

/**
 * A reviewer was handed this account's password for a while; adding or
 * removing its second factor is the owner's call, not theirs, for the same
 * reason the address and deletion are locked.
 */
const REVIEW_SECURITY_LOCKED =
  'While review access runs, this account cannot add or remove an authenticator app. The operator who set it can end it early.';

const securityBack = (c: Context<AppEnv>, msg: string, ok = false) =>
  c.redirect(`/app/account?${ok ? 'ok' : 'error'}=${encodeURIComponent(msg)}#security`);

const noticeFor = (c: Context<AppEnv>) => ({
  baseUrl: c.get('env').baseUrl,
  supportEmail: c.get('env').supportEmail,
  browser: c.req.header('user-agent'),
});

dashboardRoutes.post('/app/account/security/start', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  if (reviewAccessActive(user)) return securityBack(c, REVIEW_SECURITY_LOCKED);
  const body = await c.req.parseBody();
  const proved = await strongReauth(c, user, body.current_password);
  if (!proved.ok) return securityBack(c, proved.message);
  const begun = await beginEnrollment(c.get('db'), user);
  if (!begun.ok) {
    return securityBack(
      c,
      begun.reason === 'no_key' ? AUTH_SECRETS_UNAVAILABLE : 'An authenticator app is already on for this account.',
    );
  }
  c.header('Cache-Control', 'private, no-store');
  return c.html(<EnrollPage user={user} secret={begun.secret} uri={begun.uri} qr={qrSvg(begun.uri)} />);
});

dashboardRoutes.post('/app/account/security/confirm', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  if (reviewAccessActive(user)) return securityBack(c, REVIEW_SECURITY_LOCKED);
  const env = c.get('env');
  const body = await c.req.parseBody();
  const code = typeof body.code === 'string' ? body.code.slice(0, 32) : '';
  const result = await confirmEnrollment(c.get('db'), user, code);
  c.header('Cache-Control', 'private, no-store');
  if (!result.ok) {
    if (result.reason === 'wrong' || result.reason === 'malformed') {
      return c.html(
        <EnrollPage user={user} error="That code did not match. Enter the code your app shows now." />,
        422,
      );
    }
    if (result.reason === 'locked') {
      if (result.justLocked && user.email) {
        void sendMail(env, {
          to: user.email,
          ...authenticatorLockedEmail(env.baseUrl, result.resetAt, 'browser', { hasPassword: hasPassword(user) }),
        });
      }
      return securityBack(c, factorLockedMessage(result.resetAt));
    }
    if (result.reason === 'key_unavailable') return securityBack(c, AUTH_SECRETS_UNAVAILABLE);
    return securityBack(c, 'That setup expired or was replaced. Start again.');
  }
  // This browser just proved the app works, so it stands on the new factor;
  // every other one is signed out, because it did not.
  await markSessionMfa(c, true);
  await invalidateOtherSessions(c, user.id);
  if (user.email) {
    void sendMail(env, { to: user.email, ...authenticatorNoticeEmail('authenticator_enabled', noticeFor(c)) });
  }
  return c.html(
    <RecoveryCodesPage
      user={user}
      codes={result.recoveryCodes}
      title="Authenticator app is on"
      lead="Signing in now asks for a code from your app. Every other browser was signed out."
    />,
  );
});

dashboardRoutes.post('/app/account/security/recovery-codes', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  if (reviewAccessActive(user)) return securityBack(c, REVIEW_SECURITY_LOCKED);
  const env = c.get('env');
  const body = await c.req.parseBody();
  const proved = await strongReauth(c, user, body.current_password);
  if (!proved.ok) return securityBack(c, proved.message);
  const factor = await accountFactor(c, user, body.code);
  if (!factor.ok) return securityBack(c, factor.message);
  // This browser just completed the factor. If it did so with a recovery code,
  // the account's second-factor change time moved, and without this the
  // session would read as older than the change it made itself (an
  // organization that requires an authenticator compares the two). The other
  // browsers were signed out by `accountFactor` in that case.
  await markSessionMfa(c, true);
  const codes = await regenerateRecoveryCodes(c.get('db'), user);
  if (!codes) return securityBack(c, 'No authenticator app is on for this account.');
  if (user.email) {
    void sendMail(env, { to: user.email, ...authenticatorNoticeEmail('recovery_codes_regenerated', noticeFor(c)) });
  }
  c.header('Cache-Control', 'private, no-store');
  return c.html(
    <RecoveryCodesPage
      user={user}
      codes={codes}
      title="New recovery codes"
      lead="Your previous recovery codes no longer work."
    />,
  );
});

dashboardRoutes.post('/app/account/security/disable', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  if (reviewAccessActive(user)) return securityBack(c, REVIEW_SECURITY_LOCKED);
  const env = c.get('env');
  const body = await c.req.parseBody();
  const proved = await strongReauth(c, user, body.current_password);
  if (!proved.ok) return securityBack(c, proved.message);
  const factor = await accountFactor(c, user, body.code);
  if (!factor.ok) return securityBack(c, factor.message);
  await removeAuthenticator(c.get('db'), user, 'self');
  await markSessionMfa(c, false);
  await invalidateOtherSessions(c, user.id);
  if (user.email) {
    void sendMail(env, { to: user.email, ...authenticatorNoticeEmail('authenticator_disabled', noticeFor(c)) });
  }
  return securityBack(
    c,
    'The authenticator app is off and its recovery codes no longer work. Every other browser was signed out.',
    true,
  );
});

dashboardRoutes.post('/app/account/delete', async (c) => {
  const user = c.get('user');
  if (!user) return loginRedirect(c);
  const db = c.get('db');
  const back = (msg: string) => c.redirect(`/app/account?error=${encodeURIComponent(msg)}`);
  if (reviewAccessActive(user)) return back(REVIEW_ACCOUNT_LOCKED);

  const affectedTeams = await db
    .select({ teamId: memberships.teamId, teamSlug: teams.slug, role: memberships.role })
    .from(memberships)
    .innerJoin(teams, eq(memberships.teamId, teams.id))
    .where(eq(memberships.userId, user.id));
  const ownedTeams = await db
    .select({ teamId: memberships.teamId, name: teams.name })
    .from(memberships)
    .innerJoin(teams, eq(memberships.teamId, teams.id))
    .where(and(eq(memberships.userId, user.id), eq(memberships.role, 'owner')));
  const blocking: string[] = [];
  for (const owned of ownedTeams) {
    if ((await ownerCount(db, owned.teamId)) <= 1) blocking.push(owned.name);
  }
  if (blocking.length > 0) {
    return back(
      `You are the only owner of: ${blocking.join(', ')}. Delete those teams or hand them to another owner first.`,
    );
  }

  const activeRunRows = await db
    .select({ n: count() })
    .from(agentRuns)
    .innerJoin(agentInstallations, eq(agentRuns.installationId, agentInstallations.id))
    .where(
      and(
        eq(agentInstallations.userId, user.id),
        inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES]),
      ),
    );
  if ((activeRunRows[0]?.n ?? 0) > 0) {
    return back('You still have active agent runs. Finish or stop them before deleting the account.');
  }

  // Soft deletion: the user row is scrubbed, not removed — messages.authorId,
  // debug_sessions.opened_by and teams/projects/invites.created_by reference
  // users without a cascade, and snapshots would be cascade-deleted. Scrubbing
  // keeps every authored row and page join intact.
  const deletionBlockers = await db.transaction(async (tx) => {
    // Match the composition's organization -> workspace order. The account
    // lock must remain compatible with FK key-share locks taken by invitations.
    await beforeAccountDeletion(tx as unknown as Db, user.id);
    await tx.execute(sql`select ${users.id} from ${users} where ${users.id}=${user.id} for no key update`);
    await tx.execute(sql`select ${teams.id} from ${teams} where ${teams.id} in
      (select ${memberships.teamId} from ${memberships} where ${memberships.userId}=${user.id}) order by ${teams.id} for update`);
    await tx.execute(sql`select ${agentInstallations.id} from ${agentInstallations} where ${agentInstallations.userId}=${user.id} order by ${agentInstallations.id} for update`);
    const currentTeams = await tx.select({ teamId: memberships.teamId, teamSlug: teams.slug, role: memberships.role, name: teams.name })
      .from(memberships).innerJoin(teams, eq(memberships.teamId, teams.id)).where(eq(memberships.userId, user.id));
    const blockers: string[] = [];
    for (const current of currentTeams) if (current.role === 'owner' && (await ownerCount(tx as unknown as Db, current.teamId)) <= 1) blockers.push(current.name);
    const [running] = await tx.select({ n: count() }).from(agentRuns).innerJoin(agentInstallations, eq(agentRuns.installationId, agentInstallations.id))
      .where(and(eq(agentInstallations.userId, user.id), inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES])));
    if (running?.n) blockers.push('active agent runs');
    if (blockers.length) return blockers;
    affectedTeams.splice(0, affectedTeams.length, ...currentTeams);
    await tx.delete(webSessions).where(eq(webSessions.userId, user.id));
    await tx.delete(authCodes).where(eq(authCodes.userId, user.id));
    // The sealed authenticator secret and the recovery-code digests go with
    // the account: a scrubbed row keeps nothing that could sign anybody in.
    await tx.delete(userAuthenticators).where(eq(userAuthenticators.userId, user.id));
    await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, user.id));
    await tx.delete(mfaChallenges).where(eq(mfaChallenges.userId, user.id));
    await tx
      .update(tokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(tokens.userId, user.id), isNull(tokens.revokedAt)));
    await tx.delete(readState).where(eq(readState.userId, user.id));
    await tx.update(membershipChanges).set({ subjectLabel: null, detail: null }).where(eq(membershipChanges.subjectId, user.id));
    await tx.update(membershipChanges).set({ actorLabel: null }).where(eq(membershipChanges.actorId, user.id));
    await tx.update(accessChanges).set({ actorLabel: null }).where(eq(accessChanges.actorId, user.id));
    await tx.delete(knowledgeReadGrants).where(eq(knowledgeReadGrants.userId, user.id));
    await tx.delete(memberships).where(eq(memberships.userId, user.id));
    const myInstallIds = tx
      .select({ id: agentInstallations.id })
      .from(agentInstallations)
      .where(eq(agentInstallations.userId, user.id));
    const myRunIds = tx
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(inArray(agentRuns.installationId, myInstallIds));
    await tx.delete(workClaims).where(inArray(workClaims.runId, myRunIds));
    await tx.delete(agentEvents).where(inArray(agentEvents.runId, myRunIds));
    await tx.delete(policyReceipts).where(inArray(policyReceipts.runId, myRunIds));
    await tx.delete(agentRuns).where(inArray(agentRuns.installationId, myInstallIds));
    await tx.delete(agentInstallations).where(eq(agentInstallations.userId, user.id));
    await tx.delete(userCountries).where(eq(userCountries.userId, user.id));
    await tx.delete(inboxPushDevices).where(eq(inboxPushDevices.userId, user.id));
    await tx.delete(accountTestLabels).where(eq(accountTestLabels.userId, user.id));
    await tx.update(accountTestLabels).set({ actorId: null }).where(eq(accountTestLabels.actorId, user.id));
    await tx
      .update(users)
      .set({
        username: `deleted-${user.id}`,
        passwordHash: null,
        githubId: null,
        displayName: null,
        email: null,
        avatarUrl: null,
        lastSignedInAt: null,
      })
      .where(eq(users.id, user.id));
    await accountDeleted(tx as unknown as Db, user.id);
    return [] as string[];
  });
  if (deletionBlockers.length) return back(`Account state changed. Resolve ownership or active runs first: ${deletionBlockers.join(', ')}.`);
  // Every workspace above just lost a member, and until now that left no trace
  // anywhere: no feed row (nobody in those workspaces did anything), no audit.
  // The subject is deliberately **unnamed** — `users.username` was scrubbed
  // three statements ago at this person's own request, and writing it into an
  // operator record would undo that. `subject_id` still points at the scrubbed
  // row, which answers the operator's actual question (this workspace lost one
  // member, on this day, because the account was deleted) without naming them.
  // Written after the transaction commits: see `lib/memberships`.
  const deletionGroup = randomUUID();
  await recordMembershipChanges(
    db,
    affectedTeams.map((affected) => ({
      teamId: affected.teamId,
      teamSlug: affected.teamSlug,
      action: 'removed' as const,
      subjectId: user.id,
      subjectLabel: null,
      previousRole: affected.role,
      nextRole: null,
      source: 'self' as const,
      route: 'POST /app/account/delete',
      actorId: user.id,
      actorLabel: null,
      groupId: deletionGroup,
      detail: 'account deleted',
    })),
  );
  for (const affected of affectedTeams) {
    await c.get('lifecycle').teamMemberCountChanged?.({ db, teamId: affected.teamId });
  }
  await destroySession(c);
  return c.redirect('/');
});
