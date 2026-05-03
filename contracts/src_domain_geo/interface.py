# === Geo Distance and Drive Time Calculator (src_domain_geo) v1 ===
# Pure geo helpers providing haversine great-circle distance calculation and crude drive-time estimation. Shared by routing kernel (distance-from-site scoring) and Scheduler agent (drive time between back-to-back appointments). Uses haversine + constant 25 mph average speed for Phase 1; no Distance Matrix API integration yet.

# Module invariants:
#   - EARTH_MILES = 3958.7613 (Earth radius in statute miles)
#   - AVG_DRIVE_MPH = 25 (conservative urban-average drive speed)
#   - toRad conversion factor = Math.PI / 180
#   - Distance calculations are pure functions with no state
#   - All calculations use statute miles as distance unit
#   - Drive time estimation trades accuracy for simplicity in Phase 1

def haversineMiles(
    lat1: number,
    lng1: number,
    lat2: number,
    lng2: number,
) -> number:
    """
    Calculates great-circle distance in statute miles between two lat/lng points using the haversine formula. Decimal degrees format: latitude in [-90, 90], longitude in [-180, 180].

    Preconditions:
      - lat1 and lat2 should be in range [-90, 90]
      - lng1 and lng2 should be in range [-180, 180]
      - All inputs should be valid numbers

    Postconditions:
      - Returns non-negative distance in statute miles
      - Distance between identical points is 0
      - Result is based on Earth radius of 3958.7613 miles

    Side effects: none
    Idempotent: yes
    """
    ...

def estimateDriveMinutes(
    lat1: number,
    lng1: number,
    lat2: number,
    lng2: number,
) -> number:
    """
    Returns drive time in minutes between two lat/lng points. Crude approximation using haversine distance + constant 25 mph average speed. Rounded to whole minutes. Useful for 'is this two-stop route plausible?' judgments. Agent prompt explicitly notes this is approximate.

    Preconditions:
      - lat1 and lat2 should be in range [-90, 90]
      - lng1 and lng2 should be in range [-180, 180]
      - All inputs should be valid numbers

    Postconditions:
      - Returns whole number of minutes (rounded)
      - Drive time >= 0
      - Result assumes urban-average speed of 25 mph
      - Sub-minute precision is intentionally discarded

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['haversineMiles', 'estimateDriveMinutes']
