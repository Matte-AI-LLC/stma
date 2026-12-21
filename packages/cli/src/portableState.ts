import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LoadedAdapterProfile } from './adapters.js';

export interface PortableBinding {
  root: string;
  directory: string;
  identity: string;
  profile: LoadedAdapterProfile;
  server: string;
}

export const portable = new AsyncLocalStorage<PortableBinding>();

// Roots come from the user at setup. A checkout or plugin manifest cannot
// enable a connection by supplying its own profile or credential reference.
export function bindingLocation(root: string, create = false, home = os.homedir()) {
  if (!path.isAbsolute(root)) throw Error('Expected an absolute working directory.');
  root = realpathSync(root);
  const info = statSync(root, { bigint: true });
  if (!info.isDirectory()) throw Error('Expected a checkout.');
  const identity = String(info.dev) + ':' + String(info.ino);
  const key = createHash('sha256').update(root).digest('hex');
  let parent = realpathSync(home);
  for (const name of ['.stma', 'portable', key]) {
    parent = path.join(parent, name);
    if (!existsSync(parent)) {
      if (!create) return;
      mkdirSync(parent, { mode: 0o700 });
    }
    const entry = lstatSync(parent);
    if (!entry.isDirectory() || entry.isSymbolicLink() ||
        (process.platform !== 'win32' && (entry.uid !== process.getuid!() || (entry.mode & 0o022)))) {
      throw Error('Use a private STMA settings directory.');
    }
  }
  return { root, identity, directory: parent, file: path.join(parent, 'activation.json') };
}

export function readPortableBinding(root: string, home = os.homedir()) {
  const location = bindingLocation(root, false, home);
  if (!location || !existsSync(location.file)) return;
  const entry = lstatSync(location.file);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size > 8192) throw Error('Invalid STMA activation.');
  const binding = JSON.parse(readFileSync(location.file, 'utf8')) as PortableBinding | null;
  if (!binding || binding.identity !== location.identity || binding.root !== location.root ||
      binding.directory !== location.directory || !/^portable-[a-f0-9-]{36}$/.test(binding.profile.id) ||
      binding.profile.id !== binding.profile.config.profileId || !binding.profile.config.writeGuard) return;
  return binding;
}
