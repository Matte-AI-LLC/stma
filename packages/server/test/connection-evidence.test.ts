import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { activity, agentInstallations, runTelemetry, tokens } from '../src/db/schema';
import { connectionEvidence } from '../src/domain/connectionEvidence';
import { coordination } from './fixtures/coordination';

const t = coordination();

it('separates effective grants, authenticated use, retained actions and client reports in People', async () => {
  const f = await t.fixture();
  const path = '/app/teams/' + f.team.slug + '/people/' + f.receiver.username;
  const read = (status = '', project = '') => connectionEvidence(t.db, f.team.id, f.lead.id, f.receiver.id, { status, project });
  const untouched = await read();
  expect(untouched?.rows[0]).toMatchObject({ authenticated: null, state: 'authorized', grant: f.project.name });
  expect(untouched?.rows[0]?.observed).toBeUndefined();
  expect(untouched?.rows[0]?.result).toBeUndefined();
  const run = await t.start(f);
  const other = await t.fixture();
  const marker = 'not-for-this-page-' + randomUUID();
  await t.db.insert(activity).values([{ userId: f.receiver.id, teamId: f.team.id, projectId: f.project.id,
    tokenId: f.agent.tokenId, action: 'work_updated', detail: marker, createdAt: new Date(Date.now() + 100) },
    { userId: f.receiver.id, teamId: other.team.id, projectId: other.project.id, tokenId: f.agent.tokenId,
      action: 'foreign_action', detail: marker, createdAt: new Date(Date.now() + 500) }]);
  await t.db.insert(runTelemetry).values([
    { runId: run.runId, digest: randomUUID(), tool: 'Read', kind: 'tool_result', outcome: 'failure', reportedAt: new Date() },
    { runId: run.runId, digest: randomUUID(), tool: 'Edit', kind: 'tool_decision', outcome: 'allow', reportedAt: new Date() },
  ]);
  const report = await read('authorized', f.project.slug);
  expect(report?.rows).toHaveLength(1);
  expect(report?.rows[0]).toMatchObject({ observed: { action: 'work updated', project: f.project.name },
    result: { tool: 'Read', outcome: 'failure' }, authenticated: expect.any(Date) });
  expect(JSON.stringify(report)).not.toMatch(new RegExp([marker, 'foreign_action', f.agent.tokenId, f.agent.pat].join('|')));
  const html = await (await t.browser(f.leadSid, path + '?connectionState=authorized')).text();
  expect(html).toContain('Connection access and use');
  expect(html).toContain('Read · failure');
  expect(await (await t.browser(f.memberSid, path)).text()).toContain('Reported tool result');
  expect(await (await t.browser(f.memberSid, path.replace(f.receiver.username, f.lead.username))).text()).not.toContain('Reported tool result');
  expect((await t.browser(other.leadSid, path)).status).toBe(404);
  expect(await connectionEvidence(t.db, f.team.id, f.receiver.id, f.lead.id)).toBeUndefined();
  expect(await read('', 'missing-project')).toBeUndefined();
  expect((await read('', f.otherProject.slug))?.rows).toHaveLength(0);
});

it('never widens personal activity and filters pending, expired and revoked installations', async () => {
  const f = await t.fixture();
  const revoked = await f.connection('Old');
  const pending = await f.connection('Setup');
  const expired = await f.connection('Timeout');
  const broad = await f.connection('Personal');
  await t.db.update(agentInstallations).set({ revokedAt: new Date() }).where(eq(agentInstallations.id, revoked.installationId));
  await t.db.update(tokens).set({ setupExpiresAt: new Date(Date.now() + 60000) }).where(eq(tokens.id, pending.tokenId));
  await t.db.update(tokens).set({ expiresAt: new Date(0) }).where(eq(tokens.id, expired.tokenId));
  await t.db.update(tokens).set({ scope: 'personal', teamId: null, projectId: null, lastUsedAt: new Date() })
    .where(eq(tokens.id, broad.tokenId));
  const read = (status: string) => connectionEvidence(t.db, f.team.id, f.lead.id, f.receiver.id, { status });
  expect((await read('revoked'))?.rows.map(r => r.name)).toEqual(['Old']);
  expect((await read('pending'))?.rows.map(r => r.name)).toEqual(['Setup']);
  expect((await read('expired'))?.rows.map(r => r.name)).toEqual(['Timeout']);
  expect((await read('authorized'))?.rows.find(r => r.name === 'Personal')?.authenticated).toBeNull();
});
