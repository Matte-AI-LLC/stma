import { z } from 'zod/v3';

const skillReport = z.strictObject({
  issues: z.array(z.enum(['missing_manifest', 'invalid_metadata', 'broken_reference', 'unsafe_file',
    'size_limit', 'network_install', 'secret_access', 'disables_checks'])).max(8),
  scan: z.enum(['not_provided', 'unverified', 'expired', 'verified_clear', 'verified_flagged']),
  scanner: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).refine(report => ['verified_clear', 'verified_flagged', 'expired'].includes(report.scan) === !!report.scanner,
  'A signed scan needs a scanner fingerprint');
export type SkillReport = z.infer<typeof skillReport>;

export const agentSurfaceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  skillInventory: z.literal(1).optional(),
  coverage: z.enum(['complete', 'partial']),
  items: z.array(z.strictObject({
    kind: z.enum(['config', 'hook', 'mcp', 'tools', 'skill']),
    skill: skillReport.optional(),
    key: z.string().regex(/^(?:stma|claude|cursor|codex|project|plugin|[a-f0-9]{16})$/),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    version: z.string().regex(/^[0-9]+(?:\.[0-9]+){1,3}(?:-[A-Za-z0-9.-]+)?$/).max(50).optional(),
  }).refine(item => item.kind === 'skill' ? !!item.skill && /^[a-f0-9]{16}$/.test(item.key) : !item.skill,
    'Skill metadata must be attached to an opaque skill id')).max(120).refine((rows) => new Set(rows.map((row) => row.kind + ':' + row.key)).size === rows.length, 'Duplicate surface entry'),
}).refine(s => s.skillInventory || !s.items.some(i => i.kind === 'skill'), 'Missing skill inventory marker');
export type AgentSurface = z.infer<typeof agentSurfaceSchema>;

/**
 * Environment snapshot, v1. Collected by the agent on the developer's machine
 * and pushed to the bridge. Values of environment variables are NEVER part of
 * a snapshot — only their names.
 */
export const snapshotSchema = z.strictObject({
  schemaVersion: z.literal(1).default(1),
  os: z.object({
    platform: z.string().max(40),
    release: z.string().max(120).optional(),
    arch: z.string().max(40),
  }),
  shell: z.string().max(120).optional(),
  /** e.g. { node: "24.1.0", python: "3.12.4" } */
  runtimes: z.record(z.string().max(200)).default({}),
  /** e.g. { npm: "11.6.2", pnpm: "9.0.0" } */
  packageManagers: z.record(z.string().max(200)).default({}),
  lockfiles: z
    .array(z.object({ path: z.string().max(300), hash: z.string().max(128) }))
    .max(50)
    .default([])
    // Comparison keys lockfiles by path, so a repeated path silently kept only
    // the last hash and reported a machine that matched the first one as
    // critical.
    .refine((files) => new Set(files.map((f) => f.path)).size === files.length, {
      message: 'lockfiles must not list the same path twice',
    }),
  /**
   * Names only, never values. Optional rather than defaulted to `[]`: an absent
   * list means "this machine was not asked", and a preflight that cannot tell
   * that from "this machine has nothing" reports every required variable as
   * missing on a snapshot nobody actually inspected.
   */
  agentSurface: agentSurfaceSchema.optional(),
  envVarNames: z.array(z.string().max(200)).max(1000).optional(),
  git: z
    .object({
      branch: z.string().max(300).optional(),
      sha: z.string().max(64).optional(),
      dirtyFiles: z.array(z.string().max(500)).max(500).default([]),
      aheadBehind: z.string().max(60).optional(),
    })
    .optional(),
  locale: z.string().max(60).optional(),
  timezone: z.string().max(60).optional(),
  collectedAt: z.string().max(40).optional(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
