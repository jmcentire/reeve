// src/web/design/components/page.tsx — the Page (main content) layout primitive
// (Dispatch language, Phase-1 Slice 2 — the first page migration).
//
// STRUCTURE: the <main> landmark, the page's primary content region. A migrated
// operator page composes <PageHeader> (the header landmark) + <Page> (this main
// landmark) holding the Sections / Cards / ActionCards. Markup carries meaning
// only — the centered, padded column and the vertical rhythm between blocks are
// CSS, not utility classes in the markup.
// DESIGN: `.rv-page`, token-only. It sets NO color of its own (it inherits the
// page surface, like the queue-list/dashboard-bell contracts document), so it
// declares no color pairs.

import type { Child, FC } from 'hono/jsx';
import type { ComponentStyle } from './types.js';

export interface PageProps {
  readonly children?: Child;
}

export const Page: FC<PageProps> = ({ children }) => <main class="rv-page">{children}</main>;

export const pageStyle: ComponentStyle = {
  id: 'rv-page',
  css: `.rv-page {
  max-width: var(--content-max);
  margin-inline: auto;
  padding: var(--space-8) var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
  font-family: var(--font-body);
}`,
  colorPairs: [],
};
