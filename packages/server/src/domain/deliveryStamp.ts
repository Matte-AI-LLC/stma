import { createHash } from 'node:crypto';
import { canonicalRepositoryIdentity, type WorkArtifact } from '@bridge/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../db';
import { agentRuns, environmentChecks, handoffs, policyReceipts, projects, runCheckpoints, teams,
  workDeliveries, workItems, workPeerReviews } from '../db/schema';
import { evidenceAllowed } from '../lib/entitlements';
import { changeReports } from './changeReports';
import { providerFactsForCheckpoint } from './evidence';
import { workAccess } from './workAccess';
import { loadRevision } from './workRevisions';
import type { WorkPrincipal } from './workTypes';

/** Fixed fields only. In particular, peer notes, commands, paths, titles,
 * branch names and tests cannot become executable Markdown in a PR. */
export async function deliveryStamps(db: Db, principal: WorkPrincipal, projectId: string, workId: string) {
  const [row] = await db.select({ work: workItems, delivery: workDeliveries,
    team: { id: teams.id, plan: teams.plan }, repository: projects.repositoryIdentity })
    .from(workItems).innerJoin(projects, eq(projects.id, workItems.projectId))
    .innerJoin(teams, eq(teams.id, workItems.teamId))
    .innerJoin(workDeliveries, and(eq(workDeliveries.id, workItems.currentDeliveryId), eq(workDeliveries.workId, workItems.id)))
    .where(and(eq(workItems.id, workId), eq(workItems.projectId, projectId)));
  if (!row || !await workAccess(db, principal, row.team.id, projectId) || !await evidenceAllowed(db, row.team)) return [];
  const { work, delivery } = row;
  const contract = await loadRevision(db, workId, delivery.specRevision);
  if (!contract) return [];
  const artifacts = delivery.artifacts as WorkArtifact[];
  const reports = changeReports(artifacts, contract.scope).change_reports ?? [];
  const [meter] = delivery.runId ? await db.select({
    cost: agentRuns.costCents, source: agentRuns.costSource, tokens: agentRuns.usageTokens, tokenSource: agentRuns.usageTokenSource,
    drift: policyReceipts.drift, reported: policyReceipts.reportedHash, expected: policyReceipts.expectedHash,
  }).from(agentRuns).leftJoin(policyReceipts, eq(policyReceipts.runId, agentRuns.id))
    .where(and(eq(agentRuns.id, delivery.runId), eq(agentRuns.teamId, work.teamId), eq(agentRuns.projectId, projectId))) : [];
  const [check] = meter && delivery.runId ? await db.select().from(environmentChecks)
    .where(and(eq(environmentChecks.runId, delivery.runId), eq(environmentChecks.projectId, projectId),
      eq(environmentChecks.teamId, work.teamId))).orderBy(desc(environmentChecks.createdAt)).limit(1) : [];
  const surface = (check?.details as { surface?: { coverage: string; fingerprint: string; drift: string[] } } | null)?.surface;
  const policy = !meter?.reported ? 'unreported' : meter.drift || meter.reported !== meter.expected ? 'drift' : 'reported hash matched';
  const surfaceText = !surface ? 'unreported' : !check?.baselineFingerprint ? 'no baseline'
    : surface.coverage !== 'complete' ? 'incomplete' : surface.drift.length ? surface.drift.join(', ') : 'no reported change';
  const peers = await db.select().from(workPeerReviews).where(eq(workPeerReviews.deliveryId, delivery.id));
  const stamps = [];
  for (const [index, artifact] of artifacts.entries()) {
    if (artifact.kind !== 'code') continue;
    const sha = artifact.commit_sha, report = reports.find((item) => item.artifact_index === index);
    const repository = canonicalRepositoryIdentity(artifact.repository_identity);
    const evidence = await providerFactsForCheckpoint(db, work, row.repository, { repositoryIdentity: repository, commitSha: sha });
    const workflows = evidence.facts.filter((r) => r.fact.kind === 'workflow');
    const ci = !evidence.repositoryMatches ? 'repository unconfirmed' : !workflows.length ? 'no workflow observed'
      : `${workflows.filter((r) => r.fact.state === 'success').length} succeeded, ${workflows.filter((r) => r.fact.state === 'failure').length} failed, ${workflows.filter((r) => !['success','failure'].includes(r.fact.state)).length} other`;
    const [transfer] = evidence.repositoryMatches && delivery.runId ? await db.select({ check: handoffs.reproducibilityResult })
      .from(handoffs).innerJoin(runCheckpoints, eq(handoffs.checkpointId, runCheckpoints.id))
      .where(and(eq(runCheckpoints.runId, delivery.runId), eq(runCheckpoints.projectId, projectId),
        eq(runCheckpoints.repositoryIdentity, repository), eq(runCheckpoints.commitSha, sha)))
      .orderBy(desc(handoffs.createdAt)).limit(1) : [];
    const reviews = peers.filter((r) => r.commitSha === sha && r.repository === repository && r.specRevision === delivery.specRevision);
    const lines = [
      `STMA · ${work.displayKey} · revision ${delivery.specRevision} · delivery ${delivery.sequence}, artifact ${index + 1}`,
      `Commit ${sha}`,
      report ? `Client comparison · ${report.total_paths} changed · ${report.scanned} scanned · added test skips ${report.skips_added} · removed assertion lines ${report.assertions_removed} · added suppressions ${report.suppressions_added}` : 'Client comparison · unreported',
      report?.scope_declared ? `Scope · ${report.outside_scope.length} outside · ${report.scope_unknown} unknown` : 'Scope · unchecked',
      'Observed workflows at this commit · ' + ci,
      'Latest handoff at this commit · ' + (transfer?.check ? transfer.check.mode + ' ' + transfer.check.status : 'unchecked'),
      'Run policy · ' + policy + ' · agent surface · ' + surfaceText,
      ...(surface ? ['Surface SHA-256 ' + surface.fingerprint] : []),
      'Run cost · ' + (meter?.cost == null ? 'unknown' : 'USD ' + (meter.cost / 100).toFixed(2) + ' ' + meter.source) +
        ' · tokens · ' + (meter?.tokens == null ? 'unknown' : meter.tokens + ' ' + meter.tokenSource),
      'Independent reports · ' + (reviews.map((r) => r.reviewerClient + ' ' + (r.outcome ?? 'pending') +
        (r.findings?.length ? ' (' + r.findings.filter((f) => f.severity === 'blocking').length + ' blocking)' : '')).join(', ') || 'none'),
      'Review snapshot only. Required checks and human acceptance remain separate.',
    ];
    const body = lines.join('\n');
    const digest = createHash('sha256').update(body).digest('hex');
    stamps.push({ deliveryId: delivery.id, workVersion: String(work.version), epoch: String(work.evidenceEpoch),
      sha, repository, index, digest, body: body + '\nSHA-256 ' + digest });
  }
  return stamps;
}
