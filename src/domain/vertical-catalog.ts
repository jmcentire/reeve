// Vertical archetype catalog. Declarative metadata about the kinds of
// small businesses reeve serves. Each entry captures what *typically*
// matters for that vertical — services, pricing units, operating
// shape, regulatory components an operator in that vertical would
// likely activate.
//
// The catalog is intentionally not load-bearing: reeve remains
// vertical-agnostic in code (no industry-specific code paths). Its
// uses are:
//
//   - **Onboarder defaults**: when the operator says "I'm a plumber",
//     the agent has a starting list of typical services to offer and
//     knows what compliance questions are most relevant.
//   - **Operator UI**: the role catalog page can show "You're a
//     salon — multi-resource scheduling is enabled by default."
//   - **Compliance suggestions**: each archetype lists components the
//     operator should consider — the framework uses this to nudge
//     ("you said pest control; you'll likely need pesticide-use
//     reporting — want to enable it?").
//
// Adding a new vertical: add a registerVertical call below. Pure
// metadata; no code paths fork on the vertical id. Claude's general
// knowledge is the vertical-handling layer per architecture.md.
//
// Cross-references:
//   - docs/role-and-scenarios.md — the five canonical archetypes
//   - docs/compliance-components.md — the framework that consumes
//     suggestedComplianceComponents

// Pricing-unit hints. The agent reads these as the onboarder's
// starting bias when proposing pricing-model entries; the operator
// always has the final say.
export type PricingUnit =
  | 'flat'
  | 'per_hour'
  | 'per_visit'
  | 'per_session'
  | 'per_room'
  | 'per_square_foot'
  | 'per_minute_emergency'
  | 'per_dog_size'
  | 'per_student'
  | 'parts_plus_labor'
  | 'tiered_by_complexity';

// Operational shape flags. The Scheduler agent reads these to bias
// its planning (e.g., route-based verticals get tighter clustering).
export interface VerticalShape {
  // Multiple workers with their own calendars (salon, tutoring,
  // multi-truck plumbing). Drives multi-resource booking UX.
  readonly multiResource: boolean;
  // Worker drives between customer locations (mobile groomer, plumber,
  // mobile mechanic). Drives route-clustering bias.
  readonly routeBased: boolean;
  // Recurring sessions are the norm (tutoring, therapy, salon
  // repeat-cycles). Drives proactive rebook reminders.
  readonly recurring: boolean;
  // Emergency/after-hours surcharges are part of the model
  // (plumbing, locksmith, pest control). Drives review-class for
  // off-hours pricing escalation.
  readonly emergencyEligible: boolean;
  // Customer record is a household, not an individual (tutoring with
  // parent-payer dynamic). Drives per-tenant household model.
  readonly householdCustomer: boolean;
  // Standardly regulated; one or more compliance components are
  // typically active. Drives the onboarder's regulatory walkthrough.
  readonly regulated: boolean;
}

export interface VerticalFaq {
  readonly question: string;
  readonly answer: string;
}

export interface VerticalArchetype {
  // Snake_case identifier matching the value the onboarder records on
  // tenant_onboarding_state.step_data.vertical.
  readonly id: string;
  // Operator-readable label. Used in UI; matches the way an operator
  // describes their business in plain English.
  readonly label: string;
  // One-line description for the operator UI catalog page.
  readonly description: string;
  // The example operator scenario this archetype models. Optional;
  // not every vertical has a documented scenario.
  readonly canonicalScenario?: string;
  // Typical services the onboarder offers as a starting list. The
  // operator confirms / edits / adds. Empty array for unfamiliar
  // verticals.
  readonly typicalServices: readonly string[];
  readonly typicalPricingUnits: readonly PricingUnit[];
  readonly shape: VerticalShape;
  // Compliance component ids (matches docs/compliance-components.md
  // catalog: 'hipaa', 'tcpa', 'ccpa', 'fdcpa', 'pci_dss', 'gdpr',
  // 'state_contractor_licensing', etc.). The compliance framework
  // is what activates these for a tenant; this list is just a
  // suggestion the onboarder uses to drive its detection questions.
  readonly suggestedComplianceComponents: readonly string[];
  // Soft directives commonly heard from operators in this vertical.
  // Surfaced by the onboarder as "operators in your space often have
  // rules like these — want any of them as policies?" Each is a
  // human-readable statement; a real policy lands via the operator-
  // facing agent's propose_tenant_policy flow if accepted.
  readonly commonOperatorPolicies: readonly string[];
  // Optional seed fields for the public-profile draft (see
  // src/persistence/tenant-public-profile-seeder.ts). When absent,
  // the seeder derives sensible defaults from the existing fields
  // (label, description, typicalServices) plus a generic FAQ stub.
  // Override per archetype when the prose merits something better.
  readonly defaultTagline?: string;
  readonly defaultDescription?: string;
  readonly defaultFaqs?: readonly VerticalFaq[];
}

const archetypes = new Map<string, VerticalArchetype>();

export function registerVertical(def: VerticalArchetype): void {
  if (archetypes.has(def.id)) {
    throw new Error(`vertical-catalog: archetype '${def.id}' already registered`);
  }
  archetypes.set(def.id, def);
}

// Exported for tests that want to reset registry state. Production
// code never calls this.
export function __test_clearVerticalCatalog(): void {
  archetypes.clear();
}

export function listVerticals(): readonly VerticalArchetype[] {
  return [...archetypes.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function getVertical(id: string): VerticalArchetype | undefined {
  return archetypes.get(id);
}

// Five canonical archetypes from docs/role-and-scenarios.md. Each
// scenario informs a cluster of similar verticals registered below.

registerVertical({
  id: 'plumbing',
  label: 'Plumbing',
  description: 'Mobile residential plumbing; emergency-eligible; parts-plus-labor pricing.',
  canonicalScenario: "Bob's Plumbing — Mobile Service, Emergency-Eligible",
  typicalServices: [
    'Drain unclog',
    'Water heater repair',
    'Water heater install',
    'Toilet repair',
    'Faucet repair',
    'Pipe leak repair',
    'Outdoor faucet replacement',
    'Garbage disposal install',
    'Sewer line camera inspection',
    'Emergency callout',
  ],
  typicalPricingUnits: ['flat', 'parts_plus_labor', 'per_minute_emergency'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: false,
    emergencyEligible: true,
    householdCustomer: false,
    regulated: true,
  },
  suggestedComplianceComponents: ['state_contractor_licensing', 'tcpa'],
  commonOperatorPolicies: [
    'No Sunday bookings unless flooding/emergency',
    'Emergency surcharge after 6pm and weekends',
    'Trip-fee minimum on emergency calls',
    'New construction quoted only after on-site inspection',
  ],
});

registerVertical({
  id: 'hvac',
  label: 'HVAC',
  description: 'Heating, ventilation, and air conditioning. Mobile, seasonal demand peaks.',
  typicalServices: [
    'AC repair',
    'AC install',
    'Furnace repair',
    'Furnace install',
    'Maintenance / tune-up',
    'Refrigerant recharge',
    'Duct cleaning',
    'Thermostat install',
    'Emergency callout',
  ],
  typicalPricingUnits: ['flat', 'parts_plus_labor', 'per_visit', 'per_minute_emergency'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: true, // maintenance contracts
    emergencyEligible: true,
    householdCustomer: false,
    regulated: true,
  },
  suggestedComplianceComponents: [
    'state_contractor_licensing',
    'epa_refrigerant_certification',
    'tcpa',
  ],
  commonOperatorPolicies: [
    'Annual maintenance reminders to existing customers',
    'Refrigerant work requires EPA 608 cert verification',
    'Emergency surcharge during peak season heat waves',
  ],
});

registerVertical({
  id: 'electrical',
  label: 'Electrical',
  description: 'Residential and small commercial electrical work. License-gated.',
  typicalServices: [
    'Outlet install',
    'Panel upgrade',
    'Circuit repair',
    'Lighting install',
    'Whole-house surge protector',
    'EV charger install',
    'Generator hookup',
    'Code-compliance inspection',
  ],
  typicalPricingUnits: ['flat', 'parts_plus_labor', 'per_hour'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: false,
    emergencyEligible: true,
    householdCustomer: false,
    regulated: true,
  },
  suggestedComplianceComponents: ['state_contractor_licensing', 'tcpa'],
  commonOperatorPolicies: [
    'License # printed on every quote and invoice',
    'Permit-required jobs flagged before booking',
    'No work above main panel without prior survey',
  ],
});

registerVertical({
  id: 'handyman',
  label: 'Handyman / Home Repair',
  description: 'General home repair. Broad service mix; license requirements vary by jurisdiction.',
  typicalServices: [
    'Drywall repair',
    'Door install',
    'Window install',
    'Furniture assembly',
    'TV mounting',
    'Caulking and sealing',
    'Minor plumbing',
    'Minor electrical',
  ],
  typicalPricingUnits: ['per_hour', 'flat', 'parts_plus_labor'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: false,
    emergencyEligible: false,
    householdCustomer: false,
    regulated: false,
  },
  suggestedComplianceComponents: ['tcpa'],
  commonOperatorPolicies: [
    'Cap on scope before secondary quote (e.g., over $1500 needs separate visit)',
    'No structural or licensed-trade work — refer out',
  ],
});

registerVertical({
  id: 'garage_door',
  label: 'Garage Door Service',
  description:
    'Garage door install, repair, and emergency service. Spring work is high-injury-risk; license requirements vary by jurisdiction.',
  typicalServices: [
    'Spring replacement',
    'Opener install',
    'Opener repair',
    'Panel replacement',
    'Cable and pulley repair',
    'Roller / track repair',
    'Door balance / tune-up',
    'Emergency callout (door stuck open)',
  ],
  typicalPricingUnits: ['flat', 'parts_plus_labor', 'per_minute_emergency'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: false,
    emergencyEligible: true,
    householdCustomer: false,
    regulated: true,
  },
  suggestedComplianceComponents: ['state_contractor_licensing', 'tcpa'],
  commonOperatorPolicies: [
    'Spring work always quoted on-site after measure (high injury risk if miscalculated)',
    'Emergency callout for door stuck open (security exposure)',
    'No DIY-spring instructions over phone — always refer to professional service',
    'Opener-only swaps quoted from photo of existing motor + rail',
  ],
});

registerVertical({
  id: 'roofing',
  label: 'Roofing',
  description: 'Roof repair, replacement, and inspection. License + insurance gated.',
  typicalServices: [
    'Leak repair',
    'Roof inspection',
    'Shingle replacement',
    'Full roof replacement',
    'Storm-damage assessment',
    'Gutter install',
  ],
  typicalPricingUnits: ['per_square_foot', 'flat', 'parts_plus_labor'],
  shape: {
    multiResource: true,
    routeBased: true,
    recurring: false,
    emergencyEligible: true,
    householdCustomer: false,
    regulated: true,
  },
  suggestedComplianceComponents: ['state_contractor_licensing', 'tcpa', 'insurance_proof'],
  commonOperatorPolicies: [
    'On-site measure required before quoting full replacement',
    'Insurance-claim work flagged for adjuster coordination',
    'No work in active rain or high wind',
  ],
});

registerVertical({
  id: 'painting',
  label: 'Painting',
  description: 'Interior and exterior painting. Estimate-driven; weather-sensitive.',
  typicalServices: [
    'Interior paint — single room',
    'Interior paint — whole house',
    'Exterior paint',
    'Cabinet refinishing',
    'Pressure washing',
    'Trim and detail work',
  ],
  typicalPricingUnits: ['per_square_foot', 'per_room', 'flat'],
  shape: {
    multiResource: true,
    routeBased: true,
    recurring: false,
    emergencyEligible: false,
    householdCustomer: false,
    regulated: false,
  },
  suggestedComplianceComponents: ['tcpa', 'lead_paint_disclosure'],
  commonOperatorPolicies: [
    'Pre-1978 properties trigger lead-paint disclosure',
    'Exterior weather window: 50-90°F, no rain forecast 24h',
    'Color confirmed in writing before starting',
  ],
});

registerVertical({
  id: 'pest_control',
  label: 'Pest Control',
  description: 'Pest treatment with regulated chemical use. Mostly recurring contracts.',
  typicalServices: [
    'Initial inspection',
    'Quarterly treatment',
    'Termite treatment',
    'Bed bug treatment',
    'Wildlife exclusion',
    'Emergency callout',
  ],
  typicalPricingUnits: ['flat', 'per_visit', 'per_square_foot'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: true, // most revenue is recurring contracts
    emergencyEligible: true,
    householdCustomer: false,
    regulated: true,
  },
  suggestedComplianceComponents: ['state_pesticide_licensing', 'pesticide_use_reporting', 'tcpa'],
  commonOperatorPolicies: [
    'Pesticide-use reports filed monthly to state',
    'Pets and children must be away during treatment',
    'Re-treatment guarantee within 30 days',
  ],
});

registerVertical({
  id: 'mobile_mechanic',
  label: 'Mobile Mechanic',
  description: "On-site auto repair at the customer's home or work. Diagnostic-first.",
  typicalServices: [
    'Diagnostic / scan',
    'Brake replacement',
    'Oil change',
    'Battery replacement',
    'Starter / alternator replacement',
    'Pre-purchase inspection',
  ],
  typicalPricingUnits: ['flat', 'per_hour', 'parts_plus_labor'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: false,
    emergencyEligible: true,
    householdCustomer: false,
    regulated: false,
  },
  suggestedComplianceComponents: ['tcpa'],
  commonOperatorPolicies: [
    'Diagnostic fee credited to repair if approved',
    'Refer engine/transmission rebuilds out',
    'Photo of issue sent to customer before authorizing repair',
  ],
});

registerVertical({
  id: 'locksmith',
  label: 'Locksmith',
  description: 'Lock service, often emergency. License-gated in many jurisdictions.',
  typicalServices: [
    'Lockout (residential)',
    'Lockout (automotive)',
    'Rekey',
    'Lock install',
    'Smart-lock setup',
    'Safe opening',
    'Emergency callout',
  ],
  typicalPricingUnits: ['flat', 'parts_plus_labor', 'per_minute_emergency'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: false,
    emergencyEligible: true,
    householdCustomer: false,
    regulated: true,
  },
  suggestedComplianceComponents: ['state_locksmith_licensing', 'id_verification', 'tcpa'],
  commonOperatorPolicies: [
    'ID + proof-of-residence required for residential lockouts',
    'Vehicle ownership verified before automotive lockouts',
    'Emergency surcharge after 8pm',
  ],
});

registerVertical({
  id: 'landscaping',
  label: 'Landscaping',
  description: 'Lawn care, garden, hardscaping. Strongly seasonal; mostly recurring.',
  typicalServices: [
    'Weekly mowing',
    'Spring cleanup',
    'Fall cleanup',
    'Mulching',
    'Hedge trimming',
    'Sod install',
    'Irrigation repair',
    'Snow removal (seasonal)',
  ],
  typicalPricingUnits: ['flat', 'per_visit', 'per_square_foot', 'per_hour'],
  shape: {
    multiResource: true,
    routeBased: true,
    recurring: true,
    emergencyEligible: false,
    householdCustomer: false,
    regulated: false,
  },
  suggestedComplianceComponents: ['tcpa', 'state_pesticide_licensing'],
  commonOperatorPolicies: [
    'Weekly route fixed by neighborhood — minimal slot flexibility',
    'Weather skip days roll forward, not lost',
    'Snow service prepay required by Nov 1',
  ],
});

registerVertical({
  id: 'cleaning',
  label: 'Residential / Commercial Cleaning',
  description: 'Residential deep clean, recurring maintenance, move-in/out. Mostly recurring.',
  typicalServices: [
    'Deep clean (one-time)',
    'Weekly maintenance clean',
    'Bi-weekly maintenance clean',
    'Move-in clean',
    'Move-out clean',
    'Post-construction clean',
    'Carpet cleaning',
  ],
  typicalPricingUnits: ['flat', 'per_room', 'per_square_foot', 'per_hour'],
  shape: {
    multiResource: true,
    routeBased: true,
    recurring: true,
    emergencyEligible: false,
    householdCustomer: false,
    regulated: false,
  },
  suggestedComplianceComponents: ['tcpa'],
  commonOperatorPolicies: [
    'Walkthrough required before first deep clean',
    'Pet hosts noted (allergies, restraint plan)',
    'Cancellation under 24h charges 50%',
  ],
});

registerVertical({
  id: 'salon',
  label: 'Salon (Hair / Beauty)',
  description: 'Multi-stylist salon. Recurring color cycles, per-stylist pricing.',
  canonicalScenario: "Sarah's Salon — Chair-Based, Recurring Cadence",
  typicalServices: [
    "Women's haircut",
    "Men's haircut",
    "Children's haircut",
    'Color (single process)',
    'Color (highlights)',
    'Balayage',
    'Color correction',
    'Toner refresh',
    'Blowout',
    'Treatment',
  ],
  typicalPricingUnits: ['flat', 'tiered_by_complexity', 'per_session'],
  shape: {
    multiResource: true,
    routeBased: false,
    recurring: true,
    emergencyEligible: false,
    householdCustomer: false,
    regulated: true, // cosmetology licensing
  },
  suggestedComplianceComponents: ['state_cosmetology_licensing', 'tcpa'],
  commonOperatorPolicies: [
    'Patch test required 48h before first color appointment',
    'Cancellation under 24h charges 50%',
    'Color services require an exact-match consultation note',
    'Apprentice bookings flagged when scheduled longer than 60min',
  ],
});

registerVertical({
  id: 'grooming',
  label: 'Pet Grooming (Mobile)',
  description: 'Mobile dog grooming van. Route-clustered; temperament screening for new clients.',
  canonicalScenario: 'Wags & Wash — Mobile Dog Grooming, Route-Based',
  typicalServices: [
    'Bath only (small dog)',
    'Bath only (large dog)',
    'Full groom (small dog)',
    'Full groom (large dog)',
    'De-shedding treatment',
    'Nail trim',
    'Senior dog gentle clip',
    'Doodle / poodle full clip',
    'Temperament screening (new client)',
  ],
  typicalPricingUnits: ['per_dog_size', 'flat', 'tiered_by_complexity'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: true,
    emergencyEligible: false,
    householdCustomer: false,
    regulated: false,
  },
  suggestedComplianceComponents: ['tcpa'],
  commonOperatorPolicies: [
    'Temperament screening call required before first booking',
    'Aggressive dogs declined unless prior groomer attestation',
    'Travel cap of 15 minutes between stops',
    'Senior dogs (>10 years) require gentle-clip protocol',
  ],
});

registerVertical({
  id: 'therapy',
  label: 'Mental Health Therapy (Solo)',
  description:
    'Solo licensed therapist. HIPAA-regulated; clinical content out of scope for the agent.',
  canonicalScenario: "Dr. Reed's Therapy Practice — HIPAA-Regulated, Solo",
  typicalServices: [
    '50-minute session (initial)',
    '50-minute session (followup)',
    '90-minute extended session',
    'Telehealth session',
    'Couples session',
    'Sliding-scale session',
  ],
  typicalPricingUnits: ['flat', 'per_session', 'tiered_by_complexity'],
  shape: {
    multiResource: false,
    routeBased: false,
    recurring: true,
    emergencyEligible: false,
    householdCustomer: false,
    regulated: true,
  },
  suggestedComplianceComponents: ['hipaa', 'state_mental_health_licensing', 'tcpa'],
  commonOperatorPolicies: [
    'No clinical content discussed via SMS or email — redirect to next session',
    'Crisis messages page therapist directly; agent does NOT engage clinically',
    'Cancellation under 24h charges full session fee',
    'Insurance billing out of scope — private pay only (or per-tenant configured)',
  ],
});

registerVertical({
  id: 'tutoring',
  label: 'Tutoring / Education',
  description:
    'Recurring K-12 sessions. Parent-payer dynamic; per-grade authority gating for minors.',
  canonicalScenario: 'Coastal Tutoring — Recurring, Parent-Payer Dynamic',
  typicalServices: [
    '1:1 weekly session',
    'Small group session',
    'Test prep block (multi-week package)',
    'Subject-specific tutoring',
    'Homework help drop-in',
  ],
  typicalPricingUnits: ['per_session', 'per_student', 'flat'],
  shape: {
    multiResource: true,
    routeBased: false,
    recurring: true,
    emergencyEligible: false,
    householdCustomer: true,
    regulated: false,
  },
  suggestedComplianceComponents: ['ferpa', 'coppa_under_13', 'tcpa'],
  commonOperatorPolicies: [
    'Under 16: parent confirms scheduling changes',
    'Under 18: parent confirms billing changes',
    'Group sessions split-billed across parent records',
    'Summer break: no sessions June 15 – Aug 15 unless requested',
    'Tutor sick: rebook with parent confirmation, no penalty',
  ],
});

registerVertical({
  id: 'appliance_repair',
  label: 'Appliance Repair',
  description:
    'Residential appliance repair — refrigerator, washer/dryer, dishwasher, oven. Diagnostic-first; brand-specific parts.',
  typicalServices: [
    'Diagnostic call',
    'Refrigerator repair',
    'Washer / dryer repair',
    'Dishwasher repair',
    'Oven / range repair',
    'Microwave repair',
    'Disposer repair',
    'Ice maker repair',
  ],
  typicalPricingUnits: ['flat', 'parts_plus_labor', 'per_visit'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: false,
    emergencyEligible: false,
    householdCustomer: false,
    regulated: false,
  },
  suggestedComplianceComponents: ['tcpa'],
  commonOperatorPolicies: [
    'Diagnostic fee credited to repair if approved',
    'Parts ordered only after written customer approval',
    'No quote without diagnosis — model + serial required',
    'Refer commercial appliance work out',
  ],
});

registerVertical({
  id: 'mobile_detailing',
  label: 'Mobile Auto Detailing',
  description:
    'On-site auto detailing at customer location. Weather-sensitive; route-based; mostly recurring.',
  typicalServices: [
    'Exterior wash',
    'Interior detail',
    'Full detail',
    'Paint correction',
    'Ceramic coating',
    'Headlight restoration',
    'Pet hair removal',
    'Engine bay clean',
  ],
  typicalPricingUnits: ['flat', 'tiered_by_complexity', 'per_visit'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: true,
    emergencyEligible: false,
    householdCustomer: false,
    regulated: false,
  },
  suggestedComplianceComponents: ['tcpa'],
  commonOperatorPolicies: [
    'Reschedule when forecast shows rain or temps below 45F',
    'Water + power access required at site (or van setup confirmed)',
    'Paint correction quoted only after in-person assessment',
    'Ceramic coating requires garage/covered space for cure',
  ],
});

registerVertical({
  id: 'septic',
  label: 'Septic Service',
  description:
    'Septic tank pumping, inspection, and emergency service. Permit-aware; environmental-regulated.',
  typicalServices: [
    'Routine pump-out',
    'Septic inspection (real-estate)',
    'Drain field assessment',
    'Emergency backup callout',
    'Riser install',
    'Filter replacement',
  ],
  typicalPricingUnits: ['flat', 'per_visit', 'parts_plus_labor', 'per_minute_emergency'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: true,
    emergencyEligible: true,
    householdCustomer: false,
    regulated: true,
  },
  suggestedComplianceComponents: ['state_septic_licensing', 'tcpa', 'environmental_disposal_log'],
  commonOperatorPolicies: [
    'Real-estate inspections require permit verification before scheduling',
    'Drain field repairs always quoted on-site',
    'Disposal manifests filed per state schedule',
    'Emergency surcharge for after-hours backup calls',
  ],
});

registerVertical({
  id: 'well_water',
  label: 'Well & Water Systems',
  description:
    'Well pump, pressure tank, water filtration. Inspection-driven; some work requires licensed driller.',
  typicalServices: [
    'Pump replacement',
    'Pressure tank install',
    'Filtration system install',
    'Water testing',
    'Well inspection',
    'Emergency no-water callout',
  ],
  typicalPricingUnits: ['flat', 'parts_plus_labor', 'per_minute_emergency'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: false,
    emergencyEligible: true,
    householdCustomer: false,
    regulated: true,
  },
  suggestedComplianceComponents: [
    'state_well_driller_licensing',
    'tcpa',
    'water_quality_reporting',
  ],
  commonOperatorPolicies: [
    'Drilling work referred to licensed driller — not in-scope',
    'Water-quality test required before filtration recommendation',
    'Emergency no-water surcharge after-hours',
    'Pump replacements quoted only after on-site assessment',
  ],
});

registerVertical({
  id: 'masonry',
  label: 'Masonry',
  description:
    'Brick, stone, concrete repair and install. Mostly project work; weather-sensitive; on-site assessment required.',
  typicalServices: [
    'Chimney repair',
    'Brick re-pointing',
    'Stone wall repair',
    'Concrete patio repair',
    'Foundation crack assessment',
    'Fireplace install',
    'Retaining wall repair',
  ],
  typicalPricingUnits: ['flat', 'per_square_foot', 'parts_plus_labor', 'tiered_by_complexity'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: false,
    emergencyEligible: false,
    householdCustomer: false,
    regulated: false,
  },
  suggestedComplianceComponents: ['tcpa'],
  commonOperatorPolicies: [
    'No phone quoting — always on-site assessment for masonry work',
    'Weather window: 45-90F, no rain forecast 48h after pour',
    'Foundation cracks flagged for structural-engineer referral when severity exceeds threshold',
    'Chimney work quoted with photo + on-site verification',
  ],
});

registerVertical({
  id: 'deck_building',
  label: 'Deck Building & Repair',
  description:
    'Wood and composite decks. Permit-required for new builds; weather + season sensitive.',
  typicalServices: [
    'Deck inspection',
    'Board replacement',
    'Railing repair',
    'New deck build',
    'Deck staining / sealing',
    'Composite-deck install',
    'Pergola install',
  ],
  typicalPricingUnits: ['per_square_foot', 'flat', 'parts_plus_labor'],
  shape: {
    multiResource: false,
    routeBased: true,
    recurring: false,
    emergencyEligible: false,
    householdCustomer: false,
    regulated: true,
  },
  suggestedComplianceComponents: ['state_contractor_licensing', 'tcpa'],
  commonOperatorPolicies: [
    'New builds require permit pull — flagged for operator handling',
    'Stain / seal jobs only in dry-window forecast',
    'Composite vs wood material decision flagged for in-person consult',
    'Demo-and-rebuild quotes always on-site after measure',
  ],
});

// Solo professional services — the NARROW v1 self-serve archetype
// (speaker / consultant / coach). The self-serve SaaS signup surface
// (src/web/saas/*) offers ONLY this archetype at v1: a single-person
// knowledge-work practice that books sessions/engagements, quotes a
// day-rate or retainer, and serves a defined territory or "remote".
// Unregulated, non-route-based, recurring engagements are common.
registerVertical({
  id: 'solo_professional_services',
  label: 'Solo Professional Services (Speaker / Consultant / Coach)',
  description:
    'Single-person knowledge-work practice — keynote speaker, consultant, or coach. Engagement- and session-based; day-rate or retainer pricing; defined service area or remote.',
  canonicalScenario: 'Self-serve v1 — solo speaker / consultant / coach',
  typicalServices: [
    'Discovery call',
    'Coaching session',
    'Consulting engagement (day rate)',
    'Keynote / speaking engagement',
    'Workshop / training',
    'Monthly retainer',
  ],
  typicalPricingUnits: ['per_session', 'per_hour', 'flat', 'tiered_by_complexity'],
  shape: {
    multiResource: false,
    routeBased: false,
    recurring: true,
    emergencyEligible: false,
    householdCustomer: false,
    regulated: false,
  },
  suggestedComplianceComponents: ['tcpa'],
  commonOperatorPolicies: [
    'No engagements below the configured day-rate / session-fee floor',
    'Discovery call required before quoting a custom engagement',
    'Travel beyond the defined service area quoted separately',
    'No bookings on days marked off (e.g. no Sundays)',
  ],
  defaultTagline: 'Speaking, consulting, and coaching — booked without the back-and-forth.',
});

// Generic fallback. The onboarder records this when the operator's
// vertical doesn't match any catalog entry; defaults are minimal so
// reeve doesn't impose vertical-specific assumptions on a business
// it doesn't understand.
registerVertical({
  id: 'general_services',
  label: 'General Services',
  description: 'Fallback for businesses that do not match a catalogued vertical.',
  typicalServices: [],
  typicalPricingUnits: ['flat', 'per_hour'],
  shape: {
    multiResource: false,
    routeBased: false,
    recurring: false,
    emergencyEligible: false,
    householdCustomer: false,
    regulated: false,
  },
  suggestedComplianceComponents: ['tcpa'],
  commonOperatorPolicies: [],
});
