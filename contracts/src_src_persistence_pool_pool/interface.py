# === Postgres Connection Pool (src_src_persistence_pool_pool) v1 ===
#  Dependencies: pg, ../config/env.js, ../observability/logger.js
# Provides a singleton PostgreSQL connection pool for the application. Manages pool lifecycle (lazy initialization, error handling, and graceful shutdown). Re-exports commonly used pg types for convenience.

# Module invariants:
#   - At most one pg.Pool instance exists at any time (singleton pattern)
#   - Pool configuration is constant: max=10, idleTimeoutMillis=30000, connectionTimeoutMillis=5000
#   - Pool always has an error handler registered that logs to logger.error
#   - After closePool() completes successfully, pool === undefined

class pg.Pool:
    """PostgreSQL connection pool from pg library (re-exported)"""
    pass

class PoolClient:
    """PostgreSQL client connection from pg library (re-exported for convenience)"""
    pass

class QueryResult:
    """Query result type from pg library (re-exported for convenience)"""
    pass

def getPool() -> pg.Pool:
    """
    Returns the singleton pg.Pool instance, lazily initializing it on first call with connection settings from environment. Registers an error handler that logs pool errors. Subsequent calls return the cached instance.

    Preconditions:
      - env.DATABASE_URL must be set (loaded via loadEnv())

    Postconditions:
      - Returns a pg.Pool instance
      - Pool is configured with max=10, idleTimeoutMillis=30000, connectionTimeoutMillis=5000
      - Pool has an 'error' event listener that logs errors via logger.error
      - Module-level pool variable is set to the returned instance

    Errors:
      - DatabaseURLMissing (Error): env.DATABASE_URL is undefined or invalid
          source: pg.Pool constructor
      - PoolCreationFailure (Error): pg.Pool constructor fails (invalid connection string, etc.)
          source: pg library

    Side effects: Creates a new pg.Pool on first invocation, Registers an error event handler on the pool, Mutates module-level pool variable
    Idempotent: yes
    """
    ...

async def closePool() -> Promise<void>:
    """
    Gracefully closes the connection pool if it exists, awaiting all connections to close, then resets the singleton to undefined. Safe to call multiple times or when pool is not initialized.

    Postconditions:
      - If pool was defined: pool.end() is called and awaited
      - Module-level pool variable is set to undefined
      - All active connections in the pool are closed

    Errors:
      - PoolEndFailure (Error): pool.end() throws an error during shutdown
          source: pg.Pool.end()

    Side effects: Closes database connections, Mutates module-level pool variable to undefined
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['PoolClient', 'QueryResult', 'getPool', 'Error', 'closePool']
