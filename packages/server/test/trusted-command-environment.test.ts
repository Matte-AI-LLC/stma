import { expect, it } from 'vitest';
import { trustedCommand } from '../../cli/src/trustedCommand';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

it('strips inherited inspector settings for ordinary native probes while preserving user configuration', () => {
  const checkout = mkdtempSync(path.join(os.tmpdir(), 'stma-child-env-'));
  try {
    const env = {
      ...process.env,
      PATH: path.dirname(process.execPath),
      BUN_INSPECT: 'ws://127.0.0.1:9230',
      NODE_INSPECT_RESUME_ON_START: '1',
      NODE_OPTIONS: '--max-old-space-size=2048 --inspect=127.0.0.1:9230 --require trusted-loader',
      CLAUDE_CONFIG_DIR: '/fixture/config', ANTHROPIC_MODEL: 'owner-model',
    };
    const invocation = trustedCommand('node', ['--version'], checkout, env);
    expect(invocation.env).toMatchObject({ NODE_OPTIONS: '--max-old-space-size=2048 --require trusted-loader',
      CLAUDE_CONFIG_DIR: '/fixture/config', ANTHROPIC_MODEL: 'owner-model' });
    expect(invocation.env).not.toHaveProperty('BUN_INSPECT');
    expect(invocation.env).not.toHaveProperty('NODE_INSPECT_RESUME_ON_START');
    expect(env.BUN_INSPECT).toBe('ws://127.0.0.1:9230');
  } finally { rmSync(checkout, { recursive: true, force: true }); }
});
