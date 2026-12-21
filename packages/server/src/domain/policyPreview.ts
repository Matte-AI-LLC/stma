import { parseCommandRule, parseContentRule, type PolicyDocument } from '@bridge/shared';

export type PreviewClient = 'claude-code' | 'codex' | 'grok-cli' | 'grok-desktop';
export const clients: Record<PreviewClient, string> = {
  'claude-code': 'Claude Code', codex: 'Codex', 'grok-cli': 'Grok Build CLI', 'grok-desktop': 'Grok Build desktop',
};
type Mapping = { rule: string; coverage: 'partial' | 'native' | 'hook' | 'unsupported' | 'guidance' | 'server'; note: string };
const quoted = (value: string) => JSON.stringify(value);

/** A read-only projection. It never issues "allow", writes local settings,
 * changes the policy hash or counts a rendered snippet as a receipt. */
export function previewPolicy(doc: PolicyDocument, client: PreviewClient) {
  const lines: Mapping[] = [], deny: string[] = [], ask: string[] = [], parameters: string[] = [];
  const rules: string[] = [];
  const add = (rule: string, coverage: Mapping['coverage'], note: string) => lines.push({ rule, coverage, note });
  for (const action of ['deny', 'requireApproval'] as const) {
    const prompt = action === 'requireApproval';
    for (const rule of doc.permissions[action]) {
      const target = prompt ? ask : deny;
      const mcp = /^mcp:\s*(mcp__[\w-]+__[\w-]+)(?:\(([A-Za-z_]\w*):([\w.\/*-]{1,100})\))?$/.exec(rule);
      if (mcp) {
        if (client !== 'claude-code' || (mcp[2] && prompt)) {
          add(rule, 'unsupported', 'No equivalent client setting in this preview.');
        } else if (mcp[2]) {
          parameters.push(mcp[1] + '(' + mcp[2] + ':' + mcp[3] + ')');
          add(rule, 'partial', 'CLI deny only. Settings skip parameterized MCP rules. Missing parameters do not match.');
        } else {
          target.push(mcp[1]!);
          add(rule, 'native', 'Exact configured MCP alias and tool name required.');
        }
        continue;
      }
      if (/^mcp\s*:/i.test(rule)) { add(rule, 'unsupported', 'Use a complete MCP tool name with one optional scalar parameter.'); continue; }
      const command = parseCommandRule(rule);
      if (command) {
        const safe = command.words.every((word) => /^[a-zA-Z0-9_./@%+=-]+$/.test(word));
        if (!safe || client === 'grok-desktop' || (client === 'grok-cli' && prompt)) {
          add(rule, 'unsupported', 'This command cannot be represented safely in the selected settings.');
          continue;
        }
        const text = command.words.join(' ');
        if (client === 'claude-code') {
          for (const tool of ['Bash', 'PowerShell']) target.push(tool + '(' + text + ')', tool + '(' + text + ' *)');
        } else if (client === 'codex') {
          rules.push('{ pattern = [' + command.words.map((word) => '{ token = ' + quoted(word) + ' }').join(', ') +
            '], decision = ' + quoted(prompt ? 'prompt' : 'forbidden') + ' }');
        } else {
          for (const pattern of [text, text + ' *']) rules.push('{ action = "deny", tool = "bash", pattern = ' + quoted(pattern) + ' }');
        }
        add(rule, 'partial', 'Prefix matching can miss intervening arguments or wrappers. STMA matches ordered words.');
      } else if (parseContentRule(rule)) {
        add(rule, !prompt && (client === 'codex' || client === 'claude-code') ? 'hook' : 'unsupported',
          'Content checks need an enabled STMA file hook with inspectable added text.');
      } else add(rule, 'guidance', 'No native rule generated for free text.');
    }
  }
  for (const rule of doc.protectedPaths) {
    if (client === 'claude-code' && /^(?:[\w.-]+\/)*[\w.*-]+$/.test(rule) &&
        !rule.split('/').some((part) => part === '.' || part === '..')) {
      deny.push('Edit(/' + rule + ')');
      add(rule, 'partial', 'Project-relative Edit pattern. Check scope and shell coverage separately.');
    } else add(rule, 'unsupported', 'Path matching depends on the local sandbox, root and client.');
  }
  for (const text of [...doc.guidance, ...doc.requiredChecks]) add(text, 'guidance', 'Instruction only.');
  for (const type of doc.autonomy.requireApprovalFor) add(type, 'server', 'STMA claim approval.');
  if (doc.changeBudget.maxScopeItems || doc.changeBudget.maxPaths) add('Change budget', 'server', 'STMA scope warning.');
  add('Environment and handoff policy', 'server', 'STMA preflight and resume checks.');
  const output = client === 'claude-code' ? (deny.length || ask.length ?
      JSON.stringify({ permissions: { ...(deny.length && { deny }), ...(ask.length && { ask }) } }, null, 2) : '')
    : !rules.length ? '' : (client === 'codex' ? '[rules]\nprefix_rules' : '[permission]\nrules') + ' = [\n  ' + rules.join(',\n  ') + '\n]';
  return { lines, output, argv: parameters.length ? ['--disallowedTools', ...parameters] : [] };
}
