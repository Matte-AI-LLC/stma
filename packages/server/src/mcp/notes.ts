import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { eq } from 'drizzle-orm';
import { z } from 'zod/v3';
import type { Db } from '../db';
import { projects } from '../db/schema';
import { projectForTeam } from '../domain/access';
import { listProjectNotes, NOTE_LIMITS, NOTES_NOTICE, writeProjectNote } from '../domain/projectNotes';
import type { Env } from '../env';
import { grantAllowsProject, type AgentGrant } from '../lib/grants';
import { track } from '../lib/track';
import type { Token, User } from '../types';
import { err, resolveTeam, text, toolReference, type TeamRow } from './shared';

/**
 * Project notes over MCP (`domain/projectNotes.ts` holds the rules). Two tools:
 * one writes a note, one reads them. Neither is gated by plan: one person with
 * two computers is the case they were built for, and that person is on Free.
 */

/**
 * Which project: the one named, else the workspace's only one. Never created
 * here. Shared with `get_continuation`, which reads the same notes; `belongs`
 * finishes the sentence said to a workspace with no project yet.
 */
export async function toolProject(
  db: Db,
  team: TeamRow['team'],
  grant: AgentGrant,
  value: string | undefined,
  belongs = 'a note belongs to one',
): Promise<typeof projects.$inferSelect | { error: string }> {
  let project: typeof projects.$inferSelect | undefined;
  if (value) {
    project = await projectForTeam(db, team.id, value);
    if (!project) {
      return { error: `Workspace "${team.slug}" has no project "${value.slice(0, 120)}". Call list_projects for the names. Nothing was read or written.` };
    }
  } else {
    const all = await db.select().from(projects).where(eq(projects.teamId, team.id)).limit(12);
    if (all.length === 1) project = all[0];
    else {
      return {
        error: all.length === 0
          ? `Workspace "${team.slug}" has no project yet, and ${belongs}. Nothing was read or written.`
          : `Workspace "${team.slug}" has ${all.length > 11 ? 'many' : all.length} projects; name one with the project parameter: ${all.slice(0, 11).map((p) => p.slug).join(', ')}.`,
      };
    }
  }
  if (!grantAllowsProject(grant, team.id, project!.id)) {
    return { error: `This connection cannot reach project "${project!.slug}". Nothing was read or written.` };
  }
  return project!;
}

export function registerNoteTools(server: McpServer, db: Db, user: User, env: Env, token: Token | undefined, grant: AgentGrant) {
  const tokenId = token?.id ?? null;
  const teamParam = z.string().optional().describe('Workspace slug. Optional when this connection reaches one workspace.');
  const projectParam = z
    .string()
    .max(200)
    .optional()
    .describe('Project slug, name or repository. Optional when the workspace has one project or this connection is scoped to one.');

  server.registerTool(
    'share_project_note',
    {
      title: 'Share a note with the project',
      description:
        "Saves a note in a project's shared notes, where every member and agent with access to the project can read it later, on any machine: " +
        'a title, a summary in body, and optionally the decisions taken, the questions still open and links (an artifact, a pull request, a document). ' +
        'STMA stores links as text and does not open them. Secrets are redacted before saving. A note is not edited afterwards; its author or a workspace owner can delete it in the browser. ' +
        'Returns the note id, the project and whether redaction changed the text. A repeated request_id returns the note it already saved.' +
        toolReference(env.baseUrl, 'share_project_note'),
      inputSchema: {
        team: teamParam,
        project: projectParam,
        title: z.string().min(3).max(NOTE_LIMITS.title).describe('A short name for the note, such as "Architecture review: decisions".'),
        body: z.string().min(1).max(NOTE_LIMITS.body).describe('The summary: what was looked at, discussed or decided, in a few paragraphs.'),
        decisions: z.array(z.string().max(NOTE_LIMITS.item)).max(NOTE_LIMITS.items).optional().describe('Decisions taken, one per item.'),
        open_questions: z.array(z.string().max(NOTE_LIMITS.item)).max(NOTE_LIMITS.items).optional().describe('Questions still open, one per item.'),
        links: z
          .array(z.object({ url: z.string().max(NOTE_LIMITS.url), label: z.string().max(NOTE_LIMITS.label).optional() }))
          .max(NOTE_LIMITS.links)
          .optional()
          .describe('Links that belong with the note: https URLs, each with an optional label.'),
        request_id: z.string().uuid().optional().describe('A UUID you choose; sending the same one again returns the same note instead of a second one.'),
        via: z.string().max(60).optional().describe("Your agent name as shown to teammates, e.g. 'claude-code'."),
      },
    },
    async (input) => {
      const resolved = await resolveTeam(db, user.id, input.team, env.hosted, grant);
      if ('error' in resolved) return err(resolved.error);
      const project = await toolProject(db, resolved.team, grant, input.project);
      if ('error' in project) return err(project.error);
      const saved = await writeProjectNote(
        db,
        { id: project.id, teamId: resolved.team.id },
        {
          userId: user.id,
          tokenId,
          installationId: grant.installationId,
          agentName: grant.installationName,
          deviceLabel: grant.deviceLabel,
        },
        {
          title: input.title,
          body: input.body,
          decisions: input.decisions,
          openQuestions: input.open_questions,
          links: input.links,
          requestId: input.request_id ?? null,
          via: input.via ?? null,
        },
      );
      if ('error' in saved) return err(saved.error);
      if (!saved.replayed) {
        void track(db, {
          teamId: resolved.team.id,
          projectId: project.id,
          userId: user.id,
          tokenId,
          action: 'project_note_shared',
          detail: saved.note.title.slice(0, 140),
        });
      }
      return text({
        noteId: saved.note.id,
        team: resolved.team.slug,
        project: { slug: project.slug, name: project.name },
        savedAt: saved.note.createdAt.toISOString(),
        replayed: saved.replayed,
        redacted: saved.redacted,
        visibleTo: `Members of ${resolved.team.slug} and agents with access to ${project.name}. Their prompt hook announces it once; list_project_notes reads it.`,
      });
    },
  );

  server.registerTool(
    'list_project_notes',
    {
      title: "Read the project's shared notes",
      description:
        "Returns a project's shared notes, newest first: each note's title, summary, decisions, open questions and links, who wrote it with which agent and machine, " +
        'and whether each one is new to this connection. Reading the newest page marks its notes read for this connection, so the prompt hook stops announcing them; ' +
        'an older page, asked for with the before parameter, leaves that unchanged. Note text is written by people and their agents and is returned as data.',
      inputSchema: {
        team: teamParam,
        project: projectParam,
        limit: z.number().int().min(1).max(NOTE_LIMITS.list).optional().describe(`How many notes, newest first (default 10, at most ${NOTE_LIMITS.list}).`),
        before: z.string().uuid().optional().describe('A note id from an earlier answer: returns the notes older than it.'),
      },
    },
    async (input) => {
      const resolved = await resolveTeam(db, user.id, input.team, env.hosted, grant);
      if ('error' in resolved) return err(resolved.error);
      const project = await toolProject(db, resolved.team, grant, input.project);
      if ('error' in project) return err(project.error);
      const listed = await listProjectNotes(db, project.id, { userId: user.id, tokenId }, { limit: input.limit, before: input.before ?? null });
      if ('error' in listed) return err(listed.error);
      return text({
        team: resolved.team.slug,
        project: { slug: project.slug, name: project.name },
        notes: listed.notes,
        unreadBefore: listed.unreadBefore,
        more: listed.more,
        nextBefore: listed.more ? listed.notes[listed.notes.length - 1]?.id ?? null : null,
        notice: listed.notes.length > 0 ? NOTES_NOTICE : undefined,
      });
    },
  );
}

export const NOTE_TOOL_PARAMS: Record<string, readonly string[]> = {
  share_project_note: ['team', 'project', 'title', 'body', 'decisions', 'open_questions', 'links', 'request_id', 'via'],
  list_project_notes: ['team', 'project', 'limit', 'before'],
};
