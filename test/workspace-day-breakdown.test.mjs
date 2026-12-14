import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { dayOutcomeColumns, dayOutcomeLabel, dayRowFromLeaderboard, dayTotals, rankDayRows, setRate } from '../src/lib/dayBreakdown.js';

const readSource = (relativePath) => fs.readFileSync(path.resolve(relativePath), 'utf8');

const leaderboardRow = (id, name, outcomes) => ({
  id,
  name,
  color: '#123456',
  role: 'rep',
  metrics: {
    knocks: Object.values(outcomes).reduce((sum, value) => sum + value, 0),
    sales: outcomes.SOLD || 0,
    outcomes,
  },
});

test('a day reads as knocked, set, no answer, not qualified ...', () => {
  const rows = [
    leaderboardRow('a', 'Ashley', { SOLD: 3, NO_ANSWER: 25, NOT_QUALIFIED: 4, HARD_NO: 10 }),
    leaderboardRow('b', 'Jon', { SOLD: 3, NO_ANSWER: 30, CALLBACK: 2 }),
    leaderboardRow('c', 'Donna', {}),
  ].map(dayRowFromLeaderboard);

  assert.equal(rows[0].knocks, 42);
  assert.equal(rows[0].sets, 3);
  // Tied on sets, the rep who knocked more doors ranks first.
  assert.deepEqual(rankDayRows(rows).map((row) => row.name), ['Ashley', 'Jon', 'Donna']);
  assert.deepEqual(dayTotals(rows), { knocks: 77, outcomes: { SOLD: 6, NO_ANSWER: 55, NOT_QUALIFIED: 4, HARD_NO: 10, CALLBACK: 2 } });
  assert.equal(setRate(rows[0]).toFixed(1), '7.1');
  assert.equal(setRate(rows[2]), 0);

  // Qualified has no knock button, so its column appears only when used.
  assert.equal(dayOutcomeColumns(rows).includes('QUALIFIED'), false);
  assert.equal(dayOutcomeColumns([{ outcomes: { QUALIFIED: 1 } }]).includes('QUALIFIED'), true);
  assert.equal(dayOutcomeColumns(rows)[0], 'SOLD');

  assert.equal(dayOutcomeLabel('SOLD', { appointmentSetting: true }), 'Set');
  assert.equal(dayOutcomeLabel('SOLD'), 'Sold');
  assert.equal(dayOutcomeLabel('HARD_NO'), 'Not Interested');
});

test('team activity counts every outcome per rep, identically in both team functions', () => {
  const block = (file) => {
    const source = readSource(file);
    return source.slice(source.indexOf('// base44/shared/teamActivity.js'), source.indexOf('function buildTeamActivity('));
  };
  const leaderboard = block('base44/functions/getTeamLeaderboard/entry.ts');
  assert.match(leaderboard, /outcomes: \{\} \};/);
  assert.match(leaderboard, /metrics\.outcomes\[status\] = \(metrics\.outcomes\[status\] \|\| 0\) \+ 1;/);
  assert.equal(block('base44/functions/getTeamMetrics/entry.ts'), leaderboard);
});

test('the breakdown and TV display are switched on per workspace', () => {
  const team = readSource('src/pages/AdminTeam.jsx');
  assert.match(team, /canManageTeam && accountHasFeature\(user, WORKSPACE_FEATURE\.DAILY_BREAKDOWN\)/);
  assert.match(team, /canManageTeam && accountHasFeature\(user, WORKSPACE_FEATURE\.TV_LEADERBOARD\)/);
  assert.match(team, /get\('tv'\) === '1'/);

  const tv = readSource('src/components/team/TeamTvLeaderboard.jsx');
  assert.match(tv, /const REFRESH_MS = 30_000;/);
  assert.match(tv, /useTeamLeaderboard\(currentUser, 'today', \{ refetchInterval: REFRESH_MS \}\)/);

  const rep = readSource('src/components/rep/RepAnalytics.jsx');
  assert.match(rep, /useWorkspaceFeature\(WORKSPACE_FEATURE\.DAILY_BREAKDOWN\)/);
  assert.match(rep, /Today's Breakdown/);
});

test('the TV lists everyone before anyone knocks, and waits for the roster', () => {
  const tv = readSource('src/components/team/TeamTvLeaderboard.jsx');
  // "Out" is a door knocked or time on the clock, so a rep who has clocked in
  // and is driving to the first street is listed with the team.
  assert.match(tv, /const isOut = \(row\) => row\.knocks > 0 \|\| row\.hoursMs > 0;/);
  assert.match(tv, /rows\.length > MAX_ROWS_WITH_IDLE && idleRows\.length < rows\.length \? rows\.filter\(isOut\) : rows/);
  assert.match(tv, /const waitingForRoster = !\(members \|\| \[\]\)\.length && leaderboard\.length > 0;/);
  assert.match(tv, /age < 60_000 \?/);
  assert.match(readSource('src/components/analytics/team/TeamDayBreakdown.jsx'), /isLoading \|\| \(!\(members \|\| \[\]\)\.length && leaderboard\.length > 0\)/);
});
