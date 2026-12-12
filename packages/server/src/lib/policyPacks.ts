import { parseCommandRule } from '@bridge/shared';

/**
 * Starter packs for the Denied list: `command:` rules an owner adds with one
 * click instead of writing them from memory.
 *
 * A pack only fills the form. Nothing is published until the owner presses
 * Publish, every line stays editable, and a pack line is an ordinary rule once
 * it is in the document: there is no pack in the policy, only its lines. The
 * words match as written (`shared/commandRules.ts`), so a pack carries the
 * common spellings separately rather than pretending one rule covers them.
 */
export interface PolicyPack {
  key: string;
  title: string;
  why: string;
  lines: string[];
}

export const POLICY_PACKS: readonly PolicyPack[] = [
  {
    key: 'git-history',
    title: 'Destructive git',
    why: 'Rewriting shared history or throwing away work nobody has committed.',
    lines: [
      'command: "git push --force" # rewrites history others have pulled',
      'command: "git push -f" # rewrites history others have pulled',
      'command: "git reset --hard" # throws away uncommitted work',
      'command: "git clean -f" # deletes untracked files for good',
      'command: "git clean -fd" # deletes untracked files and folders for good',
      'command: "git branch -D" # deletes a branch even when its work is not merged',
    ],
  },
  {
    key: 'filesystem',
    title: 'Deleting outside the work',
    why: 'Recursive deletes aimed at the root or the home directory.',
    lines: [
      'command: "rm -rf /" # deletes the whole filesystem',
      'command: "rm -rf ~" # deletes the home directory',
      'command: "rm -rf $HOME" # deletes the home directory',
    ],
  },
  {
    key: 'secrets',
    title: 'Printing secrets',
    why: 'Commands that put secret values into the agent transcript.',
    lines: [
      'command: "cat .env" # prints secret values into the transcript',
      'command: "Get-Content .env" # prints secret values into the transcript',
      'command: "printenv" # prints every environment variable, secrets included',
    ],
  },
  {
    key: 'publishing',
    title: 'Publishing',
    why: 'Releasing something outside the repository, which cannot be taken back quietly.',
    lines: [
      'command: "npm publish" # publishes a package to the registry',
      'command: "docker push" # publishes an image to a registry',
    ],
  },
];

// A pack line that did not parse would be published as prose and guard
// nothing, the failure the form refuses for a typed line: fail at load instead.
for (const pack of POLICY_PACKS) {
  for (const line of pack.lines) {
    if (!parseCommandRule(line)) throw new Error(`policy pack ${pack.key}: "${line}" is not a command rule`);
  }
}
