import { eq } from 'drizzle-orm';
import type { Db } from '../db';
import { userCountries, users } from '../db/schema';

export async function accountCountry(db: Db, userId: string) {
  const [row] = await db.select({ code: userCountries.countryCode }).from(userCountries)
    .where(eq(userCountries.userId, userId));
  return row?.code ?? null;
}

export async function setAccountCountry(db: Db, userId: string, countryCode: string | null) {
  return db.transaction(async (tx) => {
    // /app/account/delete scrubs the principal in place. A form already in
    // flight when deletion commits must never restore this information.
    const [account] = await tx.select({ username: users.username, isTest: users.isTest }).from(users)
      .where(eq(users.id, userId)).for('no key update');
    if (!account || account.isTest || account.username === `deleted-${userId}`) return false;
    if (countryCode === null) {
      await tx.delete(userCountries).where(eq(userCountries.userId, userId));
    } else {
      await tx.insert(userCountries).values({ userId, countryCode })
        .onConflictDoUpdate({ target: userCountries.userId, set: { countryCode } });
    }
    return true;
  });
}
