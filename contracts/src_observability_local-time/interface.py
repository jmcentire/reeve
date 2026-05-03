# === Local Time Utilities (src_observability_local-time) v1 ===
#  Dependencies: Intl.DateTimeFormat
# IANA timezone helpers for converting timestamps to local clock components (date, hour, minute) in a tenant's timezone. Built on Intl.DateTimeFormat to handle DST transitions via the platform's timezone database.

# Module invariants:
#   - Uses 'en-CA' locale for consistent YYYY-MM-DD date formatting
#   - Always uses 24-hour time format (hour12: false)
#   - Hour 24 is always normalized to 0 for midnight handling
#   - Non-finite parsed numbers default to 0
#   - LocalClock.hour is always in range [0, 23]
#   - LocalClock.minute is always in range [0, 59]

class LocalClock:
    """Local clock components for a specific timezone"""
    localDate: string                        # required, YYYY-MM-DD formatted date in the given timezone
    hour: number                             # required, range(0 <= value <= 23), Hour component (0-23)
    minute: number                           # required, range(0 <= value <= 59), Minute component (0-59)

Date = primitive  # JavaScript Date object

class Intl.DateTimeFormatPartTypes(Enum):
    """Valid part types from Intl.DateTimeFormat"""
    year = "year"
    month = "month"
    day = "day"
    hour = "hour"
    minute = "minute"
    second = "second"
    timeZoneName = "timeZoneName"

def localClockIn(
    date: Date,
    timeZone: string,
) -> LocalClock:
    """
    Converts a Date to local clock components (date, hour, minute) in the specified IANA timezone. Uses Intl.DateTimeFormat to handle DST transitions. Pass a stable date for deterministic behavior in tests.

    Preconditions:
      - date must be a valid Date object
      - timeZone must be a valid IANA timezone identifier recognized by Intl.DateTimeFormat

    Postconditions:
      - Returns LocalClock with localDate in YYYY-MM-DD format
      - hour is normalized to 0-23 range (hour 24 becomes 0)
      - minute defaults to 0 if parsing fails
      - hour defaults to 0 if parsing fails

    Errors:
      - InvalidTimeZone (RangeError): timeZone is not a valid IANA timezone identifier
          source: Intl.DateTimeFormat constructor
      - InvalidDate (TypeError or invalid output): date is an invalid Date object (e.g., new Date('invalid'))
          source: formatToParts may produce unexpected results

    Side effects: none
    Idempotent: yes
    """
    ...

def get(
    type: Intl.DateTimeFormatPartTypes,
) -> string:
    """
    Internal helper function that extracts a specific part type from Intl.DateTimeFormat parts array. Returns empty string if the part type is not found.

    Preconditions:
      - type must be a valid DateTimeFormatPartTypes value
      - Must be called within localClockIn scope where 'parts' array is defined

    Postconditions:
      - Returns the value of the matching part if found
      - Returns empty string if no matching part is found

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['LocalClock', 'localClockIn', 'RangeError', 'TypeError or invalid output', 'get']
