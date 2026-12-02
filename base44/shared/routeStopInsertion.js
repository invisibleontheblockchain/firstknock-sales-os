// Adding a door the rep found in the field to a route they are walking.
//
// Field request (Flotilla, Nov 2026): a rep knocks a house next to one on
// their route, sets a lead, and wants that house on the route itself. These
// helpers are pure so the app and the addStopToRoute backend agree on where
// the door lands and what counts as "already on the route".

const EARTH_RADIUS_MILES = 3958.8;

function toRadians(value) {
  return (value * Math.PI) / 180;
}

const blank = (value) => value === null || value === undefined || value === '';

// Same rule route loading uses (getRoutePropertiesByHashes): a missing value
// is not latitude 0, and "null island" is not a house.
export function hasRoutePoint(point) {
  if (blank(point?.lat) || blank(point?.lng)) return false;
  const lat = Number(point.lat);
  const lng = Number(point.lng);
  return Number.isFinite(lat) && Number.isFinite(lng)
    && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
    && !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001);
}

export function milesBetween(a, b) {
  const dLat = toRadians(Number(b.lat) - Number(a.lat));
  const dLng = toRadians(Number(b.lng) - Number(a.lng));
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(toRadians(Number(a.lat))) * Math.cos(toRadians(Number(b.lat))) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Every hash a property can be stored under on a route. */
export function propertyRouteAliases(property) {
  return [property?.address_hash, property?.legacy_hash]
    .filter((value) => value !== undefined && value !== null && String(value).trim() !== '')
    .map((value) => String(value));
}

export function isPropertyOnRoute(propertyHashes, property) {
  const onRoute = new Set((propertyHashes || []).map(String));
  return propertyRouteAliases(property).some((alias) => onRoute.has(alias));
}

/**
 * The stop the new door should follow, chosen by the smallest added walking
 * distance (straight line) over every gap in the current order, including
 * before the first stop and after the last. Returns:
 *   { afterHash: string, addedMiles }  -> insert right after that stop
 *   { afterHash: null, addedMiles }    -> insert at the start of the route
 *   null                               -> no usable coordinates; append at the end
 * addedMiles is how much longer the walk gets, for the route's distance.
 */
export function chooseInsertionPoint(orderedStops, newPoint, hashOf = (stop) => stop?.address_hash) {
  if (!hasRoutePoint(newPoint)) return null;
  const stops = (orderedStops || [])
    .map((stop) => ({ stop, hash: hashOf(stop) }))
    .filter(({ stop, hash }) => hash && hasRoutePoint(stop));
  if (stops.length === 0) return null;

  let best = { cost: milesBetween(newPoint, stops[0].stop), afterHash: null };
  for (let index = 0; index < stops.length; index += 1) {
    const current = stops[index].stop;
    const next = stops[index + 1]?.stop;
    const cost = next
      ? milesBetween(current, newPoint) + milesBetween(newPoint, next) - milesBetween(current, next)
      : milesBetween(current, newPoint);
    if (cost < best.cost) best = { cost, afterHash: String(stops[index].hash) };
  }
  return { afterHash: best.afterHash, addedMiles: best.cost };
}

/**
 * The route's new hash list. A door already on the route is never added twice,
 * and an after-stop that has since left the route (another device changed it)
 * falls back to the end instead of failing the rep's tap.
 */
export function insertHashIntoRoute(propertyHashes, newHash, placement) {
  const hashes = (propertyHashes || []).map(String);
  const hash = String(newHash || '').trim();
  if (!hash) throw new Error('A door hash is required.');
  if (hashes.includes(hash)) return { hashes, added: false, position: hashes.indexOf(hash) };

  let insertAt = hashes.length;
  if (placement && placement.afterHash === null) {
    insertAt = 0;
  } else if (placement?.afterHash) {
    const afterIndex = hashes.indexOf(String(placement.afterHash));
    if (afterIndex >= 0) insertAt = afterIndex + 1;
  }
  const next = [...hashes.slice(0, insertAt), hash, ...hashes.slice(insertAt)];
  return { hashes: next, added: true, position: insertAt };
}

// A detour longer than this is not a neighbor; the estimate is left alone.
const MAX_ADDED_MILES = 50;

/**
 * The SavedRoute write for one added door. As with removing a stop, the saved
 * road path and its verification describe the old stop list, so they are
 * cleared rather than left claiming a route that no longer exists. The
 * distance grows by the straight-line detour when the app could measure it.
 */
export function buildRouteStopAdditionUpdate(route, hashes, { addedMiles } = {}) {
  const metrics = { ...(route?.metrics || {}), house_count: hashes.length };
  const currentMiles = Number(metrics.distance);
  const detourMiles = blank(addedMiles) ? NaN : Number(addedMiles);
  if (Number.isFinite(currentMiles) && currentMiles >= 0
    && Number.isFinite(detourMiles) && detourMiles >= 0 && detourMiles <= MAX_ADDED_MILES) {
    metrics.distance = Math.round((currentMiles + detourMiles) * 100) / 100;
  }
  const metadata = { ...(route?.metadata || {}) };
  delete metadata.road_geometry;
  delete metadata.road_geometry_segments;
  delete metadata.routing;
  metadata.road_network_used = false;
  metadata.road_verification = {
    verdict: 'unknown', verified: false, reason: 'route_stop_added',
    measured_road_miles: null, road_miles_saved: null,
  };
  return { property_hashes: hashes, metrics, metadata };
}

const CLOSED_ROUTE_STATUSES = new Set(['ARCHIVED', 'COMPLETED']);

export function routeAcceptsNewStops(route) {
  return !CLOSED_ROUTE_STATUSES.has(String(route?.status || 'PENDING').toUpperCase());
}
