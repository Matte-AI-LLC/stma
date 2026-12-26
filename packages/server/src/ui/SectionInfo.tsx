import { randomUUID } from 'node:crypto';
import type { Child } from 'hono/jsx';

/**
 * Optional explanation only. Keep values, warnings, links and form guidance
 * in the page. Native popovers keep the button usable without app.js and
 * escape the clipping of tables, containers and the Work action dialog.
 */
export function SectionInfo({ label, children }: { label: string; children: Child }) {
  const id = 'info-' + randomUUID();
  return (
    <span class="section-info">
      <button type="button" aria-label={`About ${label}`} aria-describedby={id} popovertarget={id}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor">
          <circle cx="8" cy="8" r="6.6" stroke-width="1.3" />
          <path d="M8 7.4v3.7" stroke-width="1.55" stroke-linecap="round" />
          <circle cx="8" cy="4.9" r=".95" fill="currentColor" stroke="none" />
        </svg>
      </button>
      <span class="section-tip" popover="auto" role="tooltip" id={id}>{children}</span>
    </span>
  );
}

type TitleProps = { title: string; children: Child };

export const PageTitle = ({ title, children }: TitleProps) => (
  <div class="info-heading">
    <h1 class="title">{title}</h1>
    <SectionInfo label={title}>{children}</SectionInfo>
  </div>
);

export const CardTitle = ({ title, children }: TitleProps) => (
  <div class="info-heading">
    <div class="card-title">{title}</div>
    <SectionInfo label={title}>{children}</SectionInfo>
  </div>
);
