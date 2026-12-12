import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { deliveryFlowSchema, FLOW_PROVIDERS, type FlowProvider } from '@bridge/shared';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { flowBrief, flowHash, parseFlowDocument, pipelineReadiness, saveDeliveryFlow } from '../domain/delivery';
import type { Env } from '../env';
import type { AgentGrant } from '../lib/grants';
import { sectionHref } from '../lib/scope';
import { track } from '../lib/track';
import type { Token, User } from '../types';
import { err, resolveTeam, text } from './shared';

/**
 * `publish_workflow` (2026-12-03): the owner's agent saves the delivery flow
 * the Delivery flow page's designer edits, read from the repository's CI files
 * instead of typed into a long form. The rules are the designer's, in
 * `saveDeliveryFlow`; this is the door.
 *
 * It takes the whole document, unlike `publish_policy`'s changes: a project's
 * flow replaces the workspace flow there and nothing is merged, so the
 * document `get_workflow` serves is exactly the one being replaced. Committing
 * the rendered pipeline to a provider stays a person's button on that page.
 */

/**
 * A copy of a schema in which every object refuses a key it does not know.
 * Zod drops unknown keys by default, and in a flow that is a silent wrong
 * answer: `trigger` written for `deployOn` would be dropped and the
 * environment saved as deployed by hand. Built from the shared schema, so the
 * tool's input and the stored document cannot drift apart; descriptions and
 * defaults are kept.
 */
export function strictObjects(schema: z.ZodTypeAny): z.ZodTypeAny {
  const def = schema._def as { typeName?: string };
  let rebuilt: z.ZodTypeAny;
  if (def.typeName === z.ZodFirstPartyTypeKind.ZodObject) {
    const shape: z.ZodRawShape = {};
    for (const [key, value] of Object.entries((schema as z.AnyZodObject).shape as z.ZodRawShape)) {
      shape[key] = strictObjects(value);
    }
    rebuilt = z.object(shape).strict();
  } else if (def.typeName === z.ZodFirstPartyTypeKind.ZodDefault) {
    const inner = schema as z.ZodDefault<z.ZodTypeAny>;
    rebuilt = strictObjects(inner._def.innerType).default(inner._def.defaultValue());
  } else if (def.typeName === z.ZodFirstPartyTypeKind.ZodArray) {
    const array = schema as z.ZodArray<z.ZodTypeAny>;
    rebuilt = new z.ZodArray({ ...array._def, type: strictObjects(array.element) });
  } else {
    return schema;
  }
  return schema.description ? rebuilt.describe(schema.description) : rebuilt;
}

const flowDocumentInput = strictObjects(deliveryFlowSchema);

const DESCRIPTION =
  "Publishes the team's delivery flow, the document the Delivery flow page's designer edits, for the workspace or for one project: " +
  'whether a change starts from a ticket, branch naming, required checks, pull request approvals, merge strategy, the environments on the ' +
  'road to production with their deploy commands, and house rules. The document has the shape get_workflow returns; a field left out ' +
  'takes the designer\'s default (no tracker, branches named feature/{ticket}-{slug} from main, one approval, squash merge, no environments). ' +
  "A project's flow replaces the workspace flow for that project and nothing is merged between them. When the scope already has a flow " +
  'it is updated in place as its next version; otherwise a new flow is created. A call whose name, provider and document match the ' +
  'stored flow saves nothing, so repeating a call is harmless. With expected_hash (the hash get_workflow returned for the same team ' +
  'and project, or null when it returned flow: null) the call is refused when that flow changed since it was read. Only a workspace ' +
  "owner's connection can publish; a project-scoped connection publishes its own project's flow. Returns whether a version was " +
  'published, its number and hash, the document as stored, the brief agents receive from get_workflow, and whether the rendered CI ' +
  'pipeline is complete or still a scaffold, with what is missing from it. Nothing is written to the repository or to a CI provider: ' +
  'committing the pipeline stays a person\'s action on the Delivery flow page.';

export function registerWorkflowTools(
  server: McpServer,
  db: Db,
  user: User,
  env: Env,
  token: Token | undefined,
  grant: AgentGrant,
) {
  server.registerTool(
    'publish_workflow',
    {
      title: 'Publish the delivery workflow',
      description: DESCRIPTION,
      inputSchema: {
        team: z.string().optional().describe('Workspace slug. Optional when this connection reaches one workspace.'),
        project: z
          .string()
          .max(200)
          .optional()
          .describe(
            "Project slug, name or repository: publishes that project's own flow, which replaces the workspace flow there. Without it the workspace flow is published; a project-scoped connection always publishes its own project's.",
          ),
        name: z.string().trim().min(1).max(80).describe('The flow\'s name, as the Delivery flow page lists it.'),
        provider: z
          .enum(FLOW_PROVIDERS)
          .describe('The CI the pipeline is rendered for: github-actions (a workflow file) or azure-devops (azure-pipelines.yml).'),
        document: flowDocumentInput.describe(
          'The flow, in the shape get_workflow returns as document. A misspelt field is refused by name rather than dropped.',
        ),
        expected_hash: z
          .string()
          .regex(/^[a-f0-9]{64}$/i)
          .nullable()
          .optional()
          .describe(
            'The hash get_workflow returned for the same team and project, or null when it returned flow: null. A flow that changed since then refuses the call.',
          ),
      },
    },
    async (input) => {
      const resolved = await resolveTeam(db, user.id, input.team, env.hosted, grant);
      if ('error' in resolved) return err(resolved.error);
      const result = await saveDeliveryFlow(
        db,
        user.id,
        {
          team: resolved.team.slug,
          project: input.project,
          name: input.name,
          // The starting point a person picks in the designer. An agent writes
          // its own from the repository, which the designer calls custom.
          templateKey: 'custom',
          provider: input.provider,
          document: input.document,
        },
        { grant, expectedHash: input.expected_hash },
      );
      if ('error' in result) return err(result.error);
      const { flow, project } = result;
      const document = parseFlowDocument(flow.document);
      const readiness = pipelineReadiness(document, flow.provider as FlowProvider, { name: flow.name, version: flow.version });
      const where = project ? `${project.name}'s flow` : 'the workspace flow';
      if (result.published) {
        void track(db, {
          teamId: flow.teamId,
          projectId: flow.projectId,
          userId: user.id,
          tokenId: token?.id,
          action: 'delivery_flow_published',
          detail: `${flow.name} v${flow.version} · ${project?.name ?? 'team-wide'} · ${flow.provider} · by an agent`,
        });
      }
      const missing = [
        ...(readiness.pipelineMissing.checks ? ['required checks'] : []),
        ...(readiness.pipelineMissing.deployCommands.length > 0
          ? [`deploy commands for ${readiness.pipelineMissing.deployCommands.join(', ')}`]
          : []),
      ];
      const said = result.published
        ? result.previousVersion === null
          ? `Published "${flow.name}" as ${where}, v${flow.version}.` +
            (result.inheritedFrom
              ? ` ${project!.name} no longer follows the workspace flow "${result.inheritedFrom.name}".`
              : '')
          : `Published "${flow.name}" v${flow.version} as ${where} (it was v${result.previousVersion}).`
        : `Nothing changed, so nothing was published: ${where} stays "${flow.name}" v${flow.version}.`;
      return text({
        team: resolved.team.slug,
        scope: project ? 'project' : 'team',
        project: project ? { slug: project.slug, name: project.name } : null,
        published: result.published,
        name: flow.name,
        provider: flow.provider,
        version: flow.version,
        previousVersion: result.previousVersion,
        hash: flowHash(flow),
        document,
        brief: flowBrief(document, { name: flow.name, team: resolved.team.slug, project: project?.name ?? null }),
        ...readiness,
        page: `${env.baseUrl}${sectionHref(resolved.team.slug, project?.slug ?? null, 'delivery')}?flow=${flow.id}`,
        note:
          `${said}${result.published ? ' Agents receive it from get_workflow now.' : ''}` +
          (missing.length > 0
            ? ` Its pipeline is still a scaffold: ${missing.join(' and ')} are missing.`
            : '') +
          ' Nothing was written to the repository or to a CI provider; the Delivery flow page shows the rendered pipeline, and committing it is a person\'s action there.',
      });
    },
  );
}

export const WORKFLOW_TOOL_PARAMS: Record<string, readonly string[]> = {
  publish_workflow: ['team', 'project', 'name', 'provider', 'document', 'expected_hash'],
};
