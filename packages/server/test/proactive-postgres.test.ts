import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { expect, it, vi } from 'vitest';
import { pollEvents, pushEvents } from '../../cli/src/bridgeTransport';
import { connectDb, type Db } from '../src/db';
import { defaultMigrationsDir } from '../src/paths';
import { eventHeads, projectEvents, teams, agentQuestions, messages, responseAttempts, workItems, responsePolicies } from '../src/db/schema';
import { escalateQuietQuestions } from '../src/domain/agentQuestions';
import { responseUsage } from '../src/domain/responsePolicy';
import { publishProjectEvent } from '../src/domain/projectEvents';
import { loadEnv } from '../src/env';
import { waitForProject } from '../src/lib/projectSignals';
import { startServer, type StartedServer } from '../src/server';
import { seedWorkQuestionFixture } from './fixtures/workQuestions';

// Explicit local integration test. Never reuse a DATABASE_URL, home data
// directory, network port or system Postgres instance. Both replicas use
// the same temporary private Unix socket and independent connection pools.
it.runIf(process.env.STMA_TEST_PROACTIVE_PG === '1' && process.platform !== 'win32')(
  'delivers after commit across PostgreSQL replicas and scans past a dropped NOTIFY', async () => {
    const dir = mkdtempSync('/tmp/stma-signals-');
    const data = dir + '/data';
    const apps: StartedServer[] = [];
    const cancel = new AbortController();
    let running = false;
    let remove: (() => void) | undefined;
    const ctl = (...args: string[]) => execFileSync('pg_ctl', ['-D', data, '-w', '-t', '15', ...args],
      { timeout: 20_000, stdio: 'pipe' });
    try {
      execFileSync('initdb', ['-D', data, '--no-locale', '--encoding=UTF8', '--no-sync', '--auth-host=reject',
        '--auth-local=trust', '--username=stma_signal_fixture'], { timeout: 20_000, stdio: 'pipe' });
      ctl('-l', dir + '/server.log', '-o', "-h '' -k " + dir + ' -p 57318 -F', 'start');
      running = true;
      vi.stubEnv('PGHOST', dir);
      vi.stubEnv('PGPORT', '57318');
      vi.stubEnv('PGUSER', 'stma_signal_fixture');
      const databaseUrl = 'postgres:///postgres?sslmode=disable';
      const probe = postgres(databaseUrl);
      try { expect(probe.options.path).toBe(dir + '/.s.PGSQL.57318'); } finally { await probe.end(); }
      const env = loadEnv({ port: 0, host: '127.0.0.1', baseUrl: 'http://127.0.0.1:0', nodeEnv: 'test',
        devMode: true, hosted: true, betaUnmetered: false, databaseUrl });
      // Boot the last release schema and leave an ordinary assignment,
      // conversation, and project cursor in the same database for upgrade.
      const baseline = dir + '/released';
      mkdirSync(baseline + '/meta', { recursive: true });
      const journal = JSON.parse(readFileSync(defaultMigrationsDir + '/meta/_journal.json', 'utf8'));
      journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 71);
      expect(journal.entries.at(-1).tag).toBe('0071_coordination_suite');
      for (const entry of journal.entries)
        copyFileSync(defaultMigrationsDir + '/' + entry.tag + '.sql', baseline + '/' + entry.tag + '.sql');
      writeFileSync(baseline + '/meta/_journal.json', JSON.stringify(journal));
      const prior = await connectDb({ ...env, migrationsDir: baseline });
      let legacy;
      try {
        legacy = await seedWorkQuestionFixture(prior.db, env);
        await prior.db.insert(messages).values({ sessionId: legacy.sessionId, kind: 'question',
          authorId: legacy.receiver.id, tokenId: legacy.agent.tokenId, body: 'Existing question.' });
      } finally {
        await prior.stopProjectSignals?.();
        await prior.close();
      }
      await Promise.all([1, 2].map(async () => { apps.push(await startServer(env)); }));
      const [first, second] = apps as [StartedServer, StartedServer];
      const db = first.db;
      expect(await db.select().from(workItems).where(eq(workItems.id, legacy.workId))).toHaveLength(1);
      const previous = await db.select().from(messages).where(eq(messages.sessionId, legacy.sessionId));
      expect(previous.some(m => m.body === 'Existing question.')).toBe(true);
      expect(await db.select().from(responsePolicies)).toEqual([]);
      // A writer using the pre-context columns cannot silently opt in.
      await db.insert(responsePolicies).values({ projectId: legacy.project.id, subject: 'project', userId: legacy.lead.id,
        enabled: true, questions: true, environment: false, reviews: false, perHour: 1, perDay: 1 });
      expect((await db.select().from(responsePolicies))[0]).toMatchObject({ workContext: false, knowledgeContext: false });
      expect(await db.select().from(agentQuestions)).toEqual([]);
      expect(await db.select().from(projectEvents).where(eq(projectEvents.projectId, legacy.project.id))).toHaveLength(1);
      const f = await seedWorkQuestionFixture(db, env);
      const projectId = f.project.id;
      await db.update(teams).set({ plan: 'team' }).where(eq(teams.id, f.team.id));
      const auth = { server: second.url, token: f.agent.pat };
      const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(22_000)]);
      const cursor = (await pollEvents(auth, null, signal)).cursor;
      const stream = pushEvents(auth, cursor, signal);
      expect((await stream.next()).value?.active).toBe(true);
      let wakes = 0;
      remove = waitForProject(second.db, { project: projectId, user: randomUUID(), wake: () => { wakes++; }, stop: () => {} });
      const rolledBack = randomUUID();
      await expect(db.transaction(async tx => {
        await publishProjectEvent(tx as unknown as Db, projectId, 'note.shared', rolledBack);
        throw new Error('roll back');
      })).rejects.toThrow('roll back');
      const id = randomUUID();
      const next = stream.next();
      await db.transaction(async tx => {
        await publishProjectEvent(tx as unknown as Db, projectId, 'note.shared', id);
        await wait(120);
        expect(wakes).toBe(0);
        expect((await pollEvents(auth, cursor, signal)).events).toEqual([]);
      });
      await expect.poll(() => wakes, { timeout: 2500 }).toBe(1);
      const committed = (await next).value;
      expect(committed?.events).toMatchObject([{ hint: { event: 'note.shared', id } }]);
      const silent = randomUUID();
      await db.transaction(async tx => {
        const [head] = await tx.update(eventHeads).set({ position: sql`${eventHeads.position} + 1` })
          .where(eq(eventHeads.projectId, projectId)).returning();
        await tx.insert(projectEvents).values({ projectId, position: head!.position, name: 'note.shared', subject: silent });
      });
      const replayed = (await stream.next()).value;
      expect(replayed?.events).toMatchObject([{ hint: { id: silent } }]);
      expect(wakes).toBe(1);
      expect((await pollEvents({ ...auth, server: first.url }, replayed!.cursor, signal)).events).toEqual([]);
      await stream.return(undefined);

      // Concurrent requests go through different HTTP servers and database
      // pools. Neither a per-process mutex nor an embedded DB can prove this.
      const path = '/app/teams/' + f.team.slug + '/projects/' + f.project.slug + '/governance/responses';
      for (const [subject, sid] of [['project', f.leadSid], [f.agent.installationId, f.memberSid]] as const) {
        const saved = await fetch(first.url + path, { method: 'POST', redirect: 'manual',
          headers: { cookie: 'sid=' + sid, origin: first.url }, body: new URLSearchParams({
            subject, projectId, revision: 'new', operation: 'enable', confirm: 'yes', questions: 'yes',
            workContext: 'yes', knowledgeContext: 'yes',
            mode: 'cost', attemptCents: '20', dailyCents: '20', perHour: '1', perDay: '1',
          }) });
        expect(saved.status, await saved.text()).toBe(303);
      }
      const asker = await f.connection('Counterpart');
      const request = (app: StartedServer, path: string, token: string, body: object) =>
        fetch(app.url + path, { method: 'POST', signal: AbortSignal.timeout(10_000), headers: {
          authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        }, body: JSON.stringify(body) });
      const requestId = randomUUID();
      const sends = await Promise.all(apps.map(async app => {
        const sent = await request(app, '/mcp', asker.pat, { jsonrpc: '2.0', id: randomUUID(), method: 'tools/call',
          params: { name: 'open_session', arguments: { title: 'One question', request_id: requestId,
            to_agent: 'Named fixture', body: 'What is the state of WORK-1?' } } });
        expect(sent.status).toBe(200);
        const value = await sent.json() as any;
        expect(value.result.isError).toBeFalsy();
        return JSON.parse(value.result.content[0].text);
      }));
      const subject = sends[0].message_id;
      expect(subject).toBeTruthy();
      expect(sends[1].message_id).toBe(subject);
      expect(sends.map(s => s.replayed).sort()).toEqual([false, true]);
      expect(await db.select().from(agentQuestions).where(eq(agentQuestions.requestId, requestId))).toHaveLength(1);
      expect(await db.select().from(projectEvents).where(eq(projectEvents.subject, subject))).toHaveLength(1);

      const respond = (app: StartedServer, data: object) => request(app, '/api/agent/responses', f.agent.pat, data);
      const reservations = await Promise.all(apps.map(app => respond(app,
        { action: 'reserve', kind: 'questions', subject_id: subject, runtime: 'claude-code', question_context: true })));
      expect(reservations.map(r => r.status).sort()).toEqual([200, 409]);
      const { attempt_id, lease, packet } = await reservations.find(r => r.ok)!.json() as any;
      expect(packet.context).toEqual([{ kind: 'work', text: expect.stringMatching(/^Scoped Work question WORK-1 \([a-z_]+\)\.$/) }]);
      expect(await db.select().from(responseAttempts).where(eq(responseAttempts.subjectId, subject))).toHaveLength(1);
      const finished = await Promise.all(apps.map(async app => {
        const reply = await respond(app, { action: 'finish', attempt_id, lease, cost_cents: 3,
          result: { kind: 'questions', answer: packet.context[0].text, reference: 0 } });
        expect(reply.status).toBe(200);
        return (await reply.json() as any).replayed;
      }));
      expect(finished.sort()).toEqual([false, true]);
      expect(await responseUsage(second.db, projectId)).toMatchObject({ hour: 1, day: 1, reserved: 20, measured: 3 });
      expect(await escalateQuietQuestions(second.db, new Date(Date.now() + 16 * 60_000))).toBe(0);
      expect(await db.select().from(messages).where(eq(messages.inboxReplyTo, subject))).toHaveLength(1);
    } finally {
      cancel.abort();
      try { await Promise.all(apps.map(app => app.close())); }
      finally {
        remove?.();
        vi.unstubAllEnvs();
        if (running) ctl('stop', '-m', 'fast');
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 75_000);
