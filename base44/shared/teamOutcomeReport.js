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

const HOUSE_NOTE_SOURCE = 'house_note';
const ms = (value) => {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : 0;
};
// The house note row is edited in place, so its latest edit is updated_date.
const houseNoteTime = (row) => Math.max(ms(row?.updated_date), ms(row?.created_date));

// The note the map shows for a house: the newest of the shared house note
// ("Add Details") and any note logged with an outcome. Same rule as
// latestOutcomeNote in src/components/logic/outcomeStatus.js.
export function latestHouseNote(logs = []) {
  const list = Array.isArray(logs) ? logs : [];
  const noteRow = list.filter((log) => log?.source === HOUSE_NOTE_SOURCE)
    .sort((a, b) => houseNoteTime(b) - houseNoteTime(a))[0] || null;
  const outcomeNote = list.filter((log) => log?.source !== HOUSE_NOTE_SOURCE
      && typeof log?.description === 'string' && log.description.trim())
    .sort((a, b) => ms(b.created_date) - ms(a.created_date))[0] || null;
  // A cleared note row (empty description) that is newest still clears.
  if (noteRow && (!outcomeNote || houseNoteTime(noteRow) >= ms(outcomeNote.created_date))) {
    return typeof noteRow.description === 'string' ? noteRow.description.trim() : '';
  }
  return outcomeNote?.description?.trim() || '';
}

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
  const at = time(value);
  return at ? new Date(at).toISOString() : null;
};
// A time typed on the phone ("2026-12-05T09:30") carries no time zone. Parsing
// it here, on a UTC server, would shift it by the team's offset, so it is passed
// on as typed and the manager's browser reads it as their local time.
const NAIVE_LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
const typedTime = (value) => {
  const raw = text(value);
  if (NAIVE_LOCAL_TIME.test(raw)) return raw;
  return isoOrNull(raw);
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
  // Every log on each house, house notes included (for the note); decisions
  // and visits are counted from the decision logs only.
  const byHash = new Map();
  for (const log of logs) {
    const hash = text(log?.address_hash);
    if (!hash) continue;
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
      || typedTime(contact.time);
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
      note: latestHouseNote(houseLogs),
      visits: houseLogs.filter((log) => isDecisionLog(log) && log.counts_as_knock !== false).length,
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
