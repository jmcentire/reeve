// HTTP-backed BatonClient. Production wiring. POSTs to BATON_CONTROL_URL.
// fetch is signal-respecting (per containment-capability-matrix row C);
// aegis (slice 2) wraps the call site to enforce the budget.

import {
  type BatonClient,
  BatonClientError,
  type BatonEmitResult,
  type BatonEvent,
  BatonNetworkError,
  BatonServerError,
} from './types.js';

export type HttpBatonClientConfig = {
  readonly baseUrl: string; // e.g., 'https://baton.internal'
  readonly authToken?: string; // bearer token for /v1/events
  // Optional fetch override for tests that want HTTP-level interception.
  readonly fetchImpl?: typeof fetch;
};

export class HttpBatonClient implements BatonClient {
  private readonly fetch: typeof fetch;
  private readonly baseUrl: string;
  private readonly authToken: string | undefined;

  constructor(config: HttpBatonClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    this.authToken = config.authToken;
    this.fetch = config.fetchImpl ?? fetch;
  }

  async emit(event: BatonEvent, signal: AbortSignal): Promise<BatonEmitResult> {
    let response: Response;
    try {
      response = await this.fetch(`${this.baseUrl}/v1/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.authToken ? { authorization: `Bearer ${this.authToken}` } : {}),
        },
        body: JSON.stringify(event),
        signal,
      });
    } catch (err) {
      // fetch throws on network failure (DNS, refused, abort). AbortError
      // propagates with name='AbortError' so aegis observes the budget;
      // network errors get wrapped so callers can pattern-match.
      if (err instanceof Error && err.name === 'AbortError') throw err;
      throw new BatonNetworkError(
        err instanceof Error ? err.message : String(err),
        err instanceof Error ? err : undefined,
      );
    }

    const body = await response.text();
    if (response.status >= 500) throw new BatonServerError(response.status, body);
    if (response.status >= 400) throw new BatonClientError(response.status, body);

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch (_err) {
      throw new BatonServerError(response.status, `non-JSON response body: ${body.slice(0, 200)}`);
    }

    const obj = parsed as { accepted?: unknown; duplicate?: unknown };
    if (typeof obj.accepted !== 'boolean' || typeof obj.duplicate !== 'boolean') {
      throw new BatonServerError(response.status, `malformed response: ${body.slice(0, 200)}`);
    }
    return { accepted: obj.accepted, duplicate: obj.duplicate };
  }
}
