# === Tenant Context Manager (src_persistence_tenant-context) v1 ===
#  Dependencies: pg, ../domain/types, ./pool
# Database transaction wrapper that enforces row-level security (RLS) by setting tenant context. Provides withTenant for normal multi-tenant queries (sets app.current_tenant_id session variable within a transaction) and withSystem for privileged system operations that bypass tenant scoping. All business-table queries flow through these helpers to ensure RLS policies are enforced correctly.

# Module invariants:
#   - Every withTenant call sets app.current_tenant_id exactly once per transaction using LOCAL scope
#   - withTenant always releases the client (via finally block)
#   - withSystem never sets tenant context
#   - withSystem always releases the client (via finally block)
#   - Tenant context is transaction-scoped (SET LOCAL ensures it doesn't leak between transactions)
#   - ROLLBACK failures are swallowed (catch returns undefined) to ensure release proceeds
#   - tenantId is parameterized in set_config query for defense-in-depth despite being application-supplied

class TenantQuery:
    """Generic function type that receives a PoolClient and returns a Promise of T. Used as the callback pattern for both withTenant and withSystem."""
    client: PoolClient                       # required, PostgreSQL client from the connection pool

TenantId = primitive  # UUID identifying a tenant. Application-supplied but parameterized in queries for defense-in-depth.

class PoolClient:
    """PostgreSQL client connection from pg library"""
    pass

class QueryResult:
    """PostgreSQL query result with generic row type"""
    pass

class QueryResultRow:
    """Default row type for PostgreSQL query results"""
    pass

async def withTenant(
    tenantId: TenantId,
    fn: TenantQuery<T>,
) -> Promise<T>:
    """
    Executes a database operation within a transaction scoped to a specific tenant. Sets app.current_tenant_id session variable using set_config (LOCAL to transaction) before executing the provided function. Commits on success, rolls back on error. Always releases the client. This is the primary path for all multi-tenant business queries.

    Preconditions:
      - Pool must be initialized (getPool() must return valid pool)
      - tenantId must be a valid UUID (enforced by type system)
      - Database must support set_config with app.current_tenant_id parameter

    Postconditions:
      - Transaction is committed if fn succeeds
      - Transaction is rolled back if fn throws
      - app.current_tenant_id is set to tenantId for duration of transaction
      - Client is released back to pool regardless of success or failure
      - Session-local setting is bounded to transaction (LOCAL=true in set_config)

    Errors:
      - pool_connection_error (Error): pool.connect() fails
          source: pg pool
      - begin_transaction_error (Error): BEGIN query fails
          source: pg client
      - set_config_error (Error): set_config query fails (invalid tenantId format or database error)
          source: pg client
      - function_execution_error (Error): fn(client) throws any error
          source: user_function
          note: triggers rollback
      - commit_error (Error): COMMIT query fails
          source: pg client

    Side effects: Acquires database connection from pool, Begins database transaction, Sets session variable app.current_tenant_id, Commits or rolls back transaction, Releases database connection
    Idempotent: no
    """
    ...

async def withSystem(
    fn: TenantQuery<T>,
) -> Promise<T>:
    """
    Executes a database operation in system mode WITHOUT setting tenant context. Used for privileged operations like migrations and pre-authentication flows. Does NOT begin a transaction or set app.current_tenant_id. RLS-protected queries will fail unless they use SECURITY DEFINER functions or operate on non-RLS tables.

    Preconditions:
      - Pool must be initialized (getPool() must return valid pool)
      - Caller must have authorization for system-level operations
      - Operations must not require tenant context (or use SECURITY DEFINER functions)

    Postconditions:
      - No transaction is created
      - No tenant context is set (app.current_tenant_id remains unset)
      - Client is released back to pool regardless of success or failure

    Errors:
      - pool_connection_error (Error): pool.connect() fails
          source: pg pool
      - function_execution_error (Error): fn(client) throws any error (including RLS policy violations)
          source: user_function
          note: no automatic rollback

    Side effects: Acquires database connection from pool, Releases database connection
    Idempotent: no
    """
    ...

async def tenantQuery(
    tenantId: TenantId,
    text: string,
    values: readonly unknown[] = None,
) -> Promise<QueryResult<R>>:
    """
    Convenience wrapper for executing a single parameterized SQL query within tenant context. Internally uses withTenant to set up the transaction and tenant scope. Returns the raw QueryResult from pg.

    Preconditions:
      - tenantId must be a valid UUID
      - text must be valid SQL
      - values length must match number of placeholders in text (if provided)
      - Pool must be initialized

    Postconditions:
      - Query is executed within a transaction with tenant context set
      - Transaction is committed if query succeeds
      - Transaction is rolled back if query fails
      - Returns pg QueryResult with rows of type R

    Errors:
      - withTenant_errors (Error): Any error from withTenant (pool, transaction, set_config)
          source: withTenant
      - query_execution_error (Error): SQL query fails (syntax error, constraint violation, RLS policy denial, etc.)
          source: pg client.query

    Side effects: Delegates to withTenant (inherits all its side effects), Executes SQL query against database
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['TenantQuery', 'PoolClient', 'QueryResult', 'QueryResultRow', 'withTenant', 'Error', 'withSystem', 'tenantQuery']
