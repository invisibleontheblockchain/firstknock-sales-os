import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';
import { REPORT_OUTCOMES, buildOutcomeReport } from '../../shared/teamOutcomeReport.js';
import { WORKSPACE_FEATURE, workspaceHasFeature } from '../../shared/workspaceFeatures.js';

// Team → Reports: the houses in a manager's workspace by current outcome
// (callbacks with their contact details, sets, not qualified, ...).

const PAGE = 5000;
const MAX_PAGES = 60;
const BATCH = 500;
const MAX_ROWS = 10000;
const LOG_FIELDS = ['id', 'address_hash', 'parsed_status', 'created_date', 'updated_date', 'counts_as_knock', 'workflow_action', 'source',
  'raw_input_text', 'next_eligible_date', 'logged_by_user_id', 'created_by', 'rep_name', 'route_id', 'route_name',
  'property_address', 'homeowner_name', 'description', 'manager_id'];
const PROPERTY_FIELDS = ['address_hash', 'legacy_hash', 'full_address', 'address', 'house_number', 'street_name', 'city', 'state',
  'zip_code', 'zip', 'owner_full_name', 'owner_name'];

const normalized = (value) => String(value || '').trim().toLowerCase();
const text = (value) => String(value ?? '').trim();
const asArray = (value) => (Array.isArray(value) ? value : value?.items || []);
const isManager = (user) => user?.is_owner === true || user?.data?.is_owner === true
  || ['manager', 'admin'].includes(normalized(user?.app_role || user?.data?.app_role))
  || ['manager', 'admin'].includes(normalized(user?.role || user?.data?.role));

class ReportError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function allPages(entity, query, fields, pageSize = PAGE, maxPages = MAX_PAGES) {
  const rows = [];
  for (let page = 0; page < maxPages; page += 1) {
    const batch = asArray(await entity.filter(query, '-created_date', pageSize, page * pageSize, fields));
    rows.push(...batch);
    if (batch.length < pageSize) return rows;
  }
  throw new ReportError(503, 'This team has too much history to report at once. Choose a shorter date range.');
}

async function inBatches(values, load, concurrency = 4) {
  const batches = [];
  for (let offset = 0; offset < values.length; offset += BATCH) batches.push(values.slice(offset, offset + BATCH));
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, async () => {
    while (next < batches.length) {
      const batch = batches[next++];
      results.push(...await load(batch));
    }
  }));
  return results;
}

const isoParam = (value, label) => {
  if (value == null || value === '') return null;
  const ms = Date.parse(String(value));
  if (!Number.isFinite(ms)) throw new ReportError(400, `Choose a valid ${label} date.`);
  return new Date(ms).toISOString();
};

Deno.serve(async (req) => {
  try {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204 });
    if (req.method !== 'POST') throw new ReportError(405, 'Method not allowed');
    const base44 = createClientFromRequest(req);
    const identity = await base44.auth.me();
    if (!identity?.id) throw new ReportError(401, 'Sign in to view team reports.');
    const service = base44.asServiceRole.entities;
    const user = await service.User.get(identity.id);
    if (!user || user.id !== identity.id) throw new ReportError(401, 'Account could not be verified.');
    if (!isManager(user)) throw new ReportError(403, 'Only managers can view team reports.');
    const managerId = text(user.id);
    if (!workspaceHasFeature(managerId, WORKSPACE_FEATURE.TEAM_REPORTS)) {
      throw new ReportError(403, 'Reports are not turned on for this team.');
    }

    const body = await req.json().catch(() => ({}));
    const statuses = (Array.isArray(body?.statuses) ? body.statuses : []).map((status) => text(status).toUpperCase());
    if (statuses.some((status) => !REPORT_OUTCOMES.includes(status))) throw new ReportError(400, 'Choose a valid report.');
    const from = isoParam(body?.from, 'start');
    const to = isoParam(body?.to, 'end');

    // A house's current outcome depends on every decision logged on it, so the
    // whole workspace history is read; the date range applies to the decision.
    const logs = (await allPages(service.InteractionLog, { manager_id: managerId }, LOG_FIELDS))
      .filter((log) => text(log.manager_id) === managerId);
    const decided = buildOutcomeReport({ logs, statuses, from, to });
    const truncated = decided.length > MAX_ROWS;
    const reportHashes = decided.slice(0, MAX_ROWS).map((row) => row.address_hash);
    const followUpHashes = decided.slice(0, MAX_ROWS)
      .filter((row) => row.status === 'CALLBACK' || row.status === 'SOLD').map((row) => row.address_hash);
    const reportHashSet = new Set(reportHashes);
    const routeIds = [...new Set(logs.filter((log) => reportHashSet.has(text(log.address_hash)))
      .map((log) => text(log.route_id)).filter(Boolean))];

    const [properties, members, routes, appointments] = await Promise.all([
      inBatches(reportHashes, async (batch) => asArray(await service.MasterProperty.filter(
        { address_hash: { $in: batch } }, '-created_date', BATCH * 4, 0, PROPERTY_FIELDS))),
      allPages(service.TeamMember, { manager_id: managerId }, ['id', 'user_id', 'name', 'email', 'manager_id'], 500, 20),
      inBatches(routeIds, async (batch) => asArray(await service.SavedRoute.filter(
        { id: { $in: batch } }, '-created_date', BATCH, 0, ['id', 'name', 'manager_id']))),
      inBatches(followUpHashes, async (batch) => asArray(await service.Appointment.filter(
        { manager_id: managerId, address_hash: { $in: batch } }, '-created_date', BATCH * 4, 0,
        ['address_hash', 'homeowner_name', 'phone', 'scheduled_date', 'created_date', 'manager_id']))),
    ]);

    const propertiesByHash = new Map();
    for (const property of properties) {
      const hash = text(property.address_hash);
      if (hash && !propertiesByHash.has(hash)) propertiesByHash.set(hash, property);
    }
    // A door logged before its record was re-hashed is found by its old hash.
    const missing = reportHashes.filter((hash) => !propertiesByHash.has(hash));
    for (const property of await inBatches(missing, async (batch) => asArray(await service.MasterProperty.filter(
      { legacy_hash: { $in: batch } }, '-created_date', BATCH * 4, 0, PROPERTY_FIELDS)))) {
      const hash = text(property.legacy_hash);
      if (hash && !propertiesByHash.has(hash)) propertiesByHash.set(hash, property);
    }
    const memberNameByUserId = new Map([[managerId, text(user.full_name) || text(user.email)]]);
    for (const member of members) {
      if (text(member.manager_id) !== managerId) continue;
      if (member.user_id) memberNameByUserId.set(text(member.user_id), text(member.name) || text(member.email));
    }
    const routeNameById = new Map(routes.filter((route) => text(route.manager_id) === managerId)
      .map((route) => [text(route.id), text(route.name)]));
    const appointmentsByHash = new Map();
    for (const appointment of appointments) {
      if (text(appointment.manager_id) !== managerId) continue;
      const hash = text(appointment.address_hash);
      if (!appointmentsByHash.has(hash)) appointmentsByHash.set(hash, []);
      appointmentsByHash.get(hash).push(appointment);
    }

    const rows = buildOutcomeReport({
      logs: logs.filter((log) => reportHashSet.has(text(log.address_hash))),
      statuses, from, to, propertiesByHash, memberNameByUserId, routeNameById, appointmentsByHash,
    });
    return Response.json({ success: true, manager_id: managerId, generated_at: new Date().toISOString(), truncated, rows });
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    if (status === 500) console.error('Team outcome report failed:', error);
    return Response.json({ error: error instanceof ReportError ? error.message : 'Unable to build this report. Please retry.' }, { status });
  }
});
