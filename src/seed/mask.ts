// Deterministic, format-preserving PII masker for the seed harness
// (plan 04, Phase 1).
//
// The maskable-field list is NOT reinvented here — it is PII_FIELD_NAMES_SET
// from src/observability/pii-fields.ts, the single source of truth already
// used by the logger's redact paths and the Sentry scrubber. Whatever counts
// as PII for redaction counts as maskable here; adding a field name there
// wires it in here for free.
//
// Two invariants, both load-bearing for the corpus:
//   * DETERMINISTIC — mask(field, value) is a pure function of (field, value)
//     under a given master seed. The randomness comes from `rng.derive(...)`
//     keyed on the value itself, NOT from the shared stream, so output never
//     depends on call order. Re-seeding with the same master seed reproduces
//     the SAME masked identity, so a persona threads
//     findOrCreateCustomerByPhone/Email to the SAME customer row every run.
//     (This is the property the plan calls out: a non-deterministic masker
//     forks one persona into many customers and corrupts the corpus.)
//   * FORMAT-PRESERVING & VALID — email → a valid lowercased address on the
//     RFC-2606 reserved `example.*` domain; phone → a valid `+1` E164 number.
//     Invalid shapes would be rejected by the dedup paths' normalisers.
//
// "Idempotent" here means deterministic/pure (same input → same output), which
// is what dedup threading needs. It is NOT a universal fixed point: a real
// `+1` phone masks to another valid `+1` phone, so re-masking already-masked
// PHONE data yields a different number (there is no valid E164 marker that
// says "already fake"). Email IS a fixed point — a masked address already sits
// on `example.*` and is returned unchanged — but callers should mask ORIGINAL
// source rows, never re-mask masked output.

import { PII_FIELD_NAMES_SET } from '../observability/pii-fields.js';
import type { Rng } from './prng.js';

// A masker is maskObject bound to a context rng.
export type Masker = <T>(obj: T) => T;

// Deterministic, non-PII name tables. Public-domain historical + placeholder
// names; none map to a real person's contact details.
const FIRST_NAMES: readonly string[] = [
  'Ada',
  'Grace',
  'Alan',
  'Katherine',
  'Linus',
  'Radia',
  'Dennis',
  'Barbara',
  'Edsger',
  'Margaret',
  'Ken',
  'Hedy',
  'Donald',
  'Anita',
  'John',
  'Frances',
  'Tim',
  'Adele',
  'Vint',
  'Shafi',
  'Guido',
  'Karen',
  'Bjarne',
  'Sophie',
];

const LAST_NAMES: readonly string[] = [
  'Lovelace',
  'Hopper',
  'Turing',
  'Johnson',
  'Torvalds',
  'Perlman',
  'Ritchie',
  'Liskov',
  'Dijkstra',
  'Hamilton',
  'Thompson',
  'Lamarr',
  'Knuth',
  'Borg',
  'Backus',
  'Allen',
  'Berners',
  'Goldberg',
  'Cerf',
  'Wilkes',
  'Rossum',
  'Sparck',
  'Stroustrup',
  'Wilson',
];

const LOREM_WORDS: readonly string[] = [
  'lorem',
  'ipsum',
  'dolor',
  'sit',
  'amet',
  'consectetur',
  'adipiscing',
  'elit',
  'sed',
  'eiusmod',
  'tempor',
  'incididunt',
  'labore',
  'magna',
  'aliqua',
  'enim',
  'minim',
  'veniam',
  'quis',
  'nostrud',
];

// Stable derive-key: depends ONLY on the field name and the value, so the same
// (field, value) always draws from the same sub-stream regardless of context.
function deriveKey(fieldName: string, value: unknown): string {
  return `${fieldName.toLowerCase()}␟${typeof value}␟${String(value)}`;
}

function hex(vr: Rng, n: number): string {
  let out = '';
  for (let i = 0; i < n; i++) out += vr.int(0, 16).toString(16);
  return out;
}

function maskEmail(value: string, vr: Rng): string {
  const lower = value.toLowerCase();
  const at = lower.lastIndexOf('@');
  const host = at >= 0 ? lower.slice(at + 1) : '';
  // Already masked (reserved example.* domain) → stable fixed point.
  if (host.startsWith('example.')) return lower;
  const tldMatch = /\.([a-z]{2,})$/.exec(host);
  const tld = tldMatch?.[1] ?? 'com';
  const first = vr.pick(FIRST_NAMES).toLowerCase();
  const last = vr.pick(LAST_NAMES).toLowerCase();
  // 4-digit suffix keeps collisions (which would MERGE two personas at dedup)
  // astronomically unlikely across the small name tables.
  const suffix = String(vr.int(1000, 10000));
  return `${first}.${last}.${suffix}@example.${tld}`;
}

function maskPhone(vr: Rng): string {
  const d = (min: number, max: number): string => String(vr.int(min, max));
  // NANP shape: area + exchange lead with 2-9; a valid dialable-looking E164.
  const area = `${d(2, 10)}${d(0, 10)}${d(0, 10)}`;
  const exch = `${d(2, 10)}${d(0, 10)}${d(0, 10)}`;
  const line = `${d(0, 10)}${d(0, 10)}${d(0, 10)}${d(0, 10)}`;
  return `+1${area}${exch}${line}`;
}

function maskName(vr: Rng): string {
  return `${vr.pick(FIRST_NAMES)} ${vr.pick(LAST_NAMES)}`;
}

function maskText(value: string, vr: Rng): string {
  const targetLen = value.length;
  if (targetLen === 0) return '';
  const words: string[] = [];
  let len = 0;
  while (len < targetLen) {
    const w = vr.pick(LOREM_WORDS);
    words.push(w);
    len += w.length + 1;
  }
  let out = words.join(' ');
  if (out.length > targetLen) out = out.slice(0, targetLen).trimEnd();
  return out.length > 0 ? `${out[0]?.toUpperCase()}${out.slice(1)}` : out;
}

function maskAddress(vr: Rng): string {
  const word = vr.pick(LOREM_WORDS);
  return `${vr.int(100, 10000)} ${word[0]?.toUpperCase()}${word.slice(1)} St`;
}

// Mask a single field value. Pure in (fieldName, value) under the rng's seed.
export function maskValue(fieldName: string, value: unknown, rng: Rng): unknown {
  if (value === null || value === undefined) return value;
  const vr = rng.derive(deriveKey(fieldName, value));
  const field = fieldName.toLowerCase();

  if (typeof value !== 'string') {
    // Non-string PII scalar (rare) — replace with a stable opaque token so the
    // real value never survives.
    return `masked-${hex(vr, 8)}`;
  }

  switch (field) {
    case 'email':
    case 'to':
      return maskEmail(value, vr);
    case 'phone':
    case 'phonee164':
    case 'fromnumber':
    case 'tonumber':
    case 'phonenumber':
      return maskPhone(vr);
    case 'displayname':
      return maskName(vr);
    case 'body':
    case 'bodytext':
    case 'text':
    case 'subject':
    case 'notes':
    case 'transcript':
      return maskText(value, vr);
    case 'address':
    case 'addressline1':
    case 'addressline2':
      return maskAddress(vr);
    case 'recordingurl':
      return `https://masked.example/rec/${hex(vr, 12)}`;
    case 'recordingid':
    case 'transcriptionid':
      return `masked-${hex(vr, 12)}`;
    default:
      // password/token/api_key/secret/authorization/cookie + any future PII
      // name: opaque, deterministic, non-reversible.
      return `masked-${hex(vr, 8)}`;
  }
}

function maskNode(value: unknown, rng: Rng): unknown {
  if (Array.isArray(value)) return value.map((v) => maskNode(v, rng));
  if (value !== null && typeof value === 'object') {
    if (value instanceof Date) return value; // timestamps are not PII
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (PII_FIELD_NAMES_SET.has(key.toLowerCase())) {
        if (Array.isArray(v)) {
          out[key] = v.map((el) => maskValue(key, el, rng));
        } else if (v !== null && typeof v === 'object' && !(v instanceof Date)) {
          // Nested object under a PII key — recurse so nested PII-named keys
          // (key-name-based, same model as pii-scrub) are still masked.
          out[key] = maskNode(v, rng);
        } else {
          out[key] = maskValue(key, v, rng);
        }
      } else {
        out[key] = maskNode(v, rng);
      }
    }
    return out;
  }
  return value;
}

// Deep-clone `obj`, replacing the value of every PII-named key (at any depth)
// with a deterministic masked value. Non-PII fields pass through unchanged.
export function maskObject<T>(obj: T, rng: Rng): T {
  return maskNode(obj, rng) as T;
}

// Bind maskObject to a context rng, yielding the `Masker` a SeedContext holds.
export function makeMasker(rng: Rng): Masker {
  return <T>(obj: T): T => maskObject(obj, rng);
}
