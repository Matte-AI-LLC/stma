import { AgentAssist } from './AgentAssist';

type ProjectWorkspace = {
  name: string;
  slug: string;
};

export function ProjectCreateBar(props: {
  workspaces: ProjectWorkspace[];
  selectedWorkspace?: string;
  returnTo: 'projects' | 'tokens';
  open?: boolean;
}) {
  if (props.workspaces.length === 0) return null;
  // The workspace the prompt names, when the page already knows which one.
  const workspace = props.selectedWorkspace ?? (props.workspaces.length === 1 ? props.workspaces[0]!.slug : undefined);
  return (
    <details class="card card-pad" open={props.open}>
      <summary class="card-title">New project</summary>
      <form
        class="authform"
        method="post"
        action="/app/projects"
        style="margin-top:14px"
      >
        {props.workspaces.length === 1 ? (
          <input type="hidden" name="team" value={props.workspaces[0]!.slug} />
        ) : (
          <div class="field">
            <label for={`project-workspace-${props.returnTo}`}>Workspace</label>
            <select
              class="in"
              id={`project-workspace-${props.returnTo}`}
              name="team"
              required
            >
              {props.workspaces.map((workspace) => (
                <option
                  value={workspace.slug}
                  selected={workspace.slug === props.selectedWorkspace}
                >
                  {workspace.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <div class="field">
          <label for={`project-identity-${props.returnTo}`}>Project name or repository</label>
          <input
            class="in"
            id={`project-identity-${props.returnTo}`}
            type="text"
            name="project"
            placeholder="https://github.com/acme/parcel-desk.git"
            maxlength={500}
            required
          />
          <span class="help">
            To connect a coding checkout, paste its credential-free Git origin from <code>git remote get-url origin</code>.
            You can also start with a project name and set its Git origin on the project page before connecting.
          </span>
        </div>
        <input type="hidden" name="return_to" value={props.returnTo} />
        <button class="btn btn-primary" type="submit" style="align-self:flex-start">
          Create project
        </button>
      </form>
      <div style="margin-top:14px">
        <AgentAssist
          inline
          lead="From inside a checkout, your coding agent can create the project for the repository it is in."
          prompt={`Create the STMA project for this repository with create_project${workspace ? `, in workspace ${workspace}` : ''}, using its Git origin as the repository.`}
          tools={['create_project']}
          who="Only a workspace owner's connection can create one. Asking for a project that already exists answers with that project."
        />
      </div>
    </details>
  );
}
