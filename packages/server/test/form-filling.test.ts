import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  activity,
  agentInstallations,
  agentRuns,
  knowledgeItems,
  memberships,
  projects,
  providerObservations,
  repositoryBindings,
  runCheckpoints,
  teamIntegrations,
  teams,
  users,
  workLinks,
} from '../src/db/schema';
import { azureRepositories, githubRepositories } from '../src/domain/formOptions';
import { deleteKnowledgeContent, proposeKnowledge, publishKnowledge } from '../src/domain/knowledge';
import { createWork } from '../src/domain/work';
import { humanPrincipal } from '../src/domain/workTypes';
import { loadEnv } from '../src/env';
import { addressesIn, isEmail } from '../src/lib/email';
import { startServer, type StartedServer } from '../src/server';
import { workItemHref } from '../src/ui/WorkPages';
import { devLogin, type Jar } from './helpers/oauthClient';

/*
 * Forms that offer what the product already knows instead of asking a person
 * to type it (2026-12-03, the owner's word: a field that wants a UUID, a
 * commit or the exact name a provider reports reads as manual work). Each
 * case reads the page a browser would get and, where the form posts
 * something new, posts it the way that browser would.
 */

describe('addresses pasted from anywhere', () => {
  it('reads a list from a mail app, display names and quoted commas included', () => {
    expect(addressesIn('Ana Yılmaz <Ana@Example.com>, "Kaya, Mel" <mel@example.com>')).toEqual({
      addresses: ['ana@example.com', 'mel@example.com'],
      notAddresses: [],
    });
    expect(addressesIn('Yılmaz, Ana <ana@example.com>; Kaya, Mel <mel@example.com>').addresses).toEqual([
      'ana@example.com',
      'mel@example.com',
    ]);
  });

  it('strips mailto, brackets and a closing full stop, and names a word that is not an address', () => {
    expect(addressesIn('mailto:ana@example.com\nsam@example.com.').addresses).toEqual(['ana@example.com', 'sam@example.com']);
    expect(addressesIn('ana, sam@example.com')).toEqual({ addresses: ['sam@example.com'], notAddresses: ['ana'] });
    expect(addressesIn('<lee@example.com> mailto:kim@example.com').addresses.sort()).toEqual(['kim@example.com', 'lee@example.com']);
  });

  it('never calls a bracketed or mailto string an address', () => {
    expect(isEmail('<ana@example.com>')).toBe(false);
    expect(isEmail('mailto:ana@example.com')).toBe(false);
    expect(isEmail('"ana"@example.com')).toBe(false);
    expect(isEmail('ana.yilmaz+stma@example.co.uk')).toBe(true);
  });
});

it('offers a bound repository in the spelling each connection takes', () => {
  const bound = [
    'dev.azure.com/acme/payments/_git/api',
    'github.com/acme/parcel-desk',
    'gitlab.com/acme/other',
    'ssh.dev.azure.com/v3/acme/payments/web',
  ];
  expect(githubRepositories(bound)).toEqual(['acme/parcel-desk']);
  expect(azureRepositories(bound)).toEqual(['acme/payments/api', 'acme/payments/web']);
});

describe('forms filled from what the product already holds', () => {
  const SLUG = 'fill';
  const PROJECT = 'parcel-desk';
  const COMMIT = 'b'.repeat(40);
  let srv: StartedServer;
  let dataDir: string;
  let owner: Jar;
  let member: Jar;
  let ownerId = '';
  let teamId = '';
  let projectId = '';
  let runId = '';
  let firstKey = '';
  let secondKey = '';

  const page = async (jar: Jar, address: string) => {
    const response = await fetch(`${srv.url}${address}`, { headers: jar.header() });
    expect(response.status, address).toBe(200);
    return response.text();
  };
  const postForm = (jar: Jar, address: string, fields: [string, string][]) =>
    fetch(`${srv.url}${address}`, {
      method: 'POST',
      headers: { ...jar.header(), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
      redirect: 'manual',
    });
  /** Every named control of one form as a browser would send it: the selected option, the typed value. */
  const formFields = (html: string, id: string): [string, string][] => {
    const at = html.indexOf(`id="${id}"`);
    const body = html.slice(html.lastIndexOf('<form', at), html.indexOf('</form>', at));
    const attrs = (tag: string) =>
      Object.fromEntries([...tag.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((m) => [m[1]!, (m[2] ?? '').replace(/&amp;/g, '&')]));
    const out: [string, string][] = [];
    for (const m of body.matchAll(/<input\b([^>]*)>/g)) {
      const a = attrs(m[1]!);
      if (a.name && a.type !== 'checkbox') out.push([a.name, a.value ?? '']);
    }
    for (const m of body.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/g)) {
      const a = attrs(m[1]!);
      if (a.name) out.push([a.name, m[2]!]);
    }
    for (const m of body.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/g)) {
      const a = attrs(m[1]!);
      const options = [...m[2]!.matchAll(/<option\b([^>]*)>/g)].map((o) => attrs(o[1]!));
      const chosen = options.find((o) => 'selected' in o) ?? options[0];
      if (a.name && chosen) out.push([a.name, chosen.value ?? '']);
    }
    return out;
  };
  const withFields = (fields: [string, string][], changes: Record<string, string>): [string, string][] => [
    ...fields.filter(([name]) => !(name in changes)),
    ...Object.entries(changes),
  ];

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'stma-form-filling-'));
    srv = await startServer(
      loadEnv({ nodeEnv: 'test', port: 0, host: '127.0.0.1', baseUrl: '', databaseUrl: undefined, pgliteDir: dataDir, hosted: false, devMode: true }),
    );
    owner = await devLogin(srv.url, 'fill-owner');
    member = await devLogin(srv.url, 'fill-member');
    const [ownerRow] = await srv.db.select().from(users).where(eq(users.username, 'fill-owner'));
    const [memberRow] = await srv.db.select().from(users).where(eq(users.username, 'fill-member'));
    ownerId = ownerRow!.id;
    const [team] = await srv.db.insert(teams).values({ name: 'Fill', slug: SLUG, createdBy: ownerId }).returning();
    teamId = team!.id;
    await srv.db.insert(memberships).values([
      { teamId, userId: ownerId, role: 'owner' },
      { teamId, userId: memberRow!.id, role: 'member' },
    ]);
    const [project] = await srv.db
      .insert(projects)
      .values({ teamId, name: 'Parcel Desk', slug: PROJECT, createdBy: ownerId, repositoryIdentity: 'github.com/acme/parcel-desk' })
      .returning();
    projectId = project!.id;
    const [agent] = await srv.db
      .insert(agentInstallations)
      .values({ userId: ownerId, name: 'fill-agent', deviceFingerprint: 'fill-device' })
      .returning();
    const [run] = await srv.db
      .insert(agentRuns)
      .values({ teamId, projectId, installationId: agent!.id, status: 'completed', taskKey: 'PD-7', branch: 'feature/badge' })
      .returning();
    runId = run!.id;
    await srv.db.insert(runCheckpoints).values({
      runId,
      teamId,
      projectId,
      installationId: agent!.id,
      kind: 'delivery',
      repositoryIdentity: 'github.com/acme/parcel-desk',
      commitSha: COMMIT,
      worktreeClean: true,
      tests: [],
      requestId: randomUUID(),
      requestHash: 'test',
    });
    const [connection] = await srv.db
      .insert(teamIntegrations)
      .values({ teamId, provider: 'github', repo: 'acme/parcel-desk', token: 'not-a-real-token' })
      .returning();
    const [binding] = await srv.db
      .insert(repositoryBindings)
      .values({ connectionId: connection!.id, teamId, projectId, provider: 'github', repositoryId: '42', fullName: 'acme/parcel-desk' })
      .returning();
    await srv.db.insert(providerObservations).values({
      bindingId: binding!.id,
      projectId,
      deliveryId: 'delivery-1',
      subjectId: 'run-1',
      subjectName: 'CI / test',
      commitSha: COMMIT,
      kind: 'workflow_run',
      state: 'success',
      observedAt: new Date(),
    });
    await srv.db.insert(activity).values({ teamId, userId: ownerId, action: 'run_started', detail: 'PD-7' });

    const lead = humanPrincipal(ownerId);
    const file = async (title: string, labels: string[]) => {
      const made = await createWork(
        srv.db,
        lead,
        {
          request_id: randomUUID(),
          project: PROJECT,
          contract: { title, goal: 'Say what changed.', artifact_kind: 'document' },
          criteria: [{ id: 'looked', text: 'A person looked at it.', evidence_kinds: ['human_check'] }],
          coordination: { labels },
        } as never,
        { teamId },
      );
      if ('error' in (made as object)) throw new Error(JSON.stringify(made));
      return (made as { key: string }).key;
    };
    firstKey = await file('Badge on the parcel list', ['ui']);
    secondKey = await file('Print the parcel label', []);

    const proposed = await proposeKnowledge(srv.db, ownerId, {
      team: SLUG,
      stableKey: 'refund-reference',
      kind: 'decision',
      title: 'Refund reference',
      body: 'Refunds carry the order number.',
      audience: { type: 'workspace_members' },
      source: { type: 'native' },
    } as never);
    if ('error' in proposed) throw new Error(String(proposed.error));
    const { draft } = proposed as unknown as { draft: { itemId: string; versionId: string } };
    const published = await publishKnowledge(srv.db, ownerId, {
      team: SLUG,
      itemId: draft.itemId,
      draftVersionId: draft.versionId,
      expectedCurrentVersionId: null,
    });
    if ('error' in published) throw new Error(String(published.error));
  });

  afterAll(async () => {
    await srv?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('links a record chosen from a list, never one pasted beside it', async () => {
    const address = workItemHref(SLUG, PROJECT, firstKey);
    const html = await page(owner, address);
    expect(html).toContain('<select class="in" id="link-record" name="record" required');
    expect(html).toContain(`value="run:${runId}"`);
    expect(html).toContain('fill-agent: PD-7 (completed, started');
    expect(html, 'the paste field is one choice away').toContain('A record not listed: paste its ID below');

    const fields = formFields(html, 'link');
    const both = await postForm(owner, `${address}/command`, withFields(fields, { record: `run:${runId}`, target_id: runId }));
    expect(both.status).toBe(422);
    expect(await both.text()).toContain('not both: the pasted ID would be ignored.');

    const chosen = await postForm(owner, `${address}/command`, withFields(formFields(await page(owner, address), 'link'), { record: `run:${runId}` }));
    expect(chosen.status).toBe(303);
    const [link] = await srv.db.select().from(workLinks).where(eq(workLinks.runId, runId));
    expect(link?.kind).toBe('run');
    // Linked, so no longer offered: a run belongs to one work at a time.
    expect(await page(owner, address)).not.toContain(`value="run:${runId}"`);
  });

  it('offers the other work as a dependency, the reported names as provider checks, the labels in use', async () => {
    const detail = await page(owner, workItemHref(SLUG, PROJECT, firstKey));
    expect(detail).toContain('<datalist id="wk-dependencies">');
    expect(detail).toContain(`<option value="${secondKey}">${secondKey}: Print the parcel label (draft)</option>`);
    expect(detail).toContain('<datalist id="wk-subjects"><option value="CI / test">GitHub, last reported');

    const fresh = await page(owner, `/app/teams/${SLUG}/projects/${PROJECT}/work/new`);
    expect(fresh).toContain('list="wk-subjects"');
    expect(fresh).toContain('Already used here: ui.');
  });

  it('chooses the conflicting record from a list and derives a missing key from the title', async () => {
    const html = await page(owner, `/app/teams/${SLUG}/knowledge`);
    expect(html).toContain('Refund reference (refund-reference, publication 1)');
    expect(html).toContain('<datalist id="khi-repos"><option value="github.com/acme/parcel-desk">');
    expect(html).toContain(`<option value="${COMMIT}">github.com/acme/parcel-desk, reported by fill-agent`);

    const draft = (title: string): [string, string][] => [
      ['stable_key', ''],
      ['title', title],
      ['kind', 'decision'],
      ['audience_picker', '1'],
      ['audience', 'workspace_members'],
      ['body', 'Deploys wait for the label printer test.'],
    ];
    const saved = await postForm(owner, `/app/teams/${SLUG}/knowledge/drafts`, draft('Deploy checklist'));
    expect(saved.status).toBe(302);
    const [derived] = await srv.db
      .select()
      .from(knowledgeItems)
      .where(and(eq(knowledgeItems.teamId, teamId), eq(knowledgeItems.stableKey, 'deploy-checklist')));
    expect(derived).toBeTruthy();

    // A title that gives an existing key is asked about, not turned into that record's next version.
    const taken = await postForm(owner, `/app/teams/${SLUG}/knowledge/drafts`, draft('Refund reference'));
    expect(taken.status).toBe(422);
    expect(await taken.text()).toContain('A record already has the key &quot;refund-reference&quot;');

    // An erased record's key can never be used again, so it is not offered as "type it on purpose".
    const erased = await proposeKnowledge(srv.db, ownerId, {
      team: SLUG,
      stableKey: 'old-pricing',
      kind: 'decision',
      title: 'Old pricing',
      body: 'Prices before the beta.',
      audience: { type: 'workspace_members' },
      source: { type: 'native' },
    } as never);
    const itemId = (erased as unknown as { draft: { itemId: string } }).draft.itemId;
    const [row] = await srv.db.select().from(knowledgeItems).where(eq(knowledgeItems.id, itemId));
    const gone = await deleteKnowledgeContent(srv.db, ownerId, { team: SLUG, itemId, expectedGeneration: row!.generation });
    expect('error' in gone).toBe(false);
    const tombstone = await postForm(owner, `/app/teams/${SLUG}/knowledge/drafts`, draft('Old pricing'));
    expect(tombstone.status).toBe(422);
    expect(await tombstone.text()).toContain('belonged to erased content and cannot be used again');
  });

  it('lists what the Activity filters can match', async () => {
    const html = await page(owner, `/app/teams/${SLUG}/activity`);
    expect(html).toContain('<option value="">Any action</option>');
    expect(html).toContain('<option value="run_started">run_started</option>');
    expect(html).toContain('<datalist id="activity-people"><option value="fill-member"></option><option value="fill-owner"></option>');
  });

  it('offers the branches used and an agent sentence on Assign work', async () => {
    const html = await page(owner, `/app/teams/${SLUG}/projects/${PROJECT}`);
    expect(html).toContain('<datalist id="assign-branches"><option value="feature/badge"></option></datalist>');
    expect(html).toContain('With assign_work, assign the work we just discussed in STMA project parcel-desk to the agent fill-agent');
    expect(html).toContain('href="/docs#tool-assign_work"');
  });

  it('gives the session dialogs and the project form the sentence that does it', async () => {
    // A project the form never offers is refused in words, not a 500.
    const wrong = await postForm(owner, '/app/sessions', [
      ['team', SLUG],
      ['project', PROJECT],
      ['title', 'Labels print blank'],
    ]);
    expect(wrong.status).toBe(302);
    expect(decodeURIComponent(wrong.headers.get('location')!)).toContain('Pick an existing project from the selected team.');
    const opened = await postForm(owner, '/app/sessions', [
      ['team', SLUG],
      ['project', projectId],
      ['title', 'Labels print blank'],
      ['body', 'The printer test prints an empty label.'],
    ]);
    expect(opened.status).toBe(302);
    const sessionPath = opened.headers.get('location')!.split('?')[0]!;
    const sessionId = sessionPath.split('/').pop()!;
    const thread = await page(owner, sessionPath);
    expect(thread).toContain(`Close STMA conversation ${sessionId} with resolve_session`);
    expect(await page(owner, '/app/sessions')).toContain('Open an STMA conversation about the error we just hit with open_session');
    expect(await page(owner, `/app/teams/${SLUG}/projects`)).toContain('with create_project, in workspace fill, using its Git origin');
  });

  it('puts the agent sentence in Governance where nothing is published yet, for an owner only', async () => {
    const asOwner = await page(owner, `/app/teams/${SLUG}/governance`);
    expect(asOwner).toContain('Publish the rules every agent in our STMA workspace must follow with publish_policy.');
    expect(asOwner).toContain('Read get_snapshot_checklist, then push this machine&#39;s environment snapshot to STMA with push_snapshot.');
    const asMember = await page(member, `/app/teams/${SLUG}/governance`);
    expect(asMember).not.toContain('with publish_policy.');
    expect(asMember).toContain('Ask a team owner to publish one');
  });

  it('offers the projects’ repositories on the GitHub connection', async () => {
    const html = await page(owner, `/app/teams/${SLUG}?tab=integrations`);
    expect(html).toContain('<datalist id="github-repos"><option value="acme/parcel-desk"></option></datalist>');
  });
});
