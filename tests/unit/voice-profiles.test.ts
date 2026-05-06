// Unit tests for the canonical voice profiles + sane defaults
// (refinement to #97). Profiles are static data + a few render
// helpers; the contract is mostly "this returns a stable string the
// system prompt can interpolate."

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VOICE_PROFILE_ID,
  SANE_DEFAULTS,
  VOICE_PROFILES,
  type VoiceProfile,
  getVoiceProfile,
  renderSaneDefaults,
  renderVoiceProfile,
} from '../../src/agents/voice-profiles.ts';

describe('VOICE_PROFILES catalog', () => {
  it('has at least the four canonical profiles', () => {
    expect(VOICE_PROFILES.warm_professional).toBeDefined();
    expect(VOICE_PROFILES.direct_transactional).toBeDefined();
    expect(VOICE_PROFILES.boutique_personal).toBeDefined();
    expect(VOICE_PROFILES.formal_dispatch).toBeDefined();
  });

  it('every profile has the required fields', () => {
    for (const p of Object.values(VOICE_PROFILES)) {
      expect(p.id).toBeTypeOf('string');
      expect(p.name.length).toBeGreaterThan(0);
      expect(p.description.length).toBeGreaterThan(0);
      expect(p.directives.length).toBeGreaterThanOrEqual(3);
      expect(p.directives.length).toBeLessThanOrEqual(5);
      expect(p.sample.inbound.length).toBeGreaterThan(0);
      expect(p.sample.draft.length).toBeGreaterThan(0);
    }
  });

  it("every profile's id matches its key", () => {
    for (const [key, profile] of Object.entries(VOICE_PROFILES)) {
      expect(profile.id).toBe(key);
    }
  });
});

describe('getVoiceProfile', () => {
  it('returns the requested profile', () => {
    expect(getVoiceProfile('boutique_personal').id).toBe('boutique_personal');
    expect(getVoiceProfile('formal_dispatch').id).toBe('formal_dispatch');
  });

  it('falls back to warm_professional for unknown ids', () => {
    expect(getVoiceProfile('not_a_real_profile').id).toBe('warm_professional');
    expect(getVoiceProfile('').id).toBe('warm_professional');
  });

  it('default profile id resolves to the default profile', () => {
    expect(getVoiceProfile(DEFAULT_VOICE_PROFILE_ID).id).toBe(DEFAULT_VOICE_PROFILE_ID);
  });
});

describe('renderVoiceProfile', () => {
  it('produces markdown with name, description, directives, and sample', () => {
    const profile: VoiceProfile = VOICE_PROFILES.warm_professional;
    const md = renderVoiceProfile(profile);
    expect(md).toContain(profile.name);
    expect(md).toContain(profile.description);
    for (const d of profile.directives) {
      expect(md).toContain(d);
    }
    expect(md).toContain(profile.sample.inbound);
    expect(md).toContain(profile.sample.draft);
  });

  it('marks every directive as a markdown bullet', () => {
    const md = renderVoiceProfile(VOICE_PROFILES.direct_transactional);
    const bullets = md.split('\n').filter((line) => line.startsWith('- '));
    expect(bullets.length).toBeGreaterThanOrEqual(
      VOICE_PROFILES.direct_transactional.directives.length,
    );
  });
});

describe('SANE_DEFAULTS + renderSaneDefaults', () => {
  it("includes the operator's-trust-floor rules", () => {
    const allText = SANE_DEFAULTS.join('\n');
    // Spot-check that the high-stakes rules are present.
    expect(allText).toMatch(/never blame the customer/i);
    expect(allText).toMatch(/sarcasm/i);
    expect(allText).toMatch(/disclose internal/i);
    expect(allText).toMatch(/repeat .* back/i);
    expect(allText).toMatch(/flag for human review/i);
    expect(allText).toMatch(/never invent/i);
  });

  it('renders as markdown bullets under a heading', () => {
    const md = renderSaneDefaults();
    expect(md).toMatch(/^## Customer-service defaults/);
    const bullets = md.split('\n').filter((line) => line.startsWith('- '));
    expect(bullets.length).toBe(SANE_DEFAULTS.length);
  });
});
