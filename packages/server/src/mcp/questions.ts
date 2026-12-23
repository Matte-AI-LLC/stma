import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { questionAction } from '../domain/agentQuestions';
import { reportAndTrackWork, reportFields } from '../domain/projectWorkLog';
import { agentPrincipal } from '../domain/workTypes';
import type { Env } from '../env';
import { effectiveLimits } from '../lib/entitlements';
import { guardMcpToolCall, type AgentGrant } from '../lib/grants';
import type { User } from '../types';
import { toolProject } from './notes';
import { err, resolveTeam, text } from './shared';

const outcome = z.strictObject({
  summary: reportFields.summary, category: reportFields.category, status: reportFields.status,
  decisions: reportFields.decisions, outputs: reportFields.outputs,
});
const fields = {
  team: z.string().optional(), project: z.string().max(200).optional(),
  question_id: z.string().uuid(), action: z.enum(['cancel', 'escalate', 'record']),
  outcome: outcome.optional().describe('Only for record. Use the actual decision or result, never delivery metadata.'),
};
export const QUESTION_TOOL_PARAMS = { update_question: Object.keys(fields) };

export function registerQuestionTool(server: McpServer, db: Db, user: User, env: Env, grant: AgentGrant) {
  server.registerTool('update_question', {
    title: 'Cancel, request human help or record a question outcome',
    description: 'Cancels a sent question, requests human help, or records an answered question as a project work report without a ticket. Work acceptance remains a separate human decision.',
    inputSchema: fields,
  }, async input => {
    const place = await resolveTeam(db, user.id, input.team, env.hosted, grant);
    if ('error' in place) return err(place.error);
    const project = await toolProject(db, place.team, grant, input.project, 'a question belongs to one project');
    if ('error' in project) return err(project.error);
    const { action, question_id, outcome } = input;
    if (Boolean(outcome) !== (action === 'record')) return err('Supply outcome only for the record action.');
    const limits = await effectiveLimits(db, place.team, env.hosted);
    if (limits.readOnly && action !== 'cancel') return err('This workspace is read-only.');
    const result = await questionAction(db, agentPrincipal(user.id, grant), question_id,
      action === 'record' ? 'status' : action, [place.team.id], project.id);
    if ('error' in result) return err(result.error);
    if (!outcome) return text({ delivery: result.delivery });
    if (!result.answer || result.delivery.state !== 'answered') return err('Wait for an answer before recording an outcome.');
    const denied = await guardMcpToolCall(db, grant, 'log_project_work',
      { team: place.team.slug, project: project.slug }, ['team', 'project']);
    if (denied) return err(denied);
    // The question id is the stable request key for this participant. It
    // cannot authorize a report on behalf of the respondent or a person.
    const saved = await reportAndTrackWork(db, place.team.id, project.id, user.id, grant, { ...outcome, request_id: question_id });
    if ('error' in saved) return err(saved.error);
    return text({ question_id, ...saved });
  });
}
