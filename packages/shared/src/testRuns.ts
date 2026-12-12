import { z } from 'zod/v3';
import { simpleCommands } from './commandRules';

/**
 * Test runs the hook saw (2026-12-05).
 *
 * `tests_claim` compares what an agent said at finish with what it reported in
 * its checkpoints, and both are the agent's word. Where STMA's hooks run, they
 * also see every shell command the agent runs, so they can say something the
 * agent cannot talk its way around: whether a test command ran at all.
 *
 * What leaves the machine is one label from this closed list and an outcome,
 * never the command: a command line can carry paths, hosts and secrets, and
 * the label is all the comparison needs. A command is recognised by its
 * leading words (after `VAR=value` assignments and an `npx`-style launcher),
 * so text inside an argument, such as a commit message, is not a test run.
 */

export const TEST_RUNNERS = [
  'npm test',
  'pnpm test',
  'yarn test',
  'bun test',
  'deno test',
  'node --test',
  'vitest',
  'jest',
  'mocha',
  'playwright test',
  'pytest',
  'tox',
  'go test',
  'cargo test',
  'dotnet test',
  'mvn test',
  'gradle test',
  'rspec',
  'rake test',
  'phpunit',
  'mix test',
  'swift test',
  'ctest',
  'make test',
] as const;
export type TestRunner = (typeof TEST_RUNNERS)[number];

export const TEST_RUN_OUTCOMES = ['passed', 'failed', 'unknown'] as const;
export type TestRunOutcome = (typeof TEST_RUN_OUTCOMES)[number];

export const testRunObservationSchema = z.object({
  runner: z.enum(TEST_RUNNERS),
  /** From an exit code the client handed the hook; `unknown` when it handed none. */
  outcome: z.enum(TEST_RUN_OUTCOMES),
});
export type TestRunObservation = z.infer<typeof testRunObservationSchema>;

/** Words that start a command but are not it: `npx vitest` is vitest. */
const LAUNCHERS = new Set(['npx', 'bunx', 'pnpx', 'env', 'time', 'nice', 'sudo', 'command', 'exec']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

const base = (word: string) => {
  const name = word.replace(/\\/g, '/').split('/').pop() ?? word;
  return name.replace(/\.(cmd|exe|bat|ps1)$/i, '').toLowerCase();
};

/** `test`, or a script named like one (`test:unit`, `test-e2e`). */
const isTestScript = (word: string | undefined) => Boolean(word && /^test([:._-].*)?$/i.test(word));

function runnerOfWords(input: string[]): TestRunner | null {
  let start = 0;
  while (start < input.length && (ASSIGNMENT.test(input[start]!) || LAUNCHERS.has(base(input[start]!)))) start += 1;
  const words = input.slice(start);
  const head = words[0] ? base(words[0]) : '';
  const next = words[1];
  const sub = next?.toLowerCase();
  switch (head) {
    case 'npm':
      return sub === 't' || isTestScript(next) || (sub === 'run' && isTestScript(words[2])) || (sub === 'run-script' && isTestScript(words[2])) ? 'npm test' : null;
    case 'pnpm':
      if (sub === 'exec' || sub === 'dlx') return runnerOfWords(words.slice(2));
      return isTestScript(next) || (sub === 'run' && isTestScript(words[2])) ? 'pnpm test' : null;
    case 'yarn':
      return isTestScript(next) || (sub === 'run' && isTestScript(words[2])) ? 'yarn test' : null;
    case 'bun':
      return isTestScript(next) || (sub === 'run' && isTestScript(words[2])) ? 'bun test' : null;
    case 'deno':
      return sub === 'test' ? 'deno test' : null;
    case 'node':
      return words.includes('--test') ? 'node --test' : null;
    case 'vitest':
    case 'jest':
    case 'mocha':
    case 'pytest':
    case 'tox':
    case 'rspec':
    case 'phpunit':
    case 'ctest':
      return head as TestRunner;
    case 'py.test':
      return 'pytest';
    case 'playwright':
      return sub === 'test' ? 'playwright test' : null;
    case 'python':
    case 'python3':
    case 'py':
      return sub === '-m' && words[2]?.toLowerCase() === 'pytest' ? 'pytest' : null;
    case 'go':
      return sub === 'test' ? 'go test' : null;
    case 'cargo':
      return sub === 'test' || sub === 'nextest' ? 'cargo test' : null;
    case 'dotnet':
      return sub === 'test' ? 'dotnet test' : null;
    case 'mvn':
    case 'mvnw':
      return words.slice(1).some((word) => word === 'test' || word === 'verify') ? 'mvn test' : null;
    case 'gradle':
    case 'gradlew':
      return words.slice(1).some((word) => word === 'test' || word === 'check') ? 'gradle test' : null;
    case 'bundle':
      return sub === 'exec' ? runnerOfWords(words.slice(2)) : null;
    case 'rake':
    case 'rails':
      return isTestScript(next) ? 'rake test' : null;
    case 'mix':
      return sub === 'test' ? 'mix test' : null;
    case 'swift':
      return sub === 'test' ? 'swift test' : null;
    case 'make':
      return words.slice(1).some((word) => isTestScript(word) || word === 'check') ? 'make test' : null;
    // A client that runs commands through a shell (`bash -lc "npm test"`): the
    // command is the argument after the flag that takes it.
    case 'bash':
    case 'sh':
    case 'zsh': {
      const flag = words.findIndex((word, index) => index > 0 && /^-[a-z]*c[a-z]*$/.test(word));
      return flag > 0 ? runnerOfWords(words.slice(flag + 1)) : null;
    }
    case 'pwsh':
    case 'powershell': {
      const flag = words.findIndex((word, index) => index > 0 && /^-(c|command)$/i.test(word));
      return flag > 0 ? runnerOfWords(words.slice(flag + 1)) : null;
    }
    case 'cmd': {
      const flag = words.findIndex((word, index) => index > 0 && /^\/[ck]$/i.test(word));
      return flag > 0 ? runnerOfWords(words.slice(flag + 1)) : null;
    }
    default:
      return null;
  }
}

/** The test runner a shell command line starts, or null. The first one wins. */
export function testRunnerOf(command: string): TestRunner | null {
  if (!command.trim()) return null;
  for (const part of simpleCommands(command)) {
    const runner = runnerOfWords(part);
    if (runner) return runner;
  }
  return null;
}
