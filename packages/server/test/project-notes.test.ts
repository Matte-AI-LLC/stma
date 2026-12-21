import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { noteKey, renderNews, unseenNotes, type News } from '../../cli/src/news';
import { generatePat } from '../src/auth/pat';
import { agentInstallations, projectNotes, projectWorkLog, projects, teams, tokens, users } from '../src/db/schema';
import { dayBounds } from '../src/domain/projectWorkLog';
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

describe('project work log', () => {
  async function connection(username: string, display: string, slug = projectSlug) {
    const [user] = await srv.db.select().from(users).where(eq(users.username, username));
    const [project] = await srv.db.select().from(projects).where(eq(projects.slug, slug));
    const pat = generatePat();
    const [token] = await srv.db.insert(tokens).values({
      userId: user!.id, name: display, scope: 'project', teamId: project!.teamId, projectId: project!.id,
      tokenHash: pat.hash, prefix: pat.prefix, activatedAt: new Date(),
    }).returning();
    const [agent] = await srv.db.insert(agentInstallations).values({
      userId: user!.id, tokenId: token!.id, name: display, clientType: 'codex', deviceFingerprint: randomUUID(),
    }).returning();
    return { credential: pat.token, id: agent!.id };
  }

  it('attributes a report to the authenticated installation and account, even with a misleading agent name', async () => {
    const writer = await connection('noter', 'codex-note-mate');
    const other = await connection('noter', 'second-device');
    const mate = await connection('note-mate', 'codex-noter');
    const outside = await connection('noter', 'other-project', otherSlug);
    const input = { category: 'Tasarım', summary: 'UI SSOT Canva’da hazırlanıyor', status: 'in_progress', request_id: randomUUID() };
    const write = (params: Record<string, unknown>, token = writer.credential) => call('log_project_work', params, token);
    for (const field of ['username', 'agent', 'owner', 'via', 'installation_id', 'user_id']) {
      expect((await write({ ...input, [field]: mate.id })).isError).toBe(true);
    }
    expect((await write({ ...input, team: teamSlug, project: projectSlug }, laptop)).isError).toBe(true);
    expect((await write({ ...input, link: 'javascript:alert(1)' })).isError).toBe(true);
    expect((await write({ ...input, link: 'https://user:secret@example.org' })).isError).toBe(true);
    expect((await write({ ...input, project: otherSlug })).isError).toBe(true);
    const first = await write(input);
    expect(first.isError, first.text).toBe(false);
    const { logId } = first.data.entry;
    expect(first.data.entry).toMatchObject({ username: 'noter', agent: 'codex-noter', installationId: writer.id, revision: 1 });
    expect((await write(input)).data.replayed).toBe(true);
    expect((await write({ ...input, status: 'completed' })).isError).toBe(true);
    const edit = { ...input, log_id: logId, expected_revision: 1, summary: 'UI SSOT Canva’ya işlendi', status: 'completed',
      request_id: randomUUID(), link: 'https://www.canva.com/design/example' };
    for (const wrong of [mate, other, outside]) expect((await write(edit, wrong.credential)).isError).toBe(true);
    const replies = await Promise.all([write(edit), write({ ...edit, request_id: randomUUID() })]);
    expect(replies.filter((r) => r.isError)).toHaveLength(1);
    expect(replies.find((r) => r.isError)?.text).toMatch(/revision changed/i);
    expect((await write(input)).data.entry.revision).toBe(1);
    const read = (params = {}, token = mate.credential) => call('list_project_work_log', params, token);
    expect((await read({ status: 'in_progress' })).data.items).toEqual([]);
    expect((await read({ log_id: logId }, outside.credential)).data.items).toEqual([]);
    expect((await read({ project: otherSlug })).isError).toBe(true);
    expect((await read({ log_id: logId })).data.items.map((r: any) => r.revision)).toEqual([2, 1]);
    const current = (await read({ category: input.category, username: 'noter', agent: 'codex-noter' })).data.items;
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({ status: 'completed', revision: 2, summary: edit.summary });
    const team = `/app/teams/${teamSlug}`;
    const root = `${team}/projects/${projectSlug}`;
    for (const path of [root, `${root}/work`, `${team}/work`, `${root}/work-log`, `${root}/work-log?log_id=${logId}`]) {
      const response = await fetch(srv.url + path, { headers: memberCookie });
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain(edit.summary);
      expect(html).toContain('codex-noter');
      expect(html).toContain('Completed');
      expect(html.includes(input.summary)).toBe(path.includes('log_id'));
      if (path !== root) expect(html).toMatch(/class="rail-link active"[^>]*>\s*Work\s*</);
      if (path === `${root}/work`) {
        expect(html).toContain('id="work-log"');
        expect(html).toContain(`href="${root}/work-log?day=today"`);
        expect(html).toContain(`href="${root}/work-log">All updates`);
        expect(html).toContain(`href="${root}/work-log?log_id=${logId}"`);
      }
    }
    const secret = 'stma_' + 'a'.repeat(40);
    const clean = await write({ ...input, request_id: randomUUID(), summary: 'Removed ' + secret });
    expect(clean.data.redacted).toBe(true);
    expect(JSON.stringify(await srv.db.select().from(projectWorkLog))).not.toContain(secret);
    await srv.db.update(agentInstallations).set({ revokedAt: new Date() }).where(eq(agentInstallations.id, writer.id));
    expect((await write({ ...input, request_id: randomUUID() })).data?.entry).toBeUndefined();
    expect((await read({ log_id: logId })).data.items).toHaveLength(2);
  });

  it('recovers the last report on a local day after a later revision, including decisions and outputs', async () => {
    const writer = await connection('noter', 'day-history');
    const report = { summary: 'Preparing test environment', category: 'Infrastructure', status: 'in_progress',
      decisions: ['Use the test subscription'], outputs: ['Preview ready'], request_id: randomUUID() };
    const saved = await call('log_project_work', report, writer.credential);
    expect(saved.isError, saved.text).toBe(false);
    const logId = saved.data.entry.logId;
    const edit = { ...report, log_id: logId, expected_revision: 1, status: 'completed', request_id: randomUUID(),
      summary: 'Test environment ready', outputs: ['71 product tests passed'], decisions: ['Keep test data isolated'] };
    expect((await call('log_project_work', edit, writer.credential)).isError).toBe(false);
    for (const [revision, at] of [[1, '2026-12-18T20:59:59Z'], [2, '2026-12-18T21:00:00Z']] as const) {
      await srv.db.update(projectWorkLog).set({ createdAt: new Date(at) })
        .where(and(eq(projectWorkLog.logId, logId), eq(projectWorkLog.revision, revision)));
    }
    const read = (day: string, time_zone = 'Europe/Istanbul') => call('list_project_work_log',
      { day, time_zone, category: report.category }, writer.credential);
    const yesterday = await read('2026-12-18');
    expect(yesterday.data.items).toHaveLength(1);
    expect(yesterday.data.items[0]).toMatchObject({ status: 'in_progress', outputs: report.outputs, decisions: report.decisions });
    expect((await read('2026-12-19')).data.items[0]).toMatchObject({ status: 'completed', outputs: edit.outputs, decisions: edit.decisions });
    expect((await read('2026-12-18', 'UTC')).data.items.map((r: any) => r.revision)).toEqual([2]);
    expect((await read('2026-02-30')).isError).toBe(true);
    expect((await read('2026-12-19', 'Unknown/Invalid')).isError).toBe(true);
    expect((await call('log_project_work', { ...report, run_id: randomUUID(), request_id: randomUUID() }, writer.credential)).isError).toBe(true);
    const path = `${srv.url}/app/teams/${teamSlug}/projects/${projectSlug}/work-log?time_zone=Europe%2FIstanbul&day=`;
    const html = await (await fetch(path + '2026-12-19', { headers: memberCookie })).text();
    expect(html).toContain('Progress on 2026-12-19');
    expect(html).toContain('71 product tests passed');
    expect(html).toContain('Keep test data isolated');
    expect(html).not.toContain('Preparing test environment');
    expect((await fetch(path + '2026-99-90', { headers: memberCookie })).status).toBe(400);
    const short = dayBounds('2026-03-08', 'America/New_York');
    expect(short.end.getTime() - short.start.getTime()).toBe(23 * 3600_000);
  });

  it('shows recent ticket-free reports in Work within the selected project or workspace', async () => {
    const team = `/app/teams/${teamSlug}`;
    const project = `${team}/projects/${otherSlug}`;
    const page = async (path: string) => {
      const response = await fetch(srv.url + path, { headers: memberCookie });
      expect(response.status).toBe(200);
      return response.text();
    };
    const report = async (credential: string, summary: string) => {
      const saved = await call('log_project_work', {
        category: 'Testing', summary, status: 'in_progress', request_id: randomUUID(),
      }, credential);
      expect(saved.isError, saved.text).toBe(false);
    };
    const writer = await connection('noter', 'other-tests', otherSlug);
    for (let i = 1; i <= 5; i++) await report(writer.credential, `Validating batch ${i}`);
    await report((await connection('noter', 'notes-tests')).credential, 'Testing the notes editor');
    await form(`${srv.url}/app/teams`, { name: 'Private lab' }, ownerCookie);
    await form(`${srv.url}/app/projects`, { team: 'private-lab', project: 'internal' }, ownerCookie);
    await report((await connection('noter', 'private-tests', 'internal')).credential, 'Testing a private release');

    const work = await page(project + '/work');
    expect(work.match(/Validating batch \d/g)).toEqual([5, 4, 3, 2].map(i => `Validating batch ${i}`));
    expect(work).toContain('In progress');
    expect(work).toContain('All items<span class="tab-n">0</span>');
    expect(work).not.toContain('No unarchived work');
    expect(work).toContain(`href="${project}/work?archived=1">Show archived`);
    expect(work).not.toContain('Testing the notes editor');
    expect(await page(project + '/work-log')).toContain('Validating batch 1');
    for (const tab of ['board', 'mine', 'dispatched']) {
      const filtered = await page(`${project}/work?tab=${tab}`);
      expect(filtered).toContain(`href="${project}/work-log"`);
      expect(filtered).not.toContain('Validating batch');
    }
    const queue = await page(team + '/work');
    expect(queue).toContain('Testing the notes editor');
    expect(queue).toContain('Validating batch 5');
    expect(queue).toContain(`href="${project}/work-log"`);
    expect(queue).toContain(`href="${team}/projects/${projectSlug}/work-log"`);
    expect(queue).not.toContain('Testing a private release');
    expect(queue).not.toContain('Validating batch 2');
    expect(queue).toContain(`href="${team}/work?page=2"`);
    const older = await page(team + '/work?page=2');
    expect(older).toContain('Validating batch 2');
    expect(older).not.toContain('Validating batch 3');
    expect(older).not.toContain('Testing a private release');

    const ticket = await call('create_work', {
      request_id: randomUUID(), contract: { title: 'Review validation results' },
    }, writer.credential);
    expect(ticket.isError, ticket.text).toBe(false);
    const mixed = await page(project + '/work');
    expect(mixed).toContain('Review validation results');
    expect(mixed).toContain('All items<span class="tab-n">1</span>');
    expect(mixed).toContain('Validating batch 5');
  });
});
