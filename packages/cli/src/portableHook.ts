import path from 'node:path';
import { checkoutRelativePath } from './fileGuard.js';
import type { WorkClaim } from '@bridge/shared';

type Payload = Record<string, unknown>;
function object(value: unknown): Payload {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Payload : {};
}
const nativeEdits = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'apply_patch']);

export function portableEvent(root: string, input: Payload) {
  if (typeof input.session_id !== 'string' || !input.session_id.trim() || input.session_id.length > 300) throw Error('Invalid session.');
  const event = input.hook_event_name;
  const payload: Payload = { session_id: input.session_id, hook_event_name: event };
  if (event === 'UserPromptSubmit') return { type: 'start', payload } as const;
  if (event === 'Stop') return input.continuation_active === true ? undefined : { type: 'finish', payload } as const;
  if (event !== 'PostToolUse' && event !== 'PreToolUse') return;
  const profile = object(input.tool_profile);
  const params = object(profile.input);
  const name = String(input.tool_name);
  Object.assign(payload, { tool_name: name, tool_input: input.tool_input, tool_response: input.tool_result });
  if (profile.name === 'shell') {
    if (typeof params.command !== 'string') throw Error('Missing shell command.');
    Object.assign(payload, { tool_name: 'Bash', tool_input: { command: params.command }, tool_response: profile.result });
  }
  if (event === 'PostToolUse') return { type: 'heartbeat', payload } as const;
  if (profile.name === 'file.modify') {
    if (!Array.isArray(params.operations) || !params.operations.length || params.operations.length > 200) throw Error('Invalid edit.');
    const files = new Set<string>();
    for (const operation of params.operations) {
      const op = object(operation);
      const paths = op.kind === 'move' ? [op.from, op.to] : ['write', 'edit', 'delete'].includes(String(op.kind)) ? [op.path] : [];
      if (!paths.length) throw Error('Unknown file operation.');
      for (const file of paths) {
        if (typeof file !== 'string' || !path.isAbsolute(file) || /[\0\n\r]/.test(file)) throw Error('Invalid path.');
        files.add(checkoutRelativePath(root, root, file));
      }
    }
    if (files.size > 200) throw Error('Too many files.');
    const claims: WorkClaim[] = [...files].map((resourceKey) => ({ resourceType: 'path', resourceKey, access: 'write' }));
    return { type: 'guard', payload, claims } as const;
  }
  // Unknown profiles are opaque. Only separately recognized native handlers
  // can inspect their original tool name and input.
  if (nativeEdits.has(name) || ['Bash', 'PowerShell'].includes(String(payload.tool_name))) return { type: 'guard', payload } as const;
}
