import type { Snapshot } from './snapshot';

export type DiffKind = 'only_a' | 'only_b' | 'mismatch';

export interface DiffEntry {
  key: string;
  a?: string;
  b?: string;
  kind: DiffKind;
}

export interface DiffSection {
  section: string;
  entries: DiffEntry[];
}

export interface CompareResult {
  identical: boolean;
  totalDifferences: number;
  /** Total number of keys examined across both snapshots (union). */
  comparedKeys: number;
  /** comparedKeys - totalDifferences */
  identicalKeys: number;
  sections: DiffSection[];
  /** Human-readable one-liners, capped. */
  summary: string[];
}

function defined(obj: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out;
}

function diffRecords(
  a: Record<string, string>,
  b: Record<string, string>,
): { entries: DiffEntry[]; union: number } {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const entries: DiffEntry[] = [];
  for (const key of keys) {
    const va = a[key];
    const vb = b[key];
    if (va === undefined) entries.push({ key, b: vb, kind: 'only_b' });
    else if (vb === undefined) entries.push({ key, a: va, kind: 'only_a' });
    else if (va !== vb) entries.push({ key, a: va, b: vb, kind: 'mismatch' });
  }
  return { entries, union: keys.length };
}

function diffSets(a: string[], b: string[]): { entries: DiffEntry[]; union: number } {
  const sa = new Set(a);
  const sb = new Set(b);
  const entries: DiffEntry[] = [];
  for (const key of [...sa].filter((x) => !sb.has(x)).sort()) entries.push({ key, kind: 'only_a' });
  for (const key of [...sb].filter((x) => !sa.has(x)).sort()) entries.push({ key, kind: 'only_b' });
  return { entries, union: new Set([...sa, ...sb]).size };
}

/** Compare only reported observations. Partial or absent coverage can never
 * establish the absence of a hook or prove that a tool list is up to date. */
function surfaceDiff(a: Snapshot['agentSurface'], b: Snapshot['agentSurface']) {
  const results = new Map<string, { entries: DiffEntry[]; union: number }>();
  if (!a && !b) return results;
  const right = new Map((b?.items ?? []).map((row) => [row.kind + '.' + row.key, row]));
  const left = new Map((a?.items ?? []).map((row) => [row.kind + '.' + row.key, row]));
  const add = (code: string, entry?: DiffEntry) => {
    const group = results.get(code) ?? { entries: [], union: 0 };
    if (entry) group.entries.push(entry);
    group.union++;
    results.set(code, group);
  };
  if (a?.coverage !== 'complete' || b?.coverage !== 'complete') {
    add('SURFACE_INCOMPLETE', { key: 'coverage', a: a?.coverage ?? 'unknown', b: b?.coverage ?? 'unknown', kind: 'mismatch' });
  }
  if (!a || !b) return results;
  for (const key of [...new Set([...left.keys(), ...right.keys()])].sort()) {
    const first = left.get(key), second = right.get(key);
    const kind = (first ?? second)!.kind;
    if (!first || !second) {
      const other = first ? b : a;
      const certain = other.coverage === 'complete' && (kind !== 'skill' || other.skillInventory === 1);
      const code = !certain ? 'SURFACE_INCOMPLETE' : kind === 'skill' ? first ? 'SKILL_MISSING' : 'SKILL_ADDED' : first ? 'SURFACE_MISSING'
        : kind === 'hook' ? 'UNREGISTERED_HOOK' : kind === 'mcp' ? 'UNREGISTERED_MCP' : 'SURFACE_ADDED';
      add(code, { key, a: first?.hash, b: second?.hash, kind: first ? 'only_a' : 'only_b' });
    } else if (kind === 'skill' && first.hash !== second.hash) {
      add('SKILL_CHANGED', { key, a: first.hash, b: second.hash, kind: 'mismatch' });
    } else if (kind === 'skill' && (first.version !== second.version || JSON.stringify(first.skill) !== JSON.stringify(second.skill))) {
      add('SKILL_REVIEW_CHANGED', { key, a: first.skill?.scan, b: second.skill?.scan, kind: 'mismatch' });
    } else if (kind === 'tools' && first.version !== second.version) {
      add('TOOL_VERSION_CHANGED', { key, a: first.version ?? 'unknown', b: second.version ?? 'unknown', kind: 'mismatch' });
    } else if (first.hash !== second.hash) {
      const code = kind === 'tools' ? first.version ? 'TOOL_DEF_DRIFT' : 'TOOL_DEF_CHANGED_VERSION_UNKNOWN'
        : kind === 'hook' ? 'HOOK_DRIFT' : 'CONFIG_DRIFT';
      add(code, { key, a: first.hash, b: second.hash, kind: 'mismatch' });
    } else add('surface');
  }
  return results;
}

const SUMMARY_CAP = 80;

/**
 * Mechanical diff between two environment snapshots. Pure and deterministic —
 * this is the "works on my machine" detector.
 */
export function compareSnapshots(
  a: Snapshot,
  b: Snapshot,
  labels: { a: string; b: string } = { a: 'A', b: 'B' },
): CompareResult {
  const sections: DiffSection[] = [];
  let comparedKeys = 0;
  const push = (section: string, diff: { entries: DiffEntry[]; union: number }) => {
    comparedKeys += diff.union;
    if (diff.entries.length > 0) sections.push({ section, entries: diff.entries });
  };

  push(
    'os',
    diffRecords(
      defined({ platform: a.os.platform, arch: a.os.arch, release: a.os.release }),
      defined({ platform: b.os.platform, arch: b.os.arch, release: b.os.release }),
    ),
  );
  push('runtimes', diffRecords(a.runtimes, b.runtimes));
  push('packageManagers', diffRecords(a.packageManagers, b.packageManagers));
  push(
    'lockfiles',
    diffRecords(
      Object.fromEntries(a.lockfiles.map((l) => [l.path, l.hash])),
      Object.fromEntries(b.lockfiles.map((l) => [l.path, l.hash])),
    ),
  );
  // An unreported list compares as empty here on purpose: the diff's job is to
  // show what the two snapshots say, and one of them says nothing.
  push('envVarNames', diffSets(a.envVarNames ?? [], b.envVarNames ?? []));

  for (const [section, diff] of surfaceDiff(a.agentSurface, b.agentSurface)) push(section, diff);

  const gitA = a.git;
  const gitB = b.git;
  const gitRecords = diffRecords(
    defined({ branch: gitA?.branch, sha: gitA?.sha, aheadBehind: gitA?.aheadBehind }),
    defined({ branch: gitB?.branch, sha: gitB?.sha, aheadBehind: gitB?.aheadBehind }),
  );
  const gitDirty = diffSets(gitA?.dirtyFiles ?? [], gitB?.dirtyFiles ?? []);
  push('git', {
    entries: [...gitRecords.entries, ...gitDirty.entries.map((e) => ({ ...e, key: `dirty:${e.key}` }))],
    union: gitRecords.union + gitDirty.union,
  });
  push(
    'system',
    diffRecords(
      defined({ shell: a.shell, locale: a.locale, timezone: a.timezone }),
      defined({ shell: b.shell, locale: b.locale, timezone: b.timezone }),
    ),
  );

  const lines: string[] = [];
  for (const sec of sections) {
    for (const e of sec.entries) {
      const path = `${sec.section}.${e.key}`;
      if (e.kind === 'mismatch') {
        lines.push(`${path}: ${labels.a}=${e.a} vs ${labels.b}=${e.b}`);
      } else if (e.kind === 'only_a') {
        lines.push(`${path}: only on ${labels.a}${e.a ? ` (${e.a})` : ''}`);
      } else {
        lines.push(`${path}: only on ${labels.b}${e.b ? ` (${e.b})` : ''}`);
      }
    }
  }
  const totalDifferences = lines.length;
  const summary =
    lines.length > SUMMARY_CAP
      ? [...lines.slice(0, SUMMARY_CAP), `… and ${lines.length - SUMMARY_CAP} more`]
      : lines;

  return {
    identical: totalDifferences === 0,
    totalDifferences,
    comparedKeys,
    identicalKeys: comparedKeys - totalDifferences,
    sections,
    summary,
  };
}
