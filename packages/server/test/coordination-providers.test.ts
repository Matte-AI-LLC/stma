import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, expect, it, vi } from 'vitest';
import { projects, providerObservations, providerPosts, repositoryBindings, teamIntegrations, teams,
  workExternalRefs, workItems, workRevisions } from '../src/db/schema';
import { deliveryStamps } from '../src/domain/deliveryStamp';
import { saveIntegration } from '../src/domain/integrations';
import { configureLinearHook } from '../src/domain/linearSync';
import { providerTargets, statusComment } from '../src/domain/providerPosts';
import { humanPrincipal } from '../src/domain/workTypes';
import { adoOutbox } from '../src/lib/azureDevops';
import { githubOutbox } from '../src/lib/github';
import { linearOutbox } from '../src/lib/linear';
import { coordination, repo, sha } from './fixtures/coordination';
import type { QuestionFixture } from './fixtures/workQuestions';

const t = coordination();
afterEach(() => {
  vi.unstubAllEnvs();
  githubOutbox.clear();
  adoOutbox.clear();
  linearOutbox.clear();
});

async function current(f: QuestionFixture) {
  const [item] = await t.db.select().from(workItems).where(eq(workItems.id, f.workId));
  const path = '/app/teams/' + f.team.slug + '/projects/' + f.project.slug + '/work/' + item!.displayKey;
  return { work: item!, path, version: String(item!.version) };
}

async function connect(f: QuestionFixture, provider: 'github' | 'azure-devops' | 'linear') {
  const locator = provider === 'github' ? 'example/questions' : provider === 'azure-devops' ? 'acme/proj/questions' : 'acme';
  await saveIntegration(t.db, { teamId: f.team.id, userId: f.lead.id, provider, locator,
    token: randomUUID(), config: provider === 'linear' ? { teamKey: 'ENG' } : undefined });
  const [conn] = await t.db.select().from(teamIntegrations).where(eq(teamIntegrations.teamId, f.team.id));
  const repositoryId = provider === 'github' ? '679' : randomUUID();
  const binding = provider !== 'linear' ? (await t.db.insert(repositoryBindings).values({
    teamId: f.team.id, connectionId: conn!.id, projectId: f.project.id, provider, repositoryId, fullName: locator,
    verifiedAt: new Date(),
  }).returning())[0] : null;
  return { connectionId: conn!.id, repositoryId, binding };
}

async function preview(f: QuestionFixture, digest: string) {
  const { path, version } = await current(f);
  const { targets } = await providerTargets(t.db, f.team.id, f.project.id, f.workId);
  expect(targets).toHaveLength(1);
  const target = targets[0]!;
  const html = await (await t.browser(f.leadSid, path)).text();
  expect(html).toContain('action="' + path + '/provider-comment"');
  expect(html).toContain('data-work-group="Provider comments"');
  expect(html).toContain('data-wk-preview=');
  expect(html).toContain('data-confirm-action="Send comment"');
  expect(html).toContain(digest);
  const form = { expected_version: version, digest, target_id: target.id,
    connection_version: String(target.connectionVersion), confirm: 'yes', pr_number: target.repository ? '42' : '' };
  return (extra: Partial<typeof form> = {}, sid = f.leadSid) =>
    t.browser(sid, path + '/provider-comment', { ...form, ...extra });
}

it('links Linear by team, treats signed events as hints, ignores replay and keeps the contract local', async () => {
  vi.stubEnv('STMA_INTEGRATION_KEYS', JSON.stringify({ test: randomBytes(32).toString('hex') }));
  vi.stubEnv('STMA_INTEGRATION_ACTIVE_KEY', 'test');
  const f = await t.fixture();
  const { connectionId } = await connect(f, 'linear');
  const secret = randomUUID();
  expect(await configureLinearHook(t.db, f.team.id, secret)).toBe(true);
  const { path, version, work } = await current(f);
  const revisions = () => t.db.select({ title: workRevisions.title, hash: workRevisions.contentHash })
    .from(workRevisions).where(eq(workRevisions.workId, f.workId));
  const original = await revisions();
  expect(original).toHaveLength(1);
  const eng = { identifier: 'ENG-5', title: 'Original' }, hr = { identifier: 'HR-6', title: 'Other' };
  linearOutbox.seedIssues([eng, hr]);
  const link = (identifier: string) => t.browser(f.leadSid, path + '/linear', {
    identifier, expected_version: version, request_id: randomUUID(), action: 'link',
  });
  expect((await link('https://linear.app/other/issue/ENG-5')).status).toBe(409);
  expect((await link('HR-6')).status).toBe(409);
  expect((await link('ENG-5')).status).toBe(303);
  const refs = () => t.db.select().from(workExternalRefs).where(eq(workExternalRefs.workId, f.workId));
  const [ref] = await refs();
  expect(ref).toMatchObject({ connectionId, provider: 'linear', mode: 'reference', snapshot: { title: eng.title } });
  const item = (await current(f)).work;
  const post = await preview(f, statusComment(item.displayKey, item.specRevision, item.state).digest);
  const event = (age = 0, key: string = secret) => {
    const body = JSON.stringify({ webhookTimestamp: Date.now() - age, type: 'Issue', action: 'update',
      data: { id: ref!.remoteId, title: 'Never trust the payload' } });
    const signature = createHmac('sha256', key).update(body).digest('hex');
    return () => t.http('/api/hooks/linear/' + connectionId, { method: 'POST', body,
      headers: { 'linear-signature': signature, 'content-type': 'application/json' } });
  };
  linearOutbox.seedIssues([hr, { ...eng, title: 'From provider', updatedAt: '2026-12-20T12:30:00Z' }]);
  const before = linearOutbox.all().length;
  expect((await event(0, 'wrong')()).status).toBe(403);
  expect((await event(75_000)()).status).toBe(403);
  expect(linearOutbox.all()).toHaveLength(before);
  const replay = event();
  expect((await replay()).status).toBe(200);
  const newer = (await current(f)).work;
  expect(newer.version).toBe(item.version + 1n);
  expect(await revisions()).toEqual(original);
  expect(newer.specRevision).toBe(work.specRevision);
  expect((await replay()).status).toBe(200);
  linearOutbox.seedIssues([eng]);
  expect((await replay()).status).toBe(200);
  expect((await current(f)).work.version).toBe(newer.version);
  expect((await refs()).map((r) => r.snapshot)).toMatchObject([{ title: 'From provider' }]);
  expect((await post()).status).toBe(409);
  expect(linearOutbox.all().filter((c) => c.operation === 'StmaComment')).toHaveLength(0);
  expect((await t.browser(f.leadSid, path + '/linear', { expected_version: String(newer.version),
    request_id: randomUUID(), action: 'detach', ref_id: ref!.id })).status).toBe(303);
  expect((await replay()).status).toBe(200);
  expect((await refs())[0]!.detachedAt).toBeTruthy();
  expect((await providerTargets(t.db, f.team.id, f.project.id, f.workId)).targets).toHaveLength(0);
});

it('sends a Linear status once after the owner confirms the preview and workspace', async () => {
  const f = await t.fixture();
  await connect(f, 'linear');
  const { path, version } = await current(f);
  linearOutbox.seedIssues([{ identifier: 'ENG-9', title: 'Keep this issue private' }]);
  expect((await t.browser(f.leadSid, path + '/linear', { identifier: 'ENG-9',
    request_id: randomUUID(), action: 'link', expected_version: version })).status).toBe(303);
  const item = (await current(f)).work;
  const status = statusComment(item.displayKey, item.specRevision, item.state);
  const post = await preview(f, status.digest);
  expect((await post({ confirm: '' })).status).toBe(409);
  expect((await post({ digest: 'stale' })).status).toBe(409);
  expect((await post({}, f.memberSid)).status).toBe(404);
  const outcomes = await Promise.all([post(), post()]);
  expect(outcomes.map((r) => r.status).sort()).toEqual([303, 409]);
  const writes = linearOutbox.all().filter((c) => c.operation === 'StmaComment');
  expect(writes).toHaveLength(1);
  expect(writes[0]!.variables).toMatchObject({ input: { body: status.body } });
});

it.each(['github', 'azure-devops'] as const)('checks the bound repository and exact PR head before an explicit %s post', async (provider) => {
  const f = await t.fixture();
  const { repositoryId } = await connect(f, provider);
  const repository = provider === 'github' ? repo : 'dev.azure.com/acme/proj/_git/questions';
  await t.db.update(projects).set({ repositoryIdentity: repository }).where(eq(projects.id, f.project.id));
  await t.submit(f, repository);
  const [stamp] = await deliveryStamps(t.db, humanPrincipal(f.lead.id), f.project.id, f.workId);
  expect(stamp?.repository).toBe(repository);
  const post = await preview(f, stamp!.digest);
  const transport = provider === 'github' ? githubOutbox : adoOutbox;
  const writes = () => transport.all().filter((c) => c.method === 'POST');
  transport.seedPullRequest(42, sha, 'other');
  expect((await post()).status).toBe(409);
  transport.seedPullRequest(42, 'd'.repeat(40), repositoryId);
  expect((await post()).status).toBe(409);
  transport.seedPullRequest(42, sha, repositoryId);
  expect((await post({ digest: 'edited' })).status).toBe(409);
  expect((await post({ connection_version: '1' })).status).toBe(409);
  expect((await post({ pr_number: '1/2' })).status).toBe(409);
  expect((await post({}, f.memberSid)).status).toBe(404);
  expect(writes()).toHaveLength(0);
  expect((await post()).status).toBe(303);
  expect((await post()).status).toBe(409);
  expect(writes()).toHaveLength(1);
  expect(writes()[0]!.path).toContain(provider === 'github' ? '/issues/42/comments' : '/pullRequests/42/threads');
  expect(JSON.stringify(writes()[0]!.body)).toContain(stamp!.digest);
  expect(JSON.stringify(writes()[0]!.body)).not.toContain('prior-author-note');
  const sent = await t.db.select().from(providerPosts).where(eq(providerPosts.workId, f.workId));
  expect(sent).toMatchObject([{ provider, status: 'sent', digest: stamp!.digest }]);
});

it('records signed GitHub merge queue requests only on the synthetic commit and never as a green check', async () => {
  const f = await t.fixture();
  const { binding } = await connect(f, 'github');
  const inboundToken = randomUUID(), secret = randomUUID();
  await t.db.update(teams).set({ inboundToken, githubHookSecret: secret }).where(eq(teams.id, f.team.id));
  await t.submit(f);
  const queue = 'c'.repeat(40);
  const hook = (head_sha: string, id = 679, key: string = secret, delivery = randomUUID()) => {
    const body = JSON.stringify({ repository: { id }, action: 'checks_requested', merge_group: { head_sha } });
    return t.http('/api/hooks/github/' + inboundToken, { method: 'POST', body, headers: {
      'x-github-event': 'merge_group', 'x-github-delivery': delivery, 'content-type': 'application/json',
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', key).update(body).digest('hex'),
    } });
  };
  expect((await hook(queue, 679, 'wrong')).status).toBe(401);
  expect(await (await hook('short')).json()).toMatchObject({ ignored: 'merge_group' });
  expect(await (await hook(queue, 680)).json()).toMatchObject({ recorded: false });
  const delivery = randomUUID();
  expect(await (await hook(queue, 679, secret, delivery)).json()).toMatchObject({ recorded: true });
  expect(await (await hook(queue, 679, secret, delivery)).json()).toMatchObject({ recorded: false });
  const facts = await t.db.select().from(providerObservations).where(eq(providerObservations.bindingId, binding!.id));
  expect(facts).toMatchObject([{ kind: 'merge_group', commitSha: queue, state: 'checks_requested' }]);
  const [stamp] = await deliveryStamps(t.db, humanPrincipal(f.lead.id), f.project.id, f.workId);
  expect(stamp?.body).toContain('no workflow observed');
});

it('enables automatic review only for a chosen project agent and handles revocation or an ineligible author', async () => {
  const { agentInstallations, tokens, workPeerReviews } = await import('../src/db/schema');
  for (const mode of ['match', 'revoked', 'same account', 'disabled'] as const) {
    const f = await t.fixture(), reviewer = await f.connection('Next reviewer');
    const account = mode === 'same account' ? f.receiver.id : f.lead.id;
    await t.db.update(tokens).set({ userId: account }).where(eq(tokens.id, reviewer.tokenId));
    await t.db.update(agentInstallations).set({ userId: account, clientType: 'codex' })
      .where(eq(agentInstallations.id, reviewer.installationId));
    const { path } = await current(f);
    const page = await (await t.browser(f.leadSid, path)).text();
    expect(page).toContain('Automatic independent review');
    expect(page).toContain('data-work-action="Automatic independent review"');
    const configure = async (id: string, sid: string) => t.browser(sid, path + '/peer-review', {
      action: 'routing', reviewer: id, spec_revision: String(f.revision), expected_version: (await current(f)).version,
      request_id: randomUUID(),
    });
    expect((await configure(reviewer.installationId, f.memberSid)).status).toBe(409);
    expect((await configure(reviewer.installationId, f.leadSid)).status).toBe(303);
    if (mode === 'revoked') await t.db.update(tokens).set({ revokedAt: new Date() }).where(eq(tokens.id, reviewer.tokenId));
    if (mode === 'disabled') expect((await configure('off', f.leadSid)).status).toBe(303);
    const run = await t.start(f);
    const input = await t.submission(f, run);
    const submitted = await t.call(f.agent.pat, 'submit_work', input);
    await t.call(f.agent.pat, 'submit_work', input);
    const rows = await t.db.select().from(workPeerReviews).where(eq(workPeerReviews.workId, f.workId));
    if (mode === 'match') {
      expect(submitted.independent_review).toMatchObject({ status: 'queued', packets: 1 });
      expect(rows).toMatchObject([{ reviewerId: reviewer.installationId, requestedBy: f.lead.id, commitSha: sha }]);
      const response = await t.call(reviewer.pat, 'get_peer_review', {});
      expect(response.packets).toMatchObject([{ review_id: rows[0]!.id, delivery_id: submitted.delivery_id, commit_sha: sha }]);
      expect(JSON.stringify(response)).not.toContain('prior-submission-note');
    } else {
      expect(rows, mode).toHaveLength(0);
      expect(submitted.independent_review?.status).toBe(mode === 'revoked' ? 'unavailable' : mode === 'disabled' ? undefined : 'no_match');
    }
  }
});
