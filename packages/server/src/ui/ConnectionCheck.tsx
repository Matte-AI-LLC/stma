import { SectionInfo } from './SectionInfo';
import { CHECK_MINUTES, checkDurations, type connectionCheckTargets } from '../domain/connectionChecks';
import { AUTHORIZATION_SOURCE_LABEL, type ConnectionState } from '../domain/connectionState';
import { quotePeerText } from '../lib/peerText';
import { connectionsHref } from '../lib/scope';
import { timeAgo } from '../lib/format';
import type { Token } from '../types';

type Project = { id: string; name: string; slug: string; repositoryIdentity: string | null };
export type CheckTargets = Awaited<ReturnType<typeof connectionCheckTargets>>;

/** The expected origin comes from the checkout. Copying an expected answer
 * from the console would only test the clipboard. */
export function verificationPrompt(
  baseUrl: string, team: string, projectId: string, installationId: string, check: string,
) {
  return `Check STMA in this chat using only the tools loaded here for ${baseUrl}/mcp. No new clients, nested sessions, sign-ins, file changes, snapshots, claims or work runs.
1. Call whoami on that server. Check connectionGuide.server against ${baseUrl} and credential.installationId against ${installationId}. Stop on a mismatch. If the tools are unavailable, tell me to reload this task once and try here again.
2. Call list_projects for team ${quotePeerText(team)}. Find the exact project ID ${projectId}. Compare its repositoryIdentity with this checkout's Git origin using a read-only local check. Never print or send credentials, a raw remote URL, query parameters or fragments. Use the canonical host/owner/repository identity from the local checkout. Stop if missing or mismatched.
3. Call get_policy with team ${quotePeerText(team)} and project ${projectId}. Stop on any error or project warning. Say if only defaults are in effect.
4. This request authorizes one verification receipt only. Call verify_connection on that same server with ${JSON.stringify({ check, project_id: projectId, installation_id: installationId })}, plus repository_identity from the local checkout and policy_hash from get_policy.hash. Report whether this chat can use STMA, including the returned check ID, account, project, reported origin match and policy result. Do not claim that hooks loaded or that another task can use the tools.`;
}

export function ConnectionCheck({ team, project, projects, targets, states, list, baseUrl, owner, policyAvailable }: {
  team: string; project: Project | null; projects: Project[]; targets: CheckTargets;
  states: Map<string, ConnectionState>; list: Token[]; baseUrl: string; owner: boolean; policyAvailable: boolean;
}) {
  const href = connectionsHref(team, project?.slug);
  const tokensById = new Map(list.map((token) => [token.id, token]));
  return (
    <section class="cx-panel" id="verify">
      <header>
        <div class="info-heading">
          <h2>Verify in your chat</h2>
          <SectionInfo label="Chat verification">
            Sign-in confirms access. A separate check tests the tools in the chat where you paste the prompt.
          </SectionInfo>
        </div>
      </header>
      {!policyAvailable ? (
        <p>The full check requires policy access, which this workspace does not include. Reload your target chat and ask the agent to call <code>whoami</code> and <code>list_projects</code> on this server to inspect its access. This records no verification.</p>
      ) : !project ? (
        projects.length ? (
          <form class="card card-pad authform" action={href + '#verify'} method="get">
            <label for="check-project">Which project should the agent reach?</label>
            <select class="in" id="check-project" name="project" required>
              <option value="">Select a project</option>
              {projects.map((p) => <option value={p.id}>{p.name}</option>)}
            </select>
            <button class="btn btn-primary" type="submit">Choose connection</button>
          </form>
        ) : <p><a href={`/app/teams/${team}/projects`}>Create a project</a> with a Git origin to verify a checkout.</p>
      ) : !project.repositoryIdentity ? (
        <p>{owner ? <a href={`/app/teams/${team}/projects/${encodeURIComponent(project.slug)}#git-origin`}>Set Git origin on the project</a> : 'Ask a workspace owner to set the project Git origin.'} The check needs an exact repository match.</p>
      ) : (
        <>
          <div class="card card-pad">
            <b>{project.name}</b> · <code>{baseUrl}</code>
            <ol>
              <li>Reload or restart the target task once after login. Open it in the intended checkout.</li>
              <li>Choose the agent below. Paste its verification prompt into that chat. If the tools are missing, stay in the target client and reload. A separate test client cannot check your chat.</li>
              <li>Refresh the result and compare the returned check ID. STMA sees the tool call and compares the reported Git origin and current policy hash. It cannot identify the chat window or confirm local hook trust.</li>
            </ol>
            <p class="small muted m0">The check itself starts no work. Existing prompt hooks can independently record a run.</p>
          </div>
          {!targets.length && <p>No coding agent has reached this project yet. <a href="#connect">Connect an agent</a> or refresh after sign-in.</p>}
          {targets.map((row) => {
            const token = tokensById.get(row.tokenId)!;
            const state = states.get(row.tokenId)!;
            const receipt = row.receipt;
            const duration = receipt ? checkDurations(receipt.firstAt, row.projectAt, row.connectionAt) : null;
            const ref = row.ref;
            return (
              <details class="card fold-card" name="verify-agent" id={`check-${row.installationId}`} open={targets.length === 1}>
                <summary class="card-head">
                  <div>
                    <div class="card-title">{row.name} · {row.device ?? row.client} · {row.installationId.slice(0, 8)}</div>
                    <div class="card-note">{state.authorization.label} · {receipt ? `last matching call ${timeAgo(receipt.lastAt)}` : 'chat check pending'}</div>
                  </div>
                </summary>
                <div class="card-pad cx-stack">
                  <p class="small m0">Installation <code>{row.installationId}</code> · {token.audience ? 'OAuth' : 'MCP'} · {state.authorization.label} based on {AUTHORIZATION_SOURCE_LABEL[state.authorization.source]}</p>
                  {receipt && duration ? (
                    <div>
                      <b>Last matching check</b> <code>{receipt.checkId}</code>
                      <p class="card-note">Reported Git origin and policy hash matched at {receipt.lastAt.toISOString()}. First verified agent action for this connection and project took {duration.fromConnectionSeconds}s from registration and {duration.fromProjectSeconds}s from project creation.</p>
                    </div>
                  ) : null}
                  {state.authorization.state === 'authorized' ? (
                    <div class="cx-stack">
                      <div>
                        <b>Check this chat</b>
                        <p class="card-note">Paste in the target agent. Check ID <code>{ref.id}</code> is valid for {CHECK_MINUTES} minutes or until the credential rotates.</p>
                      </div>
                      <div class="row">
                        <button type="button" class="btn btn-primary" data-check-expires={ref.expires}
                          data-copy={verificationPrompt(baseUrl, team, project.id, row.installationId, ref.check)}>Copy verification prompt</button>
                        <a class="btn" href={href + '#check-' + row.installationId} data-check-refresh="">Refresh result</a>
                      </div>
                    </div>
                  ) : <p class="m0">{state.nextStep.text}</p>}
                  <p class="small muted m0">Optional hooks · {state.adapter.note}</p>
                </div>
              </details>
            );
          })}
          <a href={href + '#verify'} data-check-refresh="">Refresh connections</a>
        </>
      )}
    </section>
  );
}
