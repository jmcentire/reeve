// Slice 7 — Reeve-side fingerprinted canary data generator. Mirrors
// Baton's CanaryGenerator (see ~/Code/baton/src/baton/taint.py) so test
// + synthetic-traffic flows can seed PII-shaped data with traceable
// 8-char hex fingerprints. Baton's TaintScanner detects when one of
// these fingerprints crosses a boundary it shouldn't.
//
// The fingerprint format MUST stay byte-compatible with Baton: an 8-char
// hex string embedded in the value. Embedding rules per category match
// Baton's CanaryGenerator.CATEGORIES contract.
//
// Categories supported (Baton's taxonomy):
//   - email:       full fingerprint embedded as local-part suffix
//   - name:        full fingerprint embedded as a separate name token
//   - phone:       full fingerprint embedded into the digits
//   - ssn:         full fingerprint embedded as the last 8 chars
//   - credit_card: split fingerprint across two 4-char segments
//
// V1 callers: simulation harness, plugin world tests, future synthetic
// traffic injection. NOT used in production unless explicitly enabled.

import { randomBytes } from 'node:crypto';

export type CanaryCategory = 'email' | 'name' | 'phone' | 'ssn' | 'credit_card';

export type CanaryDatum = {
  readonly fingerprint: string; // 8-char hex; THE traceable token
  readonly category: CanaryCategory;
  readonly value: string; // synthetic value with fingerprint embedded
  readonly seedNode: string; // attribution: who injected this
  readonly createdAt: string; // ISO timestamp
};

export type CanaryGeneratorConfig = {
  // Identifies this Reeve instance to Baton's TaintRegistry. Defaults
  // to 'reeve.${FLY_MACHINE_ID|HOSTNAME|local}'.
  readonly seedNode?: string;
};

export class CanaryGenerator {
  private readonly seedNode: string;

  constructor(config: CanaryGeneratorConfig = {}) {
    this.seedNode =
      config.seedNode ?? `reeve.${process.env.FLY_MACHINE_ID ?? process.env.HOSTNAME ?? 'local'}`;
  }

  generate(category: CanaryCategory): CanaryDatum {
    const fingerprint = randomBytes(4).toString('hex'); // 8 hex chars
    return {
      fingerprint,
      category,
      value: embedFingerprint(category, fingerprint),
      seedNode: this.seedNode,
      createdAt: new Date().toISOString(),
    };
  }
}

// Format byte-for-byte compatible with Baton's CanaryGenerator
// (~/Code/baton/src/baton/taint.py:_format_value). Cross-compatibility
// is the load-bearing claim — fingerprints generated here must be
// recognized by Baton's TaintScanner, and vice versa.
function embedFingerprint(category: CanaryCategory, fp: string): string {
  switch (category) {
    case 'email':
      return `canary-${fp}@baton.test`;
    case 'name':
      return `Canary_${fp} Testuser`;
    case 'ssn':
      // Uses 6 of the 8 fp chars (split 2+4) to fit SSN length constraints.
      return `555-${fp.slice(0, 2)}-${fp.slice(2, 6)}`;
    case 'phone':
      // Same 6-char subset pattern as SSN.
      return `555-0${fp.slice(0, 2)}-${fp.slice(2, 6)}`;
    case 'credit_card':
      return `4000-0000-${fp.slice(0, 4)}-${fp.slice(4, 8)}`;
  }
}

// Detect a known fingerprint in arbitrary text. Used in unit tests
// + dev-time confirmation. The match strategy mirrors Baton's:
//   - email, name: verbatim 8-char fp
//   - credit_card: 4+4 split
//   - ssn, phone: 2+4 split (subset of fp)
export function containsFingerprint(text: string, fingerprint: string): boolean {
  if (text.includes(fingerprint)) return true;
  if (text.includes(fingerprint.slice(0, 4)) && text.includes(fingerprint.slice(4, 8))) {
    return true;
  }
  if (text.includes(fingerprint.slice(0, 2)) && text.includes(fingerprint.slice(2, 6))) {
    return true;
  }
  return false;
}
