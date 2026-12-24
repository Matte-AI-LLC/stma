import { createRequire } from 'node:module';
import path from 'node:path';

// Use YAML's ESM distribution in every portable runtime. Its Node
// CommonJS entry otherwise leaves a dynamic require in the copied .mjs.
export function bundleSkills(options: { alias?: Record<string, string> }) {
  const root = path.dirname(createRequire(import.meta.url).resolve('yaml/package.json'));
  options.alias = { ...options.alias, yaml: path.join(root, 'browser/index.js') };
}
