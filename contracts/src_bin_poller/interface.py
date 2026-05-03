# === Poller Entry Point (src_bin_poller) v1 ===
#  Dependencies: ../jobs/scheduler, ../observability/logger
# Standalone poller process entry point that runs independently from the web server. Boots the pg-boss-driven scheduler, registers SIGINT/SIGTERM handlers for graceful shutdown, and exits on startup failure.

# Module invariants:
#   - Process will exit on startup failure with code 1
#   - Process will exit on graceful shutdown with code 0
#   - SIGINT and SIGTERM signals trigger graceful shutdown
#   - Scheduler is started before signal handlers are registered

void = primitive  # No return value (TypeScript void/undefined)

async def main() -> Promise<void>:
    """
    Asynchronous entry point that starts the scheduler, logs startup, and registers signal handlers for graceful shutdown on SIGINT and SIGTERM

    Preconditions:
      - startScheduler is available and can be called
      - logger.info is available for logging
      - process signal handlers can be registered

    Postconditions:
      - Scheduler has been started via startScheduler()
      - Startup message 'poller running' has been logged
      - SIGINT handler is registered to call shutdown('SIGINT')
      - SIGTERM handler is registered to call shutdown('SIGTERM')
      - Function does not return (runs until process terminates)

    Errors:
      - startup_failure (Error): startScheduler() throws an error or any other error occurs during main()
          logged_via: logger.error with err object
          exit_code: 1

    Side effects: Calls startScheduler() which initializes pg-boss scheduler, Logs 'poller running' via logger.info, Registers process.on('SIGINT') handler, Registers process.on('SIGTERM') handler
    Idempotent: no
    """
    ...

async def shutdown(
    signal: string,
) -> Promise<void>:
    """
    Signal handler that logs the received signal, stops the scheduler gracefully, and exits the process with code 0

    Preconditions:
      - stopScheduler is available and can be called
      - logger.info is available for logging

    Postconditions:
      - Shutdown signal and signal name have been logged
      - stopScheduler() has been called to gracefully stop the scheduler
      - Process exits with code 0

    Side effects: Logs shutdown signal via logger.info with signal context, Calls stopScheduler() to stop the scheduler, Calls process.exit(0) to terminate the process
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['main', 'Error', 'shutdown']
