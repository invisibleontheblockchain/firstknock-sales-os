// When each stop was uploaded to its route, so an appointment-setting team can
// work the newest addresses first and filter by upload date (Flotilla).
//
// A route records the moment each stop was added (metadata.stop_added_at,
// written by imports). Stops added before that was recorded fall back to the
// first time the house was uploaded at all: its property record's created_date,
// which a re-upload keeps rather than resets.
//
// Kept free of React and Base44 imports so it runs under node:test.

const DAY_MS = 86_400_000;

const text = (value) => String(value ?? '').trim();
const validTime = (value) => {
    const ms = Date.parse(value || '');
    return Number.isFinite(ms) ? ms : null;
};

export function stopUploadedAt(route, property) {
    const added = route?.metadata?.stop_added_at || {};
    for (const hash of [property?.address_hash, property?.legacy_hash, property?.id].map(text).filter(Boolean)) {
        if (validTime(added[hash]) !== null) return new Date(validTime(added[hash])).toISOString();
    }
    const created = validTime(property?.created_date);
    if (created !== null) return new Date(created).toISOString();
    const routeCreated = validTime(route?.created_date);
    return routeCreated !== null ? new Date(routeCreated).toISOString() : null;
}

// Whole calendar days between the upload and now, in the device's time zone:
// uploaded this morning is 0, yesterday is 1.
export function uploadAgeDays(uploadedAt, now = new Date()) {
    const at = validTime(uploadedAt);
    if (at === null) return null;
    const startOfDay = (ms) => {
        const date = new Date(ms);
        date.setHours(0, 0, 0, 0);
        return date.getTime();
    };
    return Math.max(0, Math.round((startOfDay(new Date(now).getTime()) - startOfDay(at)) / DAY_MS));
}

export function uploadAgeLabel(days) {
    if (days === null || days === undefined) return '';
    if (days === 0) return 'Uploaded today';
    if (days === 1) return 'Uploaded yesterday';
    return `Uploaded ${days}d ago`;
}

export const UPLOAD_AGE_FILTERS = Object.freeze([
    { id: 'all', label: 'Uploaded: Any time' },
    { id: 'today', label: 'Uploaded: Today', maxDays: 0 },
    { id: '3d', label: 'Uploaded: Last 3 days', maxDays: 2 },
    { id: '7d', label: 'Uploaded: Last 7 days', maxDays: 6 },
    { id: 'older', label: 'Uploaded: Over 7 days ago', minDays: 7 },
]);

export function matchesUploadAge(days, filterId = 'all') {
    const filter = UPLOAD_AGE_FILTERS.find((option) => option.id === filterId);
    if (!filter || filter.id === 'all') return true;
    if (days === null || days === undefined) return false;
    if (filter.maxDays !== undefined && days > filter.maxDays) return false;
    if (filter.minDays !== undefined && days < filter.minDays) return false;
    return true;
}

// Newest upload first: stops uploaded on the same day keep the order they
// already had (the route's walking order), and each older day follows. A stop
// with no known upload time sorts with the oldest.
export function newestUploadFirst(hashes = [], uploadedAtByHash = new Map(), now = new Date()) {
    const keyed = hashes.map((hash, index) => {
        const days = uploadAgeDays(uploadedAtByHash.get(hash), now);
        return { hash, index, days: days === null ? Number.POSITIVE_INFINITY : days };
    });
    keyed.sort((a, b) => a.days - b.days || a.index - b.index);
    return keyed.map((entry) => entry.hash);
}

// The upload times to store on a route after `hashes` were added at `at`.
// A stop that already has a time keeps it.
export function withStopsAdded(stopAddedAt = {}, hashes = [], at = new Date().toISOString()) {
    const next = { ...(stopAddedAt || {}) };
    for (const hash of hashes.map(text).filter(Boolean)) {
        if (!next[hash]) next[hash] = at;
    }
    return next;
}
