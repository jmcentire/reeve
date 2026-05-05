// Pure render helpers for the tenant public profile. Two outputs:
//   - JSON-LD (Schema.org LocalBusiness + FAQPage + Service[])
//     embedded in <script type="application/ld+json"> on the
//     server-rendered HTML page.
//   - llms.txt — a plain-text summary of the same content,
//     formatted per the emerging convention so AI agents that
//     prefer text over HTML have a stable surface.
//
// Pure: no I/O, no DB, no state. Tested in isolation; the route
// layer composes these with a fetched profile.

import type {
  TenantPublicProfile,
} from '../../persistence/tenant-public-profiles.js';

export interface RenderInputs {
  readonly profile: TenantPublicProfile;
  readonly tenantName: string;
  readonly hoursText: string;
  readonly contactEmail: string | null;
  readonly contactPhone: string | null;
  readonly baseUrl: string;
}

// =====================================================================
// JSON-LD
// =====================================================================

export function renderJsonLd(inputs: RenderInputs): string {
  const { profile, tenantName, hoursText, contactEmail, contactPhone, baseUrl } = inputs;
  const url = `${baseUrl}/p/${profile.slug}`;

  const localBusiness: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'LocalBusiness',
    '@id': url,
    name: tenantName,
    url,
  };
  if (profile.tagline) localBusiness.description = profile.tagline;
  if (profile.description) localBusiness.disambiguatingDescription = profile.description;
  if (contactEmail) localBusiness.email = contactEmail;
  if (contactPhone) localBusiness.telephone = contactPhone;
  if (hoursText) {
    // openingHoursSpecification is the structured form; we omit
    // it at v0 because hours_text is free-form. Surface the
    // free-form text in `openingHours` (string is allowed).
    localBusiness.openingHours = hoursText;
  }

  const services = profile.services.map((s) => ({
    '@context': 'https://schema.org',
    '@type': 'Service',
    name: s.name,
    description: s.description || undefined,
    provider: { '@id': url },
  }));

  const faqPage =
    profile.faqs.length > 0
      ? {
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          '@id': `${url}#faq`,
          mainEntity: profile.faqs.map((f) => ({
            '@type': 'Question',
            name: f.question,
            acceptedAnswer: {
              '@type': 'Answer',
              text: f.answer,
            },
          })),
        }
      : null;

  // Schema.org allows array-of-things in a single JSON-LD block.
  // Combining keeps the page single-source — search engines /
  // agents fetch one block, parse the union.
  const blocks: unknown[] = [localBusiness, ...services];
  if (faqPage) blocks.push(faqPage);
  return JSON.stringify(blocks.length === 1 ? blocks[0] : blocks);
}

// =====================================================================
// llms.txt
// =====================================================================

// Format follows the emerging llms.txt convention: a markdown-
// flavored, terse summary the LLM can ingest without HTML
// stripping. Sections are h2 (## Heading) so an LLM can chunk on
// them. Free-form fields land verbatim; the rendering does no
// re-formatting beyond joining + trimming.
export function renderLlmsTxt(inputs: RenderInputs): string {
  const { profile, tenantName, hoursText, contactEmail, contactPhone, baseUrl } = inputs;
  const url = `${baseUrl}/p/${profile.slug}`;
  const lines: string[] = [];

  lines.push(`# ${tenantName}`);
  if (profile.tagline) {
    lines.push('');
    lines.push(`> ${profile.tagline}`);
  }
  lines.push('');
  lines.push(`URL: ${url}`);

  if (profile.description) {
    lines.push('');
    lines.push('## About');
    lines.push('');
    lines.push(profile.description);
  }

  if (profile.services.length > 0) {
    lines.push('');
    lines.push('## Services');
    lines.push('');
    for (const s of profile.services) {
      lines.push(`- ${s.name}${s.description ? `: ${s.description}` : ''}`);
    }
  }

  if (hoursText) {
    lines.push('');
    lines.push('## Hours');
    lines.push('');
    lines.push(hoursText);
  }

  if (profile.faqs.length > 0) {
    lines.push('');
    lines.push('## FAQ');
    for (const f of profile.faqs) {
      lines.push('');
      lines.push(`### ${f.question}`);
      lines.push('');
      lines.push(f.answer);
    }
  }

  if (contactEmail || contactPhone) {
    lines.push('');
    lines.push('## Contact');
    lines.push('');
    if (contactPhone) lines.push(`- Phone: ${contactPhone}`);
    if (contactEmail) lines.push(`- Email: ${contactEmail}`);
  }

  // Final newline — the convention is to have file end with newline.
  return `${lines.join('\n')}\n`;
}
