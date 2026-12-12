import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Ports and databases two worktrees of one machine both point at (2026-12-05).
 *
 * The server can say that two live runs of a person's project report one
 * machine and two worktrees, and nothing more: it never sees a port or a
 * database, and an environment value never leaves the machine. The hook can do
 * better on that machine, because both worktrees are on its disk. It reads the
 * same few files in each (the dotenv files a dev server loads, and the ports a
 * `.claude/launch.json` names), compares what they set, and names in the
 * agent's own context only what the two share. Nothing here is sent anywhere.
 *
 * A database is compared by where it is (scheme, host, port, database name)
 * and shown the same way: user names and passwords in a URL are dropped
 * before anything is compared or printed. A value that does not parse as a URL
 * is not shown at all, unless its key says it is a bare database name.
 * Templates (`.env.example` and friends) are never read: they are committed and
 * identical in every worktree, so they would always "collide".
 */

/** Read in this order; a later file overrides an earlier one, as dotenv tools load them. */
const ENV_FILES = ['.env', '.env.development', '.env.local', '.env.development.local'];
const MAX_FILE_BYTES = 256 * 1024;
const PORT_KEY = /(^|_)PORT$/i;
const DATABASE_URL_KEY = /^(DATABASE_URL|DB_URL|POSTGRES_URL|POSTGRES_PRISMA_URL|MYSQL_URL|MONGO(DB)?_(URI|URL)|REDIS_URL)$/i;
const DATABASE_NAME_KEY = /^(DB_NAME|DATABASE_NAME|DB_DATABASE|POSTGRES_DB|PGDATABASE|MYSQL_DATABASE)$/i;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

export interface LocalService {
  kind: 'port' | 'database';
  /** Where it was set: `PORT in .env`, `port of "web" in .claude/launch.json`. */
  source: string;
  /** What may be printed: a port number, or host:port/name with no credentials. */
  shown: string;
  /** What is compared. */
  key: string;
}

function readSmall(file: string): string | undefined {
  try {
    if (!existsSync(file) || statSync(file).size > MAX_FILE_BYTES) return undefined;
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function dotenv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2]!.trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    values.set(match[1]!, value);
  }
  return values;
}

function databaseTarget(value: string, worktree: string): { shown: string; key: string } | undefined {
  // A SQLite file is read from the text itself: a URL parser resolves
  // `file:./dev.db` against the root, which would make every worktree's own
  // relative file look like one shared file. A relative file is per worktree
  // by construction; only a path both name absolutely is shared.
  const local = /^(?:file|sqlite):(?:\/\/)?(.+)$/i.exec(value.trim());
  if (local) {
    const file = local[1]!.split('?')[0]!;
    if (!file) return undefined;
    const resolved = path.resolve(worktree, file).replace(/\\/g, '/').toLowerCase();
    return { shown: path.basename(file), key: `sqlite:${resolved}` };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  const host = LOOPBACK.has(url.hostname.toLowerCase()) ? 'localhost' : url.hostname.toLowerCase();
  if (!host) return undefined;
  const name = url.pathname.replace(/^\/+/, '').split('/')[0] ?? '';
  const shown = `${host}${url.port ? `:${url.port}` : ''}${name ? `/${name}` : ''}`;
  return { shown, key: `${scheme}://${shown}` };
}

/** What one worktree's local files say it will listen on and connect to. */
export function localServices(worktree: string): LocalService[] {
  const merged = new Map<string, { value: string; file: string }>();
  for (const name of ENV_FILES) {
    const text = readSmall(path.join(worktree, name));
    if (text === undefined) continue;
    for (const [key, value] of dotenv(text)) merged.set(key, { value, file: name });
  }
  const services: LocalService[] = [];
  for (const [key, { value, file }] of merged) {
    if (PORT_KEY.test(key) && /^\d{2,5}$/.test(value) && Number(value) <= 65_535) {
      services.push({ kind: 'port', source: `${key} in ${file}`, shown: value, key: `port:${Number(value)}` });
    } else if (DATABASE_URL_KEY.test(key)) {
      const target = databaseTarget(value, worktree);
      if (target) services.push({ kind: 'database', source: `${key} in ${file}`, ...target });
    } else if (DATABASE_NAME_KEY.test(key) && /^[A-Za-z0-9_.-]{1,64}$/.test(value)) {
      services.push({ kind: 'database', source: `${key} in ${file}`, shown: value, key: `name:${value.toLowerCase()}` });
    }
  }
  const launch = readSmall(path.join(worktree, '.claude', 'launch.json'));
  if (launch !== undefined) {
    try {
      const parsed = JSON.parse(launch) as { configurations?: Array<{ name?: unknown; port?: unknown }> };
      for (const entry of parsed.configurations ?? []) {
        if (typeof entry?.port === 'number' && Number.isInteger(entry.port) && entry.port > 0 && entry.port <= 65_535) {
          const name = typeof entry.name === 'string' ? entry.name.replace(/[^\w .-]/g, '').slice(0, 40) : '';
          services.push({ kind: 'port', source: `port${name ? ` of "${name}"` : ''} in .claude/launch.json`, shown: String(entry.port), key: `port:${entry.port}` });
        }
      }
    } catch {
      // Not JSON a client could read either; nothing to compare.
    }
  }
  return services;
}

export interface SharedService {
  kind: 'port' | 'database';
  shown: string;
  mine: string;
  theirs: string;
}

/** What two worktrees both point at. */
export function sharedServices(mine: LocalService[], theirs: LocalService[]): SharedService[] {
  const shared: SharedService[] = [];
  const seen = new Set<string>();
  for (const service of mine) {
    if (seen.has(service.key)) continue;
    const other = theirs.find((candidate) => candidate.key === service.key);
    if (!other) continue;
    seen.add(service.key);
    shared.push({ kind: service.kind, shown: service.shown, mine: service.source, theirs: other.source });
  }
  return shared;
}

const comparable = (worktree: string) => path.resolve(worktree).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/**
 * The sentence for the agent, or undefined. `others` are worktree paths the
 * server reported for the person's other live runs on this machine; one that
 * is not a git checkout on this disk (the same device label on another
 * machine) is skipped without a word.
 */
export function localServiceNotice(mine: string, others: string[]): string | undefined {
  const own = localServices(mine);
  if (own.length === 0) return undefined;
  const lines: string[] = [];
  const done = new Set<string>([comparable(mine)]);
  for (const other of others) {
    if (typeof other !== 'string' || !path.isAbsolute(other)) continue;
    const key = comparable(other);
    if (done.has(key)) continue;
    done.add(key);
    if (!existsSync(path.join(other, '.git'))) continue;
    const shared = sharedServices(own, localServices(other));
    if (shared.length === 0) continue;
    const named = shared
      .slice(0, 4)
      .map((item) =>
        item.kind === 'port'
          ? `port ${item.shown} (${item.mine} here, ${item.theirs} there)`
          : `the database ${item.shown} (${item.mine} here, ${item.theirs} there)`,
      )
      .join('; ');
    lines.push(`${other.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 160)}: ${named}`);
    if (lines.length >= 3) break;
  }
  if (lines.length === 0) return undefined;
  return (
    'STMA (read on this machine, nothing sent): this worktree and another live one of yours point at the same local services. ' +
    lines.join('. ') +
    '. A dev server or a migration started in one will meet the other: give this worktree its own port or database before starting either, or check with your human.'
  );
}
