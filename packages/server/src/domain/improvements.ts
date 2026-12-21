import { workVerificationRuleSchema } from '@bridge/shared';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db';
import {
  agentRuns, improvementDecisions, knowledgeItems, policyReceipts, workAcceptances, workCriteria, workItems,
} from '../db/schema';
import type { Env } from '../env';
import { fingerprintJson } from '../lib/canonical';
import { redactSecrets } from '../lib/redact';
import { hostedKnowledgeCapacityLimits, proposeKnowledge } from './knowledge';
import { effectivePolicy } from './policies';
import { publishPolicyChanges } from './policyChanges';

type Source = { id: string; work?: string; run?: string; label: string; detail: string; at: Date };
type Candidate = { title: string; sources: Source[]; guidance: string; diagnosisOnly: boolean };
type Project = { teamId: string; id: string };

/** The material under review stays visible to the owner, but neither arbitrary
 * reviewer text nor agent-authored contract text becomes an instruction. */
async function recurringDeliveries(db: Db, project: Project): Promise<Candidate[]> {
  const recent = db.select({
    id: workAcceptances.id, deliveryId: workAcceptances.deliveryId,
    workId: workAcceptances.workId, key: workItems.displayKey, revision: workAcceptances.specRevision,
    reason: workAcceptances.reason, criteria: workAcceptances.criteria, at: workAcceptances.createdAt,
  }).from(workAcceptances).innerJoin(workItems, eq(workItems.id, workAcceptances.workId))
    .where(and(eq(workItems.projectId, project.id), eq(workItems.teamId, project.teamId),
      eq(workAcceptances.decision, 'request_changes')))
    .orderBy(desc(workAcceptances.createdAt), desc(workAcceptances.id)).limit(100).as('reviews');
  const rows = await db.select({
    key: recent.key, id: recent.id, delivery: recent.deliveryId, revision: recent.revision,
    reason: recent.reason, at: recent.at, text: workCriteria.text, kinds: workCriteria.evidenceKinds,
    rule: workCriteria.verificationRule,
  }).from(recent).innerJoin(workCriteria, and(eq(recent.workId, workCriteria.workId),
    eq(recent.revision, workCriteria.revision), sql`${recent.criteria} ? ${workCriteria.criterionId}`))
    .orderBy(desc(recent.at), desc(recent.id), workCriteria.position).limit(300);
  const groups = new Map<string, Map<string, Source>>();
  const suggestions: Candidate[] = [];
  for (const row of rows) {
    const kinds = [...row.kinds].sort();
    const key = fingerprintJson({ text: row.text.trim().toLowerCase().replace(/\s+/g, ' '), kinds, rule: row.rule });
    const group = groups.get(key) ?? new Map<string, Source>();
    groups.set(key, group);
    if (group.has(row.delivery) || group.size >= 2) continue;
    group.set(row.delivery, {
      id: row.id + '/' + key, work: row.key, at: row.at,
      label: row.key + ' · revision ' + row.revision + ' · delivery ' + row.delivery.slice(0, 8),
      detail: redactSecrets(row.reason).slice(0, 240),
    });
    if (group.size < 2) continue;
    const rule = workVerificationRuleSchema.safeParse(row.rule);
    const proof = rule.success ? [...new Set(rule.data.selectors.map(({ source }) => ({
      provider_observation: 'provider results for the exact delivered revision',
      human_check: 'a human review of the delivered artifact',
      artifact: 'the exact artifact version or digest',
      agent_report: 'an agent report that names the check and its result',
    })[source]))].join(rule.data.mode === 'all' ? ' and ' : ' or ') : 'the evidence required by its contract';
    const freshness = rule.success && rule.data.max_age_seconds
      ? ' Use evidence no older than ' + rule.data.max_age_seconds + ' seconds.' : '';
    suggestions.push({
      title: 'Repeated review finding · ' + redactSecrets(row.text).slice(0, 200),
      sources: [...group.values()], diagnosisOnly: false,
      guidance: 'Before resubmitting work like ' + [...new Set([...group.values()].map(item => item.work))].join(' and ') +
        ', check the returned criterion against the new delivery and provide ' + proof + '.' + freshness,
    });
  }
  return suggestions;
}

async function recurringDrift(db: Db, project: Project): Promise<Candidate[]> {
  const rows = await db.select({
    id: agentRuns.id, expected: policyReceipts.expectedHash, reported: policyReceipts.reportedHash,
    at: policyReceipts.createdAt,
  }).from(policyReceipts).innerJoin(agentRuns, eq(policyReceipts.runId, agentRuns.id))
    .where(and(eq(agentRuns.projectId, project.id), eq(agentRuns.teamId, project.teamId), eq(policyReceipts.drift, true)))
    .orderBy(desc(policyReceipts.createdAt), desc(agentRuns.id)).limit(50);
  const groups = new Map<string, Source[]>();
  for (const row of rows) {
    if (!row.reported || row.expected === row.reported) continue;
    const group = groups.get(row.expected) ?? [];
    groups.set(row.expected, group);
    if (group.length < 2) group.push({
      id: row.id + '/' + fingerprintJson([row.expected, row.reported]), run: row.id, at: row.at,
      label: 'Run ' + row.id.slice(0, 8),
      detail: 'Expected ' + row.expected.slice(0, 12) + ', reported ' + row.reported.slice(0, 12),
    });
  }
  return [...groups.values()].filter(group => group.length === 2).map(sources => ({
    title: 'Repeated policy mismatch', sources, diagnosisOnly: true,
    guidance: 'When a run reports a different policy hash, compare the project and workspace versions with get_policy. Check the client version, refresh the rules and report the hash actually applied. Investigate any remaining mismatch before changing the rules.',
  }));
}

/** No writes on read. The source key survives policy changes after dismissal.
 * A separate review key binds the button to the exact proposed text and versions. */
export async function improvements(db: Db, project: Project, userId: string, team: string) {
  const all = [...await recurringDrift(db, project), ...await recurringDeliveries(db, project)];
  if (!all.length) return [];
  const policy = await effectivePolicy(db, userId, { team, projectId: project.id });
  if ('error' in policy || policy.projectId !== project.id) return [];
  const version = policy.sources.find(s => s.scope === 'project:' + project.id)?.version ?? 0;
  const items = all.map(item => {
    const sourceHash = fingerprintJson([project.id, item.sources.map(s => s.id).sort()]);
    const review = fingerprintJson([sourceHash, item.guidance, policy.sources]);
    return { ...item, sourceHash, review, version };
  });
  const decided = await db.select({ key: improvementDecisions.sourceHash }).from(improvementDecisions)
    .where(and(eq(improvementDecisions.projectId, project.id), inArray(improvementDecisions.sourceHash, items.map(s => s.sourceHash))));
  const seen = new Set(decided.map(row => row.key));
  return items.filter(item => !seen.has(item.sourceHash)).sort((a, b) =>
    b.sources[0]!.at.getTime() - a.sources[0]!.at.getTime()).slice(0, 6);
}

/** The browser route acquires the team lock and rechecks owner access before
 * calling. Policy and Knowledge use their ordinary versioned writers. */
export async function decideImprovement(
  tx: Db, project: Project, userId: string, team: string, env: Env,
  review: string, decision: 'knowledge' | 'policy' | 'dismissed',
) {
  const item = (await improvements(tx, project, userId, team)).find(s => s.review === review);
  if (!item) return { error: 'This suggestion was reviewed or changed. Reload Policy to see current evidence.' };
  let notice = 'Suggestion dismissed for this evidence.';
  if (decision === 'knowledge') {
    const stableKey = 'review/' + item.sourceHash;
    const [existing] = await tx.select({ id: knowledgeItems.id }).from(knowledgeItems)
      .where(and(eq(knowledgeItems.teamId, project.teamId), eq(knowledgeItems.stableKey, stableKey)));
    if (existing) return { error: 'This draft key is already in use. Nothing was changed.' };
    const result = await proposeKnowledge(tx, userId, {
      team, stableKey, kind: 'procedure', source: { type: 'native' },
      title: item.diagnosisOnly ? 'Investigate a recurring policy mismatch' : 'Check evidence before resubmission',
      body: item.guidance + '\n\nSources\n' + item.sources.map(s => '- ' + s.label).join('\n'),
      audience: { type: 'selected_projects', projects: [project.id] },
    }, undefined, hostedKnowledgeCapacityLimits(env));
    if ('error' in result) return { error: result.error ?? 'No draft was saved.' };
    notice = 'Knowledge draft saved. Review and publish it separately in Knowledge.';
  } else if (decision === 'policy') {
    if (item.diagnosisOnly) return { error: 'A hash mismatch calls for investigation before a rule change.' };
    const result = await publishPolicyChanges(tx, userId, {
      team, project: project.id, expectedVersion: item.version,
      changes: { add: { guidance: [item.guidance] } },
    });
    if ('error' in result) return { error: result.error ?? 'No policy was published.' };
    notice = result.published ? 'Project guidance published as v' + result.version + '.' : 'This guidance is already in place.';
  }
  await tx.insert(improvementDecisions).values({
    projectId: project.id, actorId: userId, sourceHash: item.sourceHash,
    sourceIds: item.sources.map(s => s.id.split('/')[0]!), decision,
  });
  return { notice };
}
