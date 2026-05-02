// Pure geo helpers. Shared by the routing kernel (which scores
// distance-from-site) and the Scheduler agent (which estimates drive
// times between back-to-back appointments).
//
// v0.5 uses haversine + a constant average speed for drive-time
// estimates. Real-world routing would consult a Distance Matrix API,
// but: (a) v0.5 has at most 1-3 technicians per tenant and small
// route graphs, (b) the agent surfaces its estimate to the operator
// for review, so an off-by-15-minutes guess is a Phase 1 review-queue
// observation, not a Phase 3 silent failure. Watch item: real
// Distance Matrix integration when route-optimization quality matters.

const EARTH_MILES = 3958.7613;

// Great-circle distance in statute miles between two lat/lng points.
// Decimal degrees, latitude in [-90, 90], longitude in [-180, 180].
export function haversineMiles(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_MILES * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Conservative urban-average drive speed used to convert haversine
// miles into a minutes estimate. 25 mph trades short-haul (slower:
// stoplights, side streets) against medium-haul (faster: arterials).
// The agent's prompt explicitly tells it this is approximate.
const AVG_DRIVE_MPH = 25;

// Returns drive time in minutes between two lat/lng points. Crude but
// useful for "is this two-stop route plausible?" judgments. Rounded
// to whole minutes — sub-minute precision is meaningless given the
// underlying speed assumption.
export function estimateDriveMinutes(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const miles = haversineMiles(lat1, lng1, lat2, lng2);
  return Math.round((miles / AVG_DRIVE_MPH) * 60);
}
