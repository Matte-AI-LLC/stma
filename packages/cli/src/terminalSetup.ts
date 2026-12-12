import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { windowsPrivateFile } from './windowsAcl.js';
import { adapterProfilePaths, atomicWriteJson, normalizeProfileId, targetPath } from './adapters.js';

export const SETUP_STAGES = [
  'enrollment redemption', 'credential protection', 'runtime directory permissions', 'runtime copy',
  'Git local excludes', 'profile registration', 'hook registration', 'MCP registration',
] as const;
type SetupStage = (typeof SETUP_STAGES)[number];
type Resource = 'credential' | 'runtime' | 'profile' | 'state' | 'hooks' | 'codex' | 'claude';
const resources: readonly Resource[] = ['credential', 'runtime', 'profile', 'state', 'hooks', 'codex', 'claude'];
const digestPattern = /^[a-f0-9]{64}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const limit = 8_000_000;

export const setupDigest = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
export const setupJson = (data: unknown): string => JSON.stringify(data, null, 2) + '\n';
export const setupJournalPath = (gitDirectory: string): string => path.join(gitDirectory, 'stma-terminal-setup.json');

interface OwnedWrite { digest: string; previous?: string; identity?: string }
export interface SetupRecord {
  version: 1;
  nonce: string;
  pid: number;
  checkout: string;
  target: 'claude-code' | 'codex';
  nativeConfig: string;
  credentialPath: string;
  alias: string;
  profile: string;
  server: string;
  stage: SetupStage;
  completed: number;
  installation?: string;
  bearerDigest?: string;
  hookDigest?: string;
  writes: Partial<Record<Resource, OwnedWrite>>;
}

export function setupOrigin(value: string): string {
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) throw new Error('Invalid setup origin.');
  return url.origin;
}

function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }

export function setupFile(file: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    const parent = lstatSync(path.dirname(file));
    if (!parent.isDirectory() || !lstatSync(file).isFile()) throw new Error('Setup file is not a regular file.');
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) {
      throw new Error('Setup file is not a bounded regular file.');
    }
    return readFileSync(fd);
  } catch (error) {
    if (!missing(error)) throw error;
    return undefined;
  } finally { if (fd !== undefined) closeSync(fd); }
}

function directoryWithin(root: string, directory: string, create: boolean): void {
  const relative = path.relative(root, directory);
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (!lstatSync(current).isDirectory()) throw new Error('Setup directory is not a plain directory.');
    } catch (error) {
      if (!missing(error)) throw error;
      if (!create) return;
      mkdirSync(current, { mode: 0o700 });
    }
  }
}

export function readSetupRecord(file: string): SetupRecord | undefined {
  const source = setupFile(file);
  if (!source) return undefined;
  try {
    if (source.length > 4_096) throw new Error('size');
    const record = JSON.parse(source.toString('utf8')) as SetupRecord;
    const writes = Object.entries(record.writes);
    if (record.version !== 1 || !uuidPattern.test(record.nonce) || !Number.isSafeInteger(record.pid) || record.pid < 1 ||
      !digestPattern.test(record.checkout) || !digestPattern.test(record.nativeConfig) || !digestPattern.test(record.credentialPath) ||
      !['claude-code', 'codex'].includes(record.target) || !/^stma-[a-z0-9-]{1,32}$/.test(record.alias) ||
      record.profile !== normalizeProfileId(record.profile) || record.server !== setupOrigin(record.server) ||
      !SETUP_STAGES.includes(record.stage) || !Number.isInteger(record.completed) || record.completed < 0 ||
      record.completed > SETUP_STAGES.length || (record.installation !== undefined && !uuidPattern.test(record.installation)) ||
      (record.bearerDigest !== undefined && !digestPattern.test(record.bearerDigest)) ||
      (record.hookDigest !== undefined && !digestPattern.test(record.hookDigest)) ||
      writes.some(([key, value]) => !resources.includes(key as Resource) || !digestPattern.test(value.digest) ||
        (value.previous !== undefined && !digestPattern.test(value.previous)) ||
        (value.identity !== undefined && !/^\d{1,20}:\d{1,20}$/.test(value.identity)))) {
      throw new Error('shape');
    }
    return record;
  } catch {
    throw new Error('The terminal setup record is unreadable. Review the connection in Agent connections and preserve the local record for support.');
  }
}

export function setupProcessRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

const identity = (stat: { dev: bigint; ino: bigint }): string => `${stat.dev}:${stat.ino}`;

/** Every mutation has a fixed target and an intended digest recorded before it runs. */
export class TerminalSetup {
  constructor(readonly file: string, readonly record: SetupRecord, readonly root: string,
    readonly credentialFile: string, readonly nativeFile: string) {}

  static begin(file: string, root: string, credentialFile: string, nativeFile: string,
    fields: Pick<SetupRecord, 'target' | 'alias' | 'profile' | 'server'>): TerminalSetup {
    const record: SetupRecord = { version: 1, nonce: randomUUID(), pid: process.pid,
      checkout: setupDigest(root), nativeConfig: setupDigest(nativeFile), credentialPath: setupDigest(credentialFile), ...fields,
      stage: SETUP_STAGES[0], completed: 0, writes: {} };
    const fd = openSync(file, 'wx', 0o600);
    try { writeFileSync(fd, setupJson(record)); fsyncSync(fd); } finally { closeSync(fd); }
    return new TerminalSetup(file, record, root, credentialFile, nativeFile);
  }

  save(): void { atomicWriteJson(this.file, this.record); }

  step(stage: SetupStage): void { this.record.stage = stage; this.save(); }

  completeStage(): void { this.record.completed = SETUP_STAGES.indexOf(this.record.stage) + 1; this.save(); }

  finish(): void { unlinkSync(this.file); }

  private resourcePath(resource: Resource, digest: string): string {
    const profile = adapterProfilePaths(this.root, this.record.profile);
    switch (resource) {
      case 'credential': return this.credentialFile;
      case 'runtime': return path.join(this.root, '.stma', `runtime-${digest}.mjs`);
      case 'profile': return profile.adapterPath;
      case 'state': return profile.statePath;
      case 'hooks': return targetPath(this.root, this.record.target);
      case 'codex': case 'claude': return this.nativeFile;
    }
  }

  private temporary(file: string): string { return `${file}.stma-connect-${this.record.nonce}.tmp`; }

  private checkParent(resource: Resource, file: string, create: boolean): void {
    const parent = path.dirname(file);
    if ((resource === 'codex' || resource === 'claude')) {
      if (create) mkdirSync(parent, { recursive: true, mode: 0o700 });
    } else {
      directoryWithin(resource === 'credential' ? path.dirname(path.dirname(parent)) : this.root, parent, create);
    }
  }

  private codexLockPath(file: string): string {
    return path.join(realpathSync.native(path.dirname(file)), `${path.basename(file)}.stma-connect.lock`);
  }

  private codexLockOwner(lock: string): string {
    return `${lock}.${this.record.nonce}.${process.pid}.${randomUUID()}`;
  }

  private reclaimCodexLock(lock: string): void {
    const directory = path.dirname(lock);
    const prefix = `${path.basename(lock)}.${this.record.nonce}.`;
    for (const name of readdirSync(directory)) {
      if (!name.startsWith(prefix)) continue;
      const [pidText, attempt] = name.slice(prefix.length).split('.');
      const pid = Number(pidText);
      if (!/^[1-9]\d*$/.test(pidText ?? '') || !Number.isSafeInteger(pid) || !attempt || !uuidPattern.test(attempt) ||
        name !== `${prefix}${pid}.${attempt}`) continue;
      if (setupProcessRunning(pid)) throw new Error('A live process holds the Codex lock for this setup.');
      const owner = path.join(directory, name);
      const stat = lstatSync(owner, { bigint: true, throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > 128n || stat.nlink > 2n) throw new Error('The Codex lock owner could not be verified.');
      if (stat.nlink === 2n) {
        const shared = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
        const marker = readFileSync(owner, 'utf8');
        const start = `${this.record.nonce}.`;
        if (!shared?.isFile() || identity(shared) !== identity(stat) || !marker.startsWith(start) ||
          !/^[1-9]\d*$/.test(marker.slice(start.length))) throw new Error('The published Codex lock owner could not be verified.');
      }
      // A unique claim names this recovery's PID. Only one recovery can move
      // a dead owner's companion, and another can reclaim the claim if we die.
      const claim = this.codexLockOwner(lock);
      renameSync(owner, claim);
      if (identity(lstatSync(claim, { bigint: true })) !== identity(stat)) throw new Error('The Codex lock owner changed.');
      const shared = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
      if (shared?.isFile() && identity(shared) === identity(stat)) unlinkSync(lock);
      unlinkSync(claim);
    }
  }

  /** Serialize STMA writers across checkouts. External editors may ignore this lock. */
  private withCodexLock<T>(file: string, recover: boolean, operation: () => T): T {
    const lock = this.codexLockPath(file);
    if (recover) this.reclaimCodexLock(lock);
    const owner = this.codexLockOwner(lock);
    const fd = openSync(owner, 'wx', 0o600);
    let published = false;
    try {
      let ownerIdentity: string;
      try {
        ownerIdentity = identity(fstatSync(fd, { bigint: true }));
        writeFileSync(fd, `${this.record.nonce}.${process.pid}`);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      // Publish the complete owner record atomically. Keep its companion until
      // release so the exact setup journal can claim recovery after a crash.
      try { linkSync(owner, lock); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        throw new Error('Another or interrupted STMA setup holds the Codex configuration lock.');
      }
      published = true;
      try { return operation(); }
      finally {
        if (identity(lstatSync(lock, { bigint: true })) !== ownerIdentity) throw new Error('The Codex lock owner changed.');
        unlinkSync(lock);
        published = false;
      }
    } finally {
      if (!published) unlinkSync(owner);
    }
  }

  /** Shared native config lock, with recovery restricted to this recorded nonce. */
  withNativeConfigLock<T>(operation: () => T): T { return this.withCodexLock(this.nativeFile, true, operation); }

  matches(resource: Resource): boolean {
    const write = this.record.writes[resource];
    if (!write?.identity) return false;
    const file = this.resourcePath(resource, write.digest);
    this.checkParent(resource, file, false);
    const content = setupFile(file);
    return !!content && setupDigest(content) === write.digest && write.identity === identity(lstatSync(file, { bigint: true }));
  }

  clearTemporary(resource: Resource): boolean {
    const write = this.record.writes[resource];
    if (!write) return true;
    try {
      const file = this.resourcePath(resource, write.digest);
      this.checkParent(resource, file, false);
      const temporary = this.temporary(file);
      const stat = lstatSync(temporary, { bigint: true });
      if (!lstatSync(path.dirname(file)).isDirectory() || !stat.isFile() ||
        (write.identity ? write.identity !== identity(stat) : stat.size !== 0n)) return false;
      unlinkSync(temporary);
      return true;
    } catch (error) { return missing(error); }
  }

  write(resource: Resource, data: string, previous?: Buffer): void {
    const digest = setupDigest(data);
    const file = this.resourcePath(resource, digest);
    this.checkParent(resource, file, true);
    if ((resource === 'codex' || resource === 'claude')) {
      this.withCodexLock(file, false, () => this.writeFile(resource, file, data, digest, previous));
    } else {
      this.writeFile(resource, file, data, digest, previous);
    }
  }

  private writeFile(resource: Resource, file: string, data: string, digest: string, previous?: Buffer): void {
    const before = setupFile(file);
    if (before && (resource === 'codex' || resource === 'claude') && process.platform !== 'win32' && lstatSync(file).uid !== process.getuid?.()) throw new Error('Native configuration belongs to another account.');
    if (before ? !previous?.equals(before) : previous !== undefined) {
      throw new Error('The setup destination changed.');
    }
    if (before && (resource === 'codex' || resource === 'claude') && process.platform === 'win32') windowsPrivateFile(file);
    this.record.writes[resource] = { digest, ...(before ? { previous: setupDigest(before) } : {}) };
    this.save();
    const temporary = this.temporary(file);
    const mode = resource === 'hooks' && before ? lstatSync(file).mode & 0o777 : 0o600;
    const fd = openSync(temporary, 'wx', mode);
    try {
      if ((resource === 'codex' || resource === 'claude') && process.platform === 'win32') windowsPrivateFile(temporary);
      this.record.writes[resource]!.identity = identity(fstatSync(fd, { bigint: true }));
      this.save();
      writeFileSync(fd, data, 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (before) {
      if (!setupFile(file)?.equals(before)) throw new Error('The setup destination changed.');
      renameSync(temporary, file);
    } else {
      linkSync(temporary, file);
      unlinkSync(temporary);
    }
    if (setupDigest(setupFile(file) ?? Buffer.alloc(0)) !== digest) throw new Error('The setup write could not be verified.');
  }

  /** A changed or unowned file is preserved. Shared files have a targeted remover. */
  remove(resource: Resource, removeOwned?: (file: string, content: Buffer) => boolean): boolean {
    const write = this.record.writes[resource];
    try {
      if (!write) {
        // A crash can leave our lock before the write intent reaches the journal.
        if ((resource === 'codex' || resource === 'claude')) {
          let lock: string;
          try { lock = this.codexLockPath(this.nativeFile); }
          catch (error) { if (missing(error)) return true; throw error; }
          this.reclaimCodexLock(lock);
        }
        return true;
      }
      const file = this.resourcePath(resource, write.digest);
      this.checkParent(resource, file, false);
      if ((resource === 'codex' || resource === 'claude')) {
        try { lstatSync(path.dirname(file)); } catch (error) { if (missing(error)) return true; throw error; }
        return this.withCodexLock(file, true, () => this.removeFile(resource, file, write, removeOwned));
      }
      return this.removeFile(resource, file, write, removeOwned);
    } catch { return false; }
  }

  private removeFile(resource: Resource, file: string, write: OwnedWrite, removeOwned?: (file: string, content: Buffer) => boolean): boolean {
    if (!this.clearTemporary(resource)) return false;
    const current = setupFile(file);
    if (!current) return true;
    const digest = setupDigest(current);
    if (digest === write.previous) return true;
    if (!write.previous && digest === write.digest && write.identity === identity(lstatSync(file, { bigint: true }))) {
      if ((resource === 'codex' || resource === 'claude') && (!setupFile(file)?.equals(current) ||
        write.identity !== identity(lstatSync(file, { bigint: true })))) return false;
      unlinkSync(file);
      return true;
    }
    return removeOwned?.(file, current) ?? false;
  }
}
