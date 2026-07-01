// HTTP client for the Apprentice service. Replaces the v0 placeholder
// where reeve called Anthropic directly; v0.5 routes every agent
// inference through apprentice so per-skill phase progression and
// correlation tracking happen mechanically.
//
// The transport is plain fetch + JSON over the apprentice TCP server
// described in `~/Code/apprentice/src/apprentice/cli/serve.py`. Auth is
// HMAC-signed per request (apprentice supports api-key, jwt, and hmac
// auth modes; reeve's deployment runs the server with `--auth hmac`,
// see `apprentice.conf.d/Dockerfile`).
//
// SIGNING CONTRACT — must match apprentice's SecurityConfig._check_hmac
// (~/Code/apprentice/src/apprentice/cli/serve.py) byte-for-byte:
//   X-Signature = HMAC-SHA256(secret, "${METHOD}\n${PATH}\n${BODY}")
//                 encoded as lowercase hex.
// where METHOD is the HTTP method, PATH is the request-line path (the
// URL's pathname + search), and BODY is the exact serialized request
// body ('' for a body-less GET). The secret is the shared string in
// APPRENTICE_REEVE_API_KEY, used verbatim as the HMAC key (NOT base64-
// decoded — the server signs with `self.hmac_secret.encode()`).
//
// The previous implementation sent a static `X-Api-Key` header, which
// the hmac-mode server ignores — every request 401'd with "Missing
// X-Signature header". This restores a signature the server accepts.
//
// REPLAY: the current server binds only method+path+body; it does NOT
// bind a timestamp or nonce, so these signatures give integrity +
// authenticity but not replay protection. Bounding replay requires a
// coordinated server change (add a signed X-Timestamp with a bounded
// skew window in serve.py) before the client can send one — sending an
// unsigned timestamp here would be security theatre. Tracked as a
// follow-up watch.
//
// Client is stateless — each method opens a fresh connection. The
// caller is responsible for retries on transient failures; this
// module only translates wire shapes into typed errors.
//
// Configuration via env:
//   APPRENTICE_REEVE_BASE_URL  - http://localhost:8088 (dev), https://apprentice.reeve.tools (prod)
//   APPRENTICE_REEVE_API_KEY   - shared secret for HMAC request signing
//
// The client is exposed through `getApprenticeClient()` which lazily
// constructs the singleton from env. Tests inject a `MemoryClient`
// (not in this file — see `memory.ts`).

import { createHmac } from 'node:crypto';
import { logger } from '../observability/logger.js';
import {
  ApprenticeError,
  type FeedbackRecord,
  type FeedbackResponse,
  type RunInput,
  type RunResult,
  type SkillName,
  type SkillStatus,
  type StatusReport,
} from './types.js';

export interface ApprenticeClient {
  run(input: RunInput): Promise<RunResult>;
  submitFeedback(feedback: FeedbackRecord): Promise<FeedbackResponse>;
  getStatus(): Promise<StatusReport>;
  getSkillStatus(skill: SkillName): Promise<SkillStatus | null>;
}

export interface ApprenticeClientArgs {
  readonly baseUrl: string;
  readonly hmacSecret?: string; // HMAC shared secret; absent in dev / memory mode
  readonly timeoutMs?: number;
}

// Inputs to the apprentice request signature. `body` is the exact
// serialized request body sent on the wire ('' for a body-less GET).
export interface ApprenticeSignatureInput {
  readonly secret: string;
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

// Produces the value of the `X-Signature` header the apprentice server
// verifies. This MUST stay byte-for-byte compatible with apprentice's
// `SecurityConfig._check_hmac` (~/Code/apprentice/src/apprentice/cli/
// serve.py):
//   HMAC-SHA256(secret, f"{method}\n{path}\n{body}").hexdigest()
// The server compares with `hmac.compare_digest`, so the hex must match
// exactly (lowercase). Kept as a pure, exported function so the wire
// contract can be asserted without standing up a live server.
export function signApprenticeRequest(input: ApprenticeSignatureInput): string {
  const message = `${input.method}\n${input.path}\n${input.body}`;
  return createHmac('sha256', input.secret).update(message, 'utf8').digest('hex');
}

class HttpApprenticeClient implements ApprenticeClient {
  readonly #baseUrl: string;
  readonly #hmacSecret: string | undefined;
  readonly #timeoutMs: number;

  constructor(args: ApprenticeClientArgs) {
    this.#baseUrl = args.baseUrl.replace(/\/+$/, '');
    this.#hmacSecret = args.hmacSecret;
    this.#timeoutMs = args.timeoutMs ?? 30_000;
  }

  async run(input: RunInput): Promise<RunResult> {
    const result = await this.#post<RunResult>('/v1/run', input);
    return result;
  }

  async submitFeedback(feedback: FeedbackRecord): Promise<FeedbackResponse> {
    return this.#post<FeedbackResponse>('/v1/feedback', feedback);
  }

  async getStatus(): Promise<StatusReport> {
    return this.#get<StatusReport>('/v1/status');
  }

  async getSkillStatus(skill: SkillName): Promise<SkillStatus | null> {
    const report = await this.getStatus();
    return report.tasks.find((t) => t.task_name === skill) ?? null;
  }

  async #get<T>(path: string): Promise<T> {
    return this.#fetch<T>('GET', path);
  }

  async #post<T>(path: string, body: unknown): Promise<T> {
    return this.#fetch<T>('POST', path, body);
  }

  async #fetch<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const url = `${this.#baseUrl}${path}`;
    // Serialize once so the bytes we sign are exactly the bytes we send;
    // any drift between the two would make the server reject the request.
    const serializedBody = body !== undefined ? JSON.stringify(body) : undefined;

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (serializedBody !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.#hmacSecret) {
      // Sign the request-line path (pathname + query) the server parses,
      // derived from the constructed URL so a base URL carrying a path
      // prefix still signs what the daemon actually receives.
      const parsed = new URL(url);
      headers['X-Signature'] = signApprenticeRequest({
        secret: this.#hmacSecret,
        method,
        path: parsed.pathname + parsed.search,
        body: serializedBody ?? '',
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        // Never follow a redirect on a credential-bearing request: the
        // X-Signature header (and the body it authenticates) would
        // otherwise be replayed to the redirect target (SSRF / signature
        // reuse). A 3xx from apprentice is a misconfiguration; surface it
        // as an error instead.
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ApprenticeError({
        message: `apprentice request failed: ${msg}`,
        status: 0,
        endpoint: path,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      logger.warn(
        { endpoint: path, status: response.status, body: text.slice(0, 200) },
        'apprentice non-2xx response',
      );
      throw new ApprenticeError({
        message: `apprentice ${path} returned ${response.status}: ${text.slice(0, 200)}`,
        status: response.status,
        endpoint: path,
      });
    }

    try {
      return (await response.json()) as T;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ApprenticeError({
        message: `apprentice ${path} returned non-JSON: ${msg}`,
        status: response.status,
        endpoint: path,
      });
    }
  }
}

let cached: ApprenticeClient | undefined;

// Configures the apprentice client from env. Memoized; safe to call
// repeatedly. If APPRENTICE_REEVE_BASE_URL is not set, returns a
// noop-shaped error client so tests + dev environments without
// apprentice running don't have to special-case the absence.
export function getApprenticeClient(): ApprenticeClient {
  if (cached) return cached;
  const baseUrl = process.env.APPRENTICE_REEVE_BASE_URL;
  if (!baseUrl) {
    cached = new UnconfiguredApprenticeClient();
    return cached;
  }
  const hmacSecret = process.env.APPRENTICE_REEVE_API_KEY;
  cached = new HttpApprenticeClient({
    baseUrl,
    ...(hmacSecret ? { hmacSecret } : {}),
  });
  return cached;
}

// Test-only override. The runtime calls getApprenticeClient(); tests
// can replace the singleton with a memory implementation.
export function __test_setApprenticeClient(client: ApprenticeClient): void {
  cached = client;
}

export function __test_resetApprenticeClient(): void {
  cached = undefined;
}

// When apprentice isn't configured, every call surfaces a typed error
// that callers can handle (typically by falling back to a direct
// Anthropic call). This keeps the path explicit instead of silently
// pretending apprentice is there.
class UnconfiguredApprenticeClient implements ApprenticeClient {
  async run(): Promise<never> {
    throw new ApprenticeError({
      message: 'APPRENTICE_REEVE_BASE_URL not configured',
      status: 0,
      endpoint: '/v1/run',
    });
  }
  async submitFeedback(): Promise<never> {
    throw new ApprenticeError({
      message: 'APPRENTICE_REEVE_BASE_URL not configured',
      status: 0,
      endpoint: '/v1/feedback',
    });
  }
  async getStatus(): Promise<never> {
    throw new ApprenticeError({
      message: 'APPRENTICE_REEVE_BASE_URL not configured',
      status: 0,
      endpoint: '/v1/status',
    });
  }
  async getSkillStatus(): Promise<null> {
    return null;
  }
}
