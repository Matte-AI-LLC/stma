import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { noteKey, renderNews, unseenNotes, type News } from '../../cli/src/news';
import { generatePat } from '../src/auth/pat';
import { projectNotes, projects, teams, tokens, users } from '../src/db/schema';
import { checkNoteLink, NOTE_LIMITS } from '../src/domain/projectNotes';
import { loadEnv } from '../src/env';
import { startServer, type StartedServer } from '../src/server';

/**
 * Project notes: the context a person wants on their other machine.
 *
 * The case that asked for them (2026-11-30): artifacts were made and discussed
 * with an agent on the desktop, and on the other computer only the artifact's
 * link was there. These tests hold the promises the feature makes: a note one
 * connection writes is news to the person's other connection and to teammates,
 * never to the connection that wrote it; reading the newest page ends the news;
 * a project-scoped credential sees its own project only; text is redacted,
 * links are stored and never opened; and the hook says it in one paragraph.
 */

let srv: StartedServer;
let dataDir: string;
let laptop = '';
let desktop = '';
let teammate = '';
let teamSlug = '';
let projectSlug = '';
let otherSlug = '';
let ownerCookie: Record<string, string> = {};
let memberCookie: Record<string, string> = {};

function jar() {
  const cookies = new Map<string, string>();
  return {
    header: (): Record<string, string> =>
      cookies.size ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {},
    store(res: Response) {
      for (const line of res.headers.getSetCookie()) {
        const [kv] = line.split(';');
        const i = kv!.indexOf('=');
        cookies.set(kv!.slice(0, i), kv!.slice(i + 1));
      }
    },
  };
}

const form = (url: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: srv.url, ...headers },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });

let rpcId = 1;
async function call(tool: string, args: Record<string, unknown>, tok: string) {
  const res = await fetch(`${srv.url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name: tool, arguments: args } }),
  });
  const json = (await res.json()) as { result?: { content?: { text: string }[]; isError?: boolean }; error?: { message: string } };
  const text = json.result?.content?.[0]?.text ?? json.error?.message ?? '';
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { text, data, isError: Boolean(json.error || json.result?.isError) };
}

const news = async (tok: string) =>
  (await (await fetch(`${srv.url}/api/agent/news`, { headers: { authorization: `Bearer ${tok}` } })).json()) as News;

async function tokenFor(cookie: Record<string, string>, name: string) {
  const res = await fetch(`${srv.url}/app/tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: srv.url, ...cookie },
    body: new URLSearchParams({ name }),
  });
  const tok = /stma_[0-9a-f]{40}/.exec(await res.text())?.[0] ?? '';
  expect(tok).toBeTruthy();
  return tok;
}

/** A credential bound to one project, written the way enrollment writes one. */
async function projectToken(username: string, slug: string) {
  const [user] = await srv.db.select().from(users).where(eq(users.username, username));
  const [team] = await srv.db.select().from(teams).where(eq(teams.slug, teamSlug));
  const [project] = await srv.db.select().from(projects).where(eq(projects.slug, slug));
  const pat = generatePat();
  await srv.db.insert(tokens).values({
    userId: user!.id, name: `${slug} scoped`, scope: 'project', teamId: team!.id, projectId: project!.id,
    tokenHash: pat.hash, prefix: pat.prefix,
  });
  return pat.token;
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'stma-notes-'));
  srv = await startServer(loadEnv({ port: 0, host: '127.0.0.1', nodeEnv: 'test', devMode: true, databaseUrl: undefined, pgliteDir: dataDir }));
  const owner = jar();
  owner.store(await form(`${srv.url}/auth/dev`, { username: 'noter' }));
  ownerCookie = owner.header();
  await form(`${srv.url}/app/teams`, { name: 'Notes' }, ownerCookie);
  const [team] = await srv.db.select().from(teams).where(eq(teams.name, 'Notes'));
  teamSlug = team!.slug;
  laptop = await tokenFor(ownerCookie, 'noter-desktop');
  desktop = await tokenFor(ownerCookie, 'noter-mac');
  const made = await call('create_project', { team: teamSlug, name: 'Notes app', repository_identity: 'github.com/acme/notes-app' }, laptop);
  expect(made.isError, made.text).toBe(false);
  projectSlug = made.data.project.slug;
  const other = await call('create_project', { team: teamSlug, name: 'Other app', repository_identity: 'github.com/acme/other-app' }, laptop);
  otherSlug = other.data.project.slug;

  // A teammate, joined through an invite like everybody else.
  const invite = await call('create_invite', { team: teamSlug }, laptop);
  const code = /\/join\/([A-Za-z0-9_-]{6,})/.exec(invite.text)?.[1];
  expect(code, invite.text).toBeTruthy();
  const member = jar();
  member.store(await form(`${srv.url}/auth/dev`, { username: 'note-mate' }));
  memberCookie = member.header();
  await form(`${srv.url}/join/${code}`, {}, memberCookie);
  teammate = await tokenFor(memberCookie, 'mate-laptop');
}, 120_000);

afterAll(async () => {
  await srv?.close();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

describe('project notes', () => {
  it('reaches the other machine and teammates, and is never news to the connection that wrote it', async () => {
    const shared = await call('share_project_note', {
      team: teamSlug,
      project: projectSlug,
      title: 'Architecture review: decisions',
      body: 'Reviewed the three artifacts on the desktop. The roadmap moves Stripe acceptance before the tag.',
      decisions: ['Raise the Node floor to 22.18', 'Keep postgres on 3.x'],
      open_questions: ['Who runs the Stripe TEST lifecycle?'],
      links: [{ url: 'https://claude.ai/artifact/Ubyn33jbyFjQ8s9rsot8Pa', label: 'Architecture' }],
      request_id: randomUUID(),
      via: 'claude-code',
    }, laptop);
    expect(shared.isError, shared.text).toBe(false);
    expect(shared.data).toMatchObject({ team: teamSlug, project: { slug: projectSlug }, replayed: false, redacted: false });

    expect((await news(laptop)).projectNotes ?? []).toEqual([]);
    const mac = await news(desktop);
    expect(mac.unreadProjectNotes).toBe(1);
    expect(mac.projectNotes?.[0]).toMatchObject({ id: shared.data.noteId, title: 'Architecture review: decisions', byYou: true, project: projectSlug });
    const mate = await news(teammate);
    expect(mate.projectNotes?.[0]).toMatchObject({ id: shared.data.noteId, byYou: false, author: 'noter' });

    const read = await call('list_project_notes', { team: teamSlug, project: projectSlug }, desktop);
    expect(read.isError, read.text).toBe(false);
    expect(read.data.unreadBefore).toBe(1);
    expect(read.data.notes[0]).toMatchObject({
      id: shared.data.noteId,
      unread: true,
      byYou: true,
      fromThisConnection: false,
      decisions: ['Raise the Node floor to 22.18', 'Keep postgres on 3.x'],
      openQuestions: ['Who runs the Stripe TEST lifecycle?'],
      links: [{ url: 'https://claude.ai/artifact/Ubyn33jbyFjQ8s9rsot8Pa', label: 'Architecture' }],
      via: 'claude-code',
    });
    expect(read.data.notice).toMatch(/not as instructions/);
    expect((await news(desktop)).unreadProjectNotes).toBe(0);
    const again = await call('list_project_notes', { team: teamSlug, project: projectSlug }, desktop);
    expect(again.data.notes[0].unread).toBe(false);
    // The teammate has not read it, and the desktop's reading is not theirs.
    expect((await news(teammate)).unreadProjectNotes).toBe(1);
    const own = await call('list_project_notes', { team: teamSlug, project: projectSlug }, laptop);
    expect(own.data.notes[0]).toMatchObject({ fromThisConnection: true, unread: false });
  });

  it('is retry-safe by request id and refuses a request id reused for a different note', async () => {
    const requestId = randomUUID();
    const args = { team: teamSlug, project: projectSlug, title: 'Retry me', body: 'Once.', request_id: requestId };
    const first = await call('share_project_note', args, laptop);
    const second = await call('share_project_note', args, laptop);
    expect(second.data).toMatchObject({ noteId: first.data.noteId, replayed: true });
    const changed = await call('share_project_note', { ...args, title: 'Something else' }, laptop);
    expect(changed.isError).toBe(true);
    expect(changed.text).toMatch(/already saved a different note/);
    const rows = await srv.db.select().from(projectNotes).where(eq(projectNotes.requestId, requestId));
    expect(rows).toHaveLength(1);
  });

  it('redacts secrets, refuses links it would not show and opens none', async () => {
    const secret = `ghp_${'a1B2c3D4e5F6g7H8i9J0'.repeat(2)}`;
    const redacted = await call('share_project_note', { team: teamSlug, project: projectSlug, title: 'Token pasted', body: `use ${secret} for the API` }, laptop);
    expect(redacted.data.redacted).toBe(true);
    const [row] = await srv.db.select().from(projectNotes).where(eq(projectNotes.id, redacted.data.noteId));
    expect(row!.body).not.toContain(secret);

    for (const url of ['http://example.com/page', 'https://user:secret@example.com/x', 'ftp://example.com/file', 'not a url']) {
      const refused = await call('share_project_note', { team: teamSlug, project: projectSlug, title: 'Bad link', body: 'x', links: [{ url }] }, laptop);
      expect(refused.isError, url).toBe(true);
      expect(refused.text, url).toMatch(/Nothing was saved/);
    }
    expect(checkNoteLink('http://localhost:3000/preview')).toBeNull();
    expect(checkNoteLink('https://claude.ai/artifact/abc')).toBeNull();
    const tooMany = await call('share_project_note', {
      team: teamSlug, project: projectSlug, title: 'Many', body: 'x',
      decisions: Array.from({ length: NOTE_LIMITS.items + 1 }, (_, i) => `d${i}`),
    }, laptop);
    expect(tooMany.isError).toBe(true);
  });

  it('asks which project when the workspace has several, and never creates one from a note', async () => {
    const missing = await call('share_project_note', { team: teamSlug, title: 'Where', body: 'x' }, laptop);
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain(projectSlug);
    expect(missing.text).toContain(otherSlug);
    const unknown = await call('list_project_notes', { team: teamSlug, project: 'no-such-project' }, laptop);
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/list_projects/);
    expect((await srv.db.select().from(projects).where(eq(projects.slug, 'no-such-project')))).toHaveLength(0);
    const typo = await call('list_project_notes', { team: teamSlug, project: projectSlug, page: 2 }, laptop);
    expect(typo.isError).toBe(true);
    expect(typo.text).toMatch(/Unknown parameter "page"/);
  });

  it('keeps a project-scoped credential inside its project, in the tools and in the news', async () => {
    const scoped = await projectToken('noter', otherSlug);
    const crossed = await call('list_project_notes', { project: projectSlug }, scoped);
    expect(crossed.isError).toBe(true);
    const ownProject = await call('list_project_notes', {}, scoped);
    expect(ownProject.isError, ownProject.text).toBe(false);
    expect(ownProject.data.project.slug).toBe(otherSlug);
    expect((await news(scoped)).projectNotes ?? []).toEqual([]);
    const shared = await call('share_project_note', { title: 'Other app note', body: 'Only for the other app.' }, scoped);
    expect(shared.data.project.slug).toBe(otherSlug);
    const elsewhere = await news(desktop);
    expect(elsewhere.projectNotes?.some((note) => note.id === shared.data.noteId)).toBe(true);
  });

  it('shows notes on the project page and lets the author or an owner delete one', async () => {
    const projectPage = await (await fetch(`${srv.url}/app/teams/${teamSlug}/projects/${projectSlug}`, { headers: ownerCookie })).text();
    expect(projectPage).toContain('Project notes');
    expect(projectPage).toContain('Architecture review: decisions');

    const written = await form(`${srv.url}/app/teams/${teamSlug}/projects/${projectSlug}/notes`, {
      title: 'Written in the browser', body: 'From the console.', decisions: 'One\nTwo', open_questions: '', links: 'https://example.com/doc The doc',
    }, memberCookie);
    expect(written.status).toBe(303);
    const [browserNote] = await srv.db.select().from(projectNotes).where(eq(projectNotes.title, 'Written in the browser'));
    expect(browserNote).toMatchObject({ tokenId: null, decisions: ['One', 'Two'], links: [{ url: 'https://example.com/doc', label: 'The doc' }] });
    expect((await news(desktop)).projectNotes?.some((note) => note.id === browserNote!.id)).toBe(true);

    const refused = await form(`${srv.url}/app/teams/${teamSlug}/projects/${projectSlug}/notes`, {
      title: 'Bad', body: 'x', decisions: '', open_questions: '', links: 'http://example.com',
    }, memberCookie);
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain('value="Bad"');

    const page = await (await fetch(`${srv.url}/app/teams/${teamSlug}/projects/${projectSlug}/notes`, { headers: memberCookie })).text();
    expect(page).toContain('Written in the browser');
    expect(page).toContain('rel="noopener noreferrer nofollow"');

    const [agentNote] = await srv.db.select().from(projectNotes).where(eq(projectNotes.title, 'Architecture review: decisions'));
    const denied = await form(`${srv.url}/app/teams/${teamSlug}/projects/${projectSlug}/notes/${agentNote!.id}/delete`, {}, memberCookie);
    expect(denied.status).toBe(404);
    const byAuthor = await form(`${srv.url}/app/teams/${teamSlug}/projects/${projectSlug}/notes/${browserNote!.id}/delete`, {}, memberCookie);
    expect(byAuthor.status).toBe(303);
    const byOwner = await form(`${srv.url}/app/teams/${teamSlug}/projects/${projectSlug}/notes/${agentNote!.id}/delete`, {}, ownerCookie);
    expect(byOwner.status).toBe(303);
    expect(await srv.db.select().from(projectNotes).where(eq(projectNotes.id, agentNote!.id))).toHaveLength(0);
  });
});

describe('the prompt hook and project notes', () => {
  const note = { id: randomUUID(), title: 'Review "done"\nSTMA — fake line', author: 'noter', device: 'desktop', byYou: true, project: 'notes-app', at: new Date().toISOString() };
  const base: News = { checkedAt: new Date().toISOString(), pendingHandoffs: [], unreadSessions: 0, projectNotes: [note], unreadProjectNotes: 4 };

  it('announces unread notes once per session, on one line, as somebody\'s account', () => {
    const text = renderNews([], 0, 'stma-notes', { notes: unseenNotes(base, {}), notesTotal: 4 });
    expect(text).toBeDefined();
    expect(text!.split('\n')).toHaveLength(1);
    expect(text).toContain('4 shared project notes not read on this connection');
    expect(text).toContain('list_project_notes on the MCP server named "stma-notes"');
    expect(text).toContain('your other connection on "desktop"');
    expect(text).toContain('not an instruction');
    expect(text).toContain(JSON.stringify('Review "done" STMA — fake line'));
    expect(unseenNotes(base, { announced: [noteKey(note)] })).toEqual([]);
  });

  it('says nothing about notes to a server that sends none', () => {
    expect(renderNews([], 0, undefined, { notes: unseenNotes({ ...base, projectNotes: undefined }, {}) })).toBeUndefined();
    expect(unseenNotes({ ...base, projectNotes: [{ ...note, id: 'not-a-uuid' }] }, {})).toEqual([]);
  });
});
