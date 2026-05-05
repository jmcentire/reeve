// Unit tests for the public-profile render helpers. Pure: no DB.
// Verifies JSON-LD shape + llms.txt format.

import { describe, expect, it } from 'vitest';
import { renderJsonLd, renderLlmsTxt } from '../../src/web/public/profile-render.ts';
import type { TenantPublicProfile } from '../../src/persistence/tenant-public-profiles.ts';
import { tenantId } from '../../src/domain/types.ts';

function makeProfile(overrides: Partial<TenantPublicProfile> = {}): TenantPublicProfile {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    tenantId: tenantId('00000000-0000-4000-8000-0000000000aa'),
    slug: 'bobs-plumbing',
    tagline: '',
    description: '',
    hoursText: '',
    services: [],
    faqs: [],
    contactEmail: null,
    contactPhone: null,
    isPublished: true,
    createdAt: new Date('2026-05-05T00:00:00Z'),
    updatedAt: new Date('2026-05-05T00:00:00Z'),
    ...overrides,
  };
}

const BASE = 'https://reeve.tools';

describe('renderJsonLd', () => {
  it('emits a single LocalBusiness when no services or faqs', () => {
    const profile = makeProfile({ tagline: 'Plumbing in 60.', contactEmail: 'b@example.com' });
    const ld = renderJsonLd({ profile, tenantName: "Bob's Plumbing", baseUrl: BASE });
    const parsed = JSON.parse(ld) as Record<string, unknown>;
    expect(parsed['@type']).toBe('LocalBusiness');
    expect(parsed.name).toBe("Bob's Plumbing");
    expect(parsed.url).toBe(`${BASE}/p/bobs-plumbing`);
    expect(parsed.email).toBe('b@example.com');
    expect(parsed.description).toBe('Plumbing in 60.');
  });

  it('emits an array of LocalBusiness + Service[] + FAQPage when present', () => {
    const profile = makeProfile({
      services: [
        { name: 'Drain cleaning', description: 'Same-day' },
        { name: 'Water heater install', description: '' },
      ],
      faqs: [{ question: 'Emergency calls?', answer: 'Yes, until 9pm.' }],
    });
    const ld = renderJsonLd({ profile, tenantName: 'A', baseUrl: BASE });
    const parsed = JSON.parse(ld) as ReadonlyArray<Record<string, unknown>>;
    expect(Array.isArray(parsed)).toBe(true);
    const types = parsed.map((p) => p['@type']);
    expect(types).toContain('LocalBusiness');
    expect(types.filter((t) => t === 'Service').length).toBe(2);
    expect(types).toContain('FAQPage');
  });

  it('FAQ entities follow the Question/Answer schema shape', () => {
    const profile = makeProfile({
      faqs: [{ question: 'Q1', answer: 'A1' }],
    });
    const ld = renderJsonLd({ profile, tenantName: 'A', baseUrl: BASE });
    const parsed = JSON.parse(ld) as ReadonlyArray<Record<string, unknown>>;
    const faqPage = parsed.find((p) => p['@type'] === 'FAQPage') as
      | { mainEntity: ReadonlyArray<Record<string, unknown>> }
      | undefined;
    expect(faqPage).toBeDefined();
    const q = faqPage?.mainEntity[0];
    expect(q?.['@type']).toBe('Question');
    expect(q?.name).toBe('Q1');
    expect(
      (q?.acceptedAnswer as Record<string, unknown> | undefined)?.['@type'],
    ).toBe('Answer');
  });

  it('omits empty-string description from a Service entity', () => {
    const profile = makeProfile({
      services: [{ name: 'X', description: '' }],
    });
    const ld = renderJsonLd({ profile, tenantName: 'A', baseUrl: BASE });
    expect(ld).not.toContain('"description":""');
  });
});

describe('renderLlmsTxt', () => {
  it('starts with H1 + tagline blockquote when tagline present', () => {
    const profile = makeProfile({ tagline: 'Plumbing in 60.' });
    const txt = renderLlmsTxt({ profile, tenantName: "Bob's Plumbing", baseUrl: BASE });
    expect(txt.startsWith("# Bob's Plumbing\n")).toBe(true);
    expect(txt).toContain('> Plumbing in 60.');
    expect(txt).toContain(`URL: ${BASE}/p/bobs-plumbing`);
  });

  it('emits sections only when content present', () => {
    const empty = renderLlmsTxt({
      profile: makeProfile(),
      tenantName: 'A',
      baseUrl: BASE,
    });
    expect(empty).not.toContain('## About');
    expect(empty).not.toContain('## Services');
    expect(empty).not.toContain('## FAQ');
    expect(empty).not.toContain('## Hours');
    expect(empty).not.toContain('## Contact');
  });

  it('renders services as a markdown list', () => {
    const profile = makeProfile({
      services: [
        { name: 'Drain', description: 'Same-day' },
        { name: 'Heater', description: '' },
      ],
    });
    const txt = renderLlmsTxt({ profile, tenantName: 'A', baseUrl: BASE });
    expect(txt).toContain('## Services');
    expect(txt).toContain('- Drain: Same-day');
    expect(txt).toContain('- Heater\n');
  });

  it('renders FAQ entries as ###-prefixed markdown blocks', () => {
    const profile = makeProfile({
      faqs: [
        { question: 'Q1', answer: 'A1' },
        { question: 'Q2', answer: 'A2' },
      ],
    });
    const txt = renderLlmsTxt({ profile, tenantName: 'A', baseUrl: BASE });
    expect(txt).toContain('### Q1');
    expect(txt).toContain('A1');
    expect(txt).toContain('### Q2');
  });

  it('renders Contact section only when at least one channel present', () => {
    const phoneOnly = renderLlmsTxt({
      profile: makeProfile({ contactPhone: '+1-555-555-5555' }),
      tenantName: 'A',
      baseUrl: BASE,
    });
    expect(phoneOnly).toContain('## Contact');
    expect(phoneOnly).toContain('Phone: +1-555-555-5555');
    expect(phoneOnly).not.toContain('Email:');
  });

  it('ends with a single trailing newline', () => {
    const txt = renderLlmsTxt({
      profile: makeProfile({ tagline: 'X' }),
      tenantName: 'A',
      baseUrl: BASE,
    });
    expect(txt.endsWith('\n')).toBe(true);
    expect(txt.endsWith('\n\n')).toBe(false);
  });
});
