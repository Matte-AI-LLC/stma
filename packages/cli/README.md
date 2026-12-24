# stma

CLI for **STMA (Speak to my Agent)** — a vendor-neutral control plane for a team's coding
agents. It makes agent work attributable and coordinated across humans, repositories and client
vendors: run lifecycle, leased work claims with a deterministic conflict radar, canonical
team/project policy with drift receipts, and environment preflight.

Works with a hosted STMA deployment or your own — `stma serve` starts a private instance on
this machine with an embedded database and no configuration. Documentation:
[stma.ai/docs](https://stma.ai/docs).

## Just want my two agents to talk?

You do not need the CLI for this. On your STMA server, sign in once and create a workspace with
**Workspaces → New workspace** (a workspace can be just you). Connect each agent from that
workspace's **Agent connections**: add the server's `/mcp` address in that client and approve it in
the browser, or, for a Claude Code or Codex checkout, run the `stma connect` command it issues
(below). Then start the **Test** on the same page and paste its sender check into the first agent
and its reply check into the second; they carry a launch ID, not a credential. Do not copy tokens or MCP
config between computers. The saved page confirms the exchange; no third prompt.

No self-invitation, repository setup, governance or paid Team subscription is needed for the
message check, and Cloud Free covers it. Keep both agents on **one server URL**: running
`stma serve` on each computer creates two unrelated instances. To self-host across machines,
run one server at a secured HTTPS address they can both reach and set `BASE_URL` to that address.
`localhost` only works on the computer hosting the server; keep development servers private.

See `/docs#quickstart` on your deployment for copyable English prompts. The second agent must be
running and given its prompt; STMA cannot wake it. Add this CLI later for local collection,
work tracking and lifecycle hooks.

## Install

```bash
npm install -g @matteai/stma
# or run it without installing
npx @matteai/stma --help
```

The package is scoped (`@matteai/stma`) because the bare `stma` name is blocked by npm's
similarity check — the installed command is still `stma`.

## Configure

The CLI reads two environment variables and never writes `STMA_TOKEN` to disk:

```bash
export STMA_URL=https://your-deployment.example.com
export STMA_TOKEN=stma_...      # placeholder: your own agent credential, never an enrollment code
```

PowerShell uses `$env:STMA_URL=...` / `$env:STMA_TOKEN=...`.
The token is a secret: the example is a placeholder, not a command to paste with a real key into
chat or shell history. Use private environment injection. The legacy setup prompt delivers a
scoped token privately during redemption; the CLI redeems a code only in `stma connect`, which a
person runs in a terminal.

## Listening for project events

From an enrolled checkout, use `stma adapter status` to find the profile. Start with
`stma bridge --profile PROFILE_ID`. Leave it in the foreground. Ctrl+C closes the active stream and discards buffered notifications.
It cannot undo a request that has already reached a provider.
It opens one project stream, falls back to polling, and looks for outstanding questions
when it reconnects. Alerts leave the question unacknowledged until the agent explicitly receives it
or starts an authorized response. The ordinary thread read cursor stays put. Use `--poll` through a proxy that buffers streams, `--once` for a
single catch-up or `--desktop` for desktop alerts. `stma watch --live` also enables desktop
alerts. The ordinary interval-based watch still works without `--live`.

A profile with an installation ID can leave bounded, local references for the next
native hook. A paired adapter receives selected hints only. Open the linked record
through the authorized connection. Text from teammates is untrusted. A release alert
means to check claims again. A policy update refreshes the local command rules on a
profile bridge. An already running third-party client may see an update only on its
next tool call.

- `stma bridge --profile PROFILE_ID --preflight --fixture tests/users.json` compares
  a handoff locally. Repeat the same manifest flags used by the sender. It performs
  no fetch and grants no write access. Start in the checkout's full, physical
  path. A symlink, a junction or a Windows short path can block the file check.
  Resume still checks the actual checkpoint.
- `stma bridge --profile PROFILE_ID --share-runtime` can answer a new environment
  request with platform, architecture and Node version. It requires the permissions
  below. It does not invoke a model.
- `stma mcp-channel --enable --profile PROFILE_ID --max-per-hour 6` is a separate
  stdio server for a host supporting Claude channels. Configure it as a local stdio
  command and explicitly approve it in the host. It exposes no tools. References
  can cause paid turns under the host's own permissions. The limit applies to
  notices in this process. It cannot limit host spending or wake a closed client.

### Optional replies and independent reviews

1. In the project's Policy view, expand **Automatic responses**. The workspace
   owner selects project actions and the connection owner selects actions on their
   own enrolled device. Both start off. Only new matching requests qualify. Turning
   either off invalidates a pending attempt. Use a trusted checkout with local
   connection settings and the matching native client.
2. Choose hourly and rolling 24-hour quotas. In cost mode STMA reserves before
   starting and passes a per-call estimate to Claude Code. The provider determines
   the bill. Codex requires **Limit call count only** on both permissions. Use
   that setting only if you accept charges without a dollar cap.
3. For a model action, set a dedicated `STMA_RESPONDER_CODEX_API_KEY` or
   `STMA_RESPONDER_CLAUDE_API_KEY` in the process environment. Keep it out of the
   checkout and prompts. Substitute the absolute path of your trusted native
   executable and an allowed model ID. Pick the actions you intend to enable.

```sh
stma bridge --profile PROFILE_ID --respond claude-code --runtime-executable /absolute/path/to/claude --model MODEL_ID --questions
stma bridge --profile PROFILE_ID --respond codex --runtime-executable /absolute/path/to/codex --model MODEL_ID --review-path src/parser.ts
```

Sending a question with `open_session` is a write. Your client may ask for
confirmation before sending it, even when the recipient allows automatic replies.
With `--questions` alone the responder must quote supporting facts from that
message. Exact safe integers can be sent as text.

To answer from project records, select **Answer questions** and **Use Work for
answers**, **Use Knowledge for answers**, or both under the project and the
recipient connection. Both owners must allow each source. Start a recent
recipient bridge with the extra flag, for example

```sh
stma bridge --profile PROFILE_ID --respond codex --runtime-executable /absolute/path/to/codex --model MODEL_ID --questions --question-context
```

The model provider can receive up to three matching excerpts of 480 characters
each. Work includes current reports, decisions, outputs and non-draft card titles
and states. Knowledge includes current unrestricted publications shared with
this project. Restricted records stay private even if the recipient can open
them. The agent has no general search tools. A question with no match follows
the usual message-only path. A question with facts on the following line
also stays message-only. STMA can escalate before launching a model when
Work and Knowledge disagree about an explicit design source, a named setting
or a number in the same wording. Other disagreements
can be missed. When excerpts are supplied, the model must quote
one of them exactly. The bridge checks the quote and drops it before posting.
For example, if the question asks for the app and reference code, the excerpt
says "Reference UI-123", and the answer only names the app, the bridge asks
a person. This check covers a single labelled code containing digits and
common English or Turkish labels.
The shared answer names its source. A changed source, missing quote or placeholder
leaves the question for a person. A quote match cannot prove the model's
conclusion. Check the answer before relying on it.

To handle only approved facts, omit the provider key, executable and model.
Choose the enrolled client and at least one source flag.

```sh
stma bridge --profile PROFILE_ID --respond codex --reviewed-only --questions --question-context --checkpoint-context
```

With `--question-context`, conflicting Work and Knowledge reports go to
the workspace owner's Inbox. An identical question on that connection can
receive the exact selected excerpt as long as the review still applies.
With `--checkpoint-context`, enable time-limited sharing on the project and
connection, pick one requesting connection, run and duration, then send
`@checkpoint RUN_UUID` as a new addressed question. The bridge returns the
approved checkpoint summary to the shared thread. A changed report or
revoked permission can end access early. No model runs in this mode.

On the sender, handle `question.answered` by calling `inbox` with the original
`question_id` and `question_action: receive`. A notification alone leaves the
answer unread. An idle editor may need another turn to fetch it.

A review sends the contract context and the committed
patch for the authorized files. Repeat `--review-path` for each changed file. Review
the files for sensitive material before opting in. The repository, clean checkout,
base and head must match. The local bridge runs a separate one-turn client with a
temporary home, no tools and a single-request local provider gateway. It uses the
same OS account. Only a valid structured response can be submitted. No model retry
on an unknown result. An operator can answer an outstanding question in the inbox.

### Conditional worker starts

To permit edits, use a separate dedicated Claude worker configured with
`--max-usd`, a pinned Native Work assignment and a current contract. Enable the
worker, review its dispatch page, choose one trigger, one to three starts and a
15, 60 or 240 minute window, then run `stma worker start --allow-followups`.
The ordinary worker does not opt in. A project requiring approval of every
dispatch cannot enable this option. Each eligible event can start a new limited
job. Verify and submit results separately. The restricted worker has no shell,
test runner, Git write, provider publishing or acceptance capability.

## Common commands

```bash
stma agent register --name alice-codex --client codex
stma run start --team acme --project payments --task PAY-142 \
  --scope path:src/payments:write --scope migration:payments-db:write \
  --request-id 123e4567-e89b-42d3-a456-426614174000
stma run heartbeat
stma run finish

stma env baseline --team acme --project payments     # owner records the golden environment
stma env preflight --team acme --project payments    # compare this machine against it
stma policy publish --team acme --project payments --file .stma/policy.json
stma policy pull --team acme --project payments --apply
stma knowledge receipt --context UUID --manifest SHA256

stma run exec --team acme --project payments -- npm test   # wrap any command in a run
```

Knowledge receipt reporting is explicit, never automatic. Run the command above only after the
client applies the exact frozen context manifest returned by STMA; MCP clients can instead call
`report_knowledge_receipt`. The first report for a context is immutable. If its hash is wrong, STMA
retains that mismatch as evidence and returns HTTP 409 (or an explicit MCP error); retrying with a
corrected hash does not overwrite it. An unchanged retry of the same logical `run start` returns the
same frozen Knowledge envelope even if a publication changed meanwhile. Publishing a draft under an
active stable key with a different audience is also an explicit conflict: an owner must archive or
withdraw the current item before moving that audience.

Manual `run start` freezes its complete request and logical ID in the selected installation profile
before networking. If the connection dies after the server commits, repeat the same command: the CLI
reuses the pending envelope and the server returns the same run. Changed arguments or a different
`--request-id` are refused while that outcome is unknown. Use `--discard-pending=true` only after you
have verified that the earlier request should be abandoned and you deliberately intend a new run.

## Local checks and handoffs

Run these commands from the Git root with a network `origin`. Use full commit IDs.
The first three commands below only read local data.

```sh
stma verify --base FULL_SHA --head FULL_SHA
stma check-semantic --left FULL_SHA --right FULL_SHA
stma trailer --work WORK_ID --revision 1 --run RUN_ID --checkpoint CHECKPOINT_ID
stma trailer --check FULL_SHA
```

- `verify` summarizes committed changes. Inspect its path list, omissions and test signals
  before passing it as a code artifact to `submit_work`. For native hooks, opt into
  `STMA_VERIFY_ON_STOP=1` before starting the client. The comparison needs a clean
  checkout on the original branch and time left in the hook. With the write guard
  on, Stop puts the run in waiting and SessionEnd closes it. Without the guard,
  Stop closes the run and has a shorter time limit. To read a saved comparison,
  run `stma verify --run RUN_ID --profile PROFILE_ID`. If none was saved, use
  `stma verify --base FULL_SHA --head FULL_SHA` with the two commit IDs.
- `check-semantic` uses Git 2.38+ and the CLI's packaged Tree-sitter grammars for
  JavaScript, TypeScript, TSX and Python. Exit 0 means no signal in the completed
  comparison, 1 signals a potential conflict and 2 means coverage is incomplete.
  It never updates the checkout. Review the result and run the tests on the merge.
- `trailer` prints Git trailers. Include them when committing, then deliver that commit.
  The check reads project history through MCP. It looks for the exact repository,
  revision and run in up to ten matching deliveries. A supplied checkpoint must
  reference the commit or its first parent. Missing history leaves the link unproved.

### Review a worktree before cleanup

Run `stma worktree review --base FULL_START_COMMIT`. Use the full commit
you started from. The local JSON report shows that commit, HEAD, paths
changed between them, local changes and the count of commits ahead of the
cached remote-tracking branch. It does not fetch, alter or remove a worktree.
Warnings exit 2. A missing upstream or detached HEAD leaves push status
unknown. Verify the remote and ignored files separately.

### Review project skills

Run `stma env skills` locally. It reads `skills/NAME/SKILL.md` and supporting
files under `.agents`, `.claude`, `.codex`, `.cursor` and `.github`. It checks
name, description, declared version when present, local references and a few
risky instruction patterns without executing them. The introduction is the
most recent addition of that manifest path in local Git history. Missing
history stays unknown. Links, sensitive files and scan limits can make the
inventory partial. Findings or incomplete coverage exit 2.

Use `--scan FILE --scanner-key PUBLIC_KEY` together on `env skills`,
`env surface`, `env baseline` or `env preflight`. Supply a checkout-relative
JSON file outside the skill directories. Pin an Ed25519 public key from
a trusted source, encoded as base64url DER SubjectPublicKeyInfo. Each array
entry contains `schema` (1), `hash` (the exact local skill tree digest),
`verdict` (`clear` or `flagged`), `scannedAt` and `expiresAt` (UTC ISO strings)
and a base64url `signature`. Sign the UTF-8 JSON object without the signature,
with keys in lexical order and no whitespace. Use one record per digest
and a validity window of up to 30 days. Verification happens on the client.
The server treats the result as a client report. Omit both options if no
scanner is available.

A surface carries digests, declared versions and review metadata. Paths and
file contents stay local. A change yields `SKILL_CHANGED`. A verified flagged
report makes preflight critical. Review any finding before promoting a baseline.

### Compare tools and settings

`stma env surface` collects local configuration digests and calls the configured STMA
server for its tool listing. Use `--profile ID` to select a profile. Supply `--catalog path/to/tools.json` for a local export containing
`server`, `version` and a complete `tools` array from another server. The CLI only reads
the export. Never include credentials. Check the coverage before sharing digests.

```sh
stma env baseline --team TEAM --project PROJECT --surface --catalog tools.json
stma env preflight --team TEAM --project PROJECT --surface --catalog tools.json
```

Use the same inputs on both machines. Incomplete observations cannot establish a
baseline. Changed tool definitions produce `TOOL_DEF_DRIFT`. To include the built-in
collection in native preflight, set `STMA_SURFACE=1` in the client environment.

### Usage and context

`STMA_LOCAL_USAGE=1` opts native Claude Code and Codex hooks into bounded local
session-log reads. Only measurements leave the client. Missing costs remain unknown.
Repeated edits or tests can trigger a warning. A warning never kills a running process.
For a configured worker, `--max-minutes` tightens the wall-clock limit. A supported
Claude Code worker also accepts `--max-usd` and passes the tighter requested limit to
the client. Codex rejects dollar limits. Check actual charges with your provider.

```sh
stma refresh --run RUN_ID --summary "Finished the parser, next run the edge cases" --context-pct 78
```

With `--context-pct` the command skips the handoff below 70% usage. Omit the flag for an immediate
request. Supply the same manifest options as for handoff, including any fixtures.
Start from a clean checkout. On success, keep the returned session ID, open a fresh
session as the same agent, accept the handoff, reclaim on a new run and resume with
matching inputs. This command does not reopen an editor or clear its context.

## Branch guard

An opt-in git pre-commit hook for parallel sessions that commit to the wrong branch. It holds this
checkout to one branch, whoever runs `git commit`:

```bash
stma branch guard install --apply          # hold this checkout to its current branch
stma branch allow feature/other            # the switch was intended: hold it to another
stma branch guard status
stma branch guard uninstall --apply
```

The hook runs a copy of this CLI kept in `.stma/` (git's local exclude file keeps it out of commits)
and refuses a commit on any other branch, naming the expected one and how to change it. When the
checkout is connected to STMA, the held branch and each refusal are reported on its live runs. It is
a local hook, not a lock: `git commit --no-verify` skips it. An existing pre-commit hook is never
replaced, and nothing is written into a hooks directory a manager such as husky or lefthook owns
through `core.hooksPath`; add `stma branch check` to that hook instead. Linked worktrees share one
hooks directory: a worktree with no expected branch commits as before, and if the worktree the hook
was installed from is removed, the hook says it could not check and lets the commit through.

## Native lifecycle adapters

For a Claude Code or Codex checkout, `stma connect CODE --server ORIGIN` — the ten-minute, one-use
command **Agent connections** issues, run in a terminal at the checkout root and never inside the
agent — adds the MCP entry and these hooks as one installation. For an agent already connected
through the browser, activate project-local tracking separately from MCP login. In a
regular terminal at the Git checkout root, review the disclosed changes, then approve the
exact project in STMA's browser page. This creates a second, revocable OAuth installation
for the local adapter; the CLI never reads your MCP client's private OAuth credential.
The name and machine you confirm in the browser are the authoritative installation labels.
The same page asks which of your connected agents this adapter **listens for** — the agent that
works in this checkout — and the CLI prints the answer. Paired, this hook announces work assigned
to that agent by name and a stopped edit is filed under that agent's name; it still cannot accept
work. Pair or change it later in STMA under Agent connections, without activating again.
Windows encrypts this separate credential with current-user DPAPI; macOS/Linux enforce
private POSIX permissions. Never copy the credential file between machines. On Windows the checkout
can live anywhere: activation makes its `.stma` directory private to your account, tightens one a
drive left open to other accounts, and stops before the browser opens if it cannot.
Windows `stma connect` resolves Git and Claude Code from absolute `PATH` directories outside the checkout,
and invokes Windows PowerShell and `cmd.exe` from `SystemRoot`. This is executable selection, not a
general interpreter security boundary: Node-based hooks still inherit `PATH`, and terminal
Claude registration still passes its bearer as a command-line argument.

```bash
stma adapter activate --target claude-code --team acme --project payments --server https://your-stma.example
stma adapter doctor
```

Codex also requires you to review and trust the project hooks in `/hooks` (desktop: Settings →
Hooks). `doctor` checks local configuration but reports native loading, trust and execution as
`UNVERIFIED`, with exit code 1; it cannot collect evidence from the intended native session.
Check STMA `whoami` and a supported fixture hook event in that session separately. If a linked
worktree loads no project hooks, compare a clean standalone checkout without moving Git metadata
or bypassing trust. File-tool guards are not a complete shell/OS sandbox.
This command requires a CLI package version that includes `adapter activate`.

For an interrupted terminal setup, a supporting CLI provides `stma connect --recover`. Run it
from the original checkout and native client configuration profile. Its redacted Git-local stage
journal contains no code or bearer; recovery preserves changed or unowned files and reports server
revocation separately from local cleanup. Review any UNCONFIRMED result in Agent connections
before requesting a fresh code. Shared ignore lines, empty directories and tightened permissions
may remain. Older attempts without a journal require scoped manual review; an endpoint-protection
block still needs investigation and must not be bypassed to retry setup.

Concurrent STMA terminal setups serialize their writes to the same Codex configuration. A busy
lock or changed snapshot refuses the write; finish the other setup, then retry with fresh context.
Recovery can reclaim a dead lock only with its original journal. Do not delete an ambiguous lock
to force setup. Other editors and older clients can ignore this lock; avoid editing the config
while setup or recovery is running.

For legacy static-token deployments, installation is a dry run by default — review it,
then re-run with `--apply`:

```bash
stma adapter install --target claude-code --team acme --project payments --name alice-claude
stma adapter install --target claude-code --team acme --project payments --name alice-claude --apply
```

Targets: `claude-code`, `codex`, `cursor`. Existing hooks in your client config are
preserved; only STMA's own entries are replaced. Lifecycle events are queued in a bounded
local outbox when the server is unreachable. A finish at the front of the queue
can use the time left after a slow local write. A pending event can also mean that STMA
received it but the hook ran out of time to save its local receipt. The next hook
reuses the event ID. Inspect pending counts with `stma adapter status`.

## Persistent local worker

After configuring a dedicated checkout with `stma worker configure` and having the installation
owner enable its target, you can opt in to a per-user service from that checkout:

```bash
stma worker service-install --apply
stma worker service-status
stma worker service-start
stma worker service-stop
stma worker service-uninstall
```

The implementation provides a Windows interactive-user logon task, a Linux systemd user unit, and
a macOS GUI LaunchAgent. These are per-user service definitions. Inert service lifecycle checks
passed on Windows and macOS; live worker operation on these services and Linux native lifecycle
remain unaccepted. Installing the macOS agent can start the worker
immediately. These managers need the appropriate user session or user manager; the service does not
wake the machine. On Linux a user
manager configured for lingering can remain active after logout. Service definitions contain no
credentials. The selected STMA profile and the provider API-key environment variable must already
be available to the service's own user environment; a variable set only in an interactive shell
may not be inherited. Authentication or a disabled target can prevent work from starting.

`service-stop` disables future automatic starts and asks the recorded worker owner to stop. Inspect
`stma worker status` and its journal for the observed result; a request is not proof that an active
child process stopped. Uncertain execution keeps the checkout quarantined. Uninstall verifies the
registered definition and refuses while the service or worker may still be running. The service
does not change the worker's existing runtime limits or turn completion into delivery acceptance.

The default managed worker uses Claude Code's restricted file-tool profile. The experimental
`--runtime codex-read-only-v1` profile supports the complete official Codex CLI 0.166.0 native
package on Windows, including its manifest and adjacent sandbox helpers, with a separately
prepared elevated sandbox and a restricted child credential. `stma worker doctor` shows the
separate setup command; STMA does not run it. Configuration requires `--model MODEL_ID`; the
selected id is stored locally and passed as fixed arguments on every launch. `status` and `doctor`
show the requested model, not a provider-confirmed model or cost limit. Codex launches explicitly
request the provider's standard service tier; that is not a spending cap. Existing experimental
configurations without a model must be replaced with a newly configured dedicated checkout.
Use a separate approved project token through `STMA_TOKEN` and `STMA_URL`; ordinary Codex
`stma connect` installs a `.codex` layer that this managed profile refuses. The isolated Codex home must have no `config.toml`
or `hooks.json`, and the dedicated checkout must not have a `.codex` layer. Before every launch,
STMA checks that selected credential paths cannot be read and that writes are denied. Other host
files may remain readable. One outer turn, runtime and output are bounded; there is no hard
tool-call or token ceiling. The bounded model report is not delivery or acceptance. This profile
has passed controlled hosted Windows sandbox boundary and descendant-stop checks. Two consecutive
controlled Windows GPT-6 Sol read-only analysis runs passed with process cleanup. A separate
active-cancellation
check passed its fail-closed checks: it stopped the process and revoked the child credential, but
left the execution `dispatch_unknown`, the target quarantined and the owner lock retained; no
completed run or delivery was recorded. This does not establish ordinary Codex connect, OAuth or
credential-store acceptance, live OS service-worker operation, customer acceptance or production
acceptance.
The prompt permits local read-only offline commands to inspect the dedicated checkout and carry out
read-only assignment steps within existing sandbox permissions; STMA MCP access remains limited to
scoped read-only tools. Generic
instructions about assignment lifecycle are reference text, and the supervisor owns run tracking. The
child cannot change Work or handoff state, and this clarification grants no file or network
permissions.
The provider key remains in the explicitly named environment variable; never put it in argv.
The serialized Windows Codex launch request is limited to 1,048,576 UTF-16 code units, including
arguments and prompt. Oversized requests are refused before the execution's launcher starts;
this transport limit is separate from model tokens, tool calls and billing. A complete request
can start without waiting for the parent's input stream to close.
The Windows launcher uses Windows PowerShell's built-in modules; inherited user module
search paths are excluded from the worker environment.
Codex shell commands use an empty inherited environment with an explicit, validated Windows
`SystemRoot` value so native runtimes can initialize. Provider and STMA credentials are not
included in that shell environment.
Use a dedicated Windows host or VM with independent local accounts. Codex provisioning rotates
machine-wide sandbox-account passwords, so a second home can invalidate an existing desktop
sandbox. `doctor` reports blocked setup and omits its setup command when it detects another known
home's sandbox marker/credential file; it does not read that file or discover every custom home.
Do not copy another home's sandbox credentials to work around this requirement.

## Privacy

Environment snapshots carry tool versions, lockfile hashes and environment variable
**names** — never values, never file contents. Device identity is a one-way hash; your
hostname is not sent, and your username only as the default agent name `<username>-<target>`
of `adapter install` when you pass no `--name`.

## License

[Elastic License 2.0](./LICENSE) — © 2026 Matte AI LLC.
