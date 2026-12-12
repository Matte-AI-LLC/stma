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

The plugin gives an agent STMA's tools. It installs no hooks and no file guard. For a coding
agent's own identity in one checkout, the hooks that report its runs and the guard on its file
edits, connect that checkout with `stma connect` from the workspace's Agent connections page. In
such a checkout the agent has two STMA entries; use the checkout's own and turn the plugin's
server off for that project, so one session has one STMA identity.

## Links

Guide: <https://stma.ai/docs> · Help: <https://stma.ai/help> · Privacy: <https://stma.ai/privacy> ·
Terms: <https://stma.ai/terms> · Support: support@stma.ai

The plugin is part of the STMA repository, source-available under the Elastic License 2.0.
