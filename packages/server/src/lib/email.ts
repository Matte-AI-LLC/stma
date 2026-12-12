/**
 * Email is the login identity for local accounts. Everything that writes
 * `users.email` goes through `normalizeEmail` so the unique index sees one
 * canonical form; `users.username` stays the display name and is derived here.
 */
import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { users } from '../db/schema';
import { slugify } from './slug';

export const MAX_EMAIL = 254;

/** Lowercase + trim. The only accepted way to build a value for `users.email`. */
export function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * Pragmatic address check — deliverability is proven by the code we email, not
 * by a regex, so this only rejects shapes that cannot be an address at all.
 * That includes the characters RFC 5322 allows only inside quotes (`<>()[]`,
 * backslash, comma, semicolon, colon, double quote): until 2026-12-03 a
 * pasted `<ana@example.com>` or `mailto:ana@example.com` passed, and an
 * invitation went out bound to an address no account can ever hold.
 */
export function isEmail(value: string): boolean {
  return (
    value.length <= MAX_EMAIL &&
    /^[^\s@<>()[\]\\,;:"]{1,64}@[^\s@.<>()[\]\\,;:"]+(?:\.[^\s@.<>()[\]\\,;:"]+)+$/.test(value)
  );
}

/**
 * The addresses in whatever somebody pasted, normalized and deduplicated.
 *
 * People paste what their mail app copies: `Ana Yılmaz <ana@example.com>,
 * "Kaya, Sam" <sam@example.com>` from Gmail or Outlook, a column from a
 * spreadsheet, a `mailto:` link. When the text carries an address in angle
 * brackets it is that format, and the words outside the brackets are display
 * names, so they are dropped. Otherwise every word is meant as an address and
 * one that is not comes back in `notAddresses`, so a forgotten domain is
 * named rather than skipped.
 */
export function addressesIn(text: string): { addresses: string[]; notAddresses: string[] } {
  // A quoted display name may hold a comma or an @ of its own.
  const unquoted = text.replace(/"(?:[^"\\]|\\.)*"/g, ' ');
  const bracketed = [...unquoted.matchAll(/<([^<>]*)>/g)].map((match) => match[1]!);
  const outside = unquoted.replace(/<[^<>]*>/g, ' ').split(/[\s,;]+/);
  const clean = (word: string) =>
    normalizeEmail(word.replace(/^mailto:/i, '').replace(/^[<('"]+|[>)'".]+$/g, ''));
  const words = (bracketed.length ? [...bracketed, ...outside.filter((word) => word.includes('@'))] : outside)
    .map(clean)
    .filter(Boolean);
  const unique = [...new Set(words)];
  return {
    addresses: unique.filter((word) => isEmail(word)),
    notAddresses: unique.filter((word) => !isEmail(word)),
  };
}

/** `alice@example.com` → `a•••e@example.com`; for logs, never for pages. */
export function maskEmail(value: string): string {
  const at = value.lastIndexOf('@');
  if (at < 1) return '•••';
  const local = value.slice(0, at);
  const domain = value.slice(at);
  if (local.length <= 2) return `${local[0]}•••${domain}`;
  return `${local[0]}•••${local[local.length - 1]}${domain}`;
}

/**
 * Whether a name is already held, ignoring case. The unique index is
 * case-sensitive, and a GitHub login keeps its case, so `RootOps` could be
 * created beside `rootops` — a lookalike account, and until 2026-09-21 a second
 * operator whenever the lowercase one was listed.
 */
export async function usernameTaken(db: Db, candidate: string): Promise<boolean> {
  const taken = await db
    .select({ id: users.id })
    .from(users)
    .where(sql`lower(${users.username}) = ${candidate.toLowerCase()}`)
    .limit(1);
  return taken.length > 0;
}

/**
 * A free display username derived from the email local part: `ada.lovelace@x.io`
 * → `ada-lovelace`, `-2`, `-3`… on collision.
 *
 * `reserved` says which names a new account may never take — the operator list,
 * whose names grant /admin to whoever holds them. Without it, signing up as
 * `rootops@anywhere` claimed a listed `rootops` nobody held yet, or took back
 * the name of a deleted operator (deletion frees it).
 */
export async function usernameFromEmail(
  db: Db,
  email: string,
  reserved: (candidate: string) => boolean = () => false,
): Promise<string> {
  const local = email.slice(0, Math.max(0, email.lastIndexOf('@')));
  // slugify() falls back to "team" for input without letters or digits, which
  // would be a confusing username — use a neutral base instead.
  let base = /[a-z0-9]/i.test(local) ? slugify(local).slice(0, 28) : 'user';
  if (base.length < 2) base = 'user';
  for (let i = 1; i <= 200; i++) {
    const candidate = i === 1 ? base : `${base}-${i}`;
    if (reserved(candidate)) continue;
    if (!(await usernameTaken(db, candidate))) return candidate;
  }
  // Unreachable in practice; keeps the signature total.
  return `${base}-${Date.now().toString(36)}`;
}

/** True when no other account holds this email. */
export async function emailIsFree(db: Db, email: string, exceptUserId?: string): Promise<boolean> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(2);
  return rows.every((r) => r.id === exceptUserId);
}
