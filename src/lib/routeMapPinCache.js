import {
  hasCompleteRouteMapPoints,
  isRouteHydrationCacheable,
  orderRouteProperties,
} from '../components/logic/routeHydrationCore.js';

const PIN_CACHE_PREFIX_LEGACY = 'fk_route_map_pins_';
const PIN_CACHE_PREFIX = 'fk_route_map_pins_v2:';
const PIN_CACHE_INDEX_KEY = 'fk_route_map_pins_index_v2';
const PIN_CACHE_LEGACY_INDEX_KEY = 'fk_route_map_pins_index_v1';
const RUN_ROUTE_LIST_PREFIX = 'fk_run_route_list:';
const MAX_CACHED_ROUTES = 400;
const MAX_CACHED_PINS = 60_000;

// Keep every field the map layers (including confidence coloring), house detail
// sheet, route naming, ownership filters, and cooldown checks read.
export const CACHED_MAP_PIN_FIELDS = Object.freeze([
  'id',
  'address_hash',
  'legacy_hash',
  'full_address',
  'house_number',
  'street_name',
  'subdivision_name',
  'city',
  'state',
  'zip_code',
  'county',
  'lat',
  'lng',
  'owner_full_name',
  'owner_phone',
  'owner_occupied',
  'corporate_owned',
  'investor_owned',
  'beds',
  'baths',
  'sqft',
  'lot_size',
  'year_built',
  'price',
  'sold_date',
  'sale_type',
  'property_type',
  'mls_id',
  'url',
  'data_source',
  'sale_confidence',
  'original_status',
  'route_active',
  'status',
  'next_eligible_date',
  'raw_metadata',
  'created_date',
  'updated_date',
]);

// Serialize writes and clears per storage instance so overlapping hydration
// updates cannot clobber each other's entries in the shared LRU index.
const cacheOpQueues = new WeakMap();
function enqueueCacheOp(cache, operation) {
  if (!cache || typeof cache !== 'object') return Promise.resolve().then(operation);
  const previous = cacheOpQueues.get(cache) || Promise.resolve();
  const next = previous.catch(() => {}).then(operation);
  cacheOpQueues.set(cache, next);
  return next;
}

function manifestSignature(values = []) {
  let first = 2166136261;
  let second = 2246822507;
  values.forEach((value) => {
    const identity = String(value ?? '');
    const framed = `${identity.length}:${identity}|`;
    for (let index = 0; index < framed.length; index += 1) {
      const code = framed.charCodeAt(index);
      first = Math.imul(first ^ code, 16777619);
      second = Math.imul(second ^ code, 3266489909);
    }
  });
  return `${values.length}:${(first >>> 0).toString(16)}${(second >>> 0).toString(16)}`;
}

function normalizedViewer(userEmail) {
  return String(userEmail || '').trim().toLowerCase();
}

export function routePinCacheSignature(route) {
  if (!route?.id) return '';
  return `${route.updated_date || ''}:${manifestSignature(route.property_hashes || [])}`;
}

export function routePinCacheKey(viewerEmail, routeId) {
  const viewer = normalizedViewer(viewerEmail);
  const id = String(routeId || '').trim();
  if (!viewer || !id) return null;
  return `${PIN_CACHE_PREFIX}${viewer}:${id}`;
}

export function slimRoutePinForCache(property) {
  if (!property || typeof property !== 'object') return null;
  const slim = {};
  for (const field of CACHED_MAP_PIN_FIELDS) {
    if (property[field] !== undefined && property[field] !== null) {
      slim[field] = property[field];
    }
  }
  return slim;
}

/**
 * Reads complete, manifest-verified map pins from device storage for the
 * signed-in viewer so saved routes paint immediately on reload or tab switch.
 */
export async function readCachedRoutePins(routes = [], userEmail = null, cache = null) {
  const viewer = normalizedViewer(userEmail);
  if (!viewer || !cache?.getItem || !Array.isArray(routes) || routes.length === 0) return [];

  const hydrated = await Promise.all(routes.map(async (route) => {
    const key = routePinCacheKey(viewer, route?.id);
    const expectedSig = routePinCacheSignature(route);
    if (!key || !expectedSig || !Array.isArray(route?.property_hashes) || route.property_hashes.length === 0) {
      return null;
    }
    try {
      const entry = await cache.getItem(key);
      if (!entry || entry.sig !== expectedSig || !Array.isArray(entry.properties) || entry.properties.length === 0) {
        return null;
      }
      const ordered = orderRouteProperties(route, entry.properties);
      return hasCompleteRouteMapPoints(ordered) ? ordered : null;
    } catch {
      return null;
    }
  }));

  return hydrated.filter(Boolean);
}

/**
 * Persists complete, non-recovery-limited route map pins under the viewer's
 * scoped keys, bounded by route count and total pin count. Serialized per
 * storage instance so concurrent calls never overwrite the shared index.
 */
export function writeCachedRoutePins(routes = [], userEmail = null, cache = null) {
  const viewer = normalizedViewer(userEmail);
  if (!viewer || !cache?.setItem || !Array.isArray(routes) || routes.length === 0) return Promise.resolve(0);

  const cacheable = routes.filter((route) => (
    route?.id
    && Array.isArray(route.property_hashes)
    && route.property_hashes.length > 0
    && isRouteHydrationCacheable(route)
  ));
  if (!cacheable.length) return Promise.resolve(0);

  return enqueueCacheOp(cache, async () => {
    let indexEntries = [];
    try {
      const stored = await cache.getItem?.(PIN_CACHE_INDEX_KEY);
      if (Array.isArray(stored)) indexEntries = stored.filter((item) => item && typeof item.key === 'string');
    } catch {
      indexEntries = [];
    }

    const byKey = new Map(indexEntries.map((item) => [item.key, { ...item }]));
    const now = Date.now();
    let written = 0;

    await Promise.all(cacheable.map(async (route) => {
      const key = routePinCacheKey(viewer, route.id);
      const sig = routePinCacheSignature(route);
      if (!key || !sig) return;
      const existing = byKey.get(key);
      if (existing && existing.sig === sig) {
        existing.savedAt = now;
        return;
      }
      const sourcePins = route.allProperties || route.properties || [];
      const properties = sourcePins.map(slimRoutePinForCache).filter(Boolean);
      if (!properties.length) return;
      try {
        await cache.setItem(key, { sig, savedAt: now, properties });
        byKey.set(key, { key, sig, count: properties.length, savedAt: now });
        written += 1;
      } catch {
        // A full or blocked device store must never break map hydration.
      }
    }));

    const orderedEntries = [...byKey.values()].sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0));
    let totalPins = orderedEntries.reduce((sum, entry) => sum + (Number(entry.count) || 0), 0);
    const evicted = [];
    while (orderedEntries.length > MAX_CACHED_ROUTES || totalPins > MAX_CACHED_PINS) {
      const oldest = orderedEntries.shift();
      if (!oldest) break;
      totalPins -= Number(oldest.count) || 0;
      evicted.push(oldest.key);
    }

    if (evicted.length && cache.removeItem) {
      await Promise.all(evicted.map((key) => cache.removeItem(key).catch(() => {})));
    }

    try {
      await cache.setItem(PIN_CACHE_INDEX_KEY, orderedEntries);
    } catch {
      // Ignore storage quota errors on the index.
    }

    return written;
  });
}

/**
 * Removes all device-cached route pins and saved route list snapshots on
 * logout or when a different account signs in on the same device.
 */
export function clearRouteMapPinCache(cache = null) {
  if (!cache) return Promise.resolve();
  return enqueueCacheOp(cache, async () => {
    const keysToRemove = new Set([PIN_CACHE_INDEX_KEY, PIN_CACHE_LEGACY_INDEX_KEY]);
    for (const indexKey of [PIN_CACHE_INDEX_KEY, PIN_CACHE_LEGACY_INDEX_KEY]) {
      try {
        const index = await cache.getItem?.(indexKey);
        if (Array.isArray(index)) {
          index.forEach((entry) => {
            if (entry?.key) keysToRemove.add(entry.key);
          });
        }
      } catch {
        // Continue to best-effort key scan below.
      }
    }
    try {
      const allKeys = await cache.keys?.();
      if (Array.isArray(allKeys)) {
        allKeys.forEach((key) => {
          if (typeof key === 'string' && (key.startsWith(PIN_CACHE_PREFIX_LEGACY) || key.startsWith(RUN_ROUTE_LIST_PREFIX))) {
            keysToRemove.add(key);
          }
        });
      }
    } catch {
      // Ignore if storage backend does not enumerate keys.
    }
    if (cache.removeItem) {
      await Promise.all([...keysToRemove].map((key) => cache.removeItem(key).catch(() => {})));
    }
  });
}
