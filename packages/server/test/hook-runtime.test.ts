import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HookDeadlineExceeded, memoizeHookCredential, remainingHookMs, remainingHookTimeMs, withHookRuntime, withHookTimeReserve, withRequestBudget } from '../../cli/src/hookRuntime';

const mock = vi.hoisted(() => ({ spawn: vi.fn(), credential: vi.fn(), fetch: vi.fn() }));
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawnSync: mock.spawn }));
vi.mock('../../cli/src/trustedCommand', () => ({
  trustedCommand: (file: string, args: string[]) => ({ file, args }),
  trustedExecutable: (file: string) => file,
}));
vi.mock('../../cli/src/oauthLocal', async (original) => ({ ...await original<typeof import('../../cli/src/oauthLocal')>(), localOAuthConnection: mock.credential }));

import { apiRequest, buildNativeHeartbeatRequest, canStartHookDelivery, connection, dirtyFiles, gitContext, gitPosition } from '../../cli/src/index';
import { scanEcosystems } from '../../cli/src/collect';

const config = { server: 'https://stma.example', connection: { client: 'oauth-local', alias: 'profile-one' } };
const roots: string[] = [];
beforeEach(() => {
  vi.stubEnv('STMA_URL', '');
  vi.stubGlobal('fetch', mock.fetch);
  mock.fetch.mockReset().mockImplementation(async () => new Response('{}'));
  mock.credential.mockReset().mockImplementation(async (_alias: string, server: string) => ({ server, token: `stma_${'a'.repeat(40)}` }));
  mock.spawn.mockReset().mockReturnValue({ status: 0, stdout: '', stderr: '' });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('shares one credential open across concurrent requests, extra reads and retries only within one invocation', async () => {
  await withHookRuntime('start', async () => {
    await Promise.all([apiRequest(config, '/news'), apiRequest(config, '/register'), connection(config)]);
    await apiRequest(config, '/start');
    await connection({ ...config, connection: { ...config.connection, alias: 'profile-two' } });
    expect(mock.credential).toHaveBeenCalledTimes(2);
  });
  await withHookRuntime('start', () => connection(config));
  expect(mock.credential).toHaveBeenCalledTimes(3);
  await connection(config);
  await connection(config);
  expect(mock.credential).toHaveBeenCalledTimes(5);
});

it('does not reuse a credential across server overrides or cache a failed open', async () => {
  await withHookRuntime('start', async () => {
    await connection(config);
    mock.credential.mockRejectedValueOnce(new Error('credential unavailable'));
    const other = { ...config, server: 'https://other.example' };
    await expect(connection(other)).rejects.toThrow('credential unavailable');
    await connection(other);
    vi.stubEnv('STMA_URL', 'https://redirect.example');
    await expect(connection(config)).rejects.toThrow('Server override does not match');
    expect(mock.credential).toHaveBeenCalledTimes(4);
    expect(mock.fetch).not.toHaveBeenCalled();
  });
});

it('bounds a chain of individually successful one-second calls by the original total deadline', async () => {
  let now = 0;
  mock.fetch.mockImplementation(async () => { now += 1_000; return new Response('{}'); });
  let completed = 0;
  await expect(withHookRuntime('start', async () => {
    for (let i = 0; i < 12; i++) {
      await apiRequest(config, '/lifecycle', {}, 1_200);
      completed++;
    }
  }, { now: () => now })).rejects.toBeInstanceOf(HookDeadlineExceeded);
  expect(completed).toBe(7);
  expect(mock.fetch).toHaveBeenCalledTimes(8);
  expect(mock.credential).toHaveBeenCalledTimes(1);
  expect(now).toBe(8_000);
});

it('keeps the timeout alive after response headers while the JSON body is stalled', async () => {
  let aborted = false;
  mock.fetch.mockImplementation(async (_url: string, init: RequestInit) => new Response(new ReadableStream({
    start(controller) {
      init.signal!.addEventListener('abort', () => { aborted = true; controller.error(init.signal!.reason); }, { once: true });
    },
  })));
  await expect(withHookRuntime('start', () => apiRequest(config, '/slow-body', {}, 30))).rejects.toBeInstanceOf(HookDeadlineExceeded);
  expect(aborted).toBe(true);
});

it('charges credential opening to the total deadline before any HTTP is sent', async () => {
  let now = 0;
  const caps: number[] = [];
  mock.credential.mockImplementation(async () => {
    caps.push(remainingHookTimeMs(10_000));
    now += 8_001;
    remainingHookTimeMs(1);
    return { server: config.server, token: 'unreachable' };
  });
  await expect(withHookRuntime('start', () => apiRequest(config, '/start', {}, 1_200), { now: () => now })).rejects.toBeInstanceOf(HookDeadlineExceeded);
  expect(caps).toEqual([8_000]);
  expect(mock.fetch).not.toHaveBeenCalled();
});

it('lets a request stop waiting for a credential Promise when its budget expires', async () => {
  mock.credential.mockImplementation(() => new Promise(() => {}));
  await expect(withHookRuntime('start', () => apiRequest(config, '/start', {}, 1_200), { budgetMs: 20 })).rejects.toBeInstanceOf(HookDeadlineExceeded);
  expect(mock.fetch).not.toHaveBeenCalled();
});

it('preserves a full HTTP allowance after a normal Windows-sized credential open', async () => {
  let now = 0;
  mock.credential.mockImplementation(async () => { now += 740; return { server: config.server, token: 'fixture-only' }; });
  mock.fetch.mockImplementation(async () => { now += 1_000; return new Response('{}'); });
  await withHookRuntime('start', async () => {
    await expect(apiRequest(config, '/start', {}, 1_200)).resolves.toEqual({});
    expect(remainingHookMs()).toBe(6_260);
  }, { now: () => now });
});

it('passes remaining time into synchronous Git and does not turn expiry into missing repository data', async () => {
  let now = 0;
  mock.spawn.mockImplementation((_file: string, _args: string[], options: { timeout: number; killSignal: string }) => {
    expect(options.timeout).toBe(100);
    expect(options.killSignal).toBe('SIGKILL');
    now += options.timeout;
    return { status: null, error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), stdout: '' };
  });
  await expect(withHookRuntime('start', async () => gitContext(), { budgetMs: 100, now: () => now })).rejects.toBeInstanceOf(HookDeadlineExceeded);
  expect(mock.spawn).toHaveBeenCalledTimes(1);
});

it('shares one raw Git status observation without trimming an unstaged path or retaining a later stale commit', async () => {
  let head = 'a'.repeat(40);
  let branch = 'main';
  let status = ' M native.js\nR  old.js -> moved.js\n';
  mock.spawn.mockImplementation((_file: string, args: string[]) => {
    const command = args.slice(4).join(' ');
    const values: Record<string, string> = { 'rev-parse --show-toplevel': '/checkout', 'rev-parse HEAD': head,
      'remote get-url origin': 'https://example.invalid/repo.git', 'status --porcelain': status, 'branch --show-current': branch };
    return { status: 0, stdout: values[command] ?? '', stderr: '' };
  });
  await withHookRuntime('start', async () => {
    const observed = gitContext();
    expect(dirtyFiles(observed)).toEqual(['native.js', 'moved.js']);
    expect(observed.worktreeClean).toBe(false);
    const beat = buildNativeHeartbeatRequest({}, [], '00000000-0000-0000-0000-000000000001', observed);
    expect(beat.checkpoint).toMatchObject({ commitSha: head, worktreeClean: false });
    expect(mock.spawn).toHaveBeenCalledTimes(5);
    await Promise.resolve();
    head = 'b'.repeat(40); branch = 'feature/new'; status = '';
    const later = gitContext();
    expect(later).toMatchObject({ headSha: head, branch, worktreeClean: true, dirtyFiles: [] });
    expect(mock.spawn).toHaveBeenCalledTimes(10);
    expect(gitPosition()).toEqual({ branch, headSha: head });
    expect(mock.spawn).toHaveBeenCalledTimes(12);
  });
});

it('bounds ecosystem subprocesses by the hook budget and propagates expiry instead of reporting a missing runtime', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'stma-probe-budget-'));
  roots.push(root); writeFileSync(path.join(root, 'go.mod'), 'module fixture\n');
  let now = 0;
  mock.spawn.mockImplementation((_file: string, _args: string[], options: { timeout: number; killSignal: string }) => {
    expect(options.timeout).toBe(80);
    expect(options.killSignal).toBe('SIGKILL');
    now += 80;
    return { status: null, error: new Error('timeout'), stdout: '', stderr: '' };
  });
  await expect(withHookRuntime('start', async () => scanEcosystems(root), { budgetMs: 80, now: () => now })).rejects.toBeInstanceOf(HookDeadlineExceeded);
  expect(mock.spawn).toHaveBeenCalledTimes(1);
});

it('uses a short remaining window for the queued finish without extending its deadline', async () => {
  let now = 0;
  await withHookRuntime('finish', async () => {
    now += 1_120; // Persisting the outbox used more than one second.
    expect(remainingHookMs()).toBe(1_080);
    expect(canStartHookDelivery('start')).toBe(false);
    expect(canStartHookDelivery('heartbeat')).toBe(false);
    expect(canStartHookDelivery('finish')).toBe(true);
    await expect(withHookTimeReserve(1_400, async () => {})).rejects.toBeInstanceOf(HookDeadlineExceeded);
    await withRequestBudget(1_200, undefined, async () => {
      expect(remainingHookMs()).toBe(1_080);
      now += 1_079;
    });
    expect(canStartHookDelivery('finish')).toBe(true);
    now++;
    expect(canStartHookDelivery('finish')).toBe(false);
  }, { now: () => now });
});

it('reserves finish time after credential opening even when optional evidence consumes its whole allowance', async () => {
  let now = 0;
  await withHookRuntime('finish', async () => {
    await withRequestBudget(1_200, undefined, async () => { now += 740; });
    expect(remainingHookMs()).toBe(1_460);
    await expect(withHookTimeReserve(1_200, async () => {
      expect(remainingHookTimeMs(15_000)).toBe(260);
      now += 260;
    })).rejects.toBeInstanceOf(HookDeadlineExceeded);
    expect(remainingHookMs()).toBe(1_200);
    await withRequestBudget(1_200, undefined, async () => { now += 1_000; });
    expect(remainingHookMs()).toBe(200);
  }, { now: () => now });
  expect(remainingHookMs()).toBe(Infinity);
});

it('releases credential memo state after a hook, including failure', async () => {
  const load = vi.fn(async () => 'private value');
  await expect(withHookRuntime('start', async () => {
    await memoizeHookCredential('same', load);
    throw new Error('failed hook');
  })).rejects.toThrow('failed hook');
  await withHookRuntime('start', () => memoizeHookCredential('same', load));
  expect(load).toHaveBeenCalledTimes(2);
});
