import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { nativeChildEnvironment, windowsClaudeShim, windowsToolPath } from './windowsCommands.js';

const envValue = (env: NodeJS.ProcessEnv, key: string) =>
  env[Object.keys(env).find((name) => name.toLowerCase() === key.toLowerCase()) ?? key];

/** Resolve from absolute PATH entries, never from the checkout or its children. */
export function trustedExecutable(command: string, cwd: string, env = process.env): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(command)) throw new Error('Expected a bare executable name.');
  const windows = process.platform === 'win32';
  if (windows && (command === 'git' || command === 'claude')) {
    const installed = windowsToolPath(command, cwd, env);
    if (!installed) throw new Error(`No ${command} executable was found outside the checkout on the absolute PATH.`);
    return installed;
  }
  const root = realpathSync(cwd);
  const within = (base: string, file: string) => {
    const relative = path.relative(base, file);
    return !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };
  const extensions = windows ? ['.exe', '.com', '.cmd', '.bat'] : [''];
  for (const raw of (envValue(env, 'PATH') ?? '').split(path.delimiter)) {
    const directory = raw.replace(/^"|"$/g, '');
    if (!path.isAbsolute(directory)) continue;
    if (within(root, directory) || within(path.resolve(cwd), directory)) continue;
    for (const extension of extensions) {
      try {
        const candidate = realpathSync(path.join(directory, command + extension));
        if (within(root, candidate)) continue;
        if (!statSync(candidate).isFile()) continue;
        if (!windows) accessSync(candidate, constants.X_OK);
        return candidate;
      } catch { /* A missing or unreadable PATH entry is not a fallback to cwd. */ }
    }
  }
  throw new Error(`No ${command} executable was found outside the checkout on the absolute PATH.`);
}

/** cmd shims require cmd.exe, but the command name must already be resolved. */
export function executableInvocation(file: string, args: string[], platform = process.platform, env = process.env) {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) return { file, args, windowsVerbatimArguments: false };
  if (!path.win32.isAbsolute(file) || [file, ...args].some((value) => /[\0\r\n"%!^&|<>]/.test(value))) {
    throw new Error('Unsafe Windows command shim path or argument.');
  }
  const systemRoot = envValue(env, 'SystemRoot');
  if (!systemRoot || !path.win32.isAbsolute(systemRoot)) throw new Error('An absolute Windows SystemRoot is required.');
  return {
    file: path.win32.join(systemRoot, 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', `"${[file, ...args].map((value) => `"${value}"`).join(' ')}"`],
    windowsVerbatimArguments: true,
  };
}

export function trustedCommand(command: string, args: string[], cwd: string, env = process.env) {
  const file = trustedExecutable(command, cwd, env);
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    // Preserve the existing Windows launcher's sanitized child PATH and cwd
    // search opt-out for npx/collector shims as well as Claude setup.
    const shim = windowsClaudeShim(file, args, cwd, env);
    if (!shim) throw new Error('Unsafe Windows command shim path or argument.');
    return { file: shim.executable, args: shim.args, env: shim.env, windowsVerbatimArguments: true };
  }
  return { ...executableInvocation(file, args, process.platform, env), env: nativeChildEnvironment(env) };
}
