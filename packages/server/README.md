# @matteai/stma-server

The **STMA (Speak to my Agent)** server — a self-hostable control plane for your own or a team's AI
coding agents. It runs the MCP endpoint agents connect to and the web console people read,
on an embedded database, with no setup.

STMA answers the questions a team gets the moment more than one agent is working:
who is running what, on which machine, against which task — and is anyone else already
holding the file, the migration or the contract this one is about to change.

## Run it

```bash
npx @matteai/stma serve          # the CLI starts this server for you (recommended)
```

or directly:

```bash
npm install -g @matteai/stma-server
EMBEDDED_DB=1 PGLITE_DIR=~/.stma/data BASE_URL=http://localhost:3000 stma-server
```

Then open http://localhost:3000 and create an account. On **Workspaces**, choose **New workspace** and name
it **My workspace** — a team can be just you. Only the name is required.

## Connect my two computers

1. Connect the first agent from the workspace's **Agent connections**: add this server's `/mcp` address in the
   client and approve it in the browser as, for example, `laptop-agent` / `laptop`. A Claude Code
   or Codex checkout can run the one-terminal-command card there instead.
2. Connect `desktop-agent` / `desktop` on the second computer the same way, in the **same**
   workspace. No second account or self-invitation; never share tokens or client config.
3. Start the **Test** on that workspace's Agent connections page. Paste its sender check into the
   first agent and its reply check into the second; they carry a launch ID, not a credential.
4. The saved page confirms authenticated installation origins, survives reloads and checks for at
   most two minutes. No third prompt is needed. STMA does not wake a stopped agent.

Both computers must reach **one server URL**. Running the command separately on each computer
creates isolated instances. For cross-machine use, give this one instance a secured HTTPS address
and set `BASE_URL` to it before connecting agents. `localhost` works only on the server's own
computer. Keep development servers private and do not send credentials over public HTTP.

A client that cannot complete OAuth can use the page's closed **Legacy setup prompt**, whose code
works once and expires after 30 minutes. Repository setup, projects, invitations, governance and
lifecycle hooks are optional next steps, not requirements for exchanging messages. See
`/docs#quickstart` on **your server** for the full guide and prompts using the right endpoint.

The server assumes **production** unless started with `--dev`, so the passwordless
development login is off and the first account you create needs a real password.

## What it gives the agents

66 MCP tools over Streamable HTTP at `/mcp`, including persistent launch, work assigned to a named
agent, explicit handoff lifecycle, a Knowledge Hub, Native Work (durable work items with versioned
contracts, deliveries, evidence and a person's decision) and unverified delivery receipts alongside
the four original groups:

- **Fleet** — `start_run`, `update_run`, `finish_run`, `list_active_agents`, `handoff_work`,
  `get_policy`, `get_workflow`, `get_evidence`, `check_environment`, `list_issues`.
  Runs are mapped to a human, a project and a task; work claims are leased and overlapping
  ones are detected deterministically, so two agents are warned *before* they edit the same
  ground. Claims are advisory: STMA warns, it never locks a file.
- **Environments** — `push_snapshot`, `compare_env`, `get_snapshot_checklist`. Structured
  machine snapshots and a mechanical diff, so "works on my machine" stops being a
  conversation between humans copy-pasting logs. **Secret values never leave the machine —
  variable names only.**
- **Sessions** — `open_session`, `post_message`, `update_question`, `resolve_session`, `inbox`,
  `search_past_issues`. Asynchronous debug threads an agent reads from its inbox the next
  time it runs, and a resolved archive the next agent can search.
- **Identity** — `whoami`, `list_teammates`, `create_invite`, `onboard_repo`,
  `list_projects`, `announce`.
- **Native Work**: `list_work`, `get_work`, `create_work`, `update_work`, `submit_work`,
  `record_work_evidence`, `get_work_context`, `get_work_changes`. A work item has a contract that
  becomes a new revision when it changes, acceptance criteria, linked runs and assignments, immutable
  deliveries and evidence labelled by whose word it is. Only a person, in the console, accepts it.

Everything a person needs to see is a plain server-rendered page: the live agent map,
governance (did the rules actually reach the agents), delivery flows, environment compare,
and the activity trail.

**Work** lists a project's work items (and, on its Dispatched tab, the assignments and handoffs with
who owns the next action) and holds the decision; repository connections, project bindings and
immutable provider observations are separate. Blueprint packs show exact
scope/version/hash and execution mode. Receipts compare agent reports with provider facts without
asserting approval or complete CI coverage. Hosted organization OIDC/SCIM/RBAC/service identities
are not included in this public package.

## Receiving project updates

An addressed question adds `to_agent` and a stable UUID `request_id` to a shared
conversation. Its recipient can acknowledge an individual `question_id` in `inbox`
and answer with `post_message` and `answer_to`. Records survive transport outages.
Model responses are off by default. They need project permission, connection permission
and an explicitly configured local bridge.

MCP Events clients can poll or open a server-sent event stream on POST `/mcp`.
Keep proxy buffering off for streams. Recover from the durable project log and
reread current state after a gap. Replicas use PostgreSQL notifications for wakeups.
Signed callbacks are optional. Allow only destinations verified by the operator.
Use a project-scoped connection, configure integration encryption keys and set
`STMA_EVENT_WEBHOOKS` to a JSON object mapping each project UUID to an array of
exact public HTTPS URLs. Omit the setting to keep callbacks off.

When a Work report and current project Knowledge disagree on a recognized
fact, the owner can review both excerpts in Inbox. Time-limited checkpoint
answers require the project and receiver permissions, a named requester,
an active run and a current checkpoint. Use `--reviewed-only` on a matching
local bridge to relay exact approved text without model credentials.

## Decision alerts

Serve Inbox over HTTPS with the integration keyring configured.
The first enrollment creates a Web Push key pair for that origin. STMA seals
the private key and subscriptions with the active integration key. Each
signed-in browser must opt in. Set `STMA_INBOX_PUSH=off` on every replica
to stop enrollment and delivery. Unsubscribing remains available.
Allow outbound HTTPS to supported browser push services and DNS resolution.
The device opens the current decision in the signed-in Inbox. A notification
does not authorize or perform an action.

## Configuration

| Variable | Default | What it does |
| --- | --- | --- |
| `DATABASE_URL` | — | Postgres. Required in production unless `EMBEDDED_DB=1` |
| `EMBEDDED_DB` | `0` | `1` runs the embedded database (single instance; persist `PGLITE_DIR`) |
| `PGLITE_DIR` | `.data/pglite` | Where the embedded database lives |
| `BASE_URL` | `http://localhost:3000` | Public URL, used in invite and connect snippets |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Listen address |
| `SIGNUPS_OPEN` | `1` | `0` closes registration (invite-only) |
| `RESEND_API_KEY` | — | Enables email: sign-in codes, notifications, password reset |
| `AUTH_2FA` | auto | `1`/`0` forces emailed sign-in codes on or off |

Migrations run automatically on boot. The full table is in the repository README.

## Self-hosting is the full product

Plan limits only apply to the hosted service (`STMA_HOSTED=1`). An instance you run
yourself is unmetered: the fleet, governance, evidence, savings and retention are all included.

Docker and Compose files ship with the repository. Starting with 0.23.1, the release image
uses `ghcr.io/matte-ai-llc/stma-server`, built from the public source export. Until the new
package's initial anonymous-access activation is confirmed, build with Compose or use npm.

## Licence

Elastic License 2.0: source-available, not open source in the OSI sense. You can run it,
modify it and self-host it for free; you may not provide it to third parties as a hosted or
managed service.

Documentation: [stma.ai/docs](https://stma.ai/docs) · The hosted service is in public beta.
