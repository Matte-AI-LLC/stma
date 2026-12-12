import { count, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { oauthClients } from '../db/schema';

export const MAX_OAUTH_CLIENTS = 20_000;
export const MAX_UNUSED_OAUTH_CLIENTS = 2_000;
export const MAX_OAUTH_METADATA_BYTES = 8_192;

/** A global storage ceiling, serialized across replicas; active clients are never evicted. */
export async function registerOAuthClient(db: Db, client: typeof oauthClients.$inferInsert): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`lock table ${oauthClients} in share row exclusive mode`);
    const [capacity] = await tx.select({ total: count(),
      unused: sql<number>`count(*) filter (where ${oauthClients.lastUsedAt} is null)` }).from(oauthClients);
    if (!capacity || capacity.total >= MAX_OAUTH_CLIENTS || Number(capacity.unused) >= MAX_UNUSED_OAUTH_CLIENTS) return false;
    await tx.insert(oauthClients).values(client);
    return true;
  });
}
