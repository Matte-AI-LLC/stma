import type { AgentClientType } from '@bridge/shared';
import { TERMINAL_CONNECT_TTL_MINUTES } from '../domain/enrollments';
import { grantLabel, type TokenScope } from '../lib/grants';
import { mcpConnectPrompt, mcpServerAlias, type SupportedMcpClient } from '../lib/mcpConnectPrompt';
import { connectionsHref } from '../lib/scope';

/**
 * Connecting a checkout from a workspace's Agent connections page.
 *
 * One page connects agents (2026-09-27, the owner's word: two connect screens
 * and a connections page outside every workspace were one too many). It is drawn
 * for a GET and again for the POST that answers with a one-time command, so the
 * form and the command are components rather than markup in two handlers that
 * would drift apart inside a release: what the command does, how long the code
 * lives, which clients it supports.
 *
 * Nothing here touches the database. The rules behind the form live in
 * `domain/connectRequests.ts`, which the POST handler calls.
 */

export interface ConnectTeam {
  id: string;
  name: string;
  projects: { id: string; name: string }[];
}

/**
 * The project the command will be scoped to, when the page is inside one.
 *
 * The id travels as a hidden field because the form posts to the one door that
 * issues connections. That door re-checks the caller's membership and that the
 * project belongs to one of their workspaces, so the field can only choose what
 * the person could have chosen on the page anyway.
 */
export interface ConnectHere {
  team: { name: string };
  project: { id: string; name: string };
}

/** What was typed into a refused submission, so the page can hand it back. */
export interface ConnectTyped {
  name?: string;
  device?: string;
  access?: string;
}

/**
 * The form. `here` fixes the project: inside a project the address already chose
 * it, and a picker there would offer to connect an agent to some other project.
 * Without it the caller passes the workspace and the person picks one of its
 * projects.
 */
export const ConnectCheckoutForm = ({
  action,
  here,
  teams,
  preferredAccess,
  typed,
  context,
  projectsHref,
  needsOrigin,
  canSetOrigin,
  client,
}: {
  action: string;
  here?: ConnectHere;
  teams?: ConnectTeam[];
  /** `project:<id>` of the option to open on, when the page offers a choice. */
  preferredAccess?: string;
  typed?: ConnectTyped;
  /** Hidden fields the answering page needs to come back to where this was posted. */
  context?: unknown;
  /** Where a project is created, for a workspace that has none yet. */
  projectsHref?: string;
  needsOrigin?: boolean;
  canSetOrigin?: boolean;
  client: SupportedMcpClient;
}) => {
  const idPrefix = 'tc-' + client;
  const isCodex = client === 'codex';
  const choices = (teams ?? []).filter((team) => team.projects.length > 0);
  return (
    <div class="card card-pad" style="display:flex;flex-direction:column;gap:16px">
      <div>
        <span class="overline">Fastest · one terminal command</span>
        <div class="card-title" style="margin-top:4px">{isCodex ? 'Codex' : 'Claude Code'} · Connect this checkout</div>
        {!needsOrigin ? <div class="card-note">
          Run the command yourself in the project terminal. It adds MCP, local hooks and the file
          guard under one project identity. {isCodex
            ? <>Codex keeps the entry in its user configuration across checkouts. Review hook trust in <code>/hooks</code>.</>
            : <>Claude Code keeps the entry in this checkout.</>} The credential stays in the client
          configuration and, protected for your OS user, in <code>~/.stma</code>.
        </div> : null}
      </div>
      {needsOrigin ? (
        <p class="m0 muted">
          A terminal connection needs the Git origin of its checkout.{' '}
          {canSetOrigin && projectsHref ? <a href={projectsHref}>Set Git origin on the project</a> : 'Ask a workspace owner to set the Git origin on the project.'}
        </p>
      ) : !here && choices.length === 0 ? (
        <p class="m0 muted">
          This workspace has no project yet, and a command is issued for one project because its
          hooks belong to one checkout.{' '}
          {projectsHref ? <a href={projectsHref}>Create the project</a> : 'Create the project'} first,
          or <a href={'#' + client + '-oauth'}>connect through OAuth</a>.
        </p>
      ) : (
        <form class="authform" method="post" action={action}>
          {context}
          <input type="hidden" name="mode" value="terminal" />
          {here ? <input type="hidden" name="access" value={`project:${here.project.id}`} /> : null}
          <div class="field">
            <label for={`${idPrefix}-name`}>Agent name</label>
            <input
              class="in"
              id={`${idPrefix}-name`}
              type="text"
              name="name"
              placeholder={isCodex ? 'codex-backend' : 'claude-backend'}
              value={typed?.name}
              maxlength={80}
              required
            />
            <span class="help">What teammates see on runs, and the name a lead assigns work to.</span>
          </div>
          <div class="field">
            <label for={`${idPrefix}-device`}>Machine</label>
            <input
              class="in"
              id={`${idPrefix}-device`}
              type="text"
              name="device"
              placeholder="windows-desktop"
              value={typed?.device}
              maxlength={60}
              required
            />
          </div>
          <input type="hidden" name="client" value={client} />
          {here ? (
            <div class="field">
              <span class="help m0">
                Access: <b>project only, {here.project.name}</b>, in <b>{here.team.name}</b>. The
                command is issued for this project because its hooks belong to this checkout.
              </span>
            </div>
          ) : (
            <div class="field">
              <label for={`${idPrefix}-access`}>Project</label>
              <select class="in" id={`${idPrefix}-access`} name="access" required>
                <option value="">Select a project</option>
                {choices.map((team) =>
                  team.projects.map((project) => (
                    <option
                      value={`project:${project.id}`}
                      selected={(typed?.access ?? preferredAccess) === `project:${project.id}`}
                    >
                      {project.name}
                    </option>
                  )),
                )}
              </select>
              <span class="help">
                Choose the project for this checkout. If it is missing, a workspace owner can create it or set its Git origin in Projects.
              </span>
            </div>
          )}
          <button class="btn btn-primary" type="submit" style="align-self:flex-start">
            Create connect command
          </button>
        </form>
      )}
    </div>
  );
};

/**
 * The one-time command, shown once, on the page that asked for it.
 *
 * It is the reason the POST answers with a page instead of a redirect: nothing
 * stores the code, so a redirect would lose it.
 */
export const ConnectCommand = ({
  command,
  expires,
  agent,
  device,
  client,
  scope,
  teamSlug,
  projectName,
}: {
  command: string;
  expires: number;
  agent: string;
  device: string;
  client: AgentClientType;
  scope: TokenScope;
  teamSlug?: string | null;
  projectName?: string | null;
}) => (
  <div class="reveal" id="terminal-connect">
    <div class="reveal-head">
      <span class="ic">✓</span>
      <div>
        <div class="reveal-title">Run this in a terminal, inside the checkout</div>
        <div class="reveal-sub">
          There is nothing to send to your agent. Paste this command yourself in the project terminal. Do
          not paste it into the agent. The code is a one-use secret. It is shown only now, works once and expires in{' '}
          {TERMINAL_CONNECT_TTL_MINUTES} minutes. The command shows the workspace and project
          and asks before it connects anything.
        </div>
      </div>
    </div>
    <div class="cmd setup-prompt">
      <code>{command}</code>
      <button class="copybtn solid" type="button" data-copy={command} data-check-expires={expires}>
        Copy command
      </button>
    </div>
    <div class="small" style="color:var(--green-ink)">
      Connects <b>{agent}</b> on <b>{device}</b> with access:{' '}
      <b>{grantLabel({ scope, teamSlug: teamSlug ?? null, projectName: projectName ?? null })}</b>.
      Afterwards restart {client === 'codex' ? 'Codex' : 'Claude Code'} in that folder.
    </div>
  </div>
);

export const ConnectionPicker = () => (
  <>
    <div class="cx-options">
      <div><a href="#codex">Codex</a><small>Work in a project checkout.</small></div>
      <div><a href="#claude-code">Claude Code</a><small>Connect one Git checkout at a time.</small></div>
      <div><a href="#other-client">Cursor or another MCP client</a><small>Use your client’s remote server settings.</small></div>
      <div><a href="#claude-app">Claude app</a><small>Ask about work in Claude on web, desktop or mobile.</small></div>
      <div><a href="#chatgpt">ChatGPT</a><small>Use STMA from a ChatGPT conversation.</small></div>
      <div><a href="#grok-bot">Grok Bot</a><small>Connect STMA to your bots.</small></div>
    </div>
    <details>
      <summary>Advanced setup</summary>
      <div class="row" style="margin-top:12px">
        <a href="#local-adapter">Local hooks after OAuth</a>
        <a href="#analyst-credential">Read-only analyst</a>
        <a href="#legacy-prompt">Legacy client</a>
      </div>
    </details>
  </>
);

const labelFor = (client: SupportedMcpClient) => client === 'codex' ? 'Codex' : 'Claude Code';

export const PickMethod = ({ client, baseUrl, project, team, existing }: {
  client: SupportedMcpClient;
  baseUrl: string;
  team: string;
  project?: string;
  existing?: { total: number; elsewhere: number };
}) => (
  <section class="cx-panel" id={client}>
    <a href="#connect">← Change application</a>
    <header>
      <h2>How will you use {labelFor(client)}?</h2>
      <p class="card-note">Server <code>{baseUrl}</code> · {team}{project && ' / ' + project}</p>
    </header>
    <div class="cx-options">
      <a href={'#' + client + '-terminal'}>
        <b>Track work and guard edits</b>
        <small>Run one command yourself in the project terminal. Includes local hooks and project-only access.</small>
      </a>
      <a href={'#' + client + '-oauth'}>
        <b>Connect from chat</b>
        <small>Paste a setup request into {labelFor(client)} and approve in your browser. Hooks are optional.</small>
      </a>
    </div>
    {existing && (
      <p class="cx-note">
        {existing.total} {labelFor(client)} {existing.total === 1 ? 'registration' : 'registrations'} in this workspace on this server.{' '}
        {existing.elsewhere > 0 && <>{existing.elsewhere} limited to other projects. </>}
        {existing.total > existing.elsewhere && <><a href="#verify">Check an existing connection</a> before adding another.</>}
      </p>
    )}
    <details open={Boolean(existing)}>
      <summary>Already using STMA on this machine?</summary>
      {client === 'codex' ? (
        <ul>
          <li>Codex loads its user configuration across checkouts. The terminal command refuses a duplicate entry name or the same MCP address, even for another project.</li>
          <li>A separate project or server, such as Stage and Production, can use a differently named OAuth entry if the client supports it. Check the server and project at approval. If the name is taken, leave it intact and use the alternate name on the chat path.</li>
          <li>A checkout may already have a local profile or hooks. Check with <code>stma adapter doctor</code> there. Codex also needs your trust in <code>/hooks</code>.</li>
        </ul>
      ) : (
        <p>Use a separate local name for each checkout. A user-wide entry can also load there. The setup request stops if it finds a conflicting name.</p>
      )}
      <p class="small muted m0">This page cannot inspect local settings or other servers. Existing entries are never replaced by the setup request.</p>
    </details>
  </section>
);

type SetupScope = {
  baseUrl: string;
  teamSlug: string;
  projectSlug?: string;
  projectName?: string;
};

export const ChatSetup = ({ client, scope, alternate = false, choices }: {
  client: SupportedMcpClient;
  scope: SetupScope;
  alternate?: boolean;
  choices: { id: string; name: string }[];
}) => {
  const codex = client === 'codex';
  const args = { ...scope, client, distinguishServer: alternate };
  const alias = mcpServerAlias(args);
  const link = connectionsHref(scope.teamSlug, scope.projectSlug);
  const label = labelFor(client);
  const id = client + (alternate ? '-alternate' : '-oauth');
  return (
    <>
      {!scope.projectSlug && choices.length > 0 ? (
        <section class="cx-panel" id={id}>
          <a href={'#' + client}>← Change method</a>
          <header><h2>Which project should {label} reach?</h2></header>
          <form class="card card-pad authform" action={link + '#' + id} method="get">
            <label for={id + '-scope'}>Project only</label>
            <select class="in" id={id + '-scope'} name="project" required>
              <option value="">Select a project</option>
              {choices.map((p) => <option value={p.id}>{p.name}</option>)}
            </select>
            <button type="submit" class="btn btn-primary">Continue</button>
          </form>
          <a href={'#' + id + '-workspace'}>Use the entire workspace instead</a>
        </section>
      ) : null}
      <section class="cx-panel" id={!scope.projectSlug && choices.length ? id + '-workspace' : id}>
        <a href={'#' + client}>← Change method</a>
        <div class="card card-pad cx-stack">
          <div>
            <span class="overline">{label} · OAuth</span>
            <h2 class="m0">Paste this request into your {label} chat</h2>
            <p class="card-note">Review access in the browser. Confirm <b>{scope.teamSlug}</b> · {scope.projectName ? <b>Project only · {scope.projectName}</b> : <b>Entire workspace, including future projects</b>} on <code>{scope.baseUrl}</code>.</p>
          </div>
          {codex ? <p class="m0 small">Entry name <code>{alias}</code> · Existing entries are left untouched.</p> : (
            <p class="m0 small">Claude Code 2.1.186+ uses a separate name in each checkout. If your chat has no interactive terminal, finish login in that folder’s terminal.</p>
          )}
          <div class="row">
            <button class="copybtn solid" type="button" data-copy={mcpConnectPrompt(args)}>
              {codex ? 'Copy Codex setup request' : 'Copy Claude setup request'}
            </button>
            {codex && !alternate ? <a href="#codex-alternate">Name already taken?</a> : null}
          </div>
          <p class="small m0">Approve one login yourself. This connects MCP only. After login, reload or restart the target task once and <a href={link + '#verify'} data-check-refresh="">verify in that chat</a>.</p>
          <details>
            <summary>Manual fallback</summary>
            <p>In a terminal inside this checkout, run the following command only if the name is free.</p>
            {codex ? (
              <>
                <code>{`codex mcp add ${alias} --url ${scope.baseUrl}/mcp`}</code>
                <p>If Add did not start OAuth itself, run <code>{`codex mcp login ${alias}`}</code>. Never start a second login while one is open.</p>
              </>
            ) : (
              <>
                <code>{`claude mcp add --transport http --scope local NAME ${scope.baseUrl}/mcp`}</code>
                <p>Replace NAME with a unique name for this checkout, then run <code>claude mcp login NAME</code> here.</p>
              </>
            )}
          </details>
        </div>
      </section>
    </>
  );
};
