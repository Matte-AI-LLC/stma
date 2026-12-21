import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mergePolicyDocuments, policyDocumentSchema, reproducibilitySchema } from '@bridge/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { handoffManifest } from '../../cli/src/handoffManifest';
import { handoffs, memberships, projects, runCheckpoints, teams, users, workClaims } from '../src/db/schema';
import { createAgentEnrollment, redeemAgentEnrollment } from '../src/domain/enrollments';
import { publishPolicy } from '../src/domain/policies';
import { loadEnv } from '../src/env';
import { startServer, type StartedServer } from '../src/server';

// Exercise the MCP schema and transaction with two independent installations.
const checkout = {
  repository_identity: 'github.com/example/payments',
  commit_sha: 'a'.repeat(40),
  worktree_clean: true,
};
const report = {
  fixtures: [{ path: 'tests/users.json', hash: 'b'.repeat(64) }],
  lockfiles: [{ path: 'package-lock.json', hash: 'c'.repeat(64) }],
  schemas: [{ path: 'db/schema.sql', hash: 'd'.repeat(64) }],
  seeds: [{ path: 'db/seed.sql', hash: 'e'.repeat(64) }],
  runtimes: { node: '24.1.0' },
  sdks: { dotnet: '9.0.1' },
  envVarNames: ['DATABASE_URL'],
  platform: 'linux',
  arch: 'x64',
  timezone: 'UTC',
};
const drift = { ...report, fixtures: [{ path: 'tests/users.json', hash: 'f'.repeat(64) }] };
let server: StartedServer;
let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'stma-reproducible-'));
  server = await startServer(loadEnv({
    host: '127.0.0.1', port: 0, nodeEnv: 'test', databaseUrl: undefined, hosted: false, pgliteDir: dir,
  }));
});
afterAll(async () => {
  await server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

type Args = Record<string, unknown>;
async function call(token: string, name: string, args: Args) {
  const res = await fetch(server.url + '/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const rpc = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
  const text = rpc.result.content[0]!.text;
  return rpc.result.isError ? { error: text } : JSON.parse(text);
}

async function scenario(commit = checkout.commit_sha) {
  const facts = { ...checkout, commit_sha: commit };
  const { db } = server;
  const team = 'handoff-' + randomUUID().slice(0, 8);
  const project = 'payments';
  const [owner] = await db.insert(users).values({ username: team }).returning();
  const userId = owner!.id;
  const [workspace] = await db.insert(teams).values({ name: team, slug: team, createdBy: userId }).returning();
  const teamId = workspace!.id;
  await db.insert(memberships).values({ userId, teamId, role: 'owner' });
  const [bound] = await db.insert(projects).values({
    teamId, name: project, slug: project, repositoryIdentity: checkout.repository_identity,
  }).returning();
  async function enroll(name: string) {
    const { code } = await createAgentEnrollment(db, {
      userId, teamId, projectId: bound!.id, scope: 'project', clientType: 'codex', name, deviceLabel: name,
    });
    const result = await redeemAgentEnrollment(db, code);
    if (!result.ok) throw new Error('Enrollment failed');
    expect(await call(result.value.token, 'whoami', {})).toHaveProperty('credential.installationId');
    return result.value.token;
  }
  const sender = await enroll('sender');
  const receiver = await enroll('receiver');
  async function publish(environment: Args) {
    const document = policyDocumentSchema.parse({ environment });
    const result = await publishPolicy(db, userId, { team, project, document });
    expect(result).toHaveProperty('policy');
  }
  async function start(token: string, reproducibility?: Args) {
    const started = await call(token, 'start_run', {
      request_id: randomUUID(), team, project, repository_identity: checkout.repository_identity,
      task: token === sender ? 'prepare' : 'check',
      scope: [{ type: 'path', key: 'src/payment.ts', access: 'write' }],
      checkpoint: { ...facts, request_id: randomUUID(), kind: 'start', reproducibility },
    });
    expect(started, started.error).toHaveProperty('runId');
    return started.runId as string;
  }
  const sourceRun = await start(sender);
  const checkpoint = (reproducibility?: Args, request_id: string = randomUUID()) => ({
    ...facts, request_id, kind: 'tested', reproducibility,
    tests: [{ name: 'payments', state: 'passed' }],
  });
  const record = (reproducibility: Args, id: string) =>
    call(sender, 'update_run', { run_id: sourceRun, checkpoint: checkpoint(reproducibility, id) });
  const offerLatest = (input?: Args, branch: string | null = 'main') => call(sender, 'handoff_work', {
    request_id: randomUUID(), run_id: sourceRun, branch: branch ?? undefined, to_agent: 'receiver',
    summary: 'Recheck the payment tests.', checkpoint: input,
  });
  const send = (reproducibility?: Args, id?: string) => offerLatest(checkpoint(reproducibility, id));
  const read = (session_id: string) => call(receiver, 'get_session', { session_id });
  async function accept(offer: Args, startReport?: Args) {
    expect(offer, String(offer.error ?? '')).toHaveProperty('sessionId');
    const session_id = offer.sessionId;
    const update = (action: string, args: Args = {}) =>
      call(receiver, 'update_handoff', { session_id, action, ...args });
    expect(await update('accept')).toMatchObject({ handoff: { state: 'accepted' } });
    const run_id = await start(receiver, startReport);
    const resume = (reproducibility?: Args, extra: Args = {}) =>
      update('resume', { ...facts, run_id, reproducibility, ...extra });
    return { resume, update, run_id };
  }
  return { sourceRun, publish, send, accept, record, offerLatest, read };
}

it('detects an ignored fixture changing between two clean Git checkouts of one commit', async () => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'stma-two-checkouts-')));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=disabled', ...args], { cwd, encoding: 'utf8' }).trim();
  try {
    git(root, 'init', '-q', 'sender');
    const sender = path.join(root, 'sender');
    const receiver = path.join(root, 'receiver');
    writeFileSync(path.join(sender, '.gitignore'), 'users.json\n');
    git(sender, 'add', '.gitignore');
    git(sender, '-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid',
      'commit', '--no-gpg-sign', '-qm', 'Ignore locally provisioned test data');
    git(root, 'clone', '-q', '--local', 'sender', 'receiver');
    const sha = git(sender, 'rev-parse', 'HEAD');
    const collect = (cwd: string, content: string) => {
      writeFileSync(path.join(cwd, 'users.json'), content);
      expect(git(cwd, 'rev-parse', 'HEAD')).toBe(sha);
      expect(git(cwd, 'status', '--porcelain')).toBe('');
      return handoffManifest(cwd, ['--fixture', 'users.json', '--env-name', 'TEST_DB'], { TEST_DB: cwd });
    };
    const { send, accept } = await scenario(sha);
    const offer = await send(collect(sender, '[1,2]'));
    const { resume, update } = await accept(offer);
    expect((await resume(collect(receiver, '[1]'))).error).toContain('fixtures:users.json');
    expect(await resume(collect(receiver, '[1,2]'))).toMatchObject({
      verification: { commitSha: sha, reproducibility: { status: 'matched' } },
    });
    expect(await update('complete')).toMatchObject({ handoff: { state: 'completed' } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('pins the default strict check across a policy change and allows a corrected retry', async () => {
  const { send, accept, publish } = await scenario();
  const offer = await send(report);
  expect(offer).toMatchObject({ reproducibilityPolicy: { mode: 'strict', required: [] } });
  await publish({ handoffMode: 'advisory' });
  const { resume, update } = await accept(offer);
  expect((await resume(drift, { handoffMode: 'advisory' })).error).toBeTruthy();
  expect((await resume(drift)).error).toContain('tests/users.json');
  expect((await resume()).error).toBeTruthy();
  for (const [missing, input] of [
    [{ envVarNames: [] }, 'DATABASE_URL'],
    [{ lockfiles: [] }, 'package-lock.json'],
    [{ schemas: [] }, 'db/schema.sql'],
    [{ seeds: [] }, 'db/seed.sql'],
    [{ runtimes: { node: '23.0.0' } }, 'runtimes:node'],
    [{ sdks: {} }, 'sdks:dotnet'],
  ] as const) {
    expect((await resume({ ...report, ...missing })).error).toContain(input);
  }
  expect((await update('complete')).error).toBeTruthy();
  const [stored] = await server.db.select().from(handoffs).where(eq(handoffs.sessionId, offer.sessionId));
  expect(stored).toMatchObject({ state: 'accepted', resumedAt: null });
  expect(await resume(report)).toMatchObject({
    handoff: { state: 'in_progress' },
    verification: { basis: 'observed_checkout', reproducibility: { mode: 'strict', status: 'matched' } },
  });
});

it('rejects values and raw fixture data before the source or receiver can record them', async () => {
  const { send, accept } = await scenario();
  const id = randomUUID();
  const marker = 'example-private-value';
  const invalid = [
    { ...report, envVarNames: ['DATABASE_URL=' + marker] },
    { ...report, env: { DATABASE_URL: marker } },
    { ...report, fixtures: [{ ...report.fixtures[0], contents: marker }] },
  ];
  for (const input of invalid) {
    const result = await send(input, id);
    expect(result.error).toBeTruthy();
    expect(result.error).not.toContain(marker);
  }
  const { resume } = await accept(await send(report, id));
  for (const input of invalid) {
    const result = await resume(input);
    expect(result.error).toBeTruthy();
    expect(result.error).not.toContain(marker);
  }
  expect(await resume(report)).toMatchObject({ verification: { reproducibility: { status: 'matched' } } });
});

it('preserves an immutable heartbeat manifest through the handoff and the receiver brief', async () => {
  const { record, read, offerLatest, accept } = await scenario();
  const id = randomUUID();
  expect(await record(report, id)).toHaveProperty('runId');
  expect((await record(drift, id)).error).toContain('request id');
  const offer = await offerLatest();
  expect(offer.checkpoint).toMatchObject({ reproducibility: report, provenance: 'client_report' });
  const thread = await read(offer.sessionId);
  expect(thread.messages).toContainEqual(expect.objectContaining({
    kind: 'handoff',
    resume: expect.objectContaining({
      checkpoint: expect.objectContaining({ id: offer.checkpoint.id, reproducibility: report }),
    }),
  }));
  const { resume } = await accept(offer);
  expect((await resume(drift)).error).toContain('tests/users.json');
  expect(await resume(report)).toMatchObject({ verification: { reproducibility: { status: 'matched' } } });
});

it('prevents a misspelled report, dirty branchless source or a heartbeat from dropping checks', async () => {
  const { record, offerLatest, send } = await scenario();
  const base = { ...checkout, request_id: randomUUID(), kind: 'tested' };
  expect((await offerLatest({ ...base, reproducibilty: report })).error).toBeTruthy();
  expect((await offerLatest({ ...base, worktree_clean: false, reproducibility: report }, null)).error).toContain('clean source');
  await record(report, randomUUID());
  expect((await send()).error).toContain('already reported inputs');
  expect(await send(report)).toHaveProperty('sessionId');
});

it('still checks fresh inputs when the receiving run start proves the commit', async () => {
  const { send, accept } = await scenario();
  const { resume, update, run_id } = await accept(await send(report), report);
  const moved = { commit_sha: '2'.repeat(40) };
  expect(await update('needs_attention')).toMatchObject({ handoff: { state: 'needs_attention' } });
  expect((await resume(undefined, moved)).error).toBeTruthy();
  expect((await resume(drift, moved)).error).toContain('tests/users.json');
  const resumed = await resume(report, moved);
  expect(resumed).toMatchObject({
    verification: { basis: 'receiving_run_start', reproducibility: { status: 'matched' } },
  });
  expect(await update('needs_attention')).toMatchObject({ handoff: { state: 'needs_attention' } });
  expect(await update('resume', { run_id })).toMatchObject({
    handoff: { state: 'in_progress', resumedAt: resumed.handoff.resumedAt },
    verification: { basis: 'earlier_resume', reproducibility: { status: 'matched' } },
  });
});

it('refuses a missing required input before releasing claims or persisting a partial checkpoint', async () => {
  const { db } = server;
  const { send, publish, sourceRun, accept } = await scenario();
  await publish({ handoffRequired: ['fixtures:tests/users.json'] });
  const id = randomUUID();
  expect((await send(undefined, id)).error).toContain('tests/users.json');
  expect((await send({ ...report, fixtures: [] }, id)).error).toContain('tests/users.json');
  expect(await db.select().from(runCheckpoints).where(eq(runCheckpoints.requestId, id))).toHaveLength(0);
  expect(await db.select().from(workClaims).where(eq(workClaims.runId, sourceRun))).toHaveLength(1);
  const { resume } = await accept(await send(report, id));
  expect((await resume({ ...report, fixtures: [] })).error).toContain('tests/users.json');
  expect(await resume({ ...report, platform: 'darwin' })).toMatchObject({
    verification: { reproducibility: { status: 'warning' } },
  });
});

it('makes matching the platform mandatory when the owner explicitly requires it', async () => {
  const { send, publish, accept } = await scenario();
  await publish({ handoffRequired: ['platform'] });
  const { resume } = await accept(await send(report));
  expect((await resume({ ...report, platform: 'darwin' })).error).toContain('platform');
  expect(await resume(report)).toMatchObject({ verification: { reproducibility: { status: 'matched' } } });
});

it('accommodates both scopes requiring an entire list of fixtures', () => {
  const scope = (name: string) => policyDocumentSchema.parse({ environment: {
    handoffRequired: Array.from({ length: 100 }, (_, i) => 'fixtures:' + name + '/' + i + '.json'),
  } });
  const policy = mergePolicyDocuments(scope('team'), scope('project'));
  const fixtures = policy.environment.handoffRequired!.map((item) => ({
    path: item.slice('fixtures:'.length), hash: 'a'.repeat(64),
  }));
  expect(fixtures).toHaveLength(200);
  expect(reproducibilitySchema.safeParse({ ...report, fixtures }).success).toBe(true);
});

it('advisory can warn about fixture drift but cannot waive checkout requirements', async () => {
  const { send, publish, accept } = await scenario();
  await publish({ handoffMode: 'advisory' });
  const { resume } = await accept(await send(report));
  expect((await resume(drift, { worktree_clean: false })).error).toContain('clean checkout');
  expect((await resume(drift, { repository_identity: 'github.com/example/other' })).error).toContain('repository mismatch');
  expect(await resume(drift)).toMatchObject({
    handoff: { state: 'in_progress' },
    verification: {
      reproducibility: {
        mode: 'advisory', status: 'warning',
        differences: [{ input: 'fixtures:tests/users.json', reason: 'different', blocking: false }],
      },
    },
  });
});

it('reproducible requires the manifest and rejects missing and different machine facts', async () => {
  const { send, publish, accept } = await scenario();
  await publish({ handoffMode: 'reproducible' });
  expect((await send()).error).toBeTruthy();
  const { resume } = await accept(await send(report));
  expect((await resume({ ...report, arch: 'arm64' })).error).toContain('arch');
  expect((await resume({ ...report, timezone: undefined })).error).toContain('timezone');
  expect(await resume(report)).toMatchObject({ verification: { reproducibility: { status: 'matched' } } });
});

it('keeps legacy checkpoint-only clients usable without claiming a manifest match', async () => {
  const { send, accept } = await scenario();
  const { resume } = await accept(await send());
  expect(await resume()).toMatchObject({
    handoff: { state: 'in_progress' },
    verification: { verified: true, reproducibility: { status: 'unchecked' } },
  });
});
