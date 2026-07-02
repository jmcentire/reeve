// src/web/design/tokens.ts — the SINGLE SOURCE OF TRUTH for Reeve's palette
// (design-system plan 05, Phase 3).
//
// Reeve has no tailwind.config, no styles.css, no CSS variables today: 100%
// inline Tailwind utility classes. A class-frequency tally over src/web
// (plan 05 §0) shows a de-facto palette of six families used consistently:
//
//   role       family    (why)
//   neutral    stone     the surface + text workhorse (~580 usages)
//   positive   emerald   success / approved / open
//   warning    amber     needs-attention / sensitive / in-progress
//   danger     red       error / overdue / destructive
//   dangerAlt  rose      restricted review-class accent
//   info       sky       informational badges / standard review-class
//
// This module formalizes that de-facto palette as NAMED SEMANTIC ROLES →
// Tailwind family + the canonical hex per shade. Hex values are Tailwind's
// PUBLISHED v3 defaults, so the (future, plan Phase 2) Tailwind CSS build and
// this engine agree on the exact luminance a class resolves to. Nothing here
// imports a vendor SDK — it is pure data + string parsing, importable both by
// a tailwind.config (the CSS build) and by rules.ts (the contrast engine).
//
// This is also where the OUTLIERS are eliminated: the off-palette `slate` and
// `blue` utilities (plan §0) are normalized to `info` (sky); `palette-tokens`
// test scans src/web and fails if any off-palette family (slate/blue/indigo/…)
// is re-introduced.

/** The semantic color roles. Every governed color resolves to one of these. */
export type Role = 'neutral' | 'positive' | 'warning' | 'danger' | 'dangerAlt' | 'info';

/** Base surfaces that are not part of a shaded family. */
export type BaseColor = 'white' | 'black';

interface RolePalette {
  /** The Tailwind family this role aliases (kept so existing classes need no rewrite). */
  readonly family: string;
  /** shade number → canonical hex (Tailwind v3 published default). */
  readonly shades: Readonly<Record<number, string>>;
}

/**
 * The palette: semantic role → family + full canonical shade scale. The full
 * 50..950 scale is included even where only a subset is used today, so the
 * resolver is total over any valid Tailwind shade and the CSS build agrees on
 * every shade's hex.
 */
export const palette: Readonly<Record<Role, RolePalette>> = {
  neutral: {
    family: 'stone',
    shades: {
      50: '#fafaf9',
      100: '#f5f5f4',
      200: '#e7e5e4',
      300: '#d6d3d1',
      400: '#a8a29e',
      500: '#78716c',
      600: '#57534e',
      700: '#44403c',
      800: '#292524',
      900: '#1c1917',
      950: '#0c0a09',
    },
  },
  positive: {
    family: 'emerald',
    shades: {
      50: '#ecfdf5',
      100: '#d1fae5',
      200: '#a7f3d0',
      300: '#6ee7b7',
      400: '#34d399',
      500: '#10b981',
      600: '#059669',
      700: '#047857',
      800: '#065f46',
      900: '#064e3b',
      950: '#022c22',
    },
  },
  warning: {
    family: 'amber',
    shades: {
      50: '#fffbeb',
      100: '#fef3c7',
      200: '#fde68a',
      300: '#fcd34d',
      400: '#fbbf24',
      500: '#f59e0b',
      600: '#d97706',
      700: '#b45309',
      800: '#92400e',
      900: '#78350f',
      950: '#451a03',
    },
  },
  danger: {
    family: 'red',
    shades: {
      50: '#fef2f2',
      100: '#fee2e2',
      200: '#fecaca',
      300: '#fca5a5',
      400: '#f87171',
      500: '#ef4444',
      600: '#dc2626',
      700: '#b91c1c',
      800: '#991b1b',
      900: '#7f1d1d',
      950: '#450a0a',
    },
  },
  dangerAlt: {
    family: 'rose',
    shades: {
      50: '#fff1f2',
      100: '#ffe4e6',
      200: '#fecdd3',
      300: '#fda4af',
      400: '#fb7185',
      500: '#f43f5e',
      600: '#e11d48',
      700: '#be123c',
      800: '#9f1239',
      900: '#881337',
      950: '#4c0519',
    },
  },
  info: {
    family: 'sky',
    shades: {
      50: '#f0f9ff',
      100: '#e0f2fe',
      200: '#bae6fd',
      300: '#7dd3fc',
      400: '#38bdf8',
      500: '#0ea5e9',
      600: '#0284c7',
      700: '#0369a1',
      800: '#075985',
      900: '#0c4a6e',
      950: '#082f49',
    },
  },
};

/** Canonical hex for the non-shaded base surfaces. */
export const BASE_HEX: Readonly<Record<BaseColor, string>> = {
  white: '#ffffff',
  black: '#000000',
};

/**
 * The font tokens. Alongside colors, fonts are THE ONLY truly-global design
 * concern (plan 05 Zen-Garden model): a `:root` custom property that any
 * component may reference via `var(--font-*)`, never a per-component literal.
 * `sans` matches the Tailwind `font-sans` stack the coexisting pages already
 * use, so the built stylesheet and the CDN agree during migration; `mono` is
 * the monospace stack for code / identifiers.
 */
export type FontToken = 'sans' | 'mono';

export const fonts: Readonly<Record<FontToken, string>> = {
  sans: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
  mono: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
};

/** The font tokens in a stable emission order. */
export const FONT_TOKENS: readonly FontToken[] = ['sans', 'mono'];

/**
 * Site-wide font-color tokens a module MAY legitimately apply to its own fonts
 * (plan 05 Phase 3 policy statement). A module may use these on text in its own
 * context; what it may NOT do is invent a color outside the token set or pair
 * tokens in a way that fails contrast (Phase 5).
 */
export const fontColorTokens: readonly Role[] = [
  'neutral',
  'positive',
  'warning',
  'danger',
  'info',
];

/** Family name → semantic role, for the six in-palette families. */
export const ROLE_BY_FAMILY: Readonly<Record<string, Role>> = {
  stone: 'neutral',
  emerald: 'positive',
  amber: 'warning',
  red: 'danger',
  rose: 'dangerAlt',
  sky: 'info',
};

/** The family names this palette owns (used to assert no off-palette drift). */
export const PALETTE_FAMILIES: readonly string[] = [
  'stone',
  'emerald',
  'amber',
  'red',
  'rose',
  'sky',
];

/**
 * Every Tailwind default color family. Used by the palette-tokens gate to tell
 * "this is a color utility" (so an off-palette family like `slate`/`blue` is
 * flagged) apart from a layout utility like `text-sm` or `border-dashed`.
 */
export const TAILWIND_COLOR_FAMILIES: readonly string[] = [
  'slate',
  'gray',
  'zinc',
  'neutral',
  'stone',
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'emerald',
  'teal',
  'cyan',
  'sky',
  'blue',
  'indigo',
  'violet',
  'purple',
  'fuchsia',
  'pink',
  'rose',
  'white',
  'black',
];

/** The Tailwind utility property-prefixes that take a color value. */
export const COLOR_PREFIXES: readonly string[] = [
  'bg',
  'text',
  'border',
  'ring',
  'divide',
  'fill',
  'stroke',
  'placeholder',
  'from',
  'to',
  'via',
  'decoration',
  'outline',
  'accent',
  'caret',
  'shadow',
];

/** A color utility resolved against the palette. */
export interface ResolvedColor {
  /** The base (variant-stripped) utility, e.g. 'text-stone-900'. */
  readonly utility: string;
  /** The property prefix, e.g. 'text' | 'bg' | 'border'. */
  readonly prefix: string;
  /** The Tailwind family, e.g. 'stone' | 'sky' | 'white'. */
  readonly family: string;
  /** The semantic role, or 'base' for white/black. */
  readonly role: Role | 'base';
  /** The shade, or null for white/black. */
  readonly shade: number | null;
  /** The canonical hex. */
  readonly hex: string;
}

const FAMILY_SET = new Set(TAILWIND_COLOR_FAMILIES);
const PREFIX_SET = new Set(COLOR_PREFIXES);

/** Resolve a role+shade to its canonical hex, or null if the shade is unknown. */
export function hexForRoleShade(role: Role, shade: number): string | null {
  const rolePalette = palette[role];
  const hex = rolePalette.shades[shade];
  return hex ?? null;
}

/**
 * Resolve a single Tailwind color utility (with or without a variant prefix)
 * to its palette color. Returns null when the utility is NOT an in-palette
 * color — either it is a layout utility (`text-sm`), or it is an off-palette
 * family (`bg-slate-100`, `text-blue-800`), or an unknown shade. Off-palette
 * returning null is deliberate: the palette gate treats null-for-a-color as a
 * violation.
 */
export function resolveColorUtility(rawUtility: string): ResolvedColor | null {
  // Strip any variant chain (hover:, focus:, sm:, group-hover:, …).
  const colon = rawUtility.lastIndexOf(':');
  const utility = colon >= 0 ? rawUtility.slice(colon + 1) : rawUtility;
  const parts = utility.split('-');
  const prefix = parts[0];
  const family = parts[1];
  if (prefix === undefined || family === undefined) return null;
  if (!PREFIX_SET.has(prefix)) return null;
  if (!FAMILY_SET.has(family)) return null;

  if (family === 'white' || family === 'black') {
    if (parts.length !== 2) return null;
    return {
      utility,
      prefix,
      family,
      role: 'base',
      shade: null,
      hex: BASE_HEX[family],
    };
  }

  const role = ROLE_BY_FAMILY[family];
  if (role === undefined) return null; // in-Tailwind but off-palette (slate/blue/…)
  const shadeRaw = parts[2];
  if (shadeRaw === undefined || parts.length !== 3) return null;
  if (!/^\d{2,3}$/.test(shadeRaw)) return null;
  const shade = Number.parseInt(shadeRaw, 10);
  const hex = hexForRoleShade(role, shade);
  if (hex === null) return null;
  return { utility, prefix, family, role, shade, hex };
}

export interface ScanOptions {
  /** Only match base-state utilities (skip variant-prefixed like hover:/focus:). */
  readonly baseStateOnly?: boolean;
  /** Restrict to these property prefixes (default: all color prefixes). */
  readonly prefixes?: readonly string[];
}

const COLOR_UTILITY_RE =
  /(?:^|[^\w:-])((?:[a-z][a-z0-9]*:)*)((?:bg|text|border|ring|divide|fill|stroke|placeholder|from|to|via|decoration|outline|accent|caret|shadow)-[a-z]+(?:-\d{2,3})?)/g;

/**
 * Find every color utility in a source/markup string. Returns the BASE
 * (variant-stripped) utility strings for those whose family is a real Tailwind
 * color family (in- or off-palette) — layout utilities like `text-sm` are
 * excluded. With `baseStateOnly`, variant-prefixed classes (hover:/focus:/…)
 * are skipped, so only the resting state is reported.
 */
export function scanColorClasses(source: string, opts: ScanOptions = {}): string[] {
  const restrictPrefixes = opts.prefixes ? new Set(opts.prefixes) : null;
  const out: string[] = [];
  for (const match of source.matchAll(COLOR_UTILITY_RE)) {
    const variantChain = match[1] ?? '';
    const baseUtility = match[2];
    if (baseUtility === undefined) continue;
    if (opts.baseStateOnly && variantChain.length > 0) continue;
    const parts = baseUtility.split('-');
    const prefix = parts[0];
    const family = parts[1];
    if (prefix === undefined || family === undefined) continue;
    if (!FAMILY_SET.has(family)) continue; // layout utility (text-sm, border-t, …)
    if (restrictPrefixes && !restrictPrefixes.has(prefix)) continue;
    out.push(baseUtility);
  }
  return out;
}
