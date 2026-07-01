// SSRF-safe fetch wrapper tests (SEQ2). Deterministic: both the
// transport (fetchImpl) and the DNS resolver (resolveHost) are injected,
// so no real network or DNS is used.

import { describe, expect, it, vi } from 'vitest';
import {
  ResponseTooLargeError,
  SsrfBlockedError,
  pinnedLookup,
  readCappedBytes,
  readCappedText,
  ssrfSafeFetch,
} from '../../src/adapters/net/ssrf-safe-fetch.js';

const publicResolver = async () => ['93.184.216.34'];

describe('ssrfSafeFetch — host validation', () => {
  it('rejects a non-http(s) scheme without fetching', async () => {
    const fetchImpl = vi.fn();
    await expect(
      ssrfSafeFetch('file:///etc/passwd', {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        skipDnsGuard: true,
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects when the host resolves to a private address (no fetch)', async () => {
    const fetchImpl = vi.fn();
    await expect(
      ssrfSafeFetch('https://intranet.example.com/data', {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        resolveHost: async () => ['10.0.0.5'],
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a metadata IP literal host syntactically (no resolver needed)', async () => {
    const fetchImpl = vi.fn();
    await expect(
      ssrfSafeFetch('http://169.254.169.254/latest/meta-data/', {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        skipDnsGuard: true,
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('allows a public host and returns the response', async () => {
    const fetchImpl = (async () => new Response('hello', { status: 200 })) as typeof fetch;
    const res = await ssrfSafeFetch('https://example.com/', {
      fetchImpl,
      resolveHost: publicResolver,
    });
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe('hello');
  });
});

describe('pinnedLookup — DNS-rebinding / TOCTOU pinning (production path)', () => {
  // The production path (no injected fetchImpl) issues the request via
  // node:http(s) with this lookup pinned to the pre-validated addresses, so
  // the socket cannot connect to an IP other than the one net-guard cleared.
  // A rebinding resolver that later answers an internal IP is refused here.

  it('returns ONLY the pre-validated address (single form)', () => {
    const lookup = pinnedLookup(['93.184.216.34']);
    const seen: Array<{ err: unknown; address: unknown; family: unknown }> = [];
    lookup('example.com', { family: 0 }, (err, address, family) => {
      seen.push({ err, address, family });
    });
    expect(seen).toEqual([{ err: null, address: '93.184.216.34', family: 4 }]);
  });

  it('returns the pinned set for an all: true lookup', () => {
    const lookup = pinnedLookup(['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']);
    let result: unknown;
    lookup('example.com', { all: true }, (err, address) => {
      expect(err).toBeNull();
      result = address;
    });
    expect(result).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);
  });

  it('fails closed (SsrfBlockedError) when a pinned address is internal', () => {
    const lookup = pinnedLookup(['10.0.0.5']);
    let error: unknown;
    lookup('rebind.example.com', { all: false }, (err) => {
      error = err;
    });
    expect(error).toBeInstanceOf(SsrfBlockedError);
  });

  it('fails closed when there is no validated address to connect to', () => {
    const lookup = pinnedLookup([]);
    let error: unknown;
    lookup('unresolvable.example.com', { family: 0 }, (err) => {
      error = err;
    });
    expect(error).toBeInstanceOf(SsrfBlockedError);
  });
});

describe('ssrfSafeFetch — manual redirect re-validation', () => {
  it('rejects a redirect whose target is an internal host', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://example.com/') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      return new Response('should not reach', { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      ssrfSafeFetch('https://example.com/', { fetchImpl, resolveHost: publicResolver }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    // The internal target is never fetched — blocked on re-validation.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('follows a redirect to another safe host', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://example.com/') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://example.com/final' },
        });
      }
      return new Response('final page', { status: 200 });
    }) as typeof fetch;

    const res = await ssrfSafeFetch('https://example.com/', {
      fetchImpl,
      resolveHost: publicResolver,
    });
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe('final page');
  });

  it('rejects a redirect chain that exceeds the hop budget', async () => {
    let n = 0;
    const fetchImpl = (async () => {
      n += 1;
      return new Response(null, {
        status: 302,
        headers: { location: `https://example.com/hop${n}` },
      });
    }) as typeof fetch;

    await expect(
      ssrfSafeFetch('https://example.com/', {
        fetchImpl,
        resolveHost: publicResolver,
        maxRedirects: 3,
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });
});

describe('readCappedBytes / readCappedText', () => {
  it('throws ResponseTooLargeError when the body exceeds the cap', async () => {
    const body = new Uint8Array(10_000);
    const response = new Response(body, { status: 200 });
    await expect(readCappedBytes(response, 1_000)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it('truncates to the cap in truncate mode', async () => {
    const body = new Uint8Array(10_000).fill(0x61);
    const response = new Response(body, { status: 200 });
    const out = await readCappedBytes(response, 1_000, { onExceed: 'truncate' });
    expect(out.byteLength).toBe(1_000);
  });

  it('returns the whole body when it is under the cap', async () => {
    const response = new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    const out = await readCappedBytes(response, 1_000);
    expect(Array.from(out)).toEqual([1, 2, 3, 4]);
  });

  it('readCappedText truncates a large body to a string', async () => {
    const response = new Response('x'.repeat(5_000), { status: 200 });
    const text = await readCappedText(response, 1_000);
    expect(text.length).toBe(1_000);
  });
});
