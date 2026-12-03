// Features that only some workspaces have switched on.
//
// A workspace is a manager's team: the manager's own user id, which every rep on
// the team carries as team_manager_id. Features are listed here, in code, so a
// workspace's behaviour is reviewed and versioned like any other change and is
// the same on the phone, the dashboard and the server.

export const WORKSPACE_FEATURE = Object.freeze({
  // The team books appointments rather than closing sales: the Sold outcome
  // reads "Set", asks for the appointment time and the homeowner's contact
  // instead of a sale amount, and the set lands in Appointments.
  APPOINTMENT_SETTING: 'appointment_setting',
  // Today's results per rep (knocked, set, no answer, not qualified, ...) for
  // managers in Team → Analytics and for each rep on their own day.
  DAILY_BREAKDOWN: 'daily_breakdown',
  // A full-screen leaderboard of today's stats that refreshes itself, for a TV.
  TV_LEADERBOARD: 'tv_leaderboard',
  // Team → Reports: callbacks with contact details, and every house by outcome,
  // downloadable as CSV.
  TEAM_REPORTS: 'team_reports',
  // Route stops remember when they were uploaded: filter by upload date, and
  // walk the newest upload first.
  ROUTE_UPLOAD_AGE: 'route_upload_age',
  // Managers see why a clocked-in rep is missing from the location map.
  LOCATION_DIAGNOSTICS: 'location_diagnostics',
});

const ALL_FEATURES = Object.freeze(Object.values(WORKSPACE_FEATURE));

const WORKSPACE_FEATURES = new Map([
  // Flotilla (Kevin Kussmaul's team, invite code 718639). An appointment-setting
  // team; asked for all of the above on 2026-12-03.
  ['6abaa09e961945efded82229', ALL_FEATURES],
]);

const workspaceKey = (managerId) => String(managerId || '').trim();

export function workspaceFeatureList(managerId) {
  return WORKSPACE_FEATURES.get(workspaceKey(managerId)) || [];
}

export function workspaceHasFeature(managerId, feature) {
  return workspaceFeatureList(managerId).includes(feature);
}
