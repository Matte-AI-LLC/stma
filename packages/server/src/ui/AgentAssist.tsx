/**
 * "Or let your agent do it" (2026-12-02, the owner's word): a long form reads
 * as a chore, and the person in front of it usually has a coding agent
 * connected that can fill it from the repository in one sentence. The card
 * sits beside the form and names the MCP tool, who may call it, and a prompt
 * to copy.
 *
 * It promises nothing about the agent's judgement: what the agent sends goes
 * through the same checks as the form, and the result lands on the same page.
 * Only forms an MCP tool can really fill carry one.
 */
export const AgentAssist = ({
  lead,
  prompt,
  tools,
  who,
  inline = false,
}: {
  /** One sentence: what the agent can do here instead of the form. */
  lead: string;
  /** What to tell the agent, copied as it is. */
  prompt: string;
  /** The MCP tools it uses, each linked to its row in the guide. */
  tools: string[];
  /** Who may call them, in the server's own terms. */
  who: string;
  /**
   * Drawn inside something that is already a card or a dialog (an empty
   * state, the Assign work dialog): a ruled block instead of a second card.
   */
  inline?: boolean;
}) => (
  <aside class={inline ? 'assist assist-inline' : 'card card-pad assist'} aria-label="Let your agent do this">
    <span class="overline assist-over">Or let your agent do it</span>
    <p class="m0 assist-lead">{lead}</p>
    <div class="cmd assist-cmd">
      <code>{prompt}</code>
      <button class="copybtn" type="button" data-copy={prompt}>
        Copy
      </button>
    </div>
    <p class="m0 small muted">
      Uses{' '}
      {tools.map((tool, index) => (
        <>
          {index === 0 ? '' : index === tools.length - 1 ? ' and ' : ', '}
          <a href={`/docs#tool-${tool}`}>
            <code>{tool}</code>
          </a>
        </>
      ))}
      . {who}
    </p>
  </aside>
);

/**
 * The policy card's words, one copy for the editor and for Governance's
 * "No policy published yet": a project gets its own additions, never the
 * workspace's rules republished as its own.
 */
export function policyAssist(project?: { name: string; slug: string } | null) {
  return {
    lead: project
      ? `Your coding agent can write ${project.name}'s additions from the repository's own rules instead of you typing them here.`
      : "Your coding agent can write these rules from the repository's own instructions instead of you typing them here.",
    prompt: project
      ? `Read CLAUDE.md, AGENTS.md and the contributing guide in this repository. Add the rules that only ${project.name} needs to its STMA policy with publish_policy, for project ${project.slug}. Show me the lines before you publish.`
      : 'Read CLAUDE.md, AGENTS.md and the contributing guide in this repository. Publish the rules every agent in our STMA workspace must follow with publish_policy. Show me the lines before you publish.',
    tools: ['publish_policy'],
    who: "Only a workspace owner's connection can publish: a workspace connection the workspace rules, a project connection its own project's additions. Each publish is a new version, checked like the editor's form.",
  };
}
