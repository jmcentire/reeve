# === Pricing Bootstrap Job Queue Integration (src_jobs_pricing-bootstrap-from-onboarding) v1 ===
#  Dependencies: pg-boss, ../agents/pricing-bootstrap.js, ../agents/runtime.js, ../domain/types.js, ../observability/logger.js, ../persistence/tenants.js
# Persistent job queue integration for pricing-bootstrap agent execution during tenant onboarding. Wraps the pricing-bootstrap agent as a pg-boss queued job with retry semantics, replacing the v0.5 fire-and-forget HTTP call. Provides enqueue helper for onboarder step 3 and worker handler for scheduler process. Jobs persist across server restarts, retry on transient failure (3 attempts with 60s exponential backoff), and expose visible job state for operations.

# Module invariants:
#   - PRICING_BOOTSTRAP_QUEUE = 'reeve.pricing-bootstrap-from-onboarding' (queue name constant)
#   - Retry configuration: retryLimit=3, retryDelay=60 seconds, retryBackoff=true (exponential)
#   - invoiceSamples always empty array in job context (onboarding step 3 has no invoice samples yet)
#   - Missing tenant is non-retryable: function returns silently without throwing
#   - All errors from runPricingBootstrap are retryable (pg-boss retries up to limit)

class PricingBootstrapJobData:
    """Job data payload for pricing bootstrap queue. Contains tenant identification, website URL to scrape, and optional correlation ID for request tracing."""
    tenantId: TenantId                       # required, Target tenant identifier
    websiteUrl: string                       # required, Website URL to scrape for pricing information
    correlationId: string | null             # required, Optional correlation ID for distributed tracing

PricingBootstrapEnqueue = primitive  # Function type signature for enqueuing pricing bootstrap jobs. Production uses pg-boss implementation; tests inject stubs.

class PricingBootstrapInput:
    """Input structure for runPricingBootstrap agent (defined in ../agents/pricing-bootstrap.js)"""
    tenantId: TenantId                       # required
    operatorBusinessName: string             # required, Tenant business name fetched from persistence layer
    websiteUrl: string                       # required
    invoiceSamples: array                    # required, Always empty array in this job context
    correlationId: string | null             # required

class RunPricingBootstrapJobArgs:
    """Arguments structure for runPricingBootstrapJob worker handler"""
    transport: AgentTransport                # required, Agent runtime transport layer for external API calls
    data: PricingBootstrapJobData            # required, Job data deserialized from queue

def makeBossEnqueue(
    boss: PgBoss,
) -> PricingBootstrapEnqueue:
    """
    Factory function that creates a PricingBootstrapEnqueue implementation backed by pg-boss. Returns async function that enqueues job to 'reeve.pricing-bootstrap-from-onboarding' queue with retry configuration (3 attempts, 60s delay, exponential backoff).

    Preconditions:
      - boss instance must be initialized and connected to database

    Postconditions:
      - Returns function that enqueues jobs with retryLimit=3, retryDelay=60s, retryBackoff=true

    Errors:
      - DatabaseConnectionError (Error): pg-boss database connection fails during boss.send
      - QueueSendError (Error): pg-boss.send fails due to constraint violation or database error

    Side effects: Returned function writes job row to pg-boss queue table when invoked
    Idempotent: no
    """
    ...

async def runPricingBootstrapJob(
    args: RunPricingBootstrapJobArgs,
) -> Promise<void>:
    """
    Worker handler invoked by pg-boss scheduler for each dequeued pricing-bootstrap job. Fetches tenant by ID, constructs PricingBootstrapInput with tenant name and empty invoiceSamples, delegates to runPricingBootstrap agent. Silently returns (non-retryable) if tenant deleted between enqueue and dequeue.

    Preconditions:
      - args.data.tenantId must reference existing tenant (or function returns silently)
      - args.transport must be initialized AgentTransport

    Postconditions:
      - If tenant exists: runPricingBootstrap completes, persisting propose_pricing_model action to tenant review queue
      - If tenant does not exist: logs warning and returns without retry

    Errors:
      - TenantFetchError (Error): getTenantById throws database error
          retryable: true
      - PricingBootstrapError (Error): runPricingBootstrap throws (network error, LLM API failure, scrape timeout, persistence failure)
          retryable: true
          retry_limit: 3

    Side effects: Reads tenant record from persistence layer via getTenantById, Logs warning if tenant not found, Invokes runPricingBootstrap which scrapes website, calls LLM API, persists pricing proposal
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['PricingBootstrapJobData', 'PricingBootstrapInput', 'RunPricingBootstrapJobArgs', 'makeBossEnqueue', 'Error', 'runPricingBootstrapJob']
