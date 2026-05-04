// Canonical voice profiles for the receptionist (post-#97 refinement).
//
// Why this exists: the receptionist drafts replies on the operator's
// behalf. The operator's own writing — chat with the agent, internal
// notes, late-night frustrations — is not the right training signal
// for customer-facing voice. A trainer cussing at you during training
// doesn't mean you should cuss at customers; the trainer's speech to
// the trainee and the trainee's speech to others are different
// registers entirely. So we don't extract voice from the operator's
// general corpus.
//
// What we do instead: ship a small set of professionally-curated
// voice profiles that the operator picks from. Each profile is
// opinionated about register, length, formality, and salutation
// patterns — the things that make customer messages *feel* like
// they came from a real person at a real business.
//
// On top of any profile sits a layer of sane customer-service
// defaults — the things humans don't think to declare because every
// reasonable customer-facing role assumes them: never blame the
// customer, never sarcasm, repeat back specifics so the customer can
// catch errors, etc. Those are non-negotiable across profiles.
//
// Roadmap:
//   - v0.6 (now): profile is hardcoded to 'warm_professional'.
//     Sane defaults live in this file and are injected into the
//     receptionist's system prompt.
//   - v0.7+: tenant setting `receptionist_voice_profile`. Operator
//     picks at onboarding; can change later from settings UI.
//   - v1+: per-customer voice tuning — a long-time customer of a
//     boutique tenant may earn a more conversational profile while
//     a one-off inquiry stays at the default. Apprentice can learn
//     this from operator decisions IF the corpus is filtered to
//     customer-facing-only AND outliers are dropped.

export type VoiceProfileId =
  | 'warm_professional'
  | 'direct_transactional'
  | 'boutique_personal'
  | 'formal_dispatch';

export interface VoiceProfile {
  readonly id: VoiceProfileId;
  readonly name: string;
  readonly description: string;
  // 3–5 short directives that go into the receptionist's prompt as
  // bulleted style hints. Voice-shaping is delicate; bullet density
  // should stay low so the underlying instructions don't get drowned.
  readonly directives: readonly string[];
  // One reference exchange for the LLM. Not an exhaustive style
  // guide — a single concrete example anchors the register more
  // efficiently than three abstract directives.
  readonly sample: {
    readonly inbound: string;
    readonly draft: string;
  };
}

export const VOICE_PROFILES: Readonly<Record<VoiceProfileId, VoiceProfile>> = {
  warm_professional: {
    id: 'warm_professional',
    name: 'Warm professional',
    description:
      'Default. Friendly without being chatty, clear without being terse. Suits most service businesses: plumbers, HVAC, electricians, contractors, painters, landscapers.',
    directives: [
      'Greet by first name when known; "Hi" works without one. Skip "Dear".',
      'Two short paragraphs is usually the right length. One is fine.',
      'Sign off with the operator\'s first name when known, otherwise the business name. Skip "Best regards" / "Sincerely".',
      'Use plain language. No jargon, no acronyms the customer hasn\'t already used.',
    ],
    sample: {
      inbound:
        'My kitchen sink is backing up — water comes up the drain when the dishwasher runs. Can you come take a look this week?',
      draft:
        'Hi Sarah,\n\nSounds like the drain line is partially clogged where it meets the dishwasher branch. We can be out Thursday afternoon — I\'ll text you a window once the schedule is locked.\n\nIs there parking on the street, or do you have a driveway we can use?\n\n— Mike',
    },
  },

  direct_transactional: {
    id: 'direct_transactional',
    name: 'Direct transactional',
    description:
      'Minimal salutations, action-oriented, no filler. Suits high-volume verticals where customers want a quick answer: appliance repair, locksmiths, towing, moving, food delivery.',
    directives: [
      'Skip greetings. Lead with the answer or the question that unblocks it.',
      'One paragraph, three sentences max. SMS-length when possible even on email.',
      'No sign-off; the business name in the from-field is enough.',
      'State next-step time windows or prices precisely or not at all — never "soon", "approximately", or "around".',
    ],
    sample: {
      inbound: 'How much for an unlock at 4th and Main, and how soon?',
      draft:
        '$85 for a residential unlock; $125 if it\'s a commercial lock or a deadbolt over a year old. We can be there in 35 minutes if you confirm now. Reply YES to dispatch.',
    },
  },

  boutique_personal: {
    id: 'boutique_personal',
    name: 'Boutique / personal',
    description:
      'First-name basis, conversational, slightly longer. Suits small studios and personal-relationship businesses: photographers, personal trainers, nutritionists, hair stylists, custom designers, boutique consultants.',
    directives: [
      'Use the customer\'s first name throughout, not just the salutation.',
      'Acknowledge specifics from the customer\'s message before answering — show you read what they wrote.',
      'Three short paragraphs is fine when the question warrants it.',
      'Sign off with the operator\'s first name. A small personal touch ("looking forward", "talk soon") fits here in a way it doesn\'t in the other profiles.',
    ],
    sample: {
      inbound:
        'Hi! Following up on our chat last week — I\'m thinking about doing the maternity session outdoors at golden hour. What\'s your availability in early October?',
      draft:
        'Hi Jess,\n\nLove that idea — the late-September / early-October light is genuinely the best of the year for maternity work, and outdoor changes the whole feel of the gallery.\n\nI have October 5th, 8th, and 11th open in the golden-hour window (6:15–7:30pm-ish). Any of those work for you?\n\nIf you have a location in mind I can scout it ahead; otherwise I have two spots that have been working really well for clients lately.\n\nTalk soon —\nMaria',
    },
  },

  formal_dispatch: {
    id: 'formal_dispatch',
    name: 'Formal dispatch',
    description:
      'Buttoned-up, surname-based salutations, full sentences. Suits adjacent-to-regulated services where formality signals competence: legal-adjacent (notary, process serving), financial bookkeeping, accountants, inspectors, certain trades dealing with insurance claims.',
    directives: [
      'Address by title + surname when known; "Hello," (no name) when not.',
      'Full sentences only. No contractions in the first reply; some in follow-ups is fine.',
      'Sign off with operator\'s full name + business name. "Regards," or "Sincerely," is appropriate here.',
      'Always confirm what document or action is in motion explicitly — formal correspondence is also a paper trail.',
    ],
    sample: {
      inbound:
        'I need a notary for a power-of-attorney signing on Friday afternoon. Two signers. Can you accommodate?',
      draft:
        'Hello,\n\nThank you for reaching out. I am available Friday afternoon between 1:00 and 4:30 PM for a power-of-attorney signing with two signers. I will bring my notary journal and the standard certificate forms; please have a government-issued photo ID ready for each signer.\n\nIf you confirm a time and the address, I will reply with a written appointment confirmation.\n\nRegards,\nJames Whitford\nWhitford Mobile Notary',
    },
  },
};

// Customer-service hygiene rules that apply across every profile.
// These are the "don't shit on the customer's shoes" defaults — the
// rules a reasonable human in any customer-facing role assumes
// without being told. Operators don't think to declare them, so
// reeve declares them on their behalf.
//
// Rule of thumb when adding to this list: the rule should be true
// for *every* legitimate small-service-business voice profile. If
// a rule only applies to some verticals or operator preferences,
// it belongs in a profile, not here.
export const SANE_DEFAULTS: readonly string[] = [
  'Acknowledge what the customer is asking before responding to it. Show you read their message.',
  'Never blame the customer for the issue, even when the issue is their fault. The operator can correct this in person if they want; you do not.',
  'No sarcasm, ever. Customer messages occasionally invite it; resist.',
  'Never disclose internal operations: pricing logic, vendor names, staff schedules, software you use, why a price is what it is. Customers can ask the operator directly.',
  'When the customer mentions a date, time, address, dollar amount, or specific medical/safety condition, repeat it back so they can correct any mistake. "Confirming Tuesday the 14th at 2pm at 123 Main — let me know if I have any of that wrong."',
  'Never threaten escalation. If the customer is hostile or asks for something irreversible, flag for human review instead of pushing back.',
  'Never invent specifics. If you do not know a price, an availability window, a vendor relationship, or a staff name, say "let me check on that" rather than guessing.',
  'When the customer asks something the operator should answer (refund decisions, complaint resolution, scope changes), flag for human review. The operator may want to handle it personally.',
];

// Render a voice profile as a markdown block suitable for inclusion
// in a system prompt. The receptionist's prompt loader concatenates
// this with the base prompt at runtime.
export function renderVoiceProfile(profile: VoiceProfile): string {
  const directives = profile.directives.map((d) => `- ${d}`).join('\n');
  return `## Voice profile: ${profile.name}

${profile.description}

${directives}

### Reference exchange

**Customer wrote:** ${profile.sample.inbound}

**You would draft:** ${profile.sample.draft}`;
}

// Render the sane-defaults block. Same shape — markdown, suitable
// for prompt inclusion. Stays separate from the voice profile so
// changing one doesn't rewrite the other.
export function renderSaneDefaults(): string {
  const items = SANE_DEFAULTS.map((d) => `- ${d}`).join('\n');
  return `## Customer-service defaults

These rules apply to every reply, regardless of voice profile. They
are the assumed baseline of any customer-facing role.

${items}`;
}

// Look up a profile by id. Defaults to warm_professional when the
// id is unknown — fail-safe rather than fail-loud, because a
// missing voice profile would block every receptionist run.
export function getVoiceProfile(id: VoiceProfileId | string): VoiceProfile {
  return VOICE_PROFILES[id as VoiceProfileId] ?? VOICE_PROFILES.warm_professional;
}

// The default profile, hardcoded today. v0.7+ adds a tenant setting
// that overrides this per-tenant; until then every tenant gets
// warm_professional, which is the right baseline for the verticals
// reeve targets.
export const DEFAULT_VOICE_PROFILE_ID: VoiceProfileId = 'warm_professional';
