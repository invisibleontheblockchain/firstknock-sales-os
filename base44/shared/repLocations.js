export const LOCATION_LIVE_MS = 60_000;
export const LOCATION_MAX_AGE_MS = 5 * 60_000;
// Two fresh heartbeats fit inside the unchanged one-minute live window.
export const LOCATION_PUBLISH_MS = 30_000;
export const LOCATION_REPORT_MS = 30_000;
export const LOCATION_RETRY_MAX_MS = 2 * 60_000;
export const LOCATION_FIX_MAX_AGE_MS = 30_000;

export function validLocation(point) {
  return typeof point?.lat === 'number' && Number.isFinite(point.lat) && Math.abs(point.lat) <= 90
    && typeof point?.lng === 'number' && Number.isFinite(point.lng) && Math.abs(point.lng) <= 180;
}

// Reps share only while clocked in. Past the delayed window a rep who is still on
// the clock keeps their last position from this shift, marked paused: a browser
// cannot send GPS while the phone is locked or the app is closed.
export function locationStatus(location, now = Date.now(), onShift = false) {
  if (!location?.sharing || !validLocation(location)) return 'offline';
  const age = now - Date.parse(location.observed_at);
  if (!Number.isFinite(age) || age < -10_000) return 'offline';
  if (age > LOCATION_MAX_AGE_MS) return onShift ? 'paused' : 'offline';
  return age <= LOCATION_LIVE_MS ? 'live' : 'stale';
}

export function locationAgeLabel(location, now = Date.now()) {
  const age = now - Date.parse(location?.observed_at);
  if (!Number.isFinite(age)) return 'No location yet';
  const seconds = Math.max(0, Math.floor(age / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ${minutes % 60}m ago`;
}

// Why a clocked-in rep's phone is not sending a location, as the phone reports it.
export const LOCATION_PROBLEMS = Object.freeze(['permission_denied', 'gps_unavailable', 'unsupported']);
// A phone repeats an unchanged problem at most this often.
export const LOCATION_PROBLEM_REPEAT_MS = 2 * 60_000;

// What a manager is told about a clocked-in rep who is not live on the map.
export function locationProblemLabel({ status, problem, onShift, hasLocation } = {}) {
  if (!onShift || status === 'live') return '';
  if (problem === 'permission_denied') return 'Location is blocked on their phone. Ask them to allow location access for FirstKnock in their phone settings.';
  if (problem === 'unsupported') return 'Their phone or browser cannot share location. Ask them to open FirstKnock in Safari or Chrome.';
  if (problem === 'gps_unavailable') return 'Their phone cannot get a GPS fix. Location services may be off, or they are indoors.';
  if (status === 'paused') return 'Their phone is locked or FirstKnock is closed. It updates again when they open the app.';
  if (status === 'stale') return 'Their signal is delayed. It should catch up in a moment.';
  if (!hasLocation) return 'No location since they clocked in. FirstKnock is not open on their phone, or location was never allowed.';
  return '';
}
