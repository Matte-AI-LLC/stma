import { bundleSkills } from './skill-bundle';
import { defineConfig } from 'tsup';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';

// Only the standalone semantic check loads these assets. Pinned adapter
// runtimes remain a single JS file and never resolve plugins from a checkout.
const parserRoot = path.dirname(createRequire(import.meta.url).resolve('@vscode/tree-sitter-wasm'));
const assets = new Map(['tree-sitter.js', 'tree-sitter.wasm',
  ...['typescript', 'tsx', 'javascript', 'python'].map(name => `tree-sitter-${name}.wasm`)]
  .map(file => [file.replace(/\.js$/, '.cjs'), readFileSync(path.join(parserRoot, file))] as const));
const hashes = Object.fromEntries([...assets].map(([file, bytes]) => [file, createHash('sha256').update(bytes).digest('hex')]));

export default defineConfig({
  esbuildOptions: bundleSkills,
  entry: ['src/index.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  clean: true,
  // `adapter install --pin-runtime` copies this bundle into a checkout's .stma,
  // where `../package.json` is the customer's project. Without this define the
  // pinned runtime would report their app's version as STMA's, in `stma
  // version` and in the x-stma-client header the server logs.
  async onSuccess() {
    const directory = path.resolve('dist/semantic');
    mkdirSync(directory, { recursive: true });
    for (const [file, bytes] of assets) writeFileSync(path.join(directory, file), bytes);
    const license = readFileSync(path.join(parserRoot, '../LICENSE'), 'utf8');
    writeFileSync(path.join(directory, 'LICENSE'), license.replace('Copyright (c) Microsoft Corporation.',
      'Copyright (c) Microsoft Corporation.\n    Copyright (c) 2018 Max Brunsfeld (Tree-sitter)\n    Copyright (c) 2014 Max Brunsfeld (JavaScript)\n    Copyright (c) 2017 Max Brunsfeld (TypeScript and TSX)\n    Copyright (c) 2016 Max Brunsfeld (Python)'));
  },
  define: { STMA_BUNDLED_VERSION: JSON.stringify(JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8')).version), STMA_PARSER_DIGESTS: JSON.stringify(hashes) },
  noExternal: [/^@bridge\//, 'zod', 'smol-toml', 'yaml'],
  banner: { js: '#!/usr/bin/env node' },
});
