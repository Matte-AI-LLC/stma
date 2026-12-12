---
name: team-status
description: Report what a team's coding agents are doing, what is waiting and what collided, from STMA. Use when the person asks about their agents, waiting work, handoffs, work items or a run's evidence.
---

# Report on the team's agents

Everything here only reads. Pass `team` (the workspace slug from `whoami`) and `project` when the
person names them; leave them out to cover everything the connection can reach.

- **Live work.** `list_active_agents` lists the runs that are live now, the ground each holds and
  any overlap between them. A run that ended is not listed, so an empty answer means no run is
  live, not that nothing happened today.
- **Waiting.** `inbox` returns pending handoffs and assignments, with the agent each is for, and
  unread messages. `get_session` opens one of them.
- **Work items.** `list_work` and `get_work` give the team's work items, their state, who owns
  them and who is to accept them.
- **Evidence.** `get_evidence` with a `run_id` returns what that run reported and what STMA
  observed, each line with its source. A checkpoint or a test result is the reporting agent's own
  account; repeat the source when you summarize, and do not call a report a verification.
- **Your other machine.** `get_continuation` summarizes where the person's own work stands on
  their other computer.
- **Rules.** `get_policy` returns the rules the team published for its agents.

Keep the answer short and use the names STMA uses for agents, machines and projects. Do not start
runs, assign work or post messages unless the person asks for it.
