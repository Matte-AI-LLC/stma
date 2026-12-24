import { bindingLocation, portable, readPortableBinding, type PortableBinding } from './portableState.js';
import { observeHook, type MeterState } from './localUsage.js';
import { collectSkills, type ScanOptions } from './skills.js';
import { collectAgentSurface } from './surface.js';
import { portableEvent } from './portableHook.js';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalRepositoryIdentity, workArtifactSchema, localObservationSchema, symbolOperationSchema, workClaimSchema, type PolicyDocument, type Snapshot, type WorkClaim } from '@bridge/shared';
import {
  ADAPTER_TARGETS,
  MAX_OUTBOX_EVENTS,
  acquireFileLock,
  acquireProfileReplayLock,
  adapterDeliveryStatus,
  adapterProfileIds,
  adapterProfilePaths,
  atomicWriteJson,
  claudeContextRecoveryInstalled,
  defaultProfileId,
  expectedAdapterHookCount,
  discardHookEvent,
  enqueueHookEvent,
  installAdapter,
  installedHookCount,
  loadAdapterProfile,
  markHookEventDelivered,
  markHookEventFailed,
  migrateLegacyProfile,
  normalizeProfileId,
  ownedAdapterHooks,
  readQueuedHookEvents,
  repairProfileOutbox,
  removeAdapterHooks,
  uninstallAdapter,
  updateQueuedHookEvent,
  withFileLock,
  type AdapterConfig,
  type AdapterTarget,
  type LoadedAdapterProfile,
  type ProfileAdapterConfig,
  type QueuedHookEvent,
} from './adapters.js';
import {
  checkoutTop,
  clearGuard,
  currentBranch,
  decideCommit,
  hookLocation,
  pinGuardRuntime,
  readGuard,
  removeGuardHook,
  validBranchName,
  writeGuard,
  writeGuardHook,
} from './branchGuard.js';
import { LOCKFILE_NAMES, dotenvNames, scanEcosystems } from './collect.js';
import { handoffManifest } from './handoffManifest.js';
import { refreshOptions, refreshSession } from './refresh.js';
import { checkSemantic } from './semantic.js';
import { checkTrailer, reviewWorktree, verifyDelivery, VerifyError } from './verify.js';
import {
  NEWS_TIMEOUT_MS,
  NEWS_CONTEXT_HANDOFF_LIMIT,
  dueForCheck,
  oneLine,
  quoted,
  noteKey,
  rememberAnnounced,
  renderNews,
  unseenNotes,
  unseenQuestions, questionKey, questionLine,
  unseenReleases,
  releaseLine,
  unseen,
  workStatusText,
  type News,
} from './news.js';
import { gitBlobHash } from './hash.js';
import { defaultDataDir, serve } from './serve.js';
import { applyPolicy, readPolicyHash } from './policy.js';
import { VERSION, clientHeaders } from './version.js';
import { environmentNotice } from './notices.js';
import { savedConnection, type ConnectionReference } from './connectionCredentials.js';
import { checkoutAddedText, fileToolAddedText, fileToolClaims, nativeHookRoot, nativeHookContext, nativeHookCanProvideContext, retainedHookPayload, hookSessionIdentity } from './fileGuard.js';
import { conflictReport, matchCommandRules, matchContentRules, parseCommandRules, parseContentRules, type RightOfWayConflict } from '@bridge/shared';
import { testRunnerOf, TEST_RUNNERS, type TestRunObservation, type TestRunOutcome } from '@bridge/shared';
import { checkNativeRuntime, prepareNativeRuntime } from './nativeInstall.js';
import { appendCodexEntry, checkCodexEntry, codexConfigPath, codexEntryBearer, hasCodexEntry, readCodexConfig, removeCodexEntry, writeCodexConfig } from './codexConfig.js';
import { authorizeLocalAdapter, credentialPath, encodeTerminalCredential, isTerminalCredential, localOAuthConnection, readTerminalCredential, revokeLocalAdapterCredential, revokeTerminalCredential } from './oauthLocal.js';
import { readSetupRecord, SETUP_STAGES, setupDigest, setupFile, setupJournalPath, setupJson, setupOrigin, setupProcessRunning, TerminalSetup } from './terminalSetup.js';
import { appendClaudeEntry, claudeEntryBearer, claudeLocalEntries, removeClaudeEntry } from './claudeConfig.js';
import { disconnectOwnedProfile, repairedNativeArtifacts, type NativeArtifacts } from './terminalDisconnect.js';
import { windowsClaudeShim, windowsToolPath, nativeChildEnvironment } from './windowsCommands.js';
import { workerCommand } from './worker.js';
import { localServiceNotice } from './localServices.js';
import { runBridge, type BridgeOptions } from './bridge.js';
import { runChannel } from './mcpChannel.js';
import type { LocalResponder } from './responder.js';
import { spoolNotices } from './eventSpool.js';
import { trustedCommand, trustedExecutable } from './trustedCommand.js';
import { HookDeadlineExceeded, memoizeHookCredential, remainingHookMs, remainingHookTimeMs, withHookRuntime, withHookTimeReserve, withRequestBudget } from './hookRuntime.js';

interface LocalConfig {
  localMeter?: Record<string, MeterState>;
  stopVerification?: { runId: string; artifact: unknown };
  nativeArtifacts?: NativeArtifacts;
  server?: string;
  /** Reference only. The bearer stays in the approved private native MCP config. */
  connection?: ConnectionReference;
  /** When the hook last asked the server what is waiting, and what it already said. */
  newsCheckedAt?: string;
  /** Hook polling clocks are independent for every client session. */
  newsSessionChecks?: Record<string, string>;
  /** `<hook session>|<handoff key>`: what each client session has already been told. */
  newsAnnounced?: string[];
  /** Client sessions that have had their first news check; a new one is not throttled. */
  newsSessions?: string[];
  /** Server notices stay with their originating session until a context-capable hook writes them. */
  pendingHookNotices?: Record<string, Array<{ id: string; runId?: string; notice: string }>>;
  /** Claude SessionStart resets this marker after startup/resume/compaction. */
  adapterRunContext?: Record<string, string>;
  installationId?: string;
  /** The client's MCP server entry for this checkout, so the hook can name it. */
  mcpAlias?: string;
  agentName?: string;
  clientType?: string;
  currentRunId?: string;
  currentTeam?: string;
  currentProject?: string;
  currentClaims?: WorkClaim[];
  adapterRuns?: Record<string, string>;
  /** The branch each hook-owned run began on; a switch closes it and starts another. */
  adapterRunBranches?: Record<string, string>;
  /**
   * The commit each hook-owned run began at, so the end-of-run content scan can
   * ask git what THIS run put in the checkout rather than what the branch has
   * carried since it was cut.
   */
  adapterRunCommits?: Record<string, string>;
  /**
   * The team's published `command:` deny lines, verbatim, as last read from the
   * server: at a run's start and on every guarded file edit. The shell guard
   * reads only this, so checking a shell command costs no request on the
   * human's critical path. A rule published mid-session arrives with the next
   * file edit or the next run.
   */
  commandRules?: { lines: string[]; at: string };
  /**
   * The work a session's run was linked to when that run ended (a branch switch
   * closed it, or it went stale while its human was away), kept until the run
   * that replaces it has started. Written by the same write that forgets the
   * old run: held only in memory across the register and start requests, it was
   * lost to a timeout or a killed hook, and the replay started a run linked to
   * nothing, because the session had already forgotten the run to ask about.
   */
  adapterRunWork?: Record<string, CarriedWork>;
  /** Persisted before a manual start request so a lost response cannot create a second run. */
  pendingStarts?: Record<string, ManualStartEnvelope>;
  /**
   * A run the server rotated, written before this session's run is moved to
   * its successor and cleared by the same write that moves it. A hook killed
   * between the two finishes the adoption on its next start.
   */
  pendingAdoption?: { session: string; from: string; to: string };
  /**
   * The contract revision each run was last told its work moved to. A
   * heartbeat comes with every tool use, and the same sentence on each would
   * bury everything else the hook has to say.
   */
  contractNoticed?: Record<string, number>;
  workStatusNoticed?: Record<string, string>;
}

export interface ManualStartEnvelope {
  requestId: string;
  requestHash: string;
  request: Record<string, unknown>;
  createdAt: string;
}

type Flags = Map<string, string[]>;

let cwd = process.cwd();
const stmaDir = path.join(cwd, '.stma');
const configPath = path.join(stmaDir, 'local.json');
const configLockPath = path.join(stmaDir, 'local.lock');

function loadConfig(): LocalConfig {
  if (!existsSync(configPath)) return {};
  try {
    return JSON.parse(readFileSync(configPath, 'utf8')) as LocalConfig;
  } catch {
    fail(`Could not read ${configPath}. Fix or remove the invalid JSON file.`);
  }
}

function saveConfig(config: LocalConfig): void {
  atomicWriteJson(configPath, config);
}

function updateConfig(update: (current: LocalConfig) => LocalConfig): LocalConfig {
  return withFileLock(configLockPath, () => {
    const next = update(loadConfig());
    saveConfig(next);
    return next;
  });
}

function loadProfileConfig(profileId: string): LocalConfig {
  const file = adapterProfilePaths(cwd, profileId).statePath;
  if (!existsSync(file)) return {};
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value as LocalConfig;
  } catch {
    throw new Error(`Could not read ${file}. Run stma adapter doctor --profile ${profileId}.`);
  }
}

function updateProfileConfig(
  profileId: string,
  update: (current: LocalConfig) => LocalConfig,
): LocalConfig {
  const paths = adapterProfilePaths(cwd, profileId);
  return withFileLock(paths.stateLockPath, () => {
    const next = update(loadProfileConfig(profileId));
    atomicWriteJson(paths.statePath, next);
    return next;
  });
}

function parseFlags(args: string[]): { flags: Flags; passthrough: string[] } {
  const flags: Flags = new Map();
  const separator = args.indexOf('--');
  const own = separator === -1 ? args : args.slice(0, separator);
  const passthrough = separator === -1 ? [] : args.slice(separator + 1);
  for (let i = 0; i < own.length; i++) {
    const arg = own[i]!;
    if (!arg.startsWith('--')) fail(`Unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const key = arg.slice(2, eq === -1 ? undefined : eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const next = own[i + 1];
    const value = inline ?? (next && !next.startsWith('--') ? (i++, next) : 'true');
    const list = flags.get(key) ?? [];
    list.push(value);
    flags.set(key, list);
  }
  return { flags, passthrough };
}

const one = (flags: Flags, key: string): string | undefined => flags.get(key)?.at(-1);
const all = (flags: Flags, key: string): string[] => flags.get(key) ?? [];
const required = (flags: Flags, key: string): string =>
  one(flags, key) ?? fail(`--${key} is required.`);

function fail(message: string): never {
  console.error(`stma: ${message}`);
  process.exit(1);
}

// #region acceptance:devices
// What git answers here depends on the machine: its line-ending settings decide
// whether a checkout another operating system pushed reads as clean.
function shell(command: string, args: string[], trim = true): string | undefined {
  try {
    const invocation = trustedCommand(command, command === 'git' ? ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', ...args] : args, cwd);
    const result = spawnSync(invocation.file, invocation.args, { cwd, shell: false, env: invocation.env, windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: remainingHookTimeMs(15_000), killSignal: 'SIGKILL' });
    remainingHookTimeMs(1);
    return result.error || result.status !== 0 ? undefined : trim ? result.stdout.trim() : result.stdout;
  } catch (error) {
    if (error instanceof HookDeadlineExceeded) throw error;
    return undefined;
  }
}

export function safeRepositoryRemote(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return undefined;
    url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    return url.toString();
  } catch {
    const scp = /^(?:[^/@:\s]+@)?([^/:\s]+):([^\s?#]+)$/.exec(value);
    return scp ? `ssh://${scp[1]}/${scp[2]}` : undefined;
  }
}

export function gitPosition() {
  return { branch: shell('git', ['branch', '--show-current']), headSha: shell('git', ['rev-parse', 'HEAD']) };
}

export function gitContext() {
  const worktree = shell('git', ['rev-parse', '--show-toplevel']);
  const headSha = shell('git', ['rev-parse', 'HEAD']);
  const rawRemote = shell('git', ['remote', 'get-url', 'origin']);
  const repositoryIdentity = rawRemote ? safeRepositoryRemote(rawRemote) : undefined;
  const status = shell('git', ['status', '--porcelain'], false);
  return {
    repo: repositoryIdentity ?? path.basename(worktree ?? cwd),
    repositoryIdentity,
    branch: shell('git', ['branch', '--show-current']),
    baseSha: headSha,
    headSha,
    worktree,
    worktreeClean: status !== undefined && status.trim() === '',
    dirtyFiles: parseDirtyFiles(status),
  };
}
// #endregion acceptance:devices

/** A stable UUID for a (queued event, commit) pair; request ids must be UUIDs. */
function derivedUuid(input: string): string {
  const h = sha256(input);
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function gitCheckpoint(
  requestId: string,
  kind: 'start' | 'delivery' | 'tested',
  git: {
    repositoryIdentity?: string;
    headSha?: string;
    worktreeClean?: boolean;
  },
): Record<string, unknown> | undefined {
  if (!git.repositoryIdentity || !git.headSha) return undefined;
  // A delivery checkpoint is retry-safe per request id, and a queued hook event
  // keeps its id across replays. If the agent committed between the first
  // attempt and the replay the same id would now describe another commit and
  // be refused; binding the id to the commit makes that a new checkpoint.
  return {
    requestId: kind === 'start' ? requestId : derivedUuid(`${requestId}:${git.headSha}`),
    kind,
    repositoryIdentity: git.repositoryIdentity,
    commitSha: git.headSha,
    worktreeClean: git.worktreeClean === true,
    tests: [],
  };
}

/**
 * The files this checkout has changed, as the run's observed ground.
 *
 * Read without the trimming the helper above does, because
 * `git status --porcelain` is `XY<space>PATH` and X is a **space** for the most
 * ordinary state there is: edited, not staged. Trimming the whole output and
 * then slicing three characters off each line ate the first character of the
 * first path — `native.js` was claimed as `ative.js` — so a run's observed
 * scope named a file that does not exist, overlapped nobody, and the collision
 * the hook exists to find was silently missed. Every later line kept its
 * leading space and parsed correctly, which is why it survived: one dirty file
 * is the common case and it was always the broken one. Found while testing the
 * collision wording against the shipped runtime, 2026-09-20.
 */
function parseDirtyFiles(output: string | undefined): string[] {
  if (output === undefined) return [];
  return output
    .split(/\r?\n/)
    .map((line) => /^.. (.*)$/.exec(line)?.[1]?.trim().split(' -> ').at(-1) ?? '')
    .filter(Boolean);
}

export function dirtyFiles(observed?: ReturnType<typeof gitContext>): string[] {
  return observed?.dirtyFiles ?? parseDirtyFiles(shell('git', ['status', '--porcelain'], false));
}

function parseClaim(value: string): WorkClaim {
  const parts = value.split(':');
  const types = new Set(['path', 'component', 'contract', 'migration', 'config', 'symbol']);
  if (!types.has(parts[0]!)) return { resourceType: 'path', resourceKey: value, access: 'write' };
  const resourceType = parts.shift() as WorkClaim['resourceType'];
  const possibleAccess = parts.at(-1);
  const access = possibleAccess === 'read' || possibleAccess === 'write' ? parts.pop()! : 'write';
  const operation = resourceType === 'symbol' && symbolOperationSchema.safeParse(parts.at(-1)).success
    ? parts.pop() : undefined;
  const claim = workClaimSchema.safeParse({ resourceType, resourceKey: parts.join(':'), access, ...(operation && { operation }) });
  if (!claim.success) fail('Invalid scope claim. For symbols use symbol:language:module#Name:operation.');
  return claim.data;
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function collectSnapshot(): Snapshot {
  const lockfiles = LOCKFILE_NAMES.filter((name) => existsSync(path.join(cwd, name))).map(
    (name) => ({ path: name, hash: gitBlobHash(readFileSync(path.join(cwd, name))) }),
  );
  const git = gitContext();
  const npmVersion = existsSync(path.join(cwd, 'package.json'))
    ? shell('npm', ['--version'])
    : undefined;
  // Node is free — we are running on it. Everything else is probed only when the
  // repository looks like it needs it, so a Go team gets go and cargo rather than
  // node and npm, and nobody pays for a battery of probes they do not use.
  const scan = scanEcosystems(cwd);
  return {
    schemaVersion: 1,
    os: { platform: process.platform, release: os.release(), arch: process.arch },
    shell: process.env.SHELL ?? process.env.ComSpec,
    runtimes: { node: process.version.replace(/^v/, ''), ...scan.runtimes },
    packageManagers: { ...(npmVersion ? { npm: npmVersion } : {}), ...scan.packageManagers },
    lockfiles,
    envVarNames: [...new Set([...Object.keys(process.env), ...dotenvNames(cwd)])].sort(),
    git: {
      branch: git.branch,
      sha: git.baseSha,
      dirtyFiles: dirtyFiles(git),
      aheadBehind: shell('git', ['rev-list', '--left-right', '--count', '@{upstream}...HEAD']),
    },
    locale: Intl.DateTimeFormat().resolvedOptions().locale,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    collectedAt: new Date().toISOString(),
  };
}

export async function connection(config: LocalConfig): Promise<{ server: string; token: string }> {
  const binding = portable.getStore();
  if (binding && ((process.env.STMA_URL && process.env.STMA_URL.replace(/\/$/, '') !== binding.server) ||
      config.server !== binding.server)) throw Error('Portable server mismatch.');
  if (config.connection) {
    const reference = config.connection;
    const key = JSON.stringify([reference.client, reference.alias, config.server, process.env.STMA_URL]);
    return memoizeHookCredential(key, async () => {
      const saved = reference.client === 'oauth-local'
        ? await localOAuthConnection(reference.alias, config.server ?? process.env.STMA_URL)
        : savedConnection(reference);
      // Check both overrides even for a memoized local OAuth credential. No
      // checkout may redirect a bearer that belongs to another server.
      if ((config.server && config.server.replace(/\/$/, '') !== saved.server) || (process.env.STMA_URL && process.env.STMA_URL.replace(/\/$/, '') !== saved.server)) throw Error('Server override does not match the saved MCP connection. No credential was sent.');
      return saved;
    });
  }
  const token = process.env.STMA_TOKEN;
  if (!token) throw new Error('Use adapter activate for browser OAuth, or provide an approved legacy STMA_TOKEN. Never paste a token into a command.');
  // The two branches above never let checkout state redirect a stored
  // credential; this one used to. `.stma/` is local state STMA writes and git
  // ignores, but a repository can commit one, and the legacy token then went to
  // whatever server that file named (audit 2026-09-21). A server read from a
  // checkout whose history carries `.stma/` was written by whoever wrote the
  // repository, so the token goes only where the person running this says.
  if (!process.env.STMA_URL && config.server && repositoryCarriesStmaState()) {
    throw new Error(
      'This checkout commits a .stma/ directory, so the server named there came with the repository. STMA_TOKEN is only sent to a server you name: set STMA_URL. No credential was sent.',
    );
  }
  const server = (process.env.STMA_URL ?? config.server ?? 'http://localhost:3000').replace(/\/$/, '');
  return { server, token };
}

/** Whether the checkout's own history carries STMA state, which STMA never commits. */
function repositoryCarriesStmaState(): boolean {
  return Boolean(shell('git', ['ls-files', '--', '.stma']));
}

export async function apiRequest<T>(
  config: LocalConfig,
  endpoint: string,
  init: RequestInit = {},
  timeoutMs = 10_000,
): Promise<T> {
  // Credential work spends the invocation's total budget. Preserve the network
  // allowance: a normal Windows credential open must not eat most of a 1.2s
  // lifecycle request's HTTP/body budget.
  const { server, token } = await withRequestBudget(10_000, init.signal, async () => connection(config));
  return withRequestBudget(timeoutMs, init.signal, async (signal) => {
    signal.throwIfAborted();
    remainingHookTimeMs(1);
    const response = await fetch(`${server}${endpoint}`, {
      ...init,
      redirect: 'error',
      signal,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        // Say which client this is on every call. The server never requires it —
        // an older CLI has to keep working — but a version mix that is visible in
        // the logs is one nobody has to reconstruct from a bug report.
        ...clientHeaders(),
        // This runtime adopts a rotated run's successor (`onSessionRun`), so it
        // asks to be told about a rotation with the 404 that names it. Without
        // the header the server answers a rotated run's call for the successor,
        // which is what keeps a runtime pinned before rotations to one run.
        'x-stma-run-rotation': 'adopt',
        ...init.headers,
      },
    });
    const data = (await response.json().catch((error) => {
      signal.throwIfAborted();
      if (error instanceof HookDeadlineExceeded) throw error;
      return {};
    })) as T & { error?: string };
    if (!response.ok) {
      // Carry the status so callers can tell a request that will never succeed
      // from one worth retrying later, and the body, which for a rotated run names
      // the run that replaced it.
      const failure = Object.assign(new Error(data.error ?? `HTTP ${response.status}`), {
        status: response.status,
        body: data as unknown,
      });
      throw failure;
    }
    return data;
  });
}

/**
 * A 404 from a STMA server is ambiguous in exactly one expensive way: the
 * endpoint may not exist *yet*. The npm packages and the servers people run
 * themselves move on their own schedules, so a new CLI talking to last
 * quarter's self-hosted instance is normal, and "HTTP 404" sends somebody
 * looking for a bug that is really a version gap. Ask /health — it names the
 * build — and say so. Best-effort and short: this runs on the way to an error
 * that is being printed anyway.
 */
async function skewNote(server: string): Promise<string> {
  try {
    const res = await fetch(`${server}/health`, { signal: AbortSignal.timeout(2_000) });
    const health = (await res.json()) as { version?: string };
    if (!health.version || health.version === VERSION) return '';
    return `\n  The server reports version ${health.version}; this CLI is ${VERSION}. If that endpoint is newer than the server, upgrade it (npm i -g @matteai/stma-server) or use a CLI of the same version.`;
  } catch {
    return '';
  }
}

async function request<T>(config: LocalConfig, endpoint: string, init: RequestInit = {}): Promise<T> {
  try {
    return await apiRequest<T>(config, endpoint, init);
  } catch (error) {
    return requestFailed(config, error);
  }
}

/** A manual command's request that failed, said in the terminal; the command ends there. */
async function requestFailed(config: LocalConfig, error: unknown): Promise<never> {
  const server = (process.env.STMA_URL ?? config.server ?? 'http://localhost:3000').replace(/\/$/, '');
  const status = (error as { status?: number }).status;
  const note = status === 404 ? await skewNote(server) : '';
  fail(`Request to ${server} failed: ${error instanceof Error ? error.message : String(error)}${note}`);
}

/**
 * A manual run command (`stma run heartbeat`, `finish`, the `exec` wrapper) on
 * a run a controlled rotation may have closed. Every request says it adopts a
 * rotation (`apiRequest`), so the server answers such a run with the 404 that
 * names its successor rather than answering for the successor itself; a
 * command that did not adopt it then exited on that 404, the wrapper from
 * inside its heartbeat timer with the agent still running. Here the successor
 * is taken the way the hook takes it: the checkout's current run moves to it
 * when it was the closed one, and the call is asked again about it. Bounded,
 * because the server already names the newest run of the chain. `init` is a
 * function where the run is named in the body rather than the address (the
 * environment preflight), so the second ask names the successor there too.
 */
async function requestOnRun<T>(
  config: LocalConfig,
  runId: string,
  endpoint: (runId: string) => string,
  init: RequestInit | ((runId: string) => RequestInit),
): Promise<{ value: T; runId: string }> {
  let current = runId;
  for (let attempt = 0; ; attempt++) {
    try {
      const body = typeof init === 'function' ? init(current) : init;
      return { value: await apiRequest<T>(config, endpoint(current), body), runId: current };
    } catch (error) {
      const next = rotatedTo(error);
      if (!next || next === current || attempt >= 2) return requestFailed(config, error);
      const from = current;
      // The claims the checkout declared stay: the rotation moved that ground
      // to the successor, so the next heartbeat restates it on the right run.
      updateConfig((latest) => (latest.currentRunId === from ? { ...latest, currentRunId: next } : latest));
      console.log(`Run ${from} was closed by a controlled rotation when this agent took work on another contract; continuing with run ${next}.`);
      current = next;
    }
  }
}

function printConflicts(conflicts: Array<Record<string, any>>): void {
  if (conflicts.length === 0) {
    console.log('Conflict radar: clear');
    return;
  }
  console.log(`Conflict radar: ${conflicts.length} overlap(s)`);
  for (const conflict of conflicts) {
    console.log(
      `  ${String(conflict.severity).toUpperCase()} ${conflict.current.resourceType}:${conflict.current.resourceKey}` +
        ` overlaps ${conflict.existing.agentName} (${conflict.existing.owner}, ${conflict.existing.taskKey ?? 'no task'})`,
    );
  }
}

async function register(flags: Flags): Promise<void> {
  const config = loadConfig();
  const name = required(flags, 'name');
  const clientType = one(flags, 'client') ?? 'generic';
  const rawDevice = `${os.hostname()}\0${os.userInfo().username}\0${process.platform}`;
  const deviceFingerprint = sha256(rawDevice);
  const result = await request<any>(config, '/api/agent/installations/register', {
    method: 'POST',
    body: JSON.stringify({
      name,
      clientType,
      clientVersion: one(flags, 'version'),
      deviceFingerprint,
      capabilities: all(flags, 'capability'),
      role: one(flags, 'role'),
    }),
  });
  const connected = await connection(config);
  updateConfig((latest) => ({
    ...latest,
    server: connected.server,
    installationId: result.installation.id,
    agentName: name,
    clientType,
  }));
  console.log(`Registered ${name} (${clientType}) as ${result.installation.id}`);
}

export function manualStartIdentity(
  existing: ManualStartEnvelope | undefined,
  requestBase: Record<string, unknown>,
  requestedId?: string,
): { requestId: string; requestHash: string; replayed: boolean } {
  const requestHash = sha256(JSON.stringify(requestBase));
  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new Error(
        'A previous manual run start may have reached the server with different arguments. Retry it unchanged or pass --discard-pending=true only after verifying that creating a new logical run is intended.',
      );
    }
    if (requestedId && requestedId !== existing.requestId) {
      throw new Error(
        `Pending run start uses request ${existing.requestId}; a different --request-id could duplicate it.`,
      );
    }
    return { requestId: existing.requestId, requestHash, replayed: true };
  }
  const requestId = requestedId ?? randomUUID();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
    throw new Error('--request-id must be a UUID.');
  }
  return { requestId, requestHash, replayed: false };
}

async function startRun(flags: Flags): Promise<any> {
  const config = loadConfig();
  const installationId = one(flags, 'agent') ?? config.installationId;
  if (!installationId) fail('Register an agent first or pass --agent.');
  const team = required(flags, 'team');
  const project = one(flags, 'project');
  const git = gitContext();
  const claims = all(flags, 'scope').map(parseClaim);
  const requestBase = {
    installationId,
    team,
    project,
    taskKey: one(flags, 'task'),
    intent: one(flags, 'intent'),
    repo: one(flags, 'repo') ?? project ?? git.repo,
    repositoryIdentity: git.repositoryIdentity,
    branch: one(flags, 'branch') ?? git.branch,
    worktree: one(flags, 'worktree') ?? git.worktree,
    baseSha: git.baseSha,
    headSha: git.headSha,
    claims,
    attemptGroup: one(flags, 'attempt-group'),
  };
  let envelope!: ManualStartEnvelope;
  const persistedConfig = updateConfig((latest) => {
    const pendingStarts = { ...(latest.pendingStarts ?? {}) };
    if (one(flags, 'discard-pending') === 'true') delete pendingStarts[installationId];
    const identity = manualStartIdentity(
      pendingStarts[installationId],
      requestBase,
      one(flags, 'request-id'),
    );
    envelope =
      pendingStarts[installationId] ??
      {
        requestId: identity.requestId,
        requestHash: identity.requestHash,
        request: {
          ...requestBase,
          requestId: identity.requestId,
          checkpoint: gitCheckpoint(identity.requestId, 'start', git),
        },
        createdAt: new Date().toISOString(),
      };
    pendingStarts[installationId] = envelope;
    return { ...latest, pendingStarts };
  });
  const result = await request<any>(persistedConfig, '/api/agent/runs/start', {
    method: 'POST',
    body: JSON.stringify(envelope.request),
  });
  const knowledge = result.knowledgeContext as Record<string, unknown> | undefined;
  updateConfig((latest) => {
    const pendingStarts = { ...(latest.pendingStarts ?? {}) };
    if (pendingStarts[installationId]?.requestId === envelope.requestId) {
      delete pendingStarts[installationId];
    }
    return {
      ...latest,
      pendingStarts: Object.keys(pendingStarts).length > 0 ? pendingStarts : undefined,
      currentRunId: result.run.id,
      currentTeam: team,
      currentProject: project,
      currentClaims: claims,
    };
  });
  console.log(`Run started: ${result.run.id}`);
  printConflicts(result.conflicts ?? []);
  if (result.policy) {
    console.log(`Effective policy: ${result.policy.hash} (${result.policy.sources.length} source(s))`);
  }
  if (typeof knowledge?.context === 'string') {
    console.log(`Knowledge Hub context (reference, not execution authority):\n${knowledge.context}`);
  }
  if (typeof knowledge?.reportHint === 'string') console.log(knowledge.reportHint);
  return result;
}

async function reportKnowledgeReceipt(flags: Flags): Promise<void> {
  const config = loadConfig();
  const contextId = required(flags, 'context');
  const manifestHash = required(flags, 'manifest');
  const result = await request<any>(
    config,
    `/api/agent/knowledge/contexts/${encodeURIComponent(contextId)}/receipt`,
    {
      method: 'POST',
      body: JSON.stringify({ manifestHash }),
    },
  );
  console.log(
    `Knowledge context ${contextId} reported by this client: ${result.matches ? 'exact manifest match' : 'manifest mismatch'}.`,
  );
  console.log('This is client-provenance delivery evidence, not compliance or execution proof.');
}

async function heartbeat(flags: Flags): Promise<void> {
  await beat(flags);
}

/** One heartbeat on the run, and the run it was answered for: the successor when a rotation closed it. */
async function beat(flags: Flags): Promise<string> {
  const config = loadConfig();
  const runId = one(flags, 'run') ?? config.currentRunId;
  if (!runId) fail('No current run. Pass --run or start one first.');
  const actualClaims: WorkClaim[] = dirtyFiles().map((file) => ({
    resourceType: 'path',
    resourceKey: file,
    access: 'write',
  }));
  const claims = [...(config.currentClaims ?? []), ...actualClaims].filter(
    (claim, index, list) =>
      list.findIndex(
        (other) =>
          other.resourceType === claim.resourceType &&
          other.resourceKey === claim.resourceKey &&
          other.access === claim.access,
      ) === index,
  );
  const { value: result, runId: answered } = await requestOnRun<any>(config, runId, (id) => `/api/agent/runs/${id}/heartbeat`, {
    method: 'POST',
    body: JSON.stringify({
      status: one(flags, 'status'),
      claims,
      usage: quotaFlags(flags),
      checkpoint: gitCheckpoint(randomUUID(), 'delivery', gitContext()),
    }),
  });
  console.log(`Heartbeat: ${result.status}`);
  printConflicts(result.conflicts ?? []);
  printQuota(result);
  return answered;
}

/**
 * The vendor allowance as seen from inside a lifecycle hook.
 *
 * Two sources, both of them the client's own word. A client that puts usage in
 * its hook payload is read directly; everything else can export STMA_USED_PCT
 * (a wrapper script, a shell function, the client's own settings). Nothing is
 * inferred: a guessed percentage that triggers a handoff is worse than no
 * percentage at all.
 */
export function hookQuota(
  payload: Record<string, unknown>,
  environment: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> | undefined {
  const fromPayload = payload.usage ?? payload.quota;
  if (fromPayload && typeof fromPayload === 'object') {
    const u = fromPayload as Record<string, unknown>;
    const pct = Number(u.usedPct ?? u.used_pct ?? u.percent_used);
    if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
      const rawSource = u.source ?? u.quotaSource ?? u.quota_source;
      const source = rawSource === 'measured' || rawSource === 'estimate' ? rawSource : 'estimate';
      return {
        usedPct: pct,
        resetsAt:
          typeof (u.resetsAt ?? u.resets_at) === 'string' ? (u.resetsAt ?? u.resets_at) : undefined,
        label: typeof u.label === 'string' ? u.label : undefined,
        source,
      };
    }
  }
  const env = Number(environment.STMA_USED_PCT);
  if (!Number.isFinite(env) || env < 0 || env > 100) return undefined;
  const source =
    environment.STMA_QUOTA_SOURCE === 'measured' || environment.STMA_QUOTA_SOURCE === 'estimate'
      ? environment.STMA_QUOTA_SOURCE
      : 'estimate';
  return {
    usedPct: env,
    resetsAt: environment.STMA_QUOTA_RESETS_AT || undefined,
    label: environment.STMA_QUOTA_LABEL || undefined,
    source,
  };
}

/**
 * The vendor allowance, if this invocation was told about it. Only the client
 * knows the number, so the CLI's job is to carry it, not to guess it — a hook
 * or a wrapper script passes --used-pct, and everything downstream follows.
 */
export function quotaFlags(flags: Flags): Record<string, unknown> | undefined {
  const raw = one(flags, 'used-pct');
  if (raw === undefined) return undefined;
  const usedPct = Number(raw);
  if (!Number.isFinite(usedPct) || usedPct < 0 || usedPct > 100) {
    fail('--used-pct must be a number between 0 and 100.');
  }
  const rawSource = one(flags, 'quota-source') ?? 'estimate';
  if (rawSource !== 'measured' && rawSource !== 'estimate') {
    fail('--quota-source must be measured or estimate.');
  }
  return {
    usedPct,
    resetsAt: one(flags, 'resets-at'),
    label: one(flags, 'quota-label'),
    source: rawSource,
  };
}

/** Say it in the terminal too — a warning only the agent can read is half a warning. */
function printQuota(result: any): void {
  const quota = result?.quota;
  if (!quota || quota.state === 'ok') return;
  console.log(
    `${quota.state === 'critical' ? 'QUOTA CRITICAL' : 'Quota warning'}: ${quota.usedPct}% used${quota.label ? ` (${quota.label})` : ''}`,
  );
  if (quota.advice) console.log(`  ${quota.advice}`);
}

async function finish(flags: Flags): Promise<void> {
  const config = loadConfig();
  const runId = one(flags, 'run') ?? config.currentRunId;
  if (!runId) fail('No current run. Pass --run or start one first.');
  const { value: result, runId: finished } = await requestOnRun<any>(config, runId, (id) => `/api/agent/runs/${id}/finish`, {
    method: 'POST',
    body: JSON.stringify({
      status: one(flags, 'status') ?? 'completed',
      detail: one(flags, 'detail'),
      checkpoint: gitCheckpoint(randomUUID(), 'delivery', gitContext()),
    }),
  });
  // The run this checkout tracked is done, whether it was the one named or
  // the successor a rotation moved it to on the way.
  updateConfig((latest) =>
    latest.currentRunId === runId || latest.currentRunId === finished
      ? { ...latest, currentRunId: undefined, currentClaims: undefined }
      : latest,
  );
  console.log(`Run ${result.runId}: ${result.status}`);
}

async function listRuns(flags: Flags): Promise<void> {
  const config = loadConfig();
  const team = one(flags, 'team');
  const result = await request<any>(config, `/api/agent/runs/active${team ? `?team=${encodeURIComponent(team)}` : ''}`);
  if (result.runs.length === 0) return console.log('No active runs.');
  for (const run of result.runs) {
    console.log(
      `${run.id}  ${run.owner}/${run.installation.name}  ${run.team}/${run.project ?? '—'}  ` +
        `${run.taskKey ?? 'no-task'}  ${run.status}  ${run.branch ?? '—'}`,
    );
  }
}

async function publishPolicy(flags: Flags): Promise<void> {
  const config = loadConfig();
  const file = one(flags, 'file') ?? path.join(stmaDir, 'policy.json');
  if (!existsSync(file)) fail(`Policy file not found: ${file}`);
  const document = JSON.parse(readFileSync(file, 'utf8')) as PolicyDocument;
  const result = await request<any>(config, '/api/control/policies', {
    method: 'POST',
    body: JSON.stringify({
      team: required(flags, 'team'),
      project: one(flags, 'project'),
      document,
    }),
  });
  console.log(`Published policy v${result.policy.version}: ${result.policy.hash}`);
}

async function pullPolicy(flags: Flags): Promise<void> {
  const config = loadConfig();
  const team = required(flags, 'team');
  const project = one(flags, 'project');
  const query = new URLSearchParams({ team, ...(project ? { project } : {}) });
  const result = await request<any>(config, `/api/agent/policies/effective?${query}`);
  console.log(JSON.stringify(result, null, 2));
  if (one(flags, 'apply') === 'true') {
    const reportedHash = applyPolicy(cwd, result.document, result.hash, config.clientType);
    console.log(`Applied policy for ${config.clientType ?? 'generic'} and wrote .stma/effective-policy.json`);
    if (config.currentRunId) {
      // The current run may have been rotated by the wrapped agent taking work
      // on another contract: the receipt goes on the successor, the run the
      // checkout now works in, and the command does not end on the 404 that
      // names it.
      await requestOnRun(config, config.currentRunId, (id) => `/api/agent/runs/${id}/policy-receipt`, {
        method: 'POST',
        body: JSON.stringify({ expectedHash: result.hash, reportedHash }),
      });
    }
  }
}

function scanOptions(flags: Flags): ScanOptions | undefined {
  if (!flags.has('scan') && !flags.has('scanner-key')) return;
  const file = one(flags, 'scan');
  const scannerKey = one(flags, 'scanner-key');
  if (!file || file === 'true' || !scannerKey || !/^[A-Za-z0-9_-]{59}$/.test(scannerKey) ||
      all(flags, 'scan').length !== 1 || all(flags, 'scanner-key').length !== 1)
    fail('Supply --scan RELATIVE_FILE and --scanner-key PUBLIC_KEY together. Pin the trusted scanner key outside the project.');
  return { file, scannerKey };
}

function skillInventory(flags: Flags) {
  const report = collectSkills(cwd, scanOptions(flags), true);
  console.log(JSON.stringify({ coverage: report.partial ? 'partial' : 'complete',
    skills: report.entries.map(({ directory, introducedAt, item }) => ({
      directory, introducedAt: introducedAt ?? 'unknown', version: item.version ?? 'unknown', key: item.key,
      hash: item.hash, ...item.skill,
    })) }, null, 2));
  if (report.partial || report.entries.some(({ item }) => item.skill!.issues.length ||
      !['not_provided', 'verified_clear'].includes(item.skill!.scan))) process.exitCode = 2;
}

async function agentSurface(config: LocalConfig, catalogs: string[] = [], timeoutMs = 10000, scan?: ScanOptions) {
  return collectAgentSurface(cwd, async (method, params) => {
    const response = await apiRequest<{ result?: unknown }>(config, '/mcp', {
      method: 'POST', headers: { accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
    }, timeoutMs);
    return response.result;
  }, catalogs, scan);
}

async function environment(flags: Flags, action: 'baseline' | 'preflight' | 'surface'): Promise<void> {
  const profile = one(flags, 'profile');
  const config = profile ? loadProfileConfig(profile) : loadConfig();
  const catalogs = all(flags, 'catalog');
  const scan = scanOptions(flags);
  if (action === 'surface') {
    const surface = await agentSurface(config, catalogs, 10000, scan);
    console.log(JSON.stringify(surface, null, 2));
    if (surface.coverage !== 'complete') process.exitCode = 2;
    return;
  }
  const runId = one(flags, 'run') ?? config.currentRunId;
  const team = required(flags, 'team');
  const project = required(flags, 'project');
  const snapshot = collectSnapshot();
  if (one(flags, 'surface') === 'true' || catalogs.length || scan) {
    snapshot.agentSurface = await agentSurface(config, catalogs, 10000, scan);
    if (action === 'baseline' && snapshot.agentSurface.coverage !== 'complete') fail('Incomplete surface. Check stma env surface before recording a baseline.');
  }
  const body = (run: string | undefined) => ({ team, project, runId: run, snapshot });
  if (action === 'preflight' && runId) {
    // Named in the body, the run is followed the same way: a check filed on a
    // run a rotation closed would describe a checkout that run no longer holds.
    const { value: result } = await requestOnRun<any>(config, runId, () => '/api/agent/environment/preflight', (run) => ({
      method: 'POST',
      body: JSON.stringify(body(run)),
    }));
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const endpoint =
    action === 'baseline'
      ? '/api/control/environment-baselines'
      : '/api/agent/environment/preflight';
  const result = await request<any>(config, endpoint, { method: 'POST', body: JSON.stringify(body(runId)) });
  console.log(JSON.stringify(result, null, 2));
}

async function execRun(flags: Flags, command: string[]): Promise<void> {
  if (command.length === 0) fail('Pass a command after --, for example: stma run exec ... -- claude');
  const started = await startRun(flags);
  // The wrapped agent may take work on another contract, which rotates this
  // run: the wrapper then goes on with the successor, never the closed run.
  let runId = started.run.id as string;
  let heartbeatBusy = false;
  const timer = setInterval(() => {
    if (heartbeatBusy) return;
    heartbeatBusy = true;
    void beat(new Map([['run', [runId]]]))
      .then((answered) => (runId = answered))
      .finally(() => (heartbeatBusy = false));
  }, 60_000);
  const child = spawn(command[0]!, command.slice(1), { cwd, stdio: 'inherit', env: process.env });
  const code = await new Promise<number>((resolve) => {
    child.on('exit', (value) => resolve(value ?? 1));
    child.on('error', () => resolve(1));
  });
  clearInterval(timer);
  await finish(new Map([['run', [runId]], ['status', [code === 0 ? 'completed' : 'failed']]]));
  process.exitCode = code;
}

function adapterInstall(flags: Flags): void {
  const targetValue = required(flags, 'target');
  if (!ADAPTER_TARGETS.some((value) => value === targetValue)) {
    fail(`--target must be one of: ${ADAPTER_TARGETS.join(', ')}`);
  }
  const target = targetValue as (typeof ADAPTER_TARGETS)[number];
  const apply = one(flags, 'apply') === 'true';
  const local = loadConfig();
  const role = one(flags, 'role') ?? 'generalist';
  const alias = one(flags, 'connection');
  const reference = alias ? { client: target, alias } : undefined;
  const saved = reference && apply ? savedConnection(reference) : undefined;
  if (!['generalist', 'implementer', 'reviewer', 'tester', 'planner', 'ops'].includes(role)) {
    fail('--role must be generalist, implementer, reviewer, tester, planner, or ops.');
  }
  const adapter: AdapterConfig = {
    schemaVersion: 2,
    target,
    team: required(flags, 'team'),
    project: one(flags, 'project'),
    agentName: one(flags, 'name') ?? `${os.userInfo().username}-${target}`,
    role: role as ProfileAdapterConfig['role'],
    defaultTask: one(flags, 'task'),
    defaultIntent: one(flags, 'intent'),
    applyPolicy: one(flags, 'policy') !== 'false',
    preflight: one(flags, 'preflight') !== 'false',
    writeGuard: one(flags, 'write-guard') === 'true',
  };
  adapter.profileId = normalizeProfileId(one(flags, 'profile') ?? defaultProfileId(adapter));
  // Preflight profile routing before creating local runtime/ignore metadata.
  installAdapter({ root: cwd, config: adapter, command: 'stma', apply: false, replace: one(flags, 'replace') === 'true' });
  const pinnedCommand = one(flags, 'pin-runtime') === 'true' && apply ? prepareNativeRuntime(cwd, fileURLToPath(import.meta.url), target) : undefined;
  if (apply) migrateLegacyProfile(cwd);
  const result = installAdapter({
    root: cwd,
    config: adapter,
    command: one(flags, 'command') ?? pinnedCommand ?? 'stma',
    apply,
    replace: one(flags, 'replace') === 'true',
  });

  if (!apply) {
    console.log(`Dry run for ${target}. Nothing was written.`);
    console.log(`Profile: ${result.profileId}`);
    console.log(`Hook file: ${result.hookPath}`);
    console.log(JSON.stringify(result.hooks, null, 2));
    console.log('Run again with --apply after reviewing the hook command.');
    return;
  }

  updateProfileConfig(result.profileId, (current) => ({
    ...current,
    server: saved?.server ?? (process.env.STMA_URL ?? current.server ?? local.server ?? 'http://localhost:3000').replace(/\/$/, ''),
    ...(reference ? { connection: reference } : {}),
    agentName: adapter.agentName,
    clientType: target,
  }));
  console.log(`Wrote ${target} lifecycle hook definitions at ${result.hookPath}`);
  console.log(`Profile: ${result.profileId}`);
  console.log(`Adapter ownership config: ${result.adapterPath}`);
  printHookReadiness(target, installedHookCount(cwd, result.config), expectedAdapterHookCount(target, result.config.writeGuard));
}

/** One visible, project-scoped OAuth approval, then local hooks. No client config scraping. */
async function adapterActivate(flags: Flags): Promise<void> {
  const target = required(flags, 'target');
  if (target !== 'claude-code' && target !== 'codex') fail('OAuth local activation supports Claude Code and Codex.');
  const team = required(flags, 'team');
  const project = required(flags, 'project');
  const server = required(flags, 'server').replace(/\/+$/, '');
  const name = one(flags, 'name') ?? `${os.userInfo().username}-${target}-local`;
  const adapter: AdapterConfig = {
    schemaVersion: 2, target, team, project, agentName: name, role: 'generalist',
    applyPolicy: false, preflight: true, writeGuard: true,
  };
  adapter.profileId = defaultProfileId(adapter);
  if (loadAdapterProfile(cwd, adapter.profileId)) {
    fail(`Profile ${adapter.profileId} already exists. Use adapter status/doctor; activation will not mint a second credential.`);
  }
  // Fail before browser consent if this checkout cannot accept the hooks or the
  // pinned runtime; a refusal after approval would mint a credential only to revoke it.
  installAdapter({ root: cwd, config: adapter, command: 'stma', apply: false });
  checkNativeRuntime(cwd, fileURLToPath(import.meta.url));
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    fail('Open a regular interactive terminal to approve local adapter activation. Nothing was installed.');
  }
  const credentialId = normalizeProfileId(`${adapter.profileId}-${sha256(cwd).slice(0, 8)}`);
  console.log(`Local activation: ${target} in ${cwd}`);
  console.log(`Requested STMA access: ${team} / ${project} at ${server}`);
  console.log('STMA will add ignored project-local lifecycle hooks and a private OAuth credential for this adapter.');
  console.log('The browser will ask you to approve the exact project. This does not change the client MCP entry.');
  console.log('Supported native file tools can be blocked on conflict/offline; shell/OS writes are not a complete guard.');
  console.log('Press Enter to open the STMA approval page, or Ctrl+C to stop.');
  await new Promise<void>((resolve) => process.stdin.once('data', () => resolve()));
  const approved = await authorizeLocalAdapter({ server, id: credentialId, target,
    expectedTeam: team, expectedProject: project });
  // Browser consent is authoritative for the visible installation identity.
  adapter.agentName = approved.identity.credential.installationName;
  let result: ReturnType<typeof installAdapter> | undefined;
  try {
    const pinnedCommand = prepareNativeRuntime(cwd, fileURLToPath(import.meta.url), target);
    result = installAdapter({ root: cwd, config: adapter, command: pinnedCommand, apply: true });
    updateProfileConfig(result.profileId, (current) => ({ ...current, server: approved.server,
      connection: { client: 'oauth-local', alias: credentialId }, agentName: adapter.agentName, clientType: target,
      installationId: approved.identity.credential.installationId }));
  } catch (error) {
    if (result) {
      try { uninstallAdapter({ root: cwd, profileId: result.profileId, apply: true }); } catch { /* report cleanup separately */ }
    }
    const revoked = await revokeLocalAdapterCredential(credentialId);
    throw new Error(`Local hook installation failed: ${requestError(error)}. New credential cleanup: ${revoked ? 'revoked' : 'unconfirmed; revoke it in STMA Agent connections'}.`);
  }
  if (!result) throw new Error('Local adapter installation did not complete.');
  console.log(`Local coordination configuration recorded for ${team} / ${project}.`);
  console.log(`Installation: ${approved.identity.credential.installationName} on ${approved.identity.credential.device} (${approved.identity.credential.installationId})`);
  // The pairing chosen on the consent screen. A server that predates pairing
  // sends no such field, and saying "not paired" to it would describe a choice
  // nobody was offered.
  if ('companion' in approved.identity.credential) {
    const companion = approved.identity.credential.companion as { agent?: string; device?: string | null } | null;
    console.log(companion?.agent
      ? `Listens for: ${companion.agent}${companion.device ? ` on ${companion.device}` : ''}. This hook announces work assigned to that agent; it cannot accept it.`
      : 'Not paired with an agent: this hook is not told about work assigned to the agent in this checkout. Pair it in STMA under Agent connections → Listens for.');
  }
  console.log(`Hook file: ${result.hookPath}`);
  printHookReadiness(target, installedHookCount(cwd, result.config), expectedAdapterHookCount(target, result.config.writeGuard));
}

// #region acceptance:devices
// Spawning the client's own CLI, and the one command a person runs per checkout.
/** Run only the installed Claude CLI, never a shim shipped in the checkout. */
function claudeCli(args: string[]): { status: number | null; output: string } {
  const options = { cwd, env: nativeChildEnvironment(), encoding: 'utf8' as const, windowsHide: true, timeout: 60_000, maxBuffer: 128_000 };
  const executable = process.platform === 'win32' ? windowsToolPath('claude', cwd) : trustedExecutable('claude', cwd);
  if (!executable) return { status: null, output: '' };
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(executable)) {
    const shim = windowsClaudeShim(executable, args, cwd);
    if (!shim) return { status: null, output: '' };
    const result = spawnSync(shim.executable, shim.args, {
      ...options, env: shim.env, argv0: 'cmd.exe', windowsVerbatimArguments: true,
    });
    return { status: result.error ? null : result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
  }
  const result = spawnSync(executable, args, options);
  return { status: result.error ? null : result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

const terminalCredentialId = (profile: string, checkout: string): string => normalizeProfileId(`${profile}-${sha256(checkout).slice(0, 8)}`);
const terminalNativePath = (target: 'claude-code' | 'codex'): string => target === 'codex' ? codexConfigPath()
  : path.resolve(process.env.CLAUDE_CONFIG_DIR ?? os.homedir(), '.claude.json');

function terminalGitContext(): { root: string; journal: string } | undefined {
  const top = shell('git', ['rev-parse', '--show-toplevel']);
  const gitDirectory = shell('git', ['rev-parse', '--absolute-git-dir']);
  const realpath = process.platform === 'win32' ? realpathSync.native : realpathSync;
  if (!top || !gitDirectory || realpath(top) !== realpath(cwd)) return undefined;
  return { root: realpath(cwd), journal: setupJournalPath(realpath(gitDirectory)) };
}

function terminalNativeBearer(setup: TerminalSetup): string | null | undefined {
  const { target, alias, server, bearerDigest } = setup.record;
  if (!bearerDigest) return undefined;
  const source = setupFile(setup.nativeFile)?.toString('utf8');
  if (!source) return undefined;
  const candidate = target === 'codex'
    ? codexEntryBearer(source, alias, `${server}/mcp`)
    : claudeEntryBearer(source, setup.root, alias, `${server}/mcp`, cwd);
  return candidate && setupDigest(candidate) !== bearerDigest ? null : candidate;
}

export { claudeEntryBearer } from './claudeConfig.js';

export async function rollbackTerminalSetup(setup: TerminalSetup, inMemoryToken?: string, runClaude = claudeCli): Promise<boolean> {
  const { alias, installation, profile, stage, server, target } = setup.record;
  let nativeBearer: string | null | undefined;
  const nativeStage = stage === 'MCP registration';
  const credentialTempClean = setup.clearTemporary('credential');
  setup.clearTemporary(target === 'codex' ? 'codex' : 'claude');
  if (nativeStage) {
    try { nativeBearer = terminalNativeBearer(setup); } catch { nativeBearer = null; }
  }
  let token = inMemoryToken ?? nativeBearer;
  if (!token) {
    try {
      if (setup.matches('credential')) {
        const saved = readTerminalCredential(terminalCredentialId(profile, setup.root), server);
        if (setupDigest(saved) === setup.record.bearerDigest) token = saved;
      }
    } catch { /* preserve the unconfirmed credential for a future recovery */ }
  }
  const result = token ? await fetch(`${server}/api/agent-enrollments/self-revoke`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'setup_failed' }),
  }).then((reply) => reply.ok ? 'revoked' : reply.status === 401 ? 'rejected' : 'unconfirmed').catch(() => 'unconfirmed') : 'unconfirmed';
  if (result === 'revoked') console.log('Server credential revocation confirmed.');
  else {
    if (result === 'rejected') console.log('The server no longer accepts this credential.');
    console.log(`Server credential revocation UNCONFIRMED. Check Agent connections${installation ? ` for installation ${installation}` : ''} and revoke this connection if present before creating a new command.`);
  }

  const outcomes: [string, boolean][] = [];
  if (target === 'claude-code' && nativeStage) {
    const remove = (file: string, content: Buffer): boolean => {
      const next = removeClaudeEntry(content.toString('utf8'), setup.root, alias, `${server}/mcp`, setup.record.bearerDigest ?? '', cwd);
      if (next === undefined) return false;
      if (next !== content.toString('utf8')) writeCodexConfig(file, next, content);
      return claudeEntryBearer(setupFile(file)?.toString('utf8') ?? '{}', setup.root, alias, `${server}/mcp`, cwd) === undefined;
    };
    const removed = setup.record.writes.claude ? setup.remove('claude', remove) : setup.withNativeConfigLock(() => {
      const before = setupFile(setup.nativeFile);
      return !before || remove(setup.nativeFile, before);
    });
    outcomes.push(['Claude Code MCP entry', removed]);
  }
  if (target === 'codex' && nativeStage) {
    const removed = setup.remove('codex', (file, content) => {
      const source = content.toString('utf8');
      const bearer = codexEntryBearer(source, alias, `${server}/mcp`);
      if (bearer === undefined) return true;
      if (!bearer || setupDigest(bearer) !== setup.record.bearerDigest) return false;
      const next = removeCodexEntry(source, alias);
      if (hasCodexEntry(next, alias)) return false;
      writeCodexConfig(file, next, content);
      return true;
    });
    outcomes.push(['Codex MCP entry', removed]);
  }
  if (setup.record.writes.hooks) {
    const removed = setup.remove('hooks', (file, content) => {
      const current = JSON.parse(content.toString('utf8'));
      const owned = ownedAdapterHooks(current, profile);
      if (!Object.keys(owned).length) return true;
      if (setupDigest(JSON.stringify(owned)) !== setup.record.hookDigest || !setupFile(file)?.equals(content)) return false;
      atomicWriteJson(file, removeAdapterHooks(target, current, profile));
      return true;
    });
    outcomes.push(['hook definitions', removed]);
  }
  for (const resource of ['state', 'profile', 'credential', 'runtime'] as const) {
    if (!setup.record.writes[resource]) continue;
    // A changed hook/state may belong to a now-running client. Keep the
    // dependencies until the operator can review the surviving profile.
    if (resource === 'runtime' && adapterProfileIds(setup.root).length) {
      console.log('Preserved the pinned runtime because another local adapter profile may use it.');
      continue;
    }
    const safe = resource === 'credential'
      ? credentialTempClean && (result !== 'unconfirmed' || !existsSync(setup.credentialFile))
      : outcomes.every(([item, clean]) => item === 'credential' || clean);
    outcomes.push([resource, safe && setup.remove(resource)]);
  }
  for (const [item, clean] of outcomes) console.log(`Cleanup ${item} ${clean ? 'complete' : 'UNCONFIRMED; preserved for review'}`);
  if (setup.record.completed >= 3) console.log('Git local excludes, empty directories and any tightened runtime permissions may remain.');
  if (outcomes.some(([, clean]) => !clean)) return false;
  setup.finish();
  return true;
}

async function recoverTerminalSetup(context: { root: string; journal: string }): Promise<void> {
  const release = acquireFileLock(`${context.journal}.recovery`, 0);
  if (!release) throw new Error('Terminal setup recovery is already running for this checkout.');
  try {
    const record = readSetupRecord(context.journal);
    if (!record) {
      console.log('No interrupted terminal setup recorded in this checkout. Review any earlier attempt in Agent connections.');
      return;
    }
    if (setupProcessRunning(record.pid)) throw new Error('Terminal setup is still running. Let it finish before recovering.');
    const nativeFile = terminalNativePath(record.target);
    const credentialFile = credentialPath(terminalCredentialId(record.profile, context.root));
    if (record.checkout !== setupDigest(context.root) || record.nativeConfig !== setupDigest(nativeFile) || record.credentialPath !== setupDigest(credentialFile)) {
      throw new Error('Recovery needs the original checkout and native client configuration profile. Nothing was removed.');
    }
    const setup = new TerminalSetup(context.journal, record, context.root, credentialFile, nativeFile);
    console.log(`Interrupted ${record.target} setup for ${record.alias}; last recorded stage ${record.stage}.`);
    console.log(`Completed stages ${SETUP_STAGES.slice(0, record.completed).join(', ') || 'none'}.`);
    const clean = await rollbackTerminalSetup(setup);
    if (!clean) throw new Error('Some local cleanup remains UNCONFIRMED. Keep the setup record and review the named checkout and entry before retrying.');
    console.log('Local recovery complete. Use a fresh project-only command from Agent connections when ready to retry.');
  } finally { release(); }
}

/**
 * One command, run by a person in a terminal inside the checkout: redeem a
 * short-lived code from Agent connections, add the MCP entry for this checkout,
 * install the local hooks, and give both the same installation.
 *
 * The code is never handed to a model. The 2026-09-07 attempt that asked the
 * agent to redeem it was refused, correctly: a model sending a secret to an
 * address from a prompt and writing a persistent credential is what an
 * injection looks like. Here the human is the actor and the CLI is first-party.
 */
/**
 * The entries `claude mcp list` prints, as name and URL. A plugin's server is
 * listed as `plugin:<plugin>:<server>`, so a name may hold colons; it never
 * holds a colon followed by a space, which is what ends it. The pattern before
 * 2026-12-01 stopped at the first colon and never saw a plugin's entry, measured
 * with Claude Code 2.1.326: `plugin:stma:stma: https://stma.ai/mcp (HTTP)`.
 */
export function listedMcpEntries(output: string): Array<{ name: string; url: string }> {
  const entries: Array<{ name: string; url: string }> = [];
  for (const line of output.split(/\r?\n/)) {
    const entry = /^(\S+?):\s+(https?:\/\/\S+\/mcp)\b/.exec(line.trim());
    if (entry) entries.push({ name: entry[1]!, url: entry[2]! });
  }
  return entries;
}

export function connectRepositoryProblem(origin: string | undefined, repositoryBound?: boolean): string | undefined {
  if (!origin) return 'This checkout has no usable origin remote. Add the actual credential-free repository origin before connecting; no code was consumed. Do not invent a remote to bypass the write guard.';
  if (repositoryBound === false) return 'This project has no bound repository. Ask its owner to open the existing project in Projects and choose Set Git origin with the actual repository remote. Then create a fresh connect command. No code was consumed.';
  return undefined;
}

async function connectCheckout(code: string | undefined, flags: Flags): Promise<void> {
  const context = terminalGitContext();
  if (!context) fail('Run this at the root of the Git checkout the agent works in.');
  if (one(flags, 'recover') === 'true') {
    if (code || flags.size !== 1) fail('Use stma connect --recover without an enrollment code.');
    try { return await recoverTerminalSetup(context); } catch (error) { fail(requestError(error)); }
  }
  if (!code || !/^stma_enroll_[a-f0-9]{40}$/.test(code)) {
    fail('Usage: stma connect CODE --server HTTPS_ORIGIN   (create the command under Agent connections)');
  }
  try {
    if (readSetupRecord(context.journal)) fail('A terminal setup is already recorded for this checkout. Run stma connect --recover before using a new code.');
  } catch (error) { fail(requestError(error)); }
  let server: string;
  try {
    server = setupOrigin(required(flags, 'server'));
  } catch { fail('--server must be a plain https origin such as https://stma.ai'); }

  const originIdentity = gitContext().repositoryIdentity;
  const originProblem = connectRepositoryProblem(originIdentity);
  if (originProblem) fail(originProblem);
  const preview = await fetch(`${server}/api/agent-enrollments/preview`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/json', ...clientHeaders() }, body: JSON.stringify({ code }),
  }).catch(() => undefined);
  if (!preview) fail(`Could not reach ${server}. Nothing was connected.`);
  if (preview.status === 404) fail('This code is invalid, expired, already used or revoked. Create a new command under Agent connections.');
  if (!preview.ok) fail(`${server} answered HTTP ${preview.status}${[405, 501].includes(preview.status) ? '; it may predate stma connect' : ''}. Nothing was connected.`);
  const offer = await preview.json() as { agent: string; device: string; clientType: string; scope: string; owner: string | null;
    team: { slug: string; name: string } | null; project: { slug: string; name: string; repositoryBound?: boolean } | null; endpoint: string };
  if (offer.clientType !== 'claude-code' && offer.clientType !== 'codex') fail('This code was created for another client. stma connect supports Claude Code and Codex.');
  const repositoryProblem = connectRepositoryProblem(originIdentity, offer.project?.repositoryBound);
  if (repositoryProblem) fail(repositoryProblem);
  const target: 'claude-code' | 'codex' = offer.clientType;
  if (target === 'claude-code' && claudeCli(['--version']).status !== 0) {
    fail('Claude Code was not found on PATH. Install it, or use the OAuth path on Agent connections. Nothing was connected.');
  }
  if (offer.scope !== 'project' || !offer.team || !offer.project) fail('stma connect needs a project-only code: the hooks belong to one checkout.');
  if (offer.endpoint !== `${server}/mcp`) fail('The server describes a different MCP address than --server. Nothing was connected.');

  const folder = path.basename(cwd).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'checkout';
  const alias = `stma-${folder}-${sha256(context.root).slice(0, 4)}`;
  const adapter: AdapterConfig = {
    schemaVersion: 2, target, team: offer.team.slug, project: offer.project.name,
    agentName: offer.agent, role: 'generalist', applyPolicy: false, preflight: true, writeGuard: true,
  };
  adapter.profileId = defaultProfileId(adapter);
  if (loadAdapterProfile(cwd, adapter.profileId)) {
    fail(`This checkout already has local profile ${adapter.profileId}. Run "stma adapter disconnect --profile ${adapter.profileId} --apply" first. Nothing was connected.`);
  }
  const nativeFile = terminalNativePath(target);
  const credentialId = terminalCredentialId(adapter.profileId, context.root);
  const credentialFile = credentialPath(credentialId);
  const existingLocal = loadAdapterProfile(cwd);
  if (existingLocal?.source === 'legacy' && existingLocal.config.target === target) {
    fail('This checkout has a legacy profile for this client. Use adapter repair or adapter disconnect first.');
  }
  const alsoLoaded: string[] = [];
  const pluginLoaded: string[] = [];
  if (target === 'claude-code') {
    if (claudeCli(['mcp', 'get', alias]).status === 0) {
      fail(`Claude Code already has an MCP entry named ${alias} here. Remove it with "claude mcp remove ${alias}" first. Nothing was connected.`);
    }
    // Every entry this checkout would load, at any scope. A second STMA server
    // in one session is a second identity, and an agent given a bare tool name
    // will sometimes pick it (measured 2026-09-19: a user-scope entry for another
    // server). The same server twice is refused; another server is named.
    for (const entry of listedMcpEntries(claudeCli(['mcp', 'list']).output)) {
      if (entry.name === alias) continue;
      if (entry.url.replace(/\/+$/, '') === `${server}/mcp`) {
        // A plugin's server (the STMA plugin, 2026-12-01) is named, not refused:
        // `claude mcp remove` cannot remove it and the plugin is installed for the
        // whole user, so a refusal would close this door in every checkout. It is
        // turned off per project in Claude Code's /mcp, and the line says so.
        if (entry.name.startsWith('plugin:')) {
          pluginLoaded.push(`${entry.name} (${entry.url})`);
          continue;
        }
        fail(`Claude Code already connects to ${server} here as "${entry.name}". A second entry for the same server would give one session two STMA identities. Remove it (claude mcp remove ${entry.name}) or keep using it. Nothing was connected.`);
      }
      // Plenty of unrelated MCP servers answer on /mcp. Only an entry whose name
      // or host says STMA is worth a sentence; the same-endpoint refusal above
      // does not depend on the name.
      let host = '';
      try { host = new URL(entry.url).hostname; } catch { /* not a URL we can judge */ }
      if (!/stma/i.test(entry.name) && !/stma/i.test(host)) continue;
      alsoLoaded.push(`${entry.name} (${entry.url})`);
    }
  } else {
    try { checkCodexEntry(setupFile(nativeFile)?.toString('utf8') ?? '', alias, `${server}/mcp`); }
    catch (error) { fail(`${requestError(error)} Nothing was connected.`); }
  }
  const plan = installAdapter({ root: cwd, config: adapter, command: 'stma', apply: false });
  const existingHooks = setupFile(plan.hookPath);
  if (existingHooks && Object.keys(ownedAdapterHooks(JSON.parse(existingHooks.toString('utf8')), plan.profileId)).length) {
    fail('Hook definitions already use this profile name. Review them before connecting.');
  }
  const profilePaths = adapterProfilePaths(cwd, plan.profileId);
  if (setupFile(credentialFile) || setupFile(profilePaths.statePath)) {
    fail('A local credential or profile state already exists for this connection. Review it before reconnecting.');
  }
  const nativeLocation = checkNativeRuntime(cwd, fileURLToPath(import.meta.url));
  const excludeBefore = setupFile(nativeLocation.ignore);
  const nativeWasAbsent = setupFile(nativeFile) === undefined;

  console.log(`Server     ${server}`);
  console.log(`Workspace  ${offer.team.name} (${offer.team.slug})${offer.owner ? `, as ${offer.owner}` : ''}`);
  console.log(`Project    ${offer.project.name} — project only`);
  console.log(`Agent      ${offer.agent} on ${offer.device}`);
  console.log(`Checkout   ${cwd}`);
  for (const other of alsoLoaded) {
    console.log(`Also loads MCP server ${other}: another STMA connection with its own identity. The hook`);
    console.log('           will name this one; consider removing or scoping the other so the agent cannot mix them.');
  }
  for (const plugin of pluginLoaded) {
    console.log(`Also loads ${plugin}: the STMA plugin's connection to the same server, with its own identity.`);
    console.log('           The hook will name this checkout\'s entry; turn the plugin\'s server off for this project');
    console.log("           in Claude Code's /mcp so one session has one STMA identity.");
  }
  if (target === 'claude-code') {
    console.log(`Will add   Claude Code MCP entry "${alias}" (local scope, this checkout only)`);
    console.log('           ignored project-local hooks and file guard under .stma/ and .claude/');
    console.log('The credential is stored in Claude Code\'s configuration for this checkout and, protected');
    console.log('for your OS user, under ~/.stma. Revoke it any time under Agent connections.');
  } else {
    console.log(`Will add   Codex MCP entry "${alias}" appended to ${nativeFile}`);
    console.log('           (Codex loads it in every checkout: one STMA identity per Codex on this machine)');
    console.log('           ignored project-local hooks and file guard under .stma/ and .codex/');
    console.log('The credential is stored in that Codex config file and, protected for your OS user, under');
    console.log('~/.stma. Revoke it any time under Agent connections.');
  }
  if (one(flags, 'yes') !== 'true') {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      fail('Run this in a regular interactive terminal so you can confirm it. Nothing was connected and the code is unused.');
    }
    const answer = await new Promise<string>((resolve) => {
      process.stdout.write('Connect this checkout? [y/N] ');
      process.stdin.once('data', (data) => resolve(String(data).trim().toLowerCase()));
    });
    process.stdin.pause();
    if (answer !== 'y' && answer !== 'yes') fail('Stopped. Nothing was connected and the code is unused.');
  }

  let setup: TerminalSetup;
  try { setup = TerminalSetup.begin(context.journal, context.root, credentialFile, nativeFile, { target, alias, profile: plan.profileId, server }); }
  catch { fail('Could not start a terminal setup record. Review stma connect --recover. The code was not submitted.'); }
  const begin = (stage: (typeof SETUP_STAGES)[number]) => {
    setup.step(stage);
    writeSync(2, `Setup starting ${stage}.\n`);
  };
  const complete = () => {
    setup.completeStage();
    writeSync(2, `Setup completed ${setup.record.stage}.\n`);
  };
  const run = <T>(stage: (typeof SETUP_STAGES)[number], operation: () => T): T => {
    begin(stage);
    const result = operation();
    complete();
    return result;
  };
  let token: string | undefined;
  try {
    begin('enrollment redemption');
    const redeemed = await fetch(`${server}/api/agent-enrollments/redeem`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { 'content-type': 'application/json', ...clientHeaders() }, body: JSON.stringify({ code, protocolVersion: 2, via: 'terminal' }),
    });
    if (!redeemed.ok) throw new Error('Redemption failed.');
    const receipt = await redeemed.json() as { token?: string; installation?: { id?: string } };
    if (typeof receipt.token !== 'string' || !/^stma_[a-f0-9]{40}$/.test(receipt.token)) throw new Error('Invalid credential.');
    const bearer = token = receipt.token;
    const installationId = receipt.installation?.id;
    if (typeof installationId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(installationId)) throw new Error('Invalid installation ID.');
    setup.record.installation = installationId;
    setup.record.bearerDigest = setupDigest(bearer);
    complete();

    run('credential protection', () => setup.write('credential', setupJson(encodeTerminalCredential(credentialId, server, bearer))));
    const pinned = prepareNativeRuntime(cwd, fileURLToPath(import.meta.url), target, process.platform, {
      run, writeRuntime: (source) => setup.write('runtime', source),
    });
    const hooks = installAdapter({ root: cwd, config: adapter, command: pinned, apply: false }).hooks;
    const hookDigest = setupDigest(JSON.stringify(ownedAdapterHooks(hooks, plan.profileId)));
    const excludeAfter = setupFile(nativeLocation.ignore);
    const beforeText = excludeBefore?.toString('utf8') ?? '';
    const afterText = excludeAfter?.toString('utf8') ?? '';
    const nativeArtifacts: NativeArtifacts = { version: 1, nativeConfig: setupDigest(nativeFile), bearerDigest: setupDigest(bearer), nativeWasAbsent,
      runtimeDigest: setupDigest(readFileSync(fileURLToPath(import.meta.url))), hookWasAbsent: !existingHooks, hookDigest,
      ...(afterText.startsWith(beforeText) && afterText.length > beforeText.length ? { exclude: { file: nativeLocation.ignore,
        beforeDigest: setupDigest(beforeText), afterDigest: setupDigest(afterText), suffix: afterText.slice(beforeText.length) } } : {}) };
    run('profile registration', () => {
      setup.write('profile', setupJson(plan.config));
      setup.write('state', setupJson({ server, connection: { client: 'oauth-local', alias: credentialId }, agentName: adapter.agentName,
        clientType: target, installationId, mcpAlias: alias, nativeArtifacts } satisfies LocalConfig));
    });
    run('hook registration', () => {
      const previous = setupFile(plan.hookPath);
      if (previous ? !existingHooks?.equals(previous) : existingHooks !== undefined) throw new Error('Hook settings changed.');
      setup.record.hookDigest = setupDigest(JSON.stringify(ownedAdapterHooks(hooks, plan.profileId)));
      setup.write('hooks', setupJson(hooks), previous);
    });
    run('MCP registration', () => {
      if (target === 'claude-code') {
        const previous = setupFile(nativeFile);
        const next = appendClaudeEntry(previous?.toString('utf8') ?? '', context.root, alias, `${server}/mcp`, bearer, cwd);
        setup.write('claude', next, previous);
      } else {
        const previous = setupFile(nativeFile);
        const next = appendCodexEntry(previous?.toString('utf8') ?? '', alias, `${server}/mcp`, bearer);
        setup.write('codex', next, previous);
      }
      if (terminalNativeBearer(setup) !== bearer) throw new Error('MCP registration could not be verified.');
    });
    setup.finish();
  } catch {
    console.error(`Setup stopped at ${setup.record.stage}.`);
    const clean = await rollbackTerminalSetup(setup, token).catch(() => false);
    fail(clean ? 'Local cleanup complete. Use a fresh project-only command when ready to retry.' : 'Local cleanup is UNCONFIRMED. Run stma connect --recover from the same checkout and client configuration profile.');
  }
  // The real client binary reads the entry and initializes against the server:
  // that, not this CLI, is what confirms the installation.
  if (target === 'claude-code') claudeCli(['mcp', 'get', alias]);
  // The blocking client calls above outlive the server's keep-alive window, so
  // the first request can land on a socket the server already closed.
  // /api/agent/news is closed (403 setup_pending) until the client's initialize
  // confirmed the credential; /api/agent/identity answers either way and would
  // call an unconfirmed connection confirmed.
  const askInitialization = () => fetch(`${server}/api/agent/news`, { redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${token}`, ...clientHeaders() } }).catch(() => undefined);
  const initialization = (await askInitialization()) ?? (await askInitialization());
  console.log('');
  const client = target === 'codex' ? 'Codex' : 'Claude Code';
  console.log(`Local configuration recorded for ${offer.team.slug} / ${offer.project.name}.`);
  console.log(`MCP entry on disk VERIFIED (${alias}).`);
  console.log(initialization?.ok ? 'STMA accepts this credential for coordination. MCP initialization in the intended session is UNVERIFIED.'
    : `MCP initialization UNVERIFIED. Start ${client} here within 15 minutes so it can load the entry before the pending credential expires.`);
  printHookReadiness(target, installedHookCount(cwd, plan.config), expectedAdapterHookCount(target, plan.config.writeGuard));
  console.log(`Native session identity UNVERIFIED. Run STMA whoami in the intended ${client} session and compare project scope and installation ${setup.record.installation}.`);
  console.log(`To revoke this connection and remove its owned local configuration, run stma adapter disconnect --profile ${plan.profileId} --apply.`);
}
// #endregion acceptance:devices

function readHookPayload(): Record<string, unknown> {
  if (process.stdin.isTTY) return {};
  const raw = readFileSync(0, 'utf8');
  if (!raw.trim()) return {};
  if (raw.length > 1_000_000) throw new Error('Hook input exceeds 1 MB.');
  const value = JSON.parse(raw) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

const HOOK_REQUEST_TIMEOUT_MS = 1_200;
// Leave time for the finish request, session-state fsync and outbox receipt.
const FINISH_RESERVE_MS = HOOK_REQUEST_TIMEOUT_MS + 200;

// A session end may be the last hook for this checkout. A slow outbox write
// can leave less than the request cap. The request is already bounded by the
// remaining invocation time, and an uncertain finish retains its original ID.
export function canStartHookDelivery(event: QueuedHookEvent['event']): boolean {
  return remainingHookMs() > (event === 'finish' ? 0 : HOOK_REQUEST_TIMEOUT_MS);
}

function hookSessionKey(adapter: ProfileAdapterConfig, payload: Record<string, unknown>): string {
  try {
    if (adapter.target === 'claude-code' && payload.hook_event_name === 'SubagentStop' &&
      (typeof payload.agent_id !== 'string' || !payload.agent_id.trim() || payload.agent_id.length > 300)) {
      throw new Error('SubagentStop did not report a valid child agent identity; the parent run was not changed.');
    }
    return `${adapter.profileId}:${adapter.target}:${hookSessionIdentity(payload)}`;
  } catch (error) {
    // A malformed legacy queued payload cannot become the parent on replay.
    // Its immutable input is a permanent local refusal, not a network retry.
    throw Object.assign(error instanceof Error ? error : new Error('Invalid hook session identity.'), { status: 400 });
  }
}

function hookIntent(adapter: ProfileAdapterConfig, payload: Record<string, unknown>): string | undefined {
  for (const key of ['prompt', 'user_prompt', 'message', 'task']) {
    if (typeof payload[key] === 'string' && payload[key]) return payload[key].slice(0, 2_000);
  }
  return adapter.defaultIntent;
}

function requestError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function selectedAdapterProfile(flags: Flags, migrate: boolean): LoadedAdapterProfile {
  const binding = portable.getStore();
  if (binding) return binding.profile;
  const requested = one(flags, 'profile');
  let loaded = loadAdapterProfile(cwd, requested);
  if (loaded?.source === 'legacy' && migrate) {
    const migration = migrateLegacyProfile(cwd);
    loaded = migration.profile ?? loadAdapterProfile(cwd, loaded.id);
  }
  if (loaded) return loaded;
  const ids = adapterProfileIds(cwd);
  if (!requested && ids.length > 1) {
    throw new Error(`Multiple adapter profiles exist; pass --profile (${ids.join(', ')}).`);
  }
  throw new Error(
    requested
      ? `Unknown adapter profile: ${normalizeProfileId(requested)}`
      : 'Run stma adapter install --apply first.',
  );
}

async function ensureAdapterInstallation(
  profile: LoadedAdapterProfile,
  eventId: string,
): Promise<string> {
  const local = loadProfileConfig(profile.id);
  const adapter = profile.config;
  const rawDevice = [
    os.hostname(),
    os.userInfo().username,
    process.platform,
    adapter.target,
    profile.id,
  ].join('\0');
  const result = await apiRequest<any>(local, '/api/agent/installations/register', {
    method: 'POST',
    headers: { 'x-stma-event-id': eventId },
    body: JSON.stringify({
      name: adapter.agentName,
      clientType: adapter.target,
      deviceFingerprint: sha256(rawDevice),
      capabilities: ['native-hooks', 'policy-sync', 'environment-preflight', 'offline-outbox'],
      role: adapter.role,
    }),
  }, HOOK_REQUEST_TIMEOUT_MS);
  const connected = await connection(local);
  updateProfileConfig(profile.id, (current) => ({
    ...current,
    server: connected.server,
    installationId: result.installation.id,
    agentName: adapter.agentName,
    clientType: adapter.target,
  }));
  return result.installation.id as string;
}

function nativeClaims(observed?: ReturnType<typeof gitContext>): WorkClaim[] {
  return dirtyFiles(observed).map((file) => ({
    resourceType: 'path',
    resourceKey: file,
    access: 'write',
  }));
}

export function buildNativeStartRequest(
  adapter: ProfileAdapterConfig,
  eventId: string,
  installationId: string,
  payload: Record<string, unknown>,
  git: {
    repo: string;
    repositoryIdentity?: string;
    branch?: string;
    baseSha?: string;
    headSha?: string;
    worktree?: string;
    worktreeClean?: boolean;
  },
  claims: WorkClaim[],
): Record<string, unknown> {
  return {
    requestId: eventId,
    installationId,
    team: adapter.team,
    project: adapter.project,
    taskKey: adapter.defaultTask,
    intent: hookIntent(adapter, payload),
    repo: git.repositoryIdentity ?? adapter.project ?? git.repo,
    repositoryIdentity: git.repositoryIdentity,
    branch: git.branch,
    worktree: git.worktree,
    baseSha: git.baseSha,
    headSha: git.headSha,
    checkpoint: gitCheckpoint(eventId, 'start', git),
    claims,
  };
}

export function buildNativeHeartbeatRequest(
  payload: Record<string, unknown>,
  observed: WorkClaim[],
  eventId?: string,
  git = gitContext(),
): Record<string, unknown> {
  const usage = hookQuota(payload);
  const testRun = queuedTestRun(payload.testRun);
  const observedUsage = localObservationSchema.safeParse(payload.observation);
  return {
    status: payload.hook_event_name === 'Stop' ? 'waiting' : 'active',
    claimSource: 'observed',
    ...(observed.length > 0 ? { claims: observed } : {}),
    ...(usage ? { usage } : {}),
    ...(payload.testsWatched === true ? { testsWatched: true } : {}),
    ...(testRun ? { testRun } : {}),
    ...(observedUsage.success ? { observation: observedUsage.data } : {}),
    ...(eventId ? { checkpoint: gitCheckpoint(eventId, 'delivery', git) } : {}),
  };
}

/**
 * A test command the agent just ran, as the hook saw it in PostToolUse
 * (`shared/testRuns.ts`). Computed when the event is queued, so the command
 * line itself is never written to the outbox or sent: only the runner's label
 * and an outcome. The outcome comes from an exit code the client put in the
 * tool's response, and is `unknown` when it put none there.
 */
export function observedTestRun(target: string, payload: Record<string, unknown>): TestRunObservation | undefined {
  if (target === 'cursor') return undefined;
  if ((payload.hook_event_name ?? 'PostToolUse') !== 'PostToolUse') return undefined;
  if (!SHELL_TOOLS.has(String(payload.tool_name))) return undefined;
  const raw = (payload.tool_input as Record<string, unknown> | undefined)?.command;
  const command = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.filter((part) => typeof part === 'string').join(' ') : '';
  const runner = testRunnerOf(command);
  return runner ? { runner, outcome: exitOutcome(payload.tool_response) } : undefined;
}

function exitOutcome(response: unknown): TestRunOutcome {
  if (!response || typeof response !== 'object') return 'unknown';
  const fields = response as Record<string, unknown>;
  for (const key of ['exit_code', 'exitCode', 'returncode', 'return_code']) {
    const code = fields[key];
    if (typeof code === 'number' && Number.isInteger(code)) return code === 0 ? 'passed' : 'failed';
  }
  return 'unknown';
}

/** A queued observation read back through the same closed lists the server checks. */
function queuedTestRun(value: unknown): TestRunObservation | undefined {
  const seen = value as Partial<TestRunObservation> | undefined;
  if (!seen || !(TEST_RUNNERS as readonly string[]).includes(String(seen.runner))) return undefined;
  const outcome = seen.outcome === 'passed' || seen.outcome === 'failed' ? seen.outcome : 'unknown';
  return { runner: seen.runner as TestRunObservation['runner'], outcome };
}

/** The work item a session's ended run was linked to, as its finish or its heartbeat's 404 answered it. */
interface CarriedWork {
  workId: string;
  key: string;
  revision: number;
}

const WORK_KEY_SHAPE = /^[A-Z][A-Z0-9]{0,15}-\d{1,12}$/;

/**
 * The `work` block of a finish reply, or of the 404 a heartbeat on an ended run
 * gets, shape-checked: its id goes into the next start and its key into the
 * agent's context. Absent for a run linked to nothing, which is every run a
 * server without Native Work finishes, and for work that no longer takes a run
 * (accepted, cancelled or archived), which the server leaves out.
 */
function carriedWork(reply: unknown): CarriedWork | undefined {
  const work = (reply as { work?: { work_id?: unknown; key?: unknown; pinned_revision?: unknown } } | null)?.work;
  if (!work || typeof work.work_id !== 'string' || !RUN_ID_SHAPE.test(work.work_id)) return undefined;
  if (typeof work.key !== 'string' || !WORK_KEY_SHAPE.test(work.key)) return undefined;
  if (typeof work.pinned_revision !== 'number' || !Number.isSafeInteger(work.pinned_revision) || work.pinned_revision < 1) return undefined;
  return { workId: work.work_id.toLowerCase(), key: work.key, revision: work.pinned_revision };
}

/** The work this session's next run is to carry, read back through the same shape check. */
function storedCarry(local: LocalConfig, sessionKey: string): CarriedWork | undefined {
  const stored = local.adapterRunWork?.[sessionKey];
  return stored ? carriedWork({ work: { work_id: stored.workId, key: stored.key, pinned_revision: stored.revision } }) : undefined;
}

async function startNativeRun(
  profile: LoadedAdapterProfile,
  stored: { file: string; event: QueuedHookEvent },
): Promise<string | undefined> {
  const adapter = profile.config;
  const event = stored.event;
  const sessionKey = hookSessionKey(adapter, event.payload);
  let local = loadProfileConfig(profile.id);
  const current = local.adapterRuns?.[sessionKey];
  // The work the run this one replaces carried, kept on disk since that run was
  // forgotten (`forgetAdapterRun`), so a replay knows it as the first try did.
  const forWork = current ? undefined : storedCarry(local, sessionKey);
  if (current && event.notice) {
    // Adopted first, as every other call adopts: the policy receipt filed here
    // belongs on the run the session goes on in, and the server answers a
    // rotated run with its successor rather than recording on a closed one.
    const done = await onSessionRun(profile.id, sessionKey, current, (runId) => completeNativeSetup(profile, runId, event.id));
    const retained = event.notice.replace(/^STMA native tracking owns run [^\n]*(?:\n|$)/, '');
    return [adapter.target === 'claude-code' ? undefined : nativeRunIdentityNotice(done.runId), retained, done.notice, done.value].filter(Boolean).join('\n') || undefined;
  }
  let request = event.request;
  if (!request) {
    if (current) {
      try {
        // A rotated run is adopted here like on every other call: the session
        // goes on in its successor, and nothing new is started for it.
        const owned = await onSessionRun(profile.id, sessionKey, current, (runId) =>
          apiRequest<any>(local, `/api/agent/runs/${runId}/heartbeat`, { method: 'POST', body: JSON.stringify({ status: 'active' }) }, HOOK_REQUEST_TIMEOUT_MS),
        );
        const environment = await completeNativeSetup(profile, owned.runId, event.id);
        const status = workStatusNotice(profile.id, owned.runId, owned.value?.work_status);
        const contract = contractNotice(profile.id, owned.runId, owned.value?.contract_changed);
        return [owned.notice, claudeContextRecoveryInstalled(cwd, adapter) ? undefined : `STMA native tracking owns run ${owned.runId} for this client session. Reuse this run_id; do not start a second MCP run.`, status, contract, environment].filter(Boolean).join('\n') || undefined;
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
        // A run that ended linked to open work (it went stale while its human
        // was away) is answered with that work, and the run started in its
        // place is started for it.
        forgetAdapterRun(
          profile.id,
          sessionKey,
          sessionRun(profile.id, sessionKey, current),
          carriedWork((error as { body?: unknown }).body),
        );
        return startNativeRun(profile, stored);
      }
    }
    const installationId = await ensureAdapterInstallation(profile, event.id);
    local = loadProfileConfig(profile.id);
    const git = gitContext();
    request = {
      ...buildNativeStartRequest(
        adapter,
        event.id,
        installationId,
        event.payload,
        git,
        nativeClaims(git),
      ),
      // The run that ended (closed by a branch switch, or gone stale) carried
      // this work: its replacement is started for the same work at the same
      // contract revision, so the work keeps a live linked run instead of
      // losing it to an unlinked one.
      ...(forWork ? { workId: forWork.workId, expectedSpecRevision: forWork.revision } : {}),
    };
    event.request = request;
    updateQueuedHookEvent(cwd, profile.id, stored.file, event);
  }
  const startWith = (body: Record<string, unknown>) =>
    apiRequest<any>(local, '/api/agent/runs/start', {
      method: 'POST',
      headers: { 'x-stma-event-id': event.id },
      body: JSON.stringify(body),
    }, HOOK_REQUEST_TIMEOUT_MS);
  let result: any;
  // Read back through a shape check: the key and the reason go into the
  // agent's context, and the file is one any process of this user can edit.
  const persisted = event.workRefused;
  let refused =
    persisted && typeof persisted.key === 'string' && typeof persisted.reason === 'string'
      ? { key: WORK_KEY_SHAPE.test(persisted.key) ? persisted.key : 'the work', reason: oneLine(persisted.reason, 300) }
      : undefined;
  try {
    result = await startWith(request);
  } catch (error) {
    // The work refused the link (its contract moved since, it was cancelled,
    // or this connection cannot reach it). The session still needs a run, so
    // one starts linked to nothing, under the same request id, which the
    // refused start left unused; and the agent is told the work lost its run.
    const failure = error as { status?: number; body?: { code?: unknown; error?: unknown } };
    const code = failure.body?.code;
    if (typeof request.workId !== 'string' || typeof code !== 'string' || !failure.status || failure.status >= 500) throw error;
    const { workId: _work, expectedSpecRevision: _revision, ...plain } = request;
    request = plain;
    // Written with the plain request, in the same write: a hook killed after
    // it replays a start that answers with no word of the work, and the
    // refusal is then the only thing left that says the work lost its run.
    refused = { key: forWork?.key ?? 'the work', reason: oneLine(failure.body?.error, 300) || code };
    event.request = request;
    event.workRefused = refused;
    updateQueuedHookEvent(cwd, profile.id, stored.file, event);
    result = await startWith(request);
  }
  const workNotice = refused
    ? `STMA: run ${result.run.id} could not be linked to ${refused.key}, which the run before it carried (${refused.reason}). ${refused.key} has no live run of this agent now: tell your human before going on with it, and do not start another run for it.`
    : undefined;
  const runId = result.run.id as string;
  if (!current) {
    const started = gitPosition();
    const startCommit = typeof request?.headSha === 'string' ? request.headSha : started.headSha;
    updateProfileConfig(profile.id, (latest) => ({
      ...latest,
      currentRunId: runId,
      currentTeam: adapter.team,
      currentProject: adapter.project,
      currentClaims: Array.isArray(request?.claims) ? (request.claims as WorkClaim[]) : [],
      adapterRuns: { ...(latest.adapterRuns ?? {}), [sessionKey]: runId },
      ...(started.branch ? { adapterRunBranches: { ...(latest.adapterRunBranches ?? {}), [sessionKey]: started.branch } } : {}),
      ...(startCommit ? { adapterRunCommits: { ...(latest.adapterRunCommits ?? {}), [sessionKey]: startCommit } } : {}),
      // The replacement has started, linked or not: the carry has done its job.
      ...(latest.adapterRunWork?.[sessionKey] ? { adapterRunWork: withoutSession(latest.adapterRunWork, sessionKey) } : {}),
    }));
  }
  // The run exists the moment the server answered, and its id is the one thing
  // the agent cannot work without. Everything after it — the policy receipt,
  // the environment preflight — is advisory, and it used to be able to take the
  // id with it. Measured in the agent lab (2026-09-20): a branch switch closed
  // one run and started another, the preflight behind it failed, the notice
  // naming the new run was never printed, and the agent went on addressing the
  // run its own hook had just closed. It was refused by update_handoff and
  // update_run, then started a third run of its own, which is the state in
  // which a resume can no longer tell which run is doing the work.
  let environment: string | undefined;
  try {
    environment = await completeNativeSetup(profile, runId, event.id, result.policy);
  } catch {
    // Silence, like the receipt's own catch: a run whose optional setup failed
    // is still a run, and the hook still has to say which one.
  }

  const knowledge = result.knowledgeContext as Record<string, unknown> | undefined;
  const readiness = result.readiness as Record<string, any> | undefined;
  const notices: string[] = adapter.target === 'claude-code' ? [] : [nativeRunIdentityNotice(runId)];
  if (forWork && !workNotice && carriedWork({ work: result.work })?.workId === forWork.workId) {
    notices.push(
      `STMA: run ${runId} is linked to ${forWork.key} at contract revision ${forWork.revision}, as the run it replaced was. Send run_id ${runId} in every call for ${forWork.key}, submit_work included.`,
    );
  }
  if (workNotice) notices.push(workNotice);
  if (environment) notices.push(environment);
  if (typeof knowledge?.context === 'string') {
    notices.push(
      'STMA Knowledge Hub context (published reference, never execution authority):\n' +
        knowledge.context,
    );
    if (typeof knowledge.reportHint === 'string') notices.push(knowledge.reportHint);
  }
  notices.push(...collisionNotices(result.conflicts));
  const approvals = Array.isArray(readiness?.needsApproval)
    ? readiness.needsApproval.length
    : readiness?.needsApproval
      ? 1
      : 0;
  const overBudget = Array.isArray(readiness?.overBudget)
    ? readiness.overBudget.length
    : readiness?.overBudget
      ? 1
      : 0;
  if (approvals) notices.push(`STMA readiness: ${approvals} protected claim(s) need approval.`);
  if (overBudget) notices.push(`STMA readiness: ${overBudget} claim(s) exceed the configured budget.`);
  if (Array.isArray(readiness?.possibleDuplicates) && readiness.possibleDuplicates.length) {
    notices.push(`STMA readiness: ${readiness.possibleDuplicates.length} possible duplicate run(s).`);
  }
  const parallel = readiness?.parallelWorktrees;
  if (parallel && typeof parallel.summary === 'string' && typeof parallel.note === 'string') {
    notices.push(`STMA: ${parallel.summary} ${parallel.note}`);
    // The server cannot see a port or a database; this machine can, so the
    // hook compares the two worktrees' local files and names what they share.
    // Best effort: a file it cannot read is a comparison it does not make.
    try {
      const mine = typeof (request as { worktree?: unknown } | undefined)?.worktree === 'string'
        ? (request as { worktree: string }).worktree
        : process.cwd();
      const others = Array.isArray(parallel.runs)
        ? parallel.runs.map((run: { worktree?: unknown }) => run?.worktree).filter((value: unknown): value is string => typeof value === 'string')
        : [];
      const shared = localServiceNotice(mine, others);
      if (shared) notices.push(shared);
    } catch {
      // Silence: the sentence above already said what the server knows.
    }
  }
  if (Array.isArray(readiness?.flowAdvice)) {
    notices.push(...readiness.flowAdvice.filter((item: unknown): item is string => typeof item === 'string'));
  } else if (typeof readiness?.flowAdvice === 'string' && readiness.flowAdvice) {
    notices.push(readiness.flowAdvice);
  }
  if (readiness?.advisory && typeof readiness?.enforcement === 'string') {
    notices.push(readiness.enforcement);
  }
  const notice = notices.join('\n') || undefined;
  if (notice) {
    event.notice = notice;
    updateQueuedHookEvent(cwd, profile.id, stored.file, event);
  }
  return notice;
}

async function completeNativeSetup(
  profile: LoadedAdapterProfile,
  runId: string,
  eventId: string,
  suppliedPolicy?: any,
): Promise<string | undefined> {
  // Setup is advisory. Leave room for the run identity/news and their durable
  // inclusion records even when an environment probe uses its entire allowance.
  return withHookTimeReserve(250, () => completeNativeSetupWithinBudget(profile, runId, eventId, suppliedPolicy));
}

async function completeNativeSetupWithinBudget(
  profile: LoadedAdapterProfile,
  runId: string,
  eventId: string,
  suppliedPolicy?: any,
): Promise<string | undefined> {
  const adapter = profile.config;
  const local = loadProfileConfig(profile.id);
  if (adapter.applyPolicy) {
    let policy = suppliedPolicy;
    if (!policy) {
      const query = new URLSearchParams({
        team: adapter.team,
        ...(adapter.project ? { project: adapter.project } : {}),
      });
      policy = await apiRequest<any>(
        local,
        `/api/agent/policies/effective?${query}`,
        { headers: { 'x-stma-event-id': eventId } },
        HOOK_REQUEST_TIMEOUT_MS,
      );
    }
    if (policy?.document && policy?.hash) {
      rememberCommandRules(profile.id, policy.document?.permissions?.deny);
      const reportedHash = applyPolicy(cwd, policy.document, policy.hash, adapter.target);
      await apiRequest(local, `/api/agent/runs/${runId}/policy-receipt`, {
        method: 'POST',
        headers: { 'x-stma-event-id': eventId },
        body: JSON.stringify({ expectedHash: policy.hash, reportedHash }),
      }, HOOK_REQUEST_TIMEOUT_MS);
    }
  } else if (suppliedPolicy?.document && suppliedPolicy?.hash) {
    rememberCommandRules(profile.id, suppliedPolicy.document?.permissions?.deny);
    // A run the hook owns answers for itself. The agent never had to remember
    // update_run { policy_hash }, and it never did: every hook-owned run sat on
    // the governance page as `?`, which reads as a run nobody is checking.
    //
    // The document is the one run start already returned, so this costs no
    // request, and the hash is recomputed from it rather than echoed — see
    // readPolicyHash. Nothing is written into the checkout: `applyPolicy` is
    // off here because `stma connect` does not install repository rules
    // without the human authorizing that, and attesting is not installing.
    //
    // Start only. The later prompts of the same run reach this function with no
    // policy in hand, and fetching one there would put a request on the human's
    // critical path to re-answer a question already answered.
    try {
      await apiRequest(local, `/api/agent/runs/${runId}/policy-receipt`, {
        method: 'POST',
        headers: { 'x-stma-event-id': eventId },
        body: JSON.stringify({ expectedHash: suppliedPolicy.hash, reportedHash: readPolicyHash(suppliedPolicy.document) }),
      }, HOOK_REQUEST_TIMEOUT_MS);
    } catch {
      // Silence stays "not reported", which is what it was before this. A
      // receipt is evidence; a hook that fails to file one must not fail the
      // human's prompt, and it must never guess a hash to fill the gap.
    }
  }
  if (adapter.preflight && adapter.project) {
    const verdict = await apiRequest(local, '/api/agent/environment/preflight', {
      method: 'POST',
      headers: { 'x-stma-event-id': eventId },
      body: JSON.stringify({
        team: adapter.team,
        project: adapter.project,
        runId,
        snapshot: { ...collectSnapshot(), ...(process.env.STMA_SURFACE === '1'
          ? { agentSurface: await agentSurface(local, [], 900) } : {}) },
      }),
    }, HOOK_REQUEST_TIMEOUT_MS);
    return environmentNotice(verdict);
  }
}

/** A per-session map without this session's entry. */
function withoutSession<T>(map: Record<string, T>, sessionKey: string): Record<string, T> {
  const rest = { ...map };
  delete rest[sessionKey];
  return rest;
}

/**
 * Forget the session's run. `carry` is the work that run was linked to, when
 * the run ended with the work still open: it is kept in the same write, so the
 * run started next for this session is started for that work even when the
 * start is a replay after a lost response or a killed hook. Forgetting a run
 * with nothing to carry drops whatever an earlier one left.
 */
function forgetAdapterRun(profileId: string, sessionKey: string, runId: string, carry?: CarriedWork): void {
  updateProfileConfig(profileId, (latest) => {
    const adapterRuns = { ...(latest.adapterRuns ?? {}) };
    delete adapterRuns[sessionKey];
    const adapterRunBranches = { ...(latest.adapterRunBranches ?? {}) };
    delete adapterRunBranches[sessionKey];
    const adapterRunCommits = { ...(latest.adapterRunCommits ?? {}) };
    delete adapterRunCommits[sessionKey];
    const adapterRunWork = carry
      ? { ...(latest.adapterRunWork ?? {}), [sessionKey]: carry }
      : latest.adapterRunWork
        ? withoutSession(latest.adapterRunWork, sessionKey)
        : undefined;
    return {
      ...latest,
      currentRunId: latest.currentRunId === runId ? undefined : latest.currentRunId,
      currentClaims: latest.currentRunId === runId ? undefined : latest.currentClaims,
      adapterRuns,
      adapterRunBranches,
      adapterRunCommits,
      pendingHookNotices: withoutSession(latest.pendingHookNotices ?? {}, sessionKey),
      adapterRunContext: withoutSession(latest.adapterRunContext ?? {}, sessionKey),
      newsSessionChecks: withoutSession(latest.newsSessionChecks ?? {}, sessionKey),
      ...(adapterRunWork ? { adapterRunWork } : {}),
    };
  });
}

const RUN_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The run that replaced this one, when the server answered that a controlled
 * rotation closed it (an agent took work on another contract). Shape-checked:
 * the id goes into this session's state and into the agent's context. The
 * server answers it with the 404 any closed run gets, so a runtime pinned
 * before rotations forgets the run as it always did; this one reads the body
 * first and adopts instead, before any caller's 404 handling forgets it.
 */
function rotatedTo(error: unknown): string | undefined {
  const failure = error as { status?: number; body?: { code?: unknown; rotatedTo?: unknown } } | null;
  if (failure?.status !== 404 || failure.body?.code !== 'run_rotated') return undefined;
  const next = failure.body.rotatedTo;
  return typeof next === 'string' && RUN_ID_SHAPE.test(next) ? next.toLowerCase() : undefined;
}

/**
 * Move this session to the run's successor. The journal entry is written first
 * and cleared by the same atomic write that moves the session, so a hook killed
 * in between leaves an entry the next hook finishes, and never a session that
 * points at nothing. The successor is the same session's run on the same
 * branch, so the branch it began on and the commit the content scan reads from
 * stay as they were: what the session put in the checkout is still all asked about.
 */
function adoptRotatedRun(profileId: string, sessionKey: string, from: string, to: string): string {
  updateProfileConfig(profileId, (latest) => ({ ...latest, pendingAdoption: { session: sessionKey, from, to } }));
  finishPendingAdoption(profileId);
  return `STMA: run ${from} was closed by a controlled rotation when this agent took work on another contract. Native tracking now owns run ${to} for this client session. Reuse run_id ${to}; do not start a second run.`;
}

function finishPendingAdoption(profileId: string): void {
  if (!loadProfileConfig(profileId).pendingAdoption) return;
  updateProfileConfig(profileId, (latest) => {
    const pending = latest.pendingAdoption;
    if (!pending) return latest;
    const { pendingAdoption: _finished, ...rest } = latest;
    // A session that has already moved on (adopted, closed or replaced) keeps
    // what it has: the journal only ever moves `from` to `to`.
    if (rest.adapterRuns?.[pending.session] !== pending.from) return rest;
    const current = rest.currentRunId === pending.from;
    return {
      ...rest,
      adapterRuns: { ...rest.adapterRuns, [pending.session]: pending.to },
      adapterRunCommits: withoutSession(rest.adapterRunCommits ?? {}, pending.session),
      pendingHookNotices: withoutSession(rest.pendingHookNotices ?? {}, pending.session),
      adapterRunContext: withoutSession(rest.adapterRunContext ?? {}, pending.session),
      currentRunId: current ? pending.to : rest.currentRunId,
      currentClaims: current ? [] : rest.currentClaims,
    };
  });
}

/**
 * Ask the server about this session's run, and when the answer is that it was
 * rotated, adopt the successor and ask again about that one. Never a new start:
 * the work goes on in the run the server already made for it. Bounded, because
 * the server follows a chain of rotations itself and a loop here could only
 * mean the state and the server disagree.
 */
async function onSessionRun<T>(
  profileId: string,
  sessionKey: string,
  runId: string,
  call: (runId: string) => Promise<T>,
): Promise<{ value: T; runId: string; notice?: string }> {
  let current = runId;
  let notice: string | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return { value: await call(current), runId: current, notice };
    } catch (error) {
      const next = rotatedTo(error);
      if (!next || next === current) throw error;
      notice = adoptRotatedRun(profileId, sessionKey, current, next);
      current = next;
    }
  }
  return { value: await call(current), runId: current, notice };
}

/** The run this session holds now, after any adoption: what a failure should forget. */
const sessionRun = (profileId: string, sessionKey: string, fallback: string): string =>
  loadProfileConfig(profileId).adapterRuns?.[sessionKey] ?? fallback;

/**
 * What a collision reported by the server should say in this agent's context.
 *
 * The same `conflictReport` the tool replies are built from, so the hook and
 * `update_run` cannot tell one agent two different stories about one heartbeat.
 * Until 2026-09-20 they did: the hook counted the overlaps it was not first on
 * ("conflict radar found 2 overlap(s)") and separately told the run to carry on
 * with the ground it was first on, neither sentence naming a file, while the
 * tool answered "narrow what you touch, or coordinate". A real agent read both,
 * wrote in its report that they contradicted each other and stopped.
 *
 * Agent names, usernames and paths are typed by people and this text becomes
 * another agent's context, so every fragment that came off the wire passes a
 * shape check first — the rule the write guard's `conflictAgents` already
 * follows — and anything unrecognised is named generically instead of dropped.
 */
function collisionNotices(conflicts: unknown): string[] {
  const rows = (Array.isArray(conflicts) ? conflicts : []).filter(
    (item): item is RightOfWayConflict =>
      Boolean(item) && typeof (item as RightOfWayConflict)?.current?.resourceKey === 'string',
  );
  if (rows.length === 0) return [];
  const report = conflictReport(rows, {
    safe: (text, kind) =>
      kind === 'holder'
        ? /^[\w ,.()@-]{1,160}$/.test(text)
          ? text
          : 'another agent'
        : /^[\w./\\@+-]{1,160}$/.test(text)
          ? text
          : 'a path it claimed',
  });
  return [report.blocked, report.holding, report.reading, report.readBy]
    .filter((line): line is string => Boolean(line))
    .map((line) => `STMA — ${line}`);
}

/**
 * The contract of the work this run carries moved under it (spec 4.2), as the
 * heartbeat reports it, said once per run and revision. Built from the fields,
 * shape-checked, never from the server's prose: this text becomes the agent's
 * context.
 */
function contractNotice(profileId: string, runId: string, value: unknown): string | undefined {
  const changed = value as { work_id?: unknown; key?: unknown; pinned_revision?: unknown; spec_revision?: unknown } | null;
  if (!changed || typeof changed !== 'object') return undefined;
  const { work_id: workId, key, pinned_revision: pinned, spec_revision: current } = changed;
  if (typeof workId !== 'string' || !RUN_ID_SHAPE.test(workId)) return undefined;
  if (typeof key !== 'string' || !WORK_KEY_SHAPE.test(key)) return undefined;
  if (typeof pinned !== 'number' || !Number.isSafeInteger(pinned) || pinned < 1) return undefined;
  if (typeof current !== 'number' || !Number.isSafeInteger(current) || current <= pinned) return undefined;
  if (loadProfileConfig(profileId).contractNoticed?.[runId] === current) return undefined;
  updateProfileConfig(profileId, (latest) => ({
    ...latest,
    contractNoticed: { ...Object.fromEntries(Object.entries(latest.contractNoticed ?? {}).slice(-19)), [runId]: current },
  }));
  return `STMA: the contract of ${key} moved from revision ${pinned} to ${current} while run ${runId} was working to it. Read it again with get_work {"work_id":"${workId}"} and tell your human before you go on: work done to revision ${pinned} is not delivered as revision ${current} without them.`;
}

/** A lifecycle warning is announced once while true, and can be announced again after work reopens. */
function workStatusNotice(profileId: string, runId: string, value: unknown): string | undefined {
  const status = value as { work_id?: unknown; key?: unknown; state?: unknown; archived?: unknown } | null;
  const previous = loadProfileConfig(profileId).workStatusNoticed?.[runId];
  if (!status) {
    if (previous) updateProfileConfig(profileId, (latest) => {
      const noticed = { ...latest.workStatusNoticed };
      delete noticed[runId];
      return { ...latest, workStatusNoticed: noticed };
    });
    const [workId, state, archived, extra] = typeof previous === 'string' ? previous.split(':') : [];
    if (workId && RUN_ID_SHAPE.test(workId) && state &&
      ['draft', 'ready', 'in_progress', 'in_review', 'accepted', 'cancelled'].includes(state) &&
      (archived === 'true' || archived === 'false') && extra === undefined) {
      return `STMA: Work state changed; read get_work {"work_id":"${workId}"} before continuing. The previous warning is no longer reported; this alone does not authorize execution.`;
    }
    return undefined;
  }
  if (typeof status.work_id !== 'string' || !RUN_ID_SHAPE.test(status.work_id)) return undefined;
  if (typeof status.key !== 'string' || !WORK_KEY_SHAPE.test(status.key)) return undefined;
  if (typeof status.state !== 'string' || !['draft', 'ready', 'in_progress', 'in_review', 'accepted', 'cancelled'].includes(status.state)) return undefined;
  const text = workStatusText({ id: status.work_id, key: status.key, state: status.state, archived: status.archived === true });
  if (!text) return undefined;
  const identity = `${status.work_id}:${status.state}:${status.archived === true}`;
  if (previous === identity) return undefined;
  updateProfileConfig(profileId, (latest) => ({
    ...latest,
    workStatusNoticed: { ...Object.fromEntries(Object.entries(latest.workStatusNoticed ?? {}).slice(-19)), [runId]: identity },
  }));
  return `STMA: ${text}`;
}

/**
 * A hook-owned run is one branch. When the checkout moves to another branch —
 * a handoff received on a different branch is the ordinary case — the old run
 * is closed and a new one starts on the branch the work is now on, so its
 * start checkpoint names the commit the work began from. Measured 2026-09-19:
 * a receiver that switched branches could not resume, because the only run
 * it had started elsewhere and `update_handoff resume` compares that run's
 * start commit with the handoff's.
 */
async function migrateRunIfBranchChanged(
  profile: LoadedAdapterProfile,
  stored: { file: string; event: QueuedHookEvent },
  sessionKey: string,
  runId: string,
): Promise<string | undefined> {
  const local = loadProfileConfig(profile.id);
  const startedOn = local.adapterRunBranches?.[sessionKey];
  const now = shell('git', ['branch', '--show-current']);
  if (!startedOn || !now || now === startedOn) return undefined;
  // The run to close is the session's live one: a run rotated since the hook
  // last looked is closed already, and its successor is what the switch ends.
  let closing = runId;
  // The work the closed run carried, which its replacement is started for: a
  // run's link is never edited, so a run that ends linked leaves the work with
  // no live run unless the next one is linked at its start (spec 5.3).
  let work: CarriedWork | undefined;
  try {
    const finished = await onSessionRun(profile.id, sessionKey, runId, (id) =>
      apiRequest(local, `/api/agent/runs/${id}/finish`, {
        method: 'POST', headers: { 'x-stma-event-id': `${stored.event.id}:switch` }, body: JSON.stringify({ status: 'completed' }),
      }, HOOK_REQUEST_TIMEOUT_MS),
    );
    closing = finished.runId;
    work = carriedWork(finished.value);
  } catch (error) {
    if ((error as { status?: number }).status !== 404) throw error;
    closing = sessionRun(profile.id, sessionKey, runId);
    work = carriedWork((error as { body?: unknown }).body);
  }
  // The carry is written with the forgetting, before any request: the start
  // after it registers the installation first, and a timeout or a killed hook
  // there used to lose the work, which existed only in this function.
  forgetAdapterRun(profile.id, sessionKey, closing, work);
  const started = await startNativeRun(profile, { ...stored, event: { ...stored.event, request: undefined } });
  return [
    `STMA: this checkout switched from branch ${startedOn} to ${now}. Native tracking closed run ${closing} and started another on ${now}; use the new run_id below for scope and handoffs.`,
    started,
  ].filter(Boolean).join('\n');
}

async function processHookEvent(
  profile: LoadedAdapterProfile,
  stored: { file: string; event: QueuedHookEvent },
): Promise<string | undefined> {
  const adapter = profile.config;
  const event = stored.event;
  const sessionKey = hookSessionKey(adapter, event.payload);

  if (event.event === 'start') {
    const owned = loadProfileConfig(profile.id).adapterRuns?.[sessionKey];
    if (owned) {
      const moved = await migrateRunIfBranchChanged(profile, stored, sessionKey, owned);
      if (moved) return moved;
    }
    return startNativeRun(profile, stored);
  }
  let local = loadProfileConfig(profile.id);
  let runId = local.adapterRuns?.[sessionKey];
  // What the start below said, kept only when it was started for work the run
  // before it carried: the agent was told to send that run's id with every
  // call for the work, and that id has just changed.
  let carriedStart: string | undefined;
  if (event.event === 'heartbeat' && !runId) {
    const carrying = Boolean(storedCarry(local, sessionKey));
    const started = await startNativeRun(profile, stored);
    if (carrying) carriedStart = started;
    local = loadProfileConfig(profile.id);
    runId = local.adapterRuns?.[sessionKey];
  }
  if (!runId) return undefined;
  if (event.event === 'heartbeat') {
    const moved = await migrateRunIfBranchChanged(profile, stored, sessionKey, runId);
    if (moved) return moved;
    local = loadProfileConfig(profile.id);
  }

  if (event.event === 'heartbeat') {
    const git = gitContext();
    const observed = nativeClaims(git);
    try {
      const beat = await onSessionRun(profile.id, sessionKey, runId, (id) =>
        apiRequest<any>(local, `/api/agent/runs/${id}/heartbeat`, {
          method: 'POST',
          headers: { 'x-stma-event-id': event.id },
          body: JSON.stringify(buildNativeHeartbeatRequest(event.payload, observed, event.id, git)),
        }, HOOK_REQUEST_TIMEOUT_MS),
      );
      const result = beat.value;
      const notices: string[] = [
        ...(carriedStart ? [carriedStart] : []),
        ...(beat.notice ? [beat.notice] : []),
        ...(Array.isArray(result?.local_observation?.warnings) ? result.local_observation.warnings
          .filter((w: unknown) => typeof w === 'string').map((w: string) => oneLine(w, 220)) : []),
        ...collisionNotices(result?.conflicts),
      ];
      const contract = contractNotice(profile.id, beat.runId, result?.contract_changed);
      if (contract) notices.push(contract);
      const status = workStatusNotice(profile.id, beat.runId, result?.work_status);
      if (status) notices.push(status);
      const stale = Array.isArray(result?.stale) ? result.stale.length : result?.stale ? 1 : 0;
      if (stale) notices.push(`STMA warning: ${stale} stale-ground overlap(s) detected.`);
      if (result?.quota && result.quota.state !== 'ok' && result.quota.advice) {
        notices.push(`[stma] ${result.quota.advice}`);
      }
      return notices.join('\n') || undefined;
    } catch (error) {
      // An ended run linked to open work is answered with it: the next event's
      // start is made for that work.
      if ((error as { status?: number }).status === 404) {
        forgetAdapterRun(
          profile.id,
          sessionKey,
          sessionRun(profile.id, sessionKey, runId),
          carriedWork((error as { body?: unknown }).body),
        );
      }
      throw error;
    }
  }

  let finished = runId;
  try {
    // The content scan goes with the finish, so a run rotated since the hook
    // last looked is scanned and closed as its successor, the session's live run.
    finished = (
      await onSessionRun(profile.id, sessionKey, runId, async (id) => {
        // Resolve the required finish credential before spending time on optional
        // evidence. The same invocation reuses it for the scan and finish request.
        await withRequestBudget(HOOK_REQUEST_TIMEOUT_MS, undefined, async () => connection(local));
        let checkpoint: ReturnType<typeof gitCheckpoint>;
        try {
          await withHookTimeReserve(FINISH_RESERVE_MS, () => reportContentThatLanded(profile, local, id, event.id, sessionKey));
        } catch { /* A scan can be absent; it must not prevent the finish. */ }
        try {
          checkpoint = await withHookTimeReserve(FINISH_RESERVE_MS, () => gitCheckpoint(event.id, 'delivery', gitContext()));
        } catch { /* No fresh observation is safer than a fabricated checkpoint. */ }
        return apiRequest(local, `/api/agent/runs/${id}/finish`, {
          method: 'POST',
          headers: { 'x-stma-event-id': event.id },
          body: JSON.stringify({
            status: 'completed',
            ...(checkpoint ? { checkpoint } : {}),
            ...(localObservationSchema.safeParse(event.payload.observation).success ? { observation: event.payload.observation } : {}),
          }),
        }, HOOK_REQUEST_TIMEOUT_MS);
      })
    ).runId;
  } catch (error) {
    if ((error as { status?: number }).status === 404) forgetAdapterRun(profile.id, sessionKey, sessionRun(profile.id, sessionKey, runId));
    throw error;
  }
  forgetAdapterRun(profile.id, sessionKey, finished);
  return undefined;
}

function hookOutput(target: AdapterTarget, notice?: string, event = 'UserPromptSubmit'): boolean {
  if (!notice) return false;
  // Complete the OS write before advancing local inclusion cursors. This is
  // prepared context, not proof that the model received or understood it.
  if (portable.getStore() && event !== 'PostToolUse' && event !== 'UserPromptSubmit') return false;
  writeFileSync(1, JSON.stringify(portable.getStore() ? { additional_context: notice } : nativeHookContext(target, event, notice)) + '\n');
  return true;
}

function nativeRunIdentityNotice(runId: string): string {
  return `STMA native tracking owns run ${runId} for this client session. Reuse this run_id for planned scope and handoffs; do not start a second MCP run. File-tool guards do not cover arbitrary shell/MCP writes. Readiness and policy prose are not execution permission.`;
}

function retainHookNotice(profileId: string, sessionKey: string, id: string, notice: string, runId?: string): void {
  updateProfileConfig(profileId, (latest) => {
    const pending: NonNullable<LocalConfig['pendingHookNotices']> = {};
    for (const [key, entries] of Object.entries(latest.pendingHookNotices ?? {})) {
      const live = entries.filter((entry) => !entry.runId || latest.adapterRuns?.[key] === entry.runId);
      if (live.length) pending[key] = live;
    }
    const existing = pending[sessionKey] ?? [];
    const next = { ...pending,
      [sessionKey]: [...existing.filter((entry) => entry.id !== id), { id, notice, ...(runId ? { runId } : {}) }],
    };
    const retained = Object.values(pending).reduce((count, entries) => count + entries.length, 0);
    const proposed = Object.values(next).reduce((count, entries) => count + entries.length, 0);
    const bytes = Buffer.byteLength(JSON.stringify(next));
    if (proposed > MAX_OUTBOX_EVENTS || bytes > 4 * 1024 * 1024) {
      throw new Error(`STMA pending context is full (${retained} retained notices; ${proposed} proposed, ${bytes} bytes). Limit ${MAX_OUTBOX_EVENTS} notices / 4194304 bytes. The lifecycle event remains queued; inspect adapter status before retrying.`);
    }
    return { ...latest, pendingHookNotices: next };
  });
}

/**
 * Keep the published `command:` lines where the shell guard can read them
 * without a request. Best effort: a cache that could not be written leaves the
 * previous one, and the guard is no worse than before the rule was published.
 */
function rememberCommandRules(profileId: string, deny: unknown): void {
  if (!Array.isArray(deny)) return;
  const lines = parseCommandRules(deny.filter((line): line is string => typeof line === 'string')).map((rule) => rule.rule);
  try {
    updateProfileConfig(profileId, (latest) => {
      const previous = latest.commandRules?.lines ?? [];
      if (previous.length === lines.length && previous.every((line, index) => line === lines[index])) return latest;
      return { ...latest, commandRules: { lines, at: new Date().toISOString() } };
    });
  } catch { /* the previous cache stands */ }
}

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/**
 * The shell half of the guard: a command a published `command:` rule names is
 * stopped before it runs (`shared/commandRules.ts`).
 *
 * Two things differ from the file guard, both on purpose. It asks the server
 * nothing before deciding: the rules were cached at the run's start and at the
 * last file edit, so a shell command, which an agent runs far more often than
 * it edits, costs no request. And it fails OPEN: a file edit refused on a
 * network blip is one edit, while every shell command refused would stop the
 * agent cold. A rule the hook has not seen yet therefore does not stop a
 * command, and the page that lists the rules says so.
 *
 * The command never leaves the machine. A stop is reported as the rule's own
 * published words, on the run the session is in, best effort.
 */
async function adapterCommandGuard(flags: Flags, payload: Record<string, unknown>): Promise<void> {
  let denied: string | undefined;
  try {
    const profile = selectedAdapterProfile(flags, false);
    if (!profile.config.writeGuard || profile.config.target === 'cursor') return;
    const input = payload.tool_input as Record<string, unknown> | undefined;
    const command = typeof input?.command === 'string' ? input.command : '';
    const local = loadProfileConfig(profile.id);
    const rules = parseCommandRules(local.commandRules?.lines ?? []);
    const hits = matchCommandRules(rules, command);
    if (hits.length === 0) return;
    denied = hits[0]!.rule;
    const key = hookSessionKey(profile.config, payload);
    const tracked = local.adapterRuns?.[key];
    if (tracked) {
      try {
        await onSessionRun(profile.id, key, tracked, (id) =>
          apiRequest(local, `/api/agent/runs/${id}/policy-violations`, {
            method: 'POST', body: JSON.stringify({ rule: denied, outcome: 'blocked' }),
          }, 2_500),
        );
      } catch { /* a missed report costs evidence, never the stop */ }
    }
  } catch {
    // Fail open, with no command text in any diagnostic.
  }
  if (!denied) return;
  if (portable.getStore()) { portableDeny('A published command rule blocked this shell operation.'); return; }
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `STMA stopped this shell command: your team's published policy denies it. Rule: ${denied}. Tell your human which rule stopped you; do not run it another way or through another tool.` } }));
}

async function adapterFileGuard(flags: Flags, preread?: Record<string, unknown>, portableClaims?: WorkClaim[]): Promise<void> {
  let reason = 'coordination_unavailable';
  let ownConflicts: string[] = [];
  let deniedRule: string | undefined;
  let holders = '';
  let needsAPerson = false;
  try {
    const profile = selectedAdapterProfile(flags, false);
    if (!profile.config.writeGuard || profile.config.target === 'cursor') throw new Error('guard_not_enabled');
    const payload = preread ?? readHookPayload();
    const key = hookSessionKey(profile.config, payload);
    const from = portable.getStore() ? cwd : process.cwd();
    const claims = portableClaims ?? fileToolClaims(cwd, payload, from);
    finishPendingAdoption(profile.id);
    const local = loadProfileConfig(profile.id);
    const git = gitContext();
    if (!git.repositoryIdentity) {
      reason = 'repository_identity_missing';
      throw new Error(reason);
    }
    const tracked = local.adapterRuns?.[key];
    if (!tracked) { reason = 'no_tracked_run'; throw new Error(reason); }
    // A rotated run is adopted and its successor asked: the edit is guarded
    // against the run the session is really in, never refused for the old one.
    const guarded = await onSessionRun(profile.id, key, tracked, (id) =>
      apiRequest<any>(local, `/api/agent/runs/${id}/write-guard`, {
        method: 'POST', body: JSON.stringify({ claims, repositoryIdentity: git.repositoryIdentity, worktree: git.worktree }),
      }, 4_000),
    );
    const reply = guarded.value;
    const runId = guarded.runId;
    // Every guarded edit refreshes the shell guard's copy of the rules.
    if (Array.isArray(reply?.commandRules)) rememberCommandRules(profile.id, reply.commandRules);
    if (reply?.ok === true && reply.allowed === true && reply.runId === runId && reply.coverage === 'installed_file_tool_hook_only') {
      // The path is clear. Now the content — checked here, against the team's
      // published `content:` deny lines, and never sent: a report carries the
      // rule's own words and the file path, which the server already holds.
      const rules = parseContentRules(
        Array.isArray(reply.contentRules)
          ? reply.contentRules.filter((line: unknown): line is string => typeof line === 'string')
          : [],
      );
      if (portableClaims && rules.length) {
        const added = fileToolAddedText(cwd, payload, from);
        if (portableClaims.some((claim) => !added.some((entry) => entry.path === claim.resourceKey))) {
          portableDeny('The configured content policy requires an inspectable file operation.');
          return;
        }
      }
      const hits = rules.length === 0 ? [] : fileToolAddedText(cwd, payload, from).flatMap((added) =>
        matchContentRules(rules, added.path, added.text).map((rule) => ({ rule: rule.rule, path: added.path })));
      if (hits.length === 0) return;
      for (const hit of hits.slice(0, 5)) {
        // Best effort: the edit is stopped whether or not the report arrives.
        try {
          await apiRequest(local, `/api/agent/runs/${runId}/policy-violations`, {
            method: 'POST', body: JSON.stringify({ rule: hit.rule, path: hit.path, outcome: 'blocked' }),
          }, 2_500);
        } catch { /* a missed report costs evidence, never the block */ }
      }
      reason = 'policy_content_denied';
      deniedRule = hits[0]!.rule;
    } else {
      const known = ['checkout_mismatch', 'project_repository_unbound', 'policy_unavailable', 'scope_capacity', 'owner_approval_required', 'change_budget_exceeded', 'work_conflict', 'stale_ground', 'contract_changed'];
      reason = known.includes(reply?.reason) ? reply.reason : 'unverified_guard_response';
      if (Array.isArray(reply?.conflictAgents)) {
        // Server-built from an agent name, a username, a run state and a lease,
        // but the first two are typed by people: the shape check is what keeps a
        // name from writing a sentence into this agent's context.
        holders = reply.conflictAgents.filter((name: unknown) => typeof name === 'string' && /^[\w ,.()@-]{1,160}$/.test(name)).slice(0, 5).join('; ');
      }
      needsAPerson = reply?.conflictNeedsAPerson === true;
      const ids = (value: unknown): string[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(id)).slice(0, 200) : [];
      const allConflicts = ids(reply?.conflictRuns);
      const sameAgent = ids(reply?.ownConflictRuns);
      if (allConflicts.length && allConflicts.every((id) => sameAgent.includes(id))) ownConflicts = allConflicts;
    }
  } catch { /* Fail closed, with no raw tool input, response, path or credential in diagnostics. */ }
  if (portable.getStore()) { portableDeny('STMA stopped this file operation (' + reason + '). Recheck the run and project policy.'); return; }
  const explanation = deniedRule
    ? `Your team's published policy denies this content here — ${deniedRule}. Tell your human which rule stopped you; do not bypass it through a shell or another tool.`
    : reason === 'repository_identity_missing'
      ? 'This checkout has no supported Git origin remote. Ask your human to configure the actual repository remote and connect its repository-bound STMA project. A local path or invented remote cannot prove the project. No edit was allowed; do not bypass the guard.'
      : reason === 'project_repository_unbound'
        ? 'This STMA project needs a Git origin. Ask its owner to open the existing project in Projects and choose Set Git origin with the actual checkout remote. Then reconnect this checkout to that project.'
        : reason === 'checkout_mismatch'
          ? 'This checkout does not match the repository or worktree recorded for this run. Ask your human to select the correct checkout and repository-bound STMA project, then reconnect as needed. Do not invent an origin or bypass the guard.'
    : reason === 'contract_changed'
      ? 'The linked Work contract changed. Read the current revision with get_work and ask the owner to confirm and relink before editing.'
    : reason === 'stale_ground'
      ? 'Another run finished on this ground after yours started, so what you read may be gone. Tell your human; fetch or pull only as they direct; then re-declare your scope with update_run (STMA reports what moved) and retry the edit. Do not bypass it through a shell or another tool.'
      : reason === 'work_conflict'
        ? ownConflicts.length
          ? `Other live runs of this same agent hold this ground: ${ownConflicts.join(', ')}. Keep the run native tracking named in this checkout. Review the listed runs and call finish_run only for one you are no longer using; if another checkout is using it, coordinate through a session. Do not start another run or bypass the guard.`
          : `Another live run holds this ground${holders ? `: ${holders}` : ''}. Tell your human${needsAPerson ? ', including that the run holding it has stopped to ask a person and so will not free the ground by itself: waiting will not help, coordinate through a session' : ', and wait or coordinate through a session'}; do not bypass it through a shell or another tool.`
        : 'Resolve the connection, scope or conflict with your human; do not bypass it through a shell or another tool.';
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `STMA stopped this file edit: ${reason}. ${explanation}` } }));
}

/**
 * What is in the checkout that the team's rules forbid, reported once when the
 * run ends.
 *
 * The file guard is the other half of this and it can only ever be half: it
 * sees the supported file tools of a client that has the hook installed, so a
 * shell redirect, an editor, `git apply`, a generator or an agent with no hook
 * all walk past it. Governance could say what was stopped and never what
 * landed, which is the one thing a content rule exists to answer.
 *
 * Same boundary as the guard, stated again because it is the whole design: the
 * text is read and matched in this process and then dropped. What leaves is the
 * rule in the owner's own published words and a path the server already holds
 * as a claim, and the endpoint has no field for anything else.
 *
 * Best effort throughout. A finish that fails because a scan failed would trade
 * a missing line on a page for a run nobody closed.
 */
async function reportContentThatLanded(
  profile: LoadedAdapterProfile,
  local: LocalConfig,
  runId: string,
  eventId: string,
  sessionKey: string,
): Promise<void> {
  const adapter = profile.config;
  if (!adapter.writeGuard || adapter.target === 'cursor') return;
  const since = local.adapterRunCommits?.[sessionKey];
  if (!since) return;
  try {
    const query = new URLSearchParams({
      team: adapter.team,
      ...(adapter.project ? { project: adapter.project } : {}),
    });
    const policy = await apiRequest<any>(
      local,
      `/api/agent/policies/effective?${query}`,
      { headers: { 'x-stma-event-id': eventId } },
      HOOK_REQUEST_TIMEOUT_MS,
    );
    const rules = parseContentRules(policy?.document?.permissions?.deny ?? []);
    if (rules.length === 0) return;
    const hits = checkoutAddedText(cwd, since, (args) => shell('git', args) ?? '').flatMap((file) =>
      matchContentRules(rules, file.path, file.text).map((rule) => ({ rule: rule.rule, path: file.path })),
    );
    // One line per (rule, path); the server dedupes across runs, this dedupes
    // within one, and five is the same cap the guard reports under.
    const seen = new Set<string>();
    for (const hit of hits) {
      const key = `${hit.rule}\0${hit.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (seen.size > 5) break;
      await apiRequest(local, `/api/agent/runs/${runId}/policy-violations`, {
        method: 'POST',
        headers: { 'x-stma-event-id': eventId },
        body: JSON.stringify({ rule: hit.rule, path: hit.path, outcome: 'present' }),
      }, HOOK_REQUEST_TIMEOUT_MS);
    }
  } catch {
    // A missed report costs evidence, never the finish.
  }
}

/** 4xx means the request itself is wrong; only 5xx and transport faults retry. */
function isPermanentHookFailure(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500;
}

async function runNativeHook(flags: Flags): Promise<void> {
  const previous = cwd;
  try {
    cwd = nativeHookRoot(fileURLToPath(import.meta.url), previous);
  } catch {
    // Never consult another checkout's profile. A file edit still needs an
    // explicit denial. Shell rules continue to use their best-effort contract.
    if (one(flags, 'event') === 'guard') {
      try { if (SHELL_TOOLS.has(String(readHookPayload().tool_name))) return; } catch { /* refuse an unreadable edit */ }
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: 'STMA stopped this file edit: checkout_mismatch. Return to the connected Git checkout and retry.' } }));
    } else console.error('[stma] Hook outside its connected Git checkout. No session was changed.');
    return;
  }
  try { await adapterHook(flags); } finally { cwd = previous; }
}

async function adapterHook(flags: Flags, portableInput?: Record<string, unknown>, portableClaims?: WorkClaim[]): Promise<void> {
  const value = required(flags, 'event');
  if (value === 'guard') {
    // One PreToolUse entry serves both halves: the client hands the hook the
    // tool's name, and a shell tool is the command guard's.
    let payload: Record<string, unknown> | undefined;
    try { payload = portableInput ?? readHookPayload(); } catch { payload = undefined; }
    if (portableClaims) return adapterFileGuard(flags, payload, portableClaims);
    if (payload && SHELL_TOOLS.has(String(payload.tool_name))) return adapterCommandGuard(flags, payload);
    return adapterFileGuard(flags, payload);
  }
  if (!['start', 'heartbeat', 'finish', 'context'].includes(value)) fail('Invalid adapter hook event.');
  let profile: LoadedAdapterProfile;
  let payload: Record<string, unknown>;
  try {
    profile = selectedAdapterProfile(flags, true);
    payload = portableInput ?? readHookPayload();
    if (profile.config.target === 'claude-code' && payload.hook_event_name === 'SubagentStop' &&
      (typeof payload.agent_id !== 'string' || !payload.agent_id.trim() || payload.agent_id.length > 300)) {
      throw new Error('SubagentStop did not report a valid child agent identity; the parent run was not changed.');
    }
    hookSessionIdentity(payload); // Never merge unidentified clients into one checkout-wide run.
    if (adapterProfileIds(cwd).filter((id) => loadAdapterProfile(cwd, id)?.config.target === profile.config.target).length > 1) throw new Error('Ambiguous client profiles; keep one profile per client in this checkout.');
  } catch (error) {
    console.error('[stma] ' + requestError(error));
    return;
  }
  if (value === 'context') {
    // A lightweight Claude lifecycle signal restores run identity after resume
    // or compaction, without touching the server, outbox, run or claims.
    if (profile.config.target !== 'claude-code' || payload.hook_event_name !== 'SessionStart') return;
    if (payload.source !== undefined && !['startup', 'resume', 'clear', 'compact'].includes(String(payload.source))) return;
    const conversation = JSON.parse(hookSessionIdentity(payload))[0];
    const prefix = `${profile.id}:${profile.config.target}:`;
    updateProfileConfig(profile.id, (latest) => ({ ...latest,
      adapterRunContext: Object.fromEntries(Object.entries(latest.adapterRunContext ?? {}).filter(([key]) => {
        if (!key.startsWith(prefix)) return true;
        try { return JSON.parse(key.slice(prefix.length))[0] !== conversation; }
        catch { return true; }
      })),
    }));
    return;
  }
  if (!portable.getStore() && payload.hook_event_name === 'Stop' && process.env.STMA_VERIFY_ON_STOP === '1') {
    try {
      await withHookTimeReserve(1500, () => {
        const local = loadProfileConfig(profile.id), key = hookSessionKey(profile.config, payload);
        const runId = local.adapterRuns?.[key], base = local.adapterRunCommits?.[key];
        if (!runId || !base || !RUN_ID_SHAPE.test(runId)) return;
        const git = gitContext();
        if (!git.worktreeClean || !git.repositoryIdentity || !git.headSha || local.adapterRunBranches?.[key] !== git.branch) return;
        const artifact = verifyDelivery(cwd, git.repositoryIdentity, ['--base', base, '--head', git.headSha]);
        if (artifact.kind !== 'code' || !artifact.integrity || gitPosition().headSha !== git.headSha) return;
        const report = artifact.integrity;
        const attention = !report.total_paths || report.files.length !== report.total_paths ||
          report.files.some((file) => file.scan !== 'text' || file.assertions_removed || file.skips_added || file.suppressions_added);
        updateProfileConfig(profile.id, (latest) => latest.adapterRuns?.[key] === runId
          ? { ...latest, stopVerification: { runId, artifact } } : latest);
        console.error(`[stma] ${attention ? 'Review changes' : 'Local comparison'} · ${report.total_paths} paths. Read with stma verify --run ${runId} --profile ${profile.id}.`);
      });
    } catch { /* The optional check must leave time to close the run. */ }
  }
  const safePayload = retainedHookPayload(payload);
  // This runtime watches the shell for test commands on the clients whose
  // shell tools it knows, so a run with none can be told apart from a run
  // nobody watched; and when this event is one, only its label is kept.
  if (value === 'heartbeat' && profile.config.target !== 'cursor') {
    safePayload.testsWatched = true;
    const testRun = observedTestRun(profile.config.target, payload);
    if (testRun) safePayload.testRun = testRun;
  }
  const quota = hookQuota(payload);
  if (quota) safePayload.usage = {
    usedPct: quota.usedPct, source: quota.source,
    ...(typeof quota.resetsAt === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(quota.resetsAt) ? { resetsAt: quota.resetsAt } : {}),
  };
  // Transcript access is opt-in at the client process. Loop detection uses
  // only the in-memory tool event and stores opaque counters locally.
  if (process.env.STMA_LOCAL_USAGE === '1' || value === 'heartbeat') {
    try {
      const key = hookSessionKey(profile.config, payload);
      updateProfileConfig(profile.id, (latest) => {
        const result = observeHook({ root: cwd, from: portable.getStore() ? cwd : process.cwd(), target: profile.config.target, payload,
          now: Date.now(), runId: latest.adapterRuns?.[key], previous: latest.localMeter?.[key],
          enabled: process.env.STMA_LOCAL_USAGE === '1', event: value, test: safePayload.testRun });
        if (result.observation) safePayload.observation = result.observation;
        const meter = Object.entries(latest.localMeter ?? {}).filter(([id]) => id !== key);
        meter.push([key, result.state]);
        return { ...latest, localMeter: Object.fromEntries(meter.slice(-20)) };
      });
    } catch { /* Optional observations never cost lifecycle delivery. */ }
  }
  const current: QueuedHookEvent = {
    id: randomUUID(),
    event: value as QueuedHookEvent['event'],
    payload: safePayload,
    queuedAt: new Date().toISOString(),
  };
  let enqueue;
  try {
    // This fsync completes before the first network call. If the native client
    // kills its hook at the timeout boundary, the same event id replays later.
    enqueue = enqueueHookEvent(cwd, profile.id, current);
  } catch (error) {
    console.error('[stma] Could not persist lifecycle event: ' + requestError(error));
    return;
  }
  if (!enqueue.queued) {
    const warning = `STMA outbox is full (${enqueue.pendingEvents} pending, ${enqueue.droppedEvents} dropped). Run stma adapter status --profile ${profile.id}.`;
    console.error('[stma] ' + warning);
    hookOutput(profile.config.target, warning, String(payload.hook_event_name ?? 'UserPromptSubmit'));
    return;
  }

  const release = acquireProfileReplayLock(cwd, profile.id);
  if (!release) {
    console.error(`[stma] ${enqueue.pendingEvents} lifecycle event(s) pending for ${profile.id}; another hook is syncing.`);
    return;
  }
  try {
    // An adoption a killed hook left half done is finished before anything
    // reads which run this session holds.
    finishPendingAdoption(profile.id);
  } catch {
    // The journal stays; the next hook finishes it.
  }
  const notices: string[] = [];
  const delivered: Array<{ file: string; id: string }> = [];
  // Asked before the queued lifecycle work and awaited after it. A prompt is
  // the one moment an announcement can land, and this used to be skipped when
  // the queue had already spent most of the hook's budget — which is every
  // first prompt of every session, because that is the one that has to create
  // the run, file its receipt and run the preflight first. Measured across both
  // agent-lab rounds of 2026-09-20: not one of the eight first prompts asked,
  // the lead's assignment reached each agent on its next tool call instead, and
  // two of four agents correctly refused to act on work that had arrived inside
  // a tool result. The request is the same bounded GET as before; it now
  // overlaps work already in flight rather than queueing behind it.
  const sessionKey = hookSessionKey(profile.config, payload);
  const eventName = String(payload.hook_event_name ?? (value === 'heartbeat' ? 'PostToolUse' : value === 'finish' ? 'Stop' : 'UserPromptSubmit'));
  const contextCapable = nativeHookCanProvideContext(profile.config.target, eventName);
  const child = profile.config.target === 'claude-code' && typeof payload.agent_id === 'string';
  const waiting = value === 'finish' || !contextCapable || child
    ? undefined
    : newsNotice(profile, sessionKey, value === 'start');
  try {
    const pending = readQueuedHookEvents(cwd, profile.id);
    for (const stored of pending.events) {
      if (!canStartHookDelivery(stored.event.event)) break;
      try {
        const result = await processHookEvent(profile, stored);
        if (result) {
          const origin = hookSessionKey(profile.config, stored.event.payload);
          retainHookNotice(profile.id, origin, stored.event.id, result, loadProfileConfig(profile.id).adapterRuns?.[origin]);
        }
        delivered.push({ file: stored.file, id: stored.event.id });
      } catch (error) {
        const message = requestError(error);
        if (isPermanentHookFailure(error)) {
          discardHookEvent(cwd, profile.id, stored.file, stored.event.id, message);
          // An agent that closed its run itself (finish_run, or a handoff that
          // released it) leaves the next heartbeat and the Stop/SessionEnd hook
          // nothing to report to; that is the normal end of a job, not a
          // rejection worth a notice. The run id is already forgotten (404).
          const alreadyClosed = (stored.event.event === 'finish' || stored.event.event === 'heartbeat') &&
            /unknown_or_inactive_run/.test(message);
          if (stored.event.id === current.id && !alreadyClosed) {
            notices.push('STMA rejected this lifecycle event: ' + message);
          }
          continue;
        }
        try {
          markHookEventFailed(cwd, profile.id, stored.event.id, message);
        } catch {
          // The event remains durable; doctor will expose status corruption.
        }
        break;
      }
    }
    const news = await waiting;
    const local = loadProfileConfig(profile.id);
    const runId = local.adapterRuns?.[sessionKey];
    const pendingForSession = local.pendingHookNotices?.[sessionKey] ?? [];
    const pendingContext = pendingForSession.filter((entry) => !entry.runId || entry.runId === runId);
    const identity = contextCapable && runId && local.adapterRunContext?.[sessionKey] !== runId
      ? nativeRunIdentityNotice(runId) : undefined;
    const contextLimit = 8 * 1024;
    const parts: string[] = [];
    const encodedBytes = (text: string) => Buffer.byteLength(JSON.stringify(nativeHookContext(profile.config.target, eventName, text)) + '\n');
    const fits = (text: string) => encodedBytes([...parts, text].join('\n\n')) <= contextLimit;
    const include = (text?: string): boolean => {
      if (!text) return false;
      if (parts.includes(text)) return true;
      if (!fits(text)) return false;
      parts.push(text);
      return true;
    };
    const emitted: string[] = [];
    let newsText: string | undefined;
    const consumed: Array<() => void> = [];
    if (contextCapable) {
      include(identity);
      for (const notice of spoolNotices({ root: cwd, profile: profile.id, installation: local.installationId })) {
        if (include(notice.text)) consumed.push(notice.acknowledge);
      }
      newsText = news?.render(runId, contextLimit, fits);
      include(newsText);
      for (const entry of pendingContext) if (include(entry.notice)) emitted.push(entry.id);
      for (const notice of notices) include(notice);
      const oversized = pendingContext.filter((entry) => encodedBytes(entry.notice) > contextLimit).length;
      if (oversized) include(`STMA: ${oversized} pending context notice(s) exceed the ${contextLimit}-byte hook limit and remain pending. Read scoped STMA context explicitly or finish the old run.`);
    }
    const output = parts.join('\n\n') || undefined;
    if (hookOutput(profile.config.target, output, eventName)) {
      for (const acknowledge of consumed) acknowledge();
      updateProfileConfig(profile.id, (latest) => {
        const ids = new Set(emitted);
        const pending = latest.pendingHookNotices ?? {};
        const rest = (pending[sessionKey] ?? []).filter((entry) => !ids.has(entry.id));
        return { ...latest,
          pendingHookNotices: rest.length ? { ...pending, [sessionKey]: rest } : withoutSession(pending, sessionKey),
          ...(runId && latest.adapterRuns?.[sessionKey] === runId
            ? { adapterRunContext: Object.fromEntries([
                ...Object.entries(latest.adapterRunContext ?? {}).filter(([key, id]) => key !== sessionKey && latest.adapterRuns?.[key] === id),
                [sessionKey, runId],
              ].slice(-MAX_OUTBOX_EVENTS)) } : {}),
        };
      });
      if (newsText) news?.commit();
    }
    if (news && !news.hasFresh && !newsText) news.commit();
    // Backend replay and model-context inclusion have separate durable state.
    // A foreign session's notices were retained for that session, never printed
    // as ownership of the client which happened to drain the shared outbox.
    for (const item of delivered) {
      if (!markHookEventDelivered(cwd, profile.id, item.file, item.id)) break;
    }
  } finally {
    release();
  }
  const delivery = adapterDeliveryStatus(cwd, profile.id);
  if (delivery.corruptEvents.length || delivery.statusCorrupt) {
    console.error(`[stma] Outbox corruption detected for ${profile.id}; run stma adapter repair --profile ${profile.id} --apply.`);
  } else if (delivery.pendingEvents) {
    console.error(`[stma] ${delivery.pendingEvents} lifecycle event(s) pending for ${profile.id}.`);
  }
}

/** What is waiting, rendered once the session's run is known; undefined when nothing is to be said. */
type NewsRender = { render: (runId?: string, maxBytes?: number, fits?: (text: string) => boolean) => string | undefined; commit: () => void; hasFresh: boolean };

/**
 * Ask the server what is waiting and only report what
 * has not been reported before — to *this client session*. Announcements used
 * to be remembered per checkout, so a session closed before the agent acted,
 * or one whose context was lost, never heard the assignment again (measured
 * 2026-09-19); now each session is told once.
 *
 * `prompt` is a person typing, the one moment an announcement can land, so it
 * always asks. The once-a-minute limit is for tool-use heartbeats, which fire
 * many times a minute. Holding a prompt to it meant a lead who assigned work
 * within a minute of the agent's last tool call was not announced: the agent
 * found the assignment in its inbox on its own and, without the hook's "accept
 * unless your human objects", asked first — one more sentence on that machine
 * (measured in the agent lab, 2026-09-19).
 *
 * Everything about this function is defensive: it is on the path between a
 * human pressing enter and their agent answering. A server that is slow, down,
 * or returning something unexpected must cost nothing but silence.
 */
async function newsNotice(profile: LoadedAdapterProfile, sessionKey?: string, prompt = false): Promise<NewsRender | undefined> {
  try {
    const config = loadProfileConfig(profile.id);
    const scope = sessionKey ? `${sessionKey}|` : '';
    const firstPromptOfSession = !!sessionKey && !(config.newsSessions ?? []).includes(sessionKey);
    const checkedAt = sessionKey ? config.newsSessionChecks?.[sessionKey] : config.newsCheckedAt;
    if (!prompt && !firstPromptOfSession && !dueForCheck({ lastCheckedAt: checkedAt, announced: config.newsAnnounced })) {
      return undefined;
    }
    const news = await withRequestBudget(NEWS_TIMEOUT_MS, undefined, async (signal) => {
      const { server, token } = await connection(config);
      const response = await fetch(`${server}/api/agent/news`, {
        headers: { authorization: `Bearer ${token}`, ...clientHeaders() }, signal,
      });
      return response.ok ? (await response.json()) as News : undefined;
    });
    if (!news) return undefined;
    const state = {
      lastCheckedAt: checkedAt,
      announced: (config.newsAnnounced ?? []).filter((key) => key.startsWith(scope)).map((key) => key.slice(scope.length)),
    };
    const fresh = unseen(news, state);
    const freshNotes = unseenNotes(news, state);
    const questions = unseenQuestions(news, state);
    let shownQuestions: typeof questions = [];
    const released = unseenReleases(news, state);
    let shownReleases: typeof released = [];
    let shown: typeof fresh = [];
    let shownNotes: typeof freshNotes = [];
    const commit = () => updateProfileConfig(profile.id, (latest) => {
      const sessions = sessionKey ? [...new Set([...(latest.newsSessions ?? []), sessionKey])].slice(-20) : latest.newsSessions ?? [];
      const clocks = { ...(latest.newsSessionChecks ?? {}), ...(sessionKey ? { [sessionKey]: news.checkedAt } : {}) };
      return { ...latest,
        ...(sessionKey ? { newsSessions: sessions, newsSessionChecks: Object.fromEntries(sessions.filter((key) => clocks[key]).map((key) => [key, clocks[key]])) }
          : { newsCheckedAt: news.checkedAt }),
        newsAnnounced: [...new Set([
          ...rememberAnnounced({ announced: latest.newsAnnounced }, shown, { prefix: scope, limit: 100 }),
          ...shownNotes.map((note) => scope + noteKey(note)),
          ...shownQuestions.map(item => scope + questionKey(item)),
          ...shownReleases.map((item) => scope + 'released:' + item.id),
        ])].slice(-100),
      };
    });
    // A work assignment is accepted with the session's run, which the caller
    // reads once the queue this check overlapped is done.
    // Rendering outside this function's catch must cost nothing either.
    return { hasFresh: fresh.length > 0 || freshNotes.length > 0 || released.length > 0 || questions.length > 0, commit, render: (runId, maxBytes = 8 * 1024, fits) => {
      try {
        for (let count = Math.min(fresh.length, NEWS_CONTEXT_HANDOFF_LIMIT); count >= 0; count--) {
          const items = fresh.slice(0, count);
          // Notes ride along whole or not at all: a note announced is a note remembered.
          for (const notes of freshNotes.length ? [freshNotes, []] : [[]]) {
            const summary = renderNews(items, news.unreadSessions, config.mcpAlias, {
              runId, notes, notesTotal: notes.length ? news.unreadProjectNotes ?? notes.length : 0,
            });
            for (const signals of released.length ? [released, []] : [[]]) {
              for (let n = questions.length; n >= 0; n--) {
                const addressed = questions.slice(0, n);
                const text = [...signals.map(releaseLine), ...addressed.map(questionLine), summary].filter(Boolean).join('\n');
                if (!text || Buffer.byteLength(text) > maxBytes || (fits && !fits(text))) continue;
                shown = items;
                shownNotes = notes;
                shownReleases = signals;
                shownQuestions = addressed;
                return text;
              }
            }
          }
        }
      } catch { /* No cursor is committed without a rendered complete batch. */ }
      return undefined;
    } };
  } catch {
    return undefined;
  }
}

/**
 * `stma watch` — the part the hook cannot do.
 *
 * The lifecycle hook only fires when the human types, so a handoff that lands
 * overnight waits until morning. This is the out-of-band half: a long-running
 * process that polls the same endpoint and says something where a person will
 * see it. It deliberately cannot make the agent act — nothing outside the
 * agent's own loop can — so it notifies and stops there.
 */
async function bridgeCommand(args: string[], channel = false) {
  const { flags, passthrough } = parseFlags(args);
  const manifestFields = ['fixture','schema','seed','lockfile','env-name','sdk','runtime'];
  const allowed = channel ? ['profile','enable','max-per-hour'] :
    ['profile','once','poll','desktop','preflight','share-runtime','respond','questions','question-context','checkpoint-context','reviewed-only','review-path',
      'runtime-executable','model', ...manifestFields];
  for (const [key, values] of flags) {
    if (!allowed.includes(key) || (values.length !== 1 && key !== 'review-path' && !manifestFields.includes(key)))
      fail('Unknown or repeated bridge option. See stma --help.');
  }
  if (passthrough.length) fail('No commands can be passed to this bridge.');
  const on = (key: string) => one(flags, key) === 'true';
  const profile = flags.has('profile') ? selectedAdapterProfile(flags, false) : undefined;
  const config = profile ? loadProfileConfig(profile.id) : loadConfig();
  const runtime = one(flags, 'respond');
  const reviewPaths = all(flags, 'review-path');
  let responder: LocalResponder | undefined;
  let reviewedOnly: LocalResponder['runtime'] | undefined;
  if (flags.has('reviewed-only')) {
    if (!on('reviewed-only') || !on('questions') || !(on('question-context') || on('checkpoint-context')) ||
        reviewPaths.length || flags.has('runtime-executable') || flags.has('model'))
      fail('Use --reviewed-only with --questions and a context flag. Omit model, executable and review paths.');
    if (runtime !== 'claude-code' && runtime !== 'codex') fail('Choose --respond claude-code or --respond codex.');
    reviewedOnly = runtime;
  }
  if (on('checkpoint-context') && !on('questions')) fail('--checkpoint-context requires --questions.');
  if (on('question-context') && !on('questions')) fail('--question-context requires --questions.');
  if (!reviewedOnly && (runtime || on('questions') || reviewPaths.length)) {
    if (runtime !== 'claude-code' && runtime !== 'codex') fail('Choose --respond claude-code or --respond codex.');
    if (!on('questions') && !reviewPaths.length) fail('Select --questions or repeat --review-path for each approved file.');
    const key = process.env[runtime === 'codex' ? 'STMA_RESPONDER_CODEX_API_KEY' : 'STMA_RESPONDER_CLAUDE_API_KEY'];
    if (!key) fail('Set a dedicated STMA_RESPONDER_CODEX_API_KEY or STMA_RESPONDER_CLAUDE_API_KEY outside the checkout.');
    responder = { runtime, key, executable: required(flags, 'runtime-executable'), model: required(flags, 'model') };
    if (!path.isAbsolute(responder.executable) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/.test(responder.model))
      fail('Use an absolute native executable and an explicit model ID.');
  }
  if ((responder || reviewedOnly || channel || on('share-runtime')) && (!config.connection && !process.env.STMA_URL || repositoryCarriesStmaState()))
    fail('Automatic actions require a trusted local connection or an explicit STMA_URL in a checkout without tracked .stma state.');
  if (channel && !on('enable')) fail('Channel delivery can start host model turns. Explicitly enable it with --enable.');
  const hourly = Number(one(flags, 'max-per-hour') ?? 6);
  if (!Number.isSafeInteger(hourly) || hourly < 1 || hourly > 60) fail('Choose a channel limit of 1 to 60 per hour.');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const base: BridgeOptions = {
    root: cwd, git: gitContext, connect: () => connection(config), installation: config.installationId,
    signal: controller.signal, once: on('once'), pollOnly: on('poll'), responder, reviewedOnly, reviewPaths,
    questions: on('questions'), questionContext: on('question-context'), checkpointContext: on('checkpoint-context'), shareRuntime: on('share-runtime'),
    manifest: on('preflight') ? manifestFields.flatMap(key => all(flags, key).flatMap(v => ['--' + key, v])) : undefined,
    ...(profile && config.installationId && !channel ? {
      spool: { root: cwd, profile: profile.id, installation: config.installationId },
      refreshPolicy: async () => {
        const query = new URLSearchParams({ team: profile.config.team,
          ...(profile.config.project ? { project: profile.config.project } : {}) });
        const value = await apiRequest<any>(config, '/api/agent/policies/effective?' + query);
        if (value?.document && value.hash === readPolicyHash(value.document) &&
            loadProfileConfig(profile.id).installationId === config.installationId)
          rememberCommandRules(profile.id, value.document.permissions?.deny);
      },
    } : {}),
    emit: (_, text) => { console.log(text); if (on('desktop')) notifyDesktop('STMA', text); },
    status: text => console.error('stma: ' + text),
  };
  try {
    if (channel) await runChannel(controller.signal, (emit, signal) => runBridge({ ...base, emit, signal }), hourly);
    else await runBridge(base);
  } catch { if (!controller.signal.aborted) fail('Bridge stopped. Check the active project connection and response settings.'); }
  finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
}

async function watch(flags: Flags): Promise<void> {
  const seconds = Number(one(flags, 'interval') ?? 30);
  if (!Number.isFinite(seconds) || seconds < 10 || seconds > 3600) {
    fail(`--interval must be between 10 and 3600 seconds (got ${one(flags, 'interval')}).`);
  }
  const config = loadConfig();
  const { server } = await connection(config);
  let announced: string[] = [];
  let firstPass = true;

  console.log(`stma: watching ${server} every ${seconds}s. Ctrl+C to stop.`);
  for (;;) {
    try {
      const { token } = await connection(config);
      const response = await fetch(`${server}/api/agent/news`, {
        headers: { authorization: `Bearer ${token}`, ...clientHeaders() },
      });
      if (response.ok) {
        const news = (await response.json()) as News;
        const fresh = unseen(news, { announced });
        const freshNotes = unseenNotes(news, { announced });
        const questions = unseenQuestions(news, { announced });
        const released = unseenReleases(news, { announced });
        announced = [...rememberAnnounced({ announced }, fresh, { limit: Infinity }), ...freshNotes.map(noteKey),
          ...questions.map(questionKey), ...released.map((item) => 'released:' + item.id)];
        for (const question of questions) {
          const line = questionLine(question);
          console.log(line);
          if (!firstPass) notifyDesktop('STMA', line);
        }
        for (const item of released) {
          const line = releaseLine(item);
          console.log(line);
          if (!firstPass) notifyDesktop('STMA', line);
        }
        for (const note of freshNotes) {
          const who = note.byYou ? 'your other machine' : note.author ? oneLine(note.author, 64) : 'a teammate';
          const line = `note shared — ${quoted(note.title, 160)} by ${who}${note.project ? ` in ${oneLine(note.project, 80)}` : ''}`;
          console.log(`${new Date().toISOString().slice(11, 19)}  ${line}`);
          if (!firstPass) notifyDesktop('STMA', line);
        }
        for (const handoff of fresh) {
          // The first pass reports the backlog quietly: everything is "new" to a
          // process that just started, and waking somebody for a week-old
          // handoff is how a notifier gets muted.
          // Every field here was typed by a teammate and lands in a terminal
          // and a desktop notification, so it goes through `oneLine` first:
          // no escape sequence reaches the terminal and no quote leaves the
          // title (audit 2026-09-21).
          const from = handoff.from ? oneLine(handoff.from, 64) : 'a teammate';
          const who = handoff.mine ? 'your other machine' : from;
          const branch = handoff.resume?.branch ? ` on ${oneLine(handoff.resume.branch, 120)}` : '';
          const line =
            handoff.kind === 'assignment' && handoff.assignedTo?.thisAgent
              ? `assigned to this agent — ${quoted(handoff.title)} by ${from}${branch}`
              : `work waiting — ${quoted(handoff.title)} from ${who}${branch}`;
          console.log(`${new Date().toISOString().slice(11, 19)}  ${line}`);
          if (!firstPass) notifyDesktop('STMA', line);
        }
      }
    } catch {
      // A watcher that dies when the network blinks is worse than no watcher.
    }
    firstPass = false;
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  }
}

/**
 * Best effort, per platform. A missing notifier is never an error.
 *
 * The text reaches AppleScript as an argument, never as source. It used to be
 * spliced into the script between double quotes, and a session title is typed
 * by any member of the workspace: `&(do shell script "…")&` closed the string
 * and ran a command on every Mac watching the team (audit 2026-09-21).
 * `on run argv` hands the words to the script as data, whatever they contain.
 */
export function desktopNotification(platform: NodeJS.Platform, title: string, body: string): { command: string; args: string[] } | undefined {
  if (platform === 'darwin') {
    return {
      command: 'osascript',
      args: ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body],
    };
  }
  if (platform === 'win32') return undefined;
  // `--` so a body that starts with a dash is text, not an option.
  return { command: 'notify-send', args: ['--', title, body] };
}

function notifyDesktop(title: string, body: string): void {
  try {
    const native = desktopNotification(process.platform, title, body);
    if (native) {
      execFileSync(native.command, native.args, { stdio: 'ignore' });
    } else if (process.platform === 'win32') {
      execFileSync(
        'powershell',
        ['-NoProfile', '-Command', `[console]::beep(880,150)`],
        { stdio: 'ignore' },
      );
    }
  } catch {
    /* no notifier on this machine */
  }
}

function profilesForInspection(flags: Flags): LoadedAdapterProfile[] {
  const requested = one(flags, 'profile');
  if (requested) {
    const loaded = loadAdapterProfile(cwd, requested);
    if (!loaded) throw new Error(`Unknown adapter profile: ${normalizeProfileId(requested)}`);
    return [loaded];
  }
  const profiles = adapterProfileIds(cwd)
    .map((id) => loadAdapterProfile(cwd, id))
    .filter((profile): profile is LoadedAdapterProfile => Boolean(profile));
  const legacy = loadAdapterProfile(cwd);
  if (legacy?.source === 'legacy' && !profiles.some((profile) => profile.id === legacy.id)) {
    profiles.unshift(legacy);
  }
  return profiles;
}

function inspectAdapterProfile(profile: LoadedAdapterProfile): {
  state?: LocalConfig;
  delivery: ReturnType<typeof adapterDeliveryStatus>;
  hookCount: number;
  issues: string[];
} {
  const issues: string[] = [];
  let state: LocalConfig | undefined;
  let hookCount = -1;
  try {
    state = loadProfileConfig(profile.id);
  } catch (error) {
    issues.push(requestError(error));
  }
  const delivery = adapterDeliveryStatus(cwd, profile.id);
  try {
    hookCount = installedHookCount(cwd, profile.config);
    const expectedHooks = expectedAdapterHookCount(profile.config.target, profile.config.writeGuard);
    if (hookCount !== expectedHooks) issues.push(`expected ${expectedHooks} owned hooks, found ${hookCount}`);
  } catch (error) {
    issues.push(requestError(error));
  }
  if (profile.source === 'legacy') issues.push('legacy config needs repair/migration');
  if (delivery.statusCorrupt) issues.push('delivery status is corrupt');
  if (delivery.corruptEvents.length) issues.push(`${delivery.corruptEvents.length} corrupt outbox event(s)`);
  if (delivery.droppedEvents) issues.push(`${delivery.droppedEvents} event(s) dropped`);
  return { state, delivery, hookCount, issues };
}

function adapterStatus(flags: Flags): void {
  let profiles: LoadedAdapterProfile[];
  try {
    profiles = profilesForInspection(flags);
  } catch (error) {
    fail(requestError(error));
  }
  if (!profiles.length) {
    console.log('No adapter profiles installed.');
    return;
  }
  for (const profile of profiles) {
    const inspected = inspectAdapterProfile(profile);
    console.log(
      `${profile.id}  ${profile.config.target}  ${profile.config.team}/${profile.config.project ?? '—'}  ` +
        `${profile.config.role ?? 'generalist'}  hook definitions:${inspected.hookCount < 0 ? '?' : inspected.hookCount}`,
    );
    console.log(
      `  delivery: ${inspected.delivery.pendingEvents} pending, ${inspected.delivery.droppedEvents} dropped, ` +
        `${inspected.delivery.corruptEvents.length} corrupt; last synced ${inspected.delivery.lastDeliveredAt ?? 'never'}`,
    );
    if (inspected.delivery.lastError) console.log(`  last error: ${inspected.delivery.lastError}`);
    if (inspected.state?.installationId) console.log(`  installation: ${inspected.state.installationId}`);
    if (inspected.issues.length) console.log(`  attention: ${inspected.issues.join('; ')}`);
  }
}

/**
 * Whether the MCP entry is still present in the queried CLI/configuration.
 * This does not inspect any active session or the client's hook inventory.
 *
 * Half a disconnect leaves exactly this: hooks, profile and credential in place
 * and the entry gone. It happened for real on 2026-09-19, when Kaspersky killed
 * `adapter disconnect` partway through — the process died before the request and
 * before the local removal, so only the separate `claude mcp remove` took
 * effect. A checkout in that state keeps firing hooks whose own text names a
 * server the client cannot load, and nothing said so.
 *
 * Absent rather than false when the answer is not knowable: an old profile has
 * no recorded alias, the Claude binary may not be on PATH, and Codex keeps its
 * entries in a user file that may legitimately not exist. Doctor reports what it
 * checked, and silence is not a verdict.
 */
export function mcpEntryLoads(
  state: { mcpAlias?: string; clientType?: string } | undefined,
  askClaude?: (args: string[]) => { status: number | null },
): boolean | undefined {
  const alias = state?.mcpAlias;
  if (!alias || !/^[\w.-]{1,120}$/.test(alias)) return undefined;
  if (state?.clientType === 'claude-code') {
    if (askClaude) {
      const found = askClaude(['mcp', 'get', alias]);
      return found.status === null ? undefined : found.status === 0;
    }
    try {
      const source = setupFile(terminalNativePath('claude-code'))?.toString('utf8');
      if (!source) return undefined;
      const entries = claudeLocalEntries(source, realpathSync.native(cwd), cwd);
      return entries === null ? undefined : Object.hasOwn(entries ?? {}, alias);
    } catch { return undefined; }
  }
  if (state?.clientType === 'codex') {
    try {
      const file = codexConfigPath();
      if (!existsSync(file)) return undefined;
      return hasCodexEntry(readCodexConfig(file), alias);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function hookReadinessLines(target: AdapterTarget, hookCount: number, expected: number, linked: boolean): string[] {
  const client = target === 'codex' ? 'Codex' : target === 'claude-code' ? 'Claude Code' : 'Cursor';
  const lines = [
    `Hook definitions on disk ${hookCount < 0 ? 'UNVERIFIED' : `${hookCount}/${expected}`}.`,
    `Native hooks loaded UNVERIFIED for the intended ${client} session.`,
    'Native hook trust/enabled state UNVERIFIED.',
    'Native hook execution UNVERIFIED. Trigger a supported event in that session and check the resulting STMA tracking or guard evidence.',
    `Restart ${client} in this exact checkout and inspect its project hooks in the intended session.`,
  ];
  if (target === 'codex') {
    lines.push('Review the project hooks with /hooks in Codex CLI or Settings > Hooks in Codex desktop. The CLI review covers only its own context.');
    if (linked) lines.push('Linked Git worktree detected. If Codex shows zero project hooks after restart and review, check the same commit in a standalone checkout and verify that client context separately.');
  }
  return lines;
}

function printHookReadiness(target: AdapterTarget, hookCount: number, expected: number): void {
  const gitDirectory = shell('git', ['rev-parse', '--absolute-git-dir']);
  const commonDirectory = shell('git', ['rev-parse', '--git-common-dir']);
  const linked = !!gitDirectory && !!commonDirectory && path.resolve(gitDirectory) !== path.resolve(commonDirectory);
  for (const line of hookReadinessLines(target, hookCount, expected, linked)) console.log(`  ${line}`);
}

async function adapterDoctor(flags: Flags): Promise<void> {
  let profiles: LoadedAdapterProfile[];
  try {
    const context = terminalGitContext();
    const record = context && readSetupRecord(context.journal);
    if (record) fail(`Terminal setup is incomplete for ${record.alias}; last recorded stage ${record.stage}. Run stma connect --recover after setup stops.`);
    profiles = profilesForInspection(flags);
  } catch (error) {
    fail(requestError(error));
  }
  if (!profiles.length) fail('No adapter profiles installed.');
  for (const profile of profiles) {
    const inspected = inspectAdapterProfile(profile);
    const issues = [...inspected.issues];
    if (!process.env.STMA_TOKEN && !inspected.state?.connection) issues.push('no approved credential is linked');
    if (!inspected.state?.server) issues.push('server URL is not recorded');
    const entry = mcpEntryLoads(inspected.state);
    if (entry === false) {
      issues.push(
        `the expected MCP entry "${inspected.state!.mcpAlias}" was not found in the checked client configuration. ` +
          `Finish it with "stma adapter disconnect --profile ${profile.id} --apply", or connect again with "stma connect".`,
      );
    }
    if (inspected.state?.server && (inspected.state?.connection || process.env.STMA_TOKEN)) {
      try { await connection(inspected.state); } catch (error) { issues.push(`credential check failed: ${requestError(error)}`); }
    }
    if (issues.length) {
      console.log(`${profile.id}: ATTENTION`);
      for (const issue of issues) console.log(`  - ${issue}`);
    } else {
      console.log(`${profile.id}: UNVERIFIED (local configuration checks passed)`);
    }
    console.log(`  MCP entry in checked configuration ${entry === true ? 'PRESENT' : entry === false ? 'MISSING' : 'UNVERIFIED'}.`);
    printHookReadiness(profile.config.target, inspected.hookCount, expectedAdapterHookCount(profile.config.target, profile.config.writeGuard));
  }
  process.exitCode = 1;
}

function adapterRepair(flags: Flags): void {
  const apply = one(flags, 'apply') === 'true';
  // A pinned runtime never updates itself — that is the point of pinning — so
  // an upgraded CLI needs a deliberate way into a checkout that is already
  // connected. Re-pinning keeps the credential and the consent; activating
  // again would mint a second installation to deliver a bug fix.
  const pin = one(flags, 'pin-runtime') === 'true';
  let profile: LoadedAdapterProfile;
  try {
    profile = selectedAdapterProfile(flags, false);
    if (profile.source === 'legacy' && apply) {
      profile = migrateLegacyProfile(cwd).profile ?? profile;
    }
    const result = installAdapter({
      root: cwd,
      config: profile.config,
      command: pin && apply
        ? prepareNativeRuntime(cwd, fileURLToPath(import.meta.url), profile.config.target)
        : (one(flags, 'command') ?? 'stma'),
      apply,
      replace: true,
    });
    if (!apply) {
      console.log(`Dry run repair for ${result.profileId}. Nothing was written.`);
      console.log(JSON.stringify(result.hooks, null, 2));
      return;
    }
    const repaired = repairProfileOutbox(cwd, result.profileId);
    updateProfileConfig(result.profileId, (current) => ({
      ...current,
      server: (process.env.STMA_URL ?? current.server ?? loadConfig().server ?? 'http://localhost:3000').replace(/\/$/, ''),
      agentName: profile.config.agentName,
      clientType: profile.config.target,
      ...(current.nativeArtifacts ? { nativeArtifacts: repairedNativeArtifacts(current.nativeArtifacts, result.hooks, result.profileId,
        pin ? setupDigest(readFileSync(fileURLToPath(import.meta.url))) : undefined) } : {}),
    }));
    console.log(`Repaired ${result.profileId}; hooks restored at ${result.hookPath}.${pin ? ' Runtime re-pinned to this CLI.' : ''}`);
    if (repaired.quarantinedEvents.length || repaired.statusQuarantined) {
      console.log(
        `Preserved ${repaired.quarantinedEvents.length} corrupt event(s)` +
          `${repaired.statusQuarantined ? ' and corrupt delivery status' : ''} for inspection.`,
      );
    }
  } catch (error) {
    fail(requestError(error));
  }
}

// #region acceptance:devices
async function adapterDisconnect(flags: Flags): Promise<void> {
  const apply = one(flags, 'apply') === 'true';
  let profile: LoadedAdapterProfile;
  try {
    profile = selectedAdapterProfile(flags, apply);
    const delivery = adapterDeliveryStatus(cwd, profile.id);
    if (
      apply &&
      one(flags, 'force') !== 'true' &&
      (delivery.pendingEvents > 0 || delivery.corruptEvents.length > 0)
    ) {
      fail(
        `Profile ${profile.id} has ${delivery.pendingEvents} pending and ${delivery.corruptEvents.length} corrupt event(s). Retry sync or pass --force=true.`,
      );
    }
    const credential = loadProfileConfig(profile.id).connection;
    if (!apply) {
      console.log(`Dry run disconnect for ${profile.id}. Nothing was written.`);
      console.log('Would revoke this connection, then remove only its exact owned native entry, hooks and local artifacts.');
      return;
    }
    if (credential?.client === 'oauth-local') {
      const result = await disconnectOwnedProfile({ root: cwd, profileId: profile.id,
        nativeFile: terminalNativePath(profile.config.target === 'codex' ? 'codex' : 'claude-code') });
      if (!result.disconnected) {
        console.error(`Disconnect UNCONFIRMED (${result.reason}). ${result.revoked ? 'Remote revocation confirmed; local cleanup requires review.' : 'Remote revocation is unconfirmed.'} Private retry state was retained. Retry the same command or review Agent connections.`);
        process.exitCode = 1;
        return;
      }
      console.log(`Disconnected and revoked local adapter profile ${profile.id}.`);
      if (result.retained.length) console.log(`Preserved for review: ${result.retained.join(', ')}.`);
    } else {
      const result = uninstallAdapter({ root: cwd, profileId: profile.id, apply: true });
      console.log(`Removed local adapter profile ${profile.id}. Remote installation was not revoked; review Agent connections.`);
      if (result.preservedFiles.length) console.log(`Preserved unowned files: ${result.preservedFiles.join(', ')}.`);
    }
  } catch (error) {
    fail(requestError(error));
  }
}
// #endregion acceptance:devices

function help(): void {
  console.log(`STMA local control-plane CLI ${VERSION}

Environment:
  STMA_URL=http://localhost:3000
  STMA_TOKEN=stma_...

Commands:
  stma serve [--port 3000] [--host 127.0.0.1] [--data DIR]
             Run a private instance on this machine — embedded database, no setup.
  stma bridge [--profile ID] [--once] [--poll] [--desktop] [--preflight] [--share-runtime]
             Listen to project events. Notifications only by default. Preflight uses local handoff-manifest flags.
             With project and device consent: --respond codex|claude-code --runtime-executable PATH
             --model MODEL [--questions [--question-context] [--checkpoint-context]] [--review-path FILE] (repeat for each authorized source file).
             --checkpoint-context returns only an approved @checkpoint summary, without a model turn.
             --question-context allows approved Work and Knowledge excerpts to reach the model provider.
  stma bridge --respond claude-code|codex --reviewed-only --questions [--question-context] [--checkpoint-context]
             Select one or both contexts. Returns only an owner decision or a time-limited checkpoint.
             No provider credentials, model or executable required.
  stma mcp-channel --enable [--profile ID] [--max-per-hour 6]
             Optional stdio references for Claude Code. Host channel approval and model costs apply.
  stma watch [--interval 30] [--live]
             Say when work is handed to you, while you are not at the keyboard.
  stma branch guard install [--branch BRANCH] [--apply] | uninstall [--apply] | status
             Opt-in git pre-commit hook: refuse a commit on any branch but this checkout's.
             A local hook, not a lock: git commit --no-verify skips it.
  stma branch allow BRANCH | --current | --clear
             Change the branch this checkout commits on (published to its live STMA runs).
  stma branch check
             What the hook runs; exits 1 when HEAD is on another branch.
  stma agent register --name NAME [--client generic] [--role implementer|reviewer|tester|planner|ops]
  stma run start --team TEAM [--project PROJECT] [--task KEY] [--scope path]
                 [--attempt-group KEY] [--request-id UUID]
                 A pending request is frozen before networking and reused after a lost response.
                 Use --discard-pending=true only to declare a deliberately new logical start.
  stma run heartbeat [--status active|waiting|blocked]
                     [--used-pct N] [--resets-at ISO] [--quota-label TEXT]
                     [--quota-source measured|estimate]
                     report your own vendor allowance; STMA answers with when to hand off
  stma run finish [--status completed|failed]
  stma run list [--team TEAM]
  stma run exec --team TEAM [run options] -- <agent command>
  stma policy publish --team TEAM [--project PROJECT] [--file policy.json]
  stma policy pull --team TEAM [--project PROJECT] [--apply]
  stma knowledge receipt --context UUID --manifest SHA256
                         explicitly report a context after this client applied it; never compliance
  stma env skills [--scan FILE --scanner-key PUBLIC_KEY]     local inventory and static checks
  stma env surface [--profile ID] [--catalog FILE] [--scan FILE --scanner-key PUBLIC_KEY]
  stma env baseline --team TEAM --project PROJECT [--surface] [--catalog FILE]
  stma env preflight --team TEAM --project PROJECT [--surface] [--catalog FILE]
             Include --scan FILE --scanner-key PUBLIC_KEY with baseline or preflight to check local signed reports.
  stma portable enable --team TEAM --project PROJECT --name AGENT [--client generic] [--apply]
  stma portable status | disable --apply
  stma refresh --run ID --summary TEXT [--context-pct N] [--profile ID] [handoff-manifest options]
             Save a clean self-handoff. With measured context below 70%, leave the run active.
             This ends the run. Start a fresh session on the same installation to resume.
  stma check-semantic --left FULL_SHA --right FULL_SHA
             Local trial merge and changed declaration review for JS, TS, TSX and Python.
             Exit 1 on findings or a text conflict and 2 for an incomplete scan.
  stma trailer --work ID --revision N --run ID [--checkpoint ID]
  stma trailer --check FULL_SHA [--profile ID] [--team TEAM --project PROJECT]
             Print identifiers to include in a commit message.
  stma worktree review --base FULL_START_COMMIT
             Show changes, local files and commits ahead of the cached upstream. Exit 2 on warnings.
  stma verify --base FULL_SHA [--head FULL_SHA]
  stma verify --run ID --profile ID
             At the Git root, compare two commits (head defaults to HEAD). Print one
             code artifact for submit_work, with paths and local review signals.
             Ignores uncommitted changes. No upload, patch text or acceptance decision.
  stma handoff-manifest [--fixture PATH] [--schema PATH] [--seed PATH] [--lockfile PATH]
                        [--env-name NAME] [--runtime NAME=VERSION] [--sdk NAME=VERSION]
             At the Git root, print local reproducibility JSON for a checkpoint or resume.
             Repeat flags as needed. Use relative paths with / and non-secret files only.
             Includes known root lockfiles, Node, platform, architecture and time zone.
             Checks selected names in the process environment. No upload or dotenv loading.
  stma connect CODE --server HTTPS_ORIGIN
             Run in a terminal at a Git checkout root with the command from Agent connections:
             adds the Claude Code (this checkout) or Codex (user config) MCP entry and the
             checkout's local hooks as ONE installation.
             Shows the workspace and project and asks first. Never paste the code into an agent.
  stma connect --recover
             Report and clean up an interrupted setup in the original checkout and client profile.
  stma adapter install --target claude-code|codex|cursor --team TEAM [--project PROJECT]
                       [--profile ID] [--name NAME] [--role ROLE] [--command stma]
                       [--policy=false] [--preflight=false] [--replace=true] [--apply]
  stma adapter activate --target claude-code|codex --team TEAM --project PROJECT
                        --server HTTPS_ORIGIN [--name NAME]
             Approve a separate local adapter OAuth identity, then install project hooks.
  stma adapter status [--profile ID]
  stma adapter doctor [--profile ID]
  stma adapter repair [--profile ID] [--command stma] [--pin-runtime] [--apply]
  stma adapter disconnect --profile ID [--force=true] [--apply]
  stma version [--server]   this CLI's version, and optionally the server's

Managed local worker (built CLI, from a canonical dedicated Git checkout):
  stma worker configure --server HTTPS_ORIGIN --runtime-executable ABSOLUTE_RUNTIME_PATH
                        --api-key-env ENV_NAME --dedicated
                        [--runtime claude-print-v1|codex-read-only-v1]
                        [--model MODEL_ID] (required for Codex; stored per checkout)
                        [--max-runtime-seconds N] [--max-turns N] [--max-usd N] [--profile ID]
             Registers a disabled target. Experimental Codex read-only requires Windows,
             the complete native CLI 0.166.0 package and separate elevated sandbox setup; it has not completed
             end-to-end acceptance. One outer turn is not a tool-call or token limit.
             status/doctor show requested model selection, not provider confirmation.
             Use a provider API-key env var;
             the selected STMA CLI profile supplies separate worker authentication.
             The installation owner must review and enable the target in Agent connections.
  stma worker <start|status|doctor|pause|resume|stop|disable>
  stma worker start --allow-followups   opt into separately approved conditional starts (Claude with --max-usd)
             The worker runs in this foreground process. It accepts API-key auth only;
             subscription login is not used.
  stma worker service-install --apply   install a per-user login service (opt in)
  stma worker <service-status|service-start|service-stop|service-uninstall>
             A service requires credentials already available in its login environment.
             It does not wake the machine. Stop requests graceful worker shutdown.
`);
}

/**
 * Both halves of the answer, because the useful version is never one number.
 * `--server` asks the instance this checkout is pointed at, without a token:
 * /health is public, and being unable to say what you are talking to is the
 * state this command exists to end.
 */
async function version(flags: Flags): Promise<void> {
  console.log(`stma ${VERSION}`);
  if (!flags.has('server')) return;
  const server = (process.env.STMA_URL ?? loadConfig().server ?? 'http://localhost:3000').replace(/\/$/, '');
  try {
    const res = await fetch(`${server}/health`, { signal: AbortSignal.timeout(5_000) });
    const health = (await res.json()) as { version?: string };
    console.log(`server ${health.version ?? 'unknown'} (${server})`);
    if (health.version && health.version !== VERSION) {
      console.log('note: client and server versions differ — features added since the older one will be missing.');
    }
  } catch (error) {
    console.log(`server unreachable (${server}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---------------------------------------------------------------- branch guard

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Tell STMA what the branch guard did, on the live runs this checkout's hooks
 * hold. Best effort and bounded: the guard decides on the machine, a commit is
 * never held up by the server, and a checkout with no STMA connection reports
 * nothing (`cli/src/branchGuard.ts`).
 */
async function reportBranchGuard(
  top: string,
  body: { event: 'set' | 'cleared' | 'refused'; branch: string | null; current?: string | null },
): Promise<number> {
  const targets: Array<{ config: LocalConfig; runId: string }> = [];
  // Read from the checkout's top, not the directory the command ran in: a
  // hook runs at the top, a person may run `stma branch allow` anywhere in it.
  let ids: string[] = [];
  try {
    ids = adapterProfileIds(top);
  } catch {
    return 0;
  }
  for (const id of ids) {
    try {
      const file = adapterProfilePaths(top, id).statePath;
      if (!existsSync(file)) continue;
      const config = JSON.parse(readFileSync(file, 'utf8')) as LocalConfig;
      for (const runId of new Set(Object.values(config.adapterRuns ?? {}))) {
        if (RUN_ID.test(runId)) targets.push({ config, runId });
      }
    } catch {
      /* an unreadable profile reports nothing; doctor names it */
    }
  }
  let sent = 0;
  const reports = Promise.all(
    targets.slice(0, 5).map(({ config, runId }) =>
      apiRequest(config, `/api/agent/runs/${runId}/branch-guard`, { method: 'POST', body: JSON.stringify(body) }, 1_500).then(
        () => { sent += 1; },
        () => undefined,
      ),
    ),
  );
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([reports, new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_500); })]);
  if (timer) clearTimeout(timer);
  return sent;
}

async function branchCommand(action: string | undefined, rest: string[]): Promise<void> {
  let top = '';
  try {
    top = checkoutTop(cwd);
  } catch {
    fail('Run this inside a git checkout.');
  }
  if (action === 'check') {
    // The hook's body: silent when there is nothing to say, exit 1 with the
    // reason when the commit lands on another branch than the expected one.
    const decision = decideCommit(readGuard(top), currentBranch(top));
    if (decision.ok) return;
    console.error(decision.message);
    await reportBranchGuard(top, { event: 'refused', branch: decision.expected, current: decision.current });
    process.exit(1);
  }
  if (action === 'allow') {
    const positional = rest[0] && !rest[0].startsWith('--') ? rest[0] : undefined;
    const { flags } = parseFlags(positional ? rest.slice(1) : rest);
    if (one(flags, 'clear') === 'true') {
      const removed = clearGuard(top);
      console.log(removed ? 'This checkout no longer expects commits on one branch.' : 'No expected branch was set here.');
      if (removed) await reportBranchGuard(top, { event: 'cleared', branch: null });
      return;
    }
    const wanted = positional ?? (one(flags, 'current') === 'true' ? currentBranch(top).branch ?? undefined : undefined);
    if (!wanted) fail('Name the branch: stma branch allow BRANCH (or --current, or --clear).');
    const branch = validBranchName(top, wanted);
    if (!branch) fail(`"${wanted}" is not a branch name git accepts.`);
    writeGuard(top, branch, 'allow');
    console.log(`Commits in this checkout are expected on "${branch}".`);
    const location = hookLocation(top);
    if (!location.ours) {
      console.log(
        location.exists
          ? `Nothing enforces it yet: the pre-commit hook here (${location.file}) is not the STMA guard. Add "stma branch check" to it.`
          : 'Nothing enforces it yet: run stma branch guard install --apply to add the pre-commit hook.',
      );
    }
    const sent = await reportBranchGuard(top, { event: 'set', branch });
    if (sent) console.log(`Recorded on ${sent} live STMA run(s) in this checkout.`);
    return;
  }
  if (action === 'guard') {
    const sub = rest[0];
    const { flags } = parseFlags(rest.slice(1));
    const apply = one(flags, 'apply') === 'true';
    const location = hookLocation(top);
    const state = readGuard(top);
    const head = currentBranch(top);
    if (sub === 'status') {
      console.log(`Expected branch: ${state ? `${state.branch} (set ${state.setAt} by stma branch ${state.setBy === 'install' ? 'guard install' : 'allow'})` : 'none'}`);
      console.log(`HEAD: ${head.branch ?? 'detached'}${head.rebase ? ' (rebase in progress)' : ''}`);
      console.log(`Pre-commit hook: ${location.ours ? `STMA guard at ${location.file}` : location.exists ? `another hook at ${location.file}; it does not run the guard unless it calls stma branch check` : 'not installed'}`);
      if (location.managed) console.log('core.hooksPath is set: a hook manager (husky, lefthook) owns the hooks directory.');
      if (state && location.ours) console.log(decideCommit(state, head).ok ? 'A commit here would be allowed.' : 'A commit here would be refused.');
      return;
    }
    if (sub === 'install') {
      const wanted = one(flags, 'branch') ?? head.branch ?? undefined;
      if (!wanted) fail('HEAD is detached. Check out the branch the work belongs on, or pass --branch BRANCH.');
      const branch = validBranchName(top, wanted);
      if (!branch) fail(`"${wanted}" is not a branch name git accepts.`);
      if (location.exists && !location.ours) {
        fail(
          `A pre-commit hook already exists at ${location.file}${location.managed ? ' (core.hooksPath is set, so a hook manager such as husky may own it)' : ''}. ` +
            `STMA leaves it as it is. Add the line "stma branch check" to that hook, then run: stma branch allow ${branch}`,
        );
      }
      if (location.managed && !location.ours) {
        fail(
          `core.hooksPath points at ${location.directory}: a hook manager such as husky or lefthook, or a hooks directory shared by every repository, owns it, and STMA does not write there. ` +
            `Add the line "stma branch check" to its pre-commit hook, then run: stma branch allow ${branch}`,
        );
      }
      if (!apply) {
        console.log('STMA branch guard (dry run). With --apply it will:');
        console.log(`  - expect commits in this checkout on "${branch}"`);
        console.log(`  - ${location.ours ? 'replace the STMA' : 'write a'} pre-commit hook at ${location.file}`);
        if (location.shared) console.log('    (shared by every worktree of this repository; a worktree with no expected branch commits as before)');
        console.log("  - keep a copy of this CLI in .stma/ for the hook to run, and add /.stma/ to git's local exclude file");
        console.log('The hook refuses a commit on any other branch. It is a local git hook, not a lock: git commit --no-verify skips it.');
        console.log('Run again with --apply.');
        return;
      }
      let pinned = { command: '', runtime: '' };
      try {
        pinned = pinGuardRuntime(top, fileURLToPath(import.meta.url));
        writeGuardHook(location, pinned);
      } catch (error) {
        fail(`The guard was not installed: ${(error as Error).message}`);
      }
      writeGuard(top, branch, 'install');
      console.log(`Installed. Commits in this checkout are expected on "${branch}"; the pre-commit hook refuses any other branch.`);
      if (location.shared) console.log('The hooks directory is shared by every worktree of this repository: run stma branch allow in another worktree to hold it too.');
      console.log('Change it with stma branch allow BRANCH. Remove it with stma branch guard uninstall --apply. git commit --no-verify skips it.');
      const sent = await reportBranchGuard(top, { event: 'set', branch });
      if (sent) console.log(`Recorded on ${sent} live STMA run(s) in this checkout.`);
      return;
    }
    if (sub === 'uninstall') {
      if (!location.ours && !state) {
        console.log(location.exists ? `The pre-commit hook at ${location.file} is not the STMA guard; it was left as it is.` : 'No STMA branch guard is installed here.');
        return;
      }
      if (!apply) {
        console.log(`Dry run. With --apply: ${location.ours ? `remove ${location.file}, ` : ''}forget the expected branch. Run again with --apply.`);
        return;
      }
      const removed = removeGuardHook(location);
      const cleared = clearGuard(top);
      console.log(`${removed ? 'Removed the pre-commit hook. ' : ''}${cleared ? 'This checkout no longer expects one branch.' : ''}`.trim());
      if (cleared) await reportBranchGuard(top, { event: 'cleared', branch: null });
      return;
    }
  }
  fail('Usage: stma branch guard install|uninstall|status [--branch BRANCH] [--apply] · stma branch allow BRANCH|--current|--clear · stma branch check');
}

function portableDeny(reason: string) {
  writeFileSync(1, JSON.stringify({ decision: 'deny', reason }) + '\n');
}

function nativeAlreadyEnabled(root: string): boolean {
  const profiles = [loadAdapterProfile(root), ...adapterProfileIds(root).map((id) => loadAdapterProfile(root, id))];
  return profiles.some((profile) => profile && (profile.source === 'legacy' || installedHookCount(root, profile.config) > 0));
}

function configurePortable(action: string | undefined, flags: Flags) {
  if (!action || !['enable', 'disable', 'status'].includes(action)) fail('Use stma portable enable, disable or status.');
  const root = realpathSync(cwd);
  const existing = readPortableBinding(root);
  if (action === 'status') {
    console.log(!existing ? 'Portable hooks are disabled.' : nativeAlreadyEnabled(root)
      ? 'Portable hooks are paused while native STMA hooks are installed.'
      : `Portable hooks enabled for ${existing.profile.config.team}/${existing.profile.config.project}. Check client support separately.`);
    return;
  }
  const apply = one(flags, 'apply') === 'true';
  if (action === 'disable') {
    if (existing && apply) atomicWriteJson(bindingLocation(root)!.file, null);
    console.log(apply ? 'Portable hooks disabled. Private delivery state retained.' : 'Run with --apply to disable portable hooks.');
    return;
  }
  if (existing) fail('Disable the existing portable connection first.');
  if (nativeAlreadyEnabled(root)) fail('Native STMA hooks already handle this checkout.');
  const checkout = gitContext();
  if (!checkout.worktree || realpathSync(checkout.worktree) !== root || !checkout.repositoryIdentity) fail('Run at the root of a checkout with a supported origin.');
  const team = required(flags, 'team'), project = required(flags, 'project'), agentName = required(flags, 'name');
  if ([team, project, agentName].some((value) => !value.trim() || value.length > 120 || /[\x00-\x1f]/.test(value))) fail('Invalid portable profile field.');
  const target = one(flags, 'client') ?? 'generic';
  if (target !== 'generic' && target !== 'codex' && target !== 'claude-code') fail('Use generic, codex or claude-code.');
  const url = new URL(one(flags, 'server') ?? process.env.STMA_URL ?? 'https://stma.ai');
  if (url.href !== url.origin + '/' || (url.protocol !== 'https:' && !(url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) fail('Use a trusted HTTPS origin or a local server.');
  const server = url.origin;
  console.log(`Portable Agent Plugins 1.1 hooks for ${root} with ${team}/${project} on ${server}. The handler uses STMA_TOKEN at runtime.`);
  if (!apply) { console.log('Run with --apply to enable.'); return; }
  const location = bindingLocation(root, true)!;
  const id = 'portable-' + randomUUID();
  const binding: PortableBinding = { root, identity: location.identity, server, directory: location.directory,
    profile: { id, source: 'portable', config: { profileId: id, schemaVersion: 2, target,
      team, project, agentName, applyPolicy: false, preflight: false, writeGuard: true } } };
  portable.run(binding, () => updateProfileConfig(id, () => ({ server, agentName, clientType: target })));
  atomicWriteJson(location.file, binding);
}

async function runPortableHook() {
  const payload = readHookPayload();
  if (typeof payload.cwd !== 'string' || !path.isAbsolute(payload.cwd)) return;
  const binding = readPortableBinding(payload.cwd);
  if (!binding) return;
  const previous = cwd;
  try {
    cwd = binding.root;
    if (nativeAlreadyEnabled(cwd)) return;
    const event = portableEvent(cwd, payload);
    if (!event) return;
    const flags: Flags = new Map([['event', [event.type]]]);
    await portable.run(binding, () => withHookRuntime(event.type, () =>
      adapterHook(flags, event.payload, 'claims' in event ? event.claims : undefined)));
  } catch {
    if (payload.hook_event_name === 'PreToolUse') portableDeny('STMA could not check this operation. Verify the portable connection.');
    else console.error('[stma] Portable lifecycle check failed.');
  } finally { cwd = previous; }
}

export async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const [group, action, ...rest] = argv;
  if (group === 'portable-hook') return runPortableHook();
  if (group === 'portable') return configurePortable(action, parseFlags(rest).flags);
  // `serve` takes no action word — it is the command somebody runs before they
  // know anything about the tool — so its flags are parsed before the generic
  // pass, which would otherwise choke on the bare value in `serve --port 3000`.
  // Same shape as `serve`: no action word, so its flags are parsed before the
  // generic pass, which treats a bare value as an unexpected argument.
  if (group === 'version' || group === '--version' || group === '-v') {
    return version(parseFlags(argv.slice(1)).flags);
  }
  if (group === 'bridge' || group === 'mcp-channel') return bridgeCommand(argv.slice(1), group === 'mcp-channel');
  if (group === 'watch' && argv.includes('--live')) return bridgeCommand(['--desktop', ...argv.slice(1).filter(v => v !== '--live')]);
  if (group === 'watch') return watch(parseFlags(argv.slice(1)).flags);
  if (group === 'refresh') {
    const checkout = terminalGitContext();
    if (!checkout) fail('Run stma refresh at the root of a Git checkout.');
    const opts = (() => {
      try { return refreshOptions(argv.slice(1)); }
      catch { return fail('Use stma refresh --run ID --summary "progress and next step" with optional --profile and manifest inputs.'); }
    })();
    const config = opts.profile ? loadProfileConfig(opts.profile) : loadConfig();
    try {
      const result = await refreshSession(checkout.root, opts, gitContext, async (method, params) => {
        const rpc = await apiRequest<{ result?: unknown }>(config, '/mcp', {
          method: 'POST', headers: { accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
        });
        if (!rpc.result) throw new Error('No MCP reply.');
        return rpc.result;
      });
      console.log(JSON.stringify(result));
      if (!result.transferred && result.reason !== 'below_threshold') process.exitCode = 1;
    } catch {
      fail('Could not confirm the self-handoff. Check the inbox and retry with unchanged inputs.');
    }
    return;
  }
  if (group === 'check-semantic') {
    try {
      const report = await checkSemantic(cwd, argv.slice(1));
      console.log(JSON.stringify(report));
      process.exitCode = !report.complete ? 2 : report.text_conflict || report.finding_count ? 1 : 0;
    } catch {
      console.error('Use stma check-semantic --left FULL_SHA --right FULL_SHA with two local commits, a single merge base and Git 2.38+.');
      process.exitCode = 2;
    }
    return;
  }
  if (group === 'trailer') {
    const { flags } = parseFlags(argv.slice(1));
    if (flags.has('check')) {
      const checkout = terminalGitContext();
      const remote = safeRepositoryRemote(shell('git', ['remote', 'get-url', 'origin']) ?? '');
      if (!checkout || !remote || [...flags.keys()].some(key => !['check', 'team', 'project', 'profile'].includes(key)))
        fail('Use stma trailer --check FULL_SHA at a checkout root with a network origin.');
      const profile = one(flags, 'profile'), config = profile ? loadProfileConfig(profile) : loadConfig();
      const team = one(flags, 'team'), project = one(flags, 'project');
      try {
        const checked = await checkTrailer(checkout.root, canonicalRepositoryIdentity(remote), required(flags, 'check'), async commit_sha => {
          const rpc = await apiRequest<{ result?: { isError?: boolean; content?: { text?: string }[] } }>(config, '/mcp', {
            method: 'POST', headers: { accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call',
              params: { name: 'history_for', arguments: { team, project, commit_sha, limit: 10 } } }),
          });
          if (!rpc.result || rpc.result.isError) throw new Error('History unavailable.');
          return JSON.parse(rpc.result.content?.[0]?.text ?? '');
        });
        console.log(JSON.stringify(checked));
        if (!checked.linked) process.exitCode = 2;
      } catch (error) {
        fail(error instanceof VerifyError ? error.message : 'Could not read STMA history. Check the credential and project.');
      }
      return;
    }
    const work = required(flags, 'work'), run = required(flags, 'run'), rev = required(flags, 'revision');
    const checkpoint = one(flags, 'checkpoint');
    if (!RUN_ID_SHAPE.test(work) || !RUN_ID_SHAPE.test(run) || !/^[1-9][0-9]{0,8}$/.test(rev) ||
        (checkpoint !== undefined && !RUN_ID_SHAPE.test(checkpoint))) fail('Use complete UUIDs and a positive revision number.');
    console.log([`STMA-Work: ${work}`, `STMA-Revision: ${rev}`, `STMA-Run: ${run}`,
      ...(checkpoint ? [`STMA-Checkpoint: ${checkpoint}`] : [])].join('\n'));
    return;
  }
  if (group === 'worktree' && action === 'review') {
    try {
      const report = reviewWorktree(cwd, rest);
      console.log(JSON.stringify(report, null, 2));
      if (report.warnings.length) process.exitCode = 2;
      return;
    } catch (error) {
      fail(error instanceof VerifyError ? error.message : 'Could not review the local worktree.');
    }
  }
  if (group === 'verify') {
    try {
      const checkout = terminalGitContext();
      if (!checkout) fail('Run stma verify at the root of a Git checkout.');
      const remote = safeRepositoryRemote(shell('git', ['remote', 'get-url', 'origin']) ?? '');
      if (!remote) fail('A network origin is required to identify the repository.');
      if (argv.includes('--run')) {
        const { flags } = parseFlags(argv.slice(1));
        const runId = required(flags, 'run');
        const saved = loadProfileConfig(required(flags, 'profile')).stopVerification;
        const parsed = workArtifactSchema.safeParse(saved?.artifact);
        if (!RUN_ID_SHAPE.test(runId) || saved?.runId !== runId || !parsed.success || parsed.data.kind !== 'code' ||
            !parsed.data.integrity || parsed.data.commit_sha !== gitPosition().headSha ||
            parsed.data.repository_identity !== canonicalRepositoryIdentity(remote) || !gitContext().worktreeClean ||
            [...flags.keys()].some((key) => !['run', 'profile'].includes(key))) fail('No current local comparison for that run. Use stma verify --base FULL_SHA.');
        console.log(JSON.stringify(parsed.data));
      } else console.log(JSON.stringify(verifyDelivery(checkout.root, remote, argv.slice(1))));
    } catch (error) {
      fail(error instanceof VerifyError ? error.message : 'Could not inspect the local Git commits.');
    }
    return;
  }
  if (group === 'handoff-manifest') {
    const checkout = terminalGitContext();
    if (!checkout) fail('Run stma handoff-manifest at the root of a Git checkout.');
    try {
      console.log(JSON.stringify(handoffManifest(checkout.root, argv.slice(1))));
    } catch (error) {
      fail(requestError(error));
    }
    return;
  }
  // `connect CODE --server …`: the code is positional because it is pasted, not typed.
  if (group === 'connect') {
    const positional = action && !action.startsWith('--') ? action : undefined;
    return connectCheckout(positional, parseFlags(positional ? rest : argv.slice(1)).flags);
  }
  if (group === 'serve') {
    const serveFlags = parseFlags(argv.slice(1)).flags;
    const port = Number(one(serveFlags, 'port') ?? 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      fail(`--port must be a port number (got ${one(serveFlags, 'port')}).`);
    }
    return serve({
      port,
      host: one(serveFlags, 'host') ?? '127.0.0.1',
      dataDir: one(serveFlags, 'data') ?? defaultDataDir(),
    });
  }
  // `branch allow NAME`: the branch is positional, like the connect code.
  if (group === 'branch') return branchCommand(action, rest);
  const { flags, passthrough } = parseFlags(rest);
  if (group === 'worker') return workerCommand(action, flags, {
    sourceFile: fileURLToPath(import.meta.url),
    connect: async (profile, server) => connection({ ...(profile ? loadProfileConfig(profile) : loadConfig()), ...(server ? { server } : {}) }),
  });
  if (group === 'agent' && action === 'register') return register(flags);
  if (group === 'run' && action === 'start') return void (await startRun(flags));
  if (group === 'run' && action === 'heartbeat') return heartbeat(flags);
  if (group === 'run' && action === 'finish') return finish(flags);
  if (group === 'run' && action === 'list') return listRuns(flags);
  if (group === 'run' && action === 'exec') return execRun(flags, passthrough);
  if (group === 'policy' && action === 'publish') return publishPolicy(flags);
  if (group === 'policy' && action === 'pull') return pullPolicy(flags);
  if (group === 'knowledge' && action === 'receipt') return reportKnowledgeReceipt(flags);
  if (group === 'env' && action === 'skills') return skillInventory(flags);
  if (group === 'env' && action === 'surface') return environment(flags, 'surface');
  if (group === 'env' && action === 'baseline') return environment(flags, 'baseline');
  if (group === 'env' && action === 'preflight') return environment(flags, 'preflight');
  if (group === 'adapter' && action === 'install') return adapterInstall(flags);
  if (group === 'adapter' && action === 'activate') return adapterActivate(flags);
  if (group === 'adapter' && action === 'hook') return withHookRuntime(required(flags, 'event'), () => runNativeHook(flags));
  if (group === 'adapter' && action === 'status') return adapterStatus(flags);
  if (group === 'adapter' && action === 'doctor') return adapterDoctor(flags);
  if (group === 'adapter' && action === 'repair') return adapterRepair(flags);
  if (group === 'adapter' && (action === 'disconnect' || action === 'uninstall')) {
    return adapterDisconnect(flags);
  }
  help();
}

export function isCliEntrypoint(moduleUrl: string, argvEntry: string | undefined): boolean {
  if (!argvEntry) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(path.resolve(argvEntry));
  } catch {
    return false;
  }
}

if (isCliEntrypoint(import.meta.url, process.argv[1])) {
  await main();
}
