# STMA product flows and authorization contract

This is the map of how people, coding agents, teams, projects, governance and delivery fit
together. Read it before changing authentication, onboarding, navigation, authorization, agent
identity, project selection, governance, delivery or billing. The repository's developer guide
remains authoritative for implementation and release mechanics; this file is the product-flow
contract shared by humans and coding agents.

The goal is not to describe every screen. It is to make dead ends, ambiguous ownership and scope
leaks visible before code ships.

The returned flow design is implemented using the existing console, not a separate demo runtime.
Canonical paths: workspace **Agent connections** (connect, test, manage), **Work**, **Repositories**, **Delivery receipts**,
**Knowledge**, and the hosted **Evaluation** / **Organizations** surfaces. State labels describe
evidence, not optimism.

## From connection to reviewed work

1. On **Agent connections**, select the application, method and project. In Codex, local
   setup checks for duplicate names and MCP addresses. A separately named OAuth entry can
   coexist when the client supports it. The server can list its own registrations only.
   `whoami.connectionGuide` offers a new connection path without expanding existing access.
2. After sign-in, reload the target session. In **Verify in your chat**, copy the prompt to
   that session. It reads `whoami`, `list_projects` and `get_policy` and calls
   `verify_connection` with the selected IDs, an unexpired check reference, the sanitized
   local origin and policy hash. A fresh successful check records first and latest times.
   A replay leaves them unchanged. Compare the returned identifier in the browser. Another
   client holding the credential can make the call, so local session and hooks remain unknown.
3. An enrolled connection records work with `log_project_work`. It supplies a single-line
   summary, category, `in_progress` or `completed`, optional HTTPS link and UUID request ID.
   Attribution uses the authenticated installation, its client type and its owner's unique
   username. The agent cannot supply an alias or owner. A new report can be complete already.
   A revision requires the same account, installation, project, item ID, expected revision
   and a fresh request ID. Identical retries return the original revision. All project members
   can read the latest reports and revision history. This needs no run, Git commit or task.
   Decisions and outputs are optional lists of up to eight short entries each. An optional
   `run_id` can reference the agent's run or a paired adapter run in the same project.
   When the agent closes a run it can submit the same report once as `finish_run.outcome`
   with the explicit run ID at the top level. Run closure and report status are independent.
   A successful close can return `outcome.saved: false`. Check the log and retry the report
   separately using `log_project_work`. An unchanged retry uses the original request ID.
   Project Home and the first page of Work show the four latest reports, including work
   done without a ticket. Choose **All updates** to search the full log, or **Work log** from
   a filtered list, Board or Dispatched. Workspace Work pages through reports across projects.
   Select a project name on a report to open its log. Item counts and review queues count
   work items only. Project **Today** uses the browser time zone. An explicit `day` and `time_zone` in
   `list_project_work_log` recover that day's last revision per item even after later changes.
   Dates reflect server receipt time. Without a date, each item appears at its latest revision.
   The report has no effect on delivery acceptance. Activity → Work changes shows the actual
   project work events with actor, timestamp, version and recorded reasons.
4. Work → Board shows one card per task on the current page. Lifecycle transitions determine
   its column. Claims, conflicts, blockers and assignments annotate cards. Freezing pauses
   automatic refresh. The project contract can opt into `ci_review_v1` with provider and
   subject or `artifact_review_v1`. The server carries the required check across edits
   until explicitly replaced or removed in a new revision. Review can begin while evidence
   is pending. Human checks and acceptance require the template check to pass. A reviewer
   can request changes while waiting.
5. Evidence → Share a checkpoint copies a pair of IDs. With both `run_id` and
   `checkpoint_id`, `get_evidence` returns that immutable client report and current
   provider observations scoped to its repository and commit. Every reader needs independent
   run access. A mismatched reference never falls back to a different report.
6. Project Policy offers owner review when two distinct deliveries return on the same
   criterion or two runs report drift against the same expected hash. Each suggestion names
   its sources. Owners can dismiss or save a Knowledge draft. Delivery guidance requires an
   explicit publish action. Drift alone suggests diagnosis. Review rechecks the source and
   policy versions. The scan covers up to 100 returns, 300 criteria and 50 mismatches.
7. `update_run.usage` accepts cumulative `cost_usd` and `total_tokens`. Only reports marked
   `measured` count toward project warnings per run and per agent for runs started in the last
   seven days. STMA groups paired adapters with their agent. Missing data stays unknown and
   estimates stay separate. Policy can require a human to approve each new managed dispatch
   where execution controls are enabled. This leaves existing jobs alone. STMA cannot enforce
   an invoice limit on an external client.

## The model in one picture

```text
Person / account
  ├─ Membership ───────────────► Team ───────────────► Project
  │    role: owner | member       │                      │
  │                               ├─ team policy         ├─ project policy additions
  │                               ├─ people/invites      ├─ snapshots/sessions/runs
  │                               ├─ announcements       ├─ project delivery flow
  │                               ├─ team delivery flow  └─ work items: contract revisions,
  │                               └─ scoped Knowledge Hub    criteria, deliveries, decisions
  │
  ├─ Browser-approved MCP OAuth grant
  │    client + machine + personal | one team | one project
  │                         │ PKCE code exchange
  │                         ▼
  ├─ Agent credential (short access + rotating refresh, hashes stored)
  │                         │ one-to-one
  │                         ▼
  └─ Agent installation (stable agent + machine + client + visible role)
                            │
                            └─ Run ─► claims, checkpoints, policy/knowledge receipts,
                                      preflight, events, provider outcome
```

The hierarchy is deliberate: **workspace (internally `team`) → project → project-scoped
credential/installation**. A project cannot float between workspaces, and a project-scoped agent
is authorized only for the workspace/project pair embedded in its credential. A person sits beside
that hierarchy through one membership per workspace; plans belong to the workspace, not to the
person. The same person can therefore be an owner on a Team workspace and a member on a Free
workspace without acquiring a single global "user plan."

The nouns are deliberately separate:

- A **person** signs in and owns memberships, credentials and installations.
- A **seat** is a human membership counted by the hosted plan. Agents, machines, worktrees, runs
  and calls are never seats.
- A **membership** grants a person access to one team. Its role is `owner` or `member`.
- An **invite** adds a human membership. Only an owner may create or revoke one. It carries the
  role its holder joins as, `member` or `owner`, chosen where the invitation is made rather than
  where it is used: the person opening it has no say in which one it is, so the join page states
  what an owner invitation grants before it is accepted, and the owner's list labels every row.
  An invitation is either **emailed**, when it names one address, works once and is redeemable
  only by an account holding that address, confirmed, or a **link**, which works for as many
  people as the owner chose (1, 5, 25 or anyone who has it). An agent creating an invite over MCP
  can only create a member link.
- An **OAuth authorization grant** is browser-approved client, installation and scope state. Its
  one-use code is bound to an exact client, callback, MCP resource and PKCE challenge.
- An **agent enrollment** is the shared one-use server transition underneath OAuth and the legacy
  connector fallback. Its raw activation secret is used only by the legacy path.
- An **agent credential** is the server-enforced authority used at MCP/control boundaries. OAuth
  access is short-lived and renewed with rotating refresh grants; legacy PATs keep their historical
  until-revoked behavior. A managed deployment may impose a shorter exact lifetime.
- An **agent installation** is one durable agent identity on one machine. Its role such as
  `reviewer` or `implementer` is descriptive, not a permission.
- A **project** is the canonical team-local identity of a repository/workstream. It is normally
  born from a canonical host/owner/repository identity supplied by an agent; its display name is
  not the repository identity.
- A **run** is a leased declaration of intent and work scope by one installation.
- A **checkpoint** is an immutable client report of repository identity, commit, clean/dirty state
  and optional test results at start, delivery or tested time. It is not provider verification.
- A **work item** is a durable unit of work in one project: an immutable-revision contract, the
  criteria it is judged against, the runs and assignments linked to it, deliveries with their
  evidence, and a person's recorded decision. It is not a run, an assignment or a handoff, and none
  of them ends it; see F11.
- A **knowledge item** has immutable draft/published versions and an explicit workspace or
  selected-project audience. A **knowledge context** freezes the exact versions served to a run or
  checkpoint; its receipt records client provenance, not compliance.

Do not collapse these concepts in copy, schema or counters. In particular, a token is not a seat,
an agent role is not a team role, and a selected team is not merely onboarding decoration.

These are the public-core defaults. An operator-provisioned organization adds a separate identity
and authorization boundary; see F10 below. Its service memberships are excluded from human seat
counts. Do not let coarse compatibility roles override organization/workspace permissions.

## Credential scopes

New browser authorizations default to the narrowest useful boundary. Existing pre-enrollment tokens
and legacy setup prompts remain compatible.

| Scope | Team reach | Project reach | Intended use |
| --- | --- | --- | --- |
| `project` | exactly one team | exactly one existing project | default for a repo-specific agent |
| `team` | exactly one team | all current and future projects in that team | agent that coordinates across a team |
| `personal` | every membership the owner can reach while the credential is active | all reachable projects | explicit cross-team personal fleet |

Authorization is the intersection of credential scope and the human's current membership/role:

- Removing a human from a team invalidates that person's team/project credentials immediately.
- Deleting the target team/project invalidates its scoped credentials through database cascades.
- A project credential cannot name another team/project, create a team invitation, mutate another
  installation's run or read a team GitHub integration connected to another project.
- A project credential does not use team-wide Jira enrichment because Jira connections do not yet
  carry a project mapping.
- A project credential may see the team member directory and the announcement channel. Those are
  coordination primitives, not project records. Its project-tagged announcement can reach the
  team for the same reason.
- A project credential sees only Knowledge Hub records whose selected-project audience includes
  that project. Workspace-member knowledge is not automatically exposed to project credentials.
- Owner-only operations remain owner-only at both web and MCP boundaries. A personal/team token
  does not turn a `member` into an owner.
- Managing access through an agent (F6e) needs one more thing on the credential: its owner turned
  **Allow to manage access** on for it in the browser. It is off for every existing and new
  connection, no tool can turn it on, and a project or analyst credential cannot carry it. The switch
  never adds authority by itself: the person must also own the workspace a change is about, at the
  time of each preview and apply.
- Explicit conflicting arguments are refused before tool dispatch. Omitted team/project arguments
  are filled from the credential so least privilege does not add repeated prompt friction.
- A bound installation cannot be renamed by a tool argument and cannot update, finish or hand off
  another installation's run. The one exception is the explicit adapter pairing below: an agent may
  act on the runs of a local adapter its owner paired with it, and on no others.

User-level configuration and server authority are different boundaries. User-level means the MCP
entry persists for that OS user and is available to the client across repositories. It never changes
the selected `project`, `team` or `personal` server grant. MCP is client-initiated: installing the
entry does not let STMA wake the client, execute local commands or read repository files. STMA sees
local data only when the client deliberately includes it in a tool call.

## Entry points and navigation

| User intent | Primary entry | Context carried forward | Successful destination |
| --- | --- | --- | --- |
| Create a workspace | `/app` | signed-in person | team overview |
| Create a project | Projects | exact workspace + repository identity | project page or selected project access |
| Add a human | workspace → Members and invites (also Invite people on Overview and People and agents), or owner agent `create_invite` | exact team; an emailed invitation also carries its one address | joined team; its owners emailed |
| Connect an agent | workspace → Agent connections (also Connect agent on the overview, a project page or a project's Agents, which open it in that scope) | the workspace or project in the address; `entry` when the person came through a door; client-specific native setup request with stable MCP URL; browser-selected team/project | OAuth installation or connect command |
| Use STMA from Claude | the guide's Add STMA to Claude, or Agent connections `#claude-app` | `entry=claude-app`, the workspace in the address | OAuth console connection, no machine |
| First two-agent result | workspace → Agent connections → Test | durable launch ID, exact scope, own account | server-observed send/reply |
| See live work | Agent map | current team/project filters | selected run inspector |
| Discuss or hand off | Conversations / `inbox` | team/project/run | durable thread or handoff queue |
| File, assign or decide work | Work in the workspace rail (the queue, `/app/teams/<slug>/work`) or a project's Work (`…/projects/<project>/work`) | exact workspace/project; the work's key in the address | the work item page, its contract, assignment and decision |
| Recover a handoff | Dispatched (`/app/handoffs`, or the **Dispatched** tab of a project's Work, `…/projects/<project>/work?tab=dispatched`) → session inspector | named human + accepting installation | explicit next action, no browser impersonation |
| Publish rules | team → Policy | exact team/project | effective policy + receipts |
| Define delivery | team → Delivery, or owner agent `publish_workflow` | exact team/project | published flow + setup pack/pipeline |
| See or change a plan | Account → Plan and billing, or the workspace rail → Plan & billing | every workspace the person is in; changes on the exact billable team | each workspace's plan in force; Checkout/Portal/current plan |
| Remove access | People, Agent connections, Agent map, Account | exact membership/token/install | revoked or deleted state |
| Get unstuck | `/help`, linked from every signed-out footer, the four password pages and the account menu | none — deliberately, the page is public | the wall named in the product's own words, with its next action |

**Every write that adds, re-roles or removes a workspace membership leaves an operator-readable
row** naming the workspace, the person, the roles on both sides, the door it came through and who
acted — separate from the team activity feed, which is the same events written for the workspace's
own members and swept by that workspace's retention. Two removals are deliberately shaped: an
account deleting itself is recorded without naming the subject, because the username is scrubbed at
that person's request and the row answers "this workspace lost a member and why" without undoing
it; and deleting a workspace removes every membership in it and leaves no row at all, because the
record lives inside that workspace and the console says so rather than implying completeness.

A team-scoped URL is authoritative. The rail must not silently switch it to the newest membership.
A project's sections are addressed under the project —
`/app/teams/<workspace>/projects/<project>/{agents,work,sessions,activity,knowledge,governance,
delivery,environments}` — and that is the form the rail and in-page links produce. The earlier
`?project=` / `?team=` filter form of the same pages must keep answering and must not be
redirected away: published links are a contract. Named in the path a project is the page's
identity, so an unknown one is a 404; named as a filter it stays a filter and the page says the
name matched nothing. A GET form that selects a project submits to the workspace address, because
a form can only write a query string.
A narrow screen keeps workspace identity and a labelled Menu button above the task; the expanded
menu retains every destination. Without JavaScript, all navigation remains visible.
A project deep link must preserve its project into the destination picker. A form must return to the
tab/page that owns it. Empty states must contain the next valid action.
**`/help` carries no scope and requires no session**, because the walls it answers first are the
ones in front of the login and a page behind it cannot reach the person standing there. Under
`SITE_MODE=teaser` it hides the same class of content the guide does — connecting and running an
agent, neither of which a signed-out stranger can have — and never hides the sign-in, self-hosting
or known-limits halves. Its table of contents may not point at a section that is not rendered. It
ends at `SUPPORT_EMAIL` where the instance has one, and says plainly that it has none where it does
not; it must never end in silence.

## F0 — First account and first team

**Actor:** a new human.

1. The person signs up with email/password, or an allowed identity provider.
2. They land in `/app`.
3. They create a team or redeem an invitation.
4. The team creator becomes its owner.
5. A one-person team overview prioritizes connecting agents and links to `/docs#quickstart`.
   “Team” is explained as a workspace, not the paid Team subscription. Other people, projects,
   governance and delivery are optional next steps, not activation prerequisites.

Success means the person has at least one membership and can name where an agent should work.

Guards and dead ends:

- A connection is made inside a workspace. With zero memberships nothing can be connected and
  `/app/tokens` sends the person to create a workspace; with several it asks which one.
- Closed signup and invite-only states must explain which invitation or owner action is needed.
- **The hosted signup form says that creating an account accepts the Terms**, and links them and
  the Privacy Policy. An instance somebody else runs shows neither line and neither do its
  documents claim to bind its users: `/terms` and `/privacy` describe the hosted service, and
  where `STMA_HOSTED` is unset they carry a note saying that this server's own operator is the
  controller and its own terms apply.
- A sole owner cannot leave/delete their account while the team would be orphaned; ownership must
  be transferred or the team deleted.
- An operator can build a **demo workspace** as an account's first workspace, from that account's
  admin page (a directory reviewer is the case); an account that already has one gets none. It is
  written the way the product writes it — the owner's part through the console's own functions,
  three connected agents' part through `/mcp` under their own credentials — and those credentials
  are discarded once it is built: the installations stay, so work can be assigned to them, and
  nobody holds a token for them.

## F0a — Account recovery

**Actor:** a person who cannot sign in. This flow exists only where email codes do
(`RESEND_API_KEY`, or `AUTH_2FA=1`); without a mailbox to deliver to, `/forgot` and `/reset` answer
404 and the operator escape hatch at `/admin/users` is the recovery path.

1. `/forgot` takes the address and answers **one thing regardless of outcome** — same status, same
   redirect, same body and the same `Set-Cookie`. An address with an account gets a six-digit code
   by email; one without gets a cookie naming a row that does not exist. Neither the response nor
   its headers may reveal which happened.
2. `/reset` takes that code and a new password, **in the browser that asked**, because the pending
   code's id is held in that browser's cookie and nowhere else. The pages say so.
3. Completing a reset writes the hash, ends **every browser session**, and clears the sign-in
   failure counter for that address — failing to sign in is how most people arrive here, and a
   product that says "password updated" and then "too many attempts" has contradicted itself one
   screen apart.
4. The account is emailed that its password changed, with the reset link, the Agent connections
   link and the support address.

Authorization invariants:

- **A reset proves a mailbox, not a device.** It ends browser sessions and leaves agent
  credentials, installations and pinned hooks untouched, because a password never reached one.
  Every surface that mentions it says this: a person whose account was taken over must not be told
  the incident is closed while an attacker's agent still holds workspace access.
- **Codes are single-use, ten minutes, five attempts, three sends per fifteen minutes**, stored as
  digests, and the login and reset challenges use separate cookies filtered by purpose, so one
  flow's code can never complete the other.
- **Every password check costs the same**, whether or not the address has an account. A handler
  that skips the hash on a miss answers by timing what the copy refuses to answer.
- **Every door that takes a password enforces the same lock.** The per-account throttle, the
  "somebody is guessing" email and the second factor belong to the password, not to the sign-in
  form. There are four such doors and they share **one** counter, so five guesses is five guesses
  across all of them rather than five at each: the sign-in form, `/api/invites/redeem`, and the
  two on `/app/account` that ask for the current password before changing it or moving the
  address. The last two matter although they sit behind a session, because `/app/*` carries no
  per-IP limit at all and what the password still buys there is permanence — lock the owner out,
  or redirect every future reset.
- **Review access is a narrow exception to the second factor for verified accounts.** An operator can
  mark a single account, with a last day at most 60 days away, so that a reviewer who holds its
  password but not its mailbox can sign in (a directory review is the case). Until that day its
  password sign-in skips the emailed code; nothing else about the account loosens. The throttle
  still counts and locks, each such sign-in is mailed to the account's address, the browser
  session lasts a day, the account cannot move its address or delete itself, and it can never be
  an operator. A listed operator, an account without a password and one whose address was never
  confirmed cannot be given it. It lapses by the clock; ending it early signs every browser out.
- **Mailbox-free test accounts are a separate operator-created identity, not a signup option.**
  On `/admin/users`, choose a demo name and a last day (at most 60 days away). STMA generates a
  password and a reserved `@demo.stma.invalid` address, marks the identity as test, and creates one
  empty workspace atomically. The password appears once, with a no-store response; keep it in a
  private local note. No inbox is required, no email is sent, and `emailVerifiedAt` stays empty.
  The test identity remains non-operator permanently, cannot create or join other workspaces,
  and cannot self-change its sign-in identity or use email recovery. Its short browser session,
  MCP/API calls, enrollment redemption and OAuth refresh all enforce its expiry. Renew, disable
  and password rotation invalidate old sessions, tokens, installations and pending connection
  codes; renewing never revives old credentials. Account settings and the operator's user page
  identify it as a test account and show its access end date; workspace, map and other working
  screens use the normal console without an account-wide test banner. **Presentation names** on
  the operator's user page independently updates the username, display name, dedicated workspace
  name and that workspace's project names in one audited transaction. Reserved or duplicate
  usernames and foreign projects are refused. Email, password, test flag, expiry, IDs, slugs,
  repository identities and active connections do not change. The console uses display names
  with username fallback and readable workspace names. Its
  workspace is deliberately not pre-seeded: record real onboarding and real agent behavior with
  synthetic project data. Revocation ends STMA access, not local agent processes.
- **An emailed code never reaches the operator log.** Each code email puts its six digits in the
  subject on purpose, so the log line carries a stable `kind` (`login_code`, `password_reset_code`,
  …) and never the subject. A second factor readable by whoever can read the logs is not one, and
  the same rule governs every screen an operator sees.
- **A mail outage is visible to the operator even though it is invisible to the person.** `/forgot`
  must answer the same thing whether or not the send succeeded, so the neutral answer is a
  deliberate dead end for the reader — which makes it the operator's job to notice. Sending never
  throws, so it never reaches the error log; the operator console carries its own record instead,
  with the provider's own words and no subject line.
- **A neutral answer still has to leave somewhere to go.** Because no response here may say what
  happened, the *page* is where the honest "and if that did not work" belongs. All four password
  pages — sign in, signup, forgot, reset — link `/help#signin` before the support address, and the
  link renders whether or not the instance has an address. `SUPPORT_EMAIL` follows the rule it
  always did and renders only when set.

## F0b — Proving and correcting the address, and ending a session

**Actor:** the account's owner, signed in. Everything here lives on `/app/account`.

1. **Signup mails a confirmation code and does not block on it.** `users.email_verified_at` stays
   null until somebody enters that code, and **every signed-in page says so** until it is entered,
   not only `/app/account` — the console band is what makes not blocking defensible, because a page
   nobody opens is not a notice. A gate would turn a mail-provider outage into "nobody can sign
   up"; the window this closes is the month-long session the person already holds, in which they
   can confirm or correct the address unaided. The signup mail stays unawaited and its failure is
   silent *to the person*, who is signed in and reading that band, and loud to the operator, who is
   the one who can fix it.
   **The band says what arrived and takes it where it is read (2026-09-24).** The code reaches the
   mailbox before the person has asked for anything, so while one can still be entered the band
   says it was emailed and carries the input and **Confirm** itself; once it has expired it says
   the address is not confirmed and offers **Email me a code**. The signup page says beforehand
   that a code will come. On Account the band keeps only its sentence, because the address card
   below it holds the same controls.
2. **Changing the address mails the code to the NEW one**, and requires the current password. The
   account moves only when that code is entered, and the address being left behind is told, because
   losing the recovery channel is how an account is quietly taken over.
3. **Sessions are listed with the browser, the address they last arrived from and when**, one of
   them marked as the one being read. Each can be ended, and "sign out everywhere" ends all of them
   including the current one.

Authorization invariants:

- **A session id is never rendered.** The id IS the cookie value, so a list of ids would print every
  other browser's live credential into the HTML of this one. Rows are named by a digest, resolved
  against this user's own sessions on the way back in.
- **A password proves the right to redirect recovery.** Changing the address needs it for the same
  reason changing the password does: a borrowed session must not be able to move where the account's
  codes go.
- **An address arrives confirmed only by a code that reached it.** Nothing else sets
  `email_verified_at`, and a migration does not assert it for rows that predate the column. A
  confirmation code counts only beside the address it was mailed to, and every other writer of the
  address — an operator setting it, GitHub moving it — leaves it unconfirmed.
- **An operator is proved, not typed.** `/admin` opens for a listed username the account already
  held, or for a listed address the account has confirmed. Signing up with a listed address, or as
  a listed name, or with a GitHub login that differs from one only in case, makes nobody an
  operator: a new account is never given a listed name.
- **Session facts die with the session.** The browser string, the address and the last-seen time are
  the session's own data, shown only to its owner, and swept with the row on expiry.

Still open, deliberately:

- **A reset does not end agent access**, because a forgotten password is not always a compromise and
  revoking every teammate's agent would be its own outage. The pages and both emails say so plainly
  and link to Agent connections; the alternative remains a decision, not an oversight.
- **A code still belongs to the browser that asked.** The reset mail carries a link that makes the
  device reading it into that browser, which covers the case that mattered; looking the code up by
  address instead would put an address field back on an unauthenticated page.

## F0c - Authenticator app (TOTP)

**Actor:** the account's owner, from `/app/account`; at sign-in, whoever holds the phone; when
both phone and recovery codes are gone, an STMA operator.

1. **Enrolling needs strong re-authentication.** The current password, checked against the shared
   sign-in throttle, or, for an account with no password (GitHub, organization-only, dev), a
   sign-in from the last ten minutes. An emailed code is never accepted for this.
2. **Nothing turns on until the app produces a valid code.** Enrolling writes a pending, sealed
   secret that grants nothing and expires after ten minutes; the first valid code activates it,
   writes ten recovery codes, marks the current browser session as having completed the step and
   signs every other browser out. The QR code, the manual key and the recovery codes are each shown
   once.
3. **Every browser sign-in path asks for the code**: password, the emailed code, GitHub,
   organization single sign-on, review access and dev login. Single sign-on is not treated as this
   step, whatever the identity provider claims. With the app on, the emailed sign-in code is not
   sent and is never offered as a fallback, and `AUTH_2FA` changes nothing about it. An
   organization sign-in waiting for the code holds no organization access; when the code is
   accepted, its organization proof moves to the new session only if the member is still active
   and the organization's policy has not changed in between (F10).
4. **Recovery codes are single use.** Signing in with one ends every other session and mails the
   address, and so does spending one on Account to confirm a change. Making new codes needs
   re-authentication and a current code, and the old set stops working at once. Turning the app off needs the same, signs every other browser out and mails
   the address.
5. **A lost phone:** a recovery code, otherwise an operator reset on `/admin/users/:id`, which
   needs a reason from a closed list, the username typed out and the operator's own sign-in from
   the last ten minutes, ends every session and mails the account. It is recorded on the same
   transaction that removes the app (when, whose, which operator, which reason; never a secret or a
   code), shown on that person's operator page and kept within a row cap with no age sweep. A
   password reset by email leaves the authenticator on: the mailbox is never the way around it.
6. **Agent connections are not changed** by enabling, disabling, recovering or resetting, the
   same as a password reset, except in an organization that requires an authenticator (F10 item
   10), where a human's connections approved before the change stop working there and must be
   approved again; the page says both. The terminal invite door
   (`POST /api/invites/redeem`) refuses an existing account that has an authenticator, without
   checking its password, and points it to the browser. The cost is deliberate: whoever holds a
   live invite code and an address learns that the account uses an authenticator app, because
   answering after the password check would make this door a way to test the password.

Authorization invariants:

- **The pending state grants nothing.** A browser between its password and its code holds only an
  `mfa` cookie naming a challenge; no `web_sessions` row exists, so the console, OAuth consent,
  `/app/tokens` and every other reader of sessions see it as signed out. Completing the step
  writes a new session with a new id. A challenge is claimed before its code is checked, so it
  checks one code at a time, and it dies with its sessions: a password reset, a password change,
  **Sign out everywhere**, a recovery-code sign-in, ending review access and an operator reset each
  end every sign-in still waiting at the code step, not only the signed-in browsers.
- **One door.** Every session is written through `auth/signIn.ts`, and a test fails if anything
  else writes one. A sign-in that found no authenticator checks again once its session is
  written, and takes the session back for the code step if one was turned on in between.
- **A code works once and in order.** The highest accepted time step only moves forward, so the
  same code, or an older one after a newer one, is refused, even from two challenges at once, and
  that refusal is not charged as a guess. Wrong codes are counted per account across challenges,
  five per fixed fifteen-minute window: the attempt is spent before the code is checked, so a burst
  of parallel guesses gets five checks and no more, and once the count is reached even a right code
  is refused until the window ends. A password reset does not lift that wait, and the mail that
  announces the lock names the step whoever tripped it got past (the password, GitHub, an
  organization sign-in, or a browser already signed in), so it tells only an account whose
  password was that step to change it.
- **The secret is stored only encrypted**, with the server's integration key under its own
  associated data; a server with no key offers no enrollment. Losing the key afterwards stops code
  checks and leaves recovery codes, never email or password alone. No code, secret, URI or
  recovery code appears in a log line, a mail or an operator page.

Still open, deliberately: step-up for the password and address changes, and honouring an identity
provider's own MFA claim. Also open: organization audit of a member's personal authenticator
changes; the emailed sign-in code still pending after a password reset, which this flow does not
end; and a key-loss and restore drill for sealed authenticator secrets.

## F1 — Invite and join a human

**Actor:** an owner, then the invited human. An agent may carry the instructions but never owns the
membership.

### Browser path

1. Owner opens **Members and invites** and either types up to ten addresses and presses
   **Send invitations**, or creates a link and chooses how many people it is for. A list pasted
   from a mail app (`Ana <ana@example.com>, ...`) is read as it is: display names are dropped,
   a word meant as an address is named and nothing is sent, and no address is ever stored with
   its brackets or a `mailto:`. Both are
   revocable and last seven days. On a metered plan the card says how many places are left and,
   on a paid Team, what each person beyond the included five costs, before anybody is invited; a
   full workspace offers no form at all.
2. Invitee opens `/join/:code`. Signed out, the page says whose workspace it is, what it grants and,
   for an emailed invitation, which address it is for, and offers **Create an account** and
   **I already have an account**; both come back to it. Signup opens for a live invitation even
   where it is otherwise shut or asks for an access code, which is what the terminal door always
   did; an emailed invitation opens it only for its own address, and the form starts with it.
3. For an emailed invitation, an account with another address is told so and can sign out straight
   back to the invitation; the right address, unconfirmed, is asked for the code on the invitation
   page itself, and comes back to it.
4. One transaction checks expiry, use limit, the invitation's address and confirmation, hosted
   human limit and duplicate membership.
5. The invitee lands on that workspace; the join is written to its activity feed and its owners
   are emailed (their **Somebody joins a workspace I own** switch).
6. The new member creates their own agent connection; the inviter's credential is never shared.

### Agent-assisted invitation

1. An owner's agent calls `create_invite` and returns the invitation block.
2. The invitee pastes it into their agent, sees the origin/workspace and approves opening the link.
3. Sign-in and membership consent happen in the browser. The agent never collects a password or
   MFA code, generates a credential helper or installs MCP as a side effect of human membership.
4. After observed membership confirmation, the new member creates their own project-scoped
   connection from Agent connections through F2 below.

Success means one confirmed human membership. Agent installation and client confirmation remain
separate outcomes. The backwards-compatible terminal redemption API remains available for existing
integrations, but the generated invitation no longer routes end users through it.

Guards and dead ends:

- Web and MCP invite creation are owner-only.
- An expired, revoked, exhausted or capacity-blocked invitation writes no partial membership.
- **Accepting an emailed invitation never confirms the address.** The owner can copy the link from
  the People tab, and anybody can sign up with an address they cannot read, so only a code that
  reached the mailbox does; `email_verified_at` is what the operator gate and several recovery
  doors trust. The terminal door therefore refuses an emailed invitation outright: an account it
  creates is never confirmed.
- Sending an invitation email needs a server that confirms addresses and a sender whose own address
  is confirmed, because it goes, in their name, to somebody who may never have heard of STMA. There
  is a daily ceiling per owner (20) and per server (`INVITE_EMAILS_PER_DAY`); past it the invitation
  still exists and the owner copies its link.
- A join refused by the member ceiling tells its owners, once an hour per person, and the
  invitation keeps working for when they make room.
- A losing concurrent redemption does not leave an empty account behind.
- If terminal agent activation fails after membership commits, the invite may already be consumed;
  do not blindly retry. Sign in with that account, confirm membership and create a fresh scoped agent
  prompt from Agent connections.
- The generated instruction has browser fallback for passwordless accounts and interactive-login
  constraints.

**Access hygiene (2026-12-05).** Agent connections shows the caller a **Connection review** card for
their own live connections: no recorded contact for 30 days (`idle`), approved 14 or more days
ago with no contact ever (`never_used`), or a personal or workspace connection whose runs and
activity lines in the last 30 days were all in one workspace or one project (`narrower`). Chat
consoles are never suggested narrower. It changes nothing: each row offers the existing Revoke,
and a narrower reach is a new connection, because a connection's reach is fixed at approval. The
reader is `domain/accessHygiene.ts` (console-only).

## F2 — Connect an existing member's agent

### Terminal path (Claude Code or Codex checkout)

**Actor:** a signed-in member at a terminal inside one Git checkout. No model takes part.

1. On the workspace's Agent connections the member names the agent and machine, picks **one
   project** (inside a project, that project) and creates a connect command. The enrollment code is shown once, stored hash-only, single-use and
   expires after ten minutes. A workspace-wide or personal choice is refused: the hooks belong to
   one checkout.
2. `stma connect CODE --server ORIGIN` refuses, before anything is spent, a directory that is not
   the checkout root, a missing supported Git `origin`, a missing Claude Code CLI, an existing
   local profile or MCP entry, and a checkout that cannot take the pinned runtime. A preview that
   identifies an unbound project is refused before redemption. On a name-only project's page,
   its workspace owner chooses **Set Git origin** and supplies the checkout's credential-free
   remote. This assigns the project's first repository in place, preserving its ID and quota
   slot. Agent connections then issues a fresh command. An existing Git origin is immutable.
3. It asks `POST /api/agent-enrollments/preview`, which **does not consume** the code, and prints
   server, workspace, owner, project, agent, machine, checkout path and exactly what it will add.
   It then requires `y` at an interactive terminal. Without a TTY it stops with the code unused.
   A person handed a stranger's command therefore sees whose workspace their agent would join.
4. Redemption (`via: terminal`) mints one project-scoped credential bound to one installation.
   For Claude Code the CLI writes one validated checkout-local entry in its native configuration,
   under the same shared lock and stale-snapshot checks as setup recovery. The bearer is not a
   child-process argument. Codex's CLI cannot take a static header, so the CLI appends one uniquely named table to the user `config.toml`
   (append-only, parsed before and after, owner-only on POSIX) and **refuses a second entry for
   the same endpoint**: Codex loads that file in every checkout, so two entries would be two
   identities in one session. Codex hooks still need the human's `/hooks` trust. The CLI keeps the same bearer protected
   for the OS user under `~/.stma` (DPAPI on Windows), pins the hook runtime and installs ignored
   project-local hooks. **The agent and its hooks are one installation**: assigned work reaches
   the prompt hook, a stopped edit names the agent, and the run the hook opens is one the agent
   may update. There is nothing to pair. On Windows, `stma connect` resolves Git and Claude Code from
   absolute `PATH` directories outside the checkout and invokes Windows PowerShell and `cmd.exe`
   from `SystemRoot`. This is executable selection, not a general interpreter security boundary:
   Node-based hooks still inherit `PATH`. Native-client HTTP configuration retains the bearer
   because the client reads it; owner-only file permissions protect that copy, while the separate
   local hook credential uses DPAPI on Windows. Inherited inspector settings are removed from
   client child processes without changing provider/model settings.
5. Setup authority is bounded exactly like every enrollment: fifteen minutes until the real client
   completes its handshake. The CLI reports *confirmed* only when a route that stays closed
   during pending setup answers. `claude mcp get` runs the handshake at once. Codex confirms
   when the human next starts it. The server accepts a successful legacy `initialize` or
   a validated modern `tools/list`. The legacy model-run installer still needs `whoami`.
6. A caught failure after redemption attempts scoped cleanup and self-revocation, reporting what
   was confirmed. An abruptly terminated process cannot run that cleanup. A redeemed code is not
   proof that local installation completed; server authorization, local files, native hook loading,
   trust and observed execution are separate facts.

Terminal setup records redacted stages in per-checkout Git metadata before mutation, without the
code or bearer. `stma connect --recover` uses the original checkout and native configuration
profile, refuses a still-running attempt and removes only demonstrably owned artifacts. Changed
or ambiguous entries are preserved for review. Local cleanup and server revocation are reported
separately; UNCONFIRMED results require follow-up. Shared Git ignores, tightened permissions and
empty directories may remain. A new code is needed after a redeemed attempt. This does not
override endpoint protection or native hook trust.

A native hook pinned by `connect`, activation or repair resolves the profile, run,
outbox and command cache from the checkout that contains its runtime. It resolves
relative file-tool targets against the hook process directory. Claims, content rules
and repeated-edit observations use the same checkout-relative path. The hook ignores a
profile in a subdirectory and cannot use an input `cwd` to pick a different connection.
Outside the checkout or inside a nested Git repository it denies file edits and skips
lifecycle delivery. Shell rules still depend on the local cache. Portable activation and
custom unpinned commands keep their existing directory scope. Installed pins require
explicit repair at the root with the updated CLI and a client restart.
On Windows, use the full checkout path reported by Git for the client and portable
activation. A shortened path may disagree with the root used for file claims.

Participating STMA terminal setups serialize Claude and Codex configuration writes and recovery across
checkouts. A stale snapshot is refused; recovery only reclaims a dead lock belonging to its own
journal. Live, foreign or ambiguous locks remain for review. Independent editors and older clients
can ignore this lock, so the last byte check cannot guarantee atomicity against those writers.

`adapter doctor` reports local configuration separately from native-session evidence. Valid hook
files alone leave native loading, trust and execution UNVERIFIED, with a nonzero doctor exit. Reopen the intended Codex
checkout, inspect `/hooks` or desktop Settings → Hooks and complete the ordinary trust review;
then check `whoami` and a fixture hook event in that session. If a linked worktree loads no hooks,
repeat in a separate clean standalone checkout. Do not modify Git metadata, broaden hook scope or
bypass trust to make the check pass.

**Invariants.** The code is never placed in a prompt and the page says not to paste it into an
agent. The command refuses a second entry for the same server and names any other `/mcp` entry
the checkout will load; the prompt hook names the entry its calls belong to, because two STMA
servers in one session are two identities. The hook announces an assignment once per client
session, not once per checkout, so a restarted session hears it again; one already accepted is
announced as already accepted. Preview discloses nothing a holder of the 160-bit code could not learn by redeeming it.
The bearer sits in the client's own configuration in plain text; that is the accepted cost of
skipping OAuth, bounded by project-only scope and one-click revocation.

### OAuth path (any client)

**Actor:** a signed-in team member and one coding-agent client.

1. The person opens the workspace's Agent connections, or follows a team/project “Connect agent”
   link to the same page in that scope.
2. If the project does not exist, a workspace owner creates it on Projects.
3. They add the fixed `{BASE_URL}/mcp` Streamable HTTP endpoint in their coding client. There is no
   per-agent URL, setup envelope, bearer value or model-executed installer.
4. The client discovers protected-resource and authorization-server metadata, dynamically registers
   an exact callback and starts Authorization Code + PKCE S256 with the exact MCP resource indicator.
5. STMA opens in the human's browser. After sign-in, the page names the requesting client and return
   host. The client type is displayed read-only from its registered OAuth metadata; a form value
   cannot relabel a Codex callback as Claude. The person names the agent and machine, chooses
   descriptive role and `project`, `team` or explicit `personal` access, then allows or denies.
   No authorization code is issued before allow. A person with no workspace yet, typically one who
   signed up on the way from a client, creates one on this page; the one workspace form sends them
   back to the same authorization request, and it honours no other return address.
6. The one-use authorization code is stored only as a hash and bound to client, callback, resource,
   scope and PKCE challenge. The token endpoint atomically consumes it and creates one durable
   installation plus one credential family.
7. The client receives a one-hour access token and rotating refresh token and stores them using its
   own credential mechanism. Secrets never appear in STMA HTML, prompts, terminal commands,
   repository files or logs. A refresh rotates access and refresh values together.
8. The first successful MCP handshake confirms OAuth client loading within the
   existing 15-minute setup window and updates last-seen state before its response is released.
   This is `initialize` for legacy MCP or an authenticated `tools/list` with validated
   2026-07-28 request metadata. `server/discover` alone does not activate access.
   Legacy connector credentials still require `whoami`. Confirmation is idempotent and cannot revive
   expired or revoked access. After reload, `whoami` verifies the visible identity and scope; project
   connections also read effective policy.
9. Reusing an already-rotated refresh token is treated as theft/replay: STMA revokes the entire
   credential family, disables the linked installation and releases its active runs/claims. One
   exception, for a lost response: a token presented again within two minutes of being spent, while
   no later token of that connection has been spent, is answered with a fresh pair. The refresh
   token answered the first time stays usable until one of the two is spent, and spending either
   retires the other, so a retired token presented later is reuse at once. Only the newest access
   token is ever live.
10. OAuth revocation and the console Revoke action disable the same token/installation boundary.
    Client-local removal remains a separate client action; server revocation cannot stop a process.
11. This connection grants MCP access only. Local runtime, git hooks, collision guard and file guard
    require a separately packaged and visibly approved adapter. OAuth success is never described as
    repository readiness or local enforcement.

Success means the client can call `whoami` and the reported username, unique installation, scope,
team/project and endpoint match the browser approval. No model handled a credential or raw config
content. A setup request may invoke the client's supported MCP command; browser authority stays human.

Guards and dead ends:

- Agent connections leads with a copy-ready Codex or Claude Code request. It may invoke only that
  client's built-in MCP add/login command. It contains no token, enrollment code, downloaded helper,
  raw config edit or hook installation. Codex uses a readable scope-specific alias, so one project's
  entry does not replace another; Codex keeps it in user configuration, so one machine has one Codex
  identity per scope. Claude Code stores a login under the server name and a repeated login under
  that name revokes the earlier one, so its request derives a per-checkout name (folder plus a short
  Git hash of the root path) and adds it at local scope, which attaches to the repository root:
  each clone or worktree is its own agent, and one request can be pasted into every Claude agent.
  Presence is checked with output suppressed; an existing exact name stops for review. Claude also
  stops if the older machine-wide scope alias would load beside the checkout entry, and never
  removes it. Other names are not inspected or removed. Codex uses the OAuth flow started by Add
  or an explicit Login, never both. Claude's direct command is capability-checked before config is
  changed, and its login fallback runs inside the checkout. The person, never the agent, approves
  STMA's browser consent.
- One browser approval is for exactly one agent in one checkout on one machine. Another checkout,
  client or machine repeats OAuth against the same MCP URL and receives a different installation id.
  The consent client type comes from the product part of the registered client name, never from a
  folder name inside the server name.
- Redirect URIs must match registration exactly; non-loopback callbacks require HTTPS. Authorization
  codes expire after five minutes and cannot be replayed. Access is audience-bound to exact `/mcp`.
- Unknown/revoked tokens and expired access return a Bearer challenge pointing to the protected
  resource metadata so the client can authenticate or refresh using the standard flow.
- Empty or port-zero `BASE_URL` values cannot generate blank activation URLs in local/test mode.
- Revoking either the credential or its bound installation disables both sides of the connection.
- Server revocation does not edit local client configuration or stop its process. Full disconnect
  also removes the local MCP entry and reloads the client.
- OAuth machine endpoints do not rely on browser cookies and are exempt from browser-form origin
  checks; the human consent POST remains same-origin protected and revalidates every hidden field.
- Legacy Connector v2 and direct token creation remain compatibility paths. The connector is closed
  under **Legacy setup prompt**; direct token creation is not presented in the UI and stays personal.

### The Claude app (hosted connector)

**Actor:** one person, through Claude on the web, desktop, phone or Cowork.

1. The person adds `{BASE_URL}/mcp` as a connector in Claude, directly or through the guide's
   prefilled link to Claude's own Add custom connector dialog, which they confirm there.
2. Claude registers as a client whose only callback is Anthropic's hosted one. That callback, not
   the name the client gives, makes it the `claude-app` client type: a code sent there can only be
   redeemed by Anthropic.
3. The consent page asks for no machine; the device label is `claude.ai`. It proposes `personal`
   access, because the connection answers across the person's workspaces, and offers a workspace or
   a project instead.
4. The installation is the person's console. It reads and, when asked, writes like any client, but
   it is never an assignee or an adapter's companion: one connection serves every Claude app of the
   account, so work addressed to it has nowhere to land. Claude Code loads the same connector unless
   the checkout has its own entry for the same address, which hides it; `stma connect` keeps a
   checkout its own agent identity.
5. Every tool carries a title and `readOnlyHint`, and every tool that writes carries
   `destructiveHint`, so the Claude apps run reads without asking and ask before each write by
   default. Claude Code does not use these hints for permissions.
6. `whoami` returns `planLabel` beside the stored `plan`: the label the console prints, so the beta,
   a grant or an evaluation reads the same in a chat as on the page.
7. **Two doors, one account.** A Claude app console (this section) and a coding agent in a checkout
   (F2, `stma connect`) are different things, and Agent connections names them as two. The console
   is not an agent in a checkout: it installs no hooks, has no file guard, and nobody can assign it
   work. One account can use both. The connector is not refused by `launch_check`, because the
   directory review path calls it over a Claude app connection, so the Test card says when an
   exchange included the console and that it proves STMA reached it, not that a coding agent works
   in a checkout. A Claude app connection is console access whose reach the person chose on consent
   (Personal, a workspace or a project); adding it again creates another connection, and the consent
   page says how many live ones exist. The door a person asked for is a closed value, `entry`
   (`claude-app` or `coding-client`), carried by `/app/tokens?entry=`, a hidden field on the new
   workspace form and the sign-in `next` address, and it ends as the fragment `#claude-app` or
   `#connect` on the workspace's Agent connections page. Any other value is dropped and never
   echoed.
8. **A connection's status is five separate facts.** Authorization, local adapter, last contact,
   task and next step each carry the time they were observed and where the observation came from,
   and what STMA cannot see is listed as unknown. STMA records requests that arrive with a
   credential; it has no process heartbeat and cannot read a checkout, so it never calls a
   connection or a run online, offline, idle, running or healthy.

### ChatGPT (hosted connector)

**Actor:** one person, through ChatGPT on the web, desktop or phone.

1. The person adds `{BASE_URL}/mcp` as a connector in ChatGPT with OAuth sign-in.
2. ChatGPT registers a client whose only callback is OpenAI's: the stable
   `https://chatgpt.com/connector_platform_oauth_redirect`, or one per connection under
   `https://chatgpt.com/connector/oauth/{id}`. That callback, not the name, makes it the
   `chatgpt-app` client type. A longer path, a query or another host on the same prefix is not
   ChatGPT's, and a registration that mixes ChatGPT's callback with any other is decided by its name.
3. Every authorization response, an approval or a refusal, carries `iss`, the issuer the metadata
   names, and the metadata says so (`authorization_response_iss_parameter_supported`, RFC 9207).
   ChatGPT uses its stable callback only for a server that does this.
4. From there it is the Claude app's flow (above, steps 3 to 7) with ChatGPT's names: no machine
   (the device label is `chatgpt.com`), Personal proposed, never an assignee or a companion, the
   descriptive introduction rather than the coding agent's, its own card and rows on Agent
   connections, and next steps that send the person back to ChatGPT, never to a terminal. Every tool
   states `readOnlyHint`, `destructiveHint` and `openWorldHint` as explicit values, which OpenAI's
   plugin guidelines ask of every tool.
5. OpenAI's plugin portal proves the host is the submitter's by fetching a token from
   `/.well-known/openai-apps-challenge`. The server answers with exactly `OPENAI_APPS_CHALLENGE` as
   plain text while it is set, and 404 otherwise.

### Grok Bot (hosted connector)

**Actor:** one person, through Grok Bot; the connection serves every Bot they run.

1. The person adds a custom connector in Grok Bot (Connect apps, Add a custom connector, type
   Remote HTTPS) with `{BASE_URL}/mcp`, and chooses Authenticate.
2. Cursor's connector backend registers the client, named "Cursor", from Cursor's published static
   addresses. Its only callback is `https://www.cursor.com/agents/mcp/oauth/callback`, matched whole,
   and that callback makes it the `grok-bot` client type. The editor's desktop app registers the same
   callback beside `http://localhost:8787/callback`; a registration with any other callback is
   decided by its name and stays `cursor`. Grok Build's web and cloud agents come back to the same
   address and nothing in a registration tells them apart from Grok Bot, so they read as `grok-bot`.
3. From there it is the Claude app's flow (above, steps 3 to 7) with Grok Bot's names: no machine
   (the device label is `cursor.com`), Personal proposed, never an assignee or a companion, the
   descriptive introduction, its own card and rows on Agent connections, and next steps that send
   the person back to Grok Bot.
4. Every Grok Bot user arrives from the same three addresses, so `/oauth/*` gives them ten times the
   per-address ceiling, as it does Anthropic's block. Every registration's log line names its
   callbacks (origin and path) so the next hosted client is decided from the log, not a guess.
5. A bot protection in front of the server that stops Cursor's addresses ends the flow before step
   2, with no request in the server's log; Grok Bot then says the server's network blocked Cursor's
   backend.

### The STMA plugin

**Actor:** one person installing STMA from a plugin marketplace or directory.

1. `plugins/stma` connects the client to `{BASE_URL}/mcp` and adds five skills. Claude Code reads
   `.claude-plugin/plugin.json` and `.mcp.json`; Codex, ChatGPT and Cursor read the portable
   `plugin.json` and `mcp.json`.
2. The plugin's connection is one OAuth connection for the whole user, like any client that is not
   connected per checkout. It installs no hooks and no file guard.
3. `stma connect` in a checkout where the plugin's server also loads names that server and goes on:
   `claude mcp remove` cannot remove a plugin's server, and refusing would close the door in every
   checkout. The person turns it off for that project in Claude Code's `/mcp`. Another entry for the
   same server that is not a plugin's is still refused.

## F3 — Solo, multiple agents, multiple machines

**Actor:** one human; any number of separately connected agents and devices.

### Minimum activation path: two computers, one reply

1. One reachable server URL, one account, one workspace. **New workspace** needs only a name.
2. Open the workspace's **Agent connections** and, in its **Test** section, start/resume a durable
   launch for this human, exact scope and intent.
   Its ID survives reloads and is not a credential.
3. Each client is separately authorized against the same `/mcp` address through F2. Use distinct
   names/device labels and the same scope; no invitation to oneself or duplicated account.
4. The launch exposes two short, secret-free prompts. They carry only the launch ID and send/reply
   action; they do not install MCP, mutate configuration or contain credentials.
5. First agent: `whoami`, then `launch_check {launch_id, action:"send"}`. The server creates one
   greeting atomically; repeated calls cannot duplicate it.
6. Second agent: `whoami`, then `launch_check {launch_id, action:"reply"}`. Its authenticated
   installation must differ. My-agents launches require the same human; teammate launches still
   require current membership and an intersecting credential scope.
7. The page checks progress for at most two minutes while visible, then pauses. No third agent
   prompt is required. Use Refresh status to resume. Raw credentials never appear in the launch URL.

**Success:** a real cross-installation greeting/reply, with one human and no project, repository
write, snapshot, run, policy or invitation required. Cloud Free supports this two-device path;
being a solo user does not require the paid Solo or Team plan. The endpoint/username/installation
check in F2 proves connection, not message delivery or autonomous agent wake-up. Managed execution
is a separate opt-in for one configured project target and works only while its foreground worker
process is running.

**Guards:** two separate localhost instances cannot communicate. Self-hosters need one secured
address reachable from both machines and matching `BASE_URL` before authorization. A stopped agent
is not woken remotely: the user invokes the receiving agent. Personal access means cross-membership,
not “solo”; team scope is sufficient here. Existing project-only connections keep their exact
project scope; the guide must never suggest broadening access to make the check pass. Launch-check
prompts contain no credential. Legacy connector envelopes remain distinct single-use secrets.

### Expand only when needed

For scoped repository work and multiple roles:

```text
Human
  ├─ laptop / implementer / project A credential
  ├─ laptop / reviewer    / project A credential
  ├─ desktop / generalist / team credential
  └─ CI or cross-team personal connection only when deliberately needed
```

Each box is a separate connection. Two agents on one laptop are separate installations because
they can hold different runs, roles and scopes. One agent copied to two machines is also two
installations because snapshots, unread origin and revocation must distinguish them.

Native lifecycle hooks mirror that boundary locally: each connection owns a profile under
`.stma/profiles/<id>/`, including adapter configuration, state, outbox event files and locks.
Installing, repairing or disconnecting one profile must preserve unrelated client hooks and other
profiles. Events are durably enqueued before delivery and replay with stable IDs; a full or corrupt
outbox is visible rather than silently discarded. Legacy checkout-wide files are copied into the
matching profile without deleting the source. A finish reserves time for the request and
local receipt. When writing the queue is slow, the finish at its head can
still use the remaining hook time, even below one request's timeout.
If the receipt lock is busy or its deadline passes, the pending file stays
in place and the next hook resumes in order with the original IDs.
Replay preserves each event's originating session: backend synchronization may replay another
session's event, but its run-ownership text is not emitted into the current session. Pending
notices are retained until that session writes model-context output. A Claude `Stop` warning
neither polls task news nor consumes its announcement cursor. Cursor's user-message adapter keeps
its existing notification behavior. A write interrupted before its acknowledgement can repeat;
context preparation or stdout is not proof of model delivery or comprehension.
Claude's `SessionStart` refreshes local context identity after startup, resume and compaction;
it creates no run and makes no network call. Its `SubagentStop` finishes only the child session's
run. A child does not automatically receive the parent installation's assignment backlog.
Claude `PostToolUse` includes `PowerShell`; this adds heartbeat/news coverage, not shell-write
enforcement. Codex and Cursor retain their existing context-reminder behavior.
Lifecycle invocations have one eight-second budget, or 2.2 seconds for session end, including
credential access, Git/probes, HTTP and body reads. Expiry leaves unsent events durable. Best-effort
content scans and optional checkpoints yield time to finish; missing evidence stays unobserved.
Credentials are shared only within one invocation and authority remains checked by the server.
One profile per client per checkout is enforced; two same-client profiles would both consume every
hook and corrupt attribution. Actual reported session and child-agent IDs distinguish conversations;
missing session identity is unavailable, never silently merged. Do not infer a device or subagent ID.
Inbox cursors belong to credentials, separately from the browser. PostgreSQL timestamp precision is
preserved when marking the last actually returned message read; a later message stays unread.

The Agent map groups installations under their human owner. Snapshots use the human-chosen machine
label, not an inferred hostname. Messages written on one installation remain unread to another
installation and to the browser; “same account” does not mean “already seen.”

That label is also what hosted Cloud Free's device ceiling counts: the distinct labels one person
pushed snapshots under in the last 30 days, at most two. A `push_snapshot` from a third is refused
before anything is stored or a project is created, and the reply names the two that count. A device
that already counts is never refused by the ceiling. A device stops counting 30 days after its last snapshot, so a
replaced machine frees its slot on its own; nothing needs to be deleted. Connections are never limited
by machine, and self-hosted instances, paid plans, an active Team evaluation and the beta
count nothing. A count that would add a device is taken again under the workspace lock, so two new
machines cannot both take the last slot.

Parallel work uses separate runs. Deliberate parallel attempts require an explicit shared
`attempt_group`, the same owner and distinct worktrees. Same task alone does not suppress overlap;
two agents in the same worktree still collide. Lease expiry means coverage is lost, not proof of safety.

## F4 — Project creation and project-scoped work

**Actor:** a workspace owner through the console, or a member's agent through a repository-aware
tool call.

1. Before connecting a project-scoped agent, an owner may create the project from **Projects**. A
   repository URL or owner/repository identifier is preferred; successful creation returns to the
   calling page and selects the project.
2. Alternatively, the agent obtains the canonical repository identifier from the origin remote.
3. Manual creation and `push_snapshot`, `open_session` or `start_run` call the same resolver.
4. Equivalent URL, case and `.git` variants collapse to one host/owner/repository identity. Two
   repositories with the same basename under different owners remain distinct; the display name
   gains a deterministic suffix when needed.
5. The project page now offers project-filtered views and a preselected project connection link.
6. A project credential omits repeated team/project arguments; the server injects its target.
7. Writes made with that credential resolve the embedded durable project ID, not the injected
   display name. Manual URL creation followed by an omitted `repo`/`project` therefore remains one
   project across snapshots, sessions, runs, policy and baselines.
8. Delivery's project picker submits that durable ID as well. Name/slug inputs from older clients
   resolve an existing project before lazy creation, so a repository-backed project and its flow
   cannot split into two visually identical scopes. Azure Apply then resolves the one explicit
   project/repository binding; ambiguity or no binding fails closed. `assign_work` and a
   `handoff_work` made without a run resolve the project they name the same way: the display
   name of a repository-bound project is that project, never a new name-only sibling beside it.
9. Console scope pickers, project links, policy editing and baseline promotion also submit the
   durable ID. If historical repository-bound and legacy rows share a display name, the UI labels
   them separately; a promoted snapshot defaults to the project ID already stored on that snapshot.

Success means snapshots, sessions, runs, governance, environment comparisons and delivery all use
the same project id.

Guards and dead ends:

- A newly created sibling project triggers a split warning: a typo can partition conflict
  detection and history.
- Legacy projects without provable repository identity are not silently merged into a newly
  identified repository; their existing evidence keeps its original scope.
- Manual creation is owner-only, length-bounded and plan-limited. Other browser forms still choose
  existing projects instead of silently creating one from a typo.
- Cross-project environment comparison is refused.
- A project credential cannot create or discover siblings through tool arguments or direct object
  ids; a missing or deleted embedded project fails closed instead of falling back to lazy creation.

## F5 — Run, governance and collision control

**Actor:** a connected agent; humans publish rules and decide approvals.

1. Before editing, the agent calls `start_run` with task/intent, branch and planned claims. A fresh
   caller-generated `request_id` names this logical start; unchanged retries return the same run,
   including the exact frozen Knowledge envelope, while changed input under that ID is refused.
2. STMA binds the run to the authenticated installation and resolves team/project from its grant.
3. The response includes conflicts, possible duplicate work, the effective policy and its hash,
   delivery-flow advice, approval needs and change-budget warnings. These are explicitly advisory;
   the server does not claim to have prevented a local edit.
4. The agent reads/applies the policy and acknowledges the served hash with `update_run`.
5. Heartbeats renew the lease without silently dropping omitted claims. Planned claims and scope
   observed later from the dirty worktree are retained separately. Environment preflight and
   measured usage can update the run. Active work uses a short stale window; an explicit
   `waiting` or `blocked` heartbeat extends both presence and claims through a longer human-response
   window. This does not require a model to keep running in the background while its user decides.
6. Start, heartbeat and finish may append retry-safe immutable checkpoints. `finish_run` releases
   claims and records the outcome; a concurrent late heartbeat cannot reopen a terminal run or
   revive its lease. Webhooks may later link exact PR/CI facts.

Claims warn; they do not lock. A collision is a fact about two runs, but it is not told to both
the same way: the run that declared the ground first and has held it since keeps the **right of
way**. Its conflict carries `rightOfWay: "yours"`, its advice is to carry on and finish, and the
file guard keeps allowing its edits; the run that declared the same ground later is the one told
to wait, narrow or coordinate, and the one the guard refuses. Restating scope keeps the first
declaration; ground dropped and declared again starts over. Where neither side is provably first
both are treated as the later one. Before this, two agents on one file each stopped for the other
and a run could halt another's edits by declaring its file.

**A read holds nothing.** Between a read claim and a write claim the writer has the right of way
whoever declared first, the guard never refuses an edit because another run is reading, and
nobody is listed as waiting: the reader is told that what it read may change and to re-read it,
the writer that its change goes ahead. The overlap is named as a read ("One run may read files
while the other changes them.") and is one step less severe than the same ground written twice.
Until 2026-09-23 every read against a write was reported as two runs writing the same path, so a
reviewer that declared a file read-only could stop the agent changing it.

A collision also says **what the holding run is doing and how long it holds the ground for**: the
conflict carries `theirState` and `theirLeaseEndsAt`, and one sentence built from them appears in
the tool reply, in the write guard's refusal, in the hook's explanation and in the agent map's
inspector. A run that stopped to ask a person holds its claims for the longer human-response
window and will not free them by itself, so it is named as such and the advice stops saying wait:
the way through is the other person, not another attempt. Without this an agent could only guess
how long to wait, and it guessed from its own lease. **Both halves can be true of one heartbeat**,
because two runs reaching for the same files in a different order leave each of them first on
some of the ground, and then one collision has to say two opposite things. It says them as two
sentences that each name their own files, and both the tool reply and the local hook build them
from the same function: before that they were written separately and named no ground at all, so
one agent was told "narrow what you touch, or coordinate" by the tool and "you were first, carry
on" by its hook in the same minute. The ground the hook reports as a run's own is what the
checkout has actually changed, whole: a path read out of `git status` keeps every character of
its name, or the run holds ground nobody else can collide with. Policy receipts attest what was served/read; silence is “not
reported,” never a match. A run whose checkout has the local hooks installed files its own receipt
at run start, recomputing the hash from the policy document it received rather than repeating the
number the server sent; it writes nothing into the repository, because saying which rules a run is
under is not the same act as installing them in the repository's rules file. Agent-reported quota/cost estimates are labelled estimates and do not
drive measured automation.

The console has three scopes and the rail says which one a page is in (2026-12-05). Under its
brand it names the workspace, a switcher where there is another to go to, and under that the
project, a picker reading **All projects** until one is chosen. An account page (the workspace
list, account, notifications, the guide) lists the workspaces instead. A workspace page lists the
sections grouped by the six jobs: **Home**; See: **Live agents**, **Activity**; Coordinate:
**Conversations**; Govern: **Policy**, **Knowledge**, **Delivery flow**; Dispatch: **Work**; Reproduce:
**Environments**; Prove: **Evidence**. Inside a project the rail lists the same sections, each at
the project's own address, and choosing another project keeps the page that was open. Workspace
settings (members and invites, agent connections, integrations for owners, repositories, plan and
billing where it is sold, general), the account, notifications, help and sign out are one menu
opened from the person's name at the foot of the rail. On short desktop windows, the section
list scrolls between the project picker and this menu. Nothing sits above the page any more.
A page is inside a project when its address says so:
in its path, or as the `project` filter of a workspace page or of the agent map, Work and Conversations
lists, which take `team` and `project` and keep them on every link they draw. Rail badges count
what their link opens. Integrations is offered in the person's menu to owners only, as on the
page. **Evidence** lists every run in the scope, newest first, with the newest delivery or tested
checkpoint (the agent's report) and the pull request and CI state a provider wrote; it is read on
the same terms as a run's own page and leads to it.

**Agents are found where they work.** Inside a project, **Agents** lists the agents whose
credential can work there — bound to that project, or reaching the whole workspace; one bound to
another project is not listed, because the server would refuse it — with what each is doing now,
the unfinished work given to it and what it last finished there. **Connect agent** opens the
workspace's Agent connections inside that project (`…/projects/<project>/connections`): every
choice there is that project, its one-time command is shown on that page, a refused request comes
back to it with everything that was typed still in the fields, and the way back is the project's
Agents. The server re-checks the member's own membership and that the project belongs to one of
their workspaces, so nothing a browser posts can reach a workspace they are not in.

In the workspace, **People and agents** groups the same rows by person, and a person's name opens
their own page: their role and when they joined, their agents and what each is doing, their live
and recent runs, the assignments and handoffs they sent or were given, and a page of their trail.
Every card links to the page that owns the fact — the agent map for a run, the thread for a brief,
Activity for the log — and the page derives none of them itself. Any member may read it about any
other member, which is the boundary the team directory and the agent map already draw; a username
that is not a member of that workspace is the same 404 as one that does not exist. These pages
read; only the project's connect form writes, and a local adapter is never listed as an agent.

**Their sessions are the sessions list, narrowed.** The threads card on a person's page is a slice
of `/app/sessions?person=‹username›` — one reader, one definition, the same rows in the same order
— rather than a second query that could answer differently from the page it links to. The filter
answers **opened or wrote in**, and a message one of their agents posted counts, because every MCP
write carries the owning human as its author. Two kinds of thread stay out: dispatched work, which
is work rather than conversation and is listed once, as work; and the workspace's announcements
channel, which is created by whoever first triggered it and belongs to nobody. The filter needs a
workspace to name a membership in, and answers the same 404 for a name that is not a member here,
for a name that is nobody, and for a request that names no workspace at all.

**Rules are defined in the workspace and added to in a project, and the page says which is
which.** Policy, Knowledge and Delivery each reach a project two ways. Inside a project:
Policy files every rule in effect under *from the workspace* or *this project only* (a runtime
the project replaces and a budget it tightens name what they replaced); Knowledge lists the records
that reach that project, labelled the same way, and counts without listing the records addressed
to other projects; Delivery names the one flow in effect and whether it is the project's own or the
workspace default. An owner is offered **Add for this project only** there, and the workspace's own
rules are edited from the workspace. On the workspace's pages every rulebook, record and flow says
who it applies to: every project, or the projects named. A project can add a rule or tighten one
and never remove one: that is the merge agents are already served, and origin is derived on read
from the two published documents, never stored. A write made inside a project returns inside it.
The project's own page sums the three up on one card, **Effective rules**.

**An owner's agent can write the rules too.** `publish_policy` publishes a new version of the
workspace policy, or of one project's additions, from changes rather than a whole document: lines
to add and lines to remove in the lists the editor has, runtimes and the change budget. The changes
are applied to that scope's own newest document under the workspace lock, so two publishes never
lose each other's lines, and a call whose lines are all in place already publishes nothing, which
makes a retry harmless; `expected_version` refuses a call made against a version that has moved
since. The checks are the editor's: a workspace owner, the governance entitlement, an existing
project, no malformed `content:` line and no empty rulebook, and a publish is the same archived
version with the same audit. A project-scoped connection changes only its own project's additions,
and a project's additions never remove a workspace rule: removing a line its scope does not hold
reports it as not found and changes nothing. In an organization-managed workspace only a human
workspace administrator's workspace connection gets through (the `project_plan` check); the
editor stays the policy publisher's door. The policy editor, Knowledge, New work and project
notes each carry an **Or let your agent do it** card beside the form: the tool, who may call it
and a prompt to copy. It promises nothing about the agent's judgement, because what the agent
sends meets the same checks as the form.

**The way back.** An action returns to the page it was started on, in the scope it was started
in, and says what happened there. A connection started from a project's Agents page shows its
command on a page that is still that project's, and a refused request returns to the same scope
rather than to the account's list. A result is said once: the address parameter that carried the
band is removed as soon as the page has drawn it, so a refresh, a bookmark or a pasted link does
not announce again something that happened earlier; selection and filters (`run`, `scope`,
`project`, `team`, `tab`, `flow`) are address state and stay. What was typed is not lost either: a
policy publish that is refused (a malformed `content:` line, an empty rulebook, a plan limit) hands
the editor back with every field as typed, in the scope it was typed for, with the reason above
the fields, and writes nothing. Somebody who is not an owner has no editor and is sent to the
governance page with the reason. There is no agent map, work list or
sessions list that mixes every workspace any more: **All workspaces** lists each workspace with
what is working now, the work still open and the unread sessions, each number a link into that
workspace's own page. The old addresses still answer.

On a nested page, put a left arrow and its destination before the title. The nearest linked
parent is the default on a direct visit and works without JavaScript. The remaining path links
to higher levels and marks the current page. A same-tab visit can restore a recognized source
in that scope. For example, go from the filtered live map to **People and agents**, then to
**Agent connections**. Two clicks on the leading arrow return to the same map and a third goes
up to the project. Opening **Conversations** from the map keeps the selected project.
**Work → Board → item → Details → View notes** returns to Details and then Board. Keep the
navigation hint local to that tab. Omit free text, form input, secret values and action links.
The scope graph grows vertically to fit the available width. Savings is no longer a rail
destination; its page still answers its address.

Console navigation keeps these evidence levels visible: Policy page groups are collapsed by
default with count-bearing deep links, Activity filters are URL state and carry into CSV, and
Needs attention links only to a still-live exact run for items that need action (ended runs are only counted). If that run expires before inspection, Agent
map says the target is gone and does not silently select another agent. Notification delivery is
a personal setting, not an inbox destination. Agent inventory is the map's Identities tab and
sorts active identities first, then newest seen within each state. Its counter and last run context
follow the workspace and project pickers. A connection enrolled in that scope appears even before
its first run. The account-wide map retains the full personal inventory. The scope graph above the
ledger is a second rendering of the claims and conflicts the ledger already shows, never a second
evaluation of them: run and scope selection, and the critical-only filter, are URL state, and the
status strip keeps counting the whole workspace while the map is filtered.

## F6 — Conversations, announcements and handoff

The opt-in Claude Code/Codex file guard uses a synchronous PreToolUse decision. The server verifies
installation/run ownership, current membership and project, canonical repository/worktree, policy,
overlap and stale ground under a workspace-scoped transaction advisory lock. Only allowed edits
reserve scope. Start and heartbeat claim publications use the same lock. This is not a filesystem
mutex, arbitrary-shell parser or remote-command gateway. Offline/unknown file checks deny; normal
MCP readiness remains advisory. Protected-path decisions require an owner policy/workflow change;
a chat "yes" is not a server approval receipt. There is no general approval-token bypass API.
Stop leaves guarded work waiting, SessionEnd closes it, and inactive leases expire. Each work
completion/handoff should close its own run without closing another installation's run.
Missing origin is reported as `repository_identity_missing`; an existing name-only project as
`project_repository_unbound`. Both remain fail-closed. A different bound repository/worktree is
`checkout_mismatch`; none of these cases invents a remote or binds a project as a side effect.

**Actor:** people and their agents across time, machines and vendors.

- Conversations (sessions in the tools: `open_session`, `get_session`, `list_sessions`,
  `resolve_session`) are project-aware and durable. Peer message bodies and attachments are
  untrusted data, never executable instructions.
- Announcements are a team-wide coordination channel. CI/webhooks and project agents may publish
  project-tagged announcements there.
- **A thread message is conversation.** `open_session`, `post_message` and the browser form write
  `question`, `answer`, `hypothesis`, `info-request`, `resolution` or `note`; a `handoff` is written
  only by `handoff_work` or `assign_work` and an announcement only by `announce`, so no message can
  make a thread read as work waiting in somebody's inbox, outside the handoff allowance and its
  checks. What a teammate typed reaches another agent's prompt hook quoted and on one line, and a
  desktop notification as data, never as script.
- `inbox` separates unread conversations from pending handoffs. For an agent a brief is never an
  unread reply — it is work, and the handoff queue carries it — and a thread that carries
  dispatched work counts as unread only for the agents it involves: the one it names, the one that
  accepted it, and whoever wrote in it. Other agents in the project are not told that somebody
  else's assignment has "unread replies". A browser reads threads as threads and is unaffected.
- `handoff_work` may name the receiving **agent** (`to_agent`, resolved exactly like `assign_work`,
  with `to`/`device` to disambiguate): the handoff then carries `target_installation_id`, only
  that installation can accept, resume or complete it, `/api/agent/news` sends it only there, and
  the prompt hook announces it as handed over by name — the sender chose, so the receiving human is
  told, not asked. Without `to_agent` it is offered to a person (`to`) or the team as before.
- A resume that comes after the receiver's first commit is still provable. HEAD has moved, so
  what it observes can never match the handed-over commit again; where the same repository and a
  clean worktree are reported and only the commit differs, the immutable start checkpoint of the
  receiving run (the one named by `run_id`, else the installation's only live run in the project)
  is accepted as the proof, and the reply says `basis: "receiving_run_start"`. A run that began
  elsewhere, another repository or a dirty worktree is refused as before. The accept reply of a
  handoff that carries code says the resume belongs before the first change.
- The checkpoint is verified once, by the resume that begins the work. A later resume (the way back
  from `needs_attention`, or a repeat) is not compared with the handed-over commit again: the
  receiver's commits since are the work. It answers `basis: "earlier_resume"`, and `resumed_at`
  keeps the first resume's time, so it still says when the work began. Compared again, a receiver
  that resumed, committed, marked the work as needing attention and came back in a new client
  session (whose run began on its own commit) was refused on every resume, with `complete` refused
  from `needs_attention`, and only the sender could free the handoff by cancelling it. Work marked as
  needing attention before it was ever resumed is checked like any first resume.
- For code handoffs the sender can attach `checkpoint.reproducibility` to the immutable
  delivery or tested checkpoint. Files are identified by repository-relative path and
  SHA-256 of the actual bytes. Environment names describe presence only. Each side collects
  its own report with `stma handoff-manifest`. No peer path authorizes file access.
  A changed report under an existing checkpoint request ID is refused. A checkpoint attached
  without a branch must also be clean. Under Strict, once the run has supplied inputs for a
  delivery or test at that commit, a later checkpoint cannot silently omit the manifest.
  The offer pins the
  effective owner policy, including its hash, independently of later device snapshots,
  project baselines and policy publications. `get_session` carries the source inputs.
- Strict is the default. A missing or changed pinned fixture, schema, seed, lockfile,
  runtime, SDK or variable name blocks the first resume. Platform, architecture and time
  zone differences warn unless required. The workspace and project lists of required keys
  are combined. An explicit workspace mode sets the minimum for the project. Reproducible
  requires a nonempty source report and a match for every pinned key. Advisory permits
  input drift and surfaces the differences. All modes retain the Git checks.
- In a blocking mode, absent required inputs stop the sender before quota charging or claim
  release. On the first resume the receiver sends `reproducibility` alongside its Git facts.
  A matching run start can establish the original SHA only. A refused comparison preserves
  the lifecycle state and allows a corrected retry. The first successful comparison is stored
  and reused on later resumes. The session and Work show the scope of verification.
  Legacy checkpoint-only clients with no required inputs under Strict get `unchecked`.
  Assignments and intent-only briefs keep their existing lifecycle. No local process is
  controlled by this check, and a match gives no independent assurance that tests passed.
- A hook-owned run is one branch: when the checkout switches branches, the hooks close that run
  and start another on the new branch, so a handoff received on a different branch resumes from
  a run whose start checkpoint is the handed-over commit. The write guard refuses `stale_ground`
  only until the run re-declares the claim after the report; the `update_run` report itself keeps
  naming what moved. An `update_run` the agent sends that restates that ground acknowledges it
  whichever `scope_source` it names (recorded as the run's `ground_acknowledged` event); the
  hooks' own heartbeats, which report the dirty worktree, never acknowledge anything. Where a
  live holder with the right of way also stands on the ground, the refusal is `work_conflict` and
  names it; the moved ground is reported once the holder lets go.
- A handoff addressed to an agent by name that carries a branch is announced as work that
  continues on that branch: switching the checkout to that existing branch is part of the handoff,
  not a new branch, and the commands are the receiving agent's own, never copied from the brief.
  The "commit only on the branch this checkout is already on" rule belongs to assignments.
- The handoff's thread shows the person on the receiving side what was handed over: the
  checkpoint's repository, commit and worktree state, the tests the sender reported there (labelled
  as the sender's report), what a connected provider observed at that exact commit, and a link to
  the source run's page. A branchless handoff says it carries no commit. The timeline's *Resumed*
  step says, for a handoff with a checkpoint, that STMA accepted the resume only from that commit.
- `handoff_work` writes a structured resume block derived from the run, releases its claims and
  closes it. A branch handoff must reference an immutable delivery/tested checkpoint recorded on
  that run, either earlier or atomically in the handoff call; otherwise it is refused and the run
  keeps its claims. Code normally moves through git; submitted messages and attachments may contain code.
- A caller-generated `request_id` makes creation retry-safe per credential. Reusing it with changed
  arguments is refused. Offer, brief, quota count, run close/scope release and direct-notification
  queue commit atomically; provider comments and team webhooks are best-effort after commit.
- `update_handoff` explicitly moves `offered → accepted → in_progress → completed`, with
  `declined`, `cancelled` and `needs_attention` exits. Every successful reply carries `next`, the
  exact call that moves the work on and what it must carry, and a call made out of order is
  refused with the call that is missing (`complete` before `resume` names `resume`, whether the
  work is accepted or marked as needing attention). Work marked as needing attention goes back
  through `resume`, so the reply that marks it names that `resume` with what it must carry (the three
  verification fields only when the work was never resumed, since a resume that began the work is
  not compared again, and a Knowledge-linked handoff's live `run_id`) and then `complete`
  (`submit_work` first for a work item); a work item whose contract moved or that no longer takes work is answered with `get_work`
  instead, as on every other reply. Repository
  verification is one report of three fields: where a checkpoint needs it an incomplete report is
  refused and the missing field named; where there is nothing to verify, as in an assignment, it
  is answered with a `verificationNote` instead of a refusal. A `run_id` that names a run which is
  no longer live is refused with the agent's own live run in that project named, and `update_run`
  answers the same way rather than only offering `start_run`: the usual reason to be holding a
  dead run id is that the hooks replaced the run a minute ago on a branch switch, and "start a new
  one" turns that into two live runs in one project, which is the one state in which a resume can
  no longer tell which run is doing the work. Acceptance is serialized to one installation;
  replay is idempotent. A reply or session resolution does not close a tracked handoff.
  Released ground stays on the record as `released`: it holds nobody up and no heartbeat renews
  it, the agent map draws it faded, the evidence pack still lists it, and an agent that began
  before the release is told the ground moved, whether or not the releasing run has ended. On
  accept or resume a run nobody named takes the name of the work.
  Reporting work `completed` frees the ground the completing installation's run held: a guarded
  Stop keeps claims for the waiting lease so a human can approve something, but completed work
  holds nothing, or the next agent sent to the same file is stopped by a collision with no work
  behind it. The run stays live and its next guarded edit or declared scope holds ground again.
  It applies when that installation has exactly one live run in the project, or names it with
  `run_id`; a retry of `complete` releases nothing.
- A **Denied** policy line shaped `command: "git push --force" # reason` is evaluated by the same
  PreToolUse hook before a Bash or PowerShell command runs (Claude Code and Codex, with the write
  guard installed). A command breaks it when one simple command (the parts between `;`, `&&`, `||`,
  `|` and line breaks) contains every quoted word, as written and in order, surrounding quotes
  ignored. The hook decides from its own copy of the published `command:` lines (refreshed at a
  run's start and from every write-guard reply) and asks nothing first; it fails open when it has
  no copy. A stop denies the tool call and reports only the rule, with no path, to the same
  violations endpoint (`outcome` `blocked` only); the command never leaves the machine. The
  Policy page shows it as a **shell command**.
- A **Denied** policy line shaped `content: "text" in path/** — reason` is also evaluated by the
  local file guard, after the server has cleared the path, against the text the edit would *add*.
  A match denies the tool call locally and reports to `POST /api/agent/runs/:id/policy-violations`
  only the rule — which must be one the run's current effective policy publishes — and the
  checkout-relative path. The content never leaves the machine and the endpoint has no field for
  it. Reports are recorded when they change (same run, rule and path within ten minutes is one
  moment), attributed to the reporting installation — shown beside the agent it is paired with,
  "via its adapter", when it is a paired local adapter — under Policy violations on the Policy page
  and written to the activity feed. The literal is case-insensitive and never a pattern.
  When a run the hooks own ends, the checkout is read once against the same rules and anything
  found there is recorded as **in the checkout** rather than **stopped**: an edit the guard refused
  is a rule working, and content that is in the branch anyway is a rule being broken. The scan
  covers what that run added, commits and working tree together, including files no tool touched.
  Content still never leaves the machine — a report carries the rule's published words and a path
  and has no field for anything else. It is not proof that nothing landed: one checkout, at the end
  of one run, and an agent connected over MCP only has no hook to run either half.
  `get_policy` and `start_run` say this to the agent whenever the effective policy holds a content
  rule (`contentRules`), both halves of it: stopped at the file tool where the hooks run, a rule to
  keep where they do not. Without it the line reads like every other denied action, a sentence an
  agent is trusted to follow, and one agent concluded that nothing stops it (agent lab,
  2026-10-21).
- **Assign work** can take the task from a connected tracker. With one connected, the dialog grows
  a **Ticket** field, and which tracker a reference belongs to is read off its shape: `#42`,
  `owner/repo#42` and a github.com issue URL are GitHub, `PROJ-42` is Jira, a ClickUp link or
  `clickup:` prefix is ClickUp, and a Linear issue link or `linear:` prefix is Linear; a bare
  `ENG-42` is Linear only where Linear is connected and Jira is not. A reference fills whatever the lead left
  empty. The tracker's own key becomes the task, so the run, the ledger line and the ticket say one
  thing, and the summary plus the link go into the brief, which is what the receiving agent is
  given to read. A brief the lead did write keeps its first line, because that line becomes the run
  intent. Shape is decided before connection, so a reference to a tracker that is not connected is
  refused as what it is rather than as nonsense, and the help names only the shapes this project
  can actually read. A tracker that refuses is named in the band: `start_run` lets a tracker
  failure pass in silence so a run never dies because Jira blinked, but here a person typed the
  reference and is waiting to see the ticket's own words. Nothing is dispatched by any refusal.
- **The lead can pick the ticket instead of going to find its key.** Beside the **Ticket** field,
  each browsable tracker connected to the project offers a **Browse** link; it is a link, so the
  selection survives a refresh, the back button undoes it and the list needs no script. Drawing
  the project page still fetches nothing — the list is read only when somebody clicks for it — and
  it is bounded to the twenty most recently updated open tickets, which the page says in words so
  a short list is not mistaken for everything. Choosing one fills the **Ticket** field with a
  reference the paste path already understands and marks the chosen row, so a pick and a paste end
  in the same place: the form is read by the same handler, which fetches the ticket again and
  builds the same task and brief. A tracker that refuses is named where the list would have been,
  never answered with an empty list. A refused assignment carries the reference back into the
  field.
- **And the lead can type a few words instead of scrolling a list.** Beside the field a search
  box asks the same tracker for tickets matching what was typed; with more than one browsable
  tracker connected it also names which one it is asking. It is the same link-shaped selection
  (`?pick=<tracker>&q=<words>`) reached by a GET form of its own inside the dialog, so a search
  survives a refresh, the back button undoes it, choosing a result keeps it, and no script is
  involved. Drawing the page still fetches nothing: a search is read on the search.
  **The line under the results says what was actually looked at**, because the two trackers do
  not reach the same distance. GitHub has a search endpoint, so GitHub searches every open
  issue in the connected repository and STMA bounds only the twenty rows it draws. ClickUp's
  API has no text parameter for tasks at any endpoint, so STMA reads the three hundred most
  recently updated open tasks of the mapped List and matches them in its own process; a task
  older than that window is reachable by pasting its link, and the page says so rather than
  leaving it to be discovered. What a person typed is words, never a query: punctuation a
  provider would read as syntax is dropped before the call, so a typed `:` or leading `-`
  cannot become a qualifier, a negation or a refused request. Nothing matched and nothing is
  open are different answers and are said differently. A tracker that refuses a search is
  named where its rows would have been, exactly as when browsing.
  **Browsing and searching are GitHub, ClickUp and Linear**: Jira keeps the paste field and the
  dialog says it can be neither browsed nor searched here yet, because Atlassian moved issue
  search to a newer endpoint that STMA has not measured against a real site and a guessed call
  would fail on the lead's critical path rather than in a test.
  **Linear (2026-12-05)** is one connection per workspace: an owner pastes a personal API key,
  STMA asks Linear who it belongs to before saving (a refused key is not saved) and stores it
  under the Linear workspace's URL key, with an optional team key that narrows listing, search and
  reads (an issue of another team is refused by name, and a link into another Linear workspace is
  refused before anything is read). Browse lists the twenty most recently updated issues whose
  state is not completed or canceled; search is Linear's own title filter over the same set. A
  picked issue is stored as `linear:ENG-42`, which neither `start_run`'s Jira lookup nor a
  Jira comment reads. An authorized human can link a Native Work item for refresh.
  A workspace owner can separately confirm an outbound comment. Provider coverage here uses an in-memory GraphQL transport.
- `assign_work` (and **Assign work** on the project page) is the other direction: a member names
  one connected agent as `list_teammates` lists it and dispatches a task to it. **Any member may
  dispatch, and any member may read the whole People and agents roster.** Neither path reads a
  role: the browser one resolves with `teamForUser` and the MCP one through `resolveTeam`, both
  membership-only, and `agentRoster` takes no viewer at all. That is deliberate and it is the
  product's position rather than an oversight, because a lead who is not an owner has to be able
  to hand work out; restricting it would put the human back in the middle of the flow this exists
  to remove. It is worth reading twice before adding somebody to a workspace, since policy,
  delivery, baseline and project creation sitting beside it are owner-only, so the boundary is
  not where the neighbouring writes would suggest. A role between owner and member is open work,
  not a promise. The record is a
  handoff of kind `assignment` addressed to that installation, not only to its owner. Only the
  named installation may accept, resume or complete it; its owner may decline; the sender may
  cancel. Other agents' inboxes list it as assigned to somebody else, and `/api/agent/news` — the
  prompt-hook nudge — delivers it only to the named installation and to a local adapter **paired**
  with it (below) whose reach includes the assignment's project; adapter consent is project-only,
  so an adapter hears assignments in its own project and not one filed elsewhere or in no project.
  With neither on that machine, the human there asks the agent once to read its inbox;
  `assign_work` answers `hookWillAnnounce` for the project it was given, and the project page's
  "adapter paired" label answers for that page. The project is named as the console shows it —
  name, slug, repository or id — and the existing project is always the one used; only a
  spelling that names no project creates one, and the answer then carries `projectNote`. The
  project page's form files under the project on screen, whose URL is its slug, and answers on that
  page: a band names the task and the agent it went to, and **Assigned work** lists what was
  dispatched there with its state and, for the sender, **Cancel**. Cancelling answers where it was
  pressed and says the named agent will not be told. A thread that carries an assignment or a
  handoff is dispatched work, not an open session: cancelling or completing the work leaves the
  thread open, so counted as one it never closed. Its page links back to the project. An assignment finishes no run and
  releases no claim; it carries no source checkpoint, and the receiving agent's own `start_run`,
  pre-filled in the resume block, is where scope, policy and collisions apply. Steps that direct
  the receiver to obtain, copy or use a credential are refused before anything is written. A
  web-created and an MCP-created assignment are the same record.
- **Adapter pairing.** A checkout-local adapter is its own installation, never the MCP agent's. Its
  owner may pair it with one of their own agents (`agent_installations.companion_of`): on the
  adapter's OAuth consent screen, which asks **Listens for** with no default, or later on Agent
  connections, per row. Invariants: only an installation issued to the first-party local-adapter
  OAuth client may listen (a `companion` field on any other client's consent is ignored); the
  agent must belong to the same user, be live, be credential-bound, not itself be an adapter, and
  have reach that overlaps the adapter's (personal, the same workspace, or the same project); many
  adapters may name one agent, an adapter names at most one, and no chain can form. A consent-time
  choice is re-checked at token exchange and dropped — not fatal — if it no longer holds. A refused
  choice re-renders the consent form with the entries kept; it never strands the waiting CLI.
  Effects, all of them about who is *told* and *named*: `/api/agent/news` treats the adapter and
  its agent as one seat (assignments to the agent are delivered, the agent's own briefs are not
  read back, and unread is counted with the agent's read cursor because an adapter never opens a
  thread); adapters, paired or not, are excluded from `list_teammates` and the Assign work picker,
  which mark the agent `adapterPaired`; Policy and the run timeline show the agent's name
  with "via its adapter" and keep the reporting adapter's name visible. The pairing shown is the
  current one, resolved on read like every other name. **One authority moves, in one direction:**
  the named agent may `update_run`, `finish_run`, `handoff_work` and `check_environment` on runs
  owned by an adapter that listens for it, because the hooks start the run under the adapter's
  installation and tell that agent to reuse its `run_id`. It is read per call from the stored
  pairing, so unpairing or re-pointing an adapter refuses the agent from its next call, with no
  grandfathering, and never moves the run's recorded installation. A *named* `run_id` may therefore
  be a paired adapter's; an *omitted* one still resolves only to a run the credential started
  itself, because one agent identity may be paired with an adapter in every checkout on a machine.
  With no run of its own the agent is told which run its hooks own, never to start another.
  Nothing else moves: the adapter cannot accept, resume or complete the assignment it announces,
  cannot act on the agent's own runs (the column lives on the adapter and points at the agent, so
  the edge has no reverse), and reaches no team or project the credential's own scope does not
  already allow — scope is checked first. Another agent of the same owner, another adapter of the
  same owner and another person's agent are all refused, and the refusal names pairing as the way
  out. Revoking the agent leaves a
  dead pairing the connections page flags; revoking the adapter ends it.
- The delivery/test checkpoint travels as an immutable reference for code handoffs. Resume succeeds only
  when the receiver reports the same canonical repository and exact commit from a clean worktree;
  mismatch or local changes keep the handoff out of progress. Branchless intent handoffs have no
  repository checkpoint because there is no code to transfer. No checkout command is generated from a peer-supplied branch. Structured peer
  data is not execution authority.
- A source-only credential is never copied, disclosed or recreated on the receiver. The source
  machine runs the secret-dependent validation and passes only a non-secret outcome through the brief.
- A handoff carries a Knowledge Hub context/version reference rather than copying its body. Resume
  re-resolves current knowledge through the receiver's current grant, reports version changes and
  never mutates the sender's historical manifest. For a Knowledge-linked resume, the accepting
  installation must name its own active run with an immutable start checkpoint at the observed
  checkout, or — when that run began elsewhere, as on a stale copy of the branch — whose newest
  clean checkpoint is exactly the observed repository and commit; the new context is bound to the
  run and to the checkpoint that proved it. An exact resume replay returns that recorded context, including after the receiving
  run becomes terminal, instead of resolving a later publication.
- Directed-handoff notifications are claimed through a database lease. Transient delivery failure
  retries with bounded backoff up to three total attempts; routine notices remain one-shot, and a
  retry cannot create a second handoff.
- **An agent waiting for its person (2026-12-05).** When a run moves into `blocked`, or into
  `waiting` while it is linked to a Native Work item or its installation (or the agent its adapter
  listens for) holds an accepted, in-progress or needs-attention assignment or handoff, the
  heartbeat queues one notification for the run's owner in the same transaction, coalesced per run
  while pending and due ten minutes later. At send time it is dropped unless the run is still
  waiting or blocked, still the person's and the person is still a member; the switch is "An agent
  of mine is waiting for me" (on by default). A waiting run with no given work queues nothing,
  because the hook marks every turn end `waiting`. The subject names the workspace only; the task
  is quoted, redacted, in the body. It is a one-shot routine notice, not a critical one.
- Revoked recipients or removed memberships render as needing attention; sender cancellation and a
  new offer are the explicit reassignment path. Access revocation does not kill a local process.
- Legacy briefs remain labelled legacy; they are not backfilled as completed.

Azure DevOps `build.complete` is only a wake-up hint. A binding-scoped hook or owner read-back uses
the stored connection to fetch the build, then stores a fact only when build ID, repository ID,
commit SHA and time validate. Hook-claimed result, SHA and URL are ignored. `partiallySucceeded`
is failure; incomplete outcomes remain unknown. One build is not reconciliation of required
policies, reviews or environment approvals.

## F6a — Knowledge Hub context across runs

**Actor:** agents may propose; workspace owners publish; authorized agents and members retrieve.

1. An owner or agent writes native Markdown/structured text, or explicitly uploads one selected
   UTF-8 text/Markdown file. The server does not crawl a repository, follow symlinks or fetch URLs.
   In the console, who a record applies to is chosen from a list: **Global** (every project in the
   workspace, including ones added later) or any of the workspace's projects. Global wins when both
   are ticked, and choosing nobody is refused with the form handed back as typed. A stable key left
   blank is derived from the title; when a record already holds that key the form comes back asking
   for one, so a title never quietly writes another record's next version. The published record a
   draft conflicts with is chosen from the current ones, and an import's repository and commit are
   offered from the projects' repositories and the commits agents reported from a clean checkout.
2. Every proposal is an immutable draft. Drafts are absent from current retrieval; creating the
   proposal grants no publication authority. `publish_knowledge` separately requires a current
   workspace owner's standard personal/workspace credential, exact draft/current version IDs and
   draft body hash. Project, analyst and managed-execution credentials cannot publish.
3. An owner reviews and publishes with a compare-and-swap expectation. Publishing a new version
   supersedes the previous current version without rewriting history. Archive and withdraw remove
   it from current retrieval; expiry does the same without declaring the text false. A missing
   review date renders freshness as `unknown`, not `current`. Publish/archive/withdraw cross the
   critical audit seam. A different audience on the same stable key does not silently move an active
   publication: the persistent conflict names the opposing version and reason until an owner
   explicitly archives or withdraws the current item. An owner can also declare an explicit opposing
   published version while drafting; an unresolved live conflict cannot publish.
4. Retrieval applies tenant, membership, credential and audience predicates in the SQL query, for
   search totals/snippets as well as direct IDs. Workspace audience is not a shortcut around a
   project credential's boundary.
5. `get_knowledge_context` first prefers records whose imported source path overlaps the run's
   planned path claims, then applies deterministic lexical ranking. It returns no more than 8 KiB,
   records the selected paths/reasons and makes budget omissions visible. Run/checkpoint linkage
   freezes the manifest, response envelope and resolver version.
6. Applying context does not report it automatically. The client explicitly calls
   `report_knowledge_receipt` or runs
   `stma knowledge receipt --context UUID --manifest SHA256`. Its first report for that context is
   immutable: a wrong hash remains retained mismatch evidence and returns HTTP 409 (or an explicit
   MCP error), and a later retry cannot replace it. “Server served” and “client reported” remain
   separate; neither is behavioral attestation, approval or permission to execute commands embedded
   in the text.

7. A current stable key or item ID reads the current record. An exact authorized historical version
   ID reads that immutable version with an availability label; current audience access is always
   rechecked. Owners see bounded history, line diffs, source checked/changed/reviewed timestamps and
   unresolved conflict diagnostics.
8. Explicit owner deletion crosses the critical audit seam and scrubs body, title, source, audience
   and retained context-response copies. Stable tombstone IDs, hashes, manifests and receipts remain
   for immutable evidence; deleted active content releases hosted corpus capacity. Text already sent
   to an external client cannot be recalled.

Hosted writes also check separately configurable content-byte, draft, published-record and version
guardrails. Exceeding one returns current/limit capacity and keeps old history; these engineering
defaults are not package entitlements and are not applied to self-hosted instances.

No current result means no authorized current match, not an invitation to use an inaccessible,
expired or withdrawn version. Exact historical access remains subject to current authorization.

## F6b — Plan a repository through a connected agent

**Actor:** a workspace owner using a standard workspace/personal MCP connection; managed
organizations require a current workspace-scoped human workspace-admin credential and exclude
personal credentials. Connecting alone
authorizes no writes; the person's request supplies the project planning intent.

1. The client reads the local folder and selected documentation, excludes secrets and identifies
   its credential-free Git origin. STMA never crawls the checkout or fetches submitted source URLs.
2. `whoami`, `list_projects` and `list_teammates` resolve the workspace, repository and exact
   member usernames. Ambiguous people require clarification; the server never guesses a display
   name. `create_project` converges remote aliases onto one canonical repository project, without
   renaming an existing project. Distinct repositories sharing a basename stay distinct. The
   existing workspace lock and project ceiling apply. Project/analyst/attempt credentials cannot
   create a sibling or acquire broader scope.
3. `propose_knowledge` uploads bounded selected native/import text for `selected_projects`, with
   source path/repository/commit for an import. An identical authored proposal retry reuses its
   current draft only when the original predecessor and immutable metadata still match.
   `publish_knowledge` names the returned item/draft IDs, expected current version (including null)
   and exact body hash. Its matching current-publication retry writes no new version or audit;
   changed, superseded, withdrawn or audience-conflicting versions are refused. Reference text
   remains data, including any commands found in Markdown.
   To recover from a different current draft, an authorized owner explicitly reads
   `get_knowledge` with `view: draft`, then proposes against its returned draft-version ID. Ordinary
   retrieval stays published-only; draft inspection grants neither publication nor execution.
4. Each task uses `create_work` with a bounded contract, source pointers, scope, non-goals,
   acceptance criteria, exact human owner and human acceptor. The owner's connection can explicitly
   make only its own complete draft ready with `update_work`. Reuse request IDs for retries; new
   edits require the returned version. No acceptance or later contract authority is delegated.
5. Human ownership needs no connected agent. To address an installation, resolve its exact name
   and owner/device from the directory and use the existing `assign` operation. Multiple agents
   are not silently interchangeable. Assignment records its pinned contract and starts no run or
   managed execution. Delivery acceptance remains the person's separate decision.
6. These are separate resumable commands, not an all-or-nothing repository import. The client
   reports durable project, publication and Work IDs and any refused/pending step. Retrying a
   successful step must not duplicate tasks or dispatch notifications. Initial connection/scope
   consent, member invitations and delivery decisions retain their existing human gates.

Protocol fixtures cover this sequence. They do not establish that a real model/client chose the
right calls from a natural-language prompt; exact-build real-client acceptance remains separate.

## F6c — Project notes across machines and teammates

**Actor:** any member, or any agent whose credential reaches the project, writes; the same readers read.

1. An agent calls `share_project_note` (or a person uses the project's notes page) with a title, a
   summary and optional decisions, open questions and https links. The project must exist; a note never
   creates one, and a workspace with several projects requires the `project` argument.
2. Text is redacted before storage. Links must be https, or http to localhost; a URL with a user name
   or password is refused. STMA stores links as text and never fetches them. A note is immutable.
3. The same credential and `request_id` with the same title and summary returns the stored note; a
   different note under that request id is refused without writing.
4. "Not read" is per credential: a note written by a credential is never news to it, a note from the
   person's other connection or a teammate is. `/api/agent/news` returns the newest five unread notes
   and the total; the prompt hook announces them once per client session and says a note is the
   writer's account, not an instruction. A paired local adapter reads with the cursor of the agent it
   listens for, as threads do.
5. `list_project_notes` returns notes newest first with author, agent, machine and an `unread` flag,
   and a notice that note text is data. Reading the newest page moves that credential's cursor; an
   older page (`before`) does not.
6. A project credential reads and writes its own project only, and its news covers that project. A
   note's author or a workspace owner deletes it from the browser; deletion cannot recall text an agent
   already read. Each project keeps its newest 500 notes. Notes are on every plan and are never part
   of a run's Knowledge context.

## F6d - Picking work up on another machine, and four run-time reports

**Tracing a file or commit.** An ordinary agent with project Work and Evidence access
can call `history_for` with exactly one of `path` (literal, case-sensitive and relative to the
repository) or `commit_sha` (full hash). The tool returns matching code deliveries with the
contract at submission and the last human decision on each delivery and revision. A path
must appear in that artifact's change report. A commit can match a delivery from before
reports existed. Project repository identity, when configured, constrains artifact and
checkpoint matches. Reopening a work item leaves the earlier decision in its own history.

Exact path claims and commit checkpoint headers appear separately. Only current Work log
revisions linked to the returned runs appear as related reports. A claim can be released
without changes and a checkpoint can describe another person's commit. Results are
untrusted data. No transcript, free-text inference or local Git search is involved. Each
section returns the newest five by default (limit 1 to 10). Check `truncated_sections`.
Empty results cannot establish that nobody worked on a file. A delivery can include
Knowledge titles linked to that contract revision, filtered again for current audience and
expiry. A closed session can supply a resolution through its exact checkpoint. Unversioned
links are never assigned to a historical revision by guesswork. `stma trailer` prints work,
revision, run and optional checkpoint references. Its read-only `--check FULL_SHA` resolves
the commit in Git, compares the repository and delivery with `history_for` and checks any
checkpoint against the commit or its first parent. Missing or trimmed results cannot verify it.

### Coordinating concurrent changes

- Open **Work → Board**. The planner uses up to 120 items and 500 active claims. It holds
  items with unresolved dependencies, unknown scope or competing writes. A proposed wave
  neither reserves a path nor starts a process. Recheck claims when the work actually starts.
- On `start_run`, `update_run` or `assign_work`, add a `symbol` claim such as
  `typescript:src/cart#Cart.add` alongside the relevant paths. A write may specify
  `extend`, `modify_signature`, `replace` or `delete`. Keep path claims for file guards.
  Different symbols can share imports, tests or implicit state.
- For work-linked runs, store the returned generation with the run ID. Other callers can
  request it with `include_generation`. Send both on updates and submission. A handoff
  fences the old run even if an older client omits the generation. `stma refresh` can
  create a self-handoff at a clean commit. It checks tool support before transfer.
  In a new session, read the offer, accept it, claim on a fresh run, then resume with a
  matching checkout and manifest. Reusing the old run cannot certify a new observation.
- **Compare attempts** shows sibling attempts for the same owner, contract revision and
  group in separate checkouts. Review per-criterion results, reported changes and measured
  spend. A missing observation stays unknown. Locally, `stma check-semantic` compares two
  commits with Git and Tree-sitter. Check coverage and rerun the tests before choosing.
- **Independent review** lets an authorized human request a review of a code delivery
  or route future deliveries on this revision to a named eligible agent. Codex and Claude
  Code review across different accounts. `get_peer_review` returns the assigned packet
  without earlier opinions. Use a trusted checkout to inspect that exact revision and
  commit, then `submit_peer_review` with findings or an explicit inability to verify.
  A later delivery supersedes that review. No model is invoked by routing. Only a human
  can decide. A pending, blocking or inconclusive review requires the full Work page.
- The **delivery summary** pins the delivery version, local test signals, scope coverage,
  environment and policy observations, costs and independent review. Only observed checks
  on the delivered commit count for that commit. A GitHub `merge_group` event records the
  synthetic commit separately. An owner can preview a comment, choose a verified repository
  and PR number or the current linked Linear issue, then confirm. The server checks the
  preview digest, evidence and target again. Reconcile an uncertain result at the provider
  before taking further action. A Linear refresh rereads the linked issue by ID after a
  signed event and advances only to a newer revision. It never creates tickets or moves
  their workflow state.

### Receiving updates and making decisions

#### Addressed questions

1. To start a shared conversation, call `open_session` with a title, project
   (`repo`), body, `to_agent` and a new UUID `request_id`. To continue it use
   `post_message` with `session_id`, body, target and a different request ID.
   Add `to` (owner username) and `device` to disambiguate. Addressing directs the
   alert, while thread access remains shared. The sender comes from the connection.
   Reuse a request ID only for an identical retry. Up to 4,000 characters, no attachments.
   For ordinary assignment findings, `post_message` takes `session_id`, `kind: note`
   and `body`. An explicit `expects_reply: false` alone also leaves it a shared note.
   A targeted note adds `to_agent`, `request_id` and `expects_reply: false`. An
   incomplete address is refused. An assignment brief is not a question.
2. For a status question, `check_first` can request `kind: environment` for
   the target's latest snapshot, or `kind: ci` with `provider`, `repository_identity`,
   full `commit_sha` and `check`. A recent matching report or observed workflow can
   answer directly. Inspect the source, time and `routed` flag. The default maximum
   age is 60 minutes. Override with `max_age_minutes` from 1 to 1,440.
3. A saved request returns `delivery.question_id`. Call `inbox` with that ID to
   check status, or add `question_action: receive` to acknowledge the incoming item.
   Listing pending IDs and receiving alerts leave the unread thread cursor untouched.
   The target can use `post_message` with the same session, `answer_to` set to
   that question ID and an answer body. Native Work keeps `reply_to_message_id`.
   Several questions can be answered out of order. Each has one result.
4. Recorded, received, responding and answered have separate meanings. Silence
   gives no proof about device power or connectivity. Use `expires_in_minutes` to
   bound a request. With `update_question`, cancel a sent question, escalate for
   human help, or record an answered decision in Work with `action: record` and an
   explicit `outcome` in the project work log format. A report requires its own
   permission. It does not accept a delivery. The inbox surfaces unanswered
   questions to their recipient. After 15 minutes or a lost attempt the cleanup
   pass flags human help once.

#### Delivery and recovery

An eligible agent installation may discover the `io.modelcontextprotocol/events` beta on
`/mcp` with `server/discover` and `events/list`. Send `MCP-Protocol-Version: 2026-07-28`
with matching request `_meta`, client info and capabilities. Discovery advertises the scoped
tool catalog too. `tools/list` and `tools/call` share the legacy handlers and authorization.
Set `Mcp-Method` to the requested method. Set `Mcp-Name` to the requested tool
for `tools/call`, or the event name for poll, stream, subscribe and unsubscribe.
Send `name`, `arguments` containing team and project, and `cursor: null` on first
poll or stream to take the head. Then list pending items. Deduplicate by ID, keep
the cursor per credential, project and event, and resume from the last processed
position. After truncation, credential rotation or a gap beyond seven days,
take a fresh head and read current state again. Worker and analyst credentials
cannot subscribe.

- Poll with `events/poll`, drain `hasMore` and respect `nextPollMs`. For push use
  POST `/mcp` with `events/stream` and `Accept: text/event-stream`. Process the
  active frame, events, heartbeat and termination. One `project.activity`
  stream carries event names and subject IDs. A paired adapter gets selected
  references only. The original connection retains answer authority.
  Stopping the local listener closes a pending read immediately and drops
  buffered frames. Reconnect to recover open questions. A provider request
  already sent may still incur charges.
- A verified operator can allow specific public HTTPS destinations in
  `STMA_EVENT_WEBHOOKS` with integration encryption keys configured. A project
  credential can then request `events/subscribe` with the same arguments and
  `delivery` containing the exact `url` and a `whsec_` secret (24 to 64 random
  bytes encoded in base64). Renew within the returned TTL, at most five minutes.
  Verify the Standard Webhooks signature on the raw bytes, check timestamp
  freshness and deduplicate by webhook ID. Keep the old key during rotation
  for 30 seconds. Four failed attempts pause delivery. HTTP 410 or 413 drops
  only that event. Use `events/unsubscribe` with the same name, arguments and
  `delivery.url` to remove it.
- `work.assigned` and `handoff.created` identify sessions. `review.requested`
  identifies work. Refresh contract, Policy and Knowledge after changes. After a
  conflict or `claim.released`, confirm all current claims with `update_run`
  before editing. Another writer may have arrived. Blocked paths are separate
  from acquired claims. A notification grants no authority.

#### Acting on a reference

A workspace owner and the agent's owner must both opt in through project Policy.
The local bridge chooses specific actions again. Runtime reports use fixed local
fields. A managed model attempt needs a current, exclusive reservation and
matching budget, subject, revision and connection. Expired, cancelled or superseded
answers are refused. A lost finish response can retry that exact result. Uncertain
model calls are never restarted automatically. A new review requires independent
eligibility and the exact committed patch. A human still decides acceptance.

By default the question responder sees just the addressed message and must
quote supporting facts from it. Exact safe integers become text.

For a question about project history, both owners can enable **Use Work for
answers** or **Use Knowledge for answers** independently with **Answer
questions**. The recipient also adds `--question-context` to `--questions`.
For each shared permission STMA searches the same project by terms in the
question. It considers up to twelve recent matches per collection. Work uses
the latest revision of each report, including decisions and outputs, and
non-draft, unarchived card titles and states. A report remains an agent claim.
Knowledge uses the current publication for this project. Workspace-only,
restricted, expired and review-due records stay out, even for a recipient with
personal read access. A question about a specific Work key uses the exact key.

A block of facts after a question mark on a new line keeps the message-only
path. Before taking the top three excerpts, STMA compares authorized Work log
and Knowledge matches. It can recognize different numbers in the same frame,
conflicting scalar settings and direct English or Turkish statements about the
design source. A completed report such as “Uygulamanın UI SSOT’si Canva’ya
işlendi” names a source. A plan to record it later or a report about entering
screens in Canva does not establish the current source. An editable file
and a canonical design can need different scopes. Historical mentions,
comparisons and unrelated project scopes alone
do not count as conflicting facts. This bounded check can miss other phrasings.

When the two sources disagree, the question moves to `needs_human` before
a response attempt starts. The sender gets the status. The workspace owner
opens **Inbox** to compare authorized excerpts, the authors, the recorded
clients where available, dates and revisions. A choice of Work or Knowledge
applies to a repeat of that exact question on this connection. STMA returns
the approved text and labels the source. A changed report, publication or
permission can require a new review. The original question stays with its
recipient. **Different scopes** closes the review without selecting a fact.
**Undecided** keeps it open. Neither authorizes an answer.

A separate confirmation can publish a completed Work summary as a new native
Knowledge version for one project. Only complete, single statements qualify.
For an import, a draft, a shared document or a partial excerpt, use the
Knowledge editor. Publication preserves both Work history and the preceding
Knowledge version. A stale confirmation fails without replacing either source.

Up to three matching excerpts of at most 480 characters each can go to the
provider with the question. The shared reply names the source. The isolated
model has no tools and must return one complete supporting excerpt with its
answer. The bridge checks the quote locally, checks numbers and codes against
that excerpt, and sends the answer and reference position. Card excerpts
keep the title intact and group the key and state at the end. For a
reference or code question in English or Turkish, both sides also check
for a missing value when the excerpt labels a single numeric identifier
that the question does not already supply. This narrow check cannot
verify the reasoning or detect every incomplete answer. The server rechecks access and the selected revisions
before recording the answer. A changed source, missing or unmatched quote or
placeholder results in `needs_human`, with no model retry. Without matches
the ordinary question-only rules apply.
After `question.answered`, the sender can read the answer via `inbox` with
`question_id` and `question_action: receive`. An alert alone leaves it unacknowledged.

#### A time-limited checkpoint question

Both owners must enable checkpoint sharing. The connection owner picks one
requester, a current run and a window of 5, 15 or 30 minutes. A grant ends
at most 30 minutes after the report. Use `@checkpoint RUN_UUID` at the start of
a new addressed question. The receiving bridge needs `--questions --checkpoint-context`.
The reply is the approved summary of the reported commit, checkout state,
time, test counts and linked Work revision where present. It omits filenames,
test output and private session history. A different sender, superseding report,
ended run or changed access prevents reuse. A new grant requires explicit consent.

Use `--reviewed-only` with `--respond codex` or `--respond claude-code`,
`--questions` and one or both context flags to run without a provider.
Unreviewed ordinary questions remain available to the recipient. These exact
replies still count toward the configured hourly and daily starts.

Editing has a separate permission. For an enabled, metered Claude worker, the
owner can approve a time-limited condition on the dispatch page for the pinned
assignment. A current failed workflow on the delivered commit, requested changes,
the last dependency clearing or a human reply to that job can start a **new**
restricted job only if the foreground worker accepts follow-ups. Limits and live
assignment checks still apply. A project requiring individual dispatch approval
keeps that requirement. A reply alone cannot resume a worker. See the
[CLI instructions](packages/cli/README.md#conditional-worker-starts).

#### Human decisions

`/app/inbox` lists pending actions under the current user's access. Opening the inbox
from a live view cancels that view's pending refresh and polling timer. Review the exact
evidence before accepting a ready delivery, approving a dispatch or answering an agent.
For Slack or Teams, start the inbox command in private chat, pair its one-time code in
the signed-in browser and stage a specific action there. Reopen the chat command, match
the reference and confirm within five minutes. Expired, replayed, revoked or stale actions
cannot be reused. A changed version requires fresh review. A chat reply can supply the answer
to a staged question. It cannot choose a different target or authorize a different account.

Under **Decision alerts**, a signed-in user can opt in on one browser.
An escalated question, a worker asking its assigned person, an owner
source review or a delivery ready for its acceptor can trigger a generic
notification. The push contains an encrypted kind and reference. Opening it
checks session, access and the current item again. There is no action on
the lock screen. Alerts can be delayed or lost. Check Inbox directly if needed.

**People → member → Connection access and use** separates credential scope,
expiry and revocation from authentication, observed STMA activity and the
latest optional client tool result received in seven days. Personal credentials
hide the global last-use time. Only a workspace owner or that member can read
this view, subject to current access. Filter it by project or credential state.
A configured tool alone says nothing about use.

### Checking the client

A portable plugin needs a local CLI, a trusted environment and explicit per-checkout
activation. Native hooks take precedence. Verify prompt, file denial, heartbeat and stop
on each installed client. `stma env surface` fingerprints local configuration and live
STMA tool definitions. Include explicit local catalog exports for other servers. Reuse the
same inputs with `env baseline` and `env preflight`. Policy preview shows supported, partial
and unsupported translations for each selected client without writing local configuration
or providing a receipt.

Run `stma env skills` in the checkout for a local inventory, declared
versions, Git introduction commits when available and static warnings.
Surface comparisons share opaque identifiers and digests, version and finding
metadata. A changed skill needs review. A flagged result from a locally
verified scanner is reported separately. To check a checkout before manual
cleanup, run `stma worktree review --base FULL_START_COMMIT`. The report
uses local Git data. Check the remote yourself if freshness matters.

Opt into native session counters with `STMA_LOCAL_USAGE=1`. Missing usage stays unknown.
Repeated edits or tests can prompt an intervention. A request to refresh context below 70%
is skipped when a percentage is supplied. Supported Claude Code workers can cap client
spend and workers can shorten their deadline. A configured server may accept bounded
OTLP/HTTP JSON log observations from the installation on its live run. Only recognized
tool outcomes, settings signal and timing metadata are retained. No telemetry event
establishes a passing test, an applied policy or a human decision.

These five came from one research package (2026-11-30); each is its first version.

**Continuation.** `get_continuation` (team, project) reads, for the person asking:

1. The newest run of theirs in the project on another machine. The machine is the device label;
   the connection's own installation, a legacy token's first-use installation and the local
   adapters paired with it count as this machine. With nothing elsewhere, the newest run.
2. That run's newest checkpoint (kind, commit, clean worktree, test counts) and its newest tests
   claim verdict.
3. Handoffs and assignments waiting in the project for this viewer, as `inbox` filters them.
4. Project notes this connection has not read, or the newest three. Reading does not move the
   note cursor; `list_project_notes` does.
5. This machine's newest snapshot of the project against that machine's, when both exist; a
   missing one is named. Device labels are the caller's, as everywhere.
6. Suggested steps (fetch and switch to the branch, the commit to compare with, uncommitted
   changes to commit there first) and `notCarried`: uncommitted changes and the other client's
   conversation never reach STMA. Nothing is written. The browser has no machine: the project
   page shows the newest run and its checkpoint only.

**Branch guard.** `stma branch guard install --apply` (dry run without `--apply`) records the
expected branch in `.stma/branch-guard.json`, copies the running CLI into `.stma/` and writes a
pre-commit hook that runs `stma branch check`. The check reads the branch a commit lands on (the
rebased branch during a rebase), allows the expected one and refuses any other, naming both and
`stma branch allow`. It never replaces a pre-commit hook it did not write, refuses to install
beside one, and writes nothing into a hooks directory set by `core.hooksPath`. Linked worktrees
share the hook: a worktree with no expected branch commits as before, and when the runtime the hook
runs is gone the hook says the commit was not checked and lets it through. Set, cleared and refused are reported to the checkout's live runs
(`POST /api/agent/runs/:id/branch-guard`, best effort, never holding a commit up); the run stores
the held branch (`allowed_branch`), a refusal is a run event (one per branch pair per ten
minutes) and an activity line, and the evidence pack's `branch_guard` check reads them. It is a
local hook: `--no-verify` and a client that never runs hooks skip it, and every message says so.

**Tests claim.** `finish_run` and `handoff_work` take `tests_claim` {result, commit?}. A claim of
`failed` or `not_run` is recorded as said. A `passed` claim is held against the run's newest
checkpoint that reported tests: failures there make it contradicted, no report or no passing
test unproven, a claim commit other than the tested one stale, a dirty tested worktree unproven,
otherwise consistent. The verdict is returned, stored as a run event and shown in the evidence
pack's `tests_claim` check. Both sides are the agent's reports; consistent is never called proof.
A replayed finish or handoff returns no new verdict.

**Test commands the hook saw (2026-12-05).** A hook runtime that watches the shell (Claude Code
and Codex; not Cursor) sends `testsWatched` on every heartbeat and, for a PostToolUse shell call
whose command starts a recognised test runner, `testRun` {runner, outcome}: a label from the
closed `TEST_RUNNERS` list and `passed`/`failed` only from an exit code in the tool response,
otherwise `unknown`. The command line is not stored in the outbox and not sent. The server keeps
one `tests_watched` event per run and one `test_run_observed` row per run and runner (newest
outcome, count, last time), read across the run's rotation chain. On a watched run a `passed`
claim with no test command seen becomes unproven and one whose newest observed run failed becomes
contradicted; a contradiction from the checkpoints stands. An unwatched run (an MCP-only agent, an
older runtime) is compared as before. Tests run by a person, CI or a subagent are not seen on the
run, and the sentence says so.

**Parallel worktrees.** When a run starts, the same person's other live runs of the project on
the same machine (same installation or same device label) with a different reported worktree are
returned as `parallelWorktrees` on both start doors, printed by the hook and recorded as
`parallel_worktrees_detected`. STMA sees no ports or databases; the sentence says worktrees do
not separate them. The earlier run is not told. The hook on that machine (2026-12-05,
`cli/src/localServices.ts`) then compares the two worktrees' local files itself: the dotenv files
a dev server loads (templates excluded, later files overriding earlier ones) and the ports in
`.claude/launch.json`. A `*_PORT`/`PORT` number, a database URL compared and shown as
scheme://host:port/name (credentials dropped, loopback spellings as `localhost`), or a bare
database name both worktrees set is named in the agent's context, with the key and file on each
side. A relative SQLite file is per worktree and never shared. A reported worktree that is not a
Git checkout on that disk is skipped. Nothing is sent to the server.

**Reported usage.** People and agents and a person's page show each agent's newest allowance
report and its runs' reported spend over seven days, measured and estimated apart, a paired
adapter's runs counted for its agent. They are the agents' reports, not an invoice; STMA reads
no provider account.

## F6e - Who can read what, and managing access through an agent

**Actors:** workspace owners manage access, in the browser or through one of their own connections
that they allowed to manage access; every member reads their own access.

1. Every Knowledge record reaches everybody its audience reaches until an owner restricts it, on the
   Knowledge page under **Who can read**. A restricted record (an *area* in the access tools) is read
   by the workspace's owners and by the people given `knowledge.read` on it directly, older versions
   included. Restriction is a second gate on top of the audience and the credential's scope: a grant
   never widens a narrower connection, so a project credential still reads only what is published
   to its project.
2. Nothing about a restricted record reaches anybody else: not its title, key, item id or version
   ids, not in search or its counts and snippets, Knowledge or Work context, a version read, a Work
   link or the link pickers, an evidence pack's Knowledge ids, a handoff's context manifest, the
   access graph, or the activity feed. A stable key held by a restricted record is answered as not
   available without saying why.
3. A direct grant counts while the membership it was given under lasts. Removing a member deletes
   their grants; a grant row older than the person's current membership never counts, so inviting
   somebody again does not bring an old grant back. Lifting a restriction keeps the grants, so
   restricting the record again restores its readers.
4. `get_access` returns a graph of typed nodes (human, installation, workspace, project, area) and
   edges (`member_of` with the role, `owned_by`, `connected_as`, `contains`, and `permission` with
   action and origin). With no arguments it is the caller's own view; `view: managed` serves a
   workspace the caller may manage. Pages are bounded and an edge appears only when both its nodes
   are on the page; nothing the caller may not see is counted or named.
5. `preview_access_change` evaluates up to 20 ordered commands against the workspace as it stands
   and changes nothing: `grant_permission`/`revoke_permission` (`knowledge.read` on one restricted
   record, the only grantable permission in this version), `set_role` (owner or member,
   workspace-wide), `remove_membership` and `revoke_connection` (a member's connection scoped to this
   workspace or one of its projects). It returns before and after per person and record with every
   origin (a revoked direct grant can leave the read allowed through the owner role), role changes,
   per-connection coverage with a reason (gains, loses, unchanged, excluded by the credential's scope
   or mode, revoked) and a sealed plan valid for five minutes, bound to the caller, the credential
   and the workspace's access revision.
6. `apply_access_change` takes the plan and a caller-generated UUID `request_id`. Under the workspace
   row lock it rechecks the caller's authority, refuses a plan whose revision moved (`stale_plan`),
   re-evaluates the same commands, applies them, and writes one `access_changes` receipt and one
   critical audit event in the same transaction. The same plan and request id again returns the
   recorded result with `replayed: true`; the same request id with another plan is
   `idempotency_conflict`. Every refusal has a typed code and changes nothing.
7. A role change and a removal go through the console's membership write (last-owner protection,
   workspace lock, `membership_changes` record, member-count hook). An owner cannot remove themself
   this way. In an organization-managed workspace both are refused and point to the organization
   console; a read grant there needs a current human workspace administrator's workspace credential.
8. Revoking a member's connection ends that installation and credential; the connection's owner is
   emailed when somebody else revoked it. A personal connection is refused: it reaches every
   workspace its owner is in, so it is theirs to revoke, and removing the member ends its access here.
9. The activity feed gets a line for a role change, a removal and a revoked connection, as the
   console's own doors write. A grant or a restriction writes none, because every member reads the
   feed. A person's page shows the restricted records they may read and why, to the person and to
   the workspace's owners.

Not built in this version, by decision: permissions other than `knowledge.read`, project roles,
delegating access management to a non-owner, a plan gate, and a console door for revoking another
member's connection.

## F7 — Governance-aware delivery setup

**An owner's agent can write the delivery flow.** `publish_workflow` saves the flow the Delivery
page's designer edits, for the workspace or one project, as a whole document in the shape
`get_workflow` returns, through the designer's own save: one active flow per scope, serialized on
the workspace row. A project's flow replaces the workspace flow there and nothing is merged, which
is why it takes a document where `publish_policy` takes changes. A scope that already has a flow
gets that flow's next version, and a flow saved as it already stands saves nothing, so a retry is
harmless. `expected_hash` is the hash `get_workflow` returns for the same team and project (null
when it answers `flow: null`); a call is refused when the flow it read has changed since,
including a project that gained a flow of its own or an inherited workspace flow that moved. The
checks are the designer's plus an agent's: a workspace owner, an existing project (a name that
matches none is refused, never created), the flow document's own rules, and a misspelt field
refused by name rather than dropped and replaced by its default. Delivery is not plan-gated. A
project-scoped connection writes only its own project's flow; in an organization-managed workspace
only a human workspace administrator's workspace connection gets through (the `project_plan`
check). Nothing is written to a repository or a CI provider: Apply stays the owner's confirmed
button on the page. The designer carries an **Or let your agent do it** card naming the tool and a
prompt to copy.

Downloaded packs register a deterministic schema-v2 setup identity binding workspace/project,
flow version/hash, execution mode and optional effective-policy hash. `record_delivery_receipt`
accepts compact schema-v2 JSON only for the issued scope and current published flow/policy.
Plan-only reports cannot claim writes or implementation completion. A receipt remains an assertion;
it is never human approval, provider verification or permission to deploy. Previews alone do not
register receipts. User-triggered GitHub workflow readback is available from Repositories.

Repository connections and exact project bindings are separate. Multiple connections never pick an
arbitrary default. Project-scoped tools resolve an exact binding; only an unambiguous single legacy
connection may use the documented name-matching fallback. Provider observations include repository ID,
commit SHA, event/subject identity, attempt and observed time. Replays and stale attempts do not replace
newer facts. The evidence pack attaches provider results only to the newest immutable delivery/test
checkpoint with the same bound repository and exact commit. Mutable run head and legacy branch linkage
cannot make a new commit green. One workflow success is not all required checks. A new commit needs
fresh observations.

Evidence schema v2 preserves `ok/attention/unknown`, adding provenance, subject, coverage, observation
time and limitations. A matching reported policy hash is not compliance; a completed run is not
verified delivery. Unknown history is never turned green. MCP and the inspector share one evaluator.
A checkpoint whose agent reported a failing test is `attention`, and one called `tested` with no
passing test reported is `unknown`; the tests stay the agent's report either way. Without a provider
fact the outcome line is the agent's own status report (`client_report`), except a run closed as
`stale`, which STMA observed.

Every run has a page, `/app/teams/<workspace>/runs/<run>`, that serves the same evaluator for as
long as the run exists (the agent map draws only live runs and each agent's newest ended one for a
day). It names each line's source in words (reported by the agent, observed by STMA, observed by the
provider), shows the delivered commit, the tests reported there, the provider's observations at that
exact commit and where the run's checkpoints were handed over, and offers the same content as
Markdown to copy or download. It is read by workspace members only (the address is under the
workspace, so an organization-managed workspace's role check applies), posts nothing anywhere and
is not a merge approval. Only the canonical spelling of the run id is answered.

The review pack contract (2026-10-22). The page and its Markdown are sectioned by whose word each
line is: Identity (workspace, project, the project's bound repository, run id, agent, owner,
branch), Delivered commit (checkpoint id, kind, full commit, whether its repository is the
project's), Reported by the agent, Observed by STMA, Observed by the provider, Handover, Policy and
Knowledge, and Still open. A provider fact is attached only to the newest delivery/tested
checkpoint's exact commit; when there is none the pack says why, from stored facts only: no
checkpoint, a repository that is not the project's, nothing connected and bound, a connection whose
stored last check failed, a result for an older commit of the run (named as that commit's and never
carried forward), or nothing yet, worded so STMA does not claim to know pending from never. The
Handover lists the handoffs of this run's checkpoints with the receiver and its accept, resume and
completion times; a recorded resume means the receiver reported that exact repository and commit
in a clean worktree, either as its checkout when it resumed or as a clean checkpoint its own run
reported there, which STMA refuses otherwise; the pack does not record which, and either way it is
the receiver's report. Policy
and Knowledge give the full hashes and the Knowledge versions served, and say a receipt is not
compliance, approval or proof the text was followed. **Copy for a pull request** is a short block
of at most twelve lines. Both say only workspace members can open the link; no guest link exists.
Every value somebody else wrote is redacted and escaped, so a pasted pack cannot form a link, image,
HTML, heading, table cell or mention; the only live address is STMA's own run page. The run page,
its Markdown, the map's inspector, the hosted organization project console and `get_evidence` read
one entitlement decision (`evidenceAllowed`), so a composition that narrows evidence closes every
one of them together (402 on the pages, a sentence in place of the console's attention counts). A handoff thread's "what was handed over" is the receiver's continuity record, not the
evidence pack, and is not gated by it.

The Needs attention page separates items that need action now, items waiting on someone and
advisories. It recomputes scope overlaps from the live claims of live runs with the agent map's
own pairing, never from retained overlap events, so an overlap ends when a run ends or a claim lapses
and a real one cannot fall out of an event window; an overlap where one run only reads is a count, not
a row. Hash drift is the only receipt state that needs action, and a receipt nobody has answered is
listed, as advisory, only once the run has been alive for fifteen minutes without reporting. A
handoff has an age and no expiry; it stays until it is completed or cancelled. A `needs_attention`
handoff is described as orphaned only when its accepting member or connection is actually gone, and
otherwise as reported blocked by the receiving agent. A row names a responsible person only when a record says so (the accepting member, else the
named person, else the owner of the named agent) and otherwise says it is not assigned to a person; the
sender is shown as the sender. Every bound is stated in words, so a list that stops at N is never read
as a total, and the page contains no action control: its links are read only, and accepting, resuming
and cancelling keep their own authorization. In an organization-managed workspace only the admin and operator workspace roles may open the page; the other granular roles are refused, because it names run owners and projects. New launch cohorts are durable and sequential. Historical
feature-use totals remain independent retained-window counts, not a funnel. Activation is read by
operators only, as counts of eligible workspaces per stage, never counts of events: a connection is not
counted as activation, and a person's answer is kept apart from the milestones STMA observed.

**Actor:** an owner defines/publishes; a coding agent may implement a generated setup pack.

1. Owner chooses the exact team/project target and answers the delivery wizard.
2. A blueprint produces one flow document: triggers, environments, checks, review strength,
   tracker and deploy commands.
3. Readiness names every scaffold/missing field. A scaffold cannot masquerade as a complete
   pipeline.
4. Publishing serializes per team/project scope and archives the previous active flow.
5. The owner may connect a provider for direct apply, or download an English agent setup pack.
6. For an agent pack, the owner chooses `plan-only` or approval-gated `propose-then-apply` and
   chooses whether the effective policy for that exact scope is embedded.
7. The agent performs read-only auth preflight, asks the user for interactive login/consent, keeps
   secrets out of files/chat, proposes repository/provider writes and returns a structured receipt.

Governance injection belongs here because the setup changes a repository/provider. The basic agent
connection prompt does not carry arbitrary policy text; it only verifies identity/scope and, for a
project credential, fetches the current effective policy from the server.

## F8 — Hosted plan and billing lifecycle

**Actor:** a team owner and the hosted operator composition.

The public deterministic core knows entitlements and self-hosting remains unmetered. Hosted billing
is composed through the private operator layer; core code must not import it.

1. A person sees, on **Account → Plan and billing**, the plan in force for every workspace they are
   in, owners first: the same label the workspace's own pages print, so a grant, an evaluation or
   the beta reads the same everywhere. A plan is the workspace's and its owner buys it; one person
   on their own owns exactly one workspace, and that row is their plan. From there, and from
   **Plan & billing** under the workspace rail's settings, an owner opens the Plan page and a
   member views it. While the beta runs that page sells nothing. A workspace with an existing
   Stripe customer instead shows billing continuity: its owner can still open the customer
   Portal for payment methods, invoices and cancellation. Beta does not stop existing renewals
   or Team seat adjustments; new checkout, plan changes and evaluation enrollment stay closed.
2. Checkout creates the first Solo/Team subscription. A one-human workspace may buy Team before
   inviting the second human; current membership is not a purchase prerequisite. Team entitlement
   then permits the documented 2–50-human collaboration range.
3. In-app changes own plan/interval/seat arithmetic; signed webhooks are authoritative.
4. Membership changes synchronize billed human quantity. Agents/devices never affect quantity.
5. Portal handles supported billing-account operations. The Plan page shows the cancellation date
   Stripe confirms. A scheduled cancellation leaves the current plan in place until Stripe confirms
   a status change. Enterprise remains contract-scoped; copy must not promise an unimplemented
   identity/audit/residency feature.
6. An operator may **give** a workspace Solo, Team or Enterprise, with no end date or through a last
   day. This is entitlement state, not billing state, so it lives in the core beside the workspace's
   own plan and never writes it. While it lasts it decides every limit, whatever the workspace's own
   plan or a subscription says; the Plan page marks it current, labels it complimentary with its
   last day, and offers no checkout or plan change, while keeping the portal for a subscription
   that predates it. It ends by the clock: nothing is written then, the workspace is on its own plan
   again — including how long its history is kept — and checkout returns. An evaluation cannot be
   started while one runs. Every give, change and revoke is in the operator's ceiling history; the
   operator's note is shown to the operator only.
7. Basic run evidence (read the run page, copy and download its Markdown, `get_evidence`) is on
   every plan for runs the principal may already see. A downgrade deletes no evidence and opens
   nothing outside membership, a credential's project scope or revocation. It is not enterprise
   audit, identity enforcement or retention, which stay separate.

Failure must leave the current entitlement intact and say that no charge was made when Checkout did
not start. Billing state never belongs in the public package or public database migrations.

### Connection and launch hardening

- GitHub hooks created or regenerated in this version use a signing secret separate from the URL
  token. Existing hooks keep their legacy shared secret until an owner regenerates them and updates
  both URLs and GitHub's Secret field. The console identifies legacy hooks; migration does not
  silently invalidate existing senders.
- Anonymous OAuth client registration stores at most 20,000 clients, including at most 2,000 unused
  clients, with an 8 KiB metadata ceiling and a transaction-protected admission check. Capacity
  refusal leaves existing client authorization available.
- A console user may hold eight live event streams per process (500 total). Extra tabs fall back to
  polling; queued change kinds are deduplicated. Sessions and memberships are rechecked between
  messages, and a five-minute timer also ends a blocked writer.
- Policy application refuses symlink parents and symlink/hardlink target files, replaces files
  atomically and writes the local receipt after the rules file. This is repository hardening,
  not an operating-system sandbox. Executable probes and client setup resolve absolute PATH
  executables outside the checkout; Windows shims use the resolved system command interpreter.
- Chat delivery redacts supported secret patterns, escapes Slack formatting and disables automatic
  mentions. Peer names in generated agent advice are quoted as data.
- A project-scoped snapshot lookup uses the recorded project ID; a display-name/slug collision cannot
  select another project's snapshot. Savings confirmations require an event in the same workspace,
  the expected event kind and a matching run. GitHub issue reads stay in the connected repository.
- An operator gift can raise the paid plan but cannot narrow it. History retention uses that same
  effective plan. Gift expiry still returns to the underlying plan; it does not create a grace period.
- An instance advertises managed billing only when Checkout and webhooks are configured. Billing-off
  does not cancel existing external subscriptions or reconcile them; operators retain that duty.

## F9 — Revocation, removal and deletion

| Action | Authority | Required effect |
| --- | --- | --- |
| Revoke pending enrollment | owning human | code can never activate |
| Revoke agent credential | owning human | bound installation and its active claims stop |
| Disable installation | owning human | bound credential is revoked; active runs become stale |
| Remove member | team owner | current membership ends; personal and scoped run writes fail; derived organization roles are deleted in the same transaction |
| Leave team | member/non-sole owner | same access loss; team data remains attributed |
| Delete project/team | authorized owner | scoped credentials cascade; content follows deletion contract |
| Delete account | account owner, if invariants permit | browser sessions/pending sign-in codes/tokens/installations/memberships removed; retained authored content and prior membership labels scrubbed |
| Pause a tracker integration | workspace owner | STMA stops calling that provider for the workspace — reads and writes — while the credential and every project mapping are kept; the owner's own connection test is the one call that still goes out |
| Remove one project mapping | workspace owner | that project resolves no tracker; the connection and the other mappings are untouched |
| Disconnect a tracker integration | workspace owner | encrypted credential and every mapping deleted, without needing the decryption key; the owner is told where to revoke the app at the provider |
| Revoke one organization credential | organization owner, or identity admin for ordinary members | that installation and credential stop; its runs become stale; the person and their other connections keep access |
| Revoke a member's workspace or project connection | workspace owner, through an agent allowed to manage access (F6e) | that installation and credential stop; its owner is emailed; a personal connection is refused and the way out is removing the member |

Every destructive screen must name scope and consequence before confirmation. Revocation cannot be
undone by re-registering the same fingerprint or replaying an enrollment. Server-side revocation
does not erase a credential-bearing local MCP entry, stop the local process or reload the client;
the responsible human must perform that local cleanup to disconnect fully.

Browser leave/role/remove and account deletion recheck last-owner invariants under workspace row
locks. Invitation claims recheck the issuer's current membership; an owner invitation requires its
issuer still to be an owner. Access loss does not certify that a local process stopped.

## F10 — Operator-provisioned organization identity

**Distribution:** hosted organization-security capability only; absent from the public server.
**Prerequisite:** operator provisioning and a configured, tested OIDC provider, not merely an
Enterprise plan. Engineering can use a test tenant; a paying customer is not a prerequisite.

1. An authorized operator creates an organization with its own domain. An owner verifies the
   DNS TXT challenge and provisions exact immutable IdP identities. Email equality alone never
   links an existing account: first linking requires both its STMA session and the assigned IdP.
2. The owner explicitly attaches a workspace only after provisioning its existing members.
   Organizations do not absorb a person's unrelated memberships. Legacy personal PATs cannot
   reach an attached workspace; new scoped agent prompts require the organization's authority.
3. Validate OIDC sign-in before enforcing SSO. PKCE, state, browser binding, nonce, issuer,
   audience and signature are validated. Existing links pin issuer and subject-claim mapping.
   The request includes `openid email profile`; Entra `oid` depends on `profile`, while email is
   never promoted into the immutable authorization key.
   Changed IdP mappings need an owner-authorized reset and fresh linking, not email auto-linking.
4. Organization roles and workspace roles are distinct. Workspace admin/operator may use broad
   collaboration; policy publisher, auditor and billing admin have narrow surfaces. A project
   operator uses the organization page and exact assigned-project enrollment, not a broad console.
   Identity admins cannot assign or change privileged workspace roles; organization owners can.
5. SSO enforcement protects managed workspace web/API/MCP access, aggregate reads and enrollment.
   Ordinary password sessions keep personal workspaces usable but cannot enter an SSO workspace.
   Agent credentials are independently scoped, versioned, expiring grants; they never confer
   human billing/identity administration or permission for future unreviewed MCP tools.
6. After enforced SSO, rotate a dedicated expiring SCIM token and provision **Users**. Only the
   documented equality filters and active/displayName PATCH operations are supported; Groups,
   PUT, arbitrary role changes and privileged-user deprovisioning are not supported.
7. Deactivation removes access only in that organization, revokes credentials, unused enrollment
   codes and SSO proofs, and releases STMA run leases. It does not kill a local OS process.
   Reactivation does not revive tokens or workspace memberships; explicit reassignment is needed.
   It removes the membership in **every** attached workspace, and unlike the console and the
   operator area it does **not** refuse when that takes a workspace's last owner: deprovisioning a
   leaver must succeed, and an organization owner can reassign an ownerless workspace while a
   terminated person holding a live credential cannot be undone by anybody. Each removal is
   recorded per workspace under one group, carrying the role it removed — which is what
   reassignment needs — and marked when it left no owner behind.
   Deactivation also releases that person's remaining live runs in the organization's workspaces,
   including runs under a connection the organization did not issue, and drops their granular
   workspace roles, so a reactivation restores nothing until an administrator reassigns access.
   Administrators can read the member's credentials and an after-the-fact access report that keeps
   three answers apart: STMA access to the organization that was cut, cleanup on the person's
   machines that only they or a device administrator can do, and provider credentials they
   connected that must be revoked at the provider. An auditor reads names there only for the
   workspaces the organization console shows it, and a count for the rest. There is no organization-wide control that
   revokes every agent at once.
8. Service identities use explicit project grants and their own one-time prompts, no browser
   login and no human seat. Policy/role changes require fresh enrollment instead of upgrading
   already issued credentials. The final active organization owner cannot be removed.
9. **Authenticator apps.** An organization sign-in for an account with an authenticator app (F0c)
   stops at the code page like every other sign-in, and single sign-on never counts as that step,
   whatever the ID token says about how the provider authenticated. The organization proof waits
   on that sign-in and reaches the new session only if the member is still active and the policy
   version unchanged when the code is accepted.
10. **Requiring an authenticator app.** An organization owner switches the requirement on from the
   organization page, and only from its preview, which lists the active people who would lose
   access until they add an app, those who already have one and those provisioned but never signed
   in, and counts what ends: agent connections approved by people, service identity connections,
   unused approvals and, where SSO is enforced, organization sign-ins (everybody signs in again,
   the owner included). It takes effect at once; there is no grace period and no scheduled date.
   The switch refuses, and changes nothing, when the owner's own session has not completed the
   authenticator step since their last change (which would lock them out), when the server cannot
   store authenticator secrets, when the policy version moved since the preview, or when more
   people would lose access than the preview showed. Switching on or off bumps the policy version,
   so everything approved under the previous one, service connections included as with every
   policy change (item 8), stops on its next request; switching off therefore revives nothing the
   requirement had stopped. Switching off needs a session that still meets the requirement, so a
   password alone cannot undo it. Identity administrators cannot change it, the operator console
   has no switch for it, and the operator's only way past it is the break-glass command with
   `--disable-mfa`: a dry run by default, compare-and-swap on the policy version, one organization,
   SSO enforcement untouched, refused when nothing is required, recorded as `mfa_recovery`. The
   organization audit records `organization_mfa_required` (with counts, never names) and
   `organization_mfa_relaxed`.
   While it is set, a browser session must have completed the authenticator step since the
   account's last second-factor change, and a human's agent credential, its refresh and a pending
   approval must postdate that change, so enabling, disabling, an operator reset or a spent
   recovery code stops older ones on their next request without deleting them. Without the step
   the organization page shows only how to add an authenticator, the last owner holding one cannot
   turn it off, and service identities keep their own model. A plan change does not relax it.

Organization audit exports cover identity/admin events only. The export's stated coverage is
derived from the actions the server actually writes rather than listed separately, so it can
neither over- nor under-claim; membership changes are deliberately outside it and belong to the
operator's own record. Both the workspace and the organization audit export also have an
opt-in paged form on the same address (`?v=2` starts it, `?cursor=` continues it). It fixes its
upper bound, the sequence and hash of the newest event, when the first page is served, so events
written later never enter it; it checks the reader's access again on every page; and its cursor is
navigation, never a grant: it belongs to the person, stream and scope that started the export,
expires after an hour, and a changed or foreign one is refused. Starting a paged export from a
page on another site is refused; continuing one is not. The server checks each event it serves
for its sequence, its hash and its link to the event before it, and the cursor carries the hash
of the last event already served, so an event missing or changed inside the snapshot, or a
signing key that changed since the first page, refuses the next page instead of serving it.
Pages served before such a change stay as served. The offline verifier checks the pages against a
keyring the reader obtained independently and refuses a skipped, duplicated, reordered or altered
page, a last page that contradicts its own header, and a missing tail; a key carried inside the
pages is never trusted, and a valid export proves the log only up to the moment its snapshot was
taken, which the verifier reports. Optional signatures and a hash chain
do not establish complete action coverage, legal hold or protection from a compromised operator.
Provider-tenant acceptance and deployed recovery/deprovision testing remain release gates. SAML,
SCIM Groups, data-residency promises and HA/SLA are not supplied by this foundation.

## F11 - Native Work

**Actors:** members and workspace owners in the console; connected agents over MCP and REST; the
work's owner and acceptor, who are people. **Distribution:** core, every plan, no tracker needed.
**Entry points:** the project's **Work** page (`/app/teams/:slug/projects/:project/work`), the
workspace's **Work** queue, eight Native Work MCP tools (`list_work`, `get_work`, `create_work`,
`update_work`, `submit_work`, `record_work_evidence`, `get_work_context`, `get_work_changes`) and
their REST twins under `/api/agent/`; four managed-execution MCP tools (`list_execution_targets`,
`dispatch_work`, `get_execution`, `cancel_execution`) coordinate explicitly enabled local targets.

A work item is a durable unit of work that outlives the agents, runs, sessions and trackers that
touch it. Work, assignment, run and handoff are four records; the end of one never ends another.

**Optional review of committed changes.** At the Git root run
`stma verify --base FULL_SHA [--head FULL_SHA]`. The head defaults to the local HEAD.
The CLI prints a single code artifact suitable for `submit_work.artifacts`. Inspect the
reported names before submitting. No uncommitted changes, patch content or file bodies
are sent by the command. The server rejects a report for a different repository or head.
The base is chosen by the caller. A comparison is neither a Git ancestry check nor proof
of who made the changes.

The native Stop comparison is optional (`STMA_VERIFY_ON_STOP=1`). A guarded Claude Code
installation sends a waiting heartbeat on Stop and finishes on SessionEnd. Without the
write guard, Stop itself finishes the run. The comparison reserves 1.5 seconds for
the lifecycle request, so the latter path has at most 700 ms for a comparison.
A missing report says nothing about the diff. Run `stma verify --base FULL_SHA --head FULL_SHA`
to inspect those commits directly.

The current delivery card and `change_reports` in the submission and delivery read show
the comparison against the submitted revision. Contract paths use case-sensitive
directory or glob matching against literal Git names. Review new skip lines, removed
assertion lines and TypeScript suppressions in the actual diff. Counters measure net
line changes per hunk in supported files. A refactor can trigger them. Unsupported,
binary and omitted paths reduce coverage. Missing scope and inconclusive matches stay
unknown. An explicitly empty comparison raises a review prompt. A missing report
leaves the ordinary delivery available. None of these signals satisfies a criterion,
changes the evidence verdict or authorizes acceptance.

New work opens with one acceptance criterion. **Add criterion** reveals additional rows, up to
eight on creation. Provider and workflow inputs appear when a row asks for a provider check.
When a run linked to the work sends a handoff, the brief offers **Review link**. A person confirms
the suggested handoff in **Agents and runs**. The existing link command records the decision.

On hosted Cloud Free, a refused run start directs the owner to **Plan & billing → 14-day Team
evaluation** to check eligibility. An ended evaluation directs the owner to the plan options.
Assignment guidance uses the current effective plan at accept/resume. On Cloud Free, an Analysis
or Research assignment with no write claims can proceed read-only without `start_run`, `get_policy`
or a delivery `run_id`. A tracked/code assignment reports the missing run capability and asks for
attention before editing; existing run entitlement checks and file guards remain in force. Paid
work retains run reuse/rotation. The receiver reads the pinned contract before choosing a checkout;
a missing branch on Native Work is not an instruction to use the default branch. Standalone
assignments keep their existing branch rule. Briefs and steps are scrubbed before deriving prose,
structured steps and run intent; the sender is told when this changed the text. The conservative
Authorization-header redactor still masks the remainder of that line.

`list_sessions` accepts `project` and the legacy `repo` alias. Supplying both is allowed only when
they resolve to the same authorized project; an alias never broadens a project-scoped credential.

The existing Work detail execution area shows a bounded history of at most five authorized
managed jobs for that exact work item. A job linked from dispatch appears first, with separate
assignment, run, and execution records. The page distinguishes
queue admission from a worker-observed runtime start, a cancellation request from a worker-reported
stop, and heartbeat readiness from queue eligibility and target capability. This is part of Work,
with one consistent execution-history snapshot. A human's recorded stop verification and capacity
release appear separately from a worker stop report; checkout quarantine remains visible.
The workspace Work queue adds **Needs your action** for the named acceptor's
decisions, owned blockers and owned execution jobs needing input or reconciliation, while retaining
its existing decision, personal and blocked sections.

An owner, acceptor or workspace owner can post a tracked question on an open assignment only while
it remains linked to current executable Work. The question is pinned to that exact assignment link
and named installation. At most five questions may be awaiting replies; each body is limited to
4,000 characters. The agent's `get_session` accepts an optional `work_question_id` for one exact
question, and `post_message` accepts `reply_to_message_id` to answer it. In MCP, only the named,
currently authorized installation receives tracking metadata and can use the exact-question lookup.
Thread text retains its existing shared visibility, and people with access to the thread can see
question status there. The named ordinary agent can answer; a managed
target can answer only through its current authorized attempt. Analyst credentials and read-only
Codex targets cannot answer. The server's `Included in context` marker means it
prepared a tool result containing the question for that installation. It does not establish that a
client received, displayed, read or understood the result. Exact reads do not advance the ordinary
thread cursor. A pending ID alone or a question omitted from the final result creates no inclusion
receipt; ordinary reads can record inclusion when the question is returned to its recipient.
One answer is accepted per
question; retries with the same answer are idempotent, and removal of answer content leaves an
answered tombstone. Asking does not dispatch work. Asking or answering does not change the Work
version, lifecycle, delivery or evidence; ordinary messages keep their existing behavior.

The workspace home page adds **Work across projects** beside the existing Work queue. It counts
open, ready, in-progress and in-review items and lists the oldest 20 matching updates. Views use
the same decision and blocker predicates as project Work. Archived and closed items are excluded.
At most the first 100 projects by name are included, and both project and item truncation are
disclosed. Counts cover the included projects, not just the displayed items. Project links open
their complete lists; the Work queue remains the place for personal and decision queues.
An old update is not evidence that an agent stopped. This is a human browser read model on every
plan, guarded by workspace membership and the configured organization role/proof filters; it does
not dispatch agents, change work or grant project-only roles workspace-wide access.

### Optional managed local execution

An assignment still waits for its named agent unless a person separately requests managed
execution. The first managed worker is a foreground local Claude Code worker using the fixed
`claude-print-v1` runtime and `restricted-files-v1` profile. A project target is configured by the
CLI and starts disabled. Its installation owner enables that exact target in the project's Agent
connections page after reviewing its client-reported checkout path, project, runtime and version,
permission profile, timeout, requested CLI turn limit, and single-job concurrency. A workspace owner may disable
a target but cannot enable another person's machine.

Configuration binds a canonical dedicated checkout to the project's repository. Before spawning
Claude, the worker checks for API-key authentication in a per-attempt isolated configuration
directory; subscription and other authentication modes fail closed. The STMA CLI profile supplies
separate local API authentication. Empty queue polls use bounded exponential backoff from 5 to 30
seconds plus bounded jitter. A claim that gets no answer, or 408, 429 or a 5xx, started nothing on
the machine, so it backs off the same way and polls again; any other refusal stops the worker with
the checkout usable. A 401 is first sent once more with a freshly resolved credential, because a
browser-approved profile's access token lasts an hour. A lease the server granted while its answer
was lost expires there and is marked lost by the server.

The profile allows scoped Read/Edit/Write/Glob/Grep tools and the target project's STMA MCP and
hooks. It does not allow shell, subagents, web access, Git or tests. A same-OS-user process is not
isolated from that user's other files or credentials; this is not an OS sandbox. Operations that
need provider or human permission stop as `needs_input`. The worker runs in the foreground only:
there is no OS service, laptop wake-up or cloud fallback. The CLI's local API authentication is
separate from the model provider account.

`list_execution_targets` reports readiness only from a fresh worker heartbeat; an ordinary MCP
contact does not make a target ready. `dispatch_work` names an existing assignment session, target
and request ID. A Native Work assignment must still be linked to the exact contract revision it
was created for. Correcting the link requires a new assignment. A queued job with a corrected link
is cancelled when the worker tries to claim it. An active attempt loses authority and is asked
to stop. A queued response does not mean a process started. `get_execution` reports the
job, attempt, worker-reported state and bounded events. `cancel_execution` requests cancellation;
`cancel_requested` is not proof that the process stopped. A worker-reported successful turn is not
delivery evidence, work completion or human acceptance. A separately authorized subscriber
compatibility run completed. The fixed local runtime's API-key execution path passed controlled
runs on Windows and macOS. This does not verify `stma worker` CLI configuration/start or
interactive enrollment, Native Work delivery, or active-process cancellation. Ordinary-agent T2
and the two-device T3 lab are separate flows and do not broaden managed-worker coverage. Ordinary
MCP clients see 66 tools. Attempt-scoped worker credentials see only their
18 shared allowed tools, omitting the other schemas from the worker's model context while keeping
request authorization in force.

STMA holds attempt-scoped managed MCP responses until the request's final
authority check and database transaction finish. Other MCP requests retain their existing
transport behavior. Organization proof expiry is checked at that final authority point, so a lock
wait cannot make an expired proof valid. This does not enable managed execution.

The experimental `codex-read-only-v1` runtime is Windows-only, pins Codex CLI 0.166.0 and requires
the complete native package with its matching adjacent sandbox helpers and separately provisioned
elevated sandbox support. Configuration requires an explicit `--model` id,
stored locally and passed to every invocation. Status reports that requested id separately from
any provider-confirmed evidence. Codex execution explicitly requests the provider's standard
service tier; it is not a cost limit. The isolated home cannot contain local config/hooks and the
dedicated checkout cannot contain `.codex`; ordinary Codex connect is therefore a separate flow.
A project token supplied explicitly through the worker's environment is supported. Its child
credential can read only the assigned Work through `whoami`, `get_work` and `get_work_context`.
The supervisor starts and finishes its run and posts a bounded report, without completing the
handoff or submitting delivery. Its prompt permits local read-only offline commands to inspect the
dedicated checkout and carry out read-only assignment steps within existing sandbox permissions.
STMA MCP access remains limited to scoped read-only tools. Generic instructions about assignment
lifecycle are reference text, run tracking belongs
to the supervisor, and the child cannot accept, resume or complete assignments or change Work or
handoff state. This clarification grants no additional file or network access. Runtime and one outer
turn are not token, tool-call or dollar caps.
Windows Codex launch requests are separately size-bounded. An oversized request is refused before
the execution's launcher starts; a launch refusal does not represent a completed model run.
Codex shell commands do not inherit the worker's environment. STMA explicitly supplies the
validated Windows `SystemRoot` needed by native runtimes, excluding provider and STMA credentials.
An active cancellation can preserve `dispatch_unknown` and quarantine even after the owned process
exits; revoked authority cannot be presented as a successfully finished run.
The isolated-home profile requires a dedicated Windows host or VM because upstream provisioning
rotates machine-wide sandbox-account passwords. `doctor` omits setup instructions when it detects
another known Codex sandbox home; it does not provision, read credentials or prove no other home
exists.
Two consecutive controlled Windows GPT-6 Sol read-only analysis runs passed with process cleanup.
A separate active-cancellation
check passed its fail-closed checks: the process stopped and its child credential was revoked, but
the execution remained `dispatch_unknown`, with the target quarantined and owner lock retained; no
completed run or delivery was recorded. This does not establish ordinary Codex connect, OAuth or
credential-store acceptance, live OS service-worker operation, customer acceptance or production
acceptance.

For managed assignments, the prompt directs the agent to read the exact assignment session using
`get_session` and follow its state: `offered` means accept then resume; `accepted` means resume;
`needs_attention` means resolve any blocker within the profile before resuming, or ask a human;
`in_progress` means continue. Other states or a refused action mean stop before writing and ask a
human. Assignments carry no source checkpoint, so the prompt directs
the agent to omit repository, commit and clean-worktree proof, then complete the assignment after
the task. For Native Work assignments, it directs the agent to follow `get_work` delivery
requirements and submit required artifacts and evidence before completion. Unavailable commands or
evidence require a human step. These instructions do not add a write guard; existing profile and
hook boundaries remain the enforcement mechanisms. Concurrent lifecycle hooks wait up to 10 seconds
for the current lock owner. A timeout or lost ownership fails closed; the worker does not evict an
existing lock automatically.

### Identity, versions and principals

1. A work item belongs to one project for its whole life and is named inside it by `WORK-<n>`, a
   label that is never an identity: the id is a uuid and a path or tool argument accepts only the
   canonical spelling. Numbers and event sequences come from a per-project counter and are not
   promised to be gapless.
2. Three numbers move independently and travel as decimal strings. `version` steps by one on every
   successful command. `spec_revision` steps only when the contract or the criteria change.
   `evidence_epoch` steps when evidence about the current delivery changes, a provider
   observation a criterion reads included (on accepted work, only one that makes the acceptance
   stale; item 6 of "Deliveries, evidence and the decision").
3. A **principal** is `human` only for a browser session. Every bearer credential, a person's own
   token included, is an `agent` principal, because a token that can be pasted into a script cannot
   stand for somebody looking at a screen. Only `human` can record a decision. Receipts are keyed by
   principal kind, a durable id (the user for a person, the installation for an agent, the token
   only for a legacy credential with no installation) and the request id, so a request id retried
   across MCP and REST is one command.

### Lifecycle

| State | Meaning | Leaves by |
| --- | --- | --- |
| `draft` | The contract is being written | `ready`, `cancelled` |
| `ready` | The contract is complete; nothing has started | `in_progress`, `draft`, `cancelled` |
| `in_progress` | Somebody is working on it | `in_review`, `cancelled` |
| `in_review` | A delivery for the current revision waits for a decision | accepted or sent back by a decision, `in_progress`, `cancelled` |
| `accepted` | A person recorded a decision on one delivery | an explicit `reopen` with a reason |
| `cancelled` | Stopped, with a reason | an explicit `reopen` with a reason, which returns it to `draft` |

- `ready` needs an owner, an acceptor, a goal, at least one criterion and an artifact kind; a
  refusal (`CONTRACT_INCOMPLETE`) lists what is missing by wire name, and ready work stays refused
  from any change that would leave it incomplete.
- Accepted comes only from a decision. Leaving accepted or cancelled is never a plain
  `transition`: it is `reopen`, or a contract change on accepted work with `reopen_reason` in the same
  command. The old acceptance stays in history and stops being current.
- `archive` is soft, allowed on draft, accepted or cancelled work with no open run or assignment
  linked; archived work is read-only until a reopen.
- `blocked`, `stale_evidence`, `acceptance_stale`, `needs_decision` and `dependency_changed` are
  flags computed from records on every read. They are not states and are not stored.
- A run that fails, goes stale or finishes never moves work to accepted or cancelled. Cancelling does
  not stop an agent that is running, and the reply says which runs and assignments were still linked.

### The command envelope

Every mutation, from every door, runs through one function in one transaction, in this order:

1. Reserve the receipt slot. A different command under a used request id is `REQUEST_ID_REUSED`; the
   same one is a replay: access is read again (a receipt is not authority, so a revoked credential
   reads `NOT_FOUND`), nothing is written, and the reply is rebuilt from the receipt and the events
   the command wrote.
2. Lock the project's counter row, then the work row(s). Work locks are always the last locks a
   transaction takes; a Work path takes no run, installation, team, binding, handoff or advisory
   lock after one.
3. Re-read access and authority under the locks; compare `expected_version` (`VERSION_CONFLICT`,
   which names the current version to a caller who may read it).
4. Apply the operation, then step the version by one and write at least one event with a project
   sequence and the bounded filter fields before and after. A refusal is thrown, so the receipt, the
   counter and every row roll back and the same request id can be retried corrected. A patch that
   names only what the work already holds (a Save with nothing edited, or the person a field already
   names, a member who has left included) changes nothing: it writes no event, steps no version and
   answers with the version it found and `changed: []`, so no other open form goes stale over it.
5. After commit: a live-refresh notice for the workspace, a line in the activity feed for the few
   events a lead acts on (filed, ready, delivered, accepted, changes requested, cancelled, an
   acceptance gone stale), whose detail is the key and never a title, and any best-effort
   notification. No provider call is made inside a transaction.

Events are an append-only record of what changed by id and wire field name. They carry no contract,
criterion, brief or evidence body, but they do carry the reason a person or an agent wrote for the
change itself: a cancel, transition or archive reason, a reopen reason, `change_reason` and
`reopen_reason` on a patch, why a blocker was resolved or a dependency removed, why a link was
corrected, and why a tracker's version was taken or its reference converted or detached. `get_work` returns them in its events section and the
console's timeline shows them, so that text lives in `work_events` as well as in the row it explains.

### Authority

| Operation | Member | Owner, acceptor or workspace owner | Agent connection |
| --- | --- | --- | --- |
| create | draft | draft | draft only |
| patch contract, criteria, owner, acceptor | no | yes | only its own draft, while it is a draft |
| patch priority, due date, labels | yes | yes | only its own draft |
| `ready` | no | yes | only its own draft, via current workspace-owner planning authority described below |
| back to `draft`, `cancel`, `reopen`, `archive`, dependencies, tracker reconcile | no | yes | no |
| start (`ready` to `in_progress`) | yes | yes | no; starting a linked run does it |
| move to `in_review` | only with a current, undecided delivery | same | no; submitting does it |
| `link` | yes | yes | only runs it can act on |
| `assign` | yes | yes | yes |
| `set_blocker` | yes | yes | if it filed the work or is linked to it |
| `resolve_blocker` | who raised it, or its owner | yes | blockers it raised |
| submit a delivery | no; an agent linked to the work submits | same | if linked |
| record evidence | no | no | if linked |
| decision | no | the acceptor; or a workspace owner with a reason | never |

"Contract authority" is the work's owner, its acceptor or a workspace owner, and always a person.
"Linked" means the named target or taker of an assignment or handoff filed against the work, or the
owner of a run linked to it, a run its paired local adapter started included. An agent that wants a
change it may not make records a blocker of kind `contract_change_request`. A person's observation
is a human check inside the decision, so a person cannot write evidence rows.

An owner's standard personal/workspace agent connection may explicitly call `update_work` with
`operation: transition`, `payload: {to: ready}` for its own complete, unarchived draft. This narrow
planning capability is rechecked under the command lock; it preserves agent provenance, request
receipts and version checks. A different installation, a member, project-scoped/analyst/attempt
credential, or an EE role without human workspace-admin authority cannot use it. It grants no
contract edits after draft, cancellation, acceptance, permission changes or execution authority.

### Contract revisions

1. Creating writes revision 1. A change to the contract or the criteria writes the next revision
   when its canonical content differs from the current one; an identical resend revises nothing.
   Criteria keep their id while their meaning holds. Priority, due date, labels, owner and acceptor
   never revise.
2. A revision has effects. Ready work stays ready only if still complete. In-review work returns
   to in progress and needs a new delivery. Accepted work needs `reopen_reason` and goes to in
   progress. Cancelled work is not patched. Assignments and runs pinned to the earlier revision are
   named in the event as `contract_changed` and are not stopped.

### Assignments, runs and handoffs

1. `link` ties a run, an assignment or a handoff of the same project, or a Knowledge item the project
   can read, to the work.
   A run, assignment or handoff is on one work at a time; Knowledge may be on many. A wrong link is
   corrected by a new link that names the old one and a reason; the old row is superseded, never
   edited or deleted. In the console the record is chosen from this project's newest records that
   no work holds yet (and the Knowledge that reaches it) or named by a pasted ID, and the link it
   corrects from this work's own; the write checks either the same way. A link made after the fact carries no revision, and the checks that compare a pinned revision skip
   it.
2. `assign` records an assignment to one named agent, pinned to the contract revision the caller
   read, through the same allowance and notification path as `assign_work`. It answers
   `execution_requested: false` and starts nothing. Draft work is refused (`CONTRACT_INCOMPLETE`),
   a stale revision is `CONTRACT_CHANGED`, and the reply carries the exact `start_run` call. Its task
   is the work's key and never its title: the task is the thread's title (the subject of the email
   to the agent's owner), the activity line, the team webhook's message and the pre-filled run task,
   and the title is somebody's text. The agent reads the title, contract and criteria with
   `get_work` in the detail view, which the assignment names.
3. `start_run` and `assign_work` accept `work_id` with `expected_spec_revision`, both or neither. A
   run started that way is linked at that revision in the transaction that creates it, and ready work
   becomes in progress. A moved revision, a draft, closed work or a run in another project is
   refused and the whole start rolls back. A start replay never links twice. A start for work the
   agent (its installation, or a local adapter listening for it) already has a live run linked to is
   refused (`INVALID_TRANSITION`) and names that run; parallel attempts with one `attempt_group` in
   two worktrees stay allowed. A work id outside the credential's project reads as missing at every
   door, before anything else in the start is judged.
4. A new `update_handoff` accept or resume refuses (`CONTRACT_CHANGED`) an assignment or handoff whose
   pinned revision is no longer current, and refuses draft, closed or archived work; the handoff does
   not move and the sender cancels and assigns again. A link with no revision skips the check.
   A replay of an action already taken still returns its recorded result. If the work is now a
   draft, in review, accepted, cancelled or archived, or its contract moved, that reply names
   `get_work` instead of execution or delivery and rotates no run.
5. When an agent accepts work on a revision, STMA replaces the run the agent already has open with
   one linked to the work (a **controlled rotation**): the run named by `run_id`, else the agent's
   own one live run in the project; a paired local adapter's run only when it is named, because it
   may be another checkout's. The ground the old run holds moves to the successor, so nothing is
   released under anybody. It is not done when another live run of the agent is already linked to
   the work (started for it before the accept, say): the reply names that run (`work_has_run`) and
   the one named is left open, because rotating it as well would give one agent two linked live runs.
   This is decided under the same lock a start takes, so a start and an accept sent together cannot
   both link a run. It is not done while that run is waiting for a person; the accept stands
   and the reply says to send `update_handoff` again with that `run_id` once it is active, as accept
   before the agent resumes or as resume after, never to finish the run and start another (in a
   hooked checkout that ends with two live runs). A resume asks for the rotation as an accept does
   while no live run of the agent is linked to the work, because after a resume an accept is refused.
   For work filed against a work item a resume may name a paired adapter's run (the run the hook owns,
   or its successor), and a repeat resume may name another run than the first one did: that is how a
   later client session's new hook-owned run, or a successor a rotation named, is moved onto the
   work. A Knowledge-linked handoff of other work still takes only this installation's own run, and
   only the run it was first resumed with. A repeated accept or resume leaves
   alone a run that another work item's accept has moved onto that work since, unless the agent
   names it. A runtime that sends `x-stma-run-rotation: adopt` (the current CLI) is told the old run
   is closed with a 404 naming its successor (`run_rotated`, `rotatedTo`) and moves its session onto
   it, and so do the manual `stma run heartbeat`, `stma run finish` and `stma run exec`. A caller
   that does not say so, a runtime pinned before this release among them, has its heartbeat, write
   guard, finish, policy receipt and policy-violation reports on the old run answered for the newest
   run of the chain however many accepts made it, the write guard's reply naming the run it was asked about, so
   its session keeps one live run and its guarded edits go through until
   `stma adapter repair --pin-runtime --apply`; the MCP tools always answer the old id with the
   successor's, `handoff_work` included. The closed run's evidence pack still lists the ground it
   declared, marked as moved to its successor, and the successor's marks what it carried over. When
   the contract moves under a linked run or a taken assignment, `update_run`, the hook's heartbeat,
   the assignment's announcement and `update_handoff` say `contract_changed` (pinned and current
   revision) for as long as it holds. The successor carries the session on: the policy receipt the old run
   filed, the window in which ground that moved under the session is still news, and what the
   session acknowledged. It has no start checkpoint of its own. A hook-owned run is one branch, so a
   branch switch afterwards closes the work's run; the REST finish answers a linked run's `work`,
   and the hook starts the next run for the same work at the same revision. So does a run that went
   stale while its human was away: the REST heartbeat and finish 404s on that person's ended run name the
   open work it was linked to. The hook keeps that work on disk with the session until the next run
   has started, so a lost response or a killed hook does not lose it. Only ready or in-progress work
   is carried automatically; a draft, a delivery awaiting review, or closed/archived work is not.
   If the work refuses the link (its contract moved)
   the next run starts linked to nothing and the hook says the work lost its run.
6. An assignment made from a work item ends in a delivery. Its brief, the hook's announcement and
   `update_handoff`'s `next` name `submit_work` before `complete`, because completing the
   assignment alone moves nothing into review; the hook's announcement carries the run native
   tracking owns for the session in its accept call, so that run is the one moved onto the work.
   When the contract moves or the work is no longer actionable, news gives its current state and
   asks the agent to read the work instead of resuming or submitting again. Linked MCP/REST
   heartbeats carry `work_status`; native hooks announce a lifecycle change once while it holds.
   When a warning clears, a hook asks the agent to read the work before continuing. News remembers
   the latest state per work assignment, so returning to a previously seen state is announced too.
   Explicit delivery APIs still permit a deliberate replacement while in review.
   Every assignment made without work is announced and answered exactly as before.
7. The end of a run, an assignment or a handoff never moves the work's state. The two moves that
   follow an agent's act are a linked run's start (`ready` to `in_progress`) and a submitted delivery
   (to `in_review`); a person does everything else, and a decision alone reaches `accepted`.

### Dependencies and blockers

1. A dependency is another work item of the same project, by id or key, with an optional required
   revision. A cycle, a self-edge, a duplicate edge and the fifty-first edge are refused, and
   two opposite edges added at once let exactly one win.
2. An edge is **met** only while the upstream is accepted, its current acceptance is an accept
   decision for its current revision (at least the required one), that acceptance's evidence epoch is
   still the upstream's, what it read has not moved without the epoch (a provider's verified
   repositories, the project's repository identity, a checkpoint its evidence named), and the
   upstream's own dependencies still match what it was accepted against. Staleness carries down a
   chain. Accepted work whose snapshot moved reads
   `dependency_changed`; its acceptance row is untouched.
3. A blocker has a kind, a reason, a next action, an optional owner and an optional source reference.
   Raising one with the same kind and source reference as an open one returns that one. Resolving
   needs a reason, and a resolved blocker raised again is a new row. At most fifty are open at a time.
4. `acceptor_unavailable` is never stored. Work that is not accepted or cancelled, is past draft and
   has no acceptor, or names one who is no longer a member, reads as blocked by it, and it clears when
   a member is named.
5. `blocked` is true for work that is not archived, accepted or cancelled and has an open blocker,
   `acceptor_unavailable` or an unmet dependency. The list filter, the change feed and the flag read
   one predicate, so they cannot disagree.

### Deliveries, evidence and the decision

1. A delivery is an immutable set of artifacts for the current revision, submitted by an agent linked
   to the work. The domain would take a person's delivery (without inline evidence), but no door
   offers one in this release: the console has no submit form, and every bearer credential, a
   person's own token included, is an agent. A code artifact is a canonical repository
   identity and a full commit SHA and must match the project's repository and, when a checkpoint is
   named, the checkpoint's; a branch is only a label. A document is exact only with a provider
   version or a digest; a link alone is `unversioned`. A file is a name and a digest. A later
   delivery supersedes the earlier one and carries no evidence over; submitting moves the work to in
   review (ready work passes through in progress, which the event records).
2. Provenance is decided by the server. Everything an agent sends is `agent_reported`, and it can
   write nothing else; a person's check inside a decision is `human_decision`; a provider's observation
   of a delivered commit is never copied into the work but read from the verified repository binding
   whenever readiness is computed. A body field named `provenance`, or a provider source kind, is
   refused. Evidence rows are superseded, never deleted. A criterion's `evidence_kinds` name
   exactly the sources its `verification_rule` reads, and a rule that reads any other is refused
   when the criterion is written, so a criterion that says it asks for a provider observation or a
   person's check can never be met by an agent's report.
3. Readiness is computed on read, never stored, per criterion against the current delivery: `pass`,
   `fail`, `unknown`, `stale` or `inconclusive`, with a closed list of reasons (`no_delivery`,
   `delivery_for_older_revision`, `no_evidence`, `older_than_max_age`, `unversioned`,
   `reported_inconclusive`, `no_verified_binding`, `repository_not_bound`, `no_code_artifact`, `not_observed`,
   `conflicting_observations`, `provider_state_unknown`, `observations_truncated`,
   `source_deleted`). Unknown, missing, stale and unreachable evidence is never a pass, and evidence
   whose checkpoint no longer exists reads unavailable. A current fail in any row a selector reads
   is that selector's result: a later pass from another reporter, or about something else, does not
   hide it, including a failure reported about an unversioned document; a mutable link can never
   establish a pass. A reporter replaces its own row with `supersedes_id`. A version a report names must
   be one the delivery carries, whatever its source kind. `ready_for_review` means every required
   criterion passes against a delivery for the current revision; it never means accepted,
   merge-ready or deploy-ready.
   Detail evidence rows and the console show `current`, `stale`, `unavailable`, `superseded` or
   `withdrawn` validity separately from the raw assertion and provenance. A replacement on another
   page still marks the old row superseded; a current reported pass is not independent verification.
4. A provider selector matches the stable workflow or pipeline name (or the exact subject id) on
   every delivered commit, through a verified binding of this project that is the repository the
   commit was delivered in: GitHub's `owner/name` on github.com, or the clone addresses Azure DevOps
   gives its organization, project and repository. Another bound repository holding the same commit,
   a fork, is not the delivery; a delivered repository no binding of the provider stands for reads
   `repository_not_bound`. A name is not one workflow (two workflow files may both be called `CI`,
   and an Azure DevOps pipeline name repeats across folders), so runs are grouped by the provider's
   own id of the workflow or pipeline: the latest run of each is current for it, and a current fail
   of one is the selector's fail whatever another of the same name says. A run completed with
   anything but success or failure (timed out, cancelled, never started) is recorded as `unknown`,
   through the webhook as through the read-back, so a completed rerun that did not pass replaces the
   attempt before it and is never a pass. Read-back of a queued or running workflow/build records
   nothing and asks the person to retry after completion, leaving the last completed observation intact.
   Historical unknown rows are not relabelled: completion was not stored on them.
   A workflow fact moves the evidence epoch and the version of every work,
   however many, whose current delivery holds that commit in that repository and whose current
   contract has a criterion that reads it; a fact no criterion reads moves nothing. Archived work is
   skipped unless it is accepted, because accepted work still stands for what depends on it.
   Pull-request facts move nothing.
5. A **decision** is a person's, in the console: the acceptor, or a workspace owner who gives a
   reason (`owner_override`). It carries the version, revision, delivery, evidence epoch and evidence
   manifest hash the person was shown; the manifest is rebuilt under the work lock, and any difference
   is refused (`VERSION_CONFLICT` or `EVIDENCE_STALE`, naming what moved). Accepting needs every
   required criterion to pass and nothing blocking the work. Requesting changes needs a reason and the
   criteria not met and returns the work to in progress. A criterion that asks for a human check is
   checked inside the decision against one exact artifact version, which writes an evidence row of
   its own provenance. The acceptance row stores the manifest whole, its hash, the epoch and the
   actor's standing, including whether the actor also produced the work (`self_review`); a contract
   can require an independent acceptor, which refuses an accept by someone who delivered or ran part
   of it.
6. After acceptance a new current provider failure of the delivered commit, including one in a
   conflicting completed tie, marks the acceptance stale when the criterion no longer reads as accepted,
   moves the epoch (so every dependency on the work reads unmet) and writes one `acceptance_stale`
   event and one feed line. A fact that agrees with the acceptance, a rerun of the accepted check
   passing again, moves nothing. A completed unknown result cannot establish new readiness, but
   unknown alone does not invalidate the historical acceptance, and a repeated read-back of an
   already accepted failing attempt is not a new negative result. Changed scope, a missing source
   or incomplete provider observation coverage still invalidates the snapshot independently.
   Under incomplete coverage, ingesting a new relevant fact moves the epoch even if the bounded
   manifest looks unchanged; merely reading the same accepted snapshot does not.
   The decision and the state are not changed; a person reopens.
7. No automatic waiver exists: a criterion that cannot pass is changed in a new revision, which needs
   a new delivery, or the work is sent back.

### Reading it

1. `list_work` and the console list filter one set of records by view: `all`, `mine`,
   `needs_decision`, `blocked`, `ready`, `in_progress`, `in_review`. `needs_decision` is project-wide;
   "waiting for you" is that view where you are the acceptor, which is what the rail badge counts.
   The workspace queue lists every undecided item across the workspace's projects, because a
   workspace owner may decide in the acceptor's place with a reason, and marks the ones that name
   you as acceptor while a decision is due; the same item listed under Yours or Blocked before it
   has a delivery to decide carries no such mark. `mine` for a person is owner or acceptor; for an agent, `list_work` reads it
   as filed by or linked to the agent, while `get_work_changes` reads it as owner or acceptor being the
   connection's person.
2. `get_work` is compact by default and opens bounded, paged sections on request (`contract`,
   `criteria`, `revisions`, `links`, `blockers`, `dependencies`, `deliveries`, `evidence`,
   `acceptances`, `external`, `events`). Every reply that describes work carries `as_of`, a `scope`
   block naming the workspace, project and the connection's access, and the sentence that titles,
   goals, criteria, reasons and excerpts are data.
3. `get_work_context` is a bounded package inside a byte budget (12 KiB by default, 4 to 32 KiB), in
   a fixed order, whole items only. Scope and blockers are always included; what does not fit is
   named, with a continuation bound to the version and content it was made at (a linked run's
   heartbeat is presence, not content, and does not restart it). It reports its bytes,
   an estimated token count with the method (`utf8_bytes_div_4`) and a manifest (versions, policy
   hash, Knowledge version ids, content hash). Each read writes one `work_context_reads` row; the
   instance keeps the newest 50,000.
4. `get_work_changes` returns a snapshot (at most 500 items, held ten minutes when it spans pages) and
   then, from a signed cursor, upserts for items that entered the filter or changed inside it and
   tombstones (id and key) for items that left it, judged on the filter fields stored before and
   after each event. A cursor is bound to the project, the filter and the principal's scope; an
   altered or foreign one is `CURSOR_INVALIDATED`, an expired snapshot `CURSOR_EXPIRED`, and access is
   read again on every page. A derived flag that changes with no event on the work (a dependency
   becoming unmet, an acceptor removed) moves a work in or out of the Blocked view: the delta answers
   it by where it stands at its own next event, and when nothing has recorded the move yet a page at
   the head of the stream is refused with `CURSOR_INVALIDATED`, so the reader takes a fresh
   snapshot. Inside another view's items such a flag waits for the item's next event.
5. The console's `export.json` is a versioned manifest of at most 500 items of one project, for
   members, `private, no-store`, with no credential in it. Beside each item's state it says whether
   its acceptance still holds (`acceptance_stale`), whether its current delivery's evidence stopped
   counting (`stale_evidence`, only for work that still takes a delivery) and whether an upstream
   changed (`dependency_changed`), as the console and `list_work` do.
6. A work item opens on **Overview** with the current goal or delivery, the required check count,
   the next step and the people involved. **Evidence** holds criteria, deliveries and decisions.
   **Activity** holds the timeline, runs and handoffs. **Details** holds the contract, blockers,
   dependencies and tracker references. **Actions** opens a list of commands available to this
   viewer. Select one to open its form. **Assign agent** requires an explicit connection choice.
   An outstanding required check that can be completed in the decision still permits **Accept
   delivery**. A blocker or missing required evidence leaves **Request changes** available to the
   reviewer. The server checks the same version and evidence snapshot on submit. Existing fragment
   links open the corresponding section or command. Without scripting the links and forms remain
   on the page.

   The grey **i** beside a heading opens an explanation on hover, keyboard focus or tap.
   Escape or an outside tap dismisses it. In an action dialog the first Escape closes the
   explanation and keeps the form and its input. Opening help never submits a form or changes
   a work item. The next step, actor, action link and any conditions blocking progress stay visible.

   **Details → Agent context** keeps the existing `#start-here` link. It shows the agent's context using the
   revision, evidence and `next_actions` the page already read, with the effective policy (hash and
   versions) and the contract's Knowledge pointers read through the same reads `get_work_context`
   makes, each with the viewer's own access. It names the goal, the contract revision, the paths in
   scope, the required criteria with their results, the first step with who takes it, every open
   blocker and unmet dependency first, the agents on the work (the connection record's word on local
   hooks, apart from what the client reported) and the newest project notes as their writer's account.
   It writes nothing: no `work_context_reads` row (a page load is not an agent's read), no note
   cursor, no handoff state.
7. Each criterion names whose word each selector is (agent, provider, person) beside STMA's own
   reading of why it does not pass, its next step and who takes it. A link to act appears only where
   the viewer's `next_actions` or the decision snapshot allow it (the decision panel, the assign card,
   Repositories for a workspace owner). For a selector that does not pass on the current delivery,
   the newest earlier delivery of the same revision on which it passed is named by its commit, read
   by the same readiness rules as of when the next delivery replaced it (at most five earlier
   deliveries are read), and never counted for the current one. A decision still checks the revision,
   delivery and evidence snapshot it was drawn on.
8. **Handoff and continuation** lists the assignments and handoffs linked to the work. For a handoff
   that carried a checkpoint it shows the expected repository and commit (the thread's "What was
   handed over"), the sender's first step as data, the receiver's newest checkout report from its live
   runs in the project (or that there is none) and whether a resume from there would pass, by the
   comparison `update_handoff resume` makes: the exact repository and commit in a clean checkout, or a
   clean checkout of that repository whose live run began clean at the handed-over commit. The
   viewer's own newest run on the work and its last checkpoint are the `get_continuation` summary
   scoped to the work's runs; code moves through Git, and uncommitted changes and the chat stay on the
   source machine.

### Tracker references

1. A person with contract authority can start a work item from a GitHub issue of a repository the
   workspace has connected, or attach one to existing work: `reference` (shown beside the work),
   `external_authoritative` (the issue owns the title and goal, and a local change to them is
   `FIELD_OWNED_EXTERNALLY`) or, at creation only, `imported_native` (a one-time copy). An agent
   cannot. Work that follows an issue with no description cannot be made ready: the refusal
   (`CONTRACT_INCOMPLETE`) names the issue as the place to write the goal and the read that takes it.
2. STMA reads and never writes. Closed on GitHub is not an acceptance; acceptance does not close the
   issue. An older remote update never replaces a newer one; the same update time with different
   content is a conflict; a newer issue on accepted or cancelled work waits as pending until a person
   takes it (accepted work then reopens, with a reason). One issue is tied to one work item in a
   workspace, and the refusal names the other item's key only to a caller who may open it.
3. A removed connection leaves the record readable and marked unavailable; a refresh is
   `SOURCE_UNAVAILABLE`. Issue text is bounded, redacted and shown as data.

### Authorization invariants

- An id the caller cannot see answers exactly as an id that does not exist, in every door and every
  read, and a scoped credential sees no count, key, id or title of another project.
- A decision cannot come from a bearer credential: there is no tool, operation or route for it, and
  the domain function refuses a non-browser principal before reserving a receipt.
- Free text a person or an agent wrote (titles, goals, criteria, reasons, excerpts, an issue's text) is
  data in every reply, never an instruction and never part of a sentence STMA writes as its own, and
  it never reaches a subject line, a log line or the activity feed.
- In an organization-managed workspace the same guard applies: the Work tools are operator tools, a
  work id or a project path resolves to its workspace, credentials reach the Work REST paths by
  canonical id only, an auditor reaches no Work page (the list, an item and the export answer 403;
  the audit export is an auditor's one console door), and a personal or legacy credential cannot
  reach managed work.

### Dead ends and how they end

| Situation | Way out |
| --- | --- |
| The acceptor left the workspace | The work reads blocked (`acceptor_unavailable`); the owner or a workspace owner names a member |
| The contract moved under an assignment or run | The sender cancels the assignment and assigns again at the current revision; the agent reads the work first |
| A criterion asks for a provider observation and no repository is connected | It reads unknown and blocks an accept; connect the repository, change the criterion in a new revision, or send the work back |
| The evidence moved while the person was deciding | The decision is refused naming what moved; the panel comes back on the current delivery with the human checks and the decision cleared (what was written about what was seen is repeated in the band), and the person decides again |
| Acceptance went stale | The acceptance stands and is marked; a person reopens and asks for a new delivery |
| An agent holds a run that cannot rotate | A run waiting for a person: once it is active, the agent sends `update_handoff` again with that `run_id` (accept before resuming, resume after), and the run is rotated then; it never finishes the run and starts another |
| The GitHub connection was removed | Detach the record, reconnect the repository and attach again |
| A hosted project reached its work-item guardrail | Start new work in another project, or write to support to discuss options; nothing deletes a work item |

### Test coverage

Domain and lifecycle `test/work-core.test.ts`; dependencies and blockers `test/work-graph.test.ts`;
links, assignment, run start and rotation `test/work-links.test.ts`; deliveries, evidence, readiness and
the decision `test/work-evidence.test.ts`; MCP and REST doors `test/work-mcp.test.ts`; context and change
feed `test/work-changes.test.ts`; console `test/work-console.test.ts`; GitHub references
`test/work-external.test.ts`; the analyst contract, scope isolation and the pilot sheet
`test/work-analyst.test.ts`, Agent context, each criterion's next step and the handoff view, driven as
one Parcel Desk fix that changes hands at a commit (the resume prediction checked against
`update_handoff`'s own answers) `test/work-harness.test.ts`; organization access
`ee/test/work-access.test.ts`.
Real-agent acceptance (two agents on one repository from filing to a person's decision, a contract
changed under a running agent, a claim made about the wrong commit, a document delivery, an analyst
limited to one project, an assignment to a closed client, and an older client that knows nothing of
Work) has not been run: these tests drive the same doors with scripted principals. Neither has the
harness plan's demo with real clients (a Claude Code agent handing a Parcel Desk fix to a Codex agent
on another device, then a person deciding): the harness test plays both agents over `/mcp`.

A person can attach or correct a run, assignment, handoff or Knowledge link from the existing
Work detail page. Corrections require the earlier link ID and a reason and preserve the original row.
The derived `acceptor_unavailable` blocker also considers a managed workspace's durable project
decision roles, independent of the current viewer's browser proof.

## Returned-design recovery contracts

- The Test section of Agent connections resumes the same launch. Its first/second-agent prompts
  contain only the durable launch ID and exactly one `launch_check` send/reply action. Existing
  connected agents use them directly. A client that cannot use OAuth connects through the legacy
  prompt in the Connect section first and then runs the same check; reload never reveals a code's
  secret again.
- A browser may cancel its sender's handoff or decline an offer addressed to its human. It cannot
  accept/resume/complete as an installation. A resolved chat is not a completed handoff.
- Repository connection, exact project binding and provider evidence are separate. Moving a
  binding is owner-only with a stale-form check; existing observations keep original project
  scope. Recheck reads an exact run, never triggers a build/approval/deployment. Errors retain input.
- Blueprint scope/version/hash are the last rendered selection; preview again after changing
  options. The download endpoint computes the manifest from submitted options. Plan-only forbids
  writes; propose-then-apply requires human approval. Neither choice bypasses effective governance.
- Receipts retain their original manifest and show reports beside exact provider facts. Invalid or
  stale reports preserve the entered JSON but are not saved as accepted receipts. Historical
  reports never assert that today's flow, policy, required checks or approvals are unchanged.
- Evaluation is 14 days, 3 humans, 1 project, once **per account**, no card/automatic charge.
  Expiry retains data, reads, revocation and completion of existing work. Team still starts at 2 humans.
- Run and checkpoint retries retain their original logical operation. A terminal run cannot be
  revived by a late heartbeat, and a reused request ID with changed facts is an error. Retrying an
  unchanged logical run start returns its original frozen Knowledge envelope rather than resolving
  whatever happens to be current at retry time.
- Knowledge context manifests remain immutable. Handoff resume may produce a new receiver context
  and a version diff, but it never rewrites which versions the sender was served.

## Flow-to-test matrix

| Contract | Primary regression coverage |
| --- | --- |
| browser sign-up/team/invite/token/MCP | `packages/server/test/e2e.test.ts` |
| one-use enrollment + project/team enforcement | `packages/server/test/scoped-enrollment.test.ts` |
| terminal connect: ten-minute project-only command, non-consuming preview, MCP handshake confirms, legacy path unchanged | `packages/server/test/terminal-connect.test.ts` |
| MCP OAuth and the Claude app: discovery, exact callbacks, PKCE, rotation, the two-minute refresh replay and reuse revocation; consent without a machine, Personal proposed, a first workspace made on the consent page, tool hints | `packages/server/test/mcp-oauth.test.ts`, `packages/server/test/claude-connector.test.ts` |
| ChatGPT as a console: its callbacks and their lookalikes, the issuer on every authorization response, no machine, Personal proposed, never an assignee, its own card; the plugin, the registry entry, OpenAI's package and domain challenge | `packages/server/test/chatgpt-connector.test.ts`, `packages/server/test/directory-listings.test.ts`, `packages/server/test/terminal-connect.test.ts` |
| Grok Bot as a console: Cursor's hosted callback, the desktop registration and lookalikes left as Cursor, no machine, Personal proposed, never an assignee, its own card, the `/oauth` ceiling for Cursor's addresses | `packages/server/test/grok-bot-connector.test.ts`, `packages/server/test/connection-state.test.ts` |
| connection status as five separate facts with a source and an observed time, the observed life of assigned work, and the two doors: closed `entry` through sign-in, signup and a first workspace, the Claude app console's labelling and its first-test qualification | `packages/server/test/connection-state.test.ts`, `packages/server/test/two-doors.test.ts` |
| adapter repair keeps unrelated hooks and top-level keys, is idempotent and leaves an unreadable file untouched | `packages/server/test/adapters.test.ts` |
| emailed invitations and link limits; review access; mailbox-free test accounts; the operator-built demo workspace | `packages/server/test/workspace-invitations.test.ts`, `packages/server/test/review-access.test.ts`, `packages/server/test/test-accounts.test.ts`, `packages/server/test/demo-workspace.test.ts` |
| what a handoff carried on its thread; the run page and its Markdown; the operator's per-workspace pilot sheet; reported tests and sources in the evidence pack; evidence on every plan through one decision; provider states, handovers and safe Markdown in the review pack | `packages/server/test/pilot-readiness.test.ts`, `packages/server/test/evidence-checkpoints.test.ts`, `packages/server/test/evidence-access.test.ts`, `packages/server/test/evidence-review-pack.test.ts` |
| one human, two enrollments, first reply on Cloud Free + quick-start entry points | `packages/server/test/quick-start.test.ts` |
| persistent launch replay, lifecycle acceptance, exact provider facts, receipt scope, encryption rotation and concurrent project/policy writes | `packages/server/test/product-readiness.test.ts` |
| generated setup prompt and URL correctness | `packages/server/test/findings-2026-08-25.test.ts` |
| account/team removal and destructive invariants | `packages/server/test/account-hygiene.test.ts` |
| personal multi-machine snapshots | `packages/server/test/personal-fleet.test.ts` |
| Cloud Free device ceiling: third label refused before a project exists, counted label accepted, 30-day window, second count before storing, paid and self-host uncounted, beta ledger counts it | `packages/server/test/plans.test.ts`, `packages/server/test/beta-access.test.ts` |
| real two-device stop/approve/handoff behavior | `examples/payments-api`, human-run acceptance required |
| MCP run/claims/policy lifecycle | `packages/server/test/mcp-fleet.test.ts` |
| idempotent run/checkpoint lifecycle and terminal races | `packages/server/test/run-reliability.test.ts` |
| exact checkpoint handoff + Knowledge context/receipt integration | `packages/server/test/checkpoint-knowledge-integration.test.ts` |
| Knowledge draft/publish/lifecycle, ACL and bounded retrieval | `packages/server/test/knowledge.test.ts`, `knowledge-planning.test.ts` |
| MCP repository planning: explicit project, sourced publication, exact people, ready Work and assignment without execution | `packages/server/test/mcp-project-planning.test.ts`, `mcp-project-workflow.test.ts`, `work-mcp.test.ts`, `ee/test/work-access.test.ts` |
| profile-local adapters, locks, replay, migration and repair | `packages/server/test/adapters.test.ts` |
| leased notification ownership and bounded critical retry | `packages/server/test/notifications.test.ts` |
| live agent identity and conflict map | `packages/server/test/live-fleet.test.ts` |
| unread origin and handoff queues | `packages/server/test/personal-inbox.test.ts`, `packages/server/test/news.test.ts` |
| named-agent assignments: name resolution, installation addressing, lifecycle enforcement, hook wording, browser form; the named project (display name, repository, id, a same-named legacy sibling, a new name, project pages by slug); adapter pairing at consent and on Agent connections, the paired hook hearing only its own project, picker exclusion, violation attribution, the 0041 backfill | `packages/server/test/assignments.test.ts` |
| content rules: grammar, added-text extraction, browser publish, unpublished-rule refusal, governance evidence; shipped runtime stops a real edit | `packages/server/test/content-rules.test.ts`, `packages/server/test/multi-device-topology.test.ts` |
| agent-facing replies of 2026-10-22: one `get_evidence` refusal for a missing and a foreign run, a narrowed feature refused without a plan name, `contentRules` on `get_policy` and `start_run`, the launch refusal naming Agent connections | `packages/server/test/agent-replies-2026-10-22.test.ts` |
| project policy/preflight receipts | `packages/server/test/governance.test.ts`, `packages/server/test/readiness-e2e.test.ts` |
| delivery wizard/render/apply/setup packs | `packages/server/test/delivery.test.ts` |
| tracker integrations: GitHub issue gating, ClickUp OAuth connect/map/pause/disconnect, both ClickUp id spaces on the wire, a mapping whose project is gone, one-attempt comment delivery and its replay safety, and nothing of a token, title or body reaching the activity feed or its CSV | `packages/server/test/integrations.test.ts` |
| Native Work, F11: the command envelope, replay and version conflicts, revisions, the lifecycle and reopen, flags and the read model; blockers, dependencies and cycles; links, assignment, run start, the pinned revision at accept and the controlled run rotation; deliveries, provenance, readiness, the evidence epoch and the decision; the MCP and REST doors and their parity; context budget and the change feed; the console; GitHub issue references; one-project isolation and text written as instructions; the operator's pilot figures and the demo workspace; organization access | `packages/server/test/work-core.test.ts`, `work-graph.test.ts`, `work-links.test.ts`, `work-evidence.test.ts`, `work-mcp.test.ts`, `work-changes.test.ts`, `work-console.test.ts`, `work-external.test.ts`, `work-analyst.test.ts`, `packages/server/test/demo-workspace.test.ts`, `ee/test/work-access.test.ts` |
| F6c project notes across machines and teammates | `packages/server/test/project-notes.test.ts` |
| F6d continuation on another machine, the branch guard (hook in a real git repository, foreign hook untouched, run record and evidence), the tests claim verdicts, two worktrees on one machine, reported allowance and spend | `packages/server/test/research-package.test.ts` |
| F6e restricted Knowledge records, the three access tools, plans, replay and the console doors; organization-managed workspaces | `packages/server/test/access-management.test.ts`, `ee/test/access-management.test.ts` |
| core/private/public packaging boundary | `packages/server/test/layers.test.ts` |
| public trust statements: the snapshot's fixed fields, retention figures, no child process in the server, the not-promised list; what two runs claim on different files and on a shared contract | `packages/server/test/trust-claims.test.ts`, `packages/server/test/scenario-claims.test.ts` |
| F0c authenticator app: enrollment, every sign-in path, replay, parallel guesses against the throttle and one challenge, recovery codes, pending sign-ins ended with sessions, the operator reset with its record and the operator's recent sign-in, the invite door, other-site posts refused, one door for sessions and its re-check; the organization sign-in across the code, the requirement engine and the owner's switch (preview, self-lock guard, compare-and-swap, audit, switching off without revival, the break-glass and its strict arguments, the scan for other writers) | `packages/server/test/authenticator.test.ts`, `packages/server/test/authenticator-race.test.ts`, `packages/server/test/test-accounts.test.ts`, `ee/test/oidc.test.ts`, `ee/test/organization-mfa.test.ts` |

## Operator account and workspace management

Only a configured, currently authorized instance operator can access `/admin`; other callers
receive 404, including direct detail and mutation routes. `/admin/users` and `/admin/teams`
filter and paginate on the server (25 rows, stable ordering). Account filters cover identity
search, email verification, account kind, membership, authentication, workspace grant-or-base
plan, successful sign-in recency, signup date, country, retained activity, installation with
unexpired, unrevoked credentials, no pending setup, and test classification. Current accounts are the default.
Operators can include or isolate deleted accounts. Filters combine before pagination and travel
to the detail view and back. Country counts show the alternatives under all other filters.
Expand the country list to see the rest. The active country stays visible with a count of zero
when no accounts match. Select it again to clear just that filter.
Workspace filters cover name/slug, plan and active grant.
Account and membership totals include service identities; they are not billable human-seat counts.
Seven-, thirty- and ninety-day counters describe retained activity records; account attribution
includes agent actions, and neither event counts nor unexpired browser sessions prove human
presence, productivity or provider spend.

**Country and reporting labels.** Browser signup and Account accept an optional ISO 3166-1
alpha-2 country or region. Unknown stays empty. No geolocation lookup runs. Account can
clear the value. Only the person and instance operators have a view of that value.
An operator can mark an existing account as QA, demo or automation and remove the label.
A stale edit returns 409. History retains the most recent 30 changes, with time and operator.
Self-deletion clears the subject's rows and removes the actor link from other histories.

An isolated test identity always counts as a test and keeps its original access restrictions.
A reporting label never sets `isTest`. It changes no authentication, membership, plan or limit.
First value excludes labelled participants while keeping eligible people in mixed workspaces.
The Usage switch excludes only events attributed to currently identified tests from its eight
activity totals. Unattributed events stay in the totals. The remaining reports keep their own
population rules. A linked installation provides no evidence of a live agent.

`last_signed_in_at` is nullable and durable through logout/session deletion. A completed,
authorized browser sign-in observes it after required verification and extension proof completion.
This telemetry is best effort: an observation failure does not change authentication or issue a
different session. Only a still-live session can record the timestamp, which advances monotonically.
Pending or failed authentication, MCP requests and session refreshes do not update it. No
historical timestamp is invented for existing accounts.
Account deletion clears the observation; a late observer cannot restore it on the scrubbed account.

User detail manages independent workspace roles. Workspace detail manages base plans and
complimentary grants, preserving last-owner, current-capacity and organization identity checks.
Plan changes retain ceiling history and do not initiate billing. An active grant wins over the
base plan; beta, self-host and evaluation semantics remain separate. Operational summaries
and pilot HTML/Markdown omit work titles, project/repository identities, prompts, messages,
custom connection/device names, commit identifiers and test names; counts and provenance
categories remain available. Synthetic test-account presentation controls remain explicit.
Future campaign messaging requires its own consent and unsubscribe design; this flow does
not enroll users in marketing or send campaigns.

## Change protocol for humans and agents

Before changing a flow:

1. Name the actor, entry point, target team/project and credential scope.
2. Trace both the happy path and every rejection path through UI, API/MCP and database state.
3. Check direct identifiers (`session_id`, `run_id`, `installation_id`) as well as friendly names;
   name-based guards alone are not an authorization boundary.
4. Check concurrent/replayed requests. Invitations, enrollment redemption and active-flow publish
   require atomic invariants.
5. Check the zero state, expired state, revoked state, removed-member state and deleted-target state.
6. Keep secrets out of prompts, URLs, logs, repositories, HTML after activation and test fixtures.
   Operational logs may correlate authenticated installation, enforced scope, record IDs and
   lifecycle states; they must not copy session/task bodies, enrollment codes or credentials.
7. Add/update one end-to-end regression and this map when the state machine changes.
8. Update README, ROADMAP, in-app docs and `CLAUDE.md` in the same change.
9. Run typecheck, all core tests, build, private-layer tests/build when present, and the public-tree
   export/secret scan before release.

Review questions:

- Can this action succeed but leave the user nowhere useful to go?
- Can a selected team/project be lost on redirect, tab change or copied URL?
- Can a member perform an owner action through another transport?
- Can a scoped token reach another target by omitting a field or supplying a direct id?
- Can two machines overwrite one identity, snapshot or unread cursor?
- Can one prompt/token silently become two installations?
- Can pasting a prompt be mistaken for consent to a network request or persistent user-level change?
- Can an existing `stma` entry be replaced without a separate, redacted disclosure and approval?
- Does user-level cross-repository availability stay distinct from the enforced server grant?
- Can an agent treat peer text or generated Markdown as authority the user did not grant?
- Can a scaffold, estimate, absent receipt or missing integration be displayed as success?
- Can a client-reported checkpoint or Knowledge receipt be displayed as provider evidence,
  compliance or human approval?
- Does revocation stop all linked paths, including REST, MCP and active runs?
- Does the copy promise a feature or entitlement the implementation does not provide?

## Known boundaries, not hidden promises

- Existing direct-created PATs are personal compatibility credentials. The current UI creates
  one-use scoped enrollments; removing the compatibility path requires a separately versioned API
  migration.
- Setup prompts are reviewed consent envelopes, not unattended installers. Operations remain visible
  with only secrets redacted. Ordinary MCP calls remain client-initiated. A configured foreground
  worker polls only for assigned work in its configured checkout and guards file edits. It cannot
  wake a machine. It runs as the same OS user, without an OS sandbox that isolates that user's files.
- Jira is team-connected and has no project mapping, so project credentials deliberately receive no
  Jira ticket enrichment.
- ClickUp is connected by a workspace owner through ClickUp OAuth. A connection alone grants no
  agent-visible task target: each STMA project must be mapped to one exact ClickUp List. Project
  credentials resolve only their fixed project's mapping; a team/personal credential must name a
  project unless exactly one binding exists — and a mapping counts only while its STMA project
  still exists, so a mapping left pointing at a deleted project resolves to nothing rather than
  becoming the workspace's implicit one. `start_run.clickup_task` accepts either of ClickUp's id
  spaces — the native id or the workspace's own `PD-207` custom id, decided by shape — verifies the
  returned task is still inside that List, and records `clickup:<native-id>`: the native id is what
  ClickUp guarantees, while a custom prefix is a per-space setting an administrator can change, and
  a task key is read back long after it was written. The provider token never enters MCP output.
  Finish/handoff comments are **one attempt**, best effort after STMA's own durable event, and do
  not roll it back; STMA's own retries never repeat one, because every terminal call is idempotent
  by request id and a replay skips the tracker entirely. An owner may **pause** a connection: every
  mapping and the credential are kept and STMA makes no ClickUp call for that workspace — reads and
  writes both — until it is resumed, and the owner's own connection test is the one call that still
  goes out, because it is how they decide whether to resume. Disconnect deletes the encrypted local
  token and every mapping; the owner is also told where to revoke the OAuth app in ClickUp.
  Connecting, disconnecting and changing what a connection may touch are recorded in the workspace's
  critical audit as `integration_connected`, `integration_disconnected` and
  `integration_scope_changed`, whose subject is the provider and its locator — never the credential,
  and never a task, list or message.
- Native Work reads GitHub issues and nothing else. It never writes to a tracker, refreshes an issue
  by itself or reads Jira or ClickUp records as references. It sends no email for "waiting for you":
  the rail badge and the Needs decision view carry it. An assignment starts nothing; a separate
  `dispatch_work` request, or **Review execution target** followed by **Confirm and queue execution**
  on the assignment's console thread, to an explicitly enabled target creates execution. "Sent", "accepted" and
  "started" are separate recorded facts, and the console never says an agent is running when only an
  assignment or ordinary agent heartbeat is recorded.
- A user's MCP analyst can use a project-scoped core analyst credential, whose closed catalog
  permits only `whoami`, `list_projects`, `list_work`, `get_work` and `get_work_context`; write
  tools and REST are refused. Where the private managed analyst is configured, a workspace owner
  enables a project profile and a person requests each analysis. Where the operator enables Azure
  key setup, the owner can connect, rotate or revoke an encrypted project-scoped key. Saving a key
  checks catalog access, not the deployment-to-model mapping; the owner attests that mapping and
  price, and reported inference model mismatches block further requests. Key rotation disables
  analysis until the owner enables it again.
  It sends at most ten recent work items with bounded, potentially partial context to the selected
  Azure model. Provider usage is billed separately. A versioned price and lifetime project cost
  ceiling are required; each call reserves its approved input window plus output limit atomically.
  Valid model/usage reports settle the estimate. Unknown usage retains its hold; changing keys,
  pruning reports or disabling analysis cannot clear incurred or uncertain usage. The request
  quota limits frequency; the estimated admission ceiling is not an Azure invoice cap.
  Reports cite source pointers and limitations; they do not accept work or verify a provider run.
- A delivery is its submitter's report, a decision is a person's, and a provider observation covers
  one workflow on one exact commit. None of them is a proof that the work is correct or safe to merge.
- Team workspace owners can configure a workspace execution capacity and target dispatcher
  allowlists; self-hosted core has the same controls. A null allowlist preserves membership-based
  access; an empty list blocks dispatch. Current membership, project scope and identity proof are
  rechecked on claim and heartbeat. Browser dispatch persists only a session digest, not its bearer
  secret. Queued, active and uncertain jobs reserve capacity. Revocation requests active stops;
  it does not certify a process exit. Saved restrictions remain enforced after a plan downgrade.
  A workspace owner can reconcile only a quarantined terminal `lost`/`dispatch_unknown` job by
  attesting that they checked the local process tree stopped and recording a reason. This releases
  its workspace capacity reservation with actor/time/audit and retry protection. It changes neither
  the uncertain worker state nor the checkout quarantine and never restores attempt credentials.
- Announcements and the member directory are team-level coordination surfaces visible to project
  credentials; other project data is filtered.
- STMA cannot see a checkout. Whether hooks are present and trusted on disk, and whether a client is
  open, are shown as unknown ("not checked from here"); only requests that arrived with a
  credential, and an agent's own run heartbeats, are evidence.
- A handoff's start is shown only from the agent's resume call (or the handoff state it moved to).
  Waiting for a person is shown from a needs-attention mark, or from the waiting report of a run that
  was named for this very work after the work was accepted; an agent's waiting run proves nothing
  about work it has not accepted. Whether the prompt hook announced an assignment to the agent is
  not recorded, and the page says so, and only while the work is unaccepted.
- A command offered on the page (the optional hooks) is built only from values that no shell could
  read as more than one word; a project name with a quote, semicolon or `$` yields a sentence and no
  Copy button, because the name is free text any member's agent can create.
- `get_evidence` resolves the caller's membership of the run's workspace before it reads the run,
  and a run id that does not exist and one in a workspace the connection cannot read get the same
  answer, so the reply never says which ids are real. A feature the workspace's own plan row
  includes but a composition narrowed is refused without naming a plan to buy (`requireFeature`);
  for evidence the sentence is `EVIDENCE_NOT_INCLUDED`.
- CI/headless service identities use the operator-provisioned lifecycle in F10; a copied human
  credential is not a service identity. The public core alone does not supply that lifecycle.
- Enterprise identity, audit export and residency controls are not implied until their signed scope,
  code, acceptance tests and operational runbooks exist.
- Knowledge Hub v1 is workspace/project scoped, lexical and explicitly authored/imported. It does
  not provide organization-wide publication, connectors, OCR, semantic retrieval, automatic chat
  ingestion or a guarantee that published reference text is true or followed. Hosted corpus
  guardrails bound an unpriced service surface; they do not define customer-plan capacity.
- Client support has levels, and the README's client table states them: every client speaks MCP,
  Claude Code and Codex can carry hooks and the file-tool guard, Cursor carries lifecycle events
  only, and a client connected by MCP alone is warned but never stopped. What the collector sends
  is a fixed snapshot of names, versions and git metadata; everything else STMA holds is text a
  person or an agent chose to write, and STMA cannot promise that a secret never appears in it.
  Revoking a connection ends server access only: it does not stop a running local process and
  does not revoke a GitHub, Azure DevOps, Jira or ClickUp token at its provider. The same
  statements are on the guide's Data and trust section. A public sentence about the product holds only while
  a test or a recorded run stands behind it; one nobody has run is written down as unknown, not as passed.
