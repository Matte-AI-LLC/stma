import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { localServiceNotice, localServices } from '../../cli/src/localServices';

/**
 * Two worktrees of one machine that point at the same port or database
 * (2026-12-05). The server sees only that two runs report one machine; the
 * hook reads both worktrees' files on that machine and names what they share,
 * without sending anything.
 */

const roots: string[] = [];
function worktree(files: Record<string, string>, git = true): string {
  const root = mkdtempSync(path.join(tmpdir(), 'stma-local-services-'));
  roots.push(root);
  if (git) mkdirSync(path.join(root, '.git'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  }
  return root;
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

it('names a port and a database both worktrees use, without a password', () => {
  const a = worktree({
    '.env': 'PORT=3000\nDATABASE_URL="postgres://app:hunter2@127.0.0.1:5432/parcels?sslmode=disable"\n',
    '.claude/launch.json': JSON.stringify({ configurations: [{ name: 'web', port: 4100 }] }),
  });
  const b = worktree({
    '.env': 'export VITE_PORT=3000 # the dev server\n',
    '.env.local': 'DATABASE_URL=postgres://other:secret@localhost:5432/parcels\n',
  });
  const notice = localServiceNotice(a, [b])!;
  expect(notice).toContain('port 3000 (PORT in .env here, VITE_PORT in .env there)');
  expect(notice).toContain('the database localhost:5432/parcels (DATABASE_URL in .env here, DATABASE_URL in .env.local there)');
  expect(notice).toContain('nothing sent');
  expect(notice).not.toContain('hunter2');
  expect(notice).not.toContain('secret');
  expect(notice).not.toContain('4100');
});

it('says nothing when the two are already apart', () => {
  const a = worktree({ '.env': 'PORT=3000\nDATABASE_URL=postgres://localhost:5432/parcels_a\nDATABASE_PATH=file:./dev.db\n' });
  const b = worktree({ '.env': 'PORT=3001\nDATABASE_URL=postgres://localhost:5432/parcels_b\nDATABASE_PATH=file:./dev.db\n' });
  expect(localServiceNotice(a, [b])).toBeUndefined();
});

it('reads no template, and a later file overrides an earlier one', () => {
  const a = worktree({ '.env.example': 'PORT=3000\n', '.env': 'PORT=3000\n', '.env.local': 'PORT=3005\n' });
  expect(localServices(a).filter((service) => service.kind === 'port').map((service) => service.shown)).toEqual(['3005']);
  const b = worktree({ '.env.example': 'PORT=3000\n' });
  expect(localServiceNotice(a, [b])).toBeUndefined();
});

it('shows a value that is not a URL only when its key names a database', () => {
  const a = worktree({ '.env': 'POSTGRES_DB=parcels\nDATABASE_URL=not a url with p4ssw0rd\n' });
  const services = localServices(a);
  expect(services.map((service) => service.shown)).toEqual(['parcels']);
});

it('skips a reported worktree that is not a checkout on this disk, and its own path', () => {
  const a = worktree({ '.env': 'PORT=3000\n' });
  const elsewhere = worktree({ '.env': 'PORT=3000\n' }, false);
  expect(localServiceNotice(a, [elsewhere, a, 'relative/path', path.join(tmpdir(), 'stma-no-such-dir')])).toBeUndefined();
});

it('keeps a relative SQLite file apart and names an absolute one both use', () => {
  const a = worktree({ '.env': 'DATABASE_URL=file:./dev.db\n' });
  const b = worktree({ '.env': 'DATABASE_URL=file:./dev.db\n' });
  expect(localServiceNotice(a, [b])).toBeUndefined();
  const c = worktree({ '.env': 'DATABASE_URL=file:/srv/shared/dev.db\n' });
  const d = worktree({ '.env': 'DATABASE_URL=file:/srv/shared/dev.db\n' });
  expect(localServiceNotice(c, [d])).toContain('the database dev.db');
});
