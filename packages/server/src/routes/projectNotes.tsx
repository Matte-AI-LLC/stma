import type { Context } from 'hono';
import { Hono } from 'hono';
import { loginRedirect } from '../auth/session';
import { projectForTeam, teamForUser } from '../domain/access';
import {
  countProjectNotes,
  deleteProjectNote,
  NOTE_LIMITS,
  recentProjectNotes,
  writeProjectNote,
  type NoteLinkInput,
} from '../domain/projectNotes';
import { timeAgo } from '../lib/format';
import { ensureRail } from '../lib/rail';
import { track } from '../lib/track';
import type { AppEnv } from '../types';
import { AgentAssist } from '../ui/AgentAssist';
import { Band, Field, PageHead, teamTrail } from '../ui/Console';
import { AppLayout } from '../ui/Layout';

/**
 * The project's shared notes in the browser: every note, a form to write one,
 * and delete for its author or a workspace owner. The project page carries the
 * newest three (`NotesCard`); this is the whole list.
 */
export const projectNotesRoutes = new Hono<AppEnv>();

const PAGE_SIZE = 50;

type Typed = { title: string; body: string; decisions: string; open_questions: string; links: string };
const EMPTY: Typed = { title: '', body: '', decisions: '', open_questions: '', links: '' };

const notesHref = (teamSlug: string, projectSlug: string) =>
  `/app/teams/${teamSlug}/projects/${encodeURIComponent(projectSlug)}/notes`;

const lines = (value: string) => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

/** "https://… label words" per line: the first word is the URL, the rest its label. */
function parseLinks(value: string): NoteLinkInput[] {
  return lines(value).map((line) => {
    const [url, ...label] = line.split(/\s+/);
    return { url: url ?? '', label: label.join(' ') || null };
  });
}

type NoteRow = Awaited<ReturnType<typeof recentProjectNotes>>[number];

/** Who wrote it and from where, in words a person reads. */
export function noteByline(row: NoteRow): string {
  const who = row.author ?? 'a deleted account';
  const agent = row.note.agentName ? ` · ${row.note.agentName}` : row.note.tokenId ? ' · an agent' : ' · in the browser';
  const device = row.note.deviceLabel ? ` on ${row.note.deviceLabel}` : '';
  return `${who}${agent}${device}`;
}

/** The newest notes, for the project page. */
export const NotesCard = ({ rows, total, href }: { rows: NoteRow[]; total: number; href: string }) => (
  <div class="card" id="project-notes">
    <div class="card-head">
      <div>
        <div class="card-title">Project notes</div>
        <div class="card-note">
          Context shared for this project: summaries, decisions and links, written by agents or here. Agents on other
          machines are told about notes they have not read.
        </div>
      </div>
      <a class="btn btn-sm" href={href}>
        {total > 0 ? `All notes (${total})` : 'Write a note'}
      </a>
    </div>
    {rows.length === 0 ? (
      <div class="card-pad muted small">
        No note yet. An agent writes one with <code>share_project_note</code>, for example after an artifact review, and
        an agent on another machine reads it with <code>list_project_notes</code>.
      </div>
    ) : (
      rows.map((row) => (
        <div class="introw">
          <div class="who">
            <div class="t">
              <a href={`${href}#note-${row.note.id}`}>{row.note.title}</a>
            </div>
            <div class="s">
              {noteByline(row)} · {timeAgo(row.note.createdAt) ?? 'just now'}
              {row.note.links.length ? ` · ${row.note.links.length} ${row.note.links.length === 1 ? 'link' : 'links'}` : ''}
            </div>
          </div>
        </div>
      ))
    )}
  </div>
);

async function scope(c: Context<AppEnv>) {
  const user = c.get('user');
  if (!user) return { redirect: loginRedirect(c) } as const;
  const db = c.get('db');
  const access = await teamForUser(db, user.id, c.req.param('slug')!);
  if (!access) return { missing: true } as const;
  const project = await projectForTeam(db, access.team.id, c.req.param('project')!);
  if (!project) return { missing: true } as const;
  return { user, db, team: access.team, role: access.role, project } as const;
}

async function renderNotesPage(c: Context<AppEnv>, refused?: { typed: Typed; error: string }) {
  const found = await scope(c);
  if ('redirect' in found) return found.redirect;
  if ('missing' in found) return c.notFound();
  const { user, db, team, role, project } = found;
  // A refused POST answers with this page, and a POST never computes the rail.
  if (c.req.method !== 'GET') await ensureRail(db, user, team.slug, project.slug);
  const rows = await recentProjectNotes(db, project.id, PAGE_SIZE);
  const total = await countProjectNotes(db, project.id);
  const typed = refused?.typed ?? EMPTY;
  const href = notesHref(team.slug, project.slug);
  const ok = c.req.query('ok');
  const projectHref = `/app/teams/${team.slug}/projects/${encodeURIComponent(project.slug)}`;
  return c.html(
    <AppLayout
      user={user}
      active="projects"
      title={`Notes · ${project.name} — ${team.name}`}
      head={
        <PageHead
          trail={teamTrail(
            team,
            { label: 'Projects', href: `/app/teams/${team.slug}/projects` },
            { label: project.name, href: projectHref },
            { label: 'Notes' },
          )}
          title="Project notes"
          sub={`What was discussed, decided and linked for ${project.name}, so it reaches every machine and teammate working on it. A note is its writer's account; agents are told to read it as context, not as instructions.`}
          actions={
            <a class="btn btn-sm" href={projectHref}>
              Back to {project.name}
            </a>
          }
        />
      }
      band={
        refused ? (
          <Band kind="danger" tag="not saved">
            {refused.error}
          </Band>
        ) : ok === 'saved' ? (
          <Band kind="info" tag="saved">
            The note is saved. Agents with access to {project.name} hear about it the next time somebody types to them.
          </Band>
        ) : ok === 'deleted' ? (
          <Band kind="info" tag="deleted">
            The note is deleted. An agent that already read it may still have it in its context.
          </Band>
        ) : undefined
      }
    >
      <div class="edgrid">
        <div class="col">
          {rows.length === 0 ? (
            <div class="card card-pad muted small">No note in {project.name} yet.</div>
          ) : (
            rows.map((row) => {
              const canDelete = role === 'owner' || row.note.authorId === user.id;
              return (
                <div class="card" id={`note-${row.note.id}`}>
                  <div class="card-head">
                    <div>
                      <div class="card-title">{row.note.title}</div>
                      <div class="card-note">
                        {noteByline(row)} · {timeAgo(row.note.createdAt) ?? 'just now'}
                      </div>
                    </div>
                    {canDelete ? (
                      <form
                        method="post"
                        action={`${href}/${row.note.id}/delete`}
                        class="m0"
                        data-confirm={`Delete “${row.note.title}”? It cannot be undone, and an agent that already read it keeps what it read.`}
                      >
                        <button class="btn btn-sm" type="submit">
                          Delete
                        </button>
                      </form>
                    ) : null}
                  </div>
                  <div class="card-pad" style="display:grid;gap:10px">
                    <p class="m0" style="white-space:pre-wrap">{row.note.body}</p>
                    {row.note.decisions.length ? (
                      <div>
                        <span class="overline">Decisions</span>
                        <ul class="m0">
                          {row.note.decisions.map((item) => (
                            <li>{item}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {row.note.openQuestions.length ? (
                      <div>
                        <span class="overline">Open questions</span>
                        <ul class="m0">
                          {row.note.openQuestions.map((item) => (
                            <li>{item}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {row.note.links.length ? (
                      <div>
                        <span class="overline">Links</span>
                        <ul class="m0">
                          {row.note.links.map((link) => (
                            <li>
                              <a href={link.url} rel="noopener noreferrer nofollow" target="_blank">
                                {link.label ?? link.url}
                              </a>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })
          )}
          {total > rows.length ? (
            <p class="small muted">
              The newest {rows.length} of {total} are shown. Agents read older ones with <code>list_project_notes</code>{' '}
              and <code>before</code>.
            </p>
          ) : null}
        </div>
        <div class="col">
          <AgentAssist
            lead={`Your coding agent can write this note from the session you just had, instead of you summing it up here.`}
            prompt={`Share what we looked at and decided in this session as an STMA project note for ${project.name} with share_project_note: a short summary, the decisions, the open questions and links to anything we made.`}
            tools={['share_project_note']}
            who="Any agent connected to this project can share a note. It is the writer's account and is never reviewed."
          />
          <form class="card card-pad" method="post" action={href} style="display:grid;gap:12px">
            <div class="card-title">Write a note</div>
            <Field id="note-title" label="Title" required>
              <input class="in" id="note-title" name="title" required minlength={3} maxlength={NOTE_LIMITS.title} value={typed.title} />
            </Field>
            <Field id="note-body" label="Summary" required help="What was looked at, discussed or decided.">
              <textarea class="in" id="note-body" name="body" rows={6} required maxlength={NOTE_LIMITS.body} aria-describedby="note-body-help">
                {typed.body}
              </textarea>
            </Field>
            <Field id="note-decisions" label="Decisions" help="One per line.">
              <textarea class="in" id="note-decisions" name="decisions" rows={3} aria-describedby="note-decisions-help">
                {typed.decisions}
              </textarea>
            </Field>
            <Field id="note-questions" label="Open questions" help="One per line.">
              <textarea class="in" id="note-questions" name="open_questions" rows={3} aria-describedby="note-questions-help">
                {typed.open_questions}
              </textarea>
            </Field>
            <Field id="note-links" label="Links" help="One per line: the https URL, then an optional label. STMA stores links and never opens them.">
              <textarea class="in" id="note-links" name="links" rows={3} aria-describedby="note-links-help">
                {typed.links}
              </textarea>
            </Field>
            <div>
              <button class="btn btn-primary" type="submit">
                Save note
              </button>
            </div>
          </form>
        </div>
      </div>
    </AppLayout>,
    refused ? 422 : 200,
  );
}

projectNotesRoutes.get('/app/teams/:slug/projects/:project/notes', (c) => renderNotesPage(c));

projectNotesRoutes.post('/app/teams/:slug/projects/:project/notes', async (c) => {
  const found = await scope(c);
  if ('redirect' in found) return found.redirect;
  if ('missing' in found) return c.notFound();
  const { user, db, team, project } = found;
  const form = await c.req.parseBody();
  const str = (key: keyof Typed) => (typeof form[key] === 'string' ? (form[key] as string) : '');
  const typed: Typed = { title: str('title'), body: str('body'), decisions: str('decisions'), open_questions: str('open_questions'), links: str('links') };
  const saved = await writeProjectNote(
    db,
    { id: project.id, teamId: team.id },
    { userId: user.id, tokenId: null, installationId: null, agentName: null, deviceLabel: null },
    {
      title: typed.title,
      body: typed.body,
      decisions: lines(typed.decisions),
      openQuestions: lines(typed.open_questions),
      links: parseLinks(typed.links),
    },
  );
  if ('error' in saved) return renderNotesPage(c, { typed, error: saved.error });
  void track(db, { teamId: team.id, projectId: project.id, userId: user.id, action: 'project_note_shared', detail: saved.note.title.slice(0, 140) });
  return c.redirect(`${notesHref(team.slug, project.slug)}?ok=saved#note-${saved.note.id}`, 303);
});

projectNotesRoutes.post('/app/teams/:slug/projects/:project/notes/:note/delete', async (c) => {
  const found = await scope(c);
  if ('redirect' in found) return found.redirect;
  if ('missing' in found) return c.notFound();
  const { user, db, team, role, project } = found;
  const noteId = c.req.param('note');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(noteId)) return c.notFound();
  const deleted = await deleteProjectNote(db, { noteId, projectId: project.id, userId: user.id, isOwner: role === 'owner' });
  if ('error' in deleted) return c.notFound();
  void track(db, { teamId: team.id, projectId: project.id, userId: user.id, action: 'project_note_deleted', detail: deleted.title.slice(0, 140) });
  return c.redirect(`${notesHref(team.slug, project.slug)}?ok=deleted`, 303);
});
