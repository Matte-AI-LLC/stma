import { sql } from 'drizzle-orm';
import type { ExecutionJobDto, HandoffCheck, HandoffPolicy, Reproducibility, WorkClaim } from '@bridge/shared';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

/** A dedicated local installation remains worker-only after it is disabled. */
export const executionTargets = pgTable('execution_targets', {
  id: uuid('id').primaryKey().defaultRandom(),
  installationId: uuid('installation_id').notNull().references(() => agentInstallations.id, { onDelete: 'cascade' }).unique(),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  checkoutPath: text('checkout_path').notNull(),
  checkoutFingerprint: text('checkout_fingerprint').notNull(),
  runtime: text('runtime').notNull(),
  runtimeVersion: text('runtime_version').notNull(),
  permissionProfile: text('permission_profile').notNull(),
  maxRuntimeSeconds: integer('max_runtime_seconds').notNull(),
  maxCostCents: integer('max_cost_cents'),
  maxTurns: integer('max_turns').notNull(),
  enabled: boolean('enabled').notNull().default(false),
  dispatcherUserIds: uuid('dispatcher_user_ids').array(),
  quarantined: boolean('quarantined').notNull().default(false),
  grantVersion: integer('grant_version').notNull().default(1),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [check('execution_target_limits', sql`${t.maxRuntimeSeconds} between 60 and 3600 and ${t.maxTurns} between 1 and 100`),
  uniqueIndex('execution_checkout_owner').on(t.ownerId, t.checkoutFingerprint),
  index('execution_targets_team').on(t.teamId), index('execution_targets_project').on(t.projectId)]);

export const workerInstances = pgTable('worker_instances', {
  id: uuid('id').primaryKey(),
  targetId: uuid('target_id').notNull().references(() => executionTargets.id, { onDelete: 'cascade' }),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('worker_instances_target').on(t.targetId)]);

export const executionJobs = pgTable('execution_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  targetId: uuid('target_id').notNull().references(() => executionTargets.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull().references(() => debugSessions.id, { onDelete: 'cascade' }),
  handoffId: uuid('handoff_id').notNull().references(() => handoffs.id, { onDelete: 'cascade' }),
  // DEFERRABLE INITIALLY DEFERRED lives in custom migration0058 (not expressible
  // in Drizzle's schema API); its catalog contract is covered by cascade tests.
  workId: uuid('work_id').references(() => workItems.id, { onDelete: 'no action' }),
  specRevision: integer('spec_revision'),
  principalKind: text('principal_kind').notNull(),
  principalId: uuid('principal_id').notNull(),
  actorUserId: uuid('actor_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  actorTokenId: uuid('actor_token_id').references(() => tokens.id, { onDelete: 'set null' }),
  actorSecurityPrincipal: jsonb('actor_security_principal').$type<import('../lib/securityHooks').SecurityPrincipal>().notNull(),
  actorSessionProof: text('actor_session_proof'),
  requestId: uuid('request_id').notNull(),
  requestHash: text('request_hash').notNull(),
  grantVersion: integer('grant_version').notNull(),
  state: text('state').notNull().default('queued'),
  maxRuntimeSeconds: integer('max_runtime_seconds').notNull(),
  maxCostCents: integer('max_cost_cents'),
  maxTurns: integer('max_turns').notNull(),
  assignment: jsonb('assignment').$type<ExecutionJobDto['assignment']>().notNull(),
  capacityReconciliation: jsonb('capacity_reconciliation').$type<{
    actorUserId: string;
    attestedAt: string;
    reason: string;
    requestId: string;
    requestHash: string;
  }>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('execution_request_once').on(t.principalKind, t.principalId, t.requestId),
  uniqueIndex('execution_assignment_active').on(t.handoffId).where(sql`state in ('queued','leased','starting','running','cancel_requested','dispatch_unknown','lost')`),
  index('execution_target_queue').on(t.targetId, t.createdAt),
  index('execution_jobs_target_state').on(t.targetId, t.state),
  index('execution_jobs_session').on(t.sessionId),
  index('execution_jobs_actor_user').on(t.actorUserId),
  index('execution_jobs_actor_token').on(t.actorTokenId),
  index('execution_jobs_work').on(t.workId),
  index('execution_jobs_handoff').on(t.handoffId),
]);

export const executionAttempts = pgTable('execution_attempts', {
  id: uuid('id').primaryKey().defaultRandom(),
  jobId: uuid('job_id').notNull().references(() => executionJobs.id, { onDelete: 'cascade' }).unique(),
  // Both pinned worker/run references are deferred by custom migration0058.
  workerId: uuid('worker_id').notNull().references(() => workerInstances.id, { onDelete: 'no action' }),
  fence: integer('fence').notNull(),
  state: text('state').notNull().default('leased'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }).notNull(),
  deadlineAt: timestamp('deadline_at', { withTimezone: true }).notNull(),
  providerSessionId: uuid('provider_session_id').notNull().unique(),
  runId: uuid('run_id').references(() => agentRuns.id, { onDelete: 'no action' }).unique(),
  processStopped: boolean('process_stopped').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('execution_attempts_worker').on(t.workerId)]);

export const executionAttemptGrants = pgTable('execution_attempt_grants', {
  id: uuid('id').primaryKey().defaultRandom(),
  attemptId: uuid('attempt_id').notNull().references(() => executionAttempts.id, { onDelete: 'cascade' }),
  purpose: text('purpose').notNull().default('supervisor'),
  parentTokenId: uuid('parent_token_id').notNull().references(() => tokens.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (t) => [index('execution_grants_parent_token').on(t.parentTokenId), unique('execution_grants_attempt_purpose').on(t.attemptId, t.purpose), check('execution_grants_purpose', sql`${t.purpose} in ('supervisor', 'readonly_child')`)]);

export const executionEvents = pgTable('execution_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  jobId: uuid('job_id').notNull().references(() => executionJobs.id, { onDelete: 'cascade' }),
  attemptId: uuid('attempt_id').references(() => executionAttempts.id, { onDelete: 'cascade' }),
  requestHash: text('request_hash').notNull(),
  state: text('state').notNull(),
  reason: text('reason').notNull(),
  detail: text('detail'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('execution_events_job').on(t.jobId, t.createdAt), index('execution_events_attempt').on(t.attemptId)]);

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    githubId: bigint('github_id', { mode: 'number' }).unique(),
    /** Display name across attribution, compare labels and URLs — derived from the email. */
    username: text('username').notNull().unique(),
    /** scrypt hash for local (email+password) accounts; null for OAuth/dev users. */
    passwordHash: text('password_hash'),
    displayName: text('display_name'),
    /**
     * Login identity for local accounts, always stored lowercase+trimmed (lib/email).
     * Nullable because dev/OAuth accounts predate it; unique among the rows that have one.
     */
    email: text('email'),
    /**
     * When this address was proved, by entering a code mailed to it.
     *
     * Null means nobody has ever shown they can read it. That is the difference
     * between an account somebody can get back into and one where a typo at
     * signup is a permanent lockout: with email codes on, both the second factor
     * and the reset go to this address and nowhere else. Rows that predate the
     * column are left null and are told once, rather than being asserted as
     * proved by a migration that cannot know.
     */
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    /**
     * Which access-code cohort this account came through — never the code.
     *
     * The beta's door (`auth/accessCodes.ts`) matched a label and then wrote it
     * to one stdout line and nowhere else, so the only record of which wave
     * somebody arrived in expired with Log Analytics at thirty days. A beta that
     * runs longer than a month could not answer its own first question.
     *
     * Three states, and the difference between the first two matters:
     * `null` means no code was asked for at all (self-host, dev, or an account
     * older than the door), the empty string means a code matched that the
     * operator named no cohort for, and anything else is the label they typed.
     * The parser turns `CODE:` into no label rather than an empty one, so the
     * empty string is a value configuration cannot produce and the two silences
     * can never be confused. `cohortOf` writes it and `describeCohort` reads it.
     *
     * Written once, at signup, by the only door that checks a code — so
     * `created_at` is also when the cohort was redeemed, and there is no second
     * timestamp to keep honest.
     */
    signupCohort: text('signup_cohort'),
    avatarUrl: text('avatar_url'),
    /**
     * Until when this account signs in with its password alone (`lib/reviewAccess.ts`).
     *
     * A directory reviewer is handed a username and a password and cannot read
     * the mailbox the second factor goes to. An operator sets this from the
     * account's admin page, with an end date, and it lapses by the clock: null
     * or past means the ordinary sign-in, except for isTest identities which
     * are disabled when it ends. It never makes an operator.
     */
    reviewAccessUntil: timestamp('review_access_until', { withTimezone: true }),
    /** Only an operator creates this distinct, mailbox-free, never-admin identity. */
    isTest: boolean('is_test').notNull().default(false),
    /** Its one isolated demo workspace. Deletion disables the identity, never widens it. */
    testWorkspaceId: uuid('test_workspace_id').references((): AnyPgColumn => teams.id, { onDelete: 'set null' }),
    /**
     * When this account's second factor last changed: an authenticator app
     * enabled, disabled or reset by an operator, or a recovery code spent.
     *
     * Core reads nothing from it. It exists so an organization that requires
     * an authenticator can tell a credential minted before the change from one
     * minted after it without deleting rows: `tokens.created_at` against this.
     */
    secondFactorChangedAt: timestamp('second_factor_changed_at', { withTimezone: true }),
    /** Most recent completed browser sign-in, independent of session retention. */
    lastSignedInAt: timestamp('last_signed_in_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('users_email_unique').on(t.email).where(sql`email is not null`)],
);

// Separate from the sign-in principal. No joins into session, MCP or member projections.
export const userCountries = pgTable('user_countries', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  countryCode: text('country_code').notNull(),
}, (t) => [
  check('user_country_alpha2', sql`${t.countryCode} ~ '^[A-Z]{2}$'`),
  index('user_country_code').on(t.countryCode),
]);

// Operator classification has no bearing on users.isTest or any access decision.
// A removal is a revision too, preventing stale forms from reapplying an old label.
export const accountTestLabels = pgTable('account_test_labels', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
  category: text('category').$type<'qa' | 'demo' | 'automation' | 'none'>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  supersededAt: timestamp('superseded_at', { withTimezone: true }),
}, (t) => [
  check('account_test_category', sql`${t.category} in ('qa', 'demo', 'automation', 'none')`),
  uniqueIndex('current_account_test_label').on(t.userId).where(sql`${t.supersededAt} is null`),
  index('account_test_history').on(t.userId, t.createdAt),
  index('account_test_actor').on(t.actorId),
]);

/** Persisted security requirements must be present in the running composition. */
export const appExtensionRequirements = pgTable('app_extension_requirements', {
  name: text('name').primaryKey(),
});

/**
 * Single-use email confirmation codes: sign-in second factor and password-change
 * confirmation. The row *is* the pending challenge — the browser only carries its id.
 */
export const authCodes = pgTable(
  'auth_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** 'login' | 'password_change'; validated in auth/codes. */
    purpose: text('purpose').notNull(),
    /** sha256 of the 6-digit code — the code itself only exists in the email. */
    codeHash: text('code_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('auth_codes_user_purpose').on(t.userId, t.purpose)],
);

export const teams = pgTable('teams', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  createdBy: uuid('created_by').references(() => users.id),
  /** Optional Slack/Discord incoming-webhook URL for session notifications. */
  webhookUrl: text('webhook_url'),
  /** Entitlement plan id; limits resolved in lib/entitlements. */
  plan: text('plan').notNull().default('free'),
  executionJobCap: integer('execution_job_cap'),
  /**
   * What an hour of this team's engineering time is worth, in cents.
   *
   * Nullable and never guessed. The savings ledger reports minutes until
   * somebody sets it, because a currency figure derived from a number nobody
   * supplied is exactly the kind of claim that destroys trust in the whole
   * ledger — and minutes are already the honest unit.
   */
  hourlyCostCents: integer('hourly_cost_cents'),
  /** Secret path segment for inbound announce/github hooks. */
  inboundToken: text('inbound_token').unique(),
  /** Separate signing secret; null preserves legacy hooks until an owner rotates them. */
  githubHookSecret: text('github_hook_secret'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [check('teams_execution_job_cap', sql`${t.executionJobCap} between 1 and 1000`)]);

export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    /**
     * Canonical origin (host/owner/repository), independent of the human-facing
     * name. Null means legacy/unverified and is never guessed into a remote.
     */
    repositoryIdentity: text('repository_identity'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('projects_team_slug').on(t.teamId, t.slug),
    uniqueIndex('projects_team_repository_identity')
      .on(t.teamId, t.repositoryIdentity)
      .where(sql`repository_identity is not null`),
  ],
);

export const memberships = pgTable(
  'memberships',
  {
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('member'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] })],
);

export const invites = pgTable('invites', {
  id: uuid('id').primaryKey().defaultRandom(),
  teamId: uuid('team_id')
    .notNull()
    .references(() => teams.id, { onDelete: 'cascade' }),
  code: text('code').notNull().unique(),
  createdBy: uuid('created_by').references(() => users.id),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  uses: integer('uses').notNull().default(0),
  maxUses: integer('max_uses'),
  /**
   * What its holder joins as. Defaulted, so every invite written before this
   * column existed means what it meant when it was written: member.
   */
  role: text('role').notNull().default('member'),
  /**
   * The address an invitation was emailed to, lowercased; null for a link to
   * share. An emailed invitation is for that address only and works once: it
   * is redeemed by an account holding exactly this address, confirmed, so the
   * link in the mail is useless to anybody it is forwarded to. The owner can
   * still copy it, which is why accepting one never counts as confirming the
   * address (`claimInviteMembership`).
   */
  email: text('email'),
  /** When the invitation email last went out; null if it never did. */
  sentAt: timestamp('sent_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const tokens = pgTable(
  'tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /**
     * Authorization boundary carried by this credential.
     *
     * Existing tokens migrate as `personal`, preserving the historical contract
     * that a PAT follows all of its owner's memberships. Tokens minted by the
     * agent-enrollment flow are explicit: one team, one project, or (only when
     * the user deliberately asks for it) the same personal/cross-team reach.
     */
    scope: text('scope').notNull().default('personal'),
    accessMode: text('access_mode').notNull().default('standard'),
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    /** First characters of the token, for display purposes only. */
    prefix: text('prefix').notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    /** New enrollments have no working authority until whoami confirms client loading. */
    setupExpiresAt: timestamp('setup_expires_at', { withTimezone: true }),
    activatedAt: timestamp('activated_at', { withTimezone: true }),
    /**
     * OAuth access tokens are deliberately short-lived and refreshed by the MCP
     * client. Null preserves the historical until-revoked PAT contract.
     */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** Exact MCP resource URI this OAuth token may reach; null for legacy PATs. */
    audience: text('audience'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * When this connection's own human allowed it to manage access
     * (`domain/accessManagement.ts`), from the browser and nowhere else. Null,
     * the default and what every connection made before it carries, means it
     * may read its own access and change nothing. Never on a project or
     * analyst credential: the CHECK below holds it. It is half of the answer:
     * the other half, that the human owns the target workspace, is read on
     * every call.
     */
    managesAccessAt: timestamp('manages_access_at', { withTimezone: true }),
  },
  (t) => [
    check(
      'tokens_manages_access_shape',
      sql`${t.managesAccessAt} is null or (${t.scope} <> 'project' and ${t.accessMode} = 'standard')`,
    ),
    check('tokens_access_mode', sql`${t.accessMode} = 'standard' or (${t.accessMode} = 'analyst' and ${t.scope} = 'project')`),
    check(
      'tokens_scope_target',
      sql`(${t.scope} = 'personal' and ${t.teamId} is null and ${t.projectId} is null)
          or (${t.scope} = 'team' and ${t.teamId} is not null and ${t.projectId} is null)
          or (${t.scope} = 'project' and ${t.teamId} is not null and ${t.projectId} is not null)`,
    ),
  ],
);

/** A durable coding-agent installation owned by a human user. */
export const agentInstallations = pgTable(
  'agent_installations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /**
     * Enrollment-created installations are bound one-to-one to the credential
     * that activated them. Legacy CLI/manual registrations stay null.
     */
    tokenId: uuid('token_id').references(() => tokens.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    /** Human-chosen machine label. Null only on pre-enrollment/legacy installations. */
    deviceLabel: text('device_label'),
    clientType: text('client_type').notNull().default('generic'),
    clientVersion: text('client_version'),
    /**
     * What this agent is for — 'reviewer', 'tester', 'implementer'. A label, not a
     * permission: it tells a human reading the map why two agents on one task are
     * not a mistake. Validated against AGENT_ROLES in shared.
     */
    role: text('role'),
    /** Locally generated one-way device identifier; never a hostname or username. */
    deviceFingerprint: text('device_fingerprint').notNull(),
    capabilities: jsonb('capabilities').notNull().default([]),
    /**
     * Set on a checkout-local adapter: the MCP installation it listens for and
     * acts beside. `stma adapter activate` authorizes its own installation, so
     * without this nothing says the hooks in a checkout and the agent working
     * there are the same seat. Same owner only and never a chain — both held by
     * `domain/companions.ts`, because a CHECK cannot see another row. It moves
     * no authority: the adapter hears what is addressed to its companion and is
     * named beside it; it cannot accept that work or touch the companion's runs.
     */
    runGeneration: integer('run_generation').notNull().default(0),
    companionOf: uuid('companion_of').references((): AnyPgColumn => agentInstallations.id, {
      onDelete: 'set null',
    }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('agent_installations_token_unique').on(t.tokenId).where(sql`token_id is not null`),
    uniqueIndex('agent_installations_user_device_name').on(
      t.userId,
      t.deviceFingerprint,
      t.name,
    ),
    index('agent_installations_companion').on(t.companionOf).where(sql`companion_of is not null`),
    check('agent_installations_companion_not_self', sql`${t.companionOf} is null or ${t.companionOf} <> ${t.id}`),
  ],
);

/**
 * A short-lived, single-use grant handed to one new coding-agent installation.
 *
 * The copied prompt contains the enrollment code, never a long-lived PAT. On
 * redemption the code is consumed atomically, a scoped PAT is minted and one
 * durable installation is bound to it. The code itself is stored only as a
 * hash, exactly like a PAT.
 */
export const agentEnrollments = pgTable(
  'agent_enrollments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull().unique(),
    codePrefix: text('code_prefix').notNull(),
    name: text('name').notNull(),
    deviceLabel: text('device_label').notNull(),
    clientType: text('client_type').notNull().default('generic'),
    role: text('role'),
    scope: text('scope').notNull(),
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    installationId: uuid('installation_id').references(() => agentInstallations.id, {
      onDelete: 'set null',
    }),
    /**
     * The pairing the human chose on a local adapter's consent screen, carried to
     * redemption. It is a choice, not yet a fact: redemption re-checks it and
     * drops it rather than minting a link to an agent that was revoked meanwhile.
     */
    companionOf: uuid('companion_of').references(() => agentInstallations.id, {
      onDelete: 'set null',
    }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      'agent_enrollments_scope_target',
      sql`(${t.scope} = 'personal' and ${t.teamId} is null and ${t.projectId} is null)
          or (${t.scope} = 'team' and ${t.teamId} is not null and ${t.projectId} is null)
          or (${t.scope} = 'project' and ${t.teamId} is not null and ${t.projectId} is not null)`,
    ),
    index('agent_enrollments_user_created').on(t.userId, t.createdAt),
    index('agent_enrollments_expires').on(t.expiresAt),
  ],
);

/** Public MCP OAuth clients registered automatically by Claude/Codex. */
export const oauthClients = pgTable('oauth_clients', {
  id: text('id').primaryKey(),
  clientName: text('client_name').notNull(),
  clientUri: text('client_uri'),
  redirectUris: jsonb('redirect_uris').$type<string[]>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
});

/** Single-use, PKCE-bound authorization codes. Only the code hash is stored. */
export const oauthAuthorizationCodes = pgTable(
  'oauth_authorization_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    codeHash: text('code_hash').notNull().unique(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    enrollmentId: uuid('enrollment_id')
      .notNull()
      .references(() => agentEnrollments.id, { onDelete: 'cascade' }),
    redirectUri: text('redirect_uri').notNull(),
    resource: text('resource').notNull(),
    scope: text('scope').notNull(),
    codeChallenge: text('code_challenge').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('oauth_authorization_codes_expires').on(t.expiresAt)],
);

/**
 * Rotating public-client refresh tokens. Each generation is retained so reuse
 * of an already-spent token can revoke the whole credential family.
 */
export const oauthRefreshTokens = pgTable(
  'oauth_refresh_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tokenHash: text('token_hash').notNull().unique(),
    tokenId: uuid('token_id')
      .notNull()
      .references(() => tokens.id, { onDelete: 'cascade' }),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    resource: text('resource').notNull(),
    scope: text('scope').notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('oauth_refresh_tokens_token').on(t.tokenId),
    index('oauth_refresh_tokens_client').on(t.clientId),
  ],
);

export const webSessions = pgTable('web_sessions', {
  id: text('id').primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /**
   * Enough to answer "is that one me?", and deliberately no more.
   *
   * The browser and platform as the client stated them, truncated, plus the
   * address it last arrived from and when. A person looking at their own list
   * needs to tell one row from another; "Chrome on Windows" alone cannot
   * separate an intruder from the same person's other laptop, which is the
   * whole question the list exists to answer.
   *
   * This is the session's own data, shown only to the person it belongs to, and
   * it dies with the row — sessions are swept on expiry, so nothing here
   * outlives the access it describes. Do not add a second reader without saying
   * why on the page.
   */
  userAgent: text('user_agent'),
  lastIp: text('last_ip'),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  /**
   * When this browser session completed an authenticator-app or recovery-code
   * step. Null for every other session, including those of accounts without an
   * authenticator. A session is never created before the step is done
   * (`auth/signIn.ts`), so this records how it began rather than gating it.
   */
  mfaAt: timestamp('mfa_at', { withTimezone: true }),
}, (t) => [index('web_sessions_user').on(t.userId)]);

/**
 * One authenticator app per account (RFC 6238 TOTP).
 *
 * `secret_ref` is the sealed envelope from `sealAuthSecret` and never the
 * secret itself: there is no plaintext fallback, so a server without an
 * encryption key offers no enrollment at all. A row with `enabled_at` null is
 * an enrollment still waiting for its first valid code and grants nothing.
 * `last_step` is the highest TOTP time step ever accepted, which is the replay
 * guard: a code is accepted only by an update that moves it forward.
 */
export const userAuthenticators = pgTable('user_authenticators', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  secretRef: text('secret_ref').notNull(),
  pendingExpiresAt: timestamp('pending_expires_at', { withTimezone: true }),
  enabledAt: timestamp('enabled_at', { withTimezone: true }),
  lastStep: bigint('last_step', { mode: 'number' }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Single-use recovery codes, stored as sha256(user id + code). The codes are
 * random rather than chosen, so a slow hash would add nothing, and a digest
 * lookup is what makes spending one a single atomic update.
 */
export const recoveryCodes = pgTable(
  'recovery_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull().unique(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('recovery_codes_user').on(t.userId)],
);

/**
 * A sign-in waiting for its authenticator step.
 *
 * Deliberately not a `web_sessions` row: a browser here holds only the `mfa`
 * cookie naming this id, so it is signed out to every reader of sessions by
 * construction. `next` was sanitized when the row was written and is where the
 * finished sign-in goes; `session_days` carries a shorter session length where
 * the sign-in path had one.
 */
export const mfaChallenges = pgTable(
  'mfa_challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    method: text('method').notNull(),
    next: text('next').notNull(),
    sessionDays: real('session_days'),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('mfa_challenges_user').on(t.userId)],
);

/**
 * Every time an operator reset somebody's authenticator app: when, whose, who
 * did it and which of a closed set of reasons they chose. The operator's
 * record, read on `/admin/users/:id`; written only by `lib/authenticatorResets`
 * on the transaction that removes the app. No age sweep, a row cap. The
 * subject is the account row and its name is read when the page is drawn, so
 * an account deleted at its owner's request is shown by its scrubbed name; the
 * operator's name is kept as it read then, because who did it must survive
 * that operator's account changing later.
 */
export const authenticatorResets = pgTable(
  'authenticator_resets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    subjectId: uuid('subject_id').references(() => users.id, { onDelete: 'set null' }),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    actorLabel: text('actor_label').notNull(),
    /** 'lost_device' | 'lost_recovery_codes' | 'compromised'. Validated in lib/authenticatorResets. */
    reason: text('reason').notNull(),
  },
  (t) => [
    index('authenticator_resets_subject').on(t.subjectId, t.at),
    index('authenticator_resets_at').on(t.at),
  ],
);

export const snapshots = pgTable(
  'snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Repo identifier within the team (e.g. normalized remote URL or name). */
    repo: text('repo'),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    tokenId: uuid('token_id').references(() => tokens.id, { onDelete: 'set null' }),
    /**
     * Which machine of the owner this snapshot describes ("macbook", "win-desktop").
     * Normalized in lib/devices; the addressable key for a personal fleet, so
     * uniqueness ("latest") and retention are per (team, user, device).
     */
    deviceLabel: text('device_label').notNull().default('default'),
    /** Set when the push came from a registered agent installation (device_fingerprint identity). */
    deviceId: uuid('device_id').references(() => agentInstallations.id, { onDelete: 'set null' }),
    data: jsonb('data').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('snapshots_team_user_created').on(t.teamId, t.userId, t.createdAt),
    index('snapshots_team_user_device_created').on(
      t.teamId,
      t.userId,
      t.deviceLabel,
      t.createdAt,
    ),
  ],
);

/** One bounded unit of work performed by an agent installation on behalf of its owner. */
export const agentRuns = pgTable(
  'agent_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    installationId: uuid('installation_id')
      .notNull()
      .references(() => agentInstallations.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    taskKey: text('task_key'),
    intent: text('intent'),
    repo: text('repo'),
    branch: text('branch'),
    /**
     * The branch this run's checkout is held to by the opt-in branch guard
     * (`cli/src/branchGuard.ts`, migration `0066`): published by `stma branch
     * allow` or `stma branch guard install`, null when no guard was set. A
     * client report, like the branch beside it; refusals are run events.
     */
    allowedBranch: text('allowed_branch'),
    worktree: text('worktree'),
    baseSha: text('base_sha'),
    headSha: text('head_sha'),
    /**
     * Optional logical start operation identity. Older clients leave both
     * fields null; newer clients can retry a lost response without creating a
     * second run. The hash refuses reuse for different arguments.
     */
    startRequestId: uuid('start_request_id'),
    startRequestHash: text('start_request_hash'),
    generation: integer('generation').notNull().default(0),
    handedOffAt: timestamp('handed_off_at', { withTimezone: true }),
    waitingForGround: boolean('waiting_for_ground').notNull().default(false),
    status: text('status').notNull().default('starting'),
    policyHash: text('policy_hash'),
    environmentFingerprint: text('environment_fingerprint'),
    /**
     * Runs sharing this key are deliberate parallel attempts at one task, so they
     * are exempt from each other's collision warnings (domain/agents). Null means
     * "this run is on its own", which is what every pre-existing run was.
     */
    attemptGroup: text('attempt_group'),
    /**
     * The vendor allowance this run last reported: percent of the window spent,
     * the derived state, when it resets and what the client calls it. Only the
     * client can know these, so they are reported, never measured here.
     */
    quotaPct: integer('quota_pct'),
    quotaState: text('quota_state'),
    quotaResetsAt: timestamp('quota_resets_at', { withTimezone: true }),
    quotaLabel: text('quota_label'),
    /**
     * Where the number came from: "measured" (the client read it from a real
     * source) or "estimate" (the agent guessed). STMA acts on the first and only
     * records the second — a guessed percentage that triggers a handoff at the
     * wrong moment is worse than no percentage at all.
     */
    quotaSource: text('quota_source'),
    /**
     * What actually became of the change, reported by the forge's webhooks:
     * the PR that carried this run's branch and the last completed CI verdict
     * on it. Written by /api/hooks (github pull_request + workflow_run, ADO
     * service hooks), never inferred — a run with no webhook wired stays null,
     * and null renders as "not linked", not as "fine".
     */
    prNumber: integer('pr_number'),
    prUrl: text('pr_url'),
    prState: text('pr_state'),
    ciState: text('ci_state'),
    /**
     * What this run reported spending, in cents, and whether that number was
     * read from a billing surface or guessed. Same discipline as quota: an
     * estimate is stored and shown as one; only measured figures aggregate.
     */
    costCents: integer('cost_cents'),
    costSource: text('cost_source'),
    costReportedAt: timestamp('cost_reported_at', { withTimezone: true }),
    usageTokens: bigint('usage_tokens', { mode: 'number' }),
    usageTokenSource: text('usage_token_source'),
    usageInput: bigint('usage_input', { mode: 'number' }),
    cacheRead: bigint('cache_read', { mode: 'number' }),
    loopAlert: text('loop_alert'),
    loopAt: timestamp('loop_at', { withTimezone: true }),
    tokensReportedAt: timestamp('tokens_reported_at', { withTimezone: true }),
    /**
     * Set when the server closed this run to start its successor for a
     * different work item or contract revision (a controlled rotation). A hook
     * that lost the answer reads it here and adopts the successor rather than
     * starting a second run.
     */
    rotatedToRunId: uuid('rotated_to_run_id').references((): AnyPgColumn => agentRuns.id, {
      onDelete: 'set null',
    }),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [
    index('agent_runs_team_status_heartbeat').on(t.teamId, t.status, t.lastHeartbeatAt),
    index('agent_runs_installation_started').on(t.installationId, t.startedAt),
    uniqueIndex('agent_runs_installation_start_request')
      .on(t.installationId, t.startRequestId)
      .where(sql`start_request_id is not null`),
    // The predecessor of a run, read by the evidence pack and the rotation, and
    // the `set null` every deleted run runs on this table itself: agent_runs is
    // never swept, so unindexed each of those was a scan of every run there is.
    index('agent_runs_rotated_to').on(t.rotatedToRunId).where(sql`rotated_to_run_id is not null`),
  ],
);

/**
 * Immutable client-reported repository observations for one run. A checkpoint
 * is provenance, not provider verification or authority to mutate a checkout.
 */
export const runCheckpoints = pgTable(
  'run_checkpoints',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    installationId: uuid('installation_id')
      .notNull()
      .references(() => agentInstallations.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    repositoryIdentity: text('repository_identity').notNull(),
    commitSha: text('commit_sha').notNull(),
    worktreeClean: boolean('worktree_clean').notNull(),
    reproducibility: jsonb('reproducibility').$type<Reproducibility>(),
    tests: jsonb('tests').$type<Array<{ name: string; state: string; detail?: string }>>().notNull(),
    requestId: uuid('request_id').notNull(),
    requestHash: text('request_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('run_checkpoints_run_request').on(t.runId, t.requestId),
    index('run_checkpoints_run_created').on(t.runId, t.createdAt),
    check('run_checkpoints_kind', sql`${t.kind} in ('start', 'delivery', 'tested')`),
  ],
);

// Transactional publication. A per-project head serializes appends through
// commit, so a late commit cannot fall behind an already issued cursor.
export const eventHeads = pgTable('project_event_heads', {
  projectId: uuid('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  position: bigint('position', { mode: 'number' }).notNull(),
});
export const projectEvents = pgTable('project_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  position: bigint('position', { mode: 'number' }).notNull(),
  name: text('name').notNull(),
  subject: uuid('subject').notNull(),
  // A deleted audience must not turn a targeted event into a broadcast.
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  installationId: uuid('installation_id').references(() => agentInstallations.id, { onDelete: 'cascade' }),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('project_event_order').on(t.projectId, t.position),
  index('project_event_age').on(t.at),
]);

/** Retained client counters only. Raw log records never enter the database. */
export const runTelemetry = pgTable('run_telemetry', {
  runId: uuid('run_id').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  digest: text('digest').notNull(),
  kind: text('kind').notNull(),
  tool: text('tool'),
  outcome: text('outcome'),
  durationMs: integer('duration_ms'),
  reportedAt: timestamp('reported_at', { withTimezone: true }).notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.runId, t.digest] }),
  index('run_telemetry_retention').on(t.recordedAt),
]);

/** Append-only, typed metadata trail for an agent run. */
export const agentEvents = pgTable(
  'agent_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    detail: jsonb('detail'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('agent_events_run_created').on(t.runId, t.createdAt)],
);

/** Leased paths/components/contracts an active run expects to read or change. */
export const workClaims = pgTable(
  'work_claims',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    resourceType: text('resource_type').notNull(),
    resourceKey: text('resource_key').notNull(),
    operation: text('operation').$type<import('@bridge/shared').SymbolOperation>(),
    access: text('access').notNull().default('write'),
    /** Declared before work, or observed later from the dirty worktree. */
    source: text('source').notNull().default('planned'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }).notNull(),
    /** When this run last declared it: restating scope rewrites the row, which is how moved ground is acknowledged. */
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * When this run first declared it and has held it since. Carried across
     * restatements, so it says who was on the ground first: that run keeps the
     * right of way, and a run that declares the same ground later waits for it.
     * Null on rows older than the column, which therefore yield to nobody.
     */
    firstDeclaredAt: timestamp('first_declared_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('work_claims_run_resource').on(
      t.runId,
      t.resourceType,
      t.resourceKey,
      t.access,
      t.source,
    ),
    index('work_claims_lease').on(t.leaseExpiresAt),
  ],
);

/** Versioned, canonical team/project policy documents. */
export const policyBundles = pgTable(
  'policy_bundles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    scopeKey: text('scope_key').notNull(),
    version: integer('version').notNull(),
    status: text('status').notNull().default('active'),
    document: jsonb('document').notNull(),
    hash: text('hash').notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('policy_bundles_team_scope_version').on(t.teamId, t.scopeKey, t.version)],
);

export const policyReceipts = pgTable('policy_receipts', {
  runId: uuid('run_id')
    .primaryKey()
    .references(() => agentRuns.id, { onDelete: 'cascade' }),
  expectedHash: text('expected_hash').notNull(),
  reportedHash: text('reported_hash'),
  drift: boolean('drift').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Stable Knowledge Hub identity. Draft and published content lives only in the
 * immutable version table; these pointers are the small mutable lifecycle head.
 */
export const knowledgeItems = pgTable(
  'knowledge_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    stableKey: text('stable_key').notNull(),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    state: text('state').notNull().default('active'),
    currentVersionId: uuid('current_version_id').references(
      (): AnyPgColumn => knowledgeVersions.id,
      { onDelete: 'set null' },
    ),
    draftVersionId: uuid('draft_version_id').references(
      (): AnyPgColumn => knowledgeVersions.id,
      { onDelete: 'set null' },
    ),
    /** Incremented by every pointer/lifecycle CAS; content rows are never updated. */
    generation: integer('generation').notNull().default(0),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * Set while the record is restricted: on top of its audience, only the
     * workspace's owners and people given `knowledge.read` on it directly
     * (`knowledge_read_grants`) read it. On the item rather than a version, so
     * restricting it also covers every later read of an older version.
     * Written only by `domain/accessManagement.ts`.
     */
    restrictedAt: timestamp('restricted_at', { withTimezone: true }),
    restrictedBy: uuid('restricted_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    uniqueIndex('knowledge_items_team_key').on(t.teamId, t.stableKey),
    index('knowledge_items_team_state').on(t.teamId, t.state, t.updatedAt),
    check('knowledge_items_state', sql`${t.state} in ('active', 'archived', 'withdrawn', 'deleted')`),
  ],
);

/** Immutable Knowledge Hub content/source/audience revision. */
export const knowledgeVersions = pgTable(
  'knowledge_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    itemId: uuid('item_id')
      .notNull()
      .references(() => knowledgeItems.id, { onDelete: 'cascade' }),
    /** Duplicated for SQL-first tenant filtering; the domain verifies it against the item. */
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    /** Every draft/publish append advances revision; publication numbers only published copies. */
    revision: integer('revision').notNull(),
    publication: integer('publication'),
    status: text('status').notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    bodyHash: text('body_hash').notNull(),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    // From an authenticated installation only. Legacy and browser drafts have no agent attribution.
    authorClient: text('author_client'),
    publisherId: uuid('publisher_id').references(() => users.id, { onDelete: 'set null' }),
    audienceType: text('audience_type').notNull(),
    sourceType: text('source_type').notNull(),
    sourceUri: text('source_uri'),
    sourceRepository: text('source_repository'),
    sourceCommit: text('source_commit'),
    sourcePath: text('source_path'),
    /** Source observation, source change and owner review are intentionally distinct facts. */
    sourceCheckedAt: timestamp('source_checked_at', { withTimezone: true }),
    sourceChangedAt: timestamp('source_changed_at', { withTimezone: true }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    /** Persistent diagnostic; content stays immutable while resolution metadata may advance. */
    conflictsWithVersionId: uuid('conflicts_with_version_id').references(
      (): AnyPgColumn => knowledgeVersions.id,
      { onDelete: 'set null' },
    ),
    conflictReason: text('conflict_reason'),
    conflictDetectedAt: timestamp('conflict_detected_at', { withTimezone: true }),
    conflictResolvedAt: timestamp('conflict_resolved_at', { withTimezone: true }),
    validUntil: timestamp('valid_until', { withTimezone: true }),
    reviewAfter: timestamp('review_after', { withTimezone: true }),
    supersedesVersionId: uuid('supersedes_version_id').references(
      (): AnyPgColumn => knowledgeVersions.id,
      { onDelete: 'set null' },
    ),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('knowledge_versions_item_revision').on(t.itemId, t.revision),
    uniqueIndex('knowledge_versions_item_publication')
      .on(t.itemId, t.publication)
      .where(sql`publication is not null`),
    index('knowledge_versions_team_status').on(t.teamId, t.status, t.publishedAt),
    check('knowledge_versions_status', sql`${t.status} in ('draft', 'published')`),
    check(
      'knowledge_versions_publication_shape',
      sql`(${t.status} = 'draft' and ${t.publication} is null and ${t.publisherId} is null and ${t.publishedAt} is null)
          or (${t.status} = 'published' and ${t.publication} is not null and ${t.publisherId} is not null and ${t.publishedAt} is not null)`,
    ),
    check(
      'knowledge_versions_audience',
      sql`${t.audienceType} in ('workspace_members', 'selected_projects')`,
    ),
    check('knowledge_versions_source', sql`${t.sourceType} in ('native', 'import')`),
    check(
      'knowledge_versions_conflict_shape',
      sql`(${t.conflictsWithVersionId} is null and ${t.conflictReason} is null and ${t.conflictDetectedAt} is null)
          or (${t.conflictsWithVersionId} is not null and ${t.conflictReason} is not null and ${t.conflictDetectedAt} is not null)`,
    ),
  ],
);

/** Project audiences are rows, never a JSON list checked after retrieval. */
export const knowledgeAudienceProjects = pgTable(
  'knowledge_audience_projects',
  {
    versionId: uuid('version_id')
      .notNull()
      .references(() => knowledgeVersions.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.versionId, t.projectId] }),
    index('knowledge_audience_team_project').on(t.teamId, t.projectId, t.versionId),
  ],
);

/**
 * A person given `knowledge.read` on one record directly (2026-12-05). It
 * matters only while the record is restricted, and only while the person's
 * current membership began no later than the grant: removing somebody and
 * inviting them again starts a new membership row, so an old grant never comes
 * back with them, and nothing has to find and delete it at every removal path.
 * Written only by `domain/accessManagement.ts`.
 */
export const knowledgeReadGrants = pgTable(
  'knowledge_read_grants',
  {
    itemId: uuid('item_id')
      .notNull()
      .references(() => knowledgeItems.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    grantedBy: uuid('granted_by').references(() => users.id, { onDelete: 'set null' }),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.userId] }),
    index('knowledge_read_grants_team_user').on(t.teamId, t.userId),
  ],
);

/**
 * One applied access change (2026-12-05): the receipt that makes a retried
 * `apply_access_change` answer with the first result, and the record of who
 * changed whose access, through which connection, and when. The audit id an
 * agent is told is this row's id. Cascades with its workspace, like the other
 * per-workspace operator records; no age sweep, a row cap in `lib/cleanup.ts`.
 */
export const accessChanges = pgTable(
  'access_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    actorLabel: text('actor_label'),
    /** The connection that applied it; null for the browser. */
    tokenId: uuid('token_id').references(() => tokens.id, { onDelete: 'set null' }),
    installationId: uuid('installation_id').references(() => agentInstallations.id, { onDelete: 'set null' }),
    /** 'mcp' | 'browser'. */
    channel: text('channel').notNull(),
    requestId: uuid('request_id').notNull(),
    /** sha256 of the exact plan token applied; a reused request id with another plan is a conflict. */
    planHash: text('plan_hash').notNull(),
    commands: jsonb('commands').notNull(),
    /** The answer as it was given, returned again on a replay. */
    result: jsonb('result').notNull(),
    revisionBefore: text('revision_before').notNull(),
    revisionAfter: text('revision_after').notNull(),
  },
  (t) => [
    uniqueIndex('access_changes_actor_request').on(t.actorId, t.requestId),
    index('access_changes_team').on(t.teamId, t.at.desc()),
    check('access_changes_channel', sql`${t.channel} in ('mcp', 'browser')`),
  ],
);

/**
 * Secrets this server keeps for itself. The first is `access_plan_key`, which
 * seals the plan token `preview_access_change` returns and the cursor
 * `get_access` returns: written once on first use (`on conflict do nothing`,
 * then read back), so every replica reads the same row and a plan previewed on
 * one is applied on another. Never written by a migration: the PGlite upgrade
 * replays migrations and then copies rows.
 */
export const serverSecrets = pgTable('server_secrets', {
  name: text('name').primaryKey(),
  value: text('value').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Immutable resolver output; KH-3 will attach these manifests to runs/handoffs. */
export const knowledgeContexts = pgTable(
  'knowledge_contexts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
    tokenId: uuid('token_id').references(() => tokens.id, { onDelete: 'set null' }),
    runId: uuid('run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    checkpointId: uuid('checkpoint_id').references(() => runCheckpoints.id, {
      onDelete: 'set null',
    }),
    query: text('query'),
    purpose: text('purpose').notNull().default('retrieval'),
    resolverVersion: text('resolver_version').notNull(),
    manifest: jsonb('manifest').$type<Record<string, unknown>>().notNull(),
    /** Exact server-produced envelope for retry-safe context delivery. */
    response: jsonb('response').$type<Record<string, unknown>>(),
    byteSize: integer('byte_size').notNull(),
    truncated: boolean('truncated').notNull().default(false),
    omittedCount: integer('omitted_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('knowledge_contexts_team_created').on(t.teamId, t.createdAt),
    uniqueIndex('knowledge_contexts_run_start')
      .on(t.runId)
      .where(sql`purpose = 'run_start' and run_id is not null`),
    check(
      'knowledge_contexts_purpose',
      sql`${t.purpose} in ('retrieval', 'run_start', 'handoff_resume')`,
    ),
  ],
);

/**
 * Delivery evidence, not compliance: server-served and client-reported moments
 * are separate facts and a missing report is never promoted into success.
 */
export const knowledgeReceipts = pgTable(
  'knowledge_receipts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    contextId: uuid('context_id')
      .notNull()
      .references(() => knowledgeContexts.id, { onDelete: 'cascade' }),
    tokenId: uuid('token_id').references(() => tokens.id, { onDelete: 'set null' }),
    installationId: uuid('installation_id').references(() => agentInstallations.id, {
      onDelete: 'set null',
    }),
    runId: uuid('run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    servedAt: timestamp('served_at', { withTimezone: true }).notNull().defaultNow(),
    reportedAt: timestamp('reported_at', { withTimezone: true }),
    reportedManifestHash: text('reported_manifest_hash'),
  },
  (t) => [index('knowledge_receipts_context').on(t.contextId, t.servedAt)],
);

/** Project golden-environment snapshots used by run preflight. */
export const environmentBaselines = pgTable(
  'environment_baselines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    data: jsonb('data').notNull(),
    fingerprint: text('fingerprint').notNull(),
    active: boolean('active').notNull().default(true),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('environment_baselines_project_active').on(t.projectId, t.active, t.createdAt)],
);

/**
 * One recorded environment-preflight decision, so "this machine was told it was
 * misconfigured" leaves a trace an owner can read afterwards (/app/teams/:slug/governance).
 *
 * `details` keeps a compact, already-derived shape — per-section difference counts and the
 * policy violations — never the machine's environment values, which stay on the machine
 * exactly as they do for snapshots.
 */
export const environmentChecks = pgTable(
  'environment_checks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** The run this preflight guarded, when the agent passed one. */
    runId: uuid('run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    /** 'ok' | 'warning' | 'critical' | 'no_baseline' — the preflight verdict. */
    status: text('status').notNull(),
    fingerprint: text('fingerprint').notNull(),
    baselineFingerprint: text('baseline_fingerprint'),
    /** One human-readable line for the governance table. */
    summary: text('summary'),
    details: jsonb('details'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('environment_checks_team_created').on(t.teamId, t.createdAt),
    index('environment_checks_project_created').on(t.projectId, t.createdAt),
  ],
);

export const debugSessions = pgTable(
  'debug_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    /** 'debug' | 'announcements' (one pinned channel per team). */
    kind: text('kind').notNull().default('debug'),
    title: text('title').notNull(),
    status: text('status').notNull().default('open'),
    openedBy: uuid('opened_by').references(() => users.id),
    context: jsonb('context'),
    resolution: jsonb('resolution'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [
    /** At most one announcements channel per team — makes the lazy-create race safe. */
    uniqueIndex('debug_sessions_team_announcements')
      .on(t.teamId)
      .where(sql`kind = 'announcements'`),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => debugSessions.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id').references(() => users.id),
    tokenId: uuid('token_id').references(() => tokens.id, { onDelete: 'set null' }),
    kind: text('kind').notNull().default('note'),
    /** Self-reported agent name, e.g. "claude-code" or "cursor". */
    via: text('via'),
    body: text('body').notNull(),
    attachments: jsonb('attachments'),
    /**
     * Structured content STMA generated itself — today the handoff's resume block
     * (branch, task, scope, the exact start_run call). Kept out of `body` because
     * a reader must be able to tell what a person typed from what the server
     * recorded: the first is data, the second is safe to act on.
     */
    payload: jsonb('payload'),
    inboxReplyTo: uuid('inbox_reply_to').references((): AnyPgColumn => messages.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('messages_session_created').on(t.sessionId, t.createdAt),
    uniqueIndex('inbox_question_answer').on(t.inboxReplyTo).where(sql`inbox_reply_to is not null`),
  ],
);

/** One encrypted VAPID key per origin, shared by replicas. */
export const inboxPushKeys = pgTable('inbox_push_keys', {
  origin: text('origin').primaryKey(),
  publicKey: text('public_key').notNull(),
  sealedKey: text('sealed_key').notNull(),
});

export const inboxPushDevices = pgTable('inbox_push_devices', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sessionProof: text('session_proof').notNull(),
  endpointHash: text('endpoint_hash').notNull().unique(),
  sealedSubscription: text('sealed_subscription').notNull(),
  nextCheckAt: timestamp('next_check_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, t => [
  index('inbox_push_user').on(t.userId, t.sessionProof),
  index('inbox_push_due').on(t.nextCheckAt),
  index('inbox_push_expiry').on(t.expiresAt),
]);

export const inboxPushReceipts = pgTable('inbox_push_receipts', {
  deviceId: uuid('device_id').notNull().references(() => inboxPushDevices.id, { onDelete: 'cascade' }),
  digest: text('digest').notNull(),
  sentAt: timestamp('sent_at', { withTimezone: true }).notNull(),
}, t => [
  primaryKey({ columns: [t.deviceId, t.digest] }),
  index('inbox_push_sent').on(t.sentAt),
]);

/** A verified private chat paired to one currently signed-in browser session.
 * Never store its cookie, message contents, pairing code or callback body. */
export const inboxPairings = pgTable('inbox_pairings', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider: text('provider').notNull(),
  actor: text('actor').notNull(),
  codeHash: text('code_hash').unique(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  sessionProof: text('session_proof'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, t => [uniqueIndex('inbox_paired_actor').on(t.provider, t.actor), index('inbox_expiry').on(t.expiresAt)]);

/** Only a reviewed, named decision may be confirmed in chat. */
export const inboxIntents = pgTable('inbox_intents', {
  id: uuid('id').primaryKey(),
  pairingId: uuid('pairing_id').notNull().references(() => inboxPairings.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  ref: uuid('ref').notNull(),
  snapshot: text('snapshot').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, t => [index('inbox_intent_expiry').on(t.expiresAt), uniqueIndex('inbox_pending').on(t.pairingId, t.kind, t.ref)]);

export const inboxCallbacks = pgTable('inbox_callbacks', {
  digest: text('digest').primaryKey(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, t => [index('inbox_callback_expiry').on(t.expiresAt)]);

/** Durable onboarding observations, separate from the bounded activity feed. */
export const launchAttempts = pgTable('launch_attempts', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  intent: text('intent').notNull().default('my_agents'),
  sessionId: uuid('session_id').references(() => debugSessions.id, { onDelete: 'set null' }),
  firstInstallationId: uuid('first_installation_id').references(() => agentInstallations.id, { onDelete: 'set null' }),
  secondInstallationId: uuid('second_installation_id').references(() => agentInstallations.id, { onDelete: 'set null' }),
  firstConnectedAt: timestamp('first_connected_at', { withTimezone: true }),
  secondConnectedAt: timestamp('second_connected_at', { withTimezone: true }),
  exchangeConfirmedAt: timestamp('exchange_confirmed_at', { withTimezone: true }),
  firstRealResultAt: timestamp('first_real_result_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index('launch_owner_scope').on(t.userId, t.teamId, t.projectId)]);

/** An offer is not accepted merely because somebody asks a question in chat. */
export const handoffs = pgTable('handoffs', {
  id: uuid('id').primaryKey().defaultRandom(),
  sessionId: uuid('session_id').notNull().unique().references(() => debugSessions.id, { onDelete: 'cascade' }),
  offeredBy: uuid('offered_by').notNull().references(() => users.id, { onDelete: 'cascade' }),
  targetUserId: uuid('target_user_id').references(() => users.id, { onDelete: 'set null' }),
  /**
   * Set when the brief was assigned to one named agent rather than offered to a
   * person or to the team. Only that installation may accept, resume or complete
   * it: a lead who said "Codex B, take this" has already decided who, and a
   * second agent on the same account taking it instead is exactly the race the
   * name was meant to prevent.
   */
  targetInstallationId: uuid('target_installation_id').references(() => agentInstallations.id, {
    onDelete: 'set null',
  }),
  /** `handoff` (an agent stopping) or `assignment` (a lead starting somebody). */
  kind: text('kind').notNull().default('handoff'),
  acceptedBy: uuid('accepted_by').references(() => users.id, { onDelete: 'set null' }),
  installationId: uuid('installation_id').references(() => agentInstallations.id, { onDelete: 'set null' }),
  checkpointId: uuid('checkpoint_id').references(() => runCheckpoints.id, { onDelete: 'set null' }),
  reproducibilityPolicy: jsonb('reproducibility_policy').$type<HandoffPolicy>(),
  reproducibilityResult: jsonb('reproducibility_result').$type<HandoffCheck>(),
  knowledgeContextId: uuid('knowledge_context_id').references(() => knowledgeContexts.id, {
    onDelete: 'set null',
  }),
  /** Receiver-scoped context resolved once on resume, retained for exact replay. */
  resumedKnowledgeContextId: uuid('resumed_knowledge_context_id').references(
    () => knowledgeContexts.id,
    { onDelete: 'set null' },
  ),
  state: text('state').notNull().default('offered'),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  resumedAt: timestamp('resumed_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('handoff_state').on(t.state, t.updatedAt),
  check('handoffs_kind', sql`${t.kind} in ('handoff', 'assignment')`),
]);

/** Retry receipts are scoped to the issuing credential and retained with the session. */
export const handoffRequests = pgTable('handoff_requests', {
  tokenId: uuid('token_id').notNull().references(() => tokens.id, { onDelete: 'cascade' }),
  requestKey: text('request_key').notNull(),
  requestHash: text('request_hash').notNull(),
  sessionId: uuid('session_id').notNull().references(() => debugSessions.id, { onDelete: 'cascade' }),
  response: jsonb('response').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.tokenId, t.requestKey] })]);

export const activity = pgTable(
  'activity',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    tokenId: uuid('token_id').references(() => tokens.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    detail: text('detail'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('activity_team_created').on(t.teamId, t.createdAt),
    index('activity_user_created').on(t.userId, t.createdAt),
  ],
);

/** Operator-only design-partner CRM (the /admin area); never shown to teams. */
export const crmContacts = pgTable('crm_contacts', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  org: text('org'),
  /** Email address or handle — whatever reaches the person. */
  contact: text('contact'),
  /** Pipeline stage; validated in routes/admin against CRM_STATUSES. */
  status: text('status').notNull().default('lead'),
  source: text('source'),
  notes: text('notes'),
  nextActionAt: timestamp('next_action_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Operator-only error log powering /admin/ops. Written by the app error handler and
 * the process-level exception monitor; never shown to teams.
 *
 * userId/teamSlug are deliberately plain text columns without foreign keys: an error
 * record must never block deleting the user or team it happens to mention, and it
 * must survive them. Message and stack are redacted (lib/redact) before insert.
 */
export const errorEvents = pgTable(
  'error_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    /** 'http' (request handler) | 'unhandled' (process-level). Validated in lib/errors. */
    kind: text('kind').notNull().default('http'),
    method: text('method'),
    path: text('path'),
    status: integer('status'),
    message: text('message').notNull(),
    stack: text('stack'),
    userId: text('user_id'),
    teamSlug: text('team_slug'),
    requestId: text('request_id'),
  },
  (t) => [index('error_events_at').on(t.at.desc())],
);

/**
 * One closed five-minute bucket of load, so `/admin/ops` can answer "was last
 * Tuesday worse than today" and not only "what is this process doing now".
 *
 * Everything else about load lives in `lib/metrics` as a ring in one process's
 * memory: it dies with the container, and a second replica would tell a
 * different story. This is the record.
 *
 * **Five minutes**, chosen against the two neighbours. One minute is 43,200 rows
 * a month to re-answer a question the live ring already answers for the last
 * hour. One hour is 720 rows, but a five-minute outage disappears into a
 * twelfth of a bar and "when did it spike" stops having an answer. Five minutes
 * is 8,640 rows a month and keeps the shape of a spike.
 *
 * **The latency histogram is stored, not a percentile.** A p95 cannot be
 * averaged, summed or rolled up into an hour — the only honest way to answer
 * p95-over-a-day is to add the histograms and recompute, which is what
 * `percentileFrom` does. Storing a mean and calling it p95 is the mistake this
 * column exists to refuse.
 *
 * **One row per process per bucket.** `instance` is a boot id, so the writer is
 * correct with the single replica this app is pinned to today and does not
 * silently become wrong with two: a second replica adds its own row, and every
 * reader groups by bucket and sums — counts add, histograms add element-wise,
 * peaks take a max. Two restarts in one bucket also show as two rows, which is
 * how the history records a restart without a second table.
 */
export const loadSamples = pgTable(
  'load_samples',
  {
    /** Boot id of the reporting process — new on every start, so a restart is visible. */
    instance: text('instance').notNull(),
    /** Start of the bucket, UTC, always a multiple of LOAD_BUCKET_MS. */
    bucketAt: timestamp('bucket_at', { withTimezone: true }).notNull(),
    /** Minutes of the five this process observed; below five the bucket is partial. */
    minutes: integer('minutes').notNull().default(0),
    requests: integer('requests').notNull().default(0),
    redirects: integer('redirects').notNull().default(0),
    clientErrors: integer('client_errors').notNull().default(0),
    serverErrors: integer('server_errors').notNull().default(0),
    rateLimited: integer('rate_limited').notNull().default(0),
    /** One count per LATENCY_BUCKETS index in lib/metrics; that array is the row's meaning. */
    latency: jsonb('latency').$type<number[]>().notNull(),
    /** Worst event-loop lag sampled in the bucket, ms. */
    loopLagMaxMs: integer('loop_lag_max_ms').notNull().default(0),
    /** Peak resident set size, in MB rather than bytes: integer holds 2.1 GB of bytes. */
    rssMb: integer('rss_mb').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.instance, t.bucketAt] }),
    index('load_samples_bucket').on(t.bucketAt.desc()),
  ],
);

/**
 * When a workspace's ceiling moved, and who moved it.
 *
 * The operator question this answers is a customer saying "this used to work".
 * Until now a plan switch reached stdout and nothing else, and the Stripe
 * webhook — the writer for every change nobody made by hand — reached the
 * billing log and nothing else either.
 *
 * Every ceiling in this product today is a function of exactly two things:
 * `teams.plan`, and the EE evaluation that overrides the whole limit set for 14
 * days without touching that column. So there are two `field` values and two
 * writers, and `lib/ceilings` owns both; a test refuses any other write to
 * `teams.plan`. Membership add/role/removal are deliberately *not* here: they
 * spend a ceiling rather than move one, they already reach the team activity
 * feed, and routine membership churn would bury the handful of rows an operator
 * opens this table to find.
 *
 * `previous`/`next` are text because the fields they describe are not one type —
 * a plan id and an evaluation window are both best read as the words a person
 * would say. `detail` is written only by this codebase and never from a request
 * body, for the same reason `field` and `source` are closed sets: a log a caller
 * can write sentences into is not a log.
 */
/**
 * A plan an operator gave a workspace, beside the plan it has.
 *
 * It rides beside `teams.plan` the way the EE evaluation does rather than
 * writing the column, and that is the whole design: `setTeamPlan` stays the one
 * writer of `teams.plan`, what Stripe or an operator set there is untouched
 * while the grant lasts, and when a dated grant ends the workspace is simply
 * back on its own plan with nothing to unwind and nothing to sweep —
 * `lib/planGrants` compares `ends_at` with the clock on every read.
 *
 * One row per workspace: giving again replaces it, and the history of every
 * give, change and revoke is in `ceiling_changes` under the field `grant`.
 * `ends_at` null means no end date. It is the first instant the grant no longer
 * applies, so a grant "through 31 December" ends at 1 January 00:00 UTC.
 */
export const planGrants = pgTable(
  'plan_grants',
  {
    teamId: uuid('team_id')
      .primaryKey()
      .references(() => teams.id, { onDelete: 'cascade' }),
    plan: text('plan').notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }),
    /** The operator's own words about why, shown only on /admin and never logged. */
    note: text('note'),
    grantedBy: uuid('granted_by').references(() => users.id, { onDelete: 'set null' }),
    /** Their username as it read then, so a deleted account still names the grant. */
    grantedByLabel: text('granted_by_label'),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Free is the floor every workspace already stands on; granting it would be
    // a row that changes nothing and reads like it did something.
    check('plan_grants_plan', sql`${t.plan} in ('solo', 'team', 'enterprise')`),
  ],
);

export const ceilingChanges = pgTable(
  'ceiling_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    /** The workspace's slug when it happened — a workspace can be renamed afterwards. */
    teamSlug: text('team_slug').notNull(),
    /** 'plan' | 'evaluation' | 'grant'. Validated in lib/ceilings. */
    field: text('field').notNull(),
    previous: text('previous'),
    next: text('next'),
    /** 'operator' | 'billing' | 'owner'. Validated in lib/ceilings. */
    source: text('source').notNull(),
    /** Null when no human did it — a Stripe webhook has no actor. */
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    /** Their username as it read then, so a deleted account still names the change. */
    actorLabel: text('actor_label'),
    /** The exact route or event that carried it. */
    route: text('route').notNull(),
    detail: text('detail'),
  },
  (t) => [
    index('ceiling_changes_at').on(t.at.desc()),
    index('ceiling_changes_team').on(t.teamId, t.at.desc()),
  ],
);

/**
 * Who gained or lost access to a workspace, and who did it.
 *
 * The other half of `ceiling_changes`, and deliberately a second table rather
 * than a `field` value on the first. A ceiling change is (workspace, field,
 * previous, next) and a membership change is (workspace, *person*, previous
 * role, next role): merging them would leave half the columns null in half the
 * rows, and both of the questions an operator actually asks — "what happened to
 * this person" and "what did this workspace lose" — would have to filter on
 * `field` before they could begin. They also differ in volume by an order of
 * magnitude, which is the reason the ceiling table names for keeping membership
 * churn out of it.
 *
 * It is **not** the team activity feed, which already carries member_joined /
 * member_removed / member_promoted for the workspace's own members to read.
 * Different readers, different retention: the feed is swept by age (by plan, on
 * the hosted service), is capped per team, and a team owner deleting their
 * workspace deletes it. This is the operator's, has no age sweep, and can be
 * read across every workspace at once. Both are written where both apply; where
 * only one applies — an account deleting itself writes no feed row in anybody's
 * workspace, an organization deprovisioning writes across several — the gap was
 * the thing worth closing.
 *
 * It **cascades with the workspace**, exactly like `ceiling_changes` and for the
 * same reason: the record explains access *to a workspace*, and once the
 * workspace is gone its absence is the answer. The consequence is stated rather
 * than hidden — deleting a team wipes every membership in it and this table
 * cannot record that, because the rows would be deleted by the same
 * transaction, so `lib/memberships` does not write them and says why.
 */
export const membershipChanges = pgTable(
  'membership_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    /** The workspace's slug when it happened — a workspace can be renamed afterwards. */
    teamSlug: text('team_slug').notNull(),
    /** 'added' | 'role_changed' | 'removed'. Validated in lib/memberships. */
    action: text('action').notNull(),
    /** Whose access moved. Null once the account row itself is gone. */
    subjectId: uuid('subject_id').references(() => users.id, { onDelete: 'set null' }),
    /**
     * Their username as it read then — deliberately null on the one path where
     * the subject asked to be erased. See `lib/memberships`.
     */
    subjectLabel: text('subject_label'),
    /** The role before and after: null on the side where there was no membership. */
    previousRole: text('previous_role'),
    nextRole: text('next_role'),
    /** 'owner' | 'operator' | 'invite' | 'identity' | 'self'. Validated in lib/memberships. */
    source: text('source').notNull(),
    /** Null when no human did it — SCIM deprovisioning has no actor. */
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    actorLabel: text('actor_label'),
    /** The exact route or event that carried it. */
    route: text('route').notNull(),
    /**
     * True when this removal left the workspace with no owner at all. The core
     * console and `/admin` both refuse that; the organization deprovisioning
     * path deliberately does not, so this column is where it shows up.
     */
    leftOwnerless: boolean('left_ownerless').notNull().default(false),
    /**
     * One act that touched several workspaces shares one id, so "what did that
     * one deprovisioning do" is a single query rather than a guess from
     * timestamps.
     */
    groupId: uuid('group_id'),
    detail: text('detail'),
  },
  (t) => [
    index('membership_changes_at').on(t.at.desc()),
    index('membership_changes_team').on(t.teamId, t.at.desc()),
    index('membership_changes_subject').on(t.subjectId, t.at.desc()),
    index('membership_changes_group').on(t.groupId),
  ],
);

/**
 * Per-user email notification switches. A user who never opened the preferences
 * page has no row at all — NOTIFICATION_DEFAULTS in lib/notifications answers for
 * them, so the events that matter arrive without anyone opting in first.
 */
export const notificationPrefs = pgTable('notification_prefs', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** A message in a session you opened or already posted in. */
  sessionReply: boolean('session_reply').notNull().default(true),
  /** A session you take part in was resolved. */
  sessionResolved: boolean('session_resolved').notNull().default(true),
  /** Your account was added to a team. */
  teamJoined: boolean('team_joined').notNull().default(true),
  /**
   * Somebody joined a workspace you own, or could not because it is at its
   * plan's member limit. On by default: an owner is the one person who can
   * act on either, and on a paid Team every join is a seat on their bill.
   */
  memberJoined: boolean('member_joined').notNull().default(true),
  /**
   * An agent of yours has been waiting for a person for a while on work it was
   * given, or said it is blocked. On by default: nothing else tells somebody
   * who walked away from the terminal, and it is one mail per wait.
   */
  agentWaiting: boolean('agent_waiting').notNull().default(true),
  /** Team-wide announcements: broadcast to everyone, so off unless asked for. */
  announcements: boolean('announcements').notNull().default(false),
  /**
   * Personal Slack/Discord incoming webhook. The team webhook on `teams` tells a
   * channel that something happened; this one reaches the person it happened to,
   * on the surface they actually watch. Same switches govern both, and the same
   * SSRF guard (lib/notify) applies.
   */
  webhookUrl: text('webhook_url'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Per-team outbound integration credentials. One row per (team, provider).
 *
 * The token is stored as given: it has to be replayable to call the provider,
 * which a hash cannot do. It is write-only from the browser's side — never
 * rendered back, only its tail — and moving it into a key vault is the deferred
 * item this table is named for.
 */
export const teamIntegrations = pgTable(
  'team_integrations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    /** 'github', 'azure-devops', 'jira' or 'clickup'. */
    provider: text('provider').notNull().default('github'),
    /**
     * The human-readable locator, whatever "where" means for the provider:
     * github "owner/name", azure-devops "org/project/repo", jira host, clickup workspace id.
     */
    repo: text('repo').notNull(),
    token: text('token').notNull(),
    /** Post a comment on the issue when a run that names it finishes or hands off. */
    commentOnFinish: boolean('comment_on_finish').notNull().default(true),
    /** Provider extras not in locator/secret (jira email; clickup name + project/list bindings). */
    config: jsonb('config'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('team_integrations_team_provider_repo').on(t.teamId, t.provider, t.repo)],
);

/** Signing material stays separate from integration settings and display DTOs. */
export const linearHooks = pgTable('linear_hooks', {
  connectionId: uuid('connection_id').primaryKey().references(() => teamIntegrations.id, { onDelete: 'cascade' }),
  secret: text('secret').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const providerPosts = pgTable('provider_posts', {
  id: uuid('id').primaryKey().defaultRandom(),
  workId: uuid('work_id').notNull().references(() => workItems.id, { onDelete: 'cascade' }),
  actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
  connectionId: uuid('connection_id').references(() => teamIntegrations.id, { onDelete: 'set null' }),
  provider: text('provider').notNull(),
  target: text('target').notNull(),
  digest: text('digest').notNull(),
  status: text('status').notNull().default('pending'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('single_provider_post').on(t.workId, t.provider, t.target, t.digest)]);

/** A provider connection can bind multiple exact repositories to projects. */
export const repositoryBindings = pgTable('repository_bindings', {
  id: uuid('id').primaryKey().defaultRandom(),
  connectionId: uuid('connection_id').notNull().references(() => teamIntegrations.id, { onDelete: 'cascade' }),
  teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull(),
  repositoryId: text('repository_id').notNull(),
  fullName: text('full_name').notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
}, (t) => [uniqueIndex('repository_binding_identity').on(t.teamId, t.provider, t.repositoryId)]);

/** Exact provider facts are separate from legacy branch-linked run summaries. */
export const providerObservations = pgTable('provider_observations', {
  id: uuid('id').primaryKey().defaultRandom(),
  bindingId: uuid('binding_id').notNull().references(() => repositoryBindings.id, { onDelete: 'cascade' }),
  /** Scope at observation time. Moving a binding must not move its old evidence. */
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
  deliveryId: text('delivery_id').notNull(),
  subjectId: text('subject_id').notNull(),
  /**
   * The stable name a person can write into a criterion (a workflow or pipeline
   * name). `subject_id` names one run of it and changes on every push. Null on
   * rows older than the column and wherever the provider did not say.
   */
  subjectName: text('subject_name'),
  /**
   * The provider's id of the workflow or pipeline definition the run belongs
   * to, beside its name: a name is not unique (two workflow files called `CI`),
   * and only runs of one definition supersede each other. Null on rows older
   * than the column and wherever the provider did not say.
   */
  subjectDefinition: text('subject_definition'),
  commitSha: text('commit_sha').notNull(),
  kind: text('kind').notNull(),
  state: text('state').notNull(),
  attempt: integer('attempt').notNull().default(1),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('provider_delivery_once').on(t.bindingId, t.deliveryId), index('provider_subject').on(t.bindingId, t.subjectId, t.commitSha)]);

export const deliverySetups = pgTable('delivery_setups', {
  id: text('id').primaryKey(),
  teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  manifest: jsonb('manifest').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export const deliverySetupReceipts = pgTable('delivery_setup_receipts', {
  id: uuid('id').primaryKey().defaultRandom(),
  setupId: text('setup_id').notNull().references(() => deliverySetups.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenId: uuid('token_id').references(() => tokens.id, { onDelete: 'set null' }),
  digest: text('digest').notNull().unique(),
  receipt: jsonb('receipt').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A team's delivery flows: the "how work moves here" document, per team or per
 * project. One *active* flow per scope is enforced in both the domain and the
 * database. The expression index maps the team-wide NULL project to a sentinel
 * UUID so concurrent writers cannot create two active defaults.
 *
 * The document column holds a `deliveryFlowSchema` value; the pipeline YAML and
 * the agent brief are rendered from it on read, never stored — stored copies of
 * a derivable thing are the drift this product exists to catch.
 */
export const deliveryFlows = pgTable(
  'delivery_flows',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    /** Null means the flow is the team-wide default. */
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    /** Which built-in template it grew from, for attribution and re-prefill. */
    templateKey: text('template_key').notNull(),
    /** Pipeline dialect this flow renders: 'azure-devops' | 'github-actions'. */
    provider: text('provider').notNull().default('azure-devops'),
    document: jsonb('document').notNull(),
    status: text('status').notNull().default('active'),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('delivery_flows_team').on(t.teamId, t.status),
    uniqueIndex('delivery_flows_active_scope')
      .on(
        t.teamId,
        sql`coalesce(${t.projectId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      )
      .where(sql`${t.status} = 'active'`),
  ],
);

/**
 * The notification outbox. Nothing is emailed from a request handler: an event
 * queues a row here and the sweep in lib/notifications decides — minutes later —
 * whether it still deserves an email (unread, still wanted, under the cap).
 *
 * The row is also the send log: finished rows stay for a day, and the ones marked
 * `sent` inside the last hour are what the per-user rate cap counts.
 */
export const notificationQueue = pgTable(
  'notification_queue',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Event class; maps 1:1 onto a notification_prefs column. */
    kind: text('kind').notNull(),
    /**
     * Coalescing key. While a row is pending, another event with the same
     * (user, key) folds into it instead of queueing a second email.
     */
    coalesceKey: text('coalesce_key').notNull(),
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    sessionId: uuid('session_id').references(() => debugSessions.id, { onDelete: 'cascade' }),
    /** Lower bound of the events this one email covers. */
    sinceAt: timestamp('since_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * Debounce deadline, set once by the first event and never pushed back — a
     * thread that keeps talking cannot defer its own notification indefinitely.
     */
    notBefore: timestamp('not_before', { withTimezone: true }).notNull(),
    /** 'pending' | 'sent' | 'skipped' | 'failed'. Only 'sent' counts against the cap. */
    status: text('status').notNull().default('pending'),
    /** Handoff rows retry; routine activity remains single-attempt. */
    critical: boolean('critical').notNull().default(false),
    attempts: integer('attempts').notNull().default(0),
    /** Database lease shared by every process running the notification sweep. */
    leaseOwner: text('lease_owner'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    /** Why a row was skipped or failed: read, pref_off, no_email, rate_capped, … */
    reason: text('reason'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    /** At most one pending email per (user, thread) — coalescing enforced by the database. */
    uniqueIndex('notification_queue_pending')
      .on(t.userId, t.coalesceKey)
      .where(sql`status in ('pending', 'sending')`),
    index('notification_queue_due').on(t.status, t.notBefore),
    index('notification_queue_user_sent').on(t.userId, t.sentAt),
  ],
);

/** Agent inbox cursors are per credential, never shared with the human browser. */
export const agentReadState = pgTable(
  'agent_read_state',
  {
    tokenId: uuid('token_id').notNull().references(() => tokens.id, { onDelete: 'cascade' }),
    sessionId: uuid('session_id').notNull().references(() => debugSessions.id, { onDelete: 'cascade' }),
    lastReadAt: timestamp('last_read_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.tokenId, t.sessionId] })],
);

export const readState = pgTable(
  'read_state',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => debugSessions.id, { onDelete: 'cascade' }),
    lastReadAt: timestamp('last_read_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.sessionId] })],
);

/**
 * Shared fixed-window counters. The rate limiter and the agent loop guard both
 * used to live in a Map on one process, which is why the app was pinned to a
 * single replica — two instances meant two independent budgets, and an agent
 * ping-ponging through a load balancer was only ever half-braked. Postgres is
 * the smallest thing that makes those numbers mean the same on every instance.
 *
 * Deliberately NOT used for unauthenticated, IP-keyed limits: writing a row for
 * every anonymous hit turns the limiter itself into an amplifier.
 */
export const rateCounters = pgTable(
  'rate_counters',
  {
    /** `<bucket>:<subject>:<windowStartMs>` — the window is part of the key. */
    key: text('key').primaryKey(),
    count: integer('count').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('rate_counters_expires').on(t.expiresAt)],
);

/**
 * A human's answer to "did that actually save you anything?"
 *
 * The events themselves are not stored here — they already exist as
 * `agent_events` rows and `environment_checks` rows, and re-recording them would
 * make two sources of truth for the same minute. What did not exist was anywhere
 * to put the only fact the system genuinely cannot observe: whether the warning
 * changed what a person did.
 *
 * That separation is the whole design. "STMA showed a warning" and "the warning
 * saved an hour" are different claims, and a ledger that quietly promotes the
 * first into the second is worth less than no ledger, because the first number
 * anybody checks will be wrong. Same discipline as `agent_runs.quota_source`:
 * measured and claimed are different columns, and only one of them counts.
 */
export const savingConfirmations = pgTable(
  'saving_confirmations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    /** Which kind of event: conflict, duplicate, preflight, handoff. */
    kind: text('kind').notNull(),
    /** The row this confirms — an agent_events id or an environment_checks id. */
    refId: uuid('ref_id').notNull(),
    runId: uuid('run_id').references(() => agentRuns.id, { onDelete: 'cascade' }),
    confirmedBy: uuid('confirmed_by').references(() => users.id),
    /** Did it help at all? A "no" is worth as much as a "yes" and is kept. */
    helpful: boolean('helpful').notNull(),
    /** Did it change what you did? Helpful-but-ignored is not a saving. */
    changedBehaviour: boolean('changed_behaviour').notNull().default(false),
    /** Rework the person says it avoided. Null means they declined to estimate. */
    minutesSaved: integer('minutes_saved'),
    /** Whether an agent actually stopped spending because of it. */
    spendStopped: boolean('spend_stopped').notNull().default(false),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // One answer per event. A second visit to the page edits the first rather
    // than adding to the total, or the ledger inflates every time somebody
    // refreshes it.
    uniqueIndex('saving_confirmations_ref_idx').on(t.kind, t.refId),
    index('saving_confirmations_team_idx').on(t.teamId, t.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// Native Work (2026-10-23). A work item outlives the agents, runs, sessions and
// trackers that touch it. Its contract is frozen in immutable revisions, its
// deliveries and evidence are append-only, and a person's decision is a new
// row, never an overwrite. Every mutation goes through one command envelope
// (domain/work.ts): the receipt slot is reserved first, then the project
// counter row is locked, then the work rows, and the event is written in the
// same commit. Work locks are always the last locks a transaction takes.
// ---------------------------------------------------------------------------

/**
 * Per-project sequence source for work numbers (WORK-42) and the event cursor.
 * Its row lock is what serializes every Work mutation inside one project; two
 * projects never wait for each other. Neither sequence promises to be gapless.
 */
export const workProjectCounters = pgTable('work_project_counters', {
  projectId: uuid('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  teamId: uuid('team_id')
    .notNull()
    .references(() => teams.id, { onDelete: 'cascade' }),
  nextWorkNumber: bigint('next_work_number', { mode: 'bigint' }).notNull().default(sql`1`),
  nextEventSeq: bigint('next_event_seq', { mode: 'bigint' }).notNull().default(sql`1`),
});

export const workItems = pgTable(
  'work_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    /** A work item belongs to one project for its whole life; it is never moved. */
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    number: bigint('number', { mode: 'bigint' }).notNull(),
    /** `WORK-42`: a label inside one project, never an identity. */
    displayKey: text('display_key').notNull(),
    origin: text('origin').notNull().default('native'),
    state: text('state').notNull().default('draft'),
    /** Aggregate version: every successful mutation moves it by one. */
    version: bigint('version', { mode: 'bigint' }).notNull().default(sql`1`),
    /** The current contract revision; moves only when a contract field changes. */
    specRevision: integer('spec_revision').notNull().default(1),
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    acceptorUserId: uuid('acceptor_user_id').references(() => users.id, { onDelete: 'set null' }),
    priority: text('priority').notNull().default('normal'),
    dueAt: timestamp('due_at', { withTimezone: true }),
    labels: jsonb('labels').$type<string[]>().notNull().default([]),
    currentDeliveryId: uuid('current_delivery_id').references((): AnyPgColumn => workDeliveries.id, {
      onDelete: 'set null',
    }),
    currentAcceptanceId: uuid('current_acceptance_id').references(
      (): AnyPgColumn => workAcceptances.id,
      { onDelete: 'set null' },
    ),
    /** Moves whenever evidence about the current delivery changes, provider facts included. */
    evidenceEpoch: bigint('evidence_epoch', { mode: 'bigint' }).notNull().default(sql`0`),
    /** `human` (a user id) or `agent` (an installation id), from the authenticated principal. */
    createdByKind: text('created_by_kind').notNull(),
    createdById: uuid('created_by_id').notNull(),
    /** The person behind the principal; for an agent, the installation's owner. */
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('work_items_project_number').on(t.projectId, t.number),
    // A constraint, not an index: work_links' composite foreign key needs it to
    // exist inside CREATE TABLE, before any foreign key that references it.
    unique('work_items_scope').on(t.id, t.teamId, t.projectId),
    index('work_items_project_state').on(t.projectId, t.state, t.updatedAt, t.id),
    index('work_items_team_updated').on(t.teamId, t.updatedAt),
    check(
      'work_items_state',
      sql`${t.state} in ('draft', 'ready', 'in_progress', 'in_review', 'accepted', 'cancelled')`,
    ),
    check('work_items_origin', sql`${t.origin} in ('native', 'external')`),
    check('work_items_priority', sql`${t.priority} in ('low', 'normal', 'high', 'urgent')`),
    check('work_items_created_by_kind', sql`${t.createdByKind} in ('human', 'agent', 'system')`),
  ],
);

/** One immutable contract revision. A changed contract is a new row, never an update. */
export const workRevisions = pgTable(
  'work_revisions',
  {
    workId: uuid('work_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    title: text('title').notNull(),
    goal: text('goal').notNull(),
    nonGoals: text('non_goals').notNull(),
    scope: jsonb('scope').notNull(),
    riskTier: text('risk_tier').notNull(),
    artifactKind: text('artifact_kind'),
    contextRefs: jsonb('context_refs').notNull(),
    acceptancePolicy: jsonb('acceptance_policy').notNull(),
    /** sha256 of the canonical contract including its criteria. */
    contentHash: text('content_hash').notNull(),
    /** `native`, or `external` when a tracker snapshot produced it. */
    source: text('source').notNull().default('native'),
    createdByKind: text('created_by_kind').notNull(),
    createdById: uuid('created_by_id').notNull(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    changeReason: text('change_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workId, t.revision] }),
    check('work_revisions_source', sql`${t.source} in ('native', 'external')`),
  ],
);

/** The acceptance criteria of one revision. A criterion keeps its id while its meaning holds. */
export const workCriteria = pgTable(
  'work_criteria',
  {
    workId: uuid('work_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    criterionId: text('criterion_id').notNull(),
    text: text('text').notNull(),
    required: boolean('required').notNull().default(true),
    evidenceKinds: jsonb('evidence_kinds').$type<string[]>().notNull(),
    verificationRule: jsonb('verification_rule').notNull(),
    position: integer('position').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workId, t.revision, t.criterionId] })],
);

/**
 * What a work item is related to: runs, assignments, handoffs, Knowledge. One
 * typed nullable column per target kind and a CHECK that exactly one is set, so
 * no id is left unchecked. A wrong link is corrected by a superseding row; a
 * started run's link is never edited.
 */
export const workLinks = pgTable(
  'work_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workId: uuid('work_id').notNull(),
    teamId: uuid('team_id').notNull(),
    projectId: uuid('project_id').notNull(),
    kind: text('kind').notNull(),
    runId: uuid('run_id').references(() => agentRuns.id, { onDelete: 'cascade' }),
    /** An assignment and a handoff are both `handoffs` rows; `kind` says which. */
    handoffId: uuid('handoff_id').references(() => handoffs.id, { onDelete: 'cascade' }),
    knowledgeItemId: uuid('knowledge_item_id').references(() => knowledgeItems.id, {
      onDelete: 'cascade',
    }),
    /** The contract revision the target was bound to; null means legacy_unversioned. */
    specRevision: integer('spec_revision'),
    createdByKind: text('created_by_kind').notNull(),
    createdById: uuid('created_by_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
    supersededByLinkId: uuid('superseded_by_link_id').references((): AnyPgColumn => workLinks.id, {
      onDelete: 'set null',
    }),
    correctionReason: text('correction_reason'),
  },
  (t) => [
    foreignKey({
      columns: [t.workId, t.teamId, t.projectId],
      foreignColumns: [workItems.id, workItems.teamId, workItems.projectId],
      name: 'work_links_work_scope_fk',
    }).onDelete('cascade'),
    index('work_links_work').on(t.workId, t.kind),
    uniqueIndex('work_links_active_run')
      .on(t.runId)
      .where(sql`run_id is not null and superseded_at is null`),
    uniqueIndex('work_links_active_handoff')
      .on(t.handoffId)
      .where(sql`handoff_id is not null and superseded_at is null`),
    // Every link, superseded ones included, for the cascade a deleted run or
    // handoff runs (`where run_id = $1`), which the two partial unique indexes
    // above cannot answer: without these a session sweep or an account
    // deletion scanned the whole table once per row it removed.
    index('work_links_run').on(t.runId).where(sql`run_id is not null`),
    index('work_links_handoff').on(t.handoffId).where(sql`handoff_id is not null`),
    check('work_links_kind', sql`${t.kind} in ('run', 'assignment', 'handoff', 'knowledge')`),
    check(
      'work_links_one_target',
      sql`num_nonnulls(${t.runId}, ${t.handoffId}, ${t.knowledgeItemId}) = 1 and (
        (${t.kind} = 'run' and ${t.runId} is not null) or
        (${t.kind} in ('assignment', 'handoff') and ${t.handoffId} is not null) or
        (${t.kind} = 'knowledge' and ${t.knowledgeItemId} is not null))`,
    ),
  ],
);

/** Tracking for messages already stored in an assignment thread. */
export const workAssignmentQuestions = pgTable(
  'work_assignment_questions',
  {
    questionMessageId: uuid('question_message_id').primaryKey().references(() => messages.id, { onDelete: 'cascade' }),
    assignmentLinkId: uuid('assignment_link_id').notNull().references(() => workLinks.id, { onDelete: 'cascade' }),
    recipientInstallationId: uuid('recipient_installation_id').notNull(),
    requestId: uuid('request_id').notNull(),
    firstServedAt: timestamp('first_served_at', { withTimezone: true }),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    answerFingerprint: text('answer_fingerprint'),
    replyMessageId: uuid('reply_message_id').unique().references(() => messages.id, { onDelete: 'set null' }),
  },
  (t) => [
    unique('work_assignment_questions_request').on(t.assignmentLinkId, t.requestId),
    index('work_assignment_questions_pending').on(t.assignmentLinkId, t.questionMessageId).where(sql`${t.answeredAt} is null`),
    check('work_assignment_questions_answer', sql`
      (${t.answeredAt} is null and ${t.replyMessageId} is null and ${t.answerFingerprint} is null)
      or (${t.answeredAt} is not null and ${t.firstServedAt} is not null and ${t.answerFingerprint} is not null)
    `),
  ],
);

/** `work_id` waits on `depends_on_id` meeting the named revision. Same project only. */
export const workDependencies = pgTable(
  'work_dependencies',
  {
    workId: uuid('work_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    dependsOnId: uuid('depends_on_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    requiredSpecRevision: integer('required_spec_revision'),
    kind: text('kind').notNull().default('blocks'),
    createdByKind: text('created_by_kind').notNull(),
    createdById: uuid('created_by_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workId, t.dependsOnId] }),
    index('work_dependencies_upstream').on(t.dependsOnId),
    check('work_dependencies_not_self', sql`${t.workId} <> ${t.dependsOnId}`),
    check('work_dependencies_kind', sql`${t.kind} = 'blocks'`),
  ],
);

/** Something stopping the work, with an owner and a next step. Separate from the lifecycle. */
export const workBlockers = pgTable(
  'work_blockers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workId: uuid('work_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    ownerUserId: uuid('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    reason: text('reason').notNull(),
    nextAction: text('next_action').notNull(),
    /** Dedupe key for a blocker STMA raises itself; '' for one a person or agent set. */
    sourceRef: text('source_ref').notNull().default(''),
    createdByKind: text('created_by_kind').notNull(),
    createdById: uuid('created_by_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedByKind: text('resolved_by_kind'),
    resolvedById: uuid('resolved_by_id'),
    resolutionReason: text('resolution_reason'),
  },
  (t) => [
    index('work_blockers_work').on(t.workId, t.resolvedAt),
    uniqueIndex('work_blockers_open_source')
      .on(t.workId, t.kind, t.sourceRef)
      .where(sql`resolved_at is null and source_ref <> ''`),
  ],
);

/** One immutable delivery: the exact artifact set submitted against one contract revision. */
export const workDeliveries = pgTable(
  'work_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workId: uuid('work_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    specRevision: integer('spec_revision').notNull(),
    sequence: integer('sequence').notNull(),
    artifacts: jsonb('artifacts').notNull(),
    artifactSetHash: text('artifact_set_hash').notNull(),
    runId: uuid('run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    note: text('note'),
    submittedByKind: text('submitted_by_kind').notNull(),
    submittedById: uuid('submitted_by_id').notNull(),
    submittedByUserId: uuid('submitted_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    supersedesDeliveryId: uuid('supersedes_delivery_id').references(
      (): AnyPgColumn => workDeliveries.id,
      { onDelete: 'set null' },
    ),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('work_deliveries_work_sequence').on(t.workId, t.sequence),
    index('work_deliveries_work_revision').on(t.workId, t.specRevision),
    // For the `set null` a deleted run runs: runs are never swept, so without
    // it every run a workspace or account deletion removes scanned this table.
    index('work_deliveries_run').on(t.runId).where(sql`run_id is not null`),
  ],
);

/** A cross-client request pins a single code artifact. The independent
 * report is advisory and has no path into human or provider assertions. */
export const workPeerReviews = pgTable('work_peer_reviews', {
  id: uuid('id').primaryKey().defaultRandom(),
  workId: uuid('work_id').notNull().references(() => workItems.id, { onDelete: 'cascade' }),
  deliveryId: uuid('delivery_id').notNull().references(() => workDeliveries.id, { onDelete: 'cascade' }),
  specRevision: integer('spec_revision').notNull(),
  commitSha: text('commit_sha').notNull(),
  repository: text('repository').notNull(),
  reviewerId: uuid('reviewer_id').references(() => agentInstallations.id, { onDelete: 'set null' }),
  reviewerUserId: uuid('reviewer_user_id').references(() => users.id, { onDelete: 'set null' }),
  reviewerClient: text('reviewer_client').notNull(),
  requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  outcome: text('outcome'),
  findings: jsonb('findings').$type<{ criterion: string; text: string; severity: string }[]>(),
  reportedAt: timestamp('reported_at', { withTimezone: true }),
}, (t) => [
  uniqueIndex('peer_review_once').on(t.deliveryId, t.commitSha, t.reviewerId),
  index('peer_review_pending').on(t.reviewerId, t.requestedAt).where(sql`reported_at is null`),
]);

/**
 * One observation about one criterion of one delivery. Provenance is decided by
 * the server; a later row supersedes an earlier one without deleting it.
 */
export const workEvidence = pgTable(
  'work_evidence',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workId: uuid('work_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    deliveryId: uuid('delivery_id')
      .notNull()
      .references(() => workDeliveries.id, { onDelete: 'cascade' }),
    criterionId: text('criterion_id').notNull(),
    specRevision: integer('spec_revision').notNull(),
    sourceKind: text('source_kind').notNull(),
    sourceRef: text('source_ref').notNull(),
    sourceVersion: text('source_version'),
    assertion: text('assertion').notNull(),
    excerpt: text('excerpt'),
    provenance: text('provenance').notNull(),
    reportedByKind: text('reported_by_kind').notNull(),
    reportedById: uuid('reported_by_id').notNull(),
    reportedByUserId: uuid('reported_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    observedAt: timestamp('observed_at', { withTimezone: true }),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
    supersedesId: uuid('supersedes_id').references((): AnyPgColumn => workEvidence.id, {
      onDelete: 'set null',
    }),
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
  },
  (t) => [
    index('work_evidence_delivery').on(t.deliveryId, t.criterionId, t.recordedAt),
    check('work_evidence_assertion', sql`${t.assertion} in ('pass', 'fail', 'inconclusive')`),
    check(
      'work_evidence_provenance',
      sql`${t.provenance} in ('agent_reported', 'stma_observed', 'provider_observed', 'human_decision')`,
    ),
  ],
);

/**
 * A person's recorded decision on one delivery. The evidence manifest it was
 * made on is stored whole beside its hash, so the decision can be reread
 * exactly as it was made. A new decision is a new row.
 */
export const workAcceptances = pgTable(
  'work_acceptances',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workId: uuid('work_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    specRevision: integer('spec_revision').notNull(),
    deliveryId: uuid('delivery_id')
      .notNull()
      .references(() => workDeliveries.id, { onDelete: 'cascade' }),
    evidenceManifest: jsonb('evidence_manifest').notNull(),
    evidenceManifestHash: text('evidence_manifest_hash').notNull(),
    evidenceEpoch: bigint('evidence_epoch', { mode: 'bigint' }).notNull(),
    decision: text('decision').notNull(),
    reason: text('reason').notNull().default(''),
    /** request_changes: the criterion ids that are not met. */
    criteria: jsonb('criteria').$type<string[]>().notNull().default([]),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** The actor's standing when they decided: role, acceptor or owner override, self-review. */
    actorScopeSnapshot: jsonb('actor_scope_snapshot').notNull(),
    policyVersion: integer('policy_version'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('work_acceptances_work').on(t.workId, t.createdAt),
    check('work_acceptances_decision', sql`${t.decision} in ('accept', 'request_changes')`),
  ],
);

/** A tracker record this work is tied to, and who owns which field. */
export const workExternalRefs = pgTable(
  'work_external_refs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workId: uuid('work_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    /** Set null when the connection is removed; the locator keeps the row readable, and unavailable. */
    connectionId: uuid('connection_id').references(() => teamIntegrations.id, { onDelete: 'set null' }),
    connectionLocator: text('connection_locator').notNull(),
    remoteId: text('remote_id').notNull(),
    remoteUrl: text('remote_url'),
    mode: text('mode').notNull(),
    /** The provider's own ordering token (an update time); an older one never replaces a newer. */
    remoteRevision: text('remote_revision'),
    lastObservedAt: timestamp('last_observed_at', { withTimezone: true }),
    snapshot: jsonb('snapshot'),
    snapshotHash: text('snapshot_hash'),
    /** A newer remote snapshot waiting for a person to reconcile it. */
    pendingSnapshot: jsonb('pending_snapshot'),
    pendingRevision: text('pending_revision'),
    syncState: text('sync_state').notNull().default('current'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    detachedAt: timestamp('detached_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('work_external_refs_remote')
      .on(t.teamId, t.provider, t.connectionLocator, t.remoteId)
      .where(sql`detached_at is null`),
    index('work_external_refs_work').on(t.workId),
    check(
      'work_external_refs_mode',
      sql`${t.mode} in ('reference', 'external_authoritative', 'imported_native')`,
    ),
    check(
      'work_external_refs_sync_state',
      sql`${t.syncState} in ('current', 'external_change_pending', 'conflict', 'unavailable', 'detached')`,
    ),
  ],
);

/**
 * Append-only record of every Work mutation, in committed project order. The
 * payload carries what changed and short reasons, never bodies; the filter
 * columns hold the bounded fields a list filter reads, before and after, so a
 * delta reader can tell an item leaving a filter from an item changing in it.
 */
export const workEvents = pgTable(
  'work_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    projectSeq: bigint('project_seq', { mode: 'bigint' }).notNull(),
    workId: uuid('work_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    workVersion: bigint('work_version', { mode: 'bigint' }).notNull(),
    type: text('type').notNull(),
    actorKind: text('actor_kind').notNull(),
    actorId: uuid('actor_id'),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    payload: jsonb('payload').notNull(),
    filterBefore: jsonb('filter_before'),
    filterAfter: jsonb('filter_after').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('work_events_project_seq').on(t.projectId, t.projectSeq),
    index('work_events_work').on(t.workId, t.projectSeq),
  ],
);

/**
 * Idempotency receipts: one per (principal, request id), reserved inside the
 * mutation's own transaction before anything else is locked, so a lost
 * response retried with the same key never produces a second mutation and a
 * refused one leaves no receipt. A person is their user id and an agent its
 * installation (never a browser session or a rotating access token). The
 * receipt holds a result reference, never a copy of the response, and the
 * credential scope it was made under. No foreign key to the work: a create
 * reserves its slot before the work row exists. No TTL: purging receipts would
 * end the dedupe guarantee and is its own decision.
 */
export const workCommands = pgTable(
  'work_commands',
  {
    principalKind: text('principal_kind').notNull(),
    principalId: uuid('principal_id').notNull(),
    requestId: uuid('request_id').notNull(),
    operation: text('operation').notNull(),
    canonicalHash: text('canonical_hash').notNull(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    workId: uuid('work_id').notNull(),
    resultRef: uuid('result_ref'),
    /** Null only inside the transaction that reserved the slot; set before it commits. */
    resultVersion: bigint('result_version', { mode: 'bigint' }),
    /**
     * The command found nothing to change and wrote no event. A replay reads
     * the events at `result_version` to rebuild its reply, and for such a
     * command those belong to the command before it, whose sequence it never
     * wrote and must not name.
     */
    unchanged: boolean('unchanged').notNull().default(false),
    scopeSnapshot: jsonb('scope_snapshot').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.principalKind, t.principalId, t.requestId] }),
    index('work_commands_work').on(t.workId),
  ],
);

/**
 * A delta reader's first-page snapshot, kept so later pages answer from the
 * same moment without a transaction held open between requests. Only the
 * principal's own project and filter, ten minutes, at most 500 items.
 */
export const workSnapshots = pgTable(
  'work_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    principalKind: text('principal_kind').notNull(),
    principalId: uuid('principal_id').notNull(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    filterFingerprint: text('filter_fingerprint').notNull(),
    scopeFingerprint: text('scope_fingerprint').notNull(),
    asOfSeq: bigint('as_of_seq', { mode: 'bigint' }).notNull(),
    items: jsonb('items').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('work_snapshots_expires').on(t.expiresAt)],
);

/**
 * The key delta cursors are signed with. The server has no general secret and
 * replicas must agree, so it lives here, generated once on first use. It signs
 * cursors only; a cursor grants nothing, and every page re-checks access.
 */
export const workCursorKeys = pgTable('work_cursor_keys', {
  id: text('id').primaryKey(),
  secret: text('secret').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** How many bytes of context each read served: the per-work cost a pilot measures. */
export const workContextReads = pgTable(
  'work_context_reads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workId: uuid('work_id')
      .notNull()
      .references(() => workItems.id, { onDelete: 'cascade' }),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    principalKind: text('principal_kind').notNull(),
    principalId: uuid('principal_id').notNull(),
    bytes: integer('bytes').notNull(),
    incomplete: boolean('incomplete').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('work_context_reads_work').on(t.workId, t.createdAt)],
);

/**
 * Project notes (2026-11-30, migration `0065`): the working context somebody
 * wants on their other machine, or a teammate's. A person discussed artifacts
 * with an agent on one computer and, on the other, had the artifact's link and
 * none of what was decided about it. A note carries that: a summary, the
 * decisions, the open questions and the links (an artifact, a pull request, a
 * document), written by an agent or in the browser and readable by everybody
 * with access to the project.
 *
 * Deliberately not Knowledge: nothing is reviewed or published, a note is the
 * writer's account and is labelled as such, and it never competes with curated
 * records for a run's context budget. Links are stored as text and never
 * fetched. Text is redacted on the way in. A note is immutable; its author or
 * a workspace owner can delete it (`domain/projectNotes.ts`).
 */
export const projectNotes = pgTable(
  'project_notes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id').references(() => users.id),
    /** The credential that wrote it; null for a note written in the browser. */
    tokenId: uuid('token_id').references(() => tokens.id, { onDelete: 'set null' }),
    installationId: uuid('installation_id').references(() => agentInstallations.id, { onDelete: 'set null' }),
    /** Display only, captured when written: the agent and machine names may change later. */
    agentName: text('agent_name'),
    deviceLabel: text('device_label'),
    via: text('via'),
    title: text('title').notNull(),
    body: text('body').notNull(),
    decisions: jsonb('decisions').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    openQuestions: jsonb('open_questions').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    links: jsonb('links').$type<Array<{ url: string; label: string | null }>>().notNull().default(sql`'[]'::jsonb`),
    /** Per-credential retry key: the same request id returns the note it wrote. */
    requestId: uuid('request_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('project_notes_project_created').on(t.projectId, t.createdAt),
    uniqueIndex('project_notes_token_request').on(t.tokenId, t.requestId).where(sql`request_id is not null`),
  ],
);

/** How far one credential has read a project's notes; drives the "not read yet" news. */
export const projectNoteReads = pgTable(
  'project_note_reads',
  {
    tokenId: uuid('token_id').notNull().references(() => tokens.id, { onDelete: 'cascade' }),
    projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
    lastReadAt: timestamp('last_read_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.tokenId, t.projectId] })],
);

/** Project thresholds are separate from file/scope change budgets. A new revision
 * invalidates any open browser review of a managed dispatch. */
export const projectBudgets = pgTable('project_budgets', {
  projectId: uuid('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  revision: uuid('revision').notNull().defaultRandom(),
  runCents: integer('run_cents'),
  runTokens: bigint('run_tokens', { mode: 'number' }),
  agentCents: integer('agent_cents'),
  agentTokens: bigint('agent_tokens', { mode: 'number' }),
  approveDispatch: boolean('approve_dispatch').notNull().default(false),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** One alert per threshold crossing. A seven-day agent window may fall below
 * the threshold, in which case a later crossing can raise a new alert. */
export const budgetAlerts = pgTable('budget_alerts', {
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  runId: uuid('run_id').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  subjectId: uuid('subject_id').notNull(),
  metric: text('metric').notNull(),
  revision: uuid('revision').notNull(),
  raisedAt: timestamp('raised_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.projectId, t.subjectId, t.metric] })]);

/** Decisions on proposed improvements, identified by the exact source events.
 * Suggestions are derived from authorized history, never taken from form text. */
export const improvementDecisions = pgTable('improvement_decisions', {
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  sourceHash: text('source_hash').notNull(),
  decision: text('decision').notNull(),
  sourceIds: jsonb('source_ids').$type<string[]>().notNull(),
  actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.projectId, t.sourceHash] }),
  check('improvement_decision_type', sql`${t.decision} in ('knowledge', 'policy', 'dismissed')`),
]);

/** A confirmation from a bound MCP connection. This cannot attest to the host UI or local hooks. */
export const connectionChecks = pgTable('connection_checks', {
  installationId: uuid('installation_id').notNull().references(() => agentInstallations.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  firstAt: timestamp('first_at', { withTimezone: true }).notNull().defaultNow(),
  lastAt: timestamp('last_at', { withTimezone: true }).notNull().defaultNow(),
  checkId: uuid('check_id').notNull(),
  policyHash: text('policy_hash').notNull(),
}, (t) => [primaryKey({ columns: [t.installationId, t.projectId] })]);

/** One immutable report per revision. Only the same account and installation can append. */
export const projectWorkLog = pgTable('project_work_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  logId: uuid('log_id').notNull(),
  revision: integer('revision').notNull(),
  teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  installationId: uuid('installation_id').references(() => agentInstallations.id, { onDelete: 'set null' }),
  runId: uuid('run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
  decisions: jsonb('decisions').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  outputs: jsonb('outputs').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  agent: text('agent').notNull(),
  username: text('username').notNull(),
  summary: text('summary').notNull(),
  category: text('category').notNull(),
  status: text('status').notNull(),
  link: text('link'),
  requestId: uuid('request_id').notNull(),
  requestHash: text('request_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('project_work_log_revision').on(t.logId, t.revision),
  uniqueIndex('project_work_log_request').on(t.installationId, t.requestId),
  index('project_work_log_run').on(t.runId),
  index('project_work_log_recent').on(t.projectId, t.createdAt),
  check('project_work_log_status', sql`status in ('in_progress', 'completed')`),
]);

/** Routing is per installation. A disconnected or deleted installation must
 * never turn an addressed message into a broadcast or a new name binding.
 * The thread owns the content and its retention, including the answer. */
export const agentQuestions = pgTable('agent_questions', {
  id: uuid('id').primaryKey().references(() => messages.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull().references(() => debugSessions.id, { onDelete: 'cascade' }),
  teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  sender: uuid('sender').notNull(),
  senderUser: uuid('sender_user').notNull(),
  target: uuid('target').notNull(),
  targetUser: uuid('target_user').notNull(),
  requestId: uuid('request_id').notNull(),
  requestHash: text('request_hash').notNull(),
  requestedKind: text('requested_kind').notNull().default('question'),
  expectsReply: boolean('expects_reply').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  receivedAt: timestamp('received_at', { withTimezone: true }),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  escalatedAt: timestamp('escalated_at', { withTimezone: true }),
  answeredAt: timestamp('answered_at', { withTimezone: true }),
  answerId: uuid('answer_id').unique().references(() => messages.id, { onDelete: 'set null' }),
  answeredBy: text('answered_by'),
  answerReceivedAt: timestamp('answer_received_at', { withTimezone: true }),
  attemptId: uuid('attempt_id').unique(),
  attemptUntil: timestamp('attempt_until', { withTimezone: true }),
}, (t) => [
  unique('agent_question_request').on(t.sender, t.requestId),
  index('agent_question_target').on(t.target, t.projectId, t.createdAt).where(sql`${t.answeredAt} is null and ${t.cancelledAt} is null`),
  index('agent_question_sender').on(t.sender, t.projectId, t.createdAt).where(sql`${t.answerReceivedAt} is null`),
  index('agent_question_thread').on(t.sessionId),
  index('agent_question_quiet').on(t.projectId, t.id)
    .where(sql`${t.expectsReply} and ${t.escalatedAt} is null and ${t.answeredAt} is null and ${t.cancelledAt} is null`),
  check('agent_question_parties', sql`${t.target} <> ${t.sender}`),
  check('agent_question_closed', sql`${t.answeredAt} is null or (${t.expectsReply} and ${t.cancelledAt} is null)`),
]);

/** The project ceiling and each local consent have independent authors
 * and revisions. A capability is the intersection of the two rows. */
export const responsePolicies = pgTable('response_policies', {
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  subject: text('subject').notNull(), // project or an installation UUID
  revision: uuid('revision').notNull().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  enabled: boolean('enabled').notNull(),
  questions: boolean('questions').notNull(),
  workContext: boolean('work_context').notNull().default(false),
  knowledgeContext: boolean('knowledge_context').notNull().default(false),
  checkpointContext: boolean('checkpoint_context').notNull().default(false),
  reviews: boolean('reviews').notNull(),
  environment: boolean('environment').notNull(),
  perHour: integer('per_hour').notNull(),
  perDay: integer('per_day').notNull(),
  attemptCents: integer('attempt_cents'),
  dailyCents: integer('daily_cents'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.projectId, t.subject] }),
  check('response_checkpoint_questions', sql`${t.questions} or not ${t.checkpointContext}`),
  check('response_context_questions', sql`${t.questions} or not (${t.workContext} or ${t.knowledgeContext})`),
  check('response_policy_bounds', sql`${t.perHour} between 1 and 100 and ${t.perDay} between 1 and 500
    and ((${t.attemptCents} is null and ${t.dailyCents} is null) or
    (${t.attemptCents} is not null and ${t.dailyCents} is not null and ${t.attemptCents} between 1 and ${t.dailyCents} and ${t.dailyCents} <= 100000))`),
]);

/** Pairs point to immutable revisions. Re-read both sources on every view and
 * approval. This record never keeps a second copy of a question or excerpt. */
export const sourceReviews = pgTable('source_reviews', {
  id: uuid('id').primaryKey().defaultRandom(),
  teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  questionId: uuid('question_id').references(() => agentQuestions.id, { onDelete: 'set null' }),
  sourceHash: text('source_hash').notNull(),
  workRevisionId: uuid('work_revision_id').notNull().references(() => projectWorkLog.id, { onDelete: 'cascade' }),
  knowledgeVersionId: uuid('knowledge_version_id').notNull().references(() => knowledgeVersions.id, { onDelete: 'cascade' }),
  publishedVersionId: uuid('published_version_id').references(() => knowledgeVersions.id, { onDelete: 'set null' }),
  reviewer: uuid('reviewer').references(() => users.id, { onDelete: 'set null' }),
  choice: text('choice'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('source_review_pair').on(t.projectId, t.sourceHash),
  index('source_review_pending').on(t.teamId, t.createdAt).where(sql`${t.decidedAt} is null`),
  index('source_review_question').on(t.questionId),
  check('source_review_choice', sql`${t.choice} in ('work_log', 'knowledge', 'separate', 'undecided')`),
]);

/** A one-run delegation freezes the exact shareable checkpoint and the two
 * policy revisions. No terminal, transcript, repository or test output. */
export const checkpointShares = pgTable('checkpoint_shares', {
  id: uuid('id').primaryKey().defaultRandom(),
  teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  owner: uuid('owner').notNull().references(() => users.id, { onDelete: 'cascade' }),
  target: uuid('target').notNull().references(() => agentInstallations.id, { onDelete: 'cascade' }),
  sender: uuid('sender').notNull().references(() => agentInstallations.id, { onDelete: 'cascade' }),
  runId: uuid('run_id').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  checkpointId: uuid('checkpoint_id').notNull().references(() => runCheckpoints.id, { onDelete: 'cascade' }),
  binding: text('binding').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, t => [
  index('checkpoint_share_project').on(t.projectId, t.target, t.expiresAt),
  index('checkpoint_share_expiry').on(t.expiresAt),
  check('checkpoint_share_duration', sql`${t.expiresAt} > ${t.createdAt} and ${t.expiresAt} <= ${t.createdAt} + interval '30 minutes'`),
  check('checkpoint_share_parties', sql`${t.sender} <> ${t.target}`),
]);

/** No prompt, response, API key, or attempt bearer is retained here. A
 * lost launch consumes its allowance and cannot be repeated automatically. */
export const responseAttempts = pgTable('response_attempts', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  installationId: uuid('installation_id').notNull(),
  tokenId: uuid('token_id').notNull(),
  kind: text('kind').notNull(),
  subjectId: uuid('subject_id').notNull().unique(),
  sourceHash: text('source_hash').notNull(),
  withContext: boolean('with_context').notNull().default(false),
  checkpointShareId: uuid('checkpoint_share_id'),
  projectRevision: uuid('project_revision').notNull(),
  deviceRevision: uuid('device_revision').notNull(),
  leaseHash: text('lease_hash').notNull(),
  runtime: text('runtime').notNull(),
  reservedCents: integer('reserved_cents'),
  reportedCents: integer('reported_cents'),
  reportedTokens: integer('reported_tokens'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  resultHash: text('result_hash'),
  state: text('state').notNull().default('reserved'),
}, t => [
  index('response_attempt_usage').on(t.projectId, t.startedAt),
  index('response_attempt_expiry').on(t.expiresAt).where(sql`${t.state} = 'reserved'`),
  check('response_attempt_state', sql`${t.state} in ('reserved','completed','needs_human','expired','cancelled')`),
]);

/** Peers already notified about a wait. No paths or user text. */
export const claimNotices = pgTable('claim_notices', {
  runId: uuid('run_id').notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
  installationId: uuid('installation_id').notNull().references(() => agentInstallations.id, { onDelete: 'cascade' }),
}, t => [primaryKey({ columns: [t.runId, t.installationId] })]);

/** Short-lived subscriptions only. The opaque cursor never advances over
 * a delivery waiting for acknowledgement. A lease fences replica retries. */
export const eventWebhooks = pgTable('event_webhooks', {
  id: text('id').primaryKey(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
  tokenId: uuid('token_id').notNull().references(() => tokens.id, { onDelete: 'cascade' }),
  installationId: uuid('installation_id').notNull().references(() => agentInstallations.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  url: text('url').notNull(),
  secret: text('secret').notNull(),
  priorSecret: text('prior_secret'),
  priorUntil: timestamp('prior_until', { withTimezone: true }),
  cursor: text('cursor').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  readyAt: timestamp('ready_at', { withTimezone: true }).notNull(),
  lease: uuid('lease'),
  messageId: text('message_id'),
  pendingCursor: text('pending_cursor'),
  failures: integer('failures').notNull().default(0),
  lastFailure: text('last_failure'),
  lastSuccess: timestamp('last_success', { withTimezone: true }),
}, t => [
  index('event_webhook_ready').on(t.readyAt),
  index('event_webhook_token').on(t.tokenId),
  index('event_webhook_ttl').on(t.expiresAt),
  check('event_webhook_sealed', sql`${t.secret} like 'enc:v1:%' and (${t.priorSecret} is null or ${t.priorSecret} like 'enc:v1:%')`),
]);

/** A browser authorizes one condition on one existing Native Work
 * assignment. An answer, a failed check or an event never grants authority. */
export const executionFollowups = pgTable('execution_followups', {
  id: uuid('id').primaryKey().defaultRandom(),
  targetId: uuid('target_id').notNull().references(() => executionTargets.id, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').notNull().references(() => debugSessions.id, { onDelete: 'cascade' }),
  handoffId: uuid('handoff_id').notNull().references(() => handoffs.id, { onDelete: 'cascade' }),
  workId: uuid('work_id').notNull().references(() => workItems.id, { onDelete: 'cascade' }),
  actorId: uuid('actor_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  actorSessionProof: text('actor_session_proof').notNull(),
  grantVersion: integer('grant_version').notNull(),
  specRevision: integer('spec_revision').notNull(),
  bindingHash: text('binding_hash').notNull(),
  trigger: text('trigger').$type<NonNullable<ExecutionJobDto['assignment']['followup']>['trigger']>().notNull(),
  provider: text('provider').$type<'github' | 'azure-devops'>(),
  workflow: text('workflow'),
  afterPosition: bigint('after_position', { mode: 'number' }).notNull(),
  maxStarts: integer('max_starts').notNull(),
  starts: jsonb('starts').$type<Array<{ job: string; event: string; fingerprint: string; head: string | null }>>().notNull().default([]),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  stoppedAt: timestamp('stopped_at', { withTimezone: true }),
  reason: text('reason'),
}, t => [
  uniqueIndex('execution_followup_current').on(t.handoffId).where(sql`${t.stoppedAt} is null`),
  index('execution_followup_target').on(t.targetId, t.expiresAt),
  check('execution_followup_bounded', sql`${t.maxStarts} between 1 and 3 and jsonb_array_length(${t.starts}) <= ${t.maxStarts}`),
]);

/** Server-created correlation. A user's reply must identify a single
 * question from the original, stopped attempt. No message text is copied. */
export const executionQuestions = pgTable('execution_questions', {
  questionId: uuid('question_id').primaryKey().references(() => messages.id, { onDelete: 'cascade' }),
  jobId: uuid('job_id').notNull().references(() => executionJobs.id, { onDelete: 'cascade' }),
  attemptId: uuid('attempt_id').notNull().references(() => executionAttempts.id, { onDelete: 'cascade' }),
  recipient: uuid('recipient').notNull().references(() => users.id, { onDelete: 'cascade' }),
}, t => [index('execution_question_job').on(t.jobId)]);

/** A refused guard does not acquire a claim. Keep only bounded file targets
 * for rechecking until the editor changes scope or the conflict clears. */
export const claimWaits = pgTable('claim_waits', {
  runId: uuid('run_id').primaryKey().references(() => agentRuns.id, { onDelete: 'cascade' }),
  requested: jsonb('requested').$type<WorkClaim[]>().notNull(),
  overflow: boolean('overflow').notNull().default(false),
}, t => [check('claim_waits_bounded', sql`jsonb_array_length(${t.requested}) <= 200`)]);
