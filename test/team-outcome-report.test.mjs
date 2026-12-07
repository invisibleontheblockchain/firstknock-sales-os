import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { buildOutcomeReport, currentDecision, parseContact } from '../base44/shared/teamOutcomeReport.js';
import { reportCsv, reportCsvCell } from '../src/lib/teamReportCsv.js';

const readSource = (relativePath) => fs.readFileSync(path.resolve(relativePath), 'utf8');
const log = (hash, status, at, extra = {}) => ({ address_hash: hash, parsed_status: status, created_date: at, ...extra });

test('a house reports its current outcome by the same rules as the map', () => {
  // Latest decision wins.
  assert.equal(currentDecision([log('a', 'NOT_QUALIFIED', '2026-12-01T10:00:00Z'), log('a', 'SOLD', '2026-12-02T10:00:00Z')]).status, 'SOLD');
  // Nobody home later does not undo a callback.
  assert.equal(currentDecision([log('a', 'CALLBACK', '2026-12-01T10:00:00Z'), log('a', 'NO_ANSWER', '2026-12-02T10:00:00Z')]).status, 'CALLBACK');
  // ... but a plain no-answer after a no-answer is a no-answer.
  assert.equal(currentDecision([log('a', 'HARD_NO', '2026-12-01T10:00:00Z'), log('a', 'NO_ANSWER', '2026-12-02T10:00:00Z')]).status, 'NO_ANSWER');
  // A cleared decision puts the house back in Todo.
  assert.equal(currentDecision([log('a', 'CALLBACK', '2026-12-01T10:00:00Z'),
    log('a', 'ELIGIBLE', '2026-12-02T10:00:00Z', { counts_as_knock: false, workflow_action: 'CLEAR_TO_TODO', source: 'decision_clear' })]), null);
  // A manager's bulk move to Callback is a callback.
  assert.equal(currentDecision([log('a', 'NO_ANSWER', '2026-12-01T10:00:00Z'),
    log('a', 'CALLBACK', '2026-12-02T10:00:00Z', { counts_as_knock: false, workflow_action: 'BULK_MOVE_TO_CALLBACK', source: 'workflow_transition' })]).status, 'CALLBACK');
  // House notes are never decisions.
  assert.equal(currentDecision([log('a', 'SOLD', '2026-12-01T10:00:00Z'), { address_hash: 'a', source: 'house_note', parsed_status: 'NO_ANSWER', created_date: '2026-12-03T10:00:00Z' }]).status, 'SOLD');
});

test('contact details are read back from the outcome text', () => {
  assert.deepEqual(parseContact('Marked as CALLBACK | Note: dog | Contact: Ana Ruiz | Phone: (239) 555-0101 | Callback: 2026-12-04T10:00'),
    { name: 'Ana Ruiz', phone: '(239) 555-0101', time: '2026-12-04T10:00' });
  assert.deepEqual(parseContact('Marked as SET | Contact: Bo | Phone: 555 | Appointment: 2026-12-05T09:30'),
    { name: 'Bo', phone: '555', time: '2026-12-05T09:30' });
  assert.deepEqual(parseContact('Marked as NOT_QUALIFIED'), { name: '', phone: '', time: '' });
});

test('a callback report lists open callbacks with address, contact and phone, soonest first', () => {
  const logs = [
    log('h1', 'CALLBACK', '2026-12-01T15:00:00Z', { raw_input_text: 'Marked as CALLBACK | Contact: Ana | Phone: 555-0101 | Callback: 2026-12-06T10:00', next_eligible_date: '2026-12-06T17:00:00Z', logged_by_user_id: 'u1', route_id: 'r1', description: 'Gate code 12' }),
    log('h2', 'CALLBACK', '2026-12-02T15:00:00Z', { raw_input_text: 'Marked as CALLBACK | Contact: Bo | Phone: 555-0102 | Callback: 2026-12-04T10:00', next_eligible_date: '2026-12-04T17:00:00Z', logged_by_user_id: 'u2' }),
    // A callback later set no longer belongs in the callback report.
    log('h3', 'CALLBACK', '2026-12-01T15:00:00Z'),
    log('h3', 'SOLD', '2026-12-02T15:00:00Z'),
    log('h4', 'NOT_QUALIFIED', '2026-12-02T15:00:00Z', { logged_by_user_id: 'u1' }),
  ];
  const rows = buildOutcomeReport({
    logs,
    statuses: ['CALLBACK'],
    propertiesByHash: new Map([['h1', { house_number: '12', street_name: 'Palm Ave', city: 'Fort Myers', state: 'FL', zip_code: '33901' }]]),
    memberNameByUserId: new Map([['u1', 'JR Estrada'], ['u2', 'Kristen Ulliman']]),
    routeNameById: new Map([['r1', 'FtMyers 12.26']]),
    // Edited in Appointments after the knock.
    appointmentsByHash: new Map([['h2', [{ phone: '555-9999', homeowner_name: 'Bo Diaz', scheduled_date: '2026-12-04T18:00:00Z', created_date: '2026-12-02T15:00:05Z' }]]]),
  });
  assert.deepEqual(rows.map((row) => row.address_hash), ['h2', 'h1']);
  assert.equal(rows[0].phone, '555-9999');
  assert.equal(rows[0].contact_name, 'Bo Diaz');
  assert.equal(rows[0].contact_time, '2026-12-04T18:00:00.000Z');
  assert.equal(rows[1].address, '12 Palm Ave');
  assert.equal(rows[1].city, 'Fort Myers');
  assert.equal(rows[1].contact_name, 'Ana');
  assert.equal(rows[1].phone, '555-0101');
  assert.equal(rows[1].rep_name, 'JR Estrada');
  assert.equal(rows[1].route_name, 'FtMyers 12.26');
  assert.equal(rows[1].note, 'Gate code 12');
});

test('an outcome report lists every house whose current outcome matches, within the date range', () => {
  const logs = [
    log('a', 'NOT_QUALIFIED', '2026-11-20T10:00:00Z'),
    log('b', 'NOT_QUALIFIED', '2026-12-02T10:00:00Z'),
    log('c', 'NOT_QUALIFIED', '2026-12-01T10:00:00Z'),
    log('c', 'HARD_NO', '2026-12-02T11:00:00Z'),
  ];
  assert.deepEqual(buildOutcomeReport({ logs, statuses: ['NOT_QUALIFIED'] }).map((row) => row.address_hash), ['b', 'a']);
  assert.deepEqual(buildOutcomeReport({ logs, statuses: ['NOT_QUALIFIED'], from: '2026-12-01T00:00:00Z' }).map((row) => row.address_hash), ['b']);
  assert.deepEqual(buildOutcomeReport({ logs, statuses: ['HARD_NO'] }).map((row) => row.address_hash), ['c']);
  assert.equal(buildOutcomeReport({ logs }).length, 3);
});

test('report CSV escapes quotes and formulas but keeps phone numbers readable', () => {
  assert.equal(reportCsvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  assert.equal(reportCsvCell('@SUM(1)'), `"'@SUM(1)"`);
  assert.equal(reportCsvCell('+1 239 555 0101'), '"+1 239 555 0101"');
  assert.equal(reportCsvCell('-cmd'), `"'-cmd"`);
  assert.equal(reportCsv([{ id: 'a', label: 'A' }, { id: 'b', label: 'B', csv: (row) => row.b * 2 }], [{ a: 'x', b: 2 }]), '"A","B"\r\n"x","4"');
});

test('reports are for managers of workspaces that have them switched on', () => {
  const fn = readSource('base44/functions/getTeamOutcomeReport/entry.ts');
  assert.match(fn, /if \(!isManager\(user\)\) throw new ReportError\(403/);
  assert.match(fn, /workspaceHasFeature\(managerId, WORKSPACE_FEATURE\.TEAM_REPORTS\)/);
  assert.match(fn, /\{ manager_id: managerId \}/);
  const team = readSource('src/pages/AdminTeam.jsx');
  assert.match(team, /canManageTeam && accountHasFeature\(user, WORKSPACE_FEATURE\.TEAM_REPORTS\)/);
});

import { latestOutcomeNote } from '../src/components/logic/outcomeStatus.js';
import { latestHouseNote } from '../base44/shared/teamOutcomeReport.js';

test('a report shows the house note the map shows, including Add Details notes', () => {
  const cases = [
    // A note added in Add Details after the callback wins.
    [log('h', 'CALLBACK', '2026-12-01T10:00:00Z', { description: 'Call after 5' }),
      { address_hash: 'h', source: 'house_note', parsed_status: 'ELIGIBLE', description: 'Wife decides', created_date: '2026-11-20T10:00:00Z', updated_date: '2026-12-02T10:00:00Z' }],
    // A newer outcome note wins over an older house note.
    [{ address_hash: 'h', source: 'house_note', parsed_status: 'ELIGIBLE', description: 'Old', created_date: '2026-11-20T10:00:00Z' },
      log('h', 'NOT_QUALIFIED', '2026-12-01T10:00:00Z', { description: 'Renter' })],
    // A newest cleared house note clears.
    [log('h', 'HARD_NO', '2026-12-01T10:00:00Z', { description: 'Rude' }),
      { address_hash: 'h', source: 'house_note', parsed_status: 'ELIGIBLE', description: '', created_date: '2026-12-02T10:00:00Z' }],
    [log('h', 'HARD_NO', '2026-12-01T10:00:00Z')],
  ];
  for (const logs of cases) assert.equal(latestHouseNote(logs), latestOutcomeNote(logs));

  const [row] = buildOutcomeReport({ logs: cases[0], statuses: ['CALLBACK'] });
  assert.equal(row.note, 'Wife decides');
  // The note row is not a visit and not a decision.
  assert.equal(row.visits, 1);
  assert.equal(row.status, 'CALLBACK');
  assert.deepEqual(buildOutcomeReport({ logs: [cases[0][1]] }), []);
});

test('a typed appointment time without a time zone is passed on as typed, not shifted to UTC', () => {
  const typed = buildOutcomeReport({ logs: [log('s', 'SOLD', '2026-12-03T15:00:00Z', { raw_input_text: 'Marked as SET | Contact: Bo | Phone: 555 | Appointment: 2026-12-05T09:30' })] });
  assert.equal(typed[0].contact_time, '2026-12-05T09:30');
  const booked = buildOutcomeReport({
    logs: [log('s', 'SOLD', '2026-12-03T15:00:00Z', { raw_input_text: 'Marked as SET | Appointment: 2026-12-05T09:30' })],
    appointmentsByHash: new Map([['s', [{ scheduled_date: '2026-12-05T14:30:00.000Z', created_date: '2026-12-03T15:00:02Z' }]]]),
  });
  assert.equal(booked[0].contact_time, '2026-12-05T14:30:00.000Z');
});

test('the report reads ZIP, note edit times, and downloads safely in Safari', () => {
  const fn = readSource('base44/functions/getTeamOutcomeReport/entry.ts');
  assert.match(fn, /'zip_code', 'zip',/);
  assert.match(fn, /'created_date', 'updated_date',/);
  const [row] = buildOutcomeReport({ logs: [log('z', 'NO_ANSWER', '2026-12-03T15:00:00Z')], propertiesByHash: new Map([['z', { address: '1 A St', zip: '33901' }]]) });
  assert.equal(row.zip_code, '33901');
  assert.match(readSource('src/lib/teamReportCsv.js'), /revokeObjectURL\(url\), 1000\)/);
});
