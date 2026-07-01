// HTTP client for Baton's adapter-control taint endpoint. This is separate
// from the Baton event transport: current Baton exposes GET /taint on each
// adapter control server, and that endpoint drains its in-memory buffer.

import { z } from 'zod';
import { BatonClientError, BatonNetworkError, BatonServerError } from './types.js';

const taintViolationSchema = z
  .object({
    fingerprint: z.string().min(1),
    category: z.string().min(1),
    seed_node: z.string().min(1),
    observed_node: z.string().min(1),
    observed_in: z.enum(['request', 'response']),
    allowed_nodes: z.array(z.string()),
    timestamp: z.string(),
    trace_id: z.string(),
    severity: z.string().min(1),
  })
  .passthrough();

const taintDrainSchema = z
  .object({
    violations: z.array(taintViolationSchema),
    count: z.number().int().nonnegative(),
  })
  .passthrough()
  .superRefine((value, ctx) => {
    if (value.count !== value.violations.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `count=${value.count} does not match violations.length=${value.violations.length}`,
      });
    }
  });

export type BatonTaintViolation = {
  readonly fingerprint: string;
  readonly category: string;
  readonly seedNode: string;
  readonly observedNode: string;
  readonly observedIn: 'request' | 'response';
  readonly allowedNodes: readonly string[];
  readonly timestamp: string;
  readonly traceId: string;
  readonly severity: string;
  readonly rawPayload: Record<string, unknown>;
};

export type BatonTaintDrain = {
  readonly sourceUrl: string;
  readonly reportedCount: number;
  readonly violations: readonly BatonTaintViolation[];
  readonly rawResponse: Record<string, unknown>;
};

export interface BatonTaintClient {
  readonly sourceUrl: string;
  drainTaintViolations(signal: AbortSignal): Promise<BatonTaintDrain>;
}

export type HttpBatonTaintClientConfig = {
  readonly baseUrl: string;
  readonly authToken?: string;
  readonly fetchImpl?: typeof fetch;
};

export class HttpBatonTaintClient implements BatonTaintClient {
  readonly sourceUrl: string;
  private readonly authToken: string | undefined;
  private readonly fetch: typeof fetch;

  constructor(config: HttpBatonTaintClientConfig) {
    this.sourceUrl = config.baseUrl.replace(/\/$/, '');
    this.authToken = config.authToken;
    this.fetch = config.fetchImpl ?? fetch;
  }

  async drainTaintViolations(signal: AbortSignal): Promise<BatonTaintDrain> {
    let response: Response;
    try {
      response = await this.fetch(`${this.sourceUrl}/taint`, {
        headers: {
          ...(this.authToken ? { authorization: `Bearer ${this.authToken}` } : {}),
        },
        signal,
      });
    } catch (err) {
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
    } catch {
      throw new BatonServerError(response.status, `non-JSON response body: ${body.slice(0, 200)}`);
    }

    const result = taintDrainSchema.safeParse(parsed);
    if (!result.success) {
      throw new BatonServerError(
        response.status,
        `malformed taint response: ${result.error.issues.map((issue) => issue.message).join('; ')}`,
      );
    }

    return {
      sourceUrl: this.sourceUrl,
      reportedCount: result.data.count,
      rawResponse: result.data,
      violations: result.data.violations.map((violation) => ({
        fingerprint: violation.fingerprint,
        category: violation.category,
        seedNode: violation.seed_node,
        observedNode: violation.observed_node,
        observedIn: violation.observed_in,
        allowedNodes: violation.allowed_nodes,
        timestamp: violation.timestamp,
        traceId: violation.trace_id,
        severity: violation.severity,
        rawPayload: violation,
      })),
    };
  }
}
