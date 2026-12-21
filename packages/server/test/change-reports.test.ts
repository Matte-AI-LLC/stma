import {
  compileDeliveryScope,
  deliveryIntegritySchema,
  integrityPathSchema,
  type DeliveryIntegrity,
  type WorkArtifact,
} from '@bridge/shared';
import { describe, expect, it } from 'vitest';
import { changeReports } from '../src/domain/changeReports';

const file = (path: string, scan: 'text' | 'binary' | 'unscanned' = 'text') => ({
  path, scan, skips_added: 0, assertions_removed: 0, suppressions_added: 0,
});
const report: DeliveryIntegrity = {
  version: 1, repository_identity: 'github.com/acme/parcel-desk',
  base_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40),
  total_paths: 1, files: [file('src/labels.ts')],
};
const code = (integrity?: DeliveryIntegrity): WorkArtifact => ({
  kind: 'code', repository_identity: report.repository_identity, commit_sha: report.head_sha, integrity,
});

describe('delivery report inputs', () => {
  it('preserves literal Git names and excludes private, ambiguous and non-relative paths', () => {
    for (const path of ['app/[id]/page.ts', 'src/İrsaliye Formu.ts', 'src/.config', 'a'.repeat(300)]) {
      expect(integrityPathSchema.parse(path)).toBe(path);
    }
    for (const path of [
      '', '/tmp/a', 'C:/a', 'src\\a', 'a//b', './a', 'a/../b', 'a/', 'a/ b', 'a /b',
      'a\nb', 'a\0b', 'a\u202eb', 'a'.repeat(301), '.git/config', 'infra/.ENV.stage',
      'other/.ssh/config', 'config/credentials.json', 'certs/client.PEM',
    ]) {
      expect(integrityPathSchema.safeParse(path).success, path).toBe(false);
    }
  });

  it('checks comparison identity, hash format, counts, uniqueness and extra fields', () => {
    const accepts = (changes: Record<string, unknown>) =>
      deliveryIntegritySchema.safeParse({ ...report, ...changes }).success;
    expect(accepts({ base_sha: 'a'.repeat(64), head_sha: 'b'.repeat(64) })).toBe(true);
    expect(accepts({ total_paths: 2, files: [file('A'), file('a')] })).toBe(true);
    expect(accepts({ base_sha: report.head_sha, total_paths: 0, files: [] })).toBe(true);
    for (const invalid of [
      { version: 2 }, { repository_identity: 'https://github.com/acme/parcel-desk.git' },
      { repository_identity: 'user@github.com/acme/parcel-desk' }, { base_sha: 'a'.repeat(7) },
      { head_sha: 'b'.repeat(64) }, { base_sha: report.head_sha }, { total_paths: 0 },
      { total_paths: 2, files: [file('a'), file('a')] }, { patch: 'raw' },
      { files: [{ ...file('a'), contents: 'raw' }] },
    ]) expect(accepts(invalid), JSON.stringify(invalid)).toBe(false);
  });

  it('allows bounded nonnegative integer counts only for scanned text', () => {
    for (const key of ['skips_added', 'assertions_removed', 'suppressions_added']) {
      for (const count of [-1, 0.5, 1_000_001]) {
        expect(deliveryIntegritySchema.safeParse({ ...report, files: [{ ...file('a'), [key]: count }] }).success).toBe(false);
      }
      for (const scan of ['binary', 'unscanned'] as const) {
        expect(deliveryIntegritySchema.safeParse({ ...report, files: [{ ...file('a', scan), [key]: 1 }] }).success).toBe(false);
      }
    }
  });
});

describe('delivery scope against a literal path', () => {
  it('respects case and directory boundaries, including zero intervening directories', () => {
    const direct = compileDeliveryScope(['src/*.ts']);
    const nested = compileDeliveryScope(['src/**/*.ts']);
    expect(direct('src/a.ts')).toBe(true);
    expect(direct('src/ui/a.ts')).toBe(false);
    expect(nested('src/a.ts')).toBe(true);
    expect(nested('src/ui/form/a.ts')).toBe(true);
    expect(nested('Src/ui/a.ts')).toBe(false);
    const directory = compileDeliveryScope(['./src\\ui/']);
    expect(directory('src/ui/form/a.ts')).toBe(true);
    expect(directory('src/ui2/form/a.ts')).toBe(false);
  });

  it('interprets brackets only in the contract, never in the reported filename', () => {
    const selected = compileDeliveryScope(['app/[ab]/page.ts']);
    expect(selected('app/a/page.ts')).toBe(true);
    expect(selected('app/[ab]/page.ts')).toBe(false);
    expect(compileDeliveryScope(['app/[[]ab]/page.ts'])('app/[ab]/page.ts')).toBe(true);
    expect(compileDeliveryScope(['app/?/page.ts'])('app/[id]/page.ts')).toBe(false);
  });

  it('returns unknown for unresolvable patterns or exhausted comparisons unless another path matches', () => {
    const excessive = '**/'.repeat(8) + '*.ts';
    expect(compileDeliveryScope([excessive])('src/a.ts')).toBeNull();
    expect(compileDeliveryScope(['../other', 'src'])('src/a.ts')).toBe(true);
    const bounded = compileDeliveryScope(['a'.repeat(299) + '*', 'src']);
    const path = 'b'.repeat(300);
    expect(bounded(path)).toBe(false);
    for (let i = 0; i < 100; i++) bounded(path);
    expect(bounded(path)).toBeNull();
    expect(bounded('src/a.ts')).toBe(true);
  });
});

describe('delivery change report summaries', () => {
  it('distinguishes missing reports from an explicit comparison with no changes', () => {
    const document: WorkArtifact = { kind: 'document', uri: 'https://example.org/design' };
    expect(changeReports([document, code()], null)).toEqual({});
    const empty = { ...report, base_sha: report.head_sha, total_paths: 0, files: [] };
    expect(changeReports([document, code(), code(empty)], null).change_reports).toMatchObject([{
      artifact_index: 2, source: 'client_report', total_paths: 0, scanned: 0, omitted: 0,
      scope_declared: false, scope_unknown: 0, outside_scope: [],
    }]);
  });

  it('reports missing path scope and inconclusive comparisons separately from out-of-scope paths', () => {
    for (const scope of [null, {}, { paths: [] }, { components: ['labels'] }]) {
      expect(changeReports([code(report)], scope).change_reports).toMatchObject([{
        scope_declared: false, scope_unknown: 1, outside_scope: [],
      }]);
    }
    expect(changeReports([code(report)], { paths: ['../outside'] }).change_reports).toMatchObject([{
      scope_declared: true, scope_unknown: 1, outside_scope: [],
    }]);
  });

  it('separates omitted paths from known unscanned paths and aggregates only within each artifact', () => {
    const partial = deliveryIntegritySchema.parse({
      ...report, total_paths: 6, files: [
        { ...file('src/one.ts'), skips_added: 1, suppressions_added: 1 },
        { ...file('src/two.ts'), skips_added: 2, assertions_removed: 3 },
        file('assets/icon.png', 'binary'), file('src/large.ts', 'unscanned'),
      ],
    });
    expect(changeReports([code(partial), code(report)], { paths: ['src/**'] }).change_reports).toMatchObject([
      {
        artifact_index: 0, total_paths: 6, scanned: 2, omitted: 2, scope_unknown: 2,
        outside_scope: ['assets/icon.png'], skips_added: 3, assertions_removed: 3, suppressions_added: 1,
      },
      {
        artifact_index: 1, total_paths: 1, scanned: 1, omitted: 0, scope_unknown: 0,
        outside_scope: [], skips_added: 0, assertions_removed: 0, suppressions_added: 0,
      },
    ]);
  });
});
