// Beta-interest form endpoint. The marketing site's
// reeve.tools/safety page POSTs here. We do two things:
//
//   1. Always: store a durable lead record in beta_interest
//      (regardless of whether the founder's tenant is configured).
//      Source of truth; we never lose a submission.
//
//   2. When REEVE_BETA_INTEREST_TENANT_ID is set: synthesize an
//      inbound email in the founder's tenant. The receptionist
//      drafts a reply; the founder reviews in their normal
//      morning queue and sends. The submitter receives reeve's
//      acknowledgment through reeve's outbound shipper. The whole
//      lead-handling flow runs through reeve's actual code paths.
//
// On success: 303-redirect to https://reeve.tools/beta-interest/thanks.
// On validation failure: 422 with a minimal HTML error page.
// Cross-origin form POST is browser-permitted ("simple request" /
// navigation); no CORS preflight needed because we only redirect.
//
// Rate limiting: in-memory counter keyed by IP, 5 submissions per
// hour. v0.6+ moves to a persistent rate limiter when adoption
// justifies the complexity.

import type { Context, Hono } from 'hono';
import { Hono as HonoCtor } from 'hono';
import type { TenantId } from '../../domain/types.js';
import { tenantId as toTenantId } from '../../domain/types.js';
import { logger } from '../../observability/logger.js';
import { appendBetaInterest, setIngestedMessage } from '../../persistence/beta-interest.js';
import {
  createConversation,
  findConversationByExternalThread,
} from '../../persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../../persistence/customer-emails.js';
import { insertInboundEmail } from '../../persistence/messages.js';

const THANKS_URL_PROD = 'https://reeve.tools/beta-interest/thanks';
// In dev/staging we redirect to a local Astro dev server when the
// referer matches; otherwise to the prod URL. The form's source
// field includes the page that submitted, which we use to choose.
const THANKS_URL_LOCAL = 'http://localhost:4321/beta-interest/thanks';
const THANKS_URL_STAGING = 'https://reeve-www.fly.dev/beta-interest/thanks';

// Matches the beta_interest.business_name DB CHECK (1..200). Without
// this cap an oversized value passes validation and only fails at the
// INSERT, surfacing as a 500 instead of a clean 4xx.
const MAX_BUSINESS_NAME_LEN = 200;
const MAX_NOTES_LEN = 5000;

// Per-IP submission rate limit. Defends against form spam without
// requiring a captcha. In-memory; resets on process restart.
interface RateLimitEntry {
  readonly windowStart: number;
  count: number;
}
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT_MAX_PER_WINDOW = 5;
const rateLimit = new Map<string, RateLimitEntry>();

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = rateLimit.get(ip);
  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimit.set(ip, { windowStart: now, count: 1 });
    return true;
  }
  if (entry.count >= RATE_LIMIT_MAX_PER_WINDOW) return false;
  entry.count += 1;
  return true;
}

export interface BetaInterestRoutesArgs {
  readonly betaTenantId?: string;
}

export function betaInterestRoutes(args: BetaInterestRoutesArgs = {}): Hono {
  const app = new HonoCtor();

  app.post('/beta-interest', async (c) => {
    const ip = readIp(c);
    if (!checkRateLimit(ip)) {
      return errorPage(c, 'Too many submissions from this address. Try again in an hour.', 429);
    }

    let form: Awaited<ReturnType<Context['req']['parseBody']>>;
    try {
      form = await c.req.parseBody();
    } catch {
      return errorPage(c, 'Could not parse the form submission.', 400);
    }

    const email = readField(form, 'email');
    const businessName = readField(form, 'business_name');
    const vertical = readField(form, 'vertical') || null;
    const notes = readField(form, 'notes') || null;
    const source = readField(form, 'source') || null;
    const userAgent = c.req.header('user-agent') ?? null;

    const errors: string[] = [];
    if (!email) errors.push('Email is required');
    else if (!isPlausibleEmail(email))
      errors.push('Email looks malformed; please check and resubmit');
    if (!businessName) errors.push('Business name is required');
    else if (businessName.length > MAX_BUSINESS_NAME_LEN)
      errors.push(`Business name is too long (${MAX_BUSINESS_NAME_LEN} char max)`);
    if (notes !== null && notes.length > MAX_NOTES_LEN)
      errors.push(`Notes are too long (${MAX_NOTES_LEN} char max)`);

    if (errors.length > 0) {
      return errorPage(c, errors.join('. '), 422);
    }

    let interestRecord: Awaited<ReturnType<typeof appendBetaInterest>>;
    try {
      interestRecord = await appendBetaInterest({
        email: email as string,
        businessName: businessName as string,
        vertical,
        notes,
        source,
        ipAddress: ip,
        userAgent,
      });
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'beta-interest: persistence failed',
      );
      return errorPage(
        c,
        'Something went wrong on our end. Try again, or email hello@reeve.tools.',
        500,
      );
    }

    // Eat-the-dog-food: synthesize the lead as an inbound email in
    // the founder's tenant. The receptionist drafts; founder reviews;
    // the submitter gets reeve's acknowledgment through the same
    // pipeline every customer message goes through. Best-effort —
    // if this fails, the lead is still durably captured above.
    if (args.betaTenantId) {
      try {
        await ingestAsInboundEmail({
          tenantId: toTenantId(args.betaTenantId),
          submitter: email as string,
          businessName: businessName as string,
          vertical,
          notes,
          interestId: interestRecord.id,
        });
      } catch (err) {
        logger.warn(
          {
            err: err instanceof Error ? err.message : String(err),
            interestId: interestRecord.id,
          },
          'beta-interest: ingestion as inbound email failed (lead still captured)',
        );
      }
    }

    logger.info(
      {
        interestId: interestRecord.id,
        email: redactEmail(interestRecord.email),
        ingested: args.betaTenantId !== undefined,
      },
      'beta-interest captured',
    );

    return c.redirect(thanksUrl(source), 303);
  });

  return app;
}

interface IngestArgs {
  readonly tenantId: TenantId;
  readonly submitter: string;
  readonly businessName: string;
  readonly vertical: string | null;
  readonly notes: string | null;
  readonly interestId: string;
}

async function ingestAsInboundEmail(args: IngestArgs): Promise<void> {
  const customer = await findOrCreateCustomerByEmail(args.tenantId, args.submitter);
  let conversation = await findConversationByExternalThread(
    args.tenantId,
    'beta-interest',
    args.submitter,
  );
  if (!conversation) {
    conversation = await createConversation(args.tenantId, {
      customerId: customer.customerId,
      externalThreadVendor: 'beta-interest',
      externalThreadId: args.submitter,
    });
  }
  const subject = `Beta interest: ${args.businessName}`;
  const body = [
    `New beta-interest submission from ${args.submitter}`,
    '',
    `Business: ${args.businessName}`,
    `Vertical: ${args.vertical ?? '(not provided)'}`,
    '',
    'Notes:',
    args.notes ?? '(none)',
    '',
    `(beta_interest id: ${args.interestId})`,
  ].join('\n');

  const inserted = await insertInboundEmail(args.tenantId, {
    conversationId: conversation.id,
    customerId: customer.customerId,
    externalId: `beta-interest-${args.interestId}`,
    externalVendor: 'beta-interest',
    subject,
    bodyText: body,
    bodyHtml: null,
    inReplyToExternalId: null,
    receivedAt: new Date(),
  });
  if (inserted) {
    await setIngestedMessage(args.interestId, inserted.id);
  }
}

function readIp(c: Context): string {
  // Fly + Cloudflare put the real IP in standard forwarded headers.
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return c.req.header('x-real-ip') ?? 'unknown';
}

function readField(
  form: Awaited<ReturnType<Context['req']['parseBody']>>,
  name: string,
): string | null {
  const v = form[name];
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isPlausibleEmail(s: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 320;
}

function redactEmail(s: string): string {
  const at = s.indexOf('@');
  if (at <= 0) return '<redacted>';
  return `${s[0]}***@${s.slice(at + 1)}`;
}

function thanksUrl(source: string | null): string {
  if (source?.includes('localhost')) return THANKS_URL_LOCAL;
  if (source?.includes('reeve-www.fly.dev')) return THANKS_URL_STAGING;
  return THANKS_URL_PROD;
}

function errorPage(c: Context, message: string, status: number): Response {
  // Minimal accessible HTML response. The marketing site can style
  // its own; this is the fallback when the form submission fails
  // before the redirect.
  const safe = message.replace(/[<>&"']/g, (m) => {
    const map: Record<string, string> = {
      '<': '&lt;',
      '>': '&gt;',
      '&': '&amp;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return map[m] ?? m;
  });
  const body = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Submission error · Reeve</title>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>
      body { font-family: Georgia, serif; max-width: 38rem; margin: 4rem auto; padding: 0 1.25rem; line-height: 1.55; color: #1a1814; background: #f5f1e8; }
      h1 { font-weight: 350; }
      a { color: #14392a; }
    </style>
  </head>
  <body>
    <h1>Submission couldn't be accepted</h1>
    <p>${safe}</p>
    <p><a href="https://reeve.tools/safety">Back to the form</a> or email <a href="mailto:hello@reeve.tools">hello@reeve.tools</a> if this keeps happening.</p>
  </body>
</html>`;
  return c.html(body, status as 400);
}
