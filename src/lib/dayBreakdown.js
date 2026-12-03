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
