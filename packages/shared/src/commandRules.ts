/**
 * Command rules: the shell half of a policy a machine can check.
 *
 * Content rules (`contentRules.ts`) are checked where an agent edits a file
 * through its file tools. A shell command walks past that guard, and some
 * clients push file work through the shell on purpose, so a rule like "never
 * force-push" was a sentence an agent was trusted to follow and nothing more.
 * A deny line in this shape is still that sentence (an old CLI, or an agent
 * without the hook, reads it as one), and is also something the local hook can
 * evaluate before a shell command runs:
 *
 *     command: "git push --force" # rewrites history others have pulled
 *
 * The quoted text is a list of words, never a pattern. A command breaks the
 * rule when one of its simple commands (the parts between `;`, `&&`, `||`, `|`
 * and line breaks) contains every word, in order, each as a whole word, case
 * kept (a flag means different things in two cases: `git branch -d` is safe
 * and `-D` is not). So `git push origin main --force` breaks the rule above,
 * `git push --force-with-lease` does not, and `rm -rf /` does not match
 * `rm -rf /tmp/cache`. Surrounding quotes on a word are ignored, which is what
 * makes `sh -c "git push --force"` match too. That is the whole language: an
 * owner's regular expression would run on every teammate's machine before
 * every shell command, and a rule that can hang a terminal is worse than a
 * rule that cannot express everything. It is a guard against the ordinary
 * mistake, not a sandbox: a command built from variables, or spelled another
 * way (`git push -f`), needs its own rule or walks past.
 *
 * It lives in the existing deny list for the reason content rules do: the
 * policy document is fingerprinted, and a published CLI recomputes that
 * fingerprint from the fields it knows, so a new field would read as drift on
 * every machine that has not upgraded.
 */
export interface CommandRule {
  /** The published deny line, verbatim: what a report names and what a person reads. */
  rule: string;
  /** The quoted text as written. */
  text: string;
  /** Its words, in order. */
  words: string[];
  reason: string | null;
}

/** A bound, not a feature: the check runs before every shell command. */
export const MAX_COMMAND_RULES = 50;

/** A bound on one check: a heredoc the size of a file is not a command to scan whole. */
export const MAX_SCANNED_COMMAND_CHARS = 200_000;

const COMMAND_RULE_RE = /^command:\s*"([^"\r\n]{2,200})"(?:\s+(?:—|–|--|-|#)\s*(.{1,300}))?\s*$/i;

/** True for a line that is trying to be a command rule, valid or not, so an editor can refuse a typo instead of publishing it as prose. */
export const looksLikeCommandRule = (line: string): boolean => /^command\s*:/i.test(line.trim());

const QUOTES = /^["'`]+|["'`]+$/g;

function words(text: string): string[] {
  return text
    .split(/\s+/)
    .map((word) => word.replace(QUOTES, ''))
    .filter((word) => word.length > 0);
}

export function parseCommandRule(line: string): CommandRule | null {
  const trimmed = line.trim();
  const match = COMMAND_RULE_RE.exec(trimmed);
  if (!match) return null;
  const parsed = words(match[1]!);
  if (parsed.length === 0) return null;
  return { rule: trimmed, text: match[1]!.trim(), words: parsed, reason: match[2]?.trim() || null };
}

/** The machine-checkable shell subset of a deny list, in published order. */
export function parseCommandRules(deny: readonly string[]): CommandRule[] {
  const rules: CommandRule[] = [];
  for (const line of deny) {
    const rule = parseCommandRule(line);
    if (rule) rules.push(rule);
    if (rules.length >= MAX_COMMAND_RULES) break;
  }
  return rules;
}

/** The simple commands of a command line, each as its words. */
export function simpleCommands(command: string): string[][] {
  return command
    .slice(0, MAX_SCANNED_COMMAND_CHARS)
    .split(/\r?\n|;|&&|\|\||\|/)
    .map(words)
    .filter((part) => part.length > 0);
}

/** Every word of the rule, in order, as whole words, within one simple command. */
function breaks(rule: CommandRule, parts: readonly string[][]): boolean {
  return parts.some((part) => {
    let next = 0;
    for (const word of part) {
      if (word === rule.words[next]) next += 1;
      if (next === rule.words.length) return true;
    }
    return false;
  });
}

/** Rules a shell command would break, in published order. */
export function matchCommandRules(rules: readonly CommandRule[], command: string): CommandRule[] {
  if (rules.length === 0 || !command.trim()) return [];
  const parts = simpleCommands(command);
  return rules.filter((rule) => breaks(rule, parts));
}
