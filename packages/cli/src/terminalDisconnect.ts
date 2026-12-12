import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adapterProfileIds, adapterProfilePaths, loadAdapterProfile, ownedAdapterHooks, targetPath, uninstallAdapter } from './adapters.js';
import { claudeEntryBearer, removeClaudeEntry } from './claudeConfig.js';
import { codexEntryBearer, hasCodexEntry, removeCodexEntry, writeCodexConfig } from './codexConfig.js';
import { credentialPath, forgetLocalCredential, localCredentialForDisconnect, recordLocalCredentialRevocation, revokeLocalAdapterCredential, revokeTerminalCredential } from './oauthLocal.js';
import { readSetupRecord, setupDigest, setupFile, TerminalSetup } from './terminalSetup.js';

export interface NativeArtifacts {
  version: 1;
  nativeConfig: string;
  bearerDigest: string;
  nativeWasAbsent: boolean;
  runtimeDigest: string;
  previousRuntimeDigests?: string[];
  hookWasAbsent: boolean;
  hookDigest: string;
  exclude?: { file: string; beforeDigest: string; afterDigest: string; suffix: string };
}
interface State { server?: string; mcpAlias?: string; connection?: { client: string; alias: string }; nativeArtifacts?: NativeArtifacts }
export interface DisconnectResult { disconnected: boolean; revoked: boolean; retained: string[]; reason?: string }

/** An explicit repair owns its new definitions; older verified runtime copies remain tracked. */
export function repairedNativeArtifacts(artifacts: NativeArtifacts | undefined, hooks: Record<string, unknown>, profileId: string, runtimeDigest?: string): NativeArtifacts | undefined {
  if (!artifacts) return undefined;
  const previous = [...new Set([...(artifacts.previousRuntimeDigests ?? []), ...(runtimeDigest && runtimeDigest !== artifacts.runtimeDigest ? [artifacts.runtimeDigest] : [])])].filter((digest) => /^[a-f0-9]{64}$/.test(digest));
  return { ...artifacts, hookDigest: setupDigest(JSON.stringify(ownedAdapterHooks(hooks, profileId))),
    ...(runtimeDigest ? { runtimeDigest } : {}), ...(previous.length ? { previousRuntimeDigests: previous } : {}) };
}

/** Remote failure leaves the private profile, credential and hooks intact for a retry. */
export async function disconnectOwnedProfile(options: {
  root: string; profileId: string; nativeFile: string; home?: string;
  revoke?: () => Promise<boolean>; forget?: () => void;
}): Promise<DisconnectResult> {
  const { root: requestedRoot, profileId, nativeFile } = options;
  const root = realpathSync.native(requestedRoot);
  const home = options.home ?? os.homedir();
  const profile = loadAdapterProfile(root, profileId);
  if (!profile) throw new Error('Unknown adapter profile.');
  const paths = adapterProfilePaths(root, profileId);
  const profileBackup = setupFile(paths.adapterPath);
  const stateBackup = setupFile(paths.statePath);
  const state = JSON.parse(stateBackup?.toString('utf8') ?? '{}') as State;
  const restoreRetryState = () => {
    for (const directory of [path.join(root, '.stma'), path.join(root, '.stma', 'profiles'), paths.directory]) {
      if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
      const stat = lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Retry state directory changed; preserve the private credential for review.');
    }
    for (const [file, content] of [[paths.adapterPath, profileBackup], [paths.statePath, stateBackup]] as const) {
      if (!content) continue;
      try { writeFileSync(file, content, { flag: 'wx', mode: 0o600 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
  };
  if (state.connection?.client !== 'oauth-local' || !state.server) throw new Error('This profile has no locally owned revocable credential.');
  const credentialId = state.connection.alias;
  const revocationScope = { server: state.server, checkout: setupDigest(root), nativeConfig: setupDigest(nativeFile), profile: profileId, alias: state.mcpAlias ?? '' };
  const credential = localCredentialForDisconnect(credentialId, revocationScope, home);
  const { terminal, bearer } = credential;
  const artifacts = state.nativeArtifacts;
  if (artifacts && (artifacts.version !== 1 || artifacts.nativeConfig !== setupDigest(nativeFile) || !bearer || artifacts.bearerDigest !== setupDigest(bearer))) {
    return { disconnected: false, revoked: false, retained: ['profile and private credential'], reason: 'native_configuration_changed' };
  }
  const revoked = credential.revocationConfirmed || await (options.revoke ?? (() => terminal
    ? revokeTerminalCredential(credentialId, home, 'disconnected', false)
    : revokeLocalAdapterCredential(credentialId, home, false)))();
  if (!revoked) return { disconnected: false, revoked: false, retained: ['profile, hooks, native MCP entry and private credential'], reason: 'revocation_unconfirmed' };
  if (!credential.revocationConfirmed) recordLocalCredentialRevocation(credentialId, revocationScope, credential.digest, home);
  const retained: string[] = [];
  const hookPath = targetPath(root, profile.config.target);
  const currentHooks = setupFile(hookPath);
  const currentOwned = currentHooks ? ownedAdapterHooks(JSON.parse(currentHooks.toString('utf8')), profileId) : {};
  if (artifacts && Object.keys(currentOwned).length && setupDigest(JSON.stringify(currentOwned)) !== artifacts.hookDigest) {
    return { disconnected: false, revoked: true, retained: ['modified hook definitions and retryable private profile'], reason: 'owned_hooks_changed' };
  }
  if (terminal && bearer && state.mcpAlias) {
    const file = path.join(paths.directory, 'disconnect.json');
    const fields = { target: profile.config.target as 'claude-code' | 'codex', alias: state.mcpAlias, profile: profileId, server: state.server };
    const existing = readSetupRecord(file);
    if (existing && ((existing.checkout !== setupDigest(root) && existing.checkout !== setupDigest(requestedRoot)) || existing.nativeConfig !== setupDigest(nativeFile) || existing.credentialPath !== setupDigest(credentialPath(credentialId, home)) || existing.alias !== state.mcpAlias || existing.server !== state.server)) throw new Error('Disconnect recovery belongs to a different connection.');
    const setup = existing ? new TerminalSetup(file, existing, root, credentialPath(credentialId, home), nativeFile)
      : TerminalSetup.begin(file, root, credentialPath(credentialId, home), nativeFile, fields);
    setup.withNativeConfigLock(() => {
      const before = setupFile(nativeFile); if (!before) return;
      const source = before.toString('utf8'); const endpoint = state.server + '/mcp';
      const owned = fields.target === 'claude-code' ? claudeEntryBearer(source, root, fields.alias, endpoint, requestedRoot) : codexEntryBearer(source, fields.alias, endpoint);
      if (owned === undefined) return;
      if (owned !== bearer) { retained.push('modified native MCP entry'); return; }
      const next = fields.target === 'claude-code' ? removeClaudeEntry(source, root, fields.alias, endpoint, setupDigest(bearer), requestedRoot) : removeCodexEntry(source, fields.alias);
      if (next === undefined || (fields.target === 'codex' && hasCodexEntry(next, fields.alias))) { retained.push('modified native MCP entry'); return; }
      if (artifacts?.nativeWasAbsent && (next.trim() === '{}' || !next.trim())) {
        if (!setupFile(nativeFile)?.equals(before)) throw new Error('Native configuration changed during disconnect.');
        unlinkSync(nativeFile);
      } else writeCodexConfig(nativeFile, next, before);
    });
    setup.finish();
  }
  try {
    const uninstalled = uninstallAdapter({ root, profileId, apply: true });
    if (uninstalled.preservedFiles.length) retained.push('unowned profile files');
  } catch {
    restoreRetryState();
    return { disconnected: false, revoked: true, retained: ['private profile and credential for retry'], reason: 'local_cleanup_unconfirmed' };
  }
  try {
    if (artifacts?.hookWasAbsent) {
      const hooks = setupFile(hookPath);
      if (hooks) {
        const parsed = JSON.parse(hooks.toString('utf8'));
        if (Object.keys(parsed).every((name) => name === 'hooks') && Object.values(parsed.hooks ?? {}).every((entries) => Array.isArray(entries) && entries.length === 0)) {
          if (setupFile(hookPath)?.equals(hooks)) unlinkSync(hookPath);
        }
      }
    }
  } catch { retained.push('unreadable/modified hook settings'); }
  try {
    if (artifacts) {
      let siblingHooksUnverified = false;
      const runtimeDigests = [...new Set([artifacts.runtimeDigest, ...(artifacts.previousRuntimeDigests ?? [])])].filter((digest) => /^[a-f0-9]{64}$/.test(digest));
      for (const digest of runtimeDigests) {
        const runtime = path.join(root, '.stma', `runtime-${digest}.mjs`);
        let referenced = true;
        try { referenced = ['claude-code', 'codex', 'cursor'].some((target) => setupFile(targetPath(root, target as any))?.includes(Buffer.from(path.basename(runtime)))); }
        catch { siblingHooksUnverified = true; retained.push('unreadable/foreign sibling hook settings'); }
        try {
          if (!referenced && adapterProfileIds(root).length === 0) {
            const bytes = setupFile(runtime);
            if (bytes && setupDigest(bytes) === digest) unlinkSync(runtime);
            else if (bytes) retained.push('modified runtime');
          } else if (existsSync(runtime)) retained.push('shared runtime');
        } catch { retained.push('unreadable/modified runtime'); }
      }
      try {
        const exclude = artifacts.exclude;
        if (exclude && !siblingHooksUnverified && adapterProfileIds(root).length === 0) {
          // The path must remain inside this checkout's Git metadata, never an arbitrary state-file target.
          const git = path.join(root, '.git');
          const regularGit = existsSync(git) && lstatSync(git).isDirectory() && !lstatSync(git).isSymbolicLink();
          if (regularGit && path.resolve(exclude.file) === path.join(git, 'info', 'exclude')) {
            const bytes = setupFile(exclude.file);
            if (bytes && setupDigest(bytes) === exclude.afterDigest && bytes.toString('utf8').endsWith(exclude.suffix)) {
              const previous = bytes.toString('utf8').slice(0, -exclude.suffix.length);
              if (setupDigest(previous) === exclude.beforeDigest) writeCodexConfig(exclude.file, previous, bytes);
            } else if (bytes) retained.push('modified/shared Git excludes');
          } else retained.push('shared Git excludes');
        } else if (exclude) retained.push('shared Git excludes');
      } catch { retained.push('unreadable/modified Git excludes'); }
    }
  } catch { retained.push('uncertain local artifacts'); }
  try { (options.forget ?? (() => forgetLocalCredential(credentialId, home)))(); }
  catch {
    restoreRetryState();
    return { disconnected: false, revoked: true, retained: ['private profile and credential for retry', ...retained], reason: 'credential_cleanup_unconfirmed' };
  }
  for (const directory of [path.dirname(hookPath), paths.directory, path.dirname(paths.directory), path.join(root, '.stma')]) {
    try { if (lstatSync(directory).isDirectory()) rmdirSync(directory); } catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) retained.push('unreadable/nonempty local directory'); }
  }
  return { disconnected: true, revoked: true, retained: [...new Set(retained)] };
}
