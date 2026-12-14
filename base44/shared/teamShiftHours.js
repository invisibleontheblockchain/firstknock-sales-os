// Hours each team member has been on the time clock during a leaderboard
// period, for the leaderboard's "Hours" column. It reads the same TimeShift
// records the Time Clock tab reports from.

import { clockDateRangeInZone, shiftMilliseconds, zonedClockDate } from './timeClock.js';
import { WORKSPACE_FEATURE, workspaceHasFeature } from './workspaceFeatures.js';

const DAY_MS = 86400000;
const PERIOD_DAYS = { today: 1, week: 7, month: 30 };
// A shift nobody clocked out of stops counting here, so yesterday's forgotten
// clock-out cannot put a rep at 30 hours on the board.
export const MAX_OPEN_SHIFT_MS = 16 * 3600000;
// A shift that began before the period can still run into it (a late or
// overnight shift), so the read reaches back this far.
const LOOKBACK_MS = 36 * 3600000;
const PAGE = 500;

const identifier = (value) => String(value || '').trim();

/**
 * The stretch of time a leaderboard period covers, as whole calendar days in
 * the viewer's time zone: the same days the leaderboard counts doors for.
 * Null for a period with no fixed length ("all").
 */
export function leaderboardClockRange(period, timeZone = 'UTC', now = Date.now()) {
    const days = PERIOD_DAYS[period];
    if (!days) return null;
    const today = zonedClockDate(now, timeZone);
    const first = new Date(Date.parse(`${today}T00:00:00.000Z`) - (days - 1) * DAY_MS).toISOString().slice(0, 10);
    const { start, end } = clockDateRangeInZone(first, today, timeZone);
    return { start, end };
}

/**
 * Time on the clock inside `range`, per leaderboard member id:
 * `{ hours_ms, on_clock }`. A running shift counts up to `now`. Members with no
 * shift in the range are left out, so "never clocked in" stays distinct from
 * zero. `members` are the leaderboard's own rows (id, user_id,
 * activity_member_ids), so a shift lands on the same row as that rep's doors.
 */
export function summarizeShiftHours(shifts = [], members = [], range, now = Date.now()) {
    const byUser = new Map();
    const byMember = new Map();
    for (const member of members) {
        if (!member?.id) continue;
        if (member.user_id) byUser.set(identifier(member.user_id), member.id);
        for (const id of [member.id, ...(member.activity_member_ids || [])]) byMember.set(identifier(id), member.id);
    }
    const hours = new Map();
    const seen = new Set();
    for (const shift of shifts) {
        if (!shift || seen.has(shift.id)) continue;
        if (shift.id) seen.add(shift.id);
        const running = shift.status === 'active';
        // A pending shift is a clock-in that never finished saving.
        if (!running && shift.status !== 'closed') continue;
        const startedAt = Date.parse(shift.clock_in_at);
        if (!Number.isFinite(startedAt) || (!running && !Number.isFinite(Date.parse(shift.clock_out_at)))) continue;
        const memberId = byUser.get(identifier(shift.rep_user_id)) || byMember.get(identifier(shift.member_id));
        if (!memberId) continue;
        const until = running ? Math.min(now, startedAt + MAX_OPEN_SHIFT_MS) : now;
        // A shift that ended before the range, or starts after it, is not part of it.
        const endedAt = running ? until : Date.parse(shift.clock_out_at);
        if (startedAt >= range.end || endedAt <= range.start) continue;
        const entry = hours.get(memberId) || { hours_ms: 0, on_clock: false };
        entry.hours_ms += shiftMilliseconds(shift, until, range);
        // Only a shift still inside its cap means the rep is out working now.
        if (running && now - startedAt <= MAX_OPEN_SHIFT_MS) entry.on_clock = true;
        hours.set(memberId, entry);
    }
    return hours;
}

/**
 * Load a team's shifts for the period and total them per leaderboard member.
 * `TimeShift` is the service-role entity; shifts are only readable that way.
 */
export async function loadTeamShiftHours(TimeShift, { managerId, members = [], period = 'today', timeZone = 'UTC', now = Date.now() } = {}) {
    const range = leaderboardClockRange(period, timeZone, now);
    if (!range || !identifier(managerId)) return null;
    const query = {
        manager_id: identifier(managerId),
        clock_in_at: { $gte: new Date(range.start - LOOKBACK_MS).toISOString(), $lt: new Date(Math.min(range.end, now + 60000)).toISOString() },
    };
    const shifts = [];
    for (let page = 0; page < 20; page += 1) {
        const rows = await TimeShift.filter(query, '-clock_in_at', PAGE, page * PAGE);
        const list = Array.isArray(rows) ? rows : [];
        // The tenant is checked again here; a filter is never the only boundary.
        shifts.push(...list.filter((shift) => identifier(shift?.manager_id) === identifier(managerId)));
        if (list.length < PAGE) break;
    }
    return summarizeShiftHours(shifts, members, range, now);
}

/**
 * Hours for a leaderboard response: a Map of leaderboard member id to
 * `{ hours_ms, on_clock }`, or null when this leaderboard does not show hours.
 *
 * Hours are shown where the workspace has the TV leaderboard, and only to the
 * team's manager, who is the one who can open it. `context` is the team
 * activity context the leaderboard was built from. A time clock that cannot be
 * read never fails the leaderboard; its hours are simply left out.
 */
export async function leaderboardClockHours(base44, context, { period = 'today', timeZone = 'UTC', now = Date.now() } = {}) {
    if (!workspaceHasFeature(context?.managerId, WORKSPACE_FEATURE.TV_LEADERBOARD)) return null;
    const members = context.members || [];
    if (!members.some((member) => member.isTeamManager && member.isManagerSelf)) return null;
    try {
        return await loadTeamShiftHours(base44.asServiceRole.entities.TimeShift, { managerId: context.managerId, members, period, timeZone, now });
    } catch (error) {
        console.error('Leaderboard hours could not be loaded:', error);
        return null;
    }
}
