// src/web/design/components/index.ts — the Zen-Garden component library
// (plan 05, Phase 0). Re-exports the reusable server components and aggregates
// every component's DESIGN half (`ComponentStyle`) into the single ordered
// registry the CSS emitter folds into `design.css`. Adding a library component
// means adding its module here — the one governed place a new design primitive
// enters the built stylesheet + the contrast/style gates.

import { Badge, badgeStyle } from './badge.js';
import { Button, buttonStyle } from './button.js';
import { Card, cardStyle } from './card.js';
import { FormField, formFieldStyle } from './form-field.js';
import { ReviewQueueItem, reviewQueueItemStyle } from './review-queue-item.js';
import type { ComponentStyle } from './types.js';

export { Badge } from './badge.js';
export type { BadgeProps, BadgeTone } from './badge.js';
export { Button } from './button.js';
export type { ButtonProps, ButtonType, ButtonVariant } from './button.js';
export { Card } from './card.js';
export type { CardProps } from './card.js';
export { FormField } from './form-field.js';
export type { FormFieldProps } from './form-field.js';
export { ReviewQueueItem } from './review-queue-item.js';
export type { ReviewClass, ReviewQueueItemProps } from './review-queue-item.js';
export type { ComponentStyle } from './types.js';

/**
 * Every library component's DESIGN half, in a STABLE emission order (primitives
 * first, then composed components). `emit-css.ts` concatenates each `.css` after
 * the `:root` token block; `components.test` iterates `colorPairs` to prove
 * every pair is WCAG-AA sound.
 */
export const componentStyles: readonly ComponentStyle[] = [
  buttonStyle,
  cardStyle,
  badgeStyle,
  formFieldStyle,
  reviewQueueItemStyle,
];

/** A convenience map from anchor id → component (referenced in docs / tests). */
export const libraryComponents = {
  Button,
  Card,
  Badge,
  FormField,
  ReviewQueueItem,
} as const;
