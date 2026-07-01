// Pure SSRF address-classifier tests (SEQ2/SEQ8). No I/O.

import { describe, expect, it } from 'vitest';
import {
  classifyAddress,
  firstBlockedAddress,
  isBlockedAddress,
  isBlockedHostname,
  isPubliclyRoutableHostname,
} from '../../src/domain/net-guard.js';

describe('classifyAddress — IPv4', () => {
  it('classifies loopback / private / link-local / CGNAT / unspecified / reserved', () => {
    expect(classifyAddress('127.0.0.1')).toBe('loopback');
    expect(classifyAddress('127.255.255.254')).toBe('loopback');
    expect(classifyAddress('10.0.0.1')).toBe('private');
    expect(classifyAddress('172.16.5.4')).toBe('private');
    expect(classifyAddress('172.31.255.255')).toBe('private');
    expect(classifyAddress('192.168.1.1')).toBe('private');
    expect(classifyAddress('169.254.0.1')).toBe('link-local');
    expect(classifyAddress('169.254.169.254')).toBe('link-local'); // cloud metadata
    expect(classifyAddress('100.64.0.1')).toBe('cgnat');
    expect(classifyAddress('100.127.255.255')).toBe('cgnat');
    expect(classifyAddress('0.0.0.0')).toBe('unspecified');
    expect(classifyAddress('255.255.255.255')).toBe('reserved');
    expect(classifyAddress('240.0.0.1')).toBe('reserved');
  });

  it('classifies public IPv4 addresses as public', () => {
    expect(classifyAddress('8.8.8.8')).toBe('public');
    expect(classifyAddress('93.184.216.34')).toBe('public');
    // Boundary hosts just outside the private ranges are public.
    expect(classifyAddress('172.15.255.255')).toBe('public');
    expect(classifyAddress('172.32.0.0')).toBe('public');
    expect(classifyAddress('100.63.255.255')).toBe('public');
    expect(classifyAddress('100.128.0.0')).toBe('public');
    expect(classifyAddress('11.0.0.1')).toBe('public');
  });
});

describe('classifyAddress — IPv6', () => {
  it('classifies loopback / unspecified / unique-local / link-local', () => {
    expect(classifyAddress('::1')).toBe('loopback');
    expect(classifyAddress('::')).toBe('unspecified');
    expect(classifyAddress('fc00::1')).toBe('unique-local');
    expect(classifyAddress('fd12:3456:789a::1')).toBe('unique-local');
    expect(classifyAddress('fe80::1')).toBe('link-local');
    expect(classifyAddress('febf::1')).toBe('link-local');
  });

  it('classifies IPv4-mapped IPv6 by the embedded IPv4 address', () => {
    expect(classifyAddress('::ffff:127.0.0.1')).toBe('loopback');
    expect(classifyAddress('::ffff:169.254.169.254')).toBe('link-local');
    expect(classifyAddress('::ffff:10.0.0.1')).toBe('private');
    expect(classifyAddress('::ffff:8.8.8.8')).toBe('public');
  });

  it('blocks embedded-IPv4 forms (IPv4-compatible / NAT64 / 6to4) with an internal v4', () => {
    // 169.254.169.254 (cloud metadata) embedded in the low 32 bits.
    expect(classifyAddress('64:ff9b::a9fe:a9fe')).toBe('link-local'); // NAT64
    expect(classifyAddress('::a9fe:a9fe')).toBe('link-local'); // IPv4-compatible
    expect(isBlockedAddress('64:ff9b::a9fe:a9fe')).toBe(true);
    expect(isBlockedAddress('::a9fe:a9fe')).toBe(true);
    // 6to4 (2002::/16) wrapping a private v4 (192.168.1.1) is blocked.
    expect(classifyAddress('2002:c0a8:0101::')).toBe('private');
    expect(isBlockedAddress('2002:c0a8:0101::')).toBe(true);
  });

  it('leaves embedded-IPv4 forms public when the wrapped v4 is public', () => {
    expect(classifyAddress('64:ff9b::808:808')).toBe('public'); // NAT64 → 8.8.8.8
    expect(classifyAddress('2002:0808:0808::')).toBe('public'); // 6to4 → 8.8.8.8
  });

  it('classifies public IPv6 as public', () => {
    expect(classifyAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe('public');
  });

  it('returns null for non-IP hostnames', () => {
    expect(classifyAddress('example.com')).toBeNull();
    expect(classifyAddress('metadata')).toBeNull();
    expect(classifyAddress('')).toBeNull();
  });
});

describe('isBlockedAddress / firstBlockedAddress', () => {
  it('flags any internal address in a resolved set', () => {
    expect(isBlockedAddress('169.254.169.254')).toBe(true);
    expect(isBlockedAddress('8.8.8.8')).toBe(false);

    // A hostname resolving to one public + one internal IP is blocked.
    const blocked = firstBlockedAddress(['93.184.216.34', '10.0.0.5']);
    expect(blocked).not.toBeNull();
    expect(blocked?.address).toBe('10.0.0.5');
    expect(blocked?.category).toBe('private');

    expect(firstBlockedAddress(['93.184.216.34', '1.1.1.1'])).toBeNull();
    expect(firstBlockedAddress([])).toBeNull();
  });
});

describe('isBlockedHostname', () => {
  it('blocks known-internal names and internal IP literals', () => {
    expect(isBlockedHostname('localhost')).toBe(true);
    expect(isBlockedHostname('foo.localhost')).toBe(true);
    expect(isBlockedHostname('printer.local')).toBe(true);
    expect(isBlockedHostname('db.internal')).toBe(true);
    expect(isBlockedHostname('metadata.google.internal')).toBe(true);
    expect(isBlockedHostname('169.254.169.254')).toBe(true);
    expect(isBlockedHostname('127.0.0.1')).toBe(true);
    expect(isBlockedHostname('[::1]')).toBe(true);
    expect(isBlockedHostname('10.0.0.1')).toBe(true);
    expect(isBlockedHostname('')).toBe(true);
  });

  it('strips a trailing FQDN dot so it cannot evade the name checks', () => {
    // WHATWG preserves the trailing dot; without stripping these would
    // fall through to "public". pluginFetch (egress.ts) has no DNS backstop,
    // so this is its sole internal-address defense.
    expect(isBlockedHostname('localhost.')).toBe(true);
    expect(isBlockedHostname('metadata.google.internal.')).toBe(true);
    expect(isBlockedHostname('printer.local.')).toBe(true);
  });

  it('allows ordinary public hostnames and public IP literals', () => {
    expect(isBlockedHostname('example.com')).toBe(false);
    expect(isBlockedHostname('api.allowed.example')).toBe(false);
    expect(isBlockedHostname('8.8.8.8')).toBe(false);
    // Bare single-label names are NOT blocked at the fetch layer — DNS
    // resolution decides — only obviously-internal names are.
    expect(isBlockedHostname('x')).toBe(false);
  });
});

describe('isPubliclyRoutableHostname (onboarder syntactic guard)', () => {
  it('accepts public domains and public IP literals', () => {
    expect(isPubliclyRoutableHostname('acme.example.com')).toBe(true);
    expect(isPubliclyRoutableHostname('example.co.uk')).toBe(true);
    expect(isPubliclyRoutableHostname('8.8.8.8')).toBe(true);
  });

  it('rejects internal targets, bare names, and blocked IP literals', () => {
    expect(isPubliclyRoutableHostname('localhost')).toBe(false);
    expect(isPubliclyRoutableHostname('metadata.google.internal')).toBe(false);
    expect(isPubliclyRoutableHostname('169.254.169.254')).toBe(false);
    expect(isPubliclyRoutableHostname('127.0.0.1')).toBe(false);
    expect(isPubliclyRoutableHostname('10.0.0.1')).toBe(false);
    expect(isPubliclyRoutableHostname('192.168.0.1')).toBe(false);
    expect(isPubliclyRoutableHostname('intranet')).toBe(false); // no dot
    expect(isPubliclyRoutableHostname('')).toBe(false);
  });

  it('rejects internal names carrying a trailing FQDN dot', () => {
    expect(isPubliclyRoutableHostname('metadata.google.internal.')).toBe(false);
    expect(isPubliclyRoutableHostname('localhost.')).toBe(false);
  });
});
