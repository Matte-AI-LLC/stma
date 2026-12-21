import { z } from 'zod/v3';
import { canonicalRepositoryIdentity } from './repositoryIdentity';

/** Paths in a report are literal metadata, never paths to open on the server. */
const privatePathPart = /^(?:\.git|\.ssh|\.aws|\.gnupg|\.env(?:rc|\..*)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:key|pem|p12|pfx))$/i;
export const integrityPathSchema = z.string().min(1).max(300).refine((path) =>
  !/[\x00-\x1f\x7f\\:\u202a-\u202e\u2066-\u2069]/.test(path) &&
  path.split('/').every((part) => part && part === part.trim() && part !== '.' && part !== '..' && !privatePathPart.test(part)),
  'Use a non-sensitive repository-relative file path with forward slashes.');

const count = z.number().int().min(0).max(1_000_000);
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const file = z.strictObject({
  path: integrityPathSchema,
  scan: z.enum(['text', 'binary', 'unscanned']),
  skips_added: count,
  assertions_removed: count,
  suppressions_added: count,
}).refine((row) => row.scan === 'text' ||
  !(row.skips_added || row.assertions_removed || row.suppressions_added),
  'Only scanned text can carry line counts.');

// Commit and repository are repeated so attaching the report to the wrong
// artifact can be refused. These are still caller-supplied facts.
export const deliveryIntegritySchema = z.strictObject({
  version: z.literal(1),
  repository_identity: z.string().min(1).max(300).refine((repo) =>
    !/[\s@?#\\\x00-\x1f]/.test(repo) && repo.includes('/') &&
    repo === canonicalRepositoryIdentity(repo) &&
    repo.split('/').every((part) => !!part && part !== '.' && part !== '..'),
    'Use the canonical repository identity without credentials.'),
  base_sha: sha,
  head_sha: sha,
  total_paths: count,
  files: z.array(file).max(100),
}).refine((report) =>
  report.base_sha.length === report.head_sha.length &&
  (report.base_sha !== report.head_sha || report.total_paths === 0) &&
  report.files.length <= report.total_paths &&
  new Set(report.files.map((row) => row.path)).size === report.files.length,
  'Inconsistent commit comparison, duplicate file or invalid path count.');
export type DeliveryIntegrity = z.infer<typeof deliveryIntegritySchema>;
