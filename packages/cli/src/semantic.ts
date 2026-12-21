import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { Node, Language } from '@vscode/tree-sitter-wasm';
import { integrityPathSchema } from '@bridge/shared';
import { trustedCommand } from './trustedCommand.js';

declare const STMA_BUNDLED_VERSION: string;
declare const STMA_PARSER_DIGESTS: Record<string, string>;
type ParserLib = typeof import('@vscode/tree-sitter-wasm');
type Side = 'left' | 'right';
type Change = { path: string; side: Side; before: string; after: string; regular: boolean };
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const safeName = /^(?:[a-zA-Z_$][\w$]*)(?:\.[a-zA-Z_$][\w$]*)*$/;
const maxBlob = 256 * 1024;
const maxFiles = 100;
const maxBytes = 8 * 1024 * 1024;
const limits = 'Only supported declarations in changed JS, TS, TSX and Python files are compared. Renames look like removal. A matching name can refer to another definition. Review the diff and run tests.';

function grammar(file: string) {
  if (/\.tsx$/i.test(file)) return 'tsx';
  if (/\.[mc]?ts$/i.test(file)) return 'typescript';
  if (/\.[mc]?jsx?$/i.test(file)) return 'javascript';
  if (/\.pyi?$/i.test(file)) return 'python';
}

let parserRuntime: Promise<{ lib: ParserLib; directory: string }> | undefined;
async function loadParsers() {
  const req = createRequire(import.meta.url);
  let lib: ParserLib;
  let directory: string;
  if (typeof STMA_PARSER_DIGESTS === 'undefined') {
    if (typeof STMA_BUNDLED_VERSION !== 'undefined') throw new Error('Use the standalone CLI');
    directory = path.dirname(req.resolve('@vscode/tree-sitter-wasm'));
    lib = req('@vscode/tree-sitter-wasm');
  } else {
    directory = fileURLToPath(new URL('./semantic/', import.meta.url));
    for (const [file, expected] of Object.entries(STMA_PARSER_DIGESTS)) {
      const bytes = readFileSync(path.join(directory, file));
      if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Parser mismatch');
    }
    lib = req(path.join(directory, 'tree-sitter.cjs'));
  }
  await lib.Parser.init({ locateFile: file => path.join(directory, file) });
  return { lib, directory };
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
type Scan = { declarations: Map<string, string[]>; names: Set<string> };
function scan(root?: Node): Scan {
  const declarations = new Map<string, string[]>();
  const names = new Set<string>();
  // Preserve literal contents, parameter types and defaults. Ignore comments,
  // layout and function bodies. Overloads contribute separate signatures.
  function signature(n: Node, skip?: number): string {
    if (n.id === skip || n.type === 'comment') return '';
    if (n.childCount === 0 || n.type === 'string') return JSON.stringify([n.type, n.text]);
    return n.children.map(child => child && signature(child, skip)).join('');
  }
  function visit(n: Node, prefix: string, top: boolean) {
    const name = n.childForFieldName('name')?.text;
    const scope = /^(?:class_declaration|class_definition|abstract_class_declaration|interface_declaration|internal_module)$/.test(n.type);
    const fun = /^(?:function_definition|function_declaration|function_signature|generator_function_declaration|method_definition|method_signature|abstract_method_signature)$/.test(n.type);
    const value = n.type === 'variable_declarator' ? n.childForFieldName('value') : null;
    const arrow = value && ['arrow_function', 'function_expression'].includes(value.type);
    if (/^(?:identifier|property_identifier|type_identifier)$/.test(n.type)) names.add(n.text);
    if (top && name && (scope || fun || arrow || n.type === 'type_alias_declaration')) {
      const id = prefix + name;
      if (!safeName.test(id) || id.length > 180) throw new Error('Unsupported name');
      const body = (arrow ? value : n).childForFieldName('body');
      const list = declarations.get(id) ?? [];
      list.push(hash(signature(n, body?.id)));
      declarations.set(id, list);
    }
    for (const child of n.namedChildren) {
      if (!child) continue;
      visit(child, scope && name ? prefix + name + '.' : prefix, top && !fun && !arrow &&
        !['function_expression', 'arrow_function', 'class', 'lambda'].includes(n.type));
    }
  }
  if (root) visit(root, '', true);
  return { declarations, names };
}

function changes(raw: string, side: Side) {
  const parts = raw.split('\0');
  const rows: Change[] = [];
  for (let i = 0; i < parts.length - 1; i += 2) {
    const [a, b, before, after] = parts[i].slice(1).split(' ');
    if (!oid.test(before) || !oid.test(after) || !parts[i + 1]) throw new Error('Bad diff');
    rows.push({ path: parts[i + 1], side, before, after, regular: [a, b].every(mode => /^(?:100755|100644|000000)$/.test(mode)) });
  }
  return rows;
}

export async function checkSemantic(root: string, args: string[]) {
  const { values } = parseArgs({ args, options: {
    left: { type: 'string', multiple: true }, right: { type: 'string', multiple: true },
  } });
  const left = values.left?.[0]?.toLowerCase(), right = values.right?.[0]?.toLowerCase();
  if (!left || !right || !oid.test(left) || !oid.test(right) || values.left?.length !== 1 || values.right?.length !== 1)
    throw new Error('Supply two full commit IDs');
  const deadline = Date.now() + 30_000;
  const scratch = mkdtempSync(path.join(tmpdir(), 'stma-merge-'));
  try {
    // A clean bare repository sees the existing objects read-only. Repository
    // config, attributes drivers, hooks, replacement refs and network fetches
    // cannot select external commands. Only the temporary repo gets new objects.
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_ATTR_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C',
    };
    function git(args: string[], cwd = scratch, merging = false) {
      const cmd = trustedCommand('git', ['--no-pager', '--no-replace-objects', '--literal-pathspecs',
        '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', ...args], root, env);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Time limit');
      const r = spawnSync(cmd.file, cmd.args, {
        cwd, env: cmd.env, windowsVerbatimArguments: cmd.windowsVerbatimArguments, killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: Math.min(remaining, 8000), maxBuffer: 2 * 1024 * 1024,
      });
      if (r.error || (r.status !== 0 && !(merging && r.status === 1))) throw new Error('Git failed');
      return { data: r.stdout, conflict: r.status === 1 };
    }
    const objects = git(['rev-parse', '--path-format=absolute', '--git-path', 'objects'], root).data.replace(/\r?\n$/, '');
    if (!path.isAbsolute(objects) || /[\r\n"]/.test(objects) ||
        objects.slice(process.platform === 'win32' ? 2 : 0).includes(path.delimiter)) throw new Error('Invalid object path');
    const format = git(['rev-parse', '--show-object-format'], root).data.trim();
    if (!['sha1', 'sha256'].includes(format) || [left, right].some(id => id.length !== (format === 'sha1' ? 40 : 64)))
      throw new Error('Object format mismatch');
    git(['init', '--bare', '--quiet', '--template=', '--object-format=' + format]);
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects;
    for (const commit of [left, right]) if (git(['cat-file', '-t', commit]).data.trim() !== 'commit') throw new Error('Not a commit');
    const base = git(['merge-base', '--all', left, right]).data.trim();
    if (!oid.test(base)) throw new Error('A single common base is required');
    const merge = git(['merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', left, right], scratch, true);
    const [tree, ...paths] = merge.data.split('\0');
    if (!oid.test(tree)) throw new Error('Merge failed');
    const conflicts = paths.filter(Boolean);
    const diff = (head: string, side: Side) => changes(git(['diff', '--raw', '--no-renames', '--no-abbrev',
      '--no-ext-diff', '--no-textconv', '-z', base, head]).data, side);
    const files = [...diff(left, 'left'), ...diff(right, 'right')];
    const skipped = { unsupported: 0, limited: Math.max(0, files.length - maxFiles), unreadable: 0 };
    const refs = { left: new Set<string>(), right: new Set<string>() };
    const touched = { left: new Set<string>(), right: new Set<string>() };
    const findings: { side: Side; path: string; symbol: string; change: 'removed' | 'signature_changed' }[] = [];
    const languages = new Map<string, Language>();
    let scanned = 0, bytes = 0;
    async function read(id: string, lang: string) {
      if (/^0+$/.test(id)) return scan();
      const size = Number(git(['cat-file', '-s', id]).data.trim());
      if (size > maxBlob || !Number.isSafeInteger(size) || (bytes += size) > maxBytes) throw new Error('Blob limit');
      const data = git(['cat-file', 'blob', id]).data;
      if (/[\0\ufffd]/.test(data)) throw new Error('Invalid text');
      const { lib, directory } = await (parserRuntime ??= loadParsers());
      if (!languages.has(lang)) languages.set(lang, await lib.Language.load(path.join(directory, 'tree-sitter-' + lang + '.wasm')));
      const parser = new lib.Parser();
      try {
        parser.setLanguage(languages.get(lang)!);
        const tree = parser.parse(data);
        if (!tree) throw new Error('Parse failed');
        try {
          if (tree.rootNode.hasError) throw new Error('Invalid source');
          return scan(tree.rootNode);
        } finally { tree.delete(); }
      } finally { parser.delete(); }
    }
    for (const file of files.slice(0, maxFiles)) {
      const lang = grammar(file.path);
      if (!lang) { skipped.unsupported++; continue; }
      if (!file.regular || !integrityPathSchema.safeParse(file.path).success || file.path.includes('\ufffd')) {
        skipped.unreadable++;
        continue;
      }
      if (Date.now() >= deadline || bytes >= maxBytes) { skipped.limited++; continue; }
      try {
        const before = await read(file.before, lang), after = await read(file.after, lang);
        scanned++;
        touched[file.side].add(file.path);
        for (const name of after.names) refs[file.side].add(name);
        for (const [symbol, old] of before.declarations) {
          const next = after.declarations.get(symbol);
          if (next?.join() !== old.join()) findings.push({
            path: file.path, side: file.side, symbol, change: next ? 'signature_changed' : 'removed',
          });
        }
      } catch { skipped.unreadable++; }
    }
    const complete = !Object.values(skipped).some(Boolean) && findings.length <= 500;
    return {
      left, right, base, text_conflict: merge.conflict,
      conflict_count: conflicts.length, conflict_paths: conflicts.filter(p => integrityPathSchema.safeParse(p).success).slice(0, 100),
      scanned, skipped, complete, finding_count: findings.length, limits,
      findings: findings.slice(0, 500).map(f => {
        const opposite = f.side === 'left' ? 'right' : 'left';
        return { ...f, other_changed_file: touched[opposite].has(f.path), other_mentions_name: refs[opposite].has(f.symbol.split('.').at(-1)!) };
      }),
    };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
