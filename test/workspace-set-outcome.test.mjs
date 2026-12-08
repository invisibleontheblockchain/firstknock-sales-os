import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { WORKSPACE_FEATURE, workspaceFeatureList, workspaceHasFeature } from '../base44/shared/workspaceFeatures.js';
import { OUTCOME_OPTIONS, outcomeLabel, outcomeOptions, outcomeShortLabel } from '../src/components/logic/outcomeStatus.js';

const FLOTILLA = '6abaa09e961945efded82229';
const readSource = (relativePath) => fs.readFileSync(path.resolve(relativePath), 'utf8');

test('only the Flotilla workspace has its requested features switched on', () => {
  for (const feature of Object.values(WORKSPACE_FEATURE)) {
    assert.equal(workspaceHasFeature(FLOTILLA, feature), true, feature);
    assert.equal(workspaceHasFeature('some-other-manager', feature), false, feature);
  }
  assert.equal(workspaceHasFeature(` ${FLOTILLA} `, WORKSPACE_FEATURE.APPOINTMENT_SETTING), true);
  assert.deepEqual(workspaceFeatureList(null), []);
  assert.deepEqual(workspaceFeatureList(undefined), []);
});

test('an appointment-setting workspace reads SOLD as Set without changing what is stored', () => {
  const setOptions = outcomeOptions({ appointmentSetting: true });
  assert.deepEqual(setOptions.map(option => option.id), OUTCOME_OPTIONS.map(option => option.id));
  assert.equal(setOptions.find(option => option.id === 'SOLD').label, 'Set');
  assert.equal(outcomeOptions().find(option => option.id === 'SOLD').label, 'Sold');
  assert.equal(outcomeOptions(), OUTCOME_OPTIONS);

  assert.equal(outcomeLabel('SOLD', { appointmentSetting: true }), 'Set');
  assert.equal(outcomeLabel('SOLD'), 'Sold');
  assert.equal(outcomeLabel('CALLBACK', { appointmentSetting: true }), 'Callback');
  assert.equal(outcomeShortLabel('SOLD', { appointmentSetting: true }), 'SET');
  assert.equal(outcomeShortLabel('SOLD'), 'SOLD');
  assert.equal(outcomeShortLabel('NO_ANSWER', { appointmentSetting: true }), 'N/A');
});

test('a set asks for the appointment and contact, and books it in Appointments', () => {
  const sheet = readSource('src/components/rep/PropertyDetailSheet.jsx');
  assert.match(sheet, /Appointment time, name, and phone number are required, or skip the details\./);
  assert.match(sheet, /Record set without details/);
  // A set never asks for a sale amount.
  assert.match(sheet, /if \(status === 'SOLD' && !settingAppointment\)/);
  assert.match(sheet, /\| Appointment: \$\{callbackTime\}/);

  const repHome = readSource('src/pages/RepHome.jsx');
  // The appointment fields are stripped before the outcome is recorded ...
  assert.match(repHome, /callback_time, appointment_time, optimistic_id, \.\.\.persistedLog/);
  // ... and turned into an Appointment at the time the rep booked.
  assert.match(repHome, /scheduled_date: appointmentSet \? logData\.appointment_time : logData\.next_eligible_date/);
  assert.match(repHome, /outcome: appointmentSet \? 'pending' : 'follow_up'/);
});

test('a completed route card defines the outcome label it uses', () => {
  // SavedRouteCard renders the Set/Sold chip on every completed route with a
  // knock, in every workspace; the label must come from its own hook call.
  const tab = readSource('src/components/routes/ActiveRoutesTab.jsx');
  const card = tab.slice(tab.indexOf('export function SavedRouteCard('));
  const body = card.slice(0, card.indexOf("outcomeLabel('SOLD')"));
  assert.match(body, /const \{ label: outcomeLabel \} = useOutcomeVocabulary\(\);/);
  const section = tab.slice(tab.indexOf('function RouteSection('), tab.indexOf('export function SavedRouteCard('));
  assert.doesNotMatch(section, /useOutcomeVocabulary/);
  // Lint flags any name used where it is not defined.
  assert.match(readSource('eslint.config.js'), /"no-undef": "error"/);
});
