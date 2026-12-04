// Team → Reports: every house by its current outcome, with the details a
// manager needs to act on it (address, rep, when, contact for callbacks/sets).
//
// A house's current outcome follows the same rules the map and Run Route use
// (src/components/logic/territoryLogic.jsx determineEffectiveStatus), so a
// report never lists a door the map shows differently.

export const REPORT_OUTCOMES = Object.freeze([
  'CALLBACK',
  'SOLD',
  'NOT_QUALIFIED',
  'HARD_NO',
  'NO_ANSWER',
  'NOT_MOVED_IN',
  'DM_NOT_HOME',
  'QUALIFIED',
]);

const NO_CONTACT = new Set(['NO_ANSWER', 'DM_NOT_HOME']);
const FOLLOW_UP_OUTCOMES = new Set(['CALLBACK', 'SOLD']);
// An appointment is created a moment after the outcome it came from.
const APPOINTMENT_MATCH_MS = 10 * 60_000;
const RESET_ACTIONS = new Set(['BULK_MOVE_TO_TODO', 'BULK_MOVE_TO_RE_KNOCK', 'CLEAR_TO_TODO']);
const text = (value) => String(value ?? '').trim();
const time = (value) => {
  const ms = Date.parse(value || '');
  return Number.isFinite(ms) ? ms : 0;
};

// A house note records what a rep learned, never a decision.
export function isDecisionLog(log) {
  if (!log?.address_hash) return false;
  if (log.source === 'house_note') return false;
  return !!text(log.parsed_status);
}

// The current outcome of one house from its logs, or null when it is back in
// Todo (never knocked, or its decision was cleared).
export function currentDecision(logs = []) {
  const sorted = logs.filter(isDecisionLog).sort((a, b) => time(b.created_date) - time(a.created_date));
  if (!sorted.length) return null;
  const latest = sorted[0];
  if (latest.counts_as_knock === false) {
    if (latest.workflow_action === 'BULK_MOVE_TO_CALLBACK') return { status: 'CALLBACK', log: latest };
    if (RESET_ACTIONS.has(latest.workflow_action)) return null;
  }
  // Nobody home on a later pass does not undo a callback.
  const lastClassifying = sorted.find((log) => !NO_CONTACT.has(log.parsed_status));
  const decision = NO_CONTACT.has(latest.parsed_status) && lastClassifying?.parsed_status === 'CALLBACK'
    ? lastClassifying : latest;
  const status = text(decision.parsed_status).toUpperCase();
  if (!status || status === 'ELIGIBLE') return null;
  return { status, log: decision };
}

// "Marked as CALLBACK | Contact: Ana | Phone: 555-0101 | Callback: 2026-12-04T10:00"
export function parseContact(raw = '') {
  const field = (name) => {
    const match = String(raw || '').match(new RegExp(`(?:^|\\|)\\s*${name}:\\s*([^|]*?)\\s*(?=\\||$)`));
    return match ? match[1].trim() : '';
  };
  return {
    name: field('Contact'),
    phone: field('Phone'),
    time: field('Callback') || field('Appointment') || field('Time'),
  };
}

const isoOrNull = (value) => {
  const ms = time(value);
  return ms ? new Date(ms).toISOString() : null;
};

const propertyAddress = (property = {}) => text(property.full_address || property.address
  || [property.house_number, property.street_name].filter(Boolean).join(' '));

// One row per house whose current outcome is in `statuses` (all report
// outcomes when empty), decided within [from, to] when given.
export function buildOutcomeReport({
  logs = [],
  statuses = [],
  from = null,
  to = null,
  propertiesByHash = new Map(),
  memberNameByUserId = new Map(),
  routeNameById = new Map(),
  // address_hash → Appointment rows for that house.
  appointmentsByHash = new Map(),
} = {}) {
  const wanted = new Set((statuses.length ? statuses : REPORT_OUTCOMES).map((status) => text(status).toUpperCase()));
  const fromMs = time(from);
  const toMs = time(to);
  const byHash = new Map();
  for (const log of logs) {
    if (!isDecisionLog(log)) continue;
    const hash = text(log.address_hash);
    if (!byHash.has(hash)) byHash.set(hash, []);
    byHash.get(hash).push(log);
  }

  const rows = [];
  for (const [hash, houseLogs] of byHash) {
    const decision = currentDecision(houseLogs);
    if (!decision || !wanted.has(decision.status)) continue;
    const decidedAt = time(decision.log.created_date);
    if (fromMs && decidedAt < fromMs) continue;
    if (toMs && decidedAt > toMs) continue;
    const property = propertiesByHash.get(hash) || {};
    const contact = parseContact(decision.log.raw_input_text);
    // The appointment booked from this decision can carry details edited in
    // Appointments after the knock. One from an earlier decision does not count.
    const appointment = (appointmentsByHash.get(hash) || [])
      .filter((row) => time(row.created_date) >= decidedAt - APPOINTMENT_MATCH_MS)
      .sort((a, b) => time(b.created_date) - time(a.created_date))[0] || null;
    const contactTime = isoOrNull(appointment?.scheduled_date)
      || (decision.status === 'CALLBACK' ? isoOrNull(decision.log.next_eligible_date) : null)
      || isoOrNull(contact.time);
    rows.push({
      address_hash: hash,
      status: decision.status,
      address: propertyAddress(property) || text(decision.log.property_address),
      city: text(property.city),
      state: text(property.state),
      zip_code: text(property.zip_code || property.zip),
      owner_name: text(property.owner_full_name || property.owner_name),
      contact_name: text(appointment?.homeowner_name) || contact.name || text(decision.log.homeowner_name),
      phone: text(appointment?.phone) || contact.phone,
      contact_time: contactTime,
      decided_at: decidedAt ? new Date(decidedAt).toISOString() : null,
      rep_name: memberNameByUserId.get(text(decision.log.logged_by_user_id)) || text(decision.log.rep_name)
        || text(decision.log.created_by),
      route_name: routeNameById.get(text(decision.log.route_id)) || text(decision.log.route_name),
      note: text(decision.log.description),
      visits: houseLogs.filter((log) => log.counts_as_knock !== false).length,
    });
  }
  // A callback or set report reads soonest follow-up first (undated last);
  // every other report reads newest decision first.
  const followUpReport = [...wanted].every((status) => FOLLOW_UP_OUTCOMES.has(status));
  return rows.sort((a, b) => {
    if (followUpReport) {
      const at = time(a.contact_time);
      const bt = time(b.contact_time);
      if (at && bt && at !== bt) return at - bt;
      if (!!at !== !!bt) return at ? -1 : 1;
    }
    return time(b.decided_at) - time(a.decided_at);
  });
}
