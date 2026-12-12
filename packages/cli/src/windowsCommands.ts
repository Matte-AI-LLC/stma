import { realpathSync, statSync } from 'node:fs';
import { win32 as path } from 'node:path';

const envValue = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
  Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];

/** Keep caller model/auth settings; inspector attachment belongs to the parent process. */
export function nativeChildEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const child = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(?:BUN_INSPECT(?:_.*)?|NODE_INSPECT(?:_.*)?)$/i.test(name)));
  const optionsKey = Object.keys(child).find((name) => name.toLowerCase() === 'node_options');
  if (optionsKey && child[optionsKey]) {
    const tokens = child[optionsKey]!.match(/"(?:\\.|[^"])*"|'[^']*'|\S+/g) ?? [];
    const kept: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!.replace(/^["']|["']$/g, '');
      if (/^--inspect(?:-brk|-wait|-port)?(?:=|$)/.test(token)) {
        if (token === '--inspect-port' && tokens[i + 1] && !tokens[i + 1]!.startsWith('--')) i++;
      } else kept.push(tokens[i]!);
    }
    if (kept.length) child[optionsKey] = kept.join(' '); else delete child[optionsKey];
  }
  return child;
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith('..\\') && !path.isAbsolute(relative);
}

function* externalPath(checkout: string, env: NodeJS.ProcessEnv): Iterable<string> {
  const root = realpathSync.native(checkout);
  for (const entry of (envValue(env, 'PATH') ?? '').split(';')) {
    const directory = entry.replace(/^"(.*)"$/, '$1');
    // Drive-relative and rooted-without-drive paths still depend on cwd.
    if (!path.isAbsolute(directory) || path.parse(directory).root.length < 2 || inside(checkout, directory)) continue;
    try {
      const resolved = realpathSync.native(directory);
      // A junction can introduce PATH syntax even when its own name was safe.
      if (!/[;"\x00-\x1f\x7f]/.test(resolved) && !inside(root, resolved) && statSync(resolved).isDirectory()) yield resolved;
    } catch { /* Ignore unavailable PATH directories. */ }
  }
}

export function windowsToolPath(name: 'git' | 'claude', checkout: string, env = process.env): string | undefined {
  const root = realpathSync.native(checkout);
  const suffixes = name === 'claude' ? ['.com', '.exe', '.bat', '.cmd'] : ['.com', '.exe'];
  let shim: string | undefined;
  for (const directory of externalPath(checkout, env)) {
    for (const suffix of suffixes) {
      const candidate = path.join(directory, `${name}${suffix}`);
      try {
        const resolved = realpathSync.native(candidate);
        if (inside(root, resolved) || !statSync(resolved).isFile()) continue;
        // As before, prefer native executables and use a shell only for a shim.
        if (!/\.(?:cmd|bat)$/i.test(resolved)) return resolved;
        if (name === 'claude') shim ??= resolved;
      } catch { /* Continue to the next explicit installation. */ }
    }
  }
  return shim;
}

export function gitExecutable(checkout: string): string {
  if (process.platform !== 'win32') return 'git';
  const executable = windowsToolPath('git', checkout);
  if (!executable) throw new Error('Git was not found in an absolute PATH directory outside the checkout.');
  return executable;
}

export function windowsSystemExecutable(name: 'cmd.exe' | 'powershell.exe', env = process.env): string {
  const root = envValue(env, 'SystemRoot') ?? 'C:\\Windows';
  if (!/^[a-z]:[\\/]/i.test(root)) throw new Error('Windows SystemRoot must be a fully qualified system directory.');
  const system = path.join(root, 'System32');
  return name === 'cmd.exe' ? path.join(system, name) : path.join(system, 'WindowsPowerShell', 'v1.0', name);
}

export function windowsClaudeShim(file: string, args: readonly string[], checkout: string, env = process.env) {
  const command = [file, ...args];
  // cmd expands some characters even in double quotes. Refuse them before
  // handing a resolved npm shim any arguments, including an enrollment bearer.
  if (command.some((arg) => /["%!&|<>^\x00-\x1f]/.test(arg))) return undefined;
  const child = Object.fromEntries(Object.entries(nativeChildEnvironment(env)).filter(([key]) =>
    !['path', 'nodefaultcurrentdirectoryinexepath'].includes(key.toLowerCase()),
  ));
  return {
    executable: windowsSystemExecutable('cmd.exe', env),
    args: ['/d', '/s', '/v:off', '/c', `"${command.map((arg) => `"${arg}"`).join(' ')}"`],
    env: { ...child, PATH: [...externalPath(checkout, env)].join(';'), NoDefaultCurrentDirectoryInExePath: '1' },
  };
}
