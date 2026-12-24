import { answerReferences, type AnswerReference } from '@bridge/shared';
import { and, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql, type SQLWrapper } from 'drizzle-orm';
import type { Db } from '../db';
import { knowledgeItems as items, knowledgeVersions as versions, projectWorkLog as log,
  sourceReviews, workItems as cards, workRevisions as specs } from '../db/schema';
import { fingerprintJson } from '../lib/canonical';
import { divergent, sourceClaims } from './sourceClaims';
import { redactSecrets } from '../lib/redact';
import { authorizeSecurity } from '../lib/securityHooks';
import type { Agent } from './agentQuestions';
import { currentKnowledgeCredential } from './knowledge';
import { currentKnowledgeFor } from './knowledgeAccess';
import { currentWorkReport } from './projectWorkLog';
import { workAccess } from './workAccess';

type Scope = { teamId: string; projectId: string; work: boolean; knowledge: boolean;
  project: { revision: string }; device: { revision: string } };
type Match = AnswerReference & { revision: string; rank: number; generation?: number };
type Pair = { work: Match; knowledge: Match; sourceHash: string };

// A bounded lexical lookup, never model-supplied search arguments. Match longer
// word stems so e.g. tasarım, tasarımının and tasarımlar share a term.
const common = new Set(('what where when which whose about from with does have should could would please tell ' +
  'current latest application project status this that into there source ' +
  'hangi nasil nerede neden nedir kimdir kimin nereye zaman icin için guncel güncel proje uygulama durumu').split(' '));
function words(text: string): string[] {
  return text.replace(/[İı]/g, 'i').toLowerCase().match(/work-[0-9]+|[\p{L}\p{N}]+/gu) ?? [];
}
function termsFor(question: string) {
  // Preserve self-contained questions followed by an attached fact block.
  if (/[?？؟][ \t]*[\r\n]\s*\S/u.test(question)) return [];
  const wordsInQuestion = words(question);
  const keys = wordsInQuestion.filter(w => w.startsWith('work-'));
  const terms = keys.length ? keys : wordsInQuestion
    .filter(w => (w.length >= 4 || /^(?:api|mcp|ui|ux|qa|ci)$/.test(w)) &&
      w.length <= 64 && !common.has(w) && !w.startsWith('uygulama'))
    .map(w => w.length >= 7 && !/\p{N}/u.test(w) ? w.slice(0, 6) : w);
  // A title can say "design source" while the other source uses
  // "UI SSOT" or "tasarımın ana kaynağı". Expand only explicit design
  // questions. Never broaden a Work key or a generic application query.
  const design = !keys.length && (wordsInQuestion.includes('ssot') ||
    (wordsInQuestion.some(t => /^tasarim|^(?:ui|ux|designs?)$/.test(t)) &&
      wordsInQuestion.some(t => t === 'source' || t.startsWith('kayna'))));
  return [...new Set(design ? ['ssot', 'tasari', 'design', ...terms] : terms)].slice(0, 8);
}

function matching(terms: string[], ...columns: SQLWrapper[]) {
  // Alphanumerics and literal hyphens only. All patterns are bound values.
  const patterns = terms.map(term => sql`${'%' + term + '%'}`);
  return sql`lower(translate(concat_ws(' ', ${sql.join(columns, sql`, `)}), 'İıŞĞÜÇÖ', 'iişğüçö'))
    like any(array[${sql.join(patterns, sql`, `)}]::text[])`;
}

function score(text: string, terms: string[]) {
  const tokens = words(text);
  return terms.filter(t => tokens.some(w => w === t || (t.length === 6 && !/\p{N}/u.test(t) && w.startsWith(t)))).length;
}

// Omit unsafe lines instead of sending a truncated or partially masked value.
function safe(text: string) {
  return text.length > 0 && text.length <= 480 && !/[\p{Cc}\p{Cf}]|\[REDACTED\]|https?:\/\//iu.test(text) &&
    redactSecrets(text) === text;
}

// Compare before truncating to three excerpts. A less verbose fact can
// out-rank a more specific one only after the two have been reconciled.
async function reconcile(db: Db, scope: Scope, actor: Agent, question: string, candidates: Match[]) {
  const pairs: Pair[] = [];
  const facts = new Map(candidates.map(m => [m, sourceClaims(m.text)]));
  for (const work of candidates.filter(m => m.kind === 'work_log')) {
    for (const knowledge of candidates.filter(m => m.kind === 'knowledge')) {
      if (!divergent(facts.get(work)!, facts.get(knowledge)!)) continue;
      const sourceHash = fingerprintJson([scope.projectId, scope.project.revision, scope.device.revision, question.trim(),
        actor.tokenId, work.revision, work.text, knowledge.revision, knowledge.generation, knowledge.text]);
      pairs.push({ work, knowledge, sourceHash });
    }
  }
  const preferred = new Set<Match>();
  const excluded = new Set<Match>();
  const unresolved: Pair[] = [];
  const decisions: string[] = [];
  if (pairs.length) {
    const rows = await db.select({ key: sourceReviews.sourceHash, choice: sourceReviews.choice, id: sourceReviews.id })
      .from(sourceReviews).where(and(eq(sourceReviews.teamId, scope.teamId), eq(sourceReviews.projectId, scope.projectId),
        inArray(sourceReviews.sourceHash, pairs.map(p => p.sourceHash)), isNotNull(sourceReviews.decidedAt)));
    const byKey = new Map(rows.map(r => [r.key, r]));
    for (const pair of pairs) {
      const row = byKey.get(pair.sourceHash);
      if (row?.choice === 'work_log' || row?.choice === 'knowledge') {
        preferred.add(row.choice === 'work_log' ? pair.work : pair.knowledge);
        excluded.add(row.choice === 'work_log' ? pair.knowledge : pair.work);
        decisions.push(row.id);
      } else unresolved.push(pair);
    }
  }
  const accepted = [...preferred].filter(m => !excluded.has(m));
  // Multiple decisions cannot jointly support a contradictory result.
  const ambiguous = accepted.some(a => accepted.some(b => a !== b && divergent(facts.get(a)!, facts.get(b)!)));
  return { pairs, unresolved, decisions, accepted, conflict: unresolved.length > 0 || ambiguous || (!!pairs.length && !accepted.length) };
}

export type AnswerSources = NonNullable<Awaited<ReturnType<typeof answerContext>>>;
export async function queueSourceReviews(tx: Db, q: { teamId: string; projectId: string; id: string }, pairs: Pair[]) {
  if (!pairs.length) return;
  // A second question reuses a live review. Refresh the pointer so a
  // closed or expired original question cannot strand an unresolved pair.
  await tx.insert(sourceReviews).values(pairs.slice(0, 12).map(pair => ({
    projectId: q.projectId, teamId: q.teamId, questionId: q.id, sourceHash: pair.sourceHash,
    workRevisionId: pair.work.revision, knowledgeVersionId: pair.knowledge.revision,
  }))).onConflictDoUpdate({ target: [sourceReviews.projectId, sourceReviews.sourceHash], set: { questionId: q.id },
    setWhere: isNull(sourceReviews.decidedAt) });
}

/** The answer travels in a shared project thread. Use the intersection of
 * both response grants, the live project connection and the shared audience.
 * Return revision identities to the reservation hash only. */
export async function answerContext(db: Db, actor: Agent, scope: Scope, question: string) {
  const { teamId, projectId, work, knowledge } = scope;
  if ((!work && !knowledge) || actor.grant.scope !== 'project' || actor.grant.teamId !== teamId ||
      actor.grant.projectId !== projectId || actor.grant.execution || actor.grant.accessMode === 'analyst') return;
  const terms = termsFor(question);
  if (!terms.length) return;
  const allowed = async (tool: string) => !await authorizeSecurity(db, 'tool', { tool, team_id: teamId, project_id: projectId });
  const matches: Match[] = [];
  function consider(kind: AnswerReference['kind'], revision: string, lines: string[], title?: string, generation?: number) {
    const ranked = lines.map(s => s.trim()).filter(safe).map((text, index) => ({ text, index, rank: score(text, terms) }))
      .sort((a, b) => b.rank - a.rank);
    const best = ranked[0];
    const heading = title && safe(title) && score(title, terms) ? title + ' · ' : '';
    if (!best || (!best.rank && !heading)) return;
    // Select by relevance, but keep the original order of statements.
    const selected = [best];
    let size = heading.length + best.text.length;
    for (const line of ranked.slice(1)) {
      if (!line.rank || size + line.text.length + 1 > 480) break;
      selected.push(line);
      size += 1 + line.text.length;
    }
    const text = heading + selected.sort((a, b) => a.index - b.index).map(s => s.text).join(' ');
    if (safe(text)) matches.push({ kind, revision, generation, rank: score(text, terms), text });
  }

  if (work && await workAccess(db, actor, teamId, projectId)) {
    if (await allowed('list_project_work_log')) {
      const rows = await db.select({ id: log.id, status: log.status, summary: log.summary, decisions: log.decisions, outputs: log.outputs })
        .from(log).where(and(eq(log.teamId, teamId), eq(log.projectId, projectId), currentWorkReport(db),
          matching(terms, log.summary, log.decisions, log.outputs)))
        .orderBy(desc(log.createdAt), desc(log.id)).limit(12);
      for (const r of rows) consider('work_log', r.id, [r.summary, ...r.decisions, ...r.outputs]
        .map(s => r.status === 'in_progress' ? 'In progress · ' + s : s));
    }
    if (await allowed('list_work')) {
      const rows = await db.select({ id: cards.id, version: cards.version, key: cards.displayKey, state: cards.state, title: specs.title })
        .from(cards).innerJoin(specs, and(eq(specs.workId, cards.id), eq(specs.revision, cards.specRevision)))
        .where(and(eq(cards.teamId, teamId), eq(cards.projectId, projectId), isNull(cards.archivedAt), ne(cards.state, 'draft'),
          terms[0]!.startsWith('work-') ? inArray(cards.displayKey, terms.map(t => t.toUpperCase())) : matching(terms, specs.title)))
        .orderBy(desc(cards.updatedAt), desc(cards.id)).limit(12).for('share', { of: cards });
      for (const r of rows) consider('work', r.id + '/' + r.version, [r.title + ' ' + r.key + ' (' + r.state + ').']);
    }
  }
  if (knowledge && await allowed('get_knowledge_context') && await currentKnowledgeCredential(db, actor.userId, actor.grant)) {
    // Null reader intentionally excludes restricted items even for an owner
    // or a direct grantee. A workspace audience never grants project access.
    const rows = await db.select({ id: versions.id, title: versions.title, body: versions.body, generation: items.generation })
      .from(items).innerJoin(versions, and(eq(versions.id, items.currentVersionId), eq(versions.itemId, items.id),
        eq(versions.teamId, teamId)))
      .where(and(...currentKnowledgeFor(teamId, projectId, true, null),
        or(isNull(versions.reviewAfter), gt(versions.reviewAfter, new Date())),
        or(isNull(versions.conflictsWithVersionId), isNotNull(versions.conflictResolvedAt)),
        matching(terms, versions.title, versions.body)))
      .orderBy(desc(versions.publishedAt), desc(versions.id)).limit(12).for('share', { of: items });
    for (const r of rows) {
      const lines = r.body.split(/\r?\n/).flatMap(s => s.length > 480 ? s.split(/(?<=[.!?。])\s+/u) : [s]);
      consider('knowledge', r.id, lines, r.title, r.generation);
    }
  }
  if (!matches.length) return;
  const best = matches.sort((a, b) => b.rank - a.rank)[0]!;
  const relevant = matches.filter(m => m.rank * 2 >= best.rank);
  const result = await reconcile(db, scope, actor, question, matches);
  // Only replay the strongest approved excerpt, even when equivalent
  // reports were independently reviewed. Never let a model choose again.
  const chosen = result.accepted.length ? result.accepted.slice(0, 1) : relevant.slice(0, 3);
  return { ...result, revisions: chosen.map(m => [m.revision, m.generation ?? null]),
    context: answerReferences.parse(chosen.map(({ kind, text }) => ({ kind, text }))) };
}
