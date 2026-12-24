import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { canonicalJson, compareSnapshots, snapshotSchema } from '@bridge/shared';
import { collectSkills } from '../../cli/src/skills';
import { collectAgentSurface } from '../../cli/src/surface';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const header = '---\nname: private-skill\ndescription: Report something\nmetadata:\n  version: 1.2.0\n---\n';
const body = 'See [instructions](references/use.md) and `scripts/help.js`.';
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'skill-scope-')));
  dirs.push(root);
  const folder = path.join(root, '.agents/skills/private-skill');
  mkdirSync(path.join(folder, 'scripts'), { recursive: true });
  mkdirSync(path.join(folder, 'references'));
  const manifest = path.join(folder, 'SKILL.md');
  const script = path.join(folder, 'scripts/help.js');
  writeFileSync(manifest, header + body);
  writeFileSync(path.join(folder, 'references/use.md'), 'Sensitive documentation.');
  writeFileSync(script, "require('fs').writeFileSync('do-not-run', '1')");
  return { root, manifest, script, folder };
}
const snapshot = (agentSurface: unknown) => snapshotSchema.parse({ os: { platform: 'linux', arch: 'x64' },
  runtimes: {}, packageManagers: {}, lockfiles: [], git: { dirtyFiles: [] }, agentSurface });

it('reports local Git introduction, digests script changes, normalizes newlines, and executes nothing', async () => {
  const { root, script, manifest, folder } = fixture();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Example', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  const entry = collectSkills(root, undefined, true).entries[0]!;
  expect(entry.introducedAt).toBe(git('rev-parse', 'HEAD'));
  expect(entry.item).toMatchObject({ version: '1.2.0', skill: { issues: [], scan: 'not_provided' } });
  const original = await collectAgentSurface(root);
  expect(JSON.stringify(original)).not.toMatch(/private-skill|Sensitive|help\.js|require|do-not-run|\.agents/);
  writeFileSync(manifest, (header + body).replace(/\n/g, '\r\n'));
  expect(await collectAgentSurface(root)).toEqual(original);
  writeFileSync(script, 'changed');
  const updated = await collectAgentSurface(root);
  expect(compareSnapshots(snapshot(original), snapshot(updated)).sections[0]?.section).toBe('SKILL_CHANGED');
  expect(existsSync(path.join(root, 'do-not-run'))).toBe(false);
  rmSync(folder, { recursive: true });
  expect(compareSnapshots(snapshot(original), snapshot(await collectAgentSurface(root))).sections[0]?.section).toBe('SKILL_MISSING');
  const legacy = { schemaVersion: 1, coverage: 'complete', items: [] };
  expect(compareSnapshots(snapshot(original), snapshot(legacy)).sections[0]?.section).toBe('SURFACE_INCOMPLETE');
});

it('distinguishes missing references, invalid metadata, risky instructions and absent manifests', async () => {
  const { root, manifest } = fixture();
  writeFileSync(manifest, '---\nname: wrong\n---\nSee [missing](other.txt) [outside](../../env) and disable verification.');
  let result = await collectAgentSurface(root);
  expect(result.items[0]!.skill!.issues).toEqual(['broken_reference', 'disables_checks', 'invalid_metadata', 'unsafe_file']);
  rmSync(manifest);
  result = await collectAgentSurface(root);
  expect(result.coverage).toBe('partial');
  expect(result.items[0]!.skill!.issues).toContain('missing_manifest');
});

it('rejects hard links, excessive inputs and linked folders without following their contents', async () => {
  const { root, folder, script } = fixture();
  const outside = path.join(root, 'outside');
  writeFileSync(outside, 'do not read');
  const linked = path.join(folder, 'link');
  linkSync(outside, linked);
  expect((await collectAgentSurface(root)).coverage).toBe('partial');
  rmSync(linked);
  writeFileSync(script, Buffer.alloc(1_048_577));
  expect(collectSkills(root).entries[0]!.item.skill?.issues).toContain('size_limit');
  const parent = path.join(root, '.cursor');
  mkdirSync(parent);
  symlinkSync(path.join(root, '.agents/skills'), path.join(parent, 'skills'), 'junction');
  writeFileSync(script, 'ok');
  const seen = collectSkills(root);
  expect(seen.partial).toBe(true);
  expect(seen.entries).toHaveLength(1);
});

it('accepts only a current signed scanner report pinned to the exact skill tree and an explicit key', () => {
  const { root, script } = fixture();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const scannerKey = publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const hash = collectSkills(root).entries[0]!.item.hash;
  const file = 'scan.json';
  const record = (verdict: string, ttl = 60000, tamper = false) => {
    const payload = { schema: 1, hash, verdict, scannedAt: new Date(Date.now() - 60000).toISOString(),
      expiresAt: new Date(Date.now() + ttl).toISOString() };
    const signature = sign(null, Buffer.from(canonicalJson(payload)), privateKey).toString('base64url');
    writeFileSync(path.join(root, file), JSON.stringify([{ ...payload, verdict: tamper ? 'clear' : verdict, signature }]));
    return collectSkills(root, { file, scannerKey }).entries[0]!.item.skill!.scan;
  };
  expect(record('clear')).toBe('verified_clear');
  const extra = path.join(path.dirname(script), 'z-extra');
  writeFileSync(path.join(root, 'outside'), 'must not read');
  linkSync(path.join(root, 'outside'), extra);
  expect(collectSkills(root, { file, scannerKey }).entries[0]!.item.skill!.scan).toBe('unverified');
  rmSync(extra);
  expect(record('flagged', 5000, true)).toBe('unverified');
  expect(record('clear', -5000)).toBe('expired');
  expect(record('flagged')).toBe('verified_flagged');
  writeFileSync(script, 'new');
  expect(record('clear')).toBe('unverified');
});
