import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { openResponseGate, provider, type Client } from '../../cli/src/responseGate';
import { responderEnvironment, runResponder } from '../../cli/src/responder';

const prompt = 'STMA synthetic question. Return one JSON object.';
const text = JSON.stringify({ kind: 'questions', answer: 'The sample passed.' });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('drops parent credentials, user configuration, shell and endpoint overrides', () => {
  vi.stubEnv('STMA_TOKEN', randomUUID());
  vi.stubEnv('NODE_OPTIONS', '--inspect');
  vi.stubEnv('OPENAI_BASE_URL', 'https://untrusted.invalid');
  for (const runtime of ['claude-code','codex'] as const) {
    const env = responderEnvironment('/isolated', 'http://127.0.0.1:1', 'localhost-only', runtime);
    expect(env.STMA_TOKEN).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.OPENAI_BASE_URL).toBeUndefined();
    expect(env.HOME).toBe('/isolated');
  }
});

it('forwards a fixed packet once, excludes CLI metadata and tools, refuses unexpected tool responses', async () => {
  let count = 0;
  const result = { status: 'completed', usage: { input_tokens: 2, output_tokens: 3 },
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] };
  const actual = fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    count++;
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(init.redirect).toBe('error');
    expect(JSON.parse(String(init.body))).toMatchObject({ tools: [], tool_choice: 'none', input: prompt, store: false });
    expect(String(init.body)).not.toContain('sensitive');
    return Response.json(count === 1 ? result : { ...result, output: [{ type: 'function_call' }] });
  });
  const packet = { client: 'codex' as Client, model: 'fixture', prompt, signal: AbortSignal.timeout(5000) };
  const complete = provider('synthetic');
  const gate = await openResponseGate(packet, async () => true, complete);
  const call = (token: string) => actual(gate.url + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer ' + token },
    body: JSON.stringify({ model: 'fixture', input: [{ role: 'user', content: [{ text: prompt }] }],
      tools: [{ name: 'sensitive' }], extra: 'sensitive' }) });
  try {
    expect((await call('wrong')).status).toBe(403);
    expect(await (await call(gate.token)).text()).toContain('response.completed');
    expect((await call(gate.token)).status).toBe(403);
    expect(count).toBe(1);
    await expect(complete(packet)).rejects.toThrow('Unsupported model output');
  } finally { await gate.close(); }
});

// Optional installed-client smoke. Explicit paths only, no provider calls,
// no checkout data. The local completion is the entire model boundary.
for (const runtime of ['codex', 'claude-code'] as const) {
  const executable = process.env[runtime === 'codex' ? 'STMA_TEST_RESPONSE_CODEX' : 'STMA_TEST_RESPONSE_CLAUDE'];
  it.runIf(executable)('uses one isolated ' + runtime + ' turn with a synthetic provider', async () => {
    let starts = 0;
    const result = await runResponder({ runtime, executable: executable!, key: 'fixture',
      model: runtime === 'codex' ? 'gpt-5.4-mini' : 'claude-sonnet-4-6' }, process.cwd(), prompt,
      runtime === 'codex' ? null : 50, AbortSignal.timeout(18000), async () => true, async input => {
        expect(input.prompt).toBe(prompt);
        starts++;
        return { text, inputTokens: 22, outputTokens: 11 };
      });
    expect(result.text).toBe(text);
    expect(result.tokens).toBe(33);
    expect(starts).toBe(1);
  });
}
