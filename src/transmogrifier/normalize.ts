// Register normalization for operator chat. A minimal, dependency-
// free TypeScript port of Transmogrifier's Level 1 + Level 2
// behavior (see ~/Code/transmogrifier).
//
// Why this exists: when the operator types a casual-register message
// like "yo can u check on Bob?", the underlying LLM (Claude Opus
// per docs/tech-stack.md) is empirically ~19% less accurate than on
// the same intent expressed in direct register ("Check on Bob.").
// Transmogrifier-the-Python-library normalizes register before the
// LLM call. We don't ship Python in the reeve image, so we
// reimplement the cheap parts here. Level 3 (LLM-driven heavy-lift
// translation) is intentionally out of scope: it requires a
// separate-context model call and triples the per-turn cost. If
// register-induced quality issues persist in production, the
// upgrade path is to swap this module for a subprocess call to
// `transmog translate` or a tiny HTTP wrapper service.
//
// Coverage: Level 1 = system-prompt-side note describing the
// register; consumers who hold a system prompt can prepend it to
// help the LLM compensate. Level 2 = rule-based rewriting of the
// user message itself (expand contractions, strip filler, swap
// txt-speak for English). Both levels are pure functions that
// run sub-millisecond and require no I/O.
//
// What this is NOT: a full register classifier, a translator, or
// a stand-in for the upstream library. The detection is heuristic;
// the rewriting handles the high-frequency surface forms English
// speakers actually type into a chat box. See `tests/unit/
// transmogrifier-normalize.test.ts` for the full set of cases the
// module is expected to handle.

export type Register = 'direct' | 'casual' | 'technical' | 'academic' | 'narrative';

export interface NormalizeResult {
  /** Original input. */
  readonly input: string;
  /** Rewritten output. Equal to input when no rewrites apply. */
  readonly output: string;
  /** Heuristic register classification of the input. */
  readonly detected: Register;
  /** Number of distinct rewrite rules that fired. */
  readonly rewrites: number;
  /**
   * Level-1 system-prompt addendum for the detected register. Empty
   * string when the input is already direct (no normalization needed).
   * Consumers who run an LLM with a system prompt should append this
   * so the model is primed for the register present in user content.
   */
  readonly systemPromptAddendum: string;
}

const CASUAL_MARKERS: readonly RegExp[] = [
  /\byo\b/i,
  /\b(lol|lmao|rofl|haha|lel|kek)\b/i,
  /\b(sup|wassup|whatup)\b/i,
  /\b(bro|dude|fam|bruh|homie)\b/i,
  /\btbh\b/i,
  /\bngl\b/i,
  /\bfr\b/i,
  /\biirc\b/i,
  /\bafaik\b/i,
  /\b(lemme|gonna|wanna|kinda|sorta|outta|gotta|dunno|hafta)\b/i,
  /\btho\b/i,
  /\bk\b\s*[!.?]?$/i,
  /\b(u|ur|y'all|yall|yer)\b/,
  /[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F900}-\u{1F9FF}☀-➿]/u,
];

const ACADEMIC_MARKERS: readonly RegExp[] = [
  /\b(furthermore|moreover|notwithstanding|aforementioned|heretofore|insofar)\b/i,
  /\bit\s+is\s+the\s+case\s+that\b/i,
  /\bone\s+might\s+argue\b/i,
];

const TECHNICAL_MARKERS: readonly RegExp[] = [
  /\b(API|SDK|HTTP|TCP|UDP|JSON|YAML|SQL|JWT|OAuth|HTTPS|TLS|DNS)\b/,
  /\b(commit|merge|rebase|migration|schema)\b/i,
];

const NARRATIVE_MARKERS: readonly RegExp[] = [
  /\b(once upon a time|so there I was|the other day|long story short)\b/i,
];

// Detect register. Order matters: check more-specific markers
// (academic, technical, narrative) before casual, because a
// technical message can contain casual filler ("yo can you ssh in")
// and we want to surface the more useful hint to the consumer.
// When no markers fire we report 'direct' — the LLM-friendly default.
export function detectRegister(input: string): Register {
  if (NARRATIVE_MARKERS.some((re) => re.test(input))) return 'narrative';
  if (ACADEMIC_MARKERS.some((re) => re.test(input))) return 'academic';
  if (TECHNICAL_MARKERS.some((re) => re.test(input)) && !hasCasualMarkers(input)) {
    return 'technical';
  }
  if (hasCasualMarkers(input)) return 'casual';
  return 'direct';
}

function hasCasualMarkers(input: string): boolean {
  return CASUAL_MARKERS.some((re) => re.test(input));
}

// Casual → direct rewrite rules. Each entry is (pattern, replacement).
// Patterns use word boundaries so we don't mangle substrings inside
// names ("Sue" stays "Sue"; "u" becomes "you" only as a standalone
// word). Order preserves "ur" → "your" before "u" → "you" so the
// trailing 'r' isn't orphaned.
const REWRITES: ReadonlyArray<readonly [RegExp, string]> = [
  // Common txt-speak.
  [/\b(?:y'all|yall)\b/g, 'you all'],
  [/\b(?:tbh)\b/gi, 'to be honest'],
  [/\b(?:ngl)\b/gi, 'not going to lie'],
  [/\b(?:fr)\b/gi, ''],
  [/\b(?:iirc)\b/gi, 'if I recall correctly'],
  [/\b(?:afaik)\b/gi, 'as far as I know'],
  // Greetings and filler — strip outright.
  [/\b(?:yo|sup|wassup|whatup|hey)\b[\s,]*/gi, ''],
  [/\b(?:lol|lmao|rofl|haha|lel|kek)\b[\s.,!?]*/gi, ''],
  [/\b(?:dude|bro|fam|bruh|homie)\b[\s,]*/gi, ''],
  // Casual contractions.
  [/\blemme\b/gi, 'let me'],
  [/\bgonna\b/gi, 'going to'],
  [/\bwanna\b/gi, 'want to'],
  [/\bgotta\b/gi, 'have to'],
  [/\bhafta\b/gi, 'have to'],
  [/\boutta\b/gi, 'out of'],
  [/\bkinda\b/gi, 'kind of'],
  [/\bsorta\b/gi, 'sort of'],
  [/\bdunno\b/gi, 'do not know'],
  [/\btho\b/gi, 'though'],
  // Pronouns.
  [/\bur\b/g, 'your'],
  [/\bu\b/g, 'you'],
  [/\byer\b/g, 'your'],
];

// Apply Level 2 rewrites in sequence and report the count of rules
// that actually fired (an empty input always reports 0). The caller
// can use the count to decide whether to log the normalization or
// pass the original through.
export function rewriteToDirect(input: string): { output: string; rewrites: number } {
  let output = input;
  let rewrites = 0;
  for (const [pattern, replacement] of REWRITES) {
    if (pattern.test(output)) {
      output = output.replace(pattern, replacement);
      rewrites += 1;
      // Reset lastIndex on the global regex so the next .test() works.
      pattern.lastIndex = 0;
    }
  }
  // Collapse any double-spaces our deletions may have introduced and
  // trim leading/trailing whitespace.
  output = output.replace(/\s{2,}/g, ' ').trim();
  return { output, rewrites };
}

// Top-level entry point. Detects register, applies rewrites if
// casual, and returns the structured result. Passes input through
// unchanged when register is already direct/technical/academic/
// narrative — Level 2 rewrites only apply to casual.
export function normalizeForLlm(input: string): NormalizeResult {
  const detected = detectRegister(input);
  if (detected !== 'casual') {
    return {
      input,
      output: input,
      detected,
      rewrites: 0,
      systemPromptAddendum: '',
    };
  }
  const { output, rewrites } = rewriteToDirect(input);
  return {
    input,
    output: output.length > 0 ? output : input,
    detected,
    rewrites,
    systemPromptAddendum:
      'The user message that follows was originally written in a casual register and has been rewritten toward direct register for clarity. Interpret literally; do not add filler or hedging in your response.',
  };
}
