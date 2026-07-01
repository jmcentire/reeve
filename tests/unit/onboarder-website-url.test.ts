// normalizeWebsiteUrl syntactic SSRF guard (SEQ2). Pure logic — no I/O.
// The onboarder records an operator-typed website URL that the
// pricing-bootstrap job later fetches; this guard drops obviously-unsafe
// targets (internal/metadata hosts, bare names) before they are persisted.

import { describe, expect, it } from 'vitest';
import { normalizeWebsiteUrl } from '../../src/agents/onboarder.js';

describe('normalizeWebsiteUrl — accepts public sites', () => {
  it('adds https:// to a bare domain and normalizes', () => {
    expect(normalizeWebsiteUrl('acme.example.com')).toBe('https://acme.example.com/');
  });

  it('keeps an explicit scheme and path', () => {
    expect(normalizeWebsiteUrl('https://acme.example.com')).toBe('https://acme.example.com/');
    expect(normalizeWebsiteUrl('http://acme.example.com/pricing')).toBe(
      'http://acme.example.com/pricing',
    );
  });
});

describe('normalizeWebsiteUrl — drops garbage', () => {
  it('returns null for empty / non-string / unparseable input', () => {
    expect(normalizeWebsiteUrl(null)).toBeNull();
    expect(normalizeWebsiteUrl(undefined)).toBeNull();
    expect(normalizeWebsiteUrl('')).toBeNull();
    expect(normalizeWebsiteUrl('   ')).toBeNull();
    expect(normalizeWebsiteUrl(42)).toBeNull();
    expect(normalizeWebsiteUrl('not a url')).toBeNull();
    expect(normalizeWebsiteUrl('intranet')).toBeNull(); // bare single-label name
  });
});

describe('normalizeWebsiteUrl — blocks SSRF targets', () => {
  it('rejects loopback / private / link-local / metadata hosts', () => {
    expect(normalizeWebsiteUrl('http://169.254.169.254/latest/meta-data/')).toBeNull();
    expect(normalizeWebsiteUrl('metadata.google.internal')).toBeNull();
    expect(normalizeWebsiteUrl('localhost')).toBeNull();
    expect(normalizeWebsiteUrl('http://localhost:8080')).toBeNull();
    expect(normalizeWebsiteUrl('127.0.0.1')).toBeNull();
    expect(normalizeWebsiteUrl('http://10.0.0.1')).toBeNull();
    expect(normalizeWebsiteUrl('192.168.1.1')).toBeNull();
    // Octal/decimal numeric forms normalize to 127.0.0.1 via the URL
    // parser and are then classified as loopback.
    expect(normalizeWebsiteUrl('http://0177.0.0.1')).toBeNull();
    expect(normalizeWebsiteUrl('http://2130706433')).toBeNull();
  });
});
