import { compileDeliveryScope, type WorkArtifact, type WorkScope } from '@bridge/shared';

/** A comparison of the submitter's report with that delivery's frozen contract.
 * Never add this projection to the provider or criterion evidence tables. */
export function changeReports(artifacts: readonly WorkArtifact[], scope: WorkScope | null) {
  if (!artifacts.some((item) => item.kind === 'code' && item.integrity)) return {};
  const matches = scope?.paths?.length ? compileDeliveryScope(scope.paths) : null;
  return {
    change_reports: artifacts.flatMap((item, index) => {
      if (item.kind !== 'code' || !item.integrity) return [];
      const { files, base_sha, total_paths } = item.integrity;
      const omitted = total_paths - files.length;
      const outside: string[] = [];
      let unknown = omitted;
      let scanned = 0;
      let skips = 0;
      let removed = 0;
      let suppressions = 0;
      for (const file of files) {
        const covered = matches?.(file.path);
        if (covered === false) outside.push(file.path);
        if (covered == null) unknown++;
        if (file.scan === 'text') scanned++;
        skips += file.skips_added;
        removed += file.assertions_removed;
        suppressions += file.suppressions_added;
      }
      return [{
        artifact_index: index,
        source: 'client_report' as const,
        base_sha,
        head_sha: item.commit_sha,
        total_paths,
        omitted,
        scanned,
        scope_declared: Boolean(matches),
        outside_scope: outside,
        scope_unknown: unknown,
        skips_added: skips,
        assertions_removed: removed,
        suppressions_added: suppressions,
      }];
    }),
  };
}

export type ChangeReport = NonNullable<ReturnType<typeof changeReports>['change_reports']>[number];
