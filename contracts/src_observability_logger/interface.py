# === Observability Logger (src_observability_logger) v1 ===
#  Dependencies: pino, src.config.env, src.observability.pii_fields
# Structured logging module using Pino with PII redaction, environment-aware configuration, and correlation ID support. Provides a base logger instance and a factory function to create child loggers with correlation metadata for request tracing.

# Module invariants:
#   - baseLogger is initialized once at module load time with environment configuration
#   - All loggers (base and child) redact paths from PINO_REDACT_PATHS array
#   - All loggers include service='reeve' and env=NODE_ENV in base context
#   - PII redaction uses '[REDACTED]' as censor string
#   - Development mode enables pino-pretty transport with colorized output
#   - Production mode uses standard JSON logging without pretty printing
#   - ISO timestamp format is used for all log entries

class Logger:
    """Pino logger instance type alias. Provides structured logging methods (info, error, warn, debug, trace, fatal) with automatic redaction and formatting."""
    pass

def withCorrelation(
    correlationId: string,
    tenantId: string | undefined = None,
) -> Logger:
    """
    Creates a child logger instance bound to a specific correlation ID and optional tenant ID. The child logger inherits all base logger configuration and automatically includes correlation metadata in all log entries.

    Preconditions:
      - correlationId must be a valid string (non-null)
      - baseLogger must be initialized (module-level initialization)

    Postconditions:
      - Returns a child logger instance with correlation_id field set
      - If tenantId provided, returned logger includes tenant_id field
      - Child logger inherits all redaction rules from baseLogger
      - Child logger maintains reference to baseLogger configuration

    Side effects: Creates new logger instance in memory
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['Logger', 'withCorrelation']
