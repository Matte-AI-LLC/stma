/**
 * Which projects a Knowledge record applies to, chosen from a list (2026-12-02,
 * the owner's word). It replaces two controls: an Audience select and a text
 * box that asked for comma-separated project slugs and refused the ones it did
 * not know. Global is the first option and means every project in the
 * workspace, including ones added later; below it the workspace's projects, any
 * number of them.
 *
 * A `<details>`, so it opens and posts with no script: Global posts
 * `audience=workspace_members` and each ticked project `projects=<slug>`, the
 * names the old form posted, so a page left open across a deploy still saves.
 * With script, `ui/client.ts` keeps Global and the projects exclusive and
 * rewrites the button's label (`pickerLabel`, mirrored there). The hidden
 * `audience_picker` field tells the server this form had the picker: with
 * nothing ticked the person chose nobody, which is refused rather than read as
 * everybody.
 */

export interface AudienceChoice {
  global: boolean;
  /** Project slugs, or whatever an older form posted. */
  projects: string[];
}

export interface PickerProject {
  slug: string;
  name: string;
}

export const GLOBAL_LABEL = 'Global: every project';
export const NONE_LABEL = 'Choose projects';

/** The button's words. `ui/client.ts` computes the same from the boxes. */
export function pickerLabel(choice: AudienceChoice, projects: PickerProject[]): string {
  if (choice.global) return GLOBAL_LABEL;
  const names = choice.projects.map((slug) => projects.find((project) => project.slug === slug)?.name ?? slug);
  if (names.length === 0) return NONE_LABEL;
  if (names.length <= 2) return names.join(', ');
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}

export const AudiencePicker = ({
  id,
  projects,
  choice,
}: {
  id: string;
  projects: PickerProject[];
  choice: AudienceChoice;
}) => {
  // A value posted that is no project here (a stale page, an older form): kept
  // ticked and named, so a refused page shows exactly what was sent.
  const unknown = choice.projects.filter((slug) => !projects.some((project) => project.slug === slug));
  return (
    <div class="field">
      <span class="field-label" id={`${id}-label`}>
        Applies to
      </span>
      <details class="pick" data-pick data-global={GLOBAL_LABEL} data-none={NONE_LABEL}>
        <summary class="pick-btn" aria-labelledby={`${id}-label ${id}-value`} aria-describedby={`${id}-help`}>
          <span class="pick-value" id={`${id}-value`} data-pick-label>
            {pickerLabel(choice, projects)}
          </span>
          <span class="caret" aria-hidden="true">
            ▾
          </span>
        </summary>
        <div class="pick-menu" role="group" aria-labelledby={`${id}-label`}>
          <input type="hidden" name="audience_picker" value="1" />
          <label class="pick-opt">
            <input type="checkbox" name="audience" value="workspace_members" checked={choice.global} data-pick-all />
            <span>
              <span class="pick-name">Global</span>
              <span class="pick-note">Every project in this workspace, including ones added later</span>
            </span>
          </label>
          <div class="pick-cap">Or only these projects</div>
          {projects.length === 0 ? <div class="pick-note pick-empty">This workspace has no project yet.</div> : null}
          {projects.map((project) => (
            <label class="pick-opt">
              <input
                type="checkbox"
                name="projects"
                value={project.slug}
                checked={!choice.global && choice.projects.includes(project.slug)}
                data-pick-one
                data-name={project.name}
              />
              <span class="pick-name">{project.name}</span>
            </label>
          ))}
          {unknown.map((slug) => (
            <label class="pick-opt">
              <input type="checkbox" name="projects" value={slug} checked={!choice.global} data-pick-one data-name={slug} />
              <span>
                <span class="pick-name">{slug}</span>
                <span class="pick-note">Not a project in this workspace</span>
              </span>
            </label>
          ))}
        </div>
      </details>
      <span class="help" id={`${id}-help`}>
        Global reaches agents in every project. Pick projects instead and only agents working in them are served this
        record.
      </span>
    </div>
  );
};
