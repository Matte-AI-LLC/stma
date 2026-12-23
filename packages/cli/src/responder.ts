import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { instructions, openResponseGate, provider, type Client, type Complete } from './responseGate.js';
import { nativeWorkerExecutable } from './workerRuntime.js';

export type LocalResponder = { runtime: Client; executable: string; model: string; key: string };
const refused = () => new Error('The isolated responder could not complete this request. Human review is needed.');

export function responderEnvironment(home: string, base: string, token: string, runtime: Client): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.platform === 'win32' ? path.join(process.env.SystemRoot!, 'System32') : '/usr/bin:/bin',
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } : {}),
    HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    LANG: 'en_US.UTF-8', NO_PROXY: '127.0.0.1', GIT_TERMINAL_PROMPT: '0',
  };
  if (runtime === 'codex') return { ...env, CODEX_HOME: home, STMA_LOCAL_REPLY: token };
  return { ...env, CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: token,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', DISABLE_AUTOUPDATER: '1' };
}

function appServerArguments(base: string) {
  return ['app-server', '--listen', 'stdio://', '-c', 'model_provider="reply"', '-c',
    'model_providers.reply={name="Local",base_url="' + base + '/v1",env_key="STMA_LOCAL_REPLY",wire_api="responses",request_max_retries=0,stream_max_retries=0}',
    '-c', 'web_search="disabled"', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="read-only"',
    '-c', 'shell_environment_policy.inherit="none"', '-c', 'check_for_update_on_startup=false',
    ...['apps','plugins','hooks','shell_tool','unified_exec','shell_snapshot','image_generation','view_image',
      'multi_agent','multi_agent_v2','code_mode','code_mode_host','mcp_shared_repl_cwd'].flatMap(feature => ['--disable', feature])];
}
function claudeArguments(model: string, cents: number | null) {
  return ['--bare', '--print', '--output-format', 'json', '--max-turns', '1', '--tools', '', '--strict-mcp-config',
    '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '', '--permission-mode', 'dontAsk',
    '--disable-slash-commands', '--no-chrome', '--no-session-persistence', '--model', model, '--system-prompt', instructions,
    ...(cents ? ['--max-budget-usd', (cents / 100).toFixed(2)] : [])];
}

type Output = { text: string; cost_cents?: number };
type Launch = { executable: string; home: string; env: NodeJS.ProcessEnv; base: string; runtime: Client;
  prompt: string; model: string; signal: AbortSignal; cents: number | null };

/** Exactly one new ephemeral App Server thread. No terminal attachment,
 * resume, approval requests, dynamic tools or user-selected sandbox knobs. */
async function launch(input: Launch): Promise<Output> {
  const { home, env, signal, executable, model, prompt, runtime, cents } = input;
  const codex = runtime === 'codex';
  const probe = spawnSync(executable, ['--version'], { cwd: home, env, shell: false, windowsHide: true, encoding: 'utf8',
    timeout: 5000, maxBuffer: 16000 });
  const version = (codex ? /^codex-cli 0\.(\d+)\.\d+$/ : /^2\.1\.(\d+) \(Claude Code\)$/).exec(probe.stdout?.trim() ?? '');
  if (probe.status !== 0 || !version || Number(version[1]) < (codex ? 179 : 278) || signal.aborted) throw refused();
  return new Promise((resolve, reject) => {
    const args = codex ? appServerArguments(input.base) : claudeArguments(model, cents);
    const child = spawn(executable, args, { cwd: home, env, shell: false, windowsHide: true, stdio: 'pipe' });
    let bytes = 0, buffer = '', thread = '', turn = '', response = '', phase = 0, failed = false;
    let completed: Output | undefined;
    const stop = () => { if (!child.killed) child.kill('SIGKILL'); };
    const abort = () => { failed = true; stop(); };
    const send = (method: string, params: object, id?: number) =>
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    const line = (s: string) => {
      if (completed || failed || !s.trim()) return;
      const m = JSON.parse(s);
      if (!codex) {
        if (m.type !== 'result' || m.is_error || m.subtype !== 'success' || typeof m.result !== 'string' ||
            m.num_turns !== 1 || m.permission_denials?.length || m.stop_reason !== 'end_turn' ||
            !Number.isFinite(m.total_cost_usd) || m.total_cost_usd < 0) throw refused();
        completed = { text: m.result.trim(), cost_cents: Math.ceil(m.total_cost_usd * 100) };
        return;
      }
      if (m.error || (m.method && m.id !== undefined) || m.method === 'error') throw refused();
      if (m.id === 1 && phase === 0 && m.result) {
        phase++;
        send('initialized', {});
        send('thread/start', { cwd: home, model, modelProvider: 'reply', approvalPolicy: 'never', sandbox: 'read-only',
          ephemeral: true, baseInstructions: instructions, developerInstructions: 'Return the single JSON response without tools.' }, 2);
      } else if (m.id === 2 && phase === 1) {
        const r = m.result;
        if (r.approvalPolicy !== 'never' || r.sandbox?.type !== 'readOnly' || r.sandbox?.networkAccess !== false ||
            r.modelProvider !== 'reply' || r.model !== model || r.thread?.ephemeral !== true || !r.thread.id ||
            realpathSync.native(r.cwd) !== home || r.instructionSources?.length) throw refused();
        thread = r.thread.id;
        phase++;
        send('turn/start', { threadId: thread, input: [{ type: 'text', text: prompt }] }, 3);
      } else if (m.id === 3 && phase === 2 && m.result?.turn?.id) {
        turn = m.result.turn.id;
        phase++;
      } else if (m.id !== undefined) throw refused();
      else if (m.method === 'item/started' || m.method === 'item/completed') {
        if (m.params?.threadId !== thread || m.params.turnId !== turn ||
            !['userMessage','agentMessage','reasoning'].includes(m.params.item?.type)) throw refused();
        if (m.method === 'item/completed' && m.params.item.type === 'agentMessage') {
          if (response) throw refused();
          response = m.params.item.text.trim();
        }
      } else if (m.method === 'turn/completed') {
        if (phase !== 3 || m.params?.threadId !== thread || m.params.turn?.id !== turn ||
            m.params.turn.status !== 'completed' || !response) throw refused();
        completed = { text: response };
        stop();
      }
    };
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', abort);
    child.stdin.on('error', () => { if (!completed) abort(); });
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if ((bytes += Buffer.byteLength(chunk)) > 1024 * 1024) { abort(); return; }
      buffer += chunk;
      try {
        let i: number;
        while ((i = buffer.indexOf('\n')) >= 0) { line(buffer.slice(0, i)); buffer = buffer.slice(i + 1); }
      } catch { abort(); }
    });
    child.once('close', code => {
      signal.removeEventListener('abort', abort);
      try { line(buffer); } catch { failed = true; }
      if (failed || signal.aborted || !completed || (!codex && code !== 0)) reject(refused());
      else resolve(completed);
    });
    if (codex) send('initialize', { clientInfo: { name: 'stma_responder', version: '1.0.0' },
      capabilities: { experimentalApi: true } }, 1);
    else child.stdin.end(prompt);
  });
}

export async function runResponder(config: LocalResponder, root: string, prompt: string, cents: number | null,
  signal: AbortSignal, check: () => Promise<boolean>, complete: Complete = provider(config.key)) {
  const { runtime, model } = config;
  if (!config.key || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/.test(model) ||
      (cents !== null && (runtime !== 'claude-code' || !Number.isSafeInteger(cents) || cents <= 0)) ||
      Buffer.byteLength(prompt) > 48_000 || signal.aborted) throw refused();
  const executable = nativeWorkerExecutable(config.executable);
  const relative = path.relative(realpathSync.native(root), executable);
  if (!(relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) throw refused();
  const home = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'stma-response-')));
  const controller = new AbortController();
  const bounded = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(85_000)]);
  try {
    const gate = await openResponseGate({ client: runtime, model, prompt, signal: bounded }, check, complete);
    try {
      const out = await launch({ executable, env: responderEnvironment(home, gate.url, gate.token, runtime),
        signal: bounded, home, model, prompt, runtime, cents, base: gate.url });
      const actual = gate.result();
      if (!actual || actual.text.trim() !== out.text || bounded.aborted) throw refused();
      return { ...out, tokens: actual.inputTokens + actual.outputTokens };
    } finally { controller.abort(); await gate.close(); }
  } finally {
    // This fresh private directory is the only child state we ever remove.
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
