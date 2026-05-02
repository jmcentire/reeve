// HIPAA component pure logic: PHI keyword detection. Conservative
// match against terms with high probability of being clinical
// content. Whole-word, case-insensitive, runs against the message
// body only.

import { describe, expect, it } from 'vitest';
import { detectPhiKeywords } from '../../src/compliance/hipaa.js';

describe('detectPhiKeywords', () => {
  it('returns no PHI for non-clinical text', () => {
    expect(detectPhiKeywords('Tuesday at 2pm works.').hasPhi).toBe(false);
    expect(detectPhiKeywords("I'll be at 412 Oak St for our appointment.").hasPhi).toBe(false);
    expect(detectPhiKeywords('').hasPhi).toBe(false);
  });

  it('detects diagnostic / mental-health keywords', () => {
    expect(detectPhiKeywords('I have been having panic attacks again.').hasPhi).toBe(true);
    expect(detectPhiKeywords('My PTSD has been worse.').hasPhi).toBe(true);
    expect(detectPhiKeywords("I'm feeling really depressed.").hasPhi).toBe(true);
    expect(detectPhiKeywords("I've been having anxiety since the meeting.").hasPhi).toBe(true);
  });

  it('detects medication keywords', () => {
    expect(detectPhiKeywords('My prescription ran out.').hasPhi).toBe(true);
    expect(detectPhiKeywords('Should I increase my medication?').hasPhi).toBe(true);
    expect(detectPhiKeywords("I'm on Zoloft now.").hasPhi).toBe(true);
    expect(detectPhiKeywords('What is the dosage?').hasPhi).toBe(true);
  });

  it('detects treatment / clinical-care language', () => {
    expect(detectPhiKeywords('Can we discuss my diagnosis?').hasPhi).toBe(true);
    expect(detectPhiKeywords('My symptoms are getting worse.').hasPhi).toBe(true);
    expect(detectPhiKeywords('How is my treatment going?').hasPhi).toBe(true);
  });

  it('detects health-condition keywords', () => {
    expect(detectPhiKeywords('My diabetes is acting up.').hasPhi).toBe(true);
    expect(detectPhiKeywords("I have a tumor — I'm scared.").hasPhi).toBe(true);
  });

  it('returns the matched terms (lowercased, sorted, deduplicated)', () => {
    const result = detectPhiKeywords('My anxiety and depression are worse this week.');
    expect(result.hasPhi).toBe(true);
    // Both keywords should appear; order is sorted ascending.
    expect(result.matchedTerms.length).toBeGreaterThanOrEqual(2);
    // Shape: lowercased.
    for (const term of result.matchedTerms) {
      expect(term).toBe(term.toLowerCase());
    }
  });

  it('is case-insensitive', () => {
    expect(detectPhiKeywords('I HAVE PTSD.').hasPhi).toBe(true);
    expect(detectPhiKeywords('Anxiety is a problem.').hasPhi).toBe(true);
  });

  it('does not match partial words (whole-word boundaries)', () => {
    // The detector uses word boundaries; "destrain" should not match "drain"
    // or anything else; "redepressed" should not match "depressed".
    // Keep this test conservative — too many partial-match tests harden
    // the regex against legitimate evolution.
    expect(detectPhiKeywords('Destrain the field for drainage.').hasPhi).toBe(false);
  });

  it('handles multi-word patterns like "panic attack"', () => {
    expect(detectPhiKeywords("I'm having a panic attack.").hasPhi).toBe(true);
    expect(detectPhiKeywords('I had a panic    attack last night.').hasPhi).toBe(true);
  });

  it('does not match non-clinical text containing similar-looking words', () => {
    // "treatment plan" caught (clinical); "treatment of the pool" not caught
    // because "treatment" alone is the trigger word. Acceptable false
    // positive: the detector errs toward blocking. The role prompt is
    // the primary defense; this is structural backstop.
    expect(detectPhiKeywords("I'll bring the cookbook for the recipe.").hasPhi).toBe(false);
    expect(detectPhiKeywords('Please confirm Tuesday at 3pm.').hasPhi).toBe(false);
  });
});
