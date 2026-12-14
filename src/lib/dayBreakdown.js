// A rep's day as door decisions: "42 knocked, 3 set, 25 no answer, 4 not
// qualified". Shared by the manager's per-rep table, the rep's own day and the
// TV leaderboard so every surface counts the same way.

// Order is how a manager reads a day: the win first, then the doors that need
// another visit, then the doors that are done.
export const DAY_OUTCOMES = Object.freeze([
    'SOLD',
    'NO_ANSWER',
    'CALLBACK',
    'HARD_NO',
    'NOT_QUALIFIED',
    'NOT_MOVED_IN',
    'DM_NOT_HOME',
    'QUALIFIED',
]);

const DAY_OUTCOME_LABELS = {
    SOLD: 'Sold',
    NO_ANSWER: 'No Answer',
    CALLBACK: 'Callback',
    HARD_NO: 'Not Interested',
    NOT_QUALIFIED: 'Not Qualified',
    NOT_MOVED_IN: 'Not Moved In',
    DM_NOT_HOME: 'DM Not Home',
    QUALIFIED: 'Qualified',
};

export function dayOutcomeLabel(status, { appointmentSetting = false } = {}) {
    if (status === 'SOLD' && appointmentSetting) return 'Set';
    return DAY_OUTCOME_LABELS[status] || String(status || '').replaceAll('_', ' ');
}

const count = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

// Qualified has no button on the knock tab, so its column only appears when a
// door actually carries it.
export function dayOutcomeColumns(rows = []) {
    return DAY_OUTCOMES.filter((status) => status !== 'QUALIFIED'
        || rows.some((row) => count(row?.outcomes?.[status]) > 0));
}

// The team's day: totals of every rep's knocks and outcomes.
export function dayTotals(rows = []) {
    const totals = { knocks: 0, outcomes: {} };
    for (const row of rows) {
        totals.knocks += count(row?.knocks);
        for (const [status, value] of Object.entries(row?.outcomes || {})) {
            totals.outcomes[status] = count(totals.outcomes[status]) + count(value);
        }
    }
    return totals;
}

// A leaderboard row reduced to what the day breakdown shows.
export function dayRowFromLeaderboard(row) {
    return {
        id: row?.id,
        name: row?.name || 'Team Member',
        color: row?.color || '#FFD700',
        role: row?.role || 'rep',
        knocks: count(row?.metrics?.knocks),
        sets: count(row?.metrics?.sales),
        outcomes: { ...(row?.metrics?.outcomes || {}) },
        // Time on the clock: undefined where the leaderboard carries no hours,
        // null for someone who has not clocked in.
        hoursMs: row?.metrics?.hours_ms,
        onClock: row?.metrics?.on_clock === true,
    };
}

// Most sets first, then most doors, then by name, so the order is stable
// between refreshes on a TV.
export function rankDayRows(rows = []) {
    return [...rows].sort((a, b) => b.sets - a.sets || b.knocks - a.knocks || String(a.name).localeCompare(String(b.name)));
}

export function setRate(row) {
    return row?.knocks ? (row.sets / row.knocks) * 100 : 0;
}

// The leaderboard a canvassing team reads from across the room (Flotilla,
// Dec 2026): hours, doors, why each door did not set, contacts, leads set and
// the share of contacts that set.
//
// Every door lands in exactly one column, so the columns add up to Doors. A
// contact is a door where the canvasser spoke with someone who could decide:
// a lead set, a not interested, a not qualified or a go back. "Not Home" is
// every door with nobody to pitch: no answer, the decision maker out, or a
// house nobody has moved into yet.
export const BOARD_COLUMNS = Object.freeze([
    { id: 'notInterested', label: 'Not Interested', statuses: ['HARD_NO'], contact: true },
    { id: 'notHome', label: 'Not Home', statuses: ['NO_ANSWER', 'DM_NOT_HOME', 'NOT_MOVED_IN'], contact: false },
    { id: 'notQualified', label: 'Not Qualified', statuses: ['NOT_QUALIFIED'], contact: true },
    { id: 'goBack', label: 'Go Back', statuses: ['CALLBACK'], contact: true },
]);

// One lead set for every three contacts.
export const SET_GOAL_CONTACTS_PER_SET = 3;

// A rep's (or the team's) day as the board's columns.
export function boardStats(row) {
    const outcomes = row?.outcomes || {};
    const stats = { doors: count(row?.knocks), sets: count(outcomes.SOLD) };
    // Qualified has no knock button; a door carrying it was still a conversation.
    stats.contacts = stats.sets + count(outcomes.QUALIFIED);
    for (const column of BOARD_COLUMNS) {
        stats[column.id] = column.statuses.reduce((sum, status) => sum + count(outcomes[status]), 0);
        if (column.contact) stats.contacts += stats[column.id];
    }
    return stats;
}

// Leads set as a share of contacts; null before the first contact.
export function contactSetRate(stats) {
    return stats?.contacts ? (stats.sets / stats.contacts) * 100 : null;
}

export function meetsSetGoal(stats) {
    return !!stats?.contacts && stats.sets * SET_GOAL_CONTACTS_PER_SET >= stats.contacts;
}

// Whether the leaderboard these rows came from carries time-clock hours.
export function boardHasHours(rows = []) {
    return rows.some((row) => row?.hoursMs !== undefined);
}

// The team's time on the clock; null when nobody has clocked in.
export function totalHoursMs(rows = []) {
    const clocked = rows.filter((row) => Number.isFinite(row?.hoursMs));
    return clocked.length ? clocked.reduce((sum, row) => sum + row.hoursMs, 0) : null;
}

// "5h 12m", "45m", or a dash for someone who has not clocked in.
export function hoursLabel(milliseconds) {
    if (!Number.isFinite(milliseconds)) return '\u2014';
    const minutes = Math.floor(Math.max(0, milliseconds) / 60000);
    return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}
