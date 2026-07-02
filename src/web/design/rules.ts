// src/web/design/rules.ts — ID-anchored component contracts (plan 05 Phase 4)
// + the WCAG contrast rule engine (plan 05 Phase 5).
//
// A contract declares, for one governed component, the anchor id and the static
// element subtree beneath it, and the bg/fg TOKEN PAIRING that applies at each
// node. The contrast engine reads the SAME `tokens.ts` the (future) Tailwind CSS
// build reads, resolves each token to hex, linearizes sRGB to relative
// luminance, and computes the WCAG contrast ratio — pure, deterministic math,
// no DOM. Two blocking checks are built on this (see ops/scripts/
// check-design-contrast.ts):
//   1. SOUNDNESS  — every declared ColorPair meets its rule.
//   2. CONFORMANCE — the actual color classes a component emits inside a
//      contracted id-subtree are a subset of that contract's declared tokens.
//
// This file is pure: it imports only `tokens.ts` (design/), no vendor SDK, no
// component. Rendering (which imports components) lives in the gate + tests.

import { BASE_HEX, type BaseColor, type Role, hexForRoleShade } from './tokens.js';

// ---- Contract shape (Phase 4) ----

/** A reference into the palette: a role+shade, or a non-shaded base surface. */
export type TokenRef =
  | { readonly role: Role; readonly shade: number }
  | { readonly base: BaseColor };

/** WCAG text classification, selecting the contrast threshold. */
export type TextClass = 'normal' | 'large' | 'ui';

/** A resolved bg/fg relationship that applies at a node. */
export interface ColorPair {
  readonly bg: TokenRef;
  readonly fg: TokenRef;
  /** Selects the WCAG threshold. Defaults to 'normal' (4.5:1) when omitted. */
  readonly text?: TextClass;
}

/** A node in a component's documented static hierarchy. */
export interface ContractNode {
  /**
   * An ID-ANCHORED selector: it MUST begin with `#anchor` and may add a
   * descendant element/class, e.g. '#chat-thread' or '#chat-thread li'. It is
   * never `body`, `html`, `*`, or a bare element — enforced by contracts.test.
   */
  readonly selector: string;
  /** The bg/fg pairing that applies AT this node. */
  readonly pair: ColorPair;
  readonly children?: readonly ContractNode[];
}

/** One governed component's contract. */
export interface ComponentContract {
  /** The anchor id (without '#'), e.g. 'chat-thread'. */
  readonly id: string;
  /** Source-of-truth component path (documentation / drift attribution). */
  readonly file: string;
  /** The documented static hierarchy. */
  readonly root: ContractNode;
}

// ---- Token resolution ----

/** Resolve a TokenRef to its canonical hex, or null if the shade is unknown. */
export function resolveTokenHex(ref: TokenRef): string | null {
  if ('base' in ref) return BASE_HEX[ref.base];
  return hexForRoleShade(ref.role, ref.shade);
}

/** A stable string key for a TokenRef, for subset comparison in conformance. */
export function tokenKey(ref: TokenRef): string {
  return 'base' in ref ? `base/${ref.base}` : `${ref.role}/${ref.shade}`;
}

// ---- WCAG contrast math (Phase 5) ----

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/** Parse a '#rrggbb' hex string into 0..255 channels. Throws on a bad hex. */
export function parseHex(hex: string): Rgb {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (match === null) throw new DesignRuleError(`not a #rrggbb hex: ${hex}`);
  const digits = match[1];
  if (digits === undefined) throw new DesignRuleError(`not a #rrggbb hex: ${hex}`);
  return {
    r: Number.parseInt(digits.slice(0, 2), 16),
    g: Number.parseInt(digits.slice(2, 4), 16),
    b: Number.parseInt(digits.slice(4, 6), 16),
  };
}

/** Linearize one 0..255 sRGB channel (WCAG 2.x relative-luminance definition). */
export function linearizeChannel(channel8bit: number): number {
  const c = channel8bit / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** Relative luminance L = 0.2126R + 0.7152G + 0.0722B over linearized channels. */
export function relativeLuminance(hex: string): number {
  const { r, g, b } = parseHex(hex);
  return 0.2126 * linearizeChannel(r) + 0.7152 * linearizeChannel(g) + 0.0722 * linearizeChannel(b);
}

/** WCAG contrast ratio (L1 + 0.05) / (L2 + 0.05), L1 = lighter. */
export function contrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexA);
  const lb = relativeLuminance(hexB);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** WCAG AA thresholds: 4.5:1 normal text; 3:1 large text and non-text UI. */
export function thresholdFor(text: TextClass): number {
  return text === 'normal' ? 4.5 : 3;
}

/** The outcome of evaluating one ColorPair against a rule. */
export interface ContrastResult {
  readonly ok: boolean;
  readonly ratio: number;
  readonly threshold: number;
  readonly text: TextClass;
  /** Resolved hexes, or null when a token did not resolve (a contract bug). */
  readonly bgHex: string | null;
  readonly fgHex: string | null;
  /** True when a token could not be resolved to a hex (fails closed). */
  readonly unresolved: boolean;
}

/** A predicate over a resolved pair. */
export interface ContrastRule {
  readonly id: string;
  threshold(text: TextClass): number;
  evaluate(pair: ColorPair): ContrastResult;
}

/**
 * WCAG 2.x AA. L = 0.2126R + 0.7152G + 0.0722B (linearized sRGB); ratio =
 * (L1 + 0.05) / (L2 + 0.05). A pair with an unresolvable token FAILS CLOSED.
 */
export const WCAG_AA: ContrastRule = {
  id: 'wcag-aa',
  threshold(text: TextClass): number {
    return thresholdFor(text);
  },
  evaluate(pair: ColorPair): ContrastResult {
    const text = pair.text ?? 'normal';
    const threshold = thresholdFor(text);
    const bgHex = resolveTokenHex(pair.bg);
    const fgHex = resolveTokenHex(pair.fg);
    if (bgHex === null || fgHex === null) {
      return { ok: false, ratio: 0, threshold, text, bgHex, fgHex, unresolved: true };
    }
    const ratio = contrastRatio(bgHex, fgHex);
    return { ok: ratio >= threshold, ratio, threshold, text, bgHex, fgHex, unresolved: false };
  },
};

// ---- Contract-tree traversal helpers ----

/** A node paired with its resolved fully-qualified selector. */
export interface FlatNode {
  readonly selector: string;
  readonly pair: ColorPair;
}

/** Depth-first flatten of a contract's nodes. */
export function flattenNodes(node: ContractNode, acc: FlatNode[] = []): FlatNode[] {
  acc.push({ selector: node.selector, pair: node.pair });
  for (const child of node.children ?? []) flattenNodes(child, acc);
  return acc;
}

/**
 * Every distinct token key DECLARED anywhere in a contract (both bg and fg of
 * every node). This is the conformance allow-list: a component may only emit
 * color classes that resolve to one of these tokens inside the contracted
 * subtree.
 */
export function declaredTokenKeys(contract: ComponentContract): Set<string> {
  const keys = new Set<string>();
  for (const node of flattenNodes(contract.root)) {
    keys.add(tokenKey(node.pair.bg));
    keys.add(tokenKey(node.pair.fg));
  }
  return keys;
}

/** Typed error for design-rule failures. */
export class DesignRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DesignRuleError';
  }
}
