// src/web/design/components/index.ts — the Zen-Garden component library
// (plan 05, Phase 0 + the Dispatch language, Phase-1 Slice 1). Re-exports the
// reusable server components and aggregates every component's DESIGN half
// (`ComponentStyle`) into the single ordered registry the CSS emitter folds
// into `design.css`. Adding a library component means adding its module here —
// the one governed place a new design primitive enters the built stylesheet +
// the contrast/style gates.

import { ActionCard, actionCardStyle } from './action-card.js';
import { BackLink, backLinkStyle } from './back-link.js';
import { Badge, badgeStyle } from './badge.js';
import { Button, buttonStyle } from './button.js';
import { Callout, calloutStyle } from './callout.js';
import { Card, cardStyle } from './card.js';
import { DataList, dataListStyle } from './data-list.js';
import { EmptyState, emptyStateStyle } from './empty-state.js';
import { FilterTabs, filterTabsStyle } from './filter-tabs.js';
import { FormField, formFieldStyle } from './form-field.js';
import { Nav, navStyle } from './nav.js';
import { PageHeader, pageHeaderStyle } from './page-header.js';
import { Page, pageStyle } from './page.js';
import { ReviewQueueItem, reviewQueueItemStyle } from './review-queue-item.js';
import { Section, sectionStyle } from './section.js';
import { Select, selectStyle } from './select.js';
import { Table, tableStyle } from './table.js';
import { Textarea, textareaStyle } from './textarea.js';
import type { ComponentStyle } from './types.js';

export { ActionCard } from './action-card.js';
export type { ActionCardProps, ActionStatus } from './action-card.js';
export { BackLink } from './back-link.js';
export type { BackLinkProps } from './back-link.js';
export { Badge } from './badge.js';
export type { BadgeProps, BadgeTone } from './badge.js';
export { Button } from './button.js';
export type { ButtonProps, ButtonType, ButtonVariant } from './button.js';
export { Callout } from './callout.js';
export type { CalloutProps, CalloutRole, CalloutTone } from './callout.js';
export { Card } from './card.js';
export type { CardProps } from './card.js';
export { DataList } from './data-list.js';
export type { DataListEntry, DataListProps } from './data-list.js';
export { EmptyState } from './empty-state.js';
export type { EmptyStateProps } from './empty-state.js';
export { FilterTabs } from './filter-tabs.js';
export type { FilterTab, FilterTabsProps } from './filter-tabs.js';
export { FormField } from './form-field.js';
export type { FormFieldProps } from './form-field.js';
export { Nav } from './nav.js';
export type { NavItem, NavProps } from './nav.js';
export { Page } from './page.js';
export type { PageProps } from './page.js';
export { PageHeader } from './page-header.js';
export type { PageHeaderProps } from './page-header.js';
export { ReviewQueueItem } from './review-queue-item.js';
export type { ReviewClass, ReviewQueueItemProps } from './review-queue-item.js';
export { Section } from './section.js';
export type { SectionProps } from './section.js';
export { Select } from './select.js';
export type { SelectOption, SelectProps } from './select.js';
export { Table } from './table.js';
export type { TableColumn, TableProps, TableRow } from './table.js';
export { Textarea } from './textarea.js';
export type { TextareaProps } from './textarea.js';
export type { ComponentStyle } from './types.js';

/**
 * Every library component's DESIGN half, in a STABLE emission order (primitives
 * first, then composed components — ActionCard composes Badge + Button +
 * DataList, so it emits last). `emit-css.ts` concatenates each `.css` after the
 * `:root` token block; `components.test` iterates `colorPairs` to prove every
 * pair is WCAG-AA sound.
 */
export const componentStyles: readonly ComponentStyle[] = [
  // Primitives
  buttonStyle,
  cardStyle,
  badgeStyle,
  formFieldStyle,
  selectStyle,
  textareaStyle,
  dataListStyle,
  tableStyle,
  calloutStyle,
  emptyStateStyle,
  navStyle,
  backLinkStyle,
  filterTabsStyle,
  // Composed / page-level
  pageStyle,
  pageHeaderStyle,
  sectionStyle,
  reviewQueueItemStyle,
  actionCardStyle,
];

/** A convenience map from anchor id → component (referenced in docs / tests). */
export const libraryComponents = {
  Button,
  Card,
  Badge,
  FormField,
  Select,
  Textarea,
  DataList,
  Table,
  Callout,
  EmptyState,
  Nav,
  BackLink,
  FilterTabs,
  Page,
  PageHeader,
  Section,
  ReviewQueueItem,
  ActionCard,
} as const;
