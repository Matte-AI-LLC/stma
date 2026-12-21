import { z } from 'zod/v3';

export const HANDOFF_MODES = ['advisory', 'strict', 'reproducible'] as const;
export type HandoffMode = (typeof HANDOFF_MODES)[number];
// Both scopes can require the same category exclusively. Leave room for the
// collector's standard runtime, lockfiles and machine facts on top of the union.
export const HANDOFF_REQUIREMENTS_PER_SCOPE = 100;
const maxInputs = 2 * HANDOFF_REQUIREMENTS_PER_SCOPE + 56;

export type HandoffPolicy = {
  mode: HandoffMode;
  required: string[];
  policyHash: string;
};

export type HandoffCheck = {
  mode: HandoffMode;
  status: 'unchecked' | 'matched' | 'warning' | 'blocked';
  differences: Array<{
    input: string;
    reason: 'missing_source' | 'missing_receiver' | 'different';
    blocking: boolean;
  }>;
};

// Both the collector and the server use the same input vocabulary. A path is
// an identifier, never an instruction from a peer to open a local file.
export const reproducibilityPathSchema = z.string().min(1).max(240).refine((path) =>
  path.split('/').every((part) =>
    !/^(?:\.(?:stma|codex|claude|cursor|gnupg|git-credentials|envrc)|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?)$/i.test(part) &&
    /^[a-zA-Z0-9_.@+ -]+$/.test(part) && part === part.trim() && !part.endsWith('.') &&
    !/^(?:\.git|\.ssh|\.aws|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:key|pem|p12|pfx))$/i.test(part),
  ), 'Use a non-secret repository-relative file path.');

const tool = z.string().max(64).regex(/^[a-zA-Z][a-zA-Z0-9_.+-]*$/)
  .refine((name) => !['constructor', 'prototype'].includes(name));
const variable = z.string().max(128).regex(/^[A-Za-z_][A-Za-z_0-9]*$/);
const version = z.string().regex(/^v?\d[0-9A-Za-z.+_-]{0,62}$/);
const versions = z.record(tool, version).refine((entries) => Object.keys(entries).length <= maxInputs);
const files = z.array(z.strictObject({
  path: reproducibilityPathSchema,
  hash: z.string().regex(/^[a-f0-9]{64}$/),
})).max(maxInputs).refine((list) => new Set(list.map((file) => file.path)).size === list.length,
  'A manifest may list each file only once per category.');

export const reproducibilitySchema = z.strictObject({
  fixtures: files.optional(),
  schemas: files.optional(),
  seeds: files.optional(),
  lockfiles: files.optional(),
  runtimes: versions.optional(),
  sdks: versions.optional(),
  envVarNames: z.array(variable).max(maxInputs).optional(),
  platform: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/).optional(),
  arch: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/).optional(),
  timezone: z.string().regex(/^[a-zA-Z0-9_+./-]{1,64}$/).optional(),
}).refine((report) => Object.values(report).reduce<number>((count, value) =>
  count + (typeof value === 'object' ? Object.keys(value).length : Number(Boolean(value))), 0) <= maxInputs,
  'Too many handoff inputs.');
export type Reproducibility = z.infer<typeof reproducibilitySchema>;

const fileKinds = ['fixtures', 'schemas', 'seeds', 'lockfiles'] as const;
const toolKinds = ['runtimes', 'sdks'] as const;
const machine = ['platform', 'arch', 'timezone'] as const;
export const handoffRequirementSchema = z.string().max(260).refine((key) => {
  if (machine.some((name) => name === key)) return true;
  const [group, name, ...extra] = key.split(':');
  if (!name || extra.length) return false;
  if (fileKinds.some((kind) => kind === group)) return reproducibilityPathSchema.safeParse(name).success;
  if (toolKinds.some((kind) => kind === group)) return tool.safeParse(name).success;
  return group === 'envVarNames' && variable.safeParse(name).success;
}, 'Expected a handoff input such as fixtures:test/users.json, runtimes:node or platform.');

// Only the pinned inputs and explicit requirements participate. A receiving
// machine can have extra tools. Never compare mutable device snapshots or
// include observed values in the stored result.
function facts(report?: Reproducibility | null) {
  const values = new Map<string, string>();
  if (!report) return values;
  for (const kind of fileKinds) {
    for (const file of report[kind] ?? []) values.set(kind + ':' + file.path, file.hash);
  }
  for (const kind of toolKinds) {
    for (const [tool, version] of Object.entries(report[kind] ?? {})) {
      values.set(kind + ':' + tool, version);
    }
  }
  for (const name of report.envVarNames ?? []) values.set('envVarNames:' + name, 'present');
  for (const name of machine) {
    if (report[name]) values.set(name, report[name]);
  }
  return values;
}

export function checkHandoffInputs(
  policy: Pick<HandoffPolicy, 'mode' | 'required'>,
  source: Reproducibility | null | undefined,
  receiver: Reproducibility | null | undefined,
): HandoffCheck {
  const { mode } = policy;
  const expected = facts(source);
  const observed = facts(receiver);
  const required = new Set(policy.required);
  const differences: HandoffCheck['differences'] = [];
  if (!expected.size && !required.size) {
    if (mode !== 'reproducible' && !source) return { mode, status: 'unchecked', differences };
    required.add('reproducibility');
  }
  for (const input of new Set([...required, ...expected.keys()])) {
    const reason = !expected.has(input) ? 'missing_source'
      : !observed.has(input) ? 'missing_receiver'
      : expected.get(input) !== observed.get(input) ? 'different' : null;
    if (!reason) continue;
    const critical = required.has(input) || !machine.some((name) => name === input);
    differences.push({ input, reason, blocking: mode === 'reproducible' || (mode === 'strict' && critical) });
  }
  const status = differences.some((item) => item.blocking) ? 'blocked'
    : differences.length ? 'warning' : 'matched';
  return { mode, status, differences };
}
