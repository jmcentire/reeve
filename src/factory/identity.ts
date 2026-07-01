// Verified-author binding + human-only allowlist for the software-factory
// Segregation-of-Duties (SoD) spine (plan 06 Phase 2 items 3-4 / Phase 4;
// WSF SOFTWARE-FACTORY-PLAYBOOK §3.7).
//
// THE INVARIANT this module underwrites: NO agent identity may ever approve a
// merge. `humans.json` is a POSITIVE allowlist of enrolled humans plus a
// fnmatch/glob agent DENYLIST and a builtin agent denylist. DENY ALWAYS WINS —
// an identity matching any denylist pattern (or a builtin agent identity) can
// never resolve to an enrolled human, EVEN IF it is also on the allowlist,
// because the deny check runs FIRST and short-circuits. This is what makes
// "an agent can never approve" true by construction rather than by convention.
//
// SHAPE: the policy logic is PURE — `resolveEnrolledHuman`, `isAgentIdentity`,
// and `buildSegregationPolicy` take an already-parsed roster (+ identities) and
// return decisions with no I/O. `loadHumanRoster` (file read + zod validation)
// and `resolveGitAuthorsInRange` (a git shell-out) are the ONLY impure edges
// and are kept deliberately separate so the invariant is hermetically testable
// without git, network, or a database.
//
// Module boundary: factory/ may import domain/persistence/jobs/adapters, never
// web/ (.dependency-cruiser.cjs `factory-not-web`). This module imports only
// zod + node builtins, so it stays a pure leaf of the factory plane.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// ── types ────────────────────────────────────────────────────────────────────

// An enrolled human on the positive allowlist. `id` is the stable, email-
// independent identity used for distinctness (a human with two git emails is
// still ONE approver — see decideMerge). `emails` are the git author emails
// that map to this human, compared after normalization.
export interface EnrolledHuman {
  readonly id: string;
  readonly displayName: string;
  readonly emails: readonly string[];
}

// The parsed roster. `denylist` are fnmatch/glob patterns; `builtinAgentDenylist`
// are exact normalized agent identities. Both feed the DENY-wins check.
export interface HumanRoster {
  readonly humans: readonly EnrolledHuman[];
  readonly denylist: readonly string[];
  readonly builtinAgentDenylist: readonly string[];
}

// A single Segregation-of-Duties violation with a machine-stable code plus a
// human-readable message. Typed (not a bare string) so callers can branch on
// the code and the merge gate can classify approver- vs role-level failures.
export type SegregationViolationCode =
  | 'approver-is-agent'
  | 'approver-not-enrolled'
  | 'implementer-equals-approver'
  | 'verifier-equals-approver'
  | 'verifier-equals-implementer';

export interface SegregationViolation {
  readonly code: SegregationViolationCode;
  readonly message: string;
}

export interface SegregationPolicyResult {
  // True only when there are zero violations (fail-closed: any violation fails).
  readonly ok: boolean;
  readonly violations: readonly SegregationViolation[];
  // The resolved enrolled human for the approver slot, or null when the approver
  // is an agent / not enrolled (in which case `ok` is false).
  readonly approver: EnrolledHuman | null;
}

export interface SegregationRoles {
  readonly implementer: string;
  readonly verifier: string;
  readonly approver: string;
}

// A typed error for the impure edges (roster load, git shell-out). No bare
// throws / swallowed exceptions cross this module's boundary.
export class FactoryIdentityError extends Error {
  constructor(
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'FactoryIdentityError';
  }
}

// ── normalization ────────────────────────────────────────────────────────────

// Canonicalize a git identity to a comparable email: trim, strip surrounding
// angle brackets (`git log --format=%ae` yields a bare email, but a caller may
// pass `<email>` or `Name <email>` forms), lowercase. The SAME normalization is
// applied to roster emails, candidate identities, and denylist matching so a
// case/whitespace variant of an enrolled human still matches, and a case
// variant of an agent (e.g. `CLAUDE-BOT@…`) is still denied.
export function normalizeEmail(identity: string): string {
  let s = identity.trim();
  const angle = /^<(.+)>$/.exec(s);
  if (angle !== null && angle[1] !== undefined) {
    s = angle[1].trim();
  }
  return s.toLowerCase();
}

// The local-part of a normalized email (text before the first `@`), or the whole
// string when there is no `@`. Denylist globs are matched against this too so a
// suffix pattern like `*bot` catches `claude-bot@example.com` (local-part
// `claude-bot`) and `*[bot]` catches `x[bot]@example.com` (local-part `x[bot]`).
function localPart(normalized: string): string {
  const at = normalized.indexOf('@');
  return at >= 0 ? normalized.slice(0, at) : normalized;
}

// ── glob matching (restricted fnmatch: `*` = any run of characters) ──────────

// Translate a fnmatch-style glob into an anchored, case-insensitive RegExp.
// `*` becomes `.*` (spans anything, including `@` and separators, so a single
// pattern can match an identity string); every other character is matched
// literally (regex metacharacters — including `[` and `]` in `*[bot]` — are
// escaped). Kept dependency-free and local; the ops/scripts additive-only guard
// has a sibling path-oriented matcher, but this one is identity-oriented (`*`
// spans everything, no path-segment semantics).
function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i] ?? '';
    if (c === '*') {
      re += '.*';
    } else {
      re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`, 'i');
}

function globMatches(glob: string, value: string): boolean {
  return globToRegExp(glob).test(value);
}

// ── the pure policy logic ────────────────────────────────────────────────────

// True when `identity` is an agent per the roster's denylists. Checked against
// BOTH the full normalized email and its local-part for the glob patterns, and
// by exact match for the builtin agent identities. Independent of the positive
// allowlist — an identity can be BOTH allowlisted and an agent, and this still
// returns true (DENY-wins is applied by resolveEnrolledHuman).
export function isAgentIdentity(identity: string, roster: HumanRoster): boolean {
  const normalized = normalizeEmail(identity);
  const local = localPart(normalized);
  for (const pattern of roster.denylist) {
    if (globMatches(pattern, normalized) || globMatches(pattern, local)) {
      return true;
    }
  }
  for (const builtin of roster.builtinAgentDenylist) {
    if (normalizeEmail(builtin) === normalized) {
      return true;
    }
  }
  return false;
}

// Resolve an identity to its enrolled human, or null. DENY-WINS: the agent
// denylist is checked FIRST; a denied identity returns null regardless of the
// allowlist. Only if the identity is NOT an agent do we consult the positive
// allowlist. This ordering is the load-bearing security property — an agent
// identity added to `humans` still returns null here.
export function resolveEnrolledHuman(identity: string, roster: HumanRoster): EnrolledHuman | null {
  if (isAgentIdentity(identity, roster)) {
    return null;
  }
  const normalized = normalizeEmail(identity);
  for (const human of roster.humans) {
    for (const email of human.emails) {
      if (normalizeEmail(email) === normalized) {
        return human;
      }
    }
  }
  return null;
}

// Assert the Segregation-of-Duties invariant over one implementer/verifier/
// approver triad, fail-closed with typed reasons. The approver MUST resolve to
// an enrolled human (not an agent, not unknown); implementer ≠ approver (no
// self-approval); verifier ≠ approver; and, per WSF, verifier ≠ implementer.
// Note WSF does NOT require the implementer or verifier to be human — an agent
// may implement, and the hermetic gates may act as the verifier — only the
// APPROVER is constrained to an enrolled human.
export function buildSegregationPolicy(
  roles: SegregationRoles,
  roster: HumanRoster,
): SegregationPolicyResult {
  const violations: SegregationViolation[] = [];
  const impl = normalizeEmail(roles.implementer);
  const verf = normalizeEmail(roles.verifier);
  const appr = normalizeEmail(roles.approver);

  const approverHuman = resolveEnrolledHuman(roles.approver, roster);
  if (approverHuman === null) {
    if (isAgentIdentity(roles.approver, roster)) {
      violations.push({
        code: 'approver-is-agent',
        message: `approver '${appr}' matches an agent denylist pattern and can never approve (DENY-wins)`,
      });
    } else {
      violations.push({
        code: 'approver-not-enrolled',
        message: `approver '${appr}' is not an enrolled human on the allowlist`,
      });
    }
  }
  if (impl === appr) {
    violations.push({
      code: 'implementer-equals-approver',
      message: 'implementer and approver are the same identity (self-approval is forbidden)',
    });
  }
  if (verf === appr) {
    violations.push({
      code: 'verifier-equals-approver',
      message: 'verifier and approver are the same identity',
    });
  }
  if (verf === impl) {
    violations.push({
      code: 'verifier-equals-implementer',
      message: 'verifier and implementer are the same identity (implementer cannot self-verify)',
    });
  }

  return { ok: violations.length === 0, violations, approver: approverHuman };
}

// ── impure edges (kept separate from the pure policy above) ──────────────────

const enrolledHumanSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  emails: z.array(z.string().min(1)).min(1),
});

const humanRosterSchema = z.object({
  schema_version: z.literal(1),
  _doc: z.string().optional(),
  humans: z.array(enrolledHumanSchema),
  // At least the agent patterns must be present — an empty denylist would let
  // an un-enrolled agent through the isAgentIdentity gate.
  denylist: z.array(z.string().min(1)).min(1),
  builtinAgentDenylist: z.array(z.string().min(1)),
});

// The committed roster path (ops/factory/humans.json), resolved from this
// module's URL so it is stable regardless of the process working directory.
export const DEFAULT_HUMAN_ROSTER_PATH = fileURLToPath(
  new URL('../../ops/factory/humans.json', import.meta.url),
);

// Read + zod-validate the roster from disk. The ONLY file-I/O edge; the pure
// functions above take the returned HumanRoster as input. Throws a typed
// FactoryIdentityError on a malformed file (never a bare zod/JSON throw).
export function loadHumanRoster(path: string = DEFAULT_HUMAN_ROSTER_PATH): HumanRoster {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (cause) {
    throw new FactoryIdentityError(`failed to read human roster at ${path}`, cause);
  }
  const parsed = humanRosterSchema.safeParse(raw);
  if (!parsed.success) {
    throw new FactoryIdentityError(
      `invalid human roster at ${path}: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      parsed.error,
    );
  }
  return {
    humans: parsed.data.humans,
    denylist: parsed.data.denylist,
    builtinAgentDenylist: parsed.data.builtinAgentDenylist,
  };
}

// Resolve the VERIFIED git author emails of a commit range via git shell-out
// (`git log --format=%ae <base>..<head>`), normalized + de-duplicated. This is
// the "verified-author binding" edge: it reads what git recorded as the author,
// which the merge gate then binds to the implementer slot. Deliberately SEPARATE
// from the pure policy logic (no test path depends on git). Throws a typed
// FactoryIdentityError on a git failure — never a bare child_process throw.
export function resolveGitAuthorsInRange(
  base: string,
  head: string,
  options: { readonly cwd?: string } = {},
): readonly string[] {
  let out: string;
  try {
    out = execFileSync('git', ['log', '--format=%ae', `${base}..${head}`], {
      encoding: 'utf8',
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    });
  } catch (cause) {
    throw new FactoryIdentityError(`git log failed for range ${base}..${head}`, cause);
  }
  const seen = new Set<string>();
  const authors: string[] = [];
  for (const line of out.split('\n')) {
    const email = normalizeEmail(line);
    if (email.length === 0 || seen.has(email)) continue;
    seen.add(email);
    authors.push(email);
  }
  return authors;
}
