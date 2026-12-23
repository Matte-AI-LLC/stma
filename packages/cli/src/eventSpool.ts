import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const eventHints = {
  'question.asked': 'Question waiting. Use inbox with question_id.',
  'question.answered': 'Reply received. Check inbox for the original question.',
  'question.cancelled': 'Question withdrawn. Discard any draft reply.',
  'question.received': 'The recipient acknowledged a question.',
  'question.escalated': 'Human help requested. Check the approval inbox.',
  'message.posted': 'Shared note addressed to this connection.',
  'snapshot.requested': 'Runtime details requested. Check local sharing preferences.',
  'conflict.detected': 'Overlapping work. Recheck claims before writing.',
  'conflict.resolved': 'A conflict changed. Recheck ownership before continuing.',
  'claim.released': 'A waiting run can recheck its claims.',
  'contract.changed': 'Reload the Work revision before editing or submitting.',
  'policy.published': 'Check the effective project policy.',
  'knowledge.changed': 'Refresh relevant Knowledge context.',
  'note.shared': 'A project note was shared.',
  'work.assigned': 'Check your Work assignment.',
  'work.unblocked': 'Work may be free to start. Recheck blockers and authorization.',
  'handoff.created': 'A handoff is available. Check the pinned inputs.',
  'review.requested': 'Check the peer review queue.',
  'ci.completed': 'Check provider evidence for the exact commit.',
  'ci.failed': 'Check the failed provider run against the current delivery.',
  'delivery.decided': 'Check the delivery decision.',
  'delivery.changes_requested': 'Check the revision request for the current delivery.',
} as const;
export type Hint = { event: keyof typeof eventHints; id: string };
export const validId = (s: unknown): s is string => typeof s === 'string' &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s);
export function safeHint(event: unknown, id: unknown): Hint | undefined {
  return typeof event === 'string' && Object.hasOwn(eventHints, event) && validId(id)
    ? { event: event as Hint['event'], id } : undefined;
}
export const hintText = (h: Hint) => 'STMA ' + h.event + ' (' + h.id + '). ' + eventHints[h.event];

export type Spool = { root: string; profile: string; installation?: string; home?: string };
function directory(s: Spool, create: boolean) {
  if (!validId(s.installation)) return;
  const key = createHash('sha256').update(JSON.stringify([s.root, s.profile, s.installation])).digest('hex');
  let dir = s.home ?? homedir();
  for (const part of ['.stma', 'events', key]) {
    dir = path.join(dir, part);
    if (create) { try { mkdirSync(dir, { mode: 0o700 }); } catch { /* verify existing directory below */ } }
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink() ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022)))) return;
  }
  return dir;
}
const entries = (dir: string) => readdirSync(dir).filter(file => /^\d{13}-[a-f0-9-]{36}\.json$/.test(file)).sort();

/** A bounded, advisory local queue. No peer text, credential or path is
 * ever deserialized as an instruction. A hook failure is never an allow. */
export function spoolHint(s: Spool, value: Hint) {
  const hint = safeHint(value.event, value.id);
  if (!hint) return;
  try {
    const dir = directory(s, true);
    if (!dir) return;
    const file = path.join(dir, Date.now() + '-' + randomUUID() + '.json');
    writeFileSync(file + '.tmp', JSON.stringify(hint), { flag: 'wx', mode: 0o600 });
    renameSync(file + '.tmp', file);
    for (const old of entries(dir).slice(0, -64)) unlinkSync(path.join(dir, old));
  } catch { /* News and the server's authoritative write checks remain available. */ }
}

export function spoolNotices(s: Spool) {
  const notices: { text: string; acknowledge: () => void }[] = [];
  try {
    const dir = directory(s, false);
    if (!dir) return notices;
    for (const name of entries(dir).slice(0, 16)) {
      const file = path.join(dir, name);
      const acknowledge = () => { try { unlinkSync(file); } catch { /* another hook consumed it */ } };
      try {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 160 || stat.nlink !== 1 ||
            Date.now() - stat.mtimeMs > 900_000) { acknowledge(); continue; }
        const row = JSON.parse(readFileSync(file, 'utf8'));
        const hint = safeHint(row.event, row.id);
        if (!hint) { acknowledge(); continue; }
        notices.push({ text: hintText(hint), acknowledge });
        if (notices.length >= 4) break;
      } catch { acknowledge(); }
    }
  } catch { /* an absent spool is the default */ }
  return notices;
}
