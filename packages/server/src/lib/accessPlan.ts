import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Db } from '../db';
import { serverSecrets } from '../db/schema';

/**
 * Sealed, short-lived values the access tools hand an agent and take back:
 * the plan `preview_access_change` returns and `apply_access_change` takes,
 * and the cursor `get_access` pages with (2026-12-05).
 *
 * Stateless on purpose: a preview writes nothing, so the plan travels with the
 * agent. AES-256-GCM makes it confidential (the client cannot read which ids
 * or revision it binds) and authenticated (an edited plan does not open). The
 * key is one `server_secrets` row, so every replica opens what another sealed.
 * The first use writes it with `on conflict do nothing` and every caller reads
 * the row that won, so two replicas racing on a fresh database agree. It is not
 * written by the migration: the PGlite 17 to 18 upgrade replays migrations and
 * then copies every row, and a row a migration wrote would be copied onto
 * itself. The purpose is bound as associated data, so a cursor cannot be
 * offered as a plan or the other way.
 */

const PREFIXES = { plan: 'ap1.', cursor: 'ac1.' } as const;
export type SealPurpose = keyof typeof PREFIXES;

const KEY_NAME = 'access_plan_key';

async function sealingKey(db: Db): Promise<Buffer> {
  const read = async () =>
    (await db.select({ value: serverSecrets.value }).from(serverSecrets).where(eq(serverSecrets.name, KEY_NAME)).limit(1))[0]?.value;
  let value = await read();
  if (!value) {
    await db.insert(serverSecrets).values({ name: KEY_NAME, value: randomBytes(32).toString('hex') }).onConflictDoNothing();
    value = await read();
  }
  if (!value) throw new Error('access_plan_key could not be read after it was written.');
  return createHash('sha256').update(`stma-access-plan:${value}`).digest();
}

export async function sealAccessValue(db: Db, purpose: SealPurpose, payload: unknown): Promise<string> {
  const key = await sealingKey(db);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`stma-access-${purpose}-v1`));
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return PREFIXES[purpose] + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** The payload, or null for anything this server did not seal for this purpose. */
export async function openAccessValue<T>(db: Db, purpose: SealPurpose, sealed: string): Promise<T | null> {
  if (typeof sealed !== 'string' || !sealed.startsWith(PREFIXES[purpose]) || sealed.length > 8192) return null;
  let raw: Buffer;
  try {
    raw = Buffer.from(sealed.slice(PREFIXES[purpose].length), 'base64url');
  } catch {
    return null;
  }
  if (raw.length < 12 + 16 + 2) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', await sealingKey(db), raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(`stma-access-${purpose}-v1`));
    decipher.setAuthTag(raw.subarray(12, 28));
    const text = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** sha256 of the exact sealed string: what a replayed apply must match. */
export function planHash(sealed: string): string {
  return createHash('sha256').update(sealed).digest('hex');
}
