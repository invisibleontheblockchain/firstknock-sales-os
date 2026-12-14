// Address handling for the "Add as Lead" form. Kept free of React so the
// rules run under node:test.

import { cleanState } from '../../lib/addressListImport.js';
import { hasUsableCoordinates } from './searchQuery.js';

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const startsWithHouseNumber = (street) => /^\d+[A-Za-z]?\s+\S/.test(clean(street));
const zipOf = (value) => clean(value).match(/^\d{5}/)?.[0] || '';

/**
 * Whether the form has to ask for the address itself.
 *
 * An address the map lookup found with its house number and location is saved
 * exactly as found. Anything else needs a person to check it first: an address
 * typed by hand has no location yet, and a result without a house number (the
 * lookup knew the street but not the house) cannot be saved as a lead at all.
 */
export function needsAddressEntry(result) {
  if (!result) return false;
  return result.source === 'typed' || !hasUsableCoordinates(result) || !startsWithHouseNumber(result.street);
}

/**
 * The address fields the form opens with. `defaults` is the area the person is
 * working (a rep's route), used only when the address names no place of its own.
 */
export function leadAddressDraft(result, defaults = null) {
  const draft = {
    street: clean(result?.street),
    city: clean(result?.city),
    state: cleanState(result?.state),
    zip: zipOf(result?.zip),
  };
  if (result?.source !== 'typed') return draft;
  const named = draft.city || draft.zip;
  if (!named) draft.city = clean(defaults?.city);
  // "12 Oak St Apopka" is almost always in the state the rep is already working.
  if (!draft.state && !draft.zip) draft.state = cleanState(defaults?.state);
  return draft;
}

/**
 * What is still missing before the address can be looked up, in words for the
 * person filling in the form; '' when it is ready. `needArea: false` is for
 * saving at the phone's own location, which needs no city or ZIP to find it.
 */
export function leadAddressProblem(draft, { needArea = true } = {}) {
  if (!startsWithHouseNumber(draft?.street)) {
    return 'Start the street address with the house number, like 123 Main St.';
  }
  if (needArea && !zipOf(draft?.zip) && !(clean(draft?.city) && clean(draft?.state))) {
    return 'Add the city and state, or the ZIP code, so the house can be found.';
  }
  return '';
}

/**
 * The city and state most of a route's stops are in, for filling in a typed
 * address that names neither. Null when the stops do not say.
 */
export function areaFromStops(stops = []) {
  const counts = new Map();
  for (const stop of Array.isArray(stops) ? stops : []) {
    const city = clean(stop?.city);
    const state = cleanState(stop?.state);
    if (!city || !state) continue;
    const key = `${city.toLowerCase()}|${state}`;
    const entry = counts.get(key) || { city, state, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  let best = null;
  for (const entry of counts.values()) if (!best || entry.count > best.count) best = entry;
  return best ? { city: best.city, state: best.state } : null;
}
