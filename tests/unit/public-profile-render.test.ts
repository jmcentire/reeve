// Unit tests for the public-profile render helpers. Pure: no DB.
// Verifies JSON-LD shape + llms.txt format. Hours + contact come
// from the canonical tenants row, joined in at render time, so
// they're separate inputs to the render functions.

import { describe, expect, it } from 'vitest';
import { tenantId } from '../../src/domain/types.ts';
import type { TenantPublicProfile } from '../../src/persistence/tenant-public-profiles.ts';
import { renderJsonLd, renderLlmsTxt } from '../../src/web/public/profile-render.ts';

function makeProfile(overrides: Partial<TenantPublicProfile> = {}): TenantPublicProfile {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    tenantId: tenantId('00000000-0000-4000-8000-0000000000aa'),
    slug: 'bobs-plumbing',
    tagline: '',
    description: '',
    services: [],
    faqs: [],
    isPublished: true,
    onboardingBannerDismissed: true,
    createdAt: new Date('2026-05-05T00:00:00Z'),
    updatedAt: new Date('2026-05-05T00:00:00Z'),
    ...overrides,
  };
}

interface CanonicalContact {
  hoursText: string;
  contactEmail: string | null;
  contactPhone: string | null;
}

const EMPTY_CONTACT: CanonicalContact = {
  hoursText: '',
  contactEmail: null,
  contactPhone: null,
};

const BASE = 'https://reeve.tools';

describe('renderJsonLd', () => {
  it('emits a single LocalBusiness when no services or faqs', () => {
    const profile = makeProfile({ tagline: 'Plumbing in 60.' });
    const ld = renderJsonLd({
      profile,
      tenantName: "Bob's Plumbing",
      ...EMPTY_CONTACT,
      contactEmail: 'b@example.com',
      baseUrl: BASE,
    });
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
    const ld = renderJsonLd({
      profile,
      tenantName: 'A',
      ...EMPTY_CONTACT,
      baseUrl: BASE,
    });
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
    const ld = renderJsonLd({
      profile,
      tenantName: 'A',
      ...EMPTY_CONTACT,
      baseUrl: BASE,
    });
    const parsed = JSON.parse(ld) as ReadonlyArray<Record<string, unknown>>;
    const faqPage = parsed.find((p) => p['@type'] === 'FAQPage') as
      | { mainEntity: ReadonlyArray<Record<string, unknown>> }
      | undefined;
    expect(faqPage).toBeDefined();
    const q = faqPage?.mainEntity[0];
    expect(q?.['@type']).toBe('Question');
    expect(q?.name).toBe('Q1');
    expect((q?.acceptedAnswer as Record<string, unknown> | undefined)?.['@type']).toBe('Answer');
  });

  it('omits empty-string description from a Service entity', () => {
    const profile = makeProfile({
      services: [{ name: 'X', description: '' }],
    });
    const ld = renderJsonLd({
      profile,
      tenantName: 'A',
      ...EMPTY_CONTACT,
      baseUrl: BASE,
    });
    expect(ld).not.toContain('"description":""');
  });

  it('uses canonical hours from inputs (not from profile)', () => {
    const profile = makeProfile();
    const ld = renderJsonLd({
      profile,
      tenantName: 'A',
      hoursText: 'Mon-Fri 8-5',
      contactEmail: null,
      contactPhone: null,
      baseUrl: BASE,
    });
    const parsed = JSON.parse(ld) as Record<string, unknown>;
    expect(parsed.openingHours).toBe('Mon-Fri 8-5');
  });

  // The JSON-LD is embedded verbatim in an inline <script> via
  // dangerouslySetInnerHTML. A field carrying a </script> breakout must
  // not survive as literal HTML in the emitted string. (DeepSec SEQ6.)
  it('escapes a </script> breakout so no literal </script> survives', () => {
    const payload = '</script><script>alert(1)</script>';
    const profile = makeProfile({ tagline: payload });
    const ld = renderJsonLd({
      profile,
      tenantName: "Bob's Plumbing",
      ...EMPTY_CONTACT,
      baseUrl: BASE,
    });
    // No character that can start/close an HTML tag remains literal.
    expect(ld).not.toContain('</script>');
    expect(ld).not.toContain('<');
    expect(ld).not.toContain('>');
    // The escape sequences are present instead.
    expect(ld).toContain('\\u003c');
    expect(ld).toContain('\\u003e');
    // …and it still parses back to the original object.
    const parsed = JSON.parse(ld) as Record<string, unknown>;
    expect(parsed.description).toBe(payload);
  });

  it('escapes raw <, &, and U+2028 in operator fields', () => {
    const tagline = 'a < b & c';
    const description = 'line1 line2';
    const profile = makeProfile({ tagline, description });
    const ld = renderJsonLd({
      profile,
      tenantName: '<Acme> & Co',
      ...EMPTY_CONTACT,
      baseUrl: BASE,
    });
    // No unescaped script-context-significant characters remain.
    expect(ld).not.toContain('<');
    expect(ld).not.toContain('>');
    expect(ld).not.toContain('&');
    // Raw line/paragraph separators must not remain literal — they are
    // illegal raw inside a JS string and can break inline scripts.
    expect(ld).not.toContain(' ');
    expect(ld).not.toContain(' ');
    expect(ld).toContain('\\u2028');
    expect(ld).toContain('\\u0026');
    // Round-trips to the exact input values.
    const parsed = JSON.parse(ld) as Record<string, unknown>;
    expect(parsed.name).toBe('<Acme> & Co');
    expect(parsed.description).toBe(tagline);
    expect(parsed.disambiguatingDescription).toBe(description);
  });

  it('escaped output parses as JSON deep-equal to the pre-escape object', () => {
    const profile = makeProfile({
      tagline: 'A & B < C > D   E   F',
      description: '</script> injection & <img src=x>',
      services: [{ name: 'Svc <1>', description: 'desc & more' }],
      faqs: [{ question: 'Q<?>', answer: 'A & </script>' }],
    });
    const inputs = {
      profile,
      tenantName: 'Name <&>',
      hoursText: 'Mon <9-5> & Sat',
      contactEmail: null,
      contactPhone: null,
      baseUrl: BASE,
    };
    const ld = renderJsonLd(inputs);
    // Reconstruct the same object the function stringifies, un-escaped,
    // and confirm JSON.parse of the escaped output equals it.
    const raw = ld
      .replace(/\\u003c/g, '<')
      .replace(/\\u003e/g, '>')
      .replace(/\\u0026/g, '&')
      .replace(/\\u2028/g, ' ')
      .replace(/\\u2029/g, ' ');
    expect(JSON.parse(ld)).toEqual(JSON.parse(raw));
    // No literal breakout characters remain in the served string.
    expect(ld).not.toContain('<');
    expect(ld).not.toContain('>');
    expect(ld).not.toContain('&');
    expect(ld).not.toContain(' ');
    expect(ld).not.toContain(' ');
  });
});

describe('renderLlmsTxt', () => {
  it('starts with H1 + tagline blockquote when tagline present', () => {
    const profile = makeProfile({ tagline: 'Plumbing in 60.' });
    const txt = renderLlmsTxt({
      profile,
      tenantName: "Bob's Plumbing",
      ...EMPTY_CONTACT,
      baseUrl: BASE,
    });
    expect(txt.startsWith("# Bob's Plumbing\n")).toBe(true);
    expect(txt).toContain('> Plumbing in 60.');
    expect(txt).toContain(`URL: ${BASE}/p/bobs-plumbing`);
  });

  it('emits sections only when content present', () => {
    const empty = renderLlmsTxt({
      profile: makeProfile(),
      tenantName: 'A',
      ...EMPTY_CONTACT,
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
    const txt = renderLlmsTxt({
      profile,
      tenantName: 'A',
      ...EMPTY_CONTACT,
      baseUrl: BASE,
    });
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
    const txt = renderLlmsTxt({
      profile,
      tenantName: 'A',
      ...EMPTY_CONTACT,
      baseUrl: BASE,
    });
    expect(txt).toContain('### Q1');
    expect(txt).toContain('A1');
    expect(txt).toContain('### Q2');
  });

  it('renders Contact section only when at least one channel present', () => {
    const phoneOnly = renderLlmsTxt({
      profile: makeProfile(),
      tenantName: 'A',
      hoursText: '',
      contactEmail: null,
      contactPhone: '+1-555-555-5555',
      baseUrl: BASE,
    });
    expect(phoneOnly).toContain('## Contact');
    expect(phoneOnly).toContain('Phone: +1-555-555-5555');
    expect(phoneOnly).not.toContain('Email:');
  });

  it('renders Hours section from canonical hoursText input', () => {
    const txt = renderLlmsTxt({
      profile: makeProfile(),
      tenantName: 'A',
      hoursText: 'Mon-Sun 24/7',
      contactEmail: null,
      contactPhone: null,
      baseUrl: BASE,
    });
    expect(txt).toContain('## Hours');
    expect(txt).toContain('Mon-Sun 24/7');
  });

  it('ends with a single trailing newline', () => {
    const txt = renderLlmsTxt({
      profile: makeProfile({ tagline: 'X' }),
      tenantName: 'A',
      ...EMPTY_CONTACT,
      baseUrl: BASE,
    });
    expect(txt.endsWith('\n')).toBe(true);
    expect(txt.endsWith('\n\n')).toBe(false);
  });
});
