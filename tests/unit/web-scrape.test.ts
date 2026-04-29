// Web-scrape adapter unit tests. Pure logic — no real network.
// HTML→text reduction, link discovery, and the bounded-crawl orchestration
// (with an injected fetch).

import { describe, expect, it } from 'vitest';
import {
  extractCandidateLinks,
  extractTitle,
  htmlToText,
  scrapeWebsite,
} from '../../src/adapters/web-scrape/scraper.js';

describe('htmlToText', () => {
  it('strips tags and decodes entities', () => {
    const out = htmlToText('<p>Hello &amp; <strong>world</strong>!</p>');
    expect(out).toBe('Hello & world!');
  });

  it('drops script, style, noscript, and HTML comments', () => {
    const html = `
      <html>
        <head>
          <style>.x { color: red }</style>
          <script>alert('hi')</script>
        </head>
        <body>
          <!-- tracking pixel -->
          <noscript>turn js on</noscript>
          <p>Visible content</p>
        </body>
      </html>
    `;
    const out = htmlToText(html);
    expect(out).toContain('Visible content');
    expect(out).not.toContain('alert');
    expect(out).not.toContain('color: red');
    expect(out).not.toContain('tracking pixel');
    expect(out).not.toContain('turn js on');
  });

  it('preserves paragraph breaks coarsely between block elements', () => {
    const html = '<p>First paragraph</p><p>Second paragraph</p>';
    const out = htmlToText(html);
    expect(out).toBe('First paragraph\nSecond paragraph');
  });

  it('handles <br> as a line break', () => {
    expect(htmlToText('Line 1<br>Line 2<br/>Line 3')).toBe('Line 1\nLine 2\nLine 3');
  });

  it('decodes numeric and hex entities', () => {
    expect(htmlToText('1 &#8211; 2 &#x2014; 3')).toBe('1 \u2013 2 \u2014 3');
  });

  it('collapses runs of whitespace and preserves paragraph breaks as up to two newlines', () => {
    const html = '<p>   Lots\t\tof   space   </p>\n\n\n<p>Next</p>';
    const out = htmlToText(html);
    expect(out).toBe('Lots of space\n\nNext');
  });
});

describe('extractTitle', () => {
  it('returns the contents of <title>, decoded and trimmed', () => {
    expect(extractTitle("<title>  Bob's &amp; Sons Plumbing  </title>")).toBe(
      "Bob's & Sons Plumbing",
    );
  });

  it('returns null when there is no title', () => {
    expect(extractTitle('<html><body>nothing</body></html>')).toBeNull();
  });

  it('returns null for an empty title element', () => {
    expect(extractTitle('<title>   </title>')).toBeNull();
  });
});

describe('extractCandidateLinks', () => {
  it('finds links with pricing-relevant paths or anchor text', () => {
    const html = `
      <a href="/about">About</a>
      <a href="/services">Services</a>
      <a href="/our-rates">Rates page</a>
      <a href="https://www.example.com/book-now">Book now</a>
      <a href="/blog">Blog</a>
    `;
    const links = extractCandidateLinks(html, 'https://www.example.com/');
    expect(links).toContain('https://www.example.com/services');
    expect(links).toContain('https://www.example.com/our-rates');
    expect(links).toContain('https://www.example.com/book-now');
    expect(links).not.toContain('https://www.example.com/about');
    expect(links).not.toContain('https://www.example.com/blog');
  });

  it('matches by anchor text when the path is opaque', () => {
    const html = '<a href="/p/x9821">View our pricing</a>';
    const links = extractCandidateLinks(html, 'https://www.example.com/');
    expect(links).toEqual(['https://www.example.com/p/x9821']);
  });

  it('refuses different registered domains, mailto, tel, and fragment-only links', () => {
    const html = `
      <a href="https://competitor.com/pricing">Competitor pricing</a>
      <a href="https://calendly.com/bob/pricing">Calendly pricing</a>
      <a href="mailto:bob@example.com?subject=pricing">Email about pricing</a>
      <a href="tel:+15555555555">Call about service</a>
      <a href="#pricing-section">Jump to pricing</a>
    `;
    const links = extractCandidateLinks(html, 'https://www.example.com/');
    expect(links).toEqual([]);
  });

  it('allows subdomains of the same registered domain (operator booking subdomains are common)', () => {
    const html = `
      <a href="https://booking.example.com/services">Book a service</a>
      <a href="https://www.example.com/rates">Rates</a>
      <a href="https://m.example.com/pricing">Mobile pricing</a>
    `;
    const links = extractCandidateLinks(html, 'https://www.example.com/');
    expect(links).toContain('https://booking.example.com/services');
    expect(links).toContain('https://www.example.com/rates');
    expect(links).toContain('https://m.example.com/pricing');
  });

  it('deduplicates and ignores trailing slashes / hashes', () => {
    const html = `
      <a href="/services">A</a>
      <a href="/services/">A</a>
      <a href="/services#anchor">A</a>
    `;
    const links = extractCandidateLinks(html, 'https://www.example.com/');
    expect(links).toEqual(['https://www.example.com/services']);
  });
});

describe('scrapeWebsite (with injected fetch)', () => {
  function makeFetch(
    pages: Record<string, { status: number; html: string; contentType?: string }>,
  ): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      const page = pages[url];
      if (!page) {
        return new Response('not found', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response(page.html, {
        status: page.status,
        headers: { 'content-type': page.contentType ?? 'text/html; charset=utf-8' },
      });
    }) as typeof fetch;
  }

  it('fetches the start page and follows pricing-relevant links up to maxPages', async () => {
    const fakeFetch = makeFetch({
      'https://shop.example.com/': {
        status: 200,
        html: `<html><head><title>Shop</title></head><body>
          <a href="/pricing">Pricing</a>
          <a href="/services">Services</a>
          <a href="/about">About us</a>
        </body></html>`,
      },
      'https://shop.example.com/pricing': {
        status: 200,
        html: '<title>Pricing</title><p>Drain unclog: $150 flat</p>',
      },
      'https://shop.example.com/services': {
        status: 200,
        html: '<title>Services</title><p>Outdoor faucet replacement: $250+</p>',
      },
    });

    const result = await scrapeWebsite({
      startUrl: 'https://shop.example.com/',
      fetchImpl: fakeFetch,
    });

    expect(result.pages.map((p) => p.url)).toEqual([
      'https://shop.example.com/',
      'https://shop.example.com/pricing',
      'https://shop.example.com/services',
    ]);
    expect(result.pages[1]?.text).toContain('Drain unclog: $150 flat');
    expect(result.pages[2]?.text).toContain('Outdoor faucet replacement: $250+');
    expect(result.errors).toHaveLength(0);
  });

  it('records HTTP errors without aborting the rest of the crawl', async () => {
    const fakeFetch = makeFetch({
      'https://shop.example.com/': {
        status: 200,
        html: '<a href="/pricing">Pricing</a><a href="/rates">Rates</a>',
      },
      'https://shop.example.com/rates': {
        status: 200,
        html: 'rates content',
      },
      // /pricing returns 500 — should land in errors
      'https://shop.example.com/pricing': {
        status: 500,
        html: '<title>boom</title>',
      },
    });

    const result = await scrapeWebsite({
      startUrl: 'https://shop.example.com/',
      fetchImpl: fakeFetch,
    });

    expect(result.pages.map((p) => p.url)).toContain('https://shop.example.com/');
    expect(result.pages.map((p) => p.url)).toContain('https://shop.example.com/rates');
    expect(result.errors.map((e) => e.url)).toContain('https://shop.example.com/pricing');
  });

  it('refuses non-html content-type responses', async () => {
    const fakeFetch = (async () =>
      new Response('{"a":1}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const result = await scrapeWebsite({
      startUrl: 'https://shop.example.com/',
      fetchImpl: fakeFetch,
    });

    expect(result.pages).toHaveLength(0);
    expect(result.errors[0]?.error).toMatch(/non-html/);
  });

  it('caps page bytes at maxBytesPerPage', async () => {
    const huge = `<title>Big</title><p>${'x'.repeat(500_000)}</p>`;
    const fakeFetch = (async () =>
      new Response(huge, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })) as typeof fetch;

    const result = await scrapeWebsite({
      startUrl: 'https://shop.example.com/',
      fetchImpl: fakeFetch,
      maxBytesPerPage: 1000,
    });

    expect(result.pages).toHaveLength(1);
    // The text was truncated at 1KB before tag-stripping; result is well under the original 500KB.
    expect(result.pages[0]?.text.length).toBeLessThan(2000);
  });
});
