import { HANDOFF_MODES } from '@bridge/shared';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { changeBudgetSchema, policyAddSchema, policyRemoveSchema, publishPolicyChanges } from '../domain/policyChanges';
import type { Env } from '../env';
import type { AgentGrant } from '../lib/grants';
import { track } from '../lib/track';
import type { Token, User } from '../types';
import { contentRuleNote } from './fleet';
import { err, requireFeature, resolveTeam, text } from './shared';

/**
 * `publish_policy` (2026-12-02): the owner's agent writes the rulebook the
 * console's policy editor writes, so a person can say "publish the rules in
 * our CLAUDE.md" instead of filling eight lists by hand. The rules are in
 * `domain/policyChanges.ts`; this is the door.
 */
export function registerPolicyTools(server: McpServer, db: Db, user: User, env: Env, token: Token | undefined, grant: AgentGrant) {
  server.registerTool(
    'publish_policy',
    {
      title: 'Publish policy changes',
      description:
        "Publishes a new version of the workspace's policy, or of one project's additions to it, by adding and removing rules: guidance, denied actions, " +
        'actions that need approval, required checks, protected paths, required environment variable names, expected runtimes, handoff checks, the claim types a person ' +
        'must agree to, and the change budget. A line in add that the policy already holds, or in remove that it does not, changes nothing, and a call ' +
        'that changes nothing publishes no version, so repeating a call is harmless. With expected_version the call is refused when the policy was ' +
        "published again after that version was read. Only a workspace owner's connection can publish; a project-scoped connection publishes its own " +
        "project's additions, and a project's additions never remove a workspace rule. A denied line shaped content: \"text\" in path/** - reason is " +
        'checked by the file guard where STMA hooks run, and a malformed one is refused. Returns whether a version was published, its number and hash, ' +
        "what was added, removed, already there or not found, and the policy's own document after the change. Agents receive a new version on their " +
        'next get_policy or start_run.',
      inputSchema: {
        team: z.string().optional().describe('Workspace slug. Optional when this connection reaches one workspace.'),
        project: z
          .string()
          .max(200)
          .optional()
          .describe(
            "Project slug, name or repository: changes that project's additions. Without it the workspace-wide policy changes; a project-scoped connection always changes its own project's.",
          ),
        add: policyAddSchema
          .optional()
          .describe('Rules to add, list by list. A line already there changes nothing.'),
        remove: policyRemoveSchema
          .optional()
          .describe(
            "Rules to remove, list by list, matched exactly as get_policy returns them. A line this policy does not hold is reported as not found and left alone; for a project that includes every workspace rule, which only the workspace policy can remove.",
          ),
        change_budget: changeBudgetSchema.optional().describe('Sets the change budget. 0 means no budget.'),
        handoff_mode: z.enum(['inherit', ...HANDOFF_MODES]).optional().describe(
          'Controls fixture and environment checks at resume. An explicit workspace mode is a minimum. Use inherit to clear the local choice. The default is strict.',
        ),
        expected_version: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "The version these changes were based on, from the sources get_policy returns (0 when nothing is published at this scope). A policy published again since then refuses the call.",
          ),
      },
    },
    async (input) => {
      const resolved = await resolveTeam(db, user.id, input.team, env.hosted, grant);
      if ('error' in resolved) return err(resolved.error);
      const gate = await requireFeature(db, env, resolved.team, (limits) => limits.governance, 'Policy');
      if (gate) return err(gate.error);
      const result = await publishPolicyChanges(
        db,
        user.id,
        {
          team: resolved.team.slug,
          project: input.project,
          changes: { add: input.add, remove: input.remove, changeBudget: input.change_budget, handoffMode: input.handoff_mode },
          expectedVersion: input.expected_version,
        },
        grant,
      );
      if (result.error !== undefined) return err(result.error);
      const where = result.project ? `${result.project.name} additions` : 'workspace policy';
      if (result.published) {
        void track(db, {
          teamId: resolved.team.id,
          projectId: result.policy.projectId,
          userId: user.id,
          tokenId: token?.id,
          action: 'policy_published',
          detail: `${result.project?.name ?? 'team'} v${result.version} · ${result.hash.slice(0, 12)} · by an agent`,
        });
      }
      return text({
        team: result.team,
        scope: result.scope,
        project: result.project,
        published: result.published,
        version: result.version,
        previousVersion: result.previousVersion,
        hash: result.hash,
        added: result.applied.added,
        removed: result.applied.removed,
        alreadyThere: result.applied.alreadyThere,
        notFound: result.applied.notFound,
        changeBudget: result.applied.changeBudget,
        handoffMode: result.applied.handoffMode,
        document: result.document,
        contentRules: contentRuleNote(result.document.permissions.deny),
        note: result.published
          ? `Published ${where} v${result.version}. Agents receive it on their next get_policy or start_run.` +
            (result.liveRuns > 0
              ? ` ${result.liveRuns} live run(s) here read as unconfirmed until they answer with the new hash.`
              : '')
          : `Nothing changed, so no version was published: the ${where} stays at v${result.version}.`,
      });
    },
  );
}

export const POLICY_TOOL_PARAMS: Record<string, readonly string[]> = {
  publish_policy: ['team', 'project', 'add', 'remove', 'change_budget', 'handoff_mode', 'expected_version'],
};
