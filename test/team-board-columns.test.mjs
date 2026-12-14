import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

import {
  BOARD_COLUMNS, boardHasHours, boardStats, contactSetRate, dayRowFromLeaderboard, dayTotals, hoursLabel, meetsSetGoal, totalHoursMs,
} from '../src/lib/dayBreakdown.js';
import {
  MAX_OPEN_SHIFT_MS, leaderboardClockHours, leaderboardClockRange, loadTeamShiftHours, summarizeShiftHours,
} from '../base44/shared/teamShiftHours.js';

const readSource = (relativePath) => fs.readFileSync(path.resolve(relativePath), 'utf8');
const FLOTILLA = '6abaa09e961945efded82229';
const HOUR = 3600000;
const at = (iso) => Date.parse(iso);

// Field request (Flotilla, Dec 2026): the leaderboard goes on the office
// monitors and into the team chat, and should list canvasser, hours worked,
// doors knocked, not interested, not home, not qualified, go back, total
// contacts (leads set + nots + go backs), leads set, and set % (leads set /
// contacts, with a one-in-three goal).
test('every door lands in one column, and contacts are sets, nots and go backs', () => {
  assert.deepEqual(BOARD_COLUMNS.map((column) => column.label), ['Not Interested', 'Not Home', 'Not Qualified', 'Go Back']);
  const row = { knocks: 44, outcomes: { SOLD: 3, HARD_NO: 6, NO_ANSWER: 25, DM_NOT_HOME: 2, NOT_MOVED_IN: 1, NOT_QUALIFIED: 4, CALLBACK: 3 } };
  const stats = boardStats(row);
  assert.deepEqual(stats, { doors: 44, sets: 3, contacts: 16, notInterested: 6, notHome: 28, notQualified: 4, goBack: 3 });
  // Contacts = leads set + not interested + not qualified + go back.
  assert.equal(stats.contacts, stats.sets + stats.notInterested + stats.notQualified + stats.goBack);
  // Nothing is counted twice or dropped: the columns add up to Doors.
  assert.equal(stats.sets + stats.notInterested + stats.notHome + stats.notQualified + stats.goBack, stats.doors);

  // Every door outcome the app records has a home on the board.
  const placed = new Set(['SOLD', 'QUALIFIED', ...BOARD_COLUMNS.flatMap((column) => column.statuses)]);
  const recorded = readSource('base44/functions/getTeamLeaderboard/entry.ts').match(/var DOOR_STATUSES = [^\n]*?\[([^\]]+)\]/)[1].match(/[A-Z_]+/g);
  assert.deepEqual([...placed].sort(), [...recorded].sort());

  assert.deepEqual(boardStats({}), { doors: 0, sets: 0, contacts: 0, notInterested: 0, notHome: 0, notQualified: 0, goBack: 0 });
});

test('set % is leads set over contacts, against a one-in-three goal', () => {
  const stats = (sets, contacts) => ({ sets, contacts });
  assert.equal(contactSetRate(stats(3, 16)).toFixed(1), '18.8');
  assert.equal(contactSetRate(stats(1, 3)).toFixed(1), '33.3');
  // No contacts yet is not a 0% day.
  assert.equal(contactSetRate(stats(0, 0)), null);
  assert.equal(contactSetRate(stats(0, 4)), 0);

  assert.equal(meetsSetGoal(stats(1, 3)), true);
  assert.equal(meetsSetGoal(stats(2, 6)), true);
  assert.equal(meetsSetGoal(stats(2, 7)), false);
  assert.equal(meetsSetGoal(stats(5, 12)), true);
  assert.equal(meetsSetGoal(stats(0, 0)), false);

  // The team line is the same arithmetic on the team's totals.
  const rows = [
    { knocks: 10, outcomes: { SOLD: 2, HARD_NO: 2, NO_ANSWER: 6 } },
    { knocks: 8, outcomes: { SOLD: 1, CALLBACK: 4, NO_ANSWER: 3 } },
  ];
  const team = boardStats(dayTotals(rows));
  assert.deepEqual(team, { doors: 18, sets: 3, contacts: 9, notInterested: 2, notHome: 9, notQualified: 0, goBack: 4 });
  assert.equal(meetsSetGoal(team), true);
});

test('hours read as time on the clock, and a rep who has not clocked in shows a dash', () => {
  assert.equal(hoursLabel(5.2 * HOUR), '5h 12m');
  assert.equal(hoursLabel(6 * HOUR), '6h 00m');
  assert.equal(hoursLabel(45 * 60000), '45m');
  assert.equal(hoursLabel(0), '0m');
  assert.equal(hoursLabel(null), '—');
  assert.equal(hoursLabel(undefined), '—');

  const withHours = dayRowFromLeaderboard({ id: 'm1', metrics: { knocks: 4, sales: 1, hours_ms: 2 * HOUR, on_clock: true } });
  assert.equal(withHours.hoursMs, 2 * HOUR);
  assert.equal(withHours.onClock, true);
  const notClockedIn = dayRowFromLeaderboard({ id: 'm2', metrics: { knocks: 4, hours_ms: null, on_clock: false } });
  assert.equal(notClockedIn.hoursMs, null);
  // A leaderboard from a workspace without hours carries no hours at all.
  const noHours = dayRowFromLeaderboard({ id: 'm3', metrics: { knocks: 4 } });
  assert.equal(noHours.hoursMs, undefined);

  assert.equal(boardHasHours([withHours, notClockedIn]), true);
  assert.equal(boardHasHours([notClockedIn]), true);
  assert.equal(boardHasHours([noHours]), false);
  assert.equal(totalHoursMs([withHours, notClockedIn, { hoursMs: 90 * 60000 }]), 3.5 * HOUR);
  assert.equal(totalHoursMs([notClockedIn, noHours]), null);
});

const members = [
  { id: 'mem-ana', user_id: 'user-ana', activity_member_ids: ['mem-ana', 'mem-ana-old'] },
  { id: 'mem-bo', user_id: 'user-bo', activity_member_ids: ['mem-bo'] },
  { id: 'mem-cy', user_id: null },
];
const shift = (overrides) => ({ id: `s${Math.random()}`, manager_id: FLOTILLA, status: 'closed', ...overrides });

test('a day\'s hours count only the part of each shift inside that day', () => {
  const range = { start: at('2026-12-14T05:00:00Z'), end: at('2026-12-15T05:00:00Z') };
  const now = at('2026-12-14T20:00:00Z');
  const hours = summarizeShiftHours([
    // Two shifts today, one of them still running.
    shift({ rep_user_id: 'user-ana', member_id: 'mem-ana', clock_in_at: '2026-12-14T13:00:00Z', clock_out_at: '2026-12-14T16:30:00Z' }),
    shift({ rep_user_id: 'user-ana', member_id: 'mem-ana', status: 'active', clock_in_at: '2026-12-14T17:30:00Z' }),
    // A shift that ran past midnight: only the part after midnight is today's.
    shift({ rep_user_id: 'user-bo', member_id: 'mem-bo', clock_in_at: '2026-12-14T03:00:00Z', clock_out_at: '2026-12-14T06:00:00Z' }),
    // Yesterday's shift, a clock-in that never finished saving, and another team's rep.
    shift({ rep_user_id: 'user-bo', member_id: 'mem-bo', clock_in_at: '2026-12-13T14:00:00Z', clock_out_at: '2026-12-13T22:00:00Z' }),
    shift({ rep_user_id: 'user-bo', member_id: 'mem-bo', status: 'pending', clock_in_at: '2026-12-14T15:00:00Z' }),
    shift({ rep_user_id: 'user-elsewhere', member_id: 'mem-elsewhere', clock_in_at: '2026-12-14T13:00:00Z', clock_out_at: '2026-12-14T15:00:00Z' }),
    // Matched by team member when the shift carries no account id for the row.
    shift({ rep_user_id: '', member_id: 'mem-cy', clock_in_at: '2026-12-14T14:00:00Z', clock_out_at: '2026-12-14T14:45:00Z' }),
  ], members, range, now);

  assert.deepEqual(hours.get('mem-ana'), { hours_ms: 3.5 * HOUR + 2.5 * HOUR, on_clock: true });
  assert.deepEqual(hours.get('mem-bo'), { hours_ms: 1 * HOUR, on_clock: false });
  assert.deepEqual(hours.get('mem-cy'), { hours_ms: 45 * 60000, on_clock: false });
  // Never clocked in is absent, not zero.
  assert.equal(hours.size, 3);
});

test('a forgotten clock-out stops counting, and the same shift is never counted twice', () => {
  const range = { start: at('2026-12-14T05:00:00Z'), end: at('2026-12-15T05:00:00Z') };
  const now = at('2026-12-14T20:00:00Z');
  // Clocked in yesterday morning and never clocked out.
  const forgotten = shift({ id: 'forgotten', rep_user_id: 'user-ana', status: 'active', clock_in_at: '2026-12-13T13:00:00Z' });
  const hours = summarizeShiftHours([forgotten, forgotten], members, range, now);
  // The shift is cut off 16 hours after clock-in (05:00), which is where today starts.
  assert.equal(MAX_OPEN_SHIFT_MS, 16 * HOUR);
  assert.equal(hours.has('mem-ana'), false);

  const late = shift({ id: 'late', rep_user_id: 'user-ana', status: 'active', clock_in_at: '2026-12-13T16:00:00Z' });
  assert.deepEqual(summarizeShiftHours([late, late], members, range, now).get('mem-ana'), { hours_ms: 3 * HOUR, on_clock: false });

  // A shift moved to an old roster row still lands on the rep's leaderboard row.
  const moved = shift({ rep_user_id: 'user-gone', member_id: 'mem-ana-old', clock_in_at: '2026-12-14T13:00:00Z', clock_out_at: '2026-12-14T14:00:00Z' });
  assert.equal(summarizeShiftHours([moved], members, range, now).get('mem-ana').hours_ms, HOUR);
  // Unreadable times are skipped rather than counted.
  assert.equal(summarizeShiftHours([shift({ rep_user_id: 'user-bo', clock_in_at: 'nope', clock_out_at: '2026-12-14T14:00:00Z' }), shift({ rep_user_id: 'user-bo', clock_in_at: '2026-12-14T13:00:00Z' })], members, range, now).size, 0);
});

test('the hours window is the viewer\'s calendar day, the same day the doors are counted for', () => {
  // 9:30 pm on Dec 14 in Florida is already Dec 15 in UTC.
  const now = at('2026-12-15T02:30:00Z');
  assert.deepEqual(leaderboardClockRange('today', 'America/New_York', now), { start: at('2026-12-14T05:00:00Z'), end: at('2026-12-15T05:00:00Z') });
  assert.deepEqual(leaderboardClockRange('today', 'UTC', now), { start: at('2026-12-15T00:00:00Z'), end: at('2026-12-16T00:00:00Z') });
  assert.deepEqual(leaderboardClockRange('week', 'America/New_York', now), { start: at('2026-12-08T05:00:00Z'), end: at('2026-12-15T05:00:00Z') });
  assert.equal(leaderboardClockRange('all', 'UTC', now), null);
});

function shiftStore(rows) {
  const calls = [];
  return {
    calls,
    filter: async (query, sort, limit, skip) => {
      calls.push({ query, sort, limit, skip });
      return rows.slice(skip, skip + limit);
    },
  };
}

test('shifts are read for one team and one stretch of time, with the tenant checked again', async () => {
  const now = at('2026-12-14T20:00:00Z');
  const store = shiftStore([
    shift({ rep_user_id: 'user-ana', clock_in_at: '2026-12-14T13:00:00Z', clock_out_at: '2026-12-14T15:00:00Z' }),
    // A filter is never the only boundary: another team's shift is dropped here.
    shift({ manager_id: 'other', rep_user_id: 'user-bo', clock_in_at: '2026-12-14T13:00:00Z', clock_out_at: '2026-12-14T15:00:00Z' }),
  ]);
  const hours = await loadTeamShiftHours(store, { managerId: FLOTILLA, members, period: 'today', timeZone: 'America/New_York', now });
  assert.deepEqual([...hours], [['mem-ana', { hours_ms: 2 * HOUR, on_clock: false }]]);
  assert.equal(store.calls.length, 1);
  assert.deepEqual(store.calls[0].query, {
    manager_id: FLOTILLA,
    // Reaches back before the day for a shift that runs into it; never past now.
    clock_in_at: { $gte: '2026-12-12T17:00:00.000Z', $lt: '2026-12-14T20:01:00.000Z' },
  });
  // Only fields the TimeShift schema has may be filtered on.
  const schema = ts.parseConfigFileTextToJson('TimeShift.jsonc', readSource('base44/entities/TimeShift.jsonc')).config;
  for (const field of Object.keys(store.calls[0].query)) assert.ok(field in schema.properties, field);

  assert.equal(await loadTeamShiftHours(store, { managerId: FLOTILLA, members, period: 'all', now }), null);
  assert.equal(await loadTeamShiftHours(store, { managerId: '', members, period: 'today', now }), null);
  assert.equal(store.calls.length, 1);

  // A busy month pages through every shift.
  const many = Array.from({ length: 501 }, (_, index) => shift({ id: `s${index}`, rep_user_id: 'user-bo', clock_in_at: '2026-12-14T13:00:00Z', clock_out_at: '2026-12-14T13:01:00Z' }));
  const paged = shiftStore(many);
  assert.equal((await loadTeamShiftHours(paged, { managerId: FLOTILLA, members, period: 'today', timeZone: 'UTC', now })).get('mem-bo').hours_ms, 501 * 60000);
  assert.deepEqual(paged.calls.map((call) => call.skip), [0, 500]);
});

const teamContext = (managerId, { managerSelf = true } = {}) => ({
  managerId,
  members: [{ id: managerId, user_id: managerId, isTeamManager: true, isManagerSelf: managerSelf }, ...members],
});

test('hours are loaded only for a workspace with the TV leaderboard, and only for its manager', async () => {
  const now = at('2026-12-14T20:00:00Z');
  const rows = [shift({ rep_user_id: 'user-ana', clock_in_at: '2026-12-14T13:00:00Z', clock_out_at: '2026-12-14T15:00:00Z' })];
  const clientWith = (store) => ({ asServiceRole: { entities: { TimeShift: store } } });

  const flotilla = shiftStore(rows);
  const hours = await leaderboardClockHours(clientWith(flotilla), teamContext(FLOTILLA), { period: 'today', timeZone: 'UTC', now });
  assert.equal(hours.get('mem-ana').hours_ms, 2 * HOUR);

  // Another company's leaderboard is unchanged and its time clock is never read.
  const other = shiftStore(rows.map((row) => ({ ...row, manager_id: 'other-manager' })));
  assert.equal(await leaderboardClockHours(clientWith(other), teamContext('other-manager'), { period: 'today', timeZone: 'UTC', now }), null);
  assert.equal(other.calls.length, 0);

  // A rep on the team loads the same leaderboard without teammates' hours.
  const asRep = shiftStore(rows);
  assert.equal(await leaderboardClockHours(clientWith(asRep), teamContext(FLOTILLA, { managerSelf: false }), { period: 'today', timeZone: 'UTC', now }), null);
  assert.equal(asRep.calls.length, 0);

  // A time clock that cannot be read never takes the leaderboard down with it.
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    const broken = { filter: async () => { throw new Error('time clock offline'); } };
    assert.equal(await leaderboardClockHours(clientWith(broken), teamContext(FLOTILLA), { period: 'today', timeZone: 'UTC', now }), null);
  } finally {
    console.error = original;
  }
  assert.match(errors[0], /Leaderboard hours could not be loaded/);
});

function leaderboardFor(managerId, { identity, shifts = [], shiftError = false } = {}) {
  const manager = { id: managerId, app_role: 'manager', full_name: 'Manager', email: 'manager@example.com' };
  const rep = { id: 'user-ana', app_role: 'rep', email: 'ana@example.com', team_manager_id: managerId, team_member_id: 'mem-ana' };
  const member = { id: 'mem-ana', user_id: rep.id, manager_id: managerId, name: 'Ana', email: rep.email, role: 'rep', status: 'active' };
  const date = new Date(Date.now() - 1000).toISOString();
  const logs = [
    { id: 'l1', manager_id: managerId, logged_by_user_id: rep.id, created_date: date, parsed_status: 'SOLD' },
    { id: 'l2', manager_id: managerId, logged_by_user_id: rep.id, created_date: date, parsed_status: 'NO_ANSWER' },
  ];
  const matches = (row, query) => Object.entries(query).every(([field, value]) => {
    if (field === '$or') return value.some((branch) => matches(row, branch));
    if (value && typeof value === 'object') {
      if ('$exists' in value && (row[field] !== undefined) !== Boolean(value.$exists)) return false;
      return !value.$in || value.$in.includes(row[field]);
    }
    return row[field] === value;
  });
  const entity = (rows) => ({ filter: async (query, sort, limit = 50, skip = 0) => rows.filter((row) => matches(row, query)).slice(skip, skip + limit) });
  const shiftCalls = [];
  const client = {
    auth: { me: async () => (identity === 'rep' ? rep : manager) },
    asServiceRole: { entities: {
      User: { get: async (id) => (id === manager.id ? manager : id === rep.id ? rep : null) },
      TeamMember: entity([member]),
      SavedRoute: entity([]),
      InteractionLog: entity(logs),
      TimeShift: { filter: async (...args) => {
        shiftCalls.push(args);
        if (shiftError) throw new Error('time clock offline');
        return entity(shifts).filter(...args);
      } },
    } },
  };
  let handler;
  const code = ts.transpileModule(readSource('base44/functions/getTeamLeaderboard/entry.ts'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText.replace(/^import .*;\s*$/gm, '');
  vm.runInNewContext(code, { createClientFromRequest: () => client, leaderboardClockHours, Response, Request, Intl, URL,
    console: { ...console, error() {} }, Deno: { serve: (value) => { handler = value; } } });
  return {
    shiftCalls,
    load: async () => {
      const response = await handler(new Request('https://example.test/getTeamLeaderboard', { method: 'POST', body: JSON.stringify({ period: 'today', time_zone: 'UTC' }) }));
      return { status: response.status, data: await response.json() };
    },
  };
}

test('the leaderboard carries each rep\'s hours for Flotilla\'s manager and is unchanged for everyone else', async () => {
  const startedAt = Date.now() - 2 * HOUR;
  const running = (managerId) => [{ id: 'shift-1', manager_id: managerId, member_id: 'mem-ana', rep_user_id: 'user-ana', status: 'active', clock_in_at: new Date(startedAt).toISOString() }];
  // Only today's part of a shift counts; early in the UTC day that is less than two hours.
  const expected = Date.now() - Math.max(startedAt, new Date().setUTCHours(0, 0, 0, 0));

  const flotilla = leaderboardFor(FLOTILLA, { shifts: running(FLOTILLA) });
  const result = await flotilla.load();
  assert.equal(result.status, 200, JSON.stringify(result.data));
  const ana = result.data.rows.find((row) => row.id === 'mem-ana');
  assert.equal(ana.metrics.sales, 1);
  assert.equal(ana.metrics.knocks, 2);
  assert.equal(ana.metrics.on_clock, true);
  assert.ok(Math.abs(ana.metrics.hours_ms - expected) < 5000, String(ana.metrics.hours_ms));
  // The manager has no shift: a dash on the board, not zero hours.
  const boss = result.data.rows.find((row) => row.id === FLOTILLA);
  assert.equal(boss.metrics.hours_ms, null);
  assert.equal(boss.metrics.on_clock, false);

  const other = leaderboardFor('other-manager', { shifts: running('other-manager') });
  const otherResult = await other.load();
  assert.equal(otherResult.status, 200);
  assert.equal(other.shiftCalls.length, 0);
  for (const row of otherResult.data.rows) {
    assert.equal('hours_ms' in row.metrics, false);
    assert.equal('on_clock' in row.metrics, false);
  }
  assert.equal(otherResult.data.rows.find((row) => row.id === 'mem-ana').metrics.sales, 1);

  // A Flotilla rep opening the leaderboard gets doors and sets, not teammates' hours.
  const asRep = leaderboardFor(FLOTILLA, { identity: 'rep', shifts: running(FLOTILLA) });
  const repResult = await asRep.load();
  assert.equal(repResult.status, 200, JSON.stringify(repResult.data));
  assert.equal(asRep.shiftCalls.length, 0);
  assert.equal('hours_ms' in repResult.data.rows.find((row) => row.id === 'mem-ana').metrics, false);

  // The time clock failing leaves the leaderboard itself intact.
  const broken = leaderboardFor(FLOTILLA, { shiftError: true });
  const brokenResult = await broken.load();
  assert.equal(brokenResult.status, 200);
  assert.equal(brokenResult.data.rows.find((row) => row.id === 'mem-ana').metrics.sales, 1);
  assert.equal('hours_ms' in brokenResult.data.rows.find((row) => row.id === 'mem-ana').metrics, false);
});

test('the TV shows the requested columns, a team line, and the one-in-three goal', () => {
  const tv = readSource('src/components/team/TeamTvLeaderboard.jsx');
  const header = tv.slice(tv.indexOf('<thead>'), tv.indexOf('</thead>'));
  const order = ['Canvasser', 'Hours', 'Doors', 'BOARD_COLUMNS.map', 'Contacts', '{winLabel}', '{rateLabel}'].map((label) => header.indexOf(label));
  assert.ok(order.every((position) => position >= 0), JSON.stringify(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.match(tv, /const winLabel = appointmentSetting \? 'Leads Set' : 'Sales';/);
  assert.match(tv, /<tfoot[\s\S]*?>Team<\/th>[\s\S]*?hoursLabel\(teamHoursMs\)[\s\S]*?percent\(contactSetRate\(team\)\)/);
  assert.match(tv, /note: `Goal \$\{Math\.round\(100 \/ SET_GOAL_CONTACTS_PER_SET\)\}%`/);
  assert.match(tv, /meetsSetGoal\(row\.stats\) \? 'text-\[#39FF4A\]'/);
  // Still the Flotilla-only display, on the same 30 second refresh.
  assert.match(readSource('src/pages/AdminTeam.jsx'), /const canShowTv = canManageTeam && accountHasFeature\(user, WORKSPACE_FEATURE\.TV_LEADERBOARD\);/);
  assert.match(tv, /useTeamLeaderboard\(currentUser, 'today', \{ refetchInterval: REFRESH_MS \}\)/);
  // The per-outcome day breakdown the manager already uses is left as it was.
  const breakdown = readSource('src/components/analytics/team/TeamDayBreakdown.jsx');
  assert.match(breakdown, /dayOutcomeColumns/);
  assert.doesNotMatch(breakdown, /BOARD_COLUMNS/);
});
