# STMA plugin

STMA is mission control for a team's coding agents. This plugin connects an agent or a chat app
to the hosted STMA server (`https://stma.ai/mcp`, OAuth sign-in) and adds skills that use it:
getting started, reporting on the team's agents, coordinating a coding session, handing work over
at an exact Git commit, and continuing work that started on another machine.

You need an STMA account, free during the public beta: <https://stma.ai/signup>.

## What is in it

| Path | For |
| --- | --- |
| `.claude-plugin/plugin.json`, `.mcp.json` | Claude Code, Claude and Cowork |
| `plugin.json`, `mcp.json` | The Agent Plugins format: Codex, ChatGPT, Cursor and Hermes Agent |
| `hooks.json` | Optional Agent Plugins 1.1 lifecycle and file guard, excluded from the chat-only ZIP |
| `skills/` | Five skills, shared by every client |
| `assets/` | The STMA mark |

## Install

- **Claude Code:** `/plugin marketplace add Matte-AI-LLC/stma`, then `/plugin install stma@stma`.
  The first STMA tool call asks you to sign in.
- **Cursor:** copy this folder to `~/.cursor/plugins/local/stma` and reload the window.
- **Codex and ChatGPT:** from OpenAI's plugin directory once STMA is listed there.
- **Hermes Agent:** add `stma` to `mcp_servers` in Hermes's `config.yaml` with
  `url: "https://stma.ai/mcp"`, `auth: oauth` and `trust: untrusted`, then run
  `hermes mcp login stma` (<https://stma.ai/docs#hermes>). Installed as a portable package, the
  skills load as `stma:get-started` and the rest.

## The plugin and `stma connect`

The plugin gives an agent STMA's tools. For a coding
agent's own identity in one checkout, the hooks that report its runs and the guard on its file
edits, connect that checkout with `stma connect` from the workspace's Agent connections page. In
such a checkout the agent has two STMA entries; use the checkout's own and turn the plugin's
server off for that project, so one session has one STMA identity.

## Portable hooks in a local client

Use this option only in a client that loads the [Agent Plugins 1.1](https://agent-plugins.org/specification) hook component.
Check the client's handler list and confirm that it resolves `stma` to your trusted CLI. An MCP connection alone does not install the CLI.
For a client such as Grok Build, Kiro, Copilot or Antigravity, verify each hook against that client's current version before relying on coverage.

1. At the checkout root, preview `stma portable enable --team TEAM --project PROJECT --name AGENT --client generic`.
   Use `--server https://your-host` for a private host. Review the origin and repeat with `--apply`.
2. Make the dedicated project credential available as `STMA_TOKEN` through the client's trusted secret settings.
   Only use this option if the client can isolate the handler's environment. Keep secrets out of plugin and repository files.
3. Run `stma portable status`. In the same checkout, verify a new run on UserPromptSubmit, a denied overlapping
   file.modify operation on PreToolUse, a heartbeat on PostToolUse and closure on Stop. A skipped handler gives no protection.
   Portable shell profiles use cached command rules. Arbitrary shell and MCP writes remain outside the file guard.
4. Run `stma portable disable --apply` to remove the checkout binding. Remove the client credential and revoke it in Agent connections.
   The per-user delivery queue stays under `~/.stma/portable`. A checkout with native STMA hooks pauses portable handling.

## Checking a new client

Treat each recipe as a compatibility check for the installed build. Start with a
disposable project and a separate project credential for each agent.

| Where the agent runs | First check | Extra check before trusting hooks |
| --- | --- | --- |
| Orca | Connect the underlying agent to STMA over MCP. Call `whoami` from that agent. | Confirm that the agent runs in the bound checkout and that its native hooks fire once. |
| T3 Code | Pick one provider and connect that provider's local client. Verify its installation with `whoami`. | Repeat the prompt and stop checks when switching providers or worktrees. |
| Grok Build | Configure the remote MCP endpoint and verify `whoami`. | If the build loads this plugin's hooks, test the four events above and an overlapping write. |
| Antigravity | Register the MCP endpoint in the active workspace and verify `whoami`. | Check the actual handler list, checkout root and denial result for a file edit. |

If only MCP works, call `start_run`, `update_run` and `finish_run` explicitly. Keep
automatic tracking and write protection marked unverified until each check passes.

## Links

Guide: <https://stma.ai/docs> · Help: <https://stma.ai/help> · Privacy: <https://stma.ai/privacy> ·
Terms: <https://stma.ai/terms> · Support: support@stma.ai

The plugin is part of the STMA repository, source-available under the Elastic License 2.0.
