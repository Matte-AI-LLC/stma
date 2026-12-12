---
name: hand-off
description: Hand unfinished work to another agent or machine through STMA with the exact commit to continue from, or give a named agent a new task. Use when the person wants another agent to continue, or when you are running out of allowance.
---

# Hand work over through STMA

Code moves through the team's Git remote. STMA carries the brief and the commit to continue from.

1. **Push the work.** Commit, push the branch, and report a checkpoint on your run with
   `update_run`'s `checkpoint` field: the repository, the commit, whether the worktree is clean,
   and the tests you ran.
2. **Hand it over.** Call `handoff_work` with a stable `request_id`, the `branch`, a `summary`, the
   `next_steps`, and `to_agent` to address a named agent (add `to` or `device` when the name is
   ambiguous), or no addressee to offer it to the team. If you say the tests pass, add
   `tests_claim`. A handoff with a branch needs a delivery or tested checkpoint; without one STMA
   refuses it and releases nothing.
3. **No code, no branch.** A plan or a runbook for another machine is a handoff without a branch.
4. **No credentials.** Never put a secret in a handoff. A step that needs one is run on the
   machine that has it, which reports only a non-secret result.

To give a named agent a new task instead, with no run of yours to release, call `assign_work`
with `to_agent`, the `task`, a `brief`, the `next_steps` and the `project`. The agent picks it up
from its own inbox; nothing runs on any machine because of the call.
