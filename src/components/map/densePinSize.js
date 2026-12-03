// Dense-territory dot sizing.
//
// A 4px dot reads well over a few hundred homes and turns into a solid mass of
// color over a few thousand, so past DENSE_PIN_THRESHOLD the map defaults to a
// smaller dot. The stored `fk_pinSize_v2` value cannot decide this on its own:
// Home writes it back on every load, so its presence proves nothing about
// intent. This separate flag is set only when the Dot size slider is moved, and
// once set the user's choice always wins.

// The key is bumped whenever dense mode must be re-applied everywhere: devices
// that picked up the flag from an older build (theme picker, settings saves, an
// incidental slider touch) keep opting themselves out of dense mode forever. A
// new key resets every device to the dense default, while a deliberate slider
// move from now on still wins.
const USER_SET_KEY = 'fk_pinSizeUserSet_v3';

export const DENSE_PIN_THRESHOLD = 200;
export const DENSE_PIN_SIZE = 3;

export function markPinSizeUserSet() {
    try { localStorage.setItem(USER_SET_KEY, 'true'); } catch { /* private mode / quota */ }
}

export function clearPinSizeUserSet() {
    try { localStorage.removeItem(USER_SET_KEY); } catch { /* private mode / quota */ }
}

export function isPinSizeUserSet() {
    try { return localStorage.getItem(USER_SET_KEY) === 'true'; } catch { return false; }
}

export function resolvePinSize(pinSize) {
    const size = Number(pinSize) || 4;
    // Dense dots are the map default at any property count. Only moving the Dot
    // size slider opts out of it.
    if (isPinSizeUserSet()) return size;
    return Math.min(size, DENSE_PIN_SIZE);
}

// Dots scale smoothly with map zoom: shrinking into crisp compact dots as you
// zoom out to city/state views so clusters stay clean and readable, and growing
// back smoothly as you zoom in to street level so doors stand out on imagery.
const PIN_ZOOM_REFERENCE = 15;
const PIN_ZOOM_OUT_BASE = 1.082;
const PIN_ZOOM_SCALE = 1.07;
const PIN_MIN_RADIUS = 1.15;

export function zoomAdjustedPinSize(pinSize, zoomLevel) {
    const size = Number(pinSize) || 4;
    if (zoomLevel === null || zoomLevel === undefined || zoomLevel === '') return size;
    const rawZ = Number(zoomLevel);
    if (!Number.isFinite(rawZ)) return size;
    const z = Math.min(20, Math.max(4, rawZ));
    if (z <= PIN_ZOOM_REFERENCE) {
        return Math.max(PIN_MIN_RADIUS, Number((size * PIN_ZOOM_SCALE * (PIN_ZOOM_OUT_BASE ** (z - PIN_ZOOM_REFERENCE))).toFixed(2)));
    }
    return Number(((size + (z - PIN_ZOOM_REFERENCE)) * PIN_ZOOM_SCALE).toFixed(2));
}