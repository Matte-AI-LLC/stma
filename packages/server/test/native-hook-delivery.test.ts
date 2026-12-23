import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  acquireFileLock, adapterDeliveryStatus, adapterProfilePaths, enqueueHookEvent, expectedAdapterHookCount, installAdapter, installedHookCount,
  mergeAdapterHooks, readQueuedHookEvents, removeAdapterHooks,
} from '../../cli/src/adapters';
import { prepareNativeRuntime } from '../../cli/src/nativeInstall';
import { connectorAsset } from '../src/lib/connectorAsset';

// The shipped hook runtime, a real temporary checkout and a loopback protocol
// fixture. No native model/client, credential store or external service runs.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture(pinned = false, onFinish?: (root: string, eventId: string) => void) {
  const temp = mkdtempSync(path.join(tmpdir(), 'stma-native-delivery-'));
  // Simulate the checkout paths Git and the pinned hook command give the client.
  const root = pinned ? realpathSync.native(temp) : temp;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('remote', 'add', 'origin', 'https://github.com/example/native-delivery.git');
  writeFileSync(path.join(root, 'sample.txt'), 'fixture\n');
  git('add', 'sample.txt');
  git('commit', '-qm', 'Fixture baseline');
  const source = path.join(root, 'runtime.mjs');
  writeFileSync(source, connectorAsset('agent-runtime').source);
  // Keep the original TEMP spelling at the installer boundary.
  const command = pinned ? prepareNativeRuntime(temp, source, 'claude-code') : 'stma';
  const runtime = pinned ? path.join(root, '.stma', readdirSync(path.join(root, '.stma')).find((f) => f.startsWith('runtime-'))!) : source;
  if (pinned) expect(command).toContain(runtime.split(path.sep).join('/'));
  const installed = installAdapter({ root, command, apply: true, config: {
    schemaVersion: 2, profileId: 'native', target: 'claude-code', team: 'fixture', project: 'delivery',
    agentName: 'Fixture agent', applyPolicy: false, preflight: false, writeGuard: true,
  } });
  const installationId = randomUUID();
  const runs = new Map<string, { id: string; status: string }>();
  const starts = new Map<string, { id: string; status: string }>();
  const requests: string[] = [];
  const guards: Array<{ id: string; claims: Array<{ resourceKey: string }> }> = [];
  const pending: Array<Record<string, unknown>> = [];
  let offline = false;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const endpoint = req.url!.split('?')[0]!;
    requests.push(endpoint);
    res.setHeader('content-type', 'application/json');
    const reply = (value: unknown, status = 200) => { res.statusCode = status; res.end(JSON.stringify(value)); };
    if (offline) return reply({ error: 'Fixture offline' }, 503);
    if (endpoint === '/api/agent/news') return reply({ checkedAt: new Date().toISOString(), pendingHandoffs: pending, unreadSessions: 0 });
    if (endpoint === '/api/agent/installations/register') return reply({ installation: { id: installationId } });
    if (endpoint === '/api/agent/runs/start') {
      let run = starts.get(body.requestId);
      if (!run) { run = { id: randomUUID(), status: 'active' }; starts.set(body.requestId, run); runs.set(run.id, run); }
      return reply({ run, conflicts: [], readiness: { flowAdvice: [`Startup context for ${run.id}`] } });
    }
    if (endpoint === '/api/agent/policies/effective') return reply({ document: { permissions: { deny: [] } } });
    const guard = /^\/api\/agent\/runs\/([^/]+)\/write-guard$/.exec(endpoint);
    if (guard) {
      const id = guard[1]!;
      guards.push({ id, claims: body.claims });
      return reply({ ok: true, allowed: runs.get(id)?.status === 'active', runId: id, coverage: 'installed_file_tool_hook_only',
        contentRules: ['content: "Comic Sans" in public/** -- font rule'], commandRules: ['command: "npm publish"'] });
    }
    const match = /^\/api\/agent\/runs\/([^/]+)\/(heartbeat|finish)$/.exec(endpoint);
    if (match) {
      const run = runs.get(match[1]!);
      if (!run || run.status === 'completed') return reply({ error: 'unknown_or_inactive_run' }, 404);
      if (match[2] === 'finish') {
        run.status = 'completed';
        onFinish?.(root, String(req.headers['x-stma-event-id']));
      }
      return reply({ ok: true, conflicts: [] });
    }
    return reply({ ok: true });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  const hook = (event: string, hookEvent: string, session = 'parent', extra: Record<string, unknown> = {}, closeOutput = false, from = root) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [runtime, 'adapter', 'hook', '--event', event, '--profile', 'native'], {
        cwd: from, env: { ...process.env, STMA_URL: url, STMA_TOKEN: 'stma_' + 'f'.repeat(40) }, stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', (value) => { stdout += value; });
      child.stderr.on('data', (value) => { stderr += value; });
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stdout, stderr }));
      if (closeOutput) child.stdout.destroy();
      child.stdin.end(JSON.stringify({ session_id: session, hook_event_name: hookEvent, ...extra }));
    });
  const state = () => JSON.parse(readFileSync(adapterProfilePaths(root, 'native').statePath, 'utf8'));
  const key = (session = 'parent', child: string | null = null) => `native:claude-code:${JSON.stringify([session, child])}`;
  const offer = (title = 'Waiting assignment') => {
    const sessionId = randomUUID();
    pending.push({ kind: 'assignment', state: 'offered', sessionId, team: 'fixture', title, from: 'lead',
      at: new Date().toISOString(), assignedTo: { agent: 'Fixture agent', device: null, thisAgent: true }, resume: null });
    return sessionId;
  };
  return { root, guards, hookPath: installed.hookPath, runs, starts, requests, hook, state, key, offer, offline: (value: boolean) => { offline = value; } };
}

const context = (result: { stdout: string }) => result.stdout ? JSON.parse(result.stdout).hookSpecificOutput?.additionalContext ?? '' : '';

it('keeps the pinned run after Claude changes directory, including a guarded edit, news and finish', async () => {
  const f = await fixture(true);
  const dir = path.join(f.root, 'public');
  mkdirSync(dir);
  const absolute = path.join(dir, 'index.html');
  writeFileSync(absolute, 'before');
  await f.hook('start', 'UserPromptSubmit');
  const id = f.state().adapterRuns[f.key()];
  const nested = (event: string, hook: string, input: Record<string, unknown> = {}) => f.hook(event, hook, 'parent', input, false, dir);
  const edit = (file_path: string, new_string = 'after') => nested('guard', 'PreToolUse', {
    tool_name: 'Edit', tool_input: { file_path, new_string },
  });
  const allowed = await edit(absolute);
  expect(allowed.code, allowed.stderr).toBe(0);
  expect(allowed.stdout).toBe('');
  expect((await edit('index.html', 'Comic Sans')).stdout).toContain('policy_content_denied');
  expect(f.guards).toEqual([absolute, 'index.html'].map(() => ({ id, claims: [
    { resourceType: 'path', resourceKey: 'public/index.html', access: 'write' },
  ] })));
  expect((await nested('guard', 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'npm publish' } })).stdout)
    .toContain('STMA stopped this shell command');
  f.offer('PD-26 Footer line');
  expect(context(await nested('start', 'UserPromptSubmit'))).toContain('PD-26 Footer line');
  await nested('heartbeat', 'PostToolUse', { tool_name: 'Read' });
  expect(f.requests).toContain(`/api/agent/runs/${id}/heartbeat`);
  await nested('finish', 'SessionEnd');
  expect(f.runs.get(id)?.status).toBe('completed');
  expect(f.starts.size).toBe(1);
  expect(existsSync(path.join(dir, '.stma'))).toBe(false);
});

it('replays a deferred local finish receipt without closing the next session or repeating the server finish', async () => {
  let unlock: (() => void) | undefined;
  let received = '';
  const f = await fixture(true, (root, eventId) => {
    // The server has finished the run. A concurrent hook owns only the
    // outbox lock while this native process records its local receipt.
    received = eventId;
    unlock = acquireFileLock(adapterProfilePaths(root, 'native').outboxLockPath, 0);
  });
  await f.hook('start', 'UserPromptSubmit');
  const previous = f.state().adapterRuns[f.key()];
  try {
    const ended = await f.hook('finish', 'SessionEnd');
    expect(ended.code, ended.stderr).toBe(0);
    expect(unlock).toBeTypeOf('function');
    expect(ended.stderr).toContain('1 lifecycle event(s) pending');
    expect(f.runs.get(previous)?.status).toBe('completed');
    expect(f.state().adapterRuns?.[f.key()]).toBeUndefined();
    expect(readQueuedHookEvents(f.root, 'native').events.map(({ event }) => event.id)).toEqual([received]);
  } finally { unlock?.(); }
  const resumed = await f.hook('start', 'UserPromptSubmit');
  expect(resumed.code, resumed.stderr).toBe(0);
  const next = f.state().adapterRuns[f.key()];
  expect(next).not.toBe(previous);
  expect(f.runs.get(next)?.status).toBe('active');
  expect(f.requests.filter(r => r.endsWith('/finish'))).toEqual(['/api/agent/runs/' + previous + '/finish']);
  expect(readQueuedHookEvents(f.root, 'native').events).toEqual([]);
});

it('refuses a different Git checkout before reading profiles, sending heartbeats or closing the parent run', async () => {
  const f = await fixture(true);
  await f.hook('start', 'UserPromptSubmit');
  const id = f.state().adapterRuns[f.key()];
  const child = path.join(f.root, 'nested');
  mkdirSync(child);
  execFileSync('git', ['init', '-q'], { cwd: child });
  const prior = f.requests.length;
  for (const dir of [child, path.dirname(f.root)]) {
    const denied = await f.hook('guard', 'PreToolUse', 'parent', { cwd: f.root, tool_name: 'Write',
      tool_input: { file_path: path.join(f.root, 'sample.txt'), content: 'not sent' } }, false, dir);
    expect(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(denied.stdout).toContain('checkout_mismatch');
    expect(denied.stdout).not.toContain(f.root);
    for (const [event, name] of [['start', 'UserPromptSubmit'], ['heartbeat', 'PostToolUse'], ['finish', 'SessionEnd']] as const) {
      expect((await f.hook(event, name, 'parent', { cwd: f.root }, false, dir)).stderr).toContain('outside its connected Git checkout');
    }
  }
  expect(f.requests).toHaveLength(prior);
  expect(f.state().adapterRuns[f.key()]).toBe(id);
  expect(f.runs.get(id)?.status).toBe('active');
  expect(existsSync(path.join(child, '.stma'))).toBe(false);
});

it('defers Stop news until a model-context hook and then consumes only emitted assignments', async () => {
  const f = await fixture();
  const first = await f.hook('start', 'UserPromptSubmit');
  expect(first.code, first.stderr).toBe(0);
  const run = f.state().adapterRuns[f.key()];
  expect(context(first)).toContain(`owns run ${run}`);
  const assignment = f.offer();
  const checks = f.requests.filter((entry) => entry === '/api/agent/news').length;
  const stopped = await f.hook('heartbeat', 'Stop');
  expect(stopped.stdout).toBe('');
  expect(f.requests.filter((entry) => entry === '/api/agent/news')).toHaveLength(checks);
  expect((f.state().newsAnnounced ?? []).join()).not.toContain(assignment);
  const next = await f.hook('start', 'UserPromptSubmit');
  expect(context(next)).toContain('Waiting assignment');
  expect(context(next)).not.toContain('native tracking owns run');
  expect(f.state().newsAnnounced.join()).toContain(assignment);
  expect((await f.hook('start', 'UserPromptSubmit')).stdout).toBe('');
});

it('replays another session in the background without giving its run to the current model', async () => {
  const f = await fixture();
  f.offline(true);
  expect((await f.hook('start', 'UserPromptSubmit', 'older')).code).toBe(0);
  expect(readQueuedHookEvents(f.root, 'native').events).toHaveLength(1);
  f.offline(false);
  const newer = await f.hook('start', 'UserPromptSubmit', 'newer');
  const oldRun = f.state().adapterRuns[f.key('older')];
  const newRun = f.state().adapterRuns[f.key('newer')];
  expect(oldRun).not.toBe(newRun);
  expect(context(newer)).toContain(`owns run ${newRun}`);
  expect(context(newer)).not.toContain(oldRun);
  expect(readQueuedHookEvents(f.root, 'native').events).toHaveLength(0);
  const older = await f.hook('start', 'UserPromptSubmit', 'older');
  expect(context(older)).toContain(`owns run ${oldRun}`);
  expect(context(older)).not.toContain(newRun);
});

it('keeps news polling independent and consumes only the bounded items included in context', async () => {
  const f = await fixture();
  const offered = Array.from({ length: 4 }, (_, i) => f.offer(`Bounded item ${i + 1}`));
  const first = await f.hook('start', 'UserPromptSubmit', 'older');
  expect(context(first)).toContain('Bounded item 3');
  expect(context(first)).not.toContain('Bounded item 4');
  expect(f.state().newsAnnounced.join()).not.toContain(offered[3]);
  expect(context(await f.hook('start', 'UserPromptSubmit', 'older'))).toContain('Bounded item 4');
  await f.hook('start', 'UserPromptSubmit', 'newer');
  const state = f.state();
  state.newsCheckedAt = new Date().toISOString();
  state.newsSessionChecks[f.key('newer')] = '2000-01-01T00:00:00.000Z';
  writeFileSync(adapterProfilePaths(f.root, 'native').statePath, JSON.stringify(state));
  f.offer('Newer session must poll');
  const before = f.requests.filter((entry) => entry === '/api/agent/news').length;
  const polled = await f.hook('heartbeat', 'PostToolUse', 'newer');
  expect(context(polled)).toContain('Newer session must poll');
  expect(f.requests.filter((entry) => entry === '/api/agent/news')).toHaveLength(before + 1);
});

it('keeps a child run separate, withholds installation-wide news and finishes only that child', async () => {
  const f = await fixture();
  f.offer('Parent backlog');
  await f.hook('start', 'UserPromptSubmit');
  const parentRun = f.state().adapterRuns[f.key()];
  const before = f.requests.filter((entry) => entry === '/api/agent/news').length;
  const child = await f.hook('heartbeat', 'PostToolUse', 'parent', { agent_id: 'child', tool_name: 'Bash' });
  const childRun = f.state().adapterRuns[f.key('parent', 'child')];
  expect(childRun).not.toBe(parentRun);
  expect(context(child)).toContain(`owns run ${childRun}`);
  expect(context(child)).not.toContain('Parent backlog');
  expect(f.requests.filter((entry) => entry === '/api/agent/news')).toHaveLength(before);
  const finished = await f.hook('finish', 'SubagentStop', 'parent', { agent_id: 'child' });
  expect(finished.code, finished.stderr).toBe(0);
  expect(f.runs.get(childRun)?.status).toBe('completed');
  expect(f.runs.get(parentRun)?.status).toBe('active');
  expect(f.state().adapterRuns[f.key()]).toBe(parentRun);
  expect(f.state().adapterRuns[f.key('parent', 'child')]).toBeUndefined();
});

it('refuses malformed child identities before enqueueing and never finishes the parent as a child', async () => {
  const f = await fixture();
  await f.hook('start', 'UserPromptSubmit');
  const parentRun = f.state().adapterRuns[f.key()];
  const before = f.requests.length;
  for (const extra of [{}, { agent_id: null }, { agent_id: '' }, { agent_id: ' '.repeat(3) }, { agent_id: 'x'.repeat(301) }, { agent_id: 7 }]) {
    const rejected = await f.hook('finish', 'SubagentStop', 'parent', extra);
    expect(rejected.code, rejected.stderr).toBe(0);
    expect(rejected.stderr).toContain('valid child agent identity');
    expect(f.state().adapterRuns[f.key()]).toBe(parentRun);
    expect(f.runs.get(parentRun)?.status).toBe('active');
    expect(readQueuedHookEvents(f.root, 'native').events).toHaveLength(0);
  }
  const malformed = await f.hook('heartbeat', 'PostToolUse', 'parent', { agent_id: 'x'.repeat(301) });
  expect(malformed.stderr).toContain('invalid child agent identity');
  expect(f.requests).toHaveLength(before);
  expect(f.starts.size).toBe(1);
  enqueueHookEvent(f.root, 'native', { id: randomUUID(), event: 'finish', queuedAt: new Date().toISOString(),
    payload: { session_id: 'parent', hook_event_name: 'SubagentStop' } });
  const replayed = await f.hook('start', 'UserPromptSubmit');
  expect(replayed.code, replayed.stderr).toBe(0);
  expect(f.runs.get(parentRun)?.status).toBe('active');
  expect(f.requests.slice(before)).not.toContain(`/api/agent/runs/${parentRun}/finish`);
  expect(readQueuedHookEvents(f.root, 'native').events).toHaveLength(0);
});

it('restores identity after Claude startup, resume, clear and compaction without starting a run', async () => {
  const f = await fixture();
  await f.hook('start', 'UserPromptSubmit');
  const run = f.state().adapterRuns[f.key()];
  expect((await f.hook('start', 'UserPromptSubmit')).stdout).toBe('');
  for (const source of ['startup', 'resume', 'clear', 'compact']) {
    const before = f.requests.length;
    const reset = await f.hook('context', 'SessionStart', 'parent', { source });
    expect(reset.code, reset.stderr).toBe(0);
    expect(reset.stdout).toBe('');
    expect(f.requests).toHaveLength(before);
    expect(readQueuedHookEvents(f.root, 'native').events).toHaveLength(0);
    const restored = await f.hook('heartbeat', 'PostToolUse');
    expect(context(restored)).toContain(`owns run ${run}`);
    expect((await f.hook('heartbeat', 'PostToolUse')).stdout).toBe('');
  }
  expect(f.starts.size).toBe(1);
});

it('resets all identity markers of one conversation when SessionStart omits agent_id', async () => {
  const f = await fixture();
  await f.hook('start', 'UserPromptSubmit');
  await f.hook('heartbeat', 'PostToolUse', 'parent', { agent_id: 'child' });
  const before = f.state();
  expect(Object.keys(before.adapterRunContext)).toHaveLength(2);
  await f.hook('context', 'SessionStart', 'parent', { source: 'compact' });
  const reset = f.state();
  expect(reset.adapterRunContext).toEqual({});
  expect(reset.adapterRuns).toEqual(before.adapterRuns);
  expect(reset.newsAnnounced).toEqual(before.newsAnnounced);
  expect(context(await f.hook('heartbeat', 'PostToolUse'))).toContain(`owns run ${before.adapterRuns[f.key()]}`);
  expect(context(await f.hook('heartbeat', 'PostToolUse', 'parent', { agent_id: 'child' }))).toContain(`owns run ${before.adapterRuns[f.key('parent', 'child')]}`);
  expect(f.starts.size).toBe(2);
});

it('retains conservative prompt reminders when the profile has no verified context-reset hook', async () => {
  const f = await fixture();
  await f.hook('start', 'UserPromptSubmit');
  const run = f.state().adapterRuns[f.key()];
  const settings = JSON.parse(readFileSync(f.hookPath, 'utf8'));
  delete settings.hooks.SessionStart;
  writeFileSync(f.hookPath, JSON.stringify(settings));
  expect(context(await f.hook('start', 'UserPromptSubmit'))).toContain(`owns run ${run}`);
  expect(context(await f.hook('start', 'UserPromptSubmit'))).toContain(`owns run ${run}`);
  expect(f.starts.size).toBe(1);
});

it('keeps announcements and replay events pending when the context output pipe fails', async () => {
  const f = await fixture();
  const assignment = f.offer('Retry after failed output');
  const failed = await f.hook('start', 'UserPromptSubmit', 'parent', {}, true);
  expect(failed.code).not.toBe(0);
  expect((f.state().newsAnnounced ?? []).join()).not.toContain(assignment);
  expect(f.state().adapterRunContext?.[f.key()]).toBeUndefined();
  expect(readQueuedHookEvents(f.root, 'native').events).toHaveLength(1);
  const retried = await f.hook('start', 'UserPromptSubmit');
  expect(retried.code, retried.stderr).toBe(0);
  expect(context(retried)).toContain('Retry after failed output');
  expect(f.state().newsAnnounced.join()).toContain(assignment);
  expect(f.starts.size).toBe(1);
  expect(readQueuedHookEvents(f.root, 'native').events).toHaveLength(0);
});

it('flushes bounded whole context entries and retains oversized content until the run closes', async () => {
  const f = await fixture();
  await f.hook('start', 'UserPromptSubmit');
  const state = f.state();
  const runId = state.adapterRuns[f.key()];
  const entries = Array.from({ length: 4 }, (_, i) => ({ id: randomUUID(), runId, notice: `Complete entry ${i + 1}: ` + 'x'.repeat(3000) }));
  state.pendingHookNotices = { [f.key()]: entries };
  state.newsAnnounced = ['retained-other-session-state'];
  state.newsSessions = Array.from({ length: 25 }, (_, i) => `old-session-${i}`);
  state.newsSessionChecks = Object.fromEntries(state.newsSessions.map((key: string) => [key, new Date().toISOString()]));
  writeFileSync(adapterProfilePaths(f.root, 'native').statePath, JSON.stringify(state));
  const first = context(await f.hook('start', 'UserPromptSubmit'));
  expect(Buffer.byteLength(first)).toBeLessThanOrEqual(8192);
  expect(first).toContain(entries[0]!.notice);
  expect(first).toContain(entries[1]!.notice);
  expect(first).not.toContain('Complete entry 3');
  expect(f.state().pendingHookNotices[f.key()].map((entry: { id: string }) => entry.id)).toEqual(entries.slice(2).map((entry) => entry.id));
  expect(Object.keys(f.state().newsSessionChecks)).toHaveLength(20);
  expect(f.state().newsSessions).toHaveLength(20);
  expect(f.state().newsAnnounced).toEqual(['retained-other-session-state']);
  const second = context(await f.hook('heartbeat', 'PostToolUse'));
  expect(Buffer.byteLength(second)).toBeLessThanOrEqual(8192);
  expect(second).toContain(entries[2]!.notice);
  expect(second).toContain(entries[3]!.notice);
  expect(f.state().pendingHookNotices[f.key()]).toBeUndefined();
  const next = f.state();
  // The context string fits 8 KiB, but its JSON escapes do not. The conservative
  // bound covers the complete serialized hook envelope, without truncation.
  const oversized = { id: randomUUID(), runId, notice: 'oversized-context-' + '"'.repeat(6000) };
  expect(Buffer.byteLength(oversized.notice)).toBeLessThan(8192);
  next.pendingHookNotices = { [f.key()]: [oversized] };
  writeFileSync(adapterProfilePaths(f.root, 'native').statePath, JSON.stringify(next));
  const boundedResult = await f.hook('heartbeat', 'PostToolUse');
  expect(Buffer.byteLength(boundedResult.stdout)).toBeLessThanOrEqual(8192);
  const bounded = context(boundedResult);
  expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(8192);
  expect(bounded).toContain('exceed the 8192-byte hook limit');
  expect(bounded).not.toContain('oversized-context-');
  expect(f.state().pendingHookNotices[f.key()]).toEqual([oversized]);
  await f.hook('finish', 'SessionEnd');
  expect(f.state().pendingHookNotices[f.key()]).toBeUndefined();
  expect(f.state().adapterRunContext[f.key()]).toBeUndefined();
  expect(f.state().newsAnnounced).toEqual(['retained-other-session-state']);
});

it('keeps a lifecycle event retryable when retained context reaches its profile ceiling', async () => {
  const f = await fixture();
  await f.hook('start', 'UserPromptSubmit');
  const state = f.state();
  const pending = Object.fromEntries(Array.from({ length: 500 }, (_, i) => {
    const key = f.key(`retained-${i}`);
    const runId = randomUUID();
    state.adapterRuns[key] = runId;
    return [key, [{ id: randomUUID(), runId, notice: 'Retained live context' }]];
  }));
  state.pendingHookNotices = pending;
  writeFileSync(adapterProfilePaths(f.root, 'native').statePath, JSON.stringify(state));
  const result = await f.hook('start', 'UserPromptSubmit', 'newer');
  expect(result.code, result.stderr).toBe(0);
  expect(readQueuedHookEvents(f.root, 'native').events).toHaveLength(1);
  expect(adapterDeliveryStatus(f.root, 'native').lastError).toContain('500 retained notices; 501 proposed');
  expect(Object.values(f.state().pendingHookNotices).flat()).toHaveLength(500);
  const recoverable = f.state();
  delete recoverable.pendingHookNotices[f.key('retained-0')];
  writeFileSync(adapterProfilePaths(f.root, 'native').statePath, JSON.stringify(recoverable));
  const retry = await f.hook('start', 'UserPromptSubmit', 'newer');
  expect(retry.code, retry.stderr).toBe(0);
  expect(context(retry)).toContain('Startup context for');
  expect(readQueuedHookEvents(f.root, 'native').events).toHaveLength(0);
  expect(f.starts.size).toBe(2);
  expect(Object.values(f.state().pendingHookNotices).flat()).toHaveLength(499);
});

it('installs Claude child/context lifecycle and PowerShell matching while preserving other clients', () => {
  for (const target of ['claude-code', 'codex', 'cursor'] as const) {
    for (const writeGuard of target === 'cursor' ? [false] : [false, true]) {
      const root = mkdtempSync(path.join(tmpdir(), 'stma-hook-schema-'));
      cleanups.push(async () => { rmSync(root, { recursive: true, force: true }); });
      const config = { schemaVersion: 2 as const, profileId: 'native', target, team: 'fixture', agentName: 'Fixture',
        applyPolicy: false, preflight: false, writeGuard };
      const installed = installAdapter({ root, command: 'stma', apply: true, config });
      expect(installedHookCount(root, installed.config)).toBe(expectedAdapterHookCount(target, writeGuard));
      const hooks = mergeAdapterHooks(target, {}, 'stma', 'native', { writeGuard }).hooks;
      if (target === 'claude-code') {
        expect(hooks.SubagentStop[0].hooks[0].command).toContain('--event finish');
        expect(hooks.SessionStart[0].hooks[0].command).toContain('--event context');
        const matcher = new RegExp(hooks.PostToolUse[0].matcher);
        for (const tool of ['Bash', 'PowerShell', 'Edit', 'Write', 'NotebookEdit', 'mcp__stma__inbox']) expect(matcher.test(tool)).toBe(true);
        const removed = removeAdapterHooks(target, { hooks }, 'native').hooks;
        expect(removed.SubagentStop).toEqual([]);
        expect(removed.SessionStart).toEqual([]);
      } else {
        expect(hooks.SubagentStop).toBeUndefined();
        expect(hooks.SessionStart).toBeUndefined();
        if (target === 'codex') expect(new RegExp(hooks.PostToolUse[0].matcher).test('PowerShell')).toBe(false);
      }
    }
  }
});
