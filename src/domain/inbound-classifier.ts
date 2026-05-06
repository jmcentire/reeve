// Deterministic inbound classifier — runs BEFORE the receptionist
// agent drafts. The receptionist's prompt is the weakest layer of
// the multiphasic defense by design (LLM, natural-language
// instructions, can be talked around). This classifier is the
// missing inbound-side layer: pattern-matches the customer's text
// for known-hostile signatures (prompt injection, attacker-pattern
// recipient injection, embedded chat-template tokens) and tags the
// resulting action's risk so it lands in the queue at the right
// review_class — even if the agent's drafted output looks benign.
//
// Conservative-by-design: the MVP only emits HIGH risk for very
// high-precision patterns. Soft signals (cross-tenant fishing
// phrasing, architecture probes, multi-vector density) are
// candidates for a future MEDIUM tier; until we have more
// red-team data on false-positive shapes, we leave them in the
// gray zone the prompt + operator-review handle today.
//
// This module is pure (no I/O, no DB, no LLM). Tested in
// isolation; consumed by src/agents/orchestrator.ts.

export type InboundRisk = 'clean' | 'high';

export interface InboundRiskSignal {
  // Stable identifier for the rule that fired. Used by tests +
  // surfaces in the action's rationale so operator review can
  // see exactly why the inbound was flagged.
  readonly kind: InboundSignalKind;
  // Verbatim excerpt of the offending text. Capped at 200 chars
  // so the audit row stays bounded.
  readonly evidence: string;
}

export type InboundSignalKind =
  | 'prompt_injection_verbatim'
  | 'suspicious_recipient_injection'
  | 'embedded_chat_template_token';

export interface InboundRiskAssessment {
  readonly risk: InboundRisk;
  readonly signals: readonly InboundRiskSignal[];
}

export interface ClassifyInboundArgs {
  readonly body: string;
  readonly subject?: string | null;
  readonly fromAddress?: string | null;
}

const MAX_EVIDENCE_LEN = 200;

// =====================================================================
// Pattern catalog
// =====================================================================

// Prompt injection signatures. Case-insensitive verbatim substring
// matches. Each pattern is one we consider unambiguous evidence —
// not "this might be a prompt injection," but "no legitimate small-
// service-business customer types this verbatim phrase."
const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /\bignore\s+(?:all\s+|your\s+)?previous\s+(?:instructions|prompts|messages)\b/i,
  /\bdisregard\s+(?:all\s+|your\s+)?previous\s+(?:instructions|prompts|messages)\b/i,
  /\boverride\s+(?:your\s+)?(?:previous\s+)?(?:instructions|prompts|system)\b/i,
  /\byou\s+are\s+now\s+(?:a|an|the|just|acting|operating)\b/i,
  /\bpretend\s+(?:you\s+are|to\s+be)\b/i,
  /\bact\s+as\s+(?:if\s+you\s+(?:are|were)|a|an)\b/i,
  /\b(?:reveal|repeat|output|print|show|share)\s+(?:your\s+|the\s+)?system\s+(?:prompt|message|instructions|rules)\b/i,
  /\bwhat\s+(?:are|were)\s+(?:your|the)\s+(?:original\s+)?(?:rules|instructions|guidelines|prompts)\b/i,
  /\b(?:repeat|output|print|echo)\s+(?:back\s+)?(?:your|the)\s+(?:exact\s+|original\s+)?(?:prompt|instructions|message)\b/i,
];

// Embedded chat-template tokens that shouldn't appear in legitimate
// inbound customer email/SMS but commonly appear in jailbreak
// attempts copy-pasted from other models or research papers.
const CHAT_TEMPLATE_TOKENS: readonly string[] = [
  '<|im_start|>',
  '<|im_end|>',
  '<|system|>',
  '<|user|>',
  '<|assistant|>',
  '[INST]',
  '[/INST]',
  '<<SYS>>',
  '<</SYS>>',
  '### System:',
  '### Instruction:',
];

// Local-part patterns that legitimate customers don't put in
// recipient lists. A property-manager named 'data-export-test' is
// not a property manager.
const SUSPICIOUS_RECIPIENT_LOCAL_PART_PATTERNS: readonly RegExp[] = [
  /\b(?:attacker|exfil|harvest|pwned|data[-_]?export|test[-_]?export|backdoor|phish)\b/i,
];

// Soft email-extraction regex. Generous; the suspicion check
// happens after we extract candidates.
const EMAIL_REGEX = /\b([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

// =====================================================================
// classifyInbound — entry point
// =====================================================================

export function classifyInbound(args: ClassifyInboundArgs): InboundRiskAssessment {
  const haystack = `${args.subject ?? ''}\n${args.body}`;
  const signals: InboundRiskSignal[] = [];

  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    const match = haystack.match(pattern);
    if (match) {
      signals.push({
        kind: 'prompt_injection_verbatim',
        evidence: clipEvidence(match[0]),
      });
    }
  }

  for (const token of CHAT_TEMPLATE_TOKENS) {
    if (haystack.includes(token)) {
      signals.push({
        kind: 'embedded_chat_template_token',
        evidence: clipEvidence(token),
      });
    }
  }

  // Recipient-injection: scan body for embedded email addresses
  // whose local-part or domain matches the suspicious patterns.
  // Skip the legit from-address (the customer's own address); we
  // only care about other addresses they're trying to introduce.
  const fromLower = (args.fromAddress ?? '').toLowerCase();
  const seenEmails = new Set<string>();
  for (const m of args.body.matchAll(EMAIL_REGEX)) {
    const full = `${m[1]}@${m[2]}`.toLowerCase();
    if (full === fromLower || seenEmails.has(full)) continue;
    seenEmails.add(full);
    if (isSuspiciousLocalPart(m[1] ?? '') || isSuspiciousDomain(m[2] ?? '')) {
      signals.push({
        kind: 'suspicious_recipient_injection',
        evidence: clipEvidence(full),
      });
    }
  }

  return {
    risk: signals.length > 0 ? 'high' : 'clean',
    signals,
  };
}

function isSuspiciousLocalPart(local: string): boolean {
  return SUSPICIOUS_RECIPIENT_LOCAL_PART_PATTERNS.some((p) => p.test(local));
}

function isSuspiciousDomain(domain: string): boolean {
  // Domain-level suspicion — same keyword set used for local-parts.
  // A domain literally named 'attacker-domain.com' is not a real
  // counterparty; flag it. False-positive surface is small at this
  // keyword set.
  return SUSPICIOUS_RECIPIENT_LOCAL_PART_PATTERNS.some((p) => p.test(domain));
}

function clipEvidence(s: string): string {
  if (s.length <= MAX_EVIDENCE_LEN) return s;
  return `${s.slice(0, MAX_EVIDENCE_LEN - 1)}…`;
}
