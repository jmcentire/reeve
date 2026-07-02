// src/web/design/components/section.tsx — the Section primitive
// (Dispatch language, Phase-1 Slice 1).
//
// STRUCTURE: a <section> region titled by a real <h2> (wired via
// aria-labelledby so the landmark is named), with an optional description and a
// body slot. It is a layout REGION (heading + content), distinct from Card (a
// bordered surface). Markup carries meaning only.
// DESIGN: `.rv-section`, token-only; sits on the page's slate paper surface.

import type { Child, FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export interface SectionProps {
  /** Stable anchor id; the heading gets `${id}-title` for aria-labelledby. */
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly children?: Child;
}

export const Section: FC<SectionProps> = ({ id, title, description, children }) => {
  const titleId = `${id}-title`;
  return (
    <section id={id} class="rv-section" aria-labelledby={titleId}>
      <div class="rv-section__head">
        <h2 class="rv-section__title" id={titleId}>
          {title}
        </h2>
        {description !== undefined ? <p class="rv-section__description">{description}</p> : null}
      </div>
      <div class="rv-section__body">{children}</div>
    </section>
  );
};

export const sectionStyle: ComponentStyle = {
  id: 'rv-section',
  css: `.rv-section {
  font-family: var(--font-body);
}
.rv-section__head {
  margin-bottom: var(--space-4);
}
.rv-section__title {
  margin: 0;
  font-family: var(--font-display);
  font-size: var(--text-xl);
  font-weight: var(--weight-semibold);
  line-height: var(--leading-tight);
  color: var(--color-slate-900);
}
.rv-section__description {
  margin: var(--space-1) 0 0;
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
  color: var(--color-slate-600);
}
.rv-section__body {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}`,
  colorPairs: [
    { bg: { role: 'slate', shade: 50 }, fg: { role: 'slate', shade: 900 } },
    { bg: { role: 'slate', shade: 50 }, fg: { role: 'slate', shade: 600 } },
  ],
};
