import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fingerprintJson, localObservationSchema, type LocalObservation } from '@bridge/shared';
import { fileToolClaims } from './fileGuard.js';

type Dict = Record<string, unknown>;
const fields = (x: unknown): Dict => typeof x === 'object' && x && !Array.isArray(x) ? x as Dict : {};
const counter = (n: unknown): number | undefined =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000 ? n : undefined;
type Counts = { total: number; input: number; read?: number };
type Loop = { key: string; times: number[]; ids: string[] };
export interface MeterState {
  run?: string; file?: string; offset: number; started: number; gap?: boolean;
  total?: Counts; previous?: Counts; contextPct?: number;
  cost?: number; costSource?: LocalObservation['costSource'];
  costBase?: number; priorSession?: boolean;
  recent?: Record<string, Counts>; lastEdit?: Loop; lastTest?: Loop;
}

function counts(usage: Dict, codex: boolean): Counts | undefined {
  const raw = counter(usage.input_tokens), output = counter(usage.output_tokens);
  if (raw === undefined || output === undefined) return;
  const read = counter(codex ? usage.cached_input_tokens : usage.cache_read_input_tokens);
  const input = codex ? raw : raw + (read ?? 0) + (counter(usage.cache_creation_input_tokens) ?? 0);
  const total = (codex ? counter(usage.total_tokens) : undefined) ?? input + output;
  if (input > total || (read ?? 0) > input) return;
  return { total, input, read };
}

function add(current: Counts | undefined, next: Counts, previous?: Counts): Counts | undefined {
  const d = next.total - (previous?.total ?? 0), i = next.input - (previous?.input ?? 0);
  const r = next.read === undefined || (previous && previous.read === undefined) ||
    (current && current.read === undefined) ? undefined : next.read - (previous?.read ?? 0);
  if (d < 0 || i < 0 || (r ?? 0) < 0) return current;
  return { total: (current?.total ?? 0) + d, input: (current?.input ?? 0) + i,
    ...(r !== undefined ? { read: (current?.read ?? 0) + r } : {}) };
}

// Parse only the accounting projections. No prompts, model text, paths or
// arguments are part of the persisted state, even for an incomplete line.
export function accountLine(state: MeterState, line: string, session: string, codex: boolean) {
  let row: Dict;
  try { row = fields(JSON.parse(line)); } catch { return; }
  if (row.sessionId !== undefined && row.sessionId !== session) return;
  const timestamp = Date.parse(String(row.timestamp ?? ''));
  const payload = fields(row.payload);
  const cost = row.total_cost_usd ?? fields(payload.info).total_cost_usd;
  const knownCost = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && cost <= 1_000_000;
  if (Number.isFinite(timestamp) && timestamp < state.started) {
    if (!state.total && state.cost === undefined) {
      state.priorSession = true;
      if (knownCost) state.costBase = cost;
    }
    return;
  }
  if (codex && row.type === 'event_msg' && payload.type === 'token_count') {
    const info = fields(payload.info);
    const all = counts(fields(info.total_token_usage), true);
    const last = counts(fields(info.last_token_usage), true);
    if (!all) return;
    if (state.previous) state.total = add(state.total, all, state.previous);
    else if (last) state.total = add(state.total, last);
    state.previous = all;
    const window = counter(info.model_context_window);
    if (window && last) state.contextPct = Math.min(100, Math.round(last.total * 100 / window));
  } else if (!codex && row.type === 'assistant') {
    const message = fields(row.message);
    const value = counts(fields(message.usage), false);
    if (!value || typeof message.id !== 'string' || !message.id) return;
    const key = fingerprintJson(message.id);
    const previous = state.recent?.[key];
    if (previous && value.total <= previous.total) return;
    state.total = add(state.total, value, previous);
    state.recent = Object.fromEntries([...Object.entries(state.recent ?? {}), [key, value]].slice(-128));
  }
  // Client-side totals are estimates unless the source explicitly labels a
  // metered value. Never infer USD from tokens or a model name.
  if (knownCost && (!state.priorSession || state.costBase !== undefined)) {
    // A transcript can predate a run by many turns. The amount already
    // accumulated in that session never belongs to this run.
    const delta = cost - (state.costBase ?? 0);
    if (delta < 0) return;
    const source = row.cost_source === 'measured' ? 'measured' : 'estimate';
    if (state.costSource !== 'measured' || source === 'measured') {
      state.cost = source === state.costSource ? Math.max(state.cost ?? 0, delta) : delta;
      state.costSource = source;
    }
  }
}

const maxChunk = 2_097_152;
function codexTranscript(home: string, id: string) {
  // A v7 thread ID identifies the day of creation. Bound lookup to adjacent
  // day partitions for time zones and require exactly one matching rollout.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return;
  const at = parseInt(id.replaceAll('-', '').slice(0, 12), 16);
  const base = realpathSync(path.join(home, '.codex/sessions'));
  const matches: string[] = [];
  for (const diff of [-86400000, 0, 86400000]) {
    const dir = path.join(base, ...new Date(at + diff).toISOString().slice(0, 10).split('-'));
    try {
      if (realpathSync(dir) !== dir) continue;
      for (const name of readdirSync(dir)) if (name.startsWith('rollout-') && name.endsWith('-' + id + '.jsonl'))
        matches.push(path.join(dir, name));
    } catch { /* Missing day. */ }
  }
  return matches.length === 1 ? matches[0] : undefined;
}
function readCounters(state: MeterState, payload: Dict, codex: boolean, home: string, start: boolean) {
  const session = payload.session_id ?? payload.thread_id ?? payload.conversation_id;
  const file = payload.transcript_path ?? (codex && typeof session === 'string' ? codexTranscript(home, session) : undefined);
  if (typeof session !== 'string' || !/^[a-zA-Z0-9_-]{6,128}$/.test(session) ||
      typeof file !== 'string' || !path.isAbsolute(file) || !file.endsWith('.jsonl')) return;
  const base = realpathSync(path.join(home, codex ? '.codex/sessions' : '.claude/projects'));
  const real = realpathSync(file);
  if (!real.startsWith(base + path.sep) || path.join(realpathSync(path.dirname(file)), path.basename(file)) !== real ||
      (path.basename(real) !== session + '.jsonl' && !(codex && path.basename(real).endsWith('-' + session + '.jsonl')))) return;
  const fd = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || (process.platform !== 'win32' && info.uid !== process.getuid!())) return;
    const identity = fingerprintJson([info.dev, info.ino, session]);
    if ((state.file && identity !== state.file) || info.size < state.offset) {
      // A replacement might be a copy of old history. Resume at its tail.
      state.offset = info.size;
      state.gap = true;
      delete state.previous;
    }
    if (start && !state.file) {
      state.offset = info.size;
      if (info.size > 0) {
        // Read a bounded tail for the previous session total. When this
        // reference is unknown, leave USD absent for the run.
        state.priorSession = true;
        const tail = Buffer.alloc(Math.min(256 * 1024, info.size));
        const read = readSync(fd, tail, 0, tail.length, info.size - tail.length);
        for (const line of tail.toString('utf8', 0, read).split('\n').reverse()) {
          try {
            const row = fields(JSON.parse(line));
            if (row.sessionId !== undefined && row.sessionId !== session) continue;
            const total = row.total_cost_usd ?? fields(fields(row.payload).info).total_cost_usd;
            if (typeof total === 'number' && Number.isFinite(total) && total >= 0 && total <= 1_000_000) {
              state.costBase = total;
              break;
            }
          } catch { /* Incomplete or unrelated record. */ }
        }
      }
    }
    state.file = identity;
    if (info.size === state.offset) return;
    const chunk = Buffer.alloc(Math.min(maxChunk, info.size - state.offset));
    const size = readSync(fd, chunk, 0, chunk.length, state.offset);
    const end = chunk.subarray(0, size).lastIndexOf(10);
    if (end < 0) {
      if (size === maxChunk) { state.offset += size; state.gap = true; }
      return;
    }
    for (const line of chunk.toString('utf8', 0, end).split('\n')) accountLine(state, line, session, codex);
    state.offset += end + 1;
  } finally { closeSync(fd); }
}

function repeat(previous: Loop | undefined, value: unknown, id: unknown, now: number) {
  const key = fingerprintJson(value);
  const last = previous?.key === key ? previous : undefined;
  const digest = typeof id === 'string' && id ? fingerprintJson(id) : undefined;
  if (digest && last?.ids.includes(digest)) return last;
  return { key, times: [...(last?.times ?? []).filter((at) => at >= now - 120_000 && at <= now), now].slice(-6),
    ids: digest ? [...(last?.ids ?? []), digest].slice(-12) : [] };
}

export function observeHook(input: {
  root: string; from?: string; target: string; payload: Dict; runId?: string; previous?: MeterState; now: number;
  event: string; test?: unknown; home?: string; enabled: boolean;
}) {
  const { runId, event, now, payload } = input;
  const state: MeterState = input.previous && (input.previous.run === runId || (!input.previous.run && runId))
    ? { ...input.previous, run: runId } : { started: now, offset: 0, run: runId };
  if (input.enabled && ['claude-code', 'codex'].includes(input.target)) {
    try { readCounters(state, payload, input.target === 'codex', input.home ?? os.homedir(), event === 'start'); }
    catch { /* Unknown, never a zero measurement. */ }
  }
  let loop: LocalObservation['loop'];
  if (event === 'heartbeat') {
    try {
      const paths = fileToolClaims(input.root, payload, input.from).map((row) => row.resourceKey).sort();
      state.lastEdit = repeat(state.lastEdit, paths, payload.tool_use_id, now);
      if (state.lastEdit.times.length >= 6) loop = 'repeated_edit';
    } catch { /* Other tools do not count as edits. */ }
    const test = fields(input.test);
    if (test.outcome === 'failed') {
      const response = fields(payload.tool_response);
      const failure = response.stderr ?? response.output ?? response.stdout;
      const marker = typeof failure === 'string' ? failure.trim().slice(-1024).replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, '') : '';
      state.lastTest = repeat(state.lastTest, [test.runner, fields(payload.tool_input).command, marker], payload.tool_use_id, now);
      if (state.lastTest.times.length >= 4) loop = 'repeated_test_failure';
    } else if (test.outcome === 'passed') delete state.lastTest;
  }
  const unknown = !input.enabled || state.gap;
  const observed = unknown ? undefined : state.total;
  const reported = localObservationSchema.safeParse({ runId, ...observed, loop,
    ...(unknown ? {} : { contextPct: state.contextPct, cost: state.cost, costSource: state.costSource }) });
  const observation = reported.success && (observed || loop || reported.data.cost !== undefined) ? reported.data : undefined;
  return { state, observation };
}
