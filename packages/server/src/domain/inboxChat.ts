import { randomUUID } from 'node:crypto';
import { and, asc, eq, gt, isNull, lte, sql } from 'drizzle-orm';
import type { Db } from '../db';
import { inboxCallbacks, inboxIntents, inboxPairings, users, webSessions } from '../db/schema';
import type { Env } from '../env';
import { randomCode, sha256hex } from '../lib/crypto';
import type { ChatCommand, ChatReply } from '../lib/inboxChat';
import { isCanonicalUuid } from '../lib/ids';
import { withSecurityPrincipal } from '../lib/securityHooks';
import { testAccountAvailable } from '../lib/testAccounts';
import { actionable, applyInboxDecision, inboxDetail, inboxKind, type InboxActor, type InboxDetail } from './approvalInbox';

const after = (minutes: number) => new Date(Date.now() + minutes * 60000);
const owner = ({ userId, sessionId }: InboxActor) => and(eq(inboxPairings.userId, userId),
  eq(inboxPairings.sessionProof, sha256hex(sessionId)), gt(inboxPairings.expiresAt, new Date()));
const allowed = (env: Env, provider: string) =>
  provider === 'teams' ? env.inboxTeams?.tenantId : provider === 'slack' ? env.inboxSlack?.teamId : undefined;

export async function chatLinks(db: Db, env: Env, actor: InboxActor) {
  const list = await db.select({ id: inboxPairings.id, provider: inboxPairings.provider,
    remote: inboxPairings.actor, expires: inboxPairings.expiresAt }).from(inboxPairings).where(owner(actor));
  return list.filter(l => allowed(env, l.provider) === l.remote.split('/')[0]);
}

export async function pairChat(db: Db, env: Env, actor: InboxActor, code: string) {
  if (!/^[a-zA-Z0-9_-]{16}$/.test(code)) return false;
  const [entry] = await db.select().from(inboxPairings).where(eq(inboxPairings.codeHash, sha256hex(code)));
  if (!entry || allowed(env, entry.provider) !== entry.actor.split('/')[0]) return false;
  const linked = await db.update(inboxPairings).set({ userId: actor.userId, sessionProof: sha256hex(actor.sessionId),
    codeHash: null, expiresAt: after(30) }).where(and(eq(inboxPairings.id, entry.id),
    eq(inboxPairings.codeHash, sha256hex(code)), isNull(inboxPairings.userId), gt(inboxPairings.expiresAt, new Date())))
    .returning({ id: inboxPairings.id });
  return linked.length === 1;
}

export async function unpair(db: Db, actor: InboxActor, id: string) {
  if (isCanonicalUuid(id)) await db.delete(inboxPairings).where(and(owner(actor), eq(inboxPairings.id, id)));
}

// Staging a confirmation grants no general right to list or operate on work.
// Every new review of the same card supersedes the previous button.
export async function stageInChat(db: Db, env: Env, actor: InboxActor, card: InboxDetail, link: string) {
  if (!actionable(card) || !(await chatLinks(db, env, actor)).some(p => p.id === link)) return;
  const id = randomUUID();
  const item = { id, pairingId: link, ref: card.ref, kind: card.kind, snapshot: card.snapshot, expiresAt: after(5) };
  await db.insert(inboxIntents).values(item).onConflictDoUpdate({
    target: [inboxIntents.pairingId, inboxIntents.kind, inboxIntents.ref],
    set: { id, snapshot: item.snapshot, expiresAt: item.expiresAt },
  });
  return id;
}

const expired = { text: 'That review is no longer available. Return to your STMA inbox.' };
const labels = { delivery: 'Accept delivery', dispatch: 'Queue execution', question: 'Send answer' };

export async function processChat(db: Db, env: Env, cmd: ChatCommand): Promise<ChatReply> {
  const { provider, actor, confirm } = cmd;
  if (allowed(env, provider) !== actor.split('/')[0]) return expired;
  const seen = await db.insert(inboxCallbacks).values({ digest: cmd.event, expiresAt: after(12) })
    .onConflictDoNothing().returning({ digest: inboxCallbacks.digest });
  if (!seen.length) return expired;
  const same = and(eq(inboxPairings.provider, provider), eq(inboxPairings.actor, actor));
  await db.delete(inboxPairings).where(and(same, lte(inboxPairings.expiresAt, new Date())));
  const [pair] = await db.select().from(inboxPairings).where(same);
  if (!pair?.userId || !pair.sessionProof) {
    if (confirm) return expired;
    const code = randomCode(12);
    const data = { provider, actor, codeHash: sha256hex(code), expiresAt: after(5) };
    const inserted = await db.insert(inboxPairings).values(data).onConflictDoUpdate({
      target: [inboxPairings.provider, inboxPairings.actor],
      set: { codeHash: data.codeHash, expiresAt: data.expiresAt }, setWhere: isNull(inboxPairings.userId),
    }).returning({ id: inboxPairings.id });
    return inserted.length ? { text: 'Pair only your own browser. Enter ' + code +
      ' under Chat in the STMA inbox within five minutes. Keep this code private.' } : expired;
  }
  const [live] = await db.select({ user: users, sessionId: webSessions.id }).from(webSessions)
    .innerJoin(users, eq(users.id, webSessions.userId)).where(and(eq(webSessions.userId, pair.userId),
      gt(webSessions.expiresAt, new Date()),
      sql`encode(sha256(convert_to(${webSessions.id}, 'UTF8')), 'hex') = ${pair.sessionProof}`)).limit(1);
  if (!live || !(await testAccountAvailable(db, live.user))) {
    await db.delete(inboxPairings).where(eq(inboxPairings.id, pair.id));
    return expired;
  }
  const [pending] = await db.select().from(inboxIntents).where(and(eq(inboxIntents.pairingId, pair.id),
    gt(inboxIntents.expiresAt, new Date()), confirm ? eq(inboxIntents.id, confirm) : undefined))
    .orderBy(asc(inboxIntents.expiresAt)).limit(1);
  if (!pending || !inboxKind(pending.kind))
    return confirm ? expired : { text: 'No pending review. Open a decision in your STMA inbox and choose this chat.' };
  const kind = pending.kind;
  const principal = { userId: live.user.id, sessionId: live.sessionId };
  return withSecurityPrincipal({ ...principal, path: '/app/inbox', method: 'GET' }, async () => {
    const card = await inboxDetail(db, principal, kind, pending.ref);
    if (!card || card.snapshot !== pending.snapshot || !actionable(card)) {
      await db.delete(inboxIntents).where(eq(inboxIntents.id, pending.id));
      return expired;
    }
    if (!confirm) return {
      text: labels[kind] + ' · Match ' + pending.id.slice(0, 8) + ' to the exact review open in STMA. Expires in five minutes.',
      action: { label: labels[kind], id: pending.id, question: kind === 'question' },
    };
    if (kind === 'question' && (!cmd.reply?.trim() || cmd.reply.length > 4000)) return { text: 'Enter a reply of 1 to 4,000 characters.' };
    // Consume before the mutation. A dropped connection cannot repeat the
    // decision. The underlying command rechecks its own version and authority.
    const deleted = await db.delete(inboxIntents).where(and(eq(inboxIntents.id, pending.id),
      gt(inboxIntents.expiresAt, new Date()),
      sql`exists(select 1 from inbox_pairings p where p.id = ${pending.pairingId} and p.expires_at > now()
        and p.session_proof = ${pair.sessionProof} and p.user_id = ${principal.userId})`))
      .returning({ id: inboxIntents.id });
    if (!deleted.length) return expired;
    const result = await applyInboxDecision(db, env, principal, card, confirm,
      kind === 'question' ? cmd.reply! : 'Confirmed in ' + provider, provider);
    return result ? { text: 'Decision recorded in STMA.' } : expired;
  });
}
