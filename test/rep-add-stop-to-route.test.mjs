import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

import { tenantManagerId, toEntityArray } from '../base44/shared/accountTenancy.js';
import { resolveTeamLeadAccess } from '../base44/shared/teamLeadAccess.js';
import { MAX_HOMES_PER_ROUTE } from '../base44/shared/routingBudgets.js';
import { addSavedRouteStop, applyRouteStopAddition, canAddStopToRoute, routeCanTakeProperty } from '../src/lib/routeStopAddition.js';
import {
  buildRouteStopAdditionUpdate,
  chooseInsertionPoint,
  hasRoutePoint,
  insertHashIntoRoute,
  isPropertyOnRoute,
  propertyRouteAliases,
  routeAcceptsNewStops,
} from '../base44/shared/routeStopInsertion.js';

const readSource = (relativePath) => fs.readFileSync(path.resolve(relativePath), 'utf8');
// A straight street running east, one door every ~0.01 degrees of longitude.
const stop = (hash, lng, lat = 28.3) => ({ address_hash: hash, lat, lng });

// Field request (Flotilla, Nov 2026): a rep knocks a house next to one on the
// route, sets the lead, and wants it on the route.
test('a neighbor lands right next to the closest stop, not at the end', () => {
  const route = [stop('a', -82.70), stop('b', -82.69), stop('c', -82.68), stop('d', -82.67)];
  const neighbor = { lat: 28.3001, lng: -82.6852 };
  const placement = chooseInsertionPoint(route, neighbor);
  assert.equal(placement.afterHash, 'b');
  // The detour is a few hundred feet, which is what the route's distance grows by.
  assert.ok(placement.addedMiles > 0 && placement.addedMiles < 0.1);

  const { hashes, added, position } = insertHashIntoRoute(route.map((s) => s.address_hash), 'new', { afterHash: 'b' });
  assert.equal(added, true);
  assert.equal(position, 2);
  assert.deepEqual(hashes, ['a', 'b', 'new', 'c', 'd']);
});

test('a door before the first stop goes first; past the last goes last', () => {
  const route = [stop('a', -82.70), stop('b', -82.69), stop('c', -82.68)];
  assert.equal(chooseInsertionPoint(route, { lat: 28.3, lng: -82.715 }).afterHash, null);
  assert.equal(chooseInsertionPoint(route, { lat: 28.3, lng: -82.665 }).afterHash, 'c');
  assert.deepEqual(insertHashIntoRoute(['a', 'b', 'c'], 'x', { afterHash: null }).hashes, ['x', 'a', 'b', 'c']);
});

test('no coordinates means append at the end', () => {
  const route = [stop('a', -82.70), stop('b', -82.69)];
  assert.equal(chooseInsertionPoint(route, { lat: null, lng: null }), null);
  assert.equal(chooseInsertionPoint([], { lat: 28.3, lng: -82.7 }), null);
  assert.deepEqual(insertHashIntoRoute(['a', 'b'], 'x', null).hashes, ['a', 'b', 'x']);
});

test('the stop hash comes from the route, so legacy-hash stops still anchor placement', () => {
  const route = [
    { address_hash: 'new-a', legacy_hash: 'old-a', lat: 28.3, lng: -82.70 },
    { address_hash: 'b', lat: 28.3, lng: -82.69 },
  ];
  const onRoute = new Set(['old-a', 'b']);
  const hashOf = (s) => propertyRouteAliases(s).find((alias) => onRoute.has(alias));
  assert.equal(chooseInsertionPoint(route, { lat: 28.3, lng: -82.6999 }, hashOf).afterHash, 'old-a');
});

test('a house already on the route is never added twice', () => {
  assert.equal(isPropertyOnRoute(['a', 'b'], { address_hash: 'b' }), true);
  assert.equal(isPropertyOnRoute(['a', 'old'], { address_hash: 'new', legacy_hash: 'old' }), true);
  assert.equal(isPropertyOnRoute(['a'], { address_hash: 'z' }), false);
  const result = insertHashIntoRoute(['a', 'b'], 'b', { afterHash: 'a' });
  assert.equal(result.added, false);
  assert.deepEqual(result.hashes, ['a', 'b']);
});

test('an after-stop removed by another device falls back to the end', () => {
  assert.deepEqual(insertHashIntoRoute(['a', 'c'], 'x', { afterHash: 'b' }).hashes, ['a', 'c', 'x']);
});

test('finished routes take no new stops', () => {
  assert.equal(routeAcceptsNewStops({ status: 'ACTIVE' }), true);
  assert.equal(routeAcceptsNewStops({ status: 'PENDING' }), true);
  assert.equal(routeAcceptsNewStops({}), true);
  assert.equal(routeAcceptsNewStops({ status: 'COMPLETED' }), false);
  assert.equal(routeAcceptsNewStops({ status: 'archived' }), false);
});

test('an added door clears the saved road path and grows the distance by the detour', () => {
  const route = {
    metrics: { house_count: 2, distance: 1.5, knocks: 4 },
    metadata: {
      anchor: { source: 'rep_base' },
      road_geometry: [[28.3, -82.7]],
      road_geometry_segments: [{ points: [] }],
      routing: { provider: 'osrm' },
      road_network_used: true,
      road_verification: { verdict: 'verified', verified: true, measured_road_miles: 1.5 },
    },
  };
  const update = buildRouteStopAdditionUpdate(route, ['a', 'new', 'b'], { addedMiles: 0.126 });
  assert.deepEqual(update.property_hashes, ['a', 'new', 'b']);
  assert.deepEqual(update.metrics, { house_count: 3, distance: 1.63, knocks: 4 });
  assert.deepEqual(update.metadata, {
    anchor: { source: 'rep_base' },
    road_network_used: false,
    road_verification: {
      verdict: 'unknown', verified: false, reason: 'route_stop_added',
      measured_road_miles: null, road_miles_saved: null,
    },
  });
  // The caller's route object is not edited in place.
  assert.equal(route.metadata.road_network_used, true);
  // An unmeasured or absurd detour leaves the estimate alone instead of inventing one.
  for (const addedMiles of [undefined, null, '', 'far', -1, 500]) {
    assert.equal(buildRouteStopAdditionUpdate(route, ['a', 'b', 'c'], { addedMiles }).metrics.distance, 1.5);
  }
  assert.equal(buildRouteStopAdditionUpdate({}, ['a']).metrics.distance, undefined);
});

test('a missing coordinate is not latitude zero', () => {
  assert.equal(hasRoutePoint({ lat: 28.3, lng: -82.7 }), true);
  assert.equal(hasRoutePoint({ lat: '28.3', lng: '-82.7' }), true);
  for (const point of [{ lat: null, lng: -82.7 }, { lat: 28.3, lng: '' }, { lat: 0, lng: 0 }, { lat: 91, lng: 0 }, {}, null]) {
    assert.equal(hasRoutePoint(point), false);
  }
  // A stop with no location never anchors where the new door lands.
  const route = [{ address_hash: 'a', lat: null, lng: -82.70 }, stop('b', -82.69), stop('c', -82.68)];
  assert.equal(chooseInsertionPoint(route, { lat: 28.3, lng: -82.6999 }).afterHash, null);
});

// ---- addStopToRoute backend, run against an in-memory team ----

const SERVICE_ACCOUNT = 'service+runtime-id@no-reply.base44.com';
const manager = { id: 'manager_1', email: 'Kevin@flotilla.example', app_role: 'manager' };
const rep = { id: 'rep_1', email: 'rep@flotilla.example', app_role: 'rep', team_manager_id: 'manager_1', team_member_id: 'member_1' };
const repMember = { id: 'member_1', manager_id: 'manager_1', user_id: 'rep_1', email: 'rep@flotilla.example', status: 'active' };
const baseRoute = () => ({
  id: 'route_1',
  manager_id: 'manager_1',
  assigned_to: 'member_1',
  status: 'ACTIVE',
  created_by: SERVICE_ACCOUNT,
  updated_date: '2026-11-30T15:00:00.000000',
  property_hashes: ['a', 'b', 'c'],
  metrics: { house_count: 3, distance: 2 },
  metadata: { road_geometry: [[28.3, -82.7]], road_network_used: true, road_verification: { verdict: 'verified', verified: true } },
});
const manualLead = (overrides = {}) => ({
  id: 'lead_1', address_hash: 'lead-hash', manager_id: 'manager_1', created_by: SERVICE_ACCOUNT,
  data_source: 'manual', lat: 28.3001, lng: -82.6852, ...overrides,
});
const outage = (status = 503) => Object.assign(new Error(`upstream connect error ${status} at db-7.internal`), { status });

function loadAddStop({
  user = rep,
  route = baseRoute(),
  members = [repMember],
  users = [manager],
  masterProperties = [],
  workspace = [],
  linkWrites = true,
  beforeWrite = null,
  routeGetError = null,
  masterPropertyError = null,
  sqlError = null,
  writeResult = null,
  versionNeverMatches = false,
  grants = [],
  grantError = null,
} = {}) {
  let handler;
  let stored = route ? structuredClone(route) : null;
  let version = 0;
  const calls = { updateMany: [], update: [], sql: [], logs: [], grantChecks: 0 };
  const touch = () => { version += 1; stored.updated_date = `2026-11-30T15:00:0${version}.000000`; };
  const sql = async (strings, ...values) => {
    const query = strings.join('?');
    calls.sql.push({ query, values });
    if (sqlError) throw sqlError;
    if (query.includes('INSERT INTO workspace_properties')) {
      const [managerEmail, routeId, propertyId] = values;
      const source = workspace.find((row) => String(row.id) === String(propertyId));
      if (linkWrites && source && !workspace.some((row) => row.id === source.id && row.user_email === managerEmail)) {
        workspace.push({ ...source, user_email: managerEmail, assigned_route_id: routeId });
      }
      return [];
    }
    const [emails, hashes] = values;
    return workspace.filter((row) => emails.includes(row.user_email)
      && (hashes.includes(row.address_hash) || hashes.includes(row.legacy_hash)));
  };
  const service = {
    entities: {
      SavedRoute: {
        get: async (id) => {
          if (routeGetError) throw routeGetError;
          if (!stored || stored.id !== id) throw Object.assign(new Error('Entity not found'), { status: 404 });
          return structuredClone(stored);
        },
        update: async (id, data) => { calls.update.push(data); Object.assign(stored, structuredClone(data)); touch(); return structuredClone(stored); },
        updateMany: async (query, operation) => {
          calls.updateMany.push({ query, operation });
          if (beforeWrite) beforeWrite(stored, touch, calls.updateMany.length - 1);
          if (writeResult) return writeResult;
          if (versionNeverMatches) return { success: true, updated: 0, has_more: false };
          const matches = Object.entries(query).every(([field, value]) => stored[field] === value);
          if (!matches) return { success: true, updated: 0, has_more: false };
          Object.assign(stored, structuredClone(operation.$set));
          touch();
          return { success: true, updated: 1, has_more: false };
        },
      },
      TeamMember: { get: async (id) => members.find((row) => row.id === id) || null },
      User: { get: async (id) => users.find((row) => row.id === id) || null },
      TeamLeadGrant: {
        filter: async (query) => {
          calls.grantChecks += 1;
          if (grantError) throw grantError;
          return grants.filter((row) => Object.entries(query).every(([field, value]) => row[field] === value));
        },
      },
      MasterProperty: {
        filter: async (query, _sort, limit) => {
          if (masterPropertyError) throw masterPropertyError;
          const field = Object.keys(query).find((key) => key !== 'manager_id');
          return masterProperties.filter((row) => query[field].$in.includes(row[field])
            && (!query.manager_id || row.manager_id === query.manager_id)).slice(0, limit);
        },
      },
    },
  };
  const source = ts.transpileModule(readSource('base44/functions/addStopToRoute/entry.ts'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText.replace(/^import .*;\s*$/gm, '');
  vm.runInNewContext(source, {
    createClientFromRequest: () => ({ auth: { me: async () => user }, asServiceRole: service }),
    neon: () => sql,
    tenantManagerId,
    toArray: toEntityArray,
    resolveTeamLeadAccess,
    MAX_HOMES_PER_ROUTE,
    buildRouteStopAdditionUpdate,
    hasRoutePoint,
    insertHashIntoRoute,
    isPropertyOnRoute,
    propertyRouteAliases,
    routeAcceptsNewStops,
    Deno: { env: { get: () => 'postgres://test' }, serve: (candidate) => { handler = candidate; } },
    Response,
    console: { error: (...args) => calls.logs.push(args.join(' ')), warn: (...args) => calls.logs.push(args.join(' ')), log() {} },
  });
  const add = async (body) => {
    const response = await handler({ json: async () => ({ route_id: 'route_1', ...body }) });
    return { status: response.status, body: await response.json() };
  };
  return { add, calls, route: () => stored, workspace };
}

test('a lead the rep just saved lands on the route next to its neighbor', async () => {
  const { add, calls, route } = loadAddStop({ masterProperties: [manualLead()] });
  const { status, body } = await add({ address_hash: 'lead-hash', after_hash: 'b', added_miles: 0.04 });
  assert.equal(status, 200);
  assert.deepEqual(body, { success: true, added: true, route_id: 'route_1', address_hash: 'lead-hash', position: 3, house_count: 4 });
  assert.deepEqual(route().property_hashes, ['a', 'b', 'lead-hash', 'c']);
  assert.deepEqual(route().metrics, { house_count: 4, distance: 2.04 });
  // The old road path was drawn without this door.
  assert.equal(route().metadata.road_geometry, undefined);
  assert.equal(route().metadata.road_network_used, false);
  assert.equal(route().metadata.road_verification.reason, 'route_stop_added');
  // One conditional write on the version that was read; no blind overwrite.
  assert.equal(calls.update.length, 0);
  assert.deepEqual({ ...calls.updateMany[0].query }, { id: 'route_1', manager_id: 'manager_1', updated_date: '2026-11-30T15:00:00.000000' });

  const again = await add({ address_hash: 'lead-hash' });
  assert.deepEqual(again.body, { success: true, added: false, already_on_route: true, route_id: 'route_1' });
  assert.deepEqual(route().property_hashes, ['a', 'b', 'lead-hash', 'c']);
});

test('a door only the rep could load is refused, so the route never breaks for the manager', async () => {
  for (const record of [
    manualLead({ manager_id: 'other_team' }),                          // another company's lead
    manualLead({ manager_id: undefined }),                             // untagged
    manualLead({ data_source: 'provider' }),                           // not a team record source
    manualLead({ created_by: 'rep@flotilla.example' }),                // only its creator can load it
    manualLead({ created_by: 'outsider@example.com', manager_id: 'manager_1' }), // forged team tag
    manualLead({ lat: null }),                                         // nothing to put on the map
  ]) {
    const { add, route, calls } = loadAddStop({ masterProperties: [record] });
    const { status, body } = await add({ address_hash: 'lead-hash' });
    assert.equal(status, 403);
    assert.equal(body.error, 'property_not_in_workspace');
    assert.deepEqual(route().property_hashes, ['a', 'b', 'c']);
    assert.equal(calls.updateMany.length, 0);
  }
  // Records the whole team loads are accepted: imports, and ones the manager created.
  for (const record of [
    manualLead({ data_source: 'csv_import' }),
    manualLead({ created_by: 'kevin@flotilla.example', manager_id: undefined, data_source: undefined }),
  ]) {
    const { add } = loadAddStop({ masterProperties: [record] });
    assert.equal((await add({ address_hash: 'lead-hash' })).body.added, true);
  }
});

test("a pulled house in the team's map data is added without touching the property database", async () => {
  const { add, calls, route } = loadAddStop({
    workspace: [{ id: 501, address_hash: 'pulled-new', legacy_hash: 'pulled-old', user_email: 'Kevin@flotilla.example' }],
  });
  const { body } = await add({ address_hash: 'pulled-old', after_hash: null });
  // The route stores the current hash even when the app sent the older alias.
  assert.equal(body.address_hash, 'pulled-new');
  assert.deepEqual(route().property_hashes, ['pulled-new', 'a', 'b', 'c']);
  assert.equal(calls.sql.some((call) => call.query.includes('INSERT')), false);
  // Same lookup route loading uses: exact workspace owner, and only houses with a location.
  assert.match(calls.sql[0].query, /wp\.user_email = ANY\(/);
  assert.match(calls.sql[0].query, /p\.lat IS NOT NULL\s+AND p\.lng IS NOT NULL/);
});

test("a house only in the rep's own pulled data is shared with the manager's map before it is added", async () => {
  const { add, calls, route, workspace } = loadAddStop({
    workspace: [{ id: 502, address_hash: 'rep-pulled', legacy_hash: null, user_email: 'rep@flotilla.example' }],
  });
  const { status, body } = await add({ address_hash: 'rep-pulled' });
  assert.equal(status, 200);
  assert.equal(body.added, true);
  assert.deepEqual(route().property_hashes, ['a', 'b', 'c', 'rep-pulled']);
  const insert = calls.sql.find((call) => call.query.includes('INSERT INTO workspace_properties'));
  assert.deepEqual(insert.values, ['Kevin@flotilla.example', 'route_1', 502]);
  assert.match(insert.query, /ON CONFLICT \(property_id, user_email\) DO NOTHING/);
  assert.equal(workspace.some((row) => row.id === 502 && row.user_email === 'Kevin@flotilla.example'), true);
  // The link is written before the route, so a route never points at a house the manager cannot load.
  assert.ok(calls.sql.indexOf(insert) >= 0 && calls.updateMany.length === 1);
});

test('if that share cannot be confirmed the house is not added', async () => {
  const { add, route } = loadAddStop({
    linkWrites: false,
    workspace: [{ id: 502, address_hash: 'rep-pulled', legacy_hash: null, user_email: 'rep@flotilla.example' }],
  });
  const { status, body } = await add({ address_hash: 'rep-pulled' });
  assert.equal(status, 503);
  assert.equal(body.error, 'workspace_link_failed');
  assert.deepEqual(route().property_hashes, ['a', 'b', 'c']);
});

test('a route changed from another device is re-read, never overwritten', async () => {
  const { add, calls, route } = loadAddStop({
    masterProperties: [manualLead()],
    // The manager adds a door and renames the route after this request read it.
    beforeWrite: (stored, touch, attempt) => {
      if (attempt > 0) return;
      stored.property_hashes = [...stored.property_hashes, 'managers-door'];
      stored.name = 'Renamed by manager';
      touch();
    },
  });
  const { body } = await add({ address_hash: 'lead-hash', after_hash: 'a' });
  assert.equal(body.added, true);
  assert.equal(calls.updateMany.length, 2);
  assert.deepEqual(route().property_hashes, ['a', 'lead-hash', 'b', 'c', 'managers-door']);
  assert.equal(route().name, 'Renamed by manager');
  assert.equal(body.house_count, 5);
});

test('a route that keeps changing reports busy instead of guessing', async () => {
  const { add, calls, route } = loadAddStop({
    masterProperties: [manualLead()],
    // Every attempt loses the race to another writer.
    beforeWrite: (stored, touch, attempt) => {
      stored.property_hashes = [...stored.property_hashes, `other-${attempt}`];
      touch();
    },
  });
  const { status, body } = await add({ address_hash: 'lead-hash' });
  assert.equal(status, 409);
  assert.equal(body.error, 'route_busy');
  assert.equal(calls.updateMany.length, 4);
  // Nothing the other writer saved was lost, and the door was not half-added.
  assert.deepEqual(route().property_hashes, ['a', 'b', 'c', 'other-0', 'other-1', 'other-2', 'other-3']);
});

test('a write the database does not confirm is reported, not assumed', async () => {
  for (const writeResult of [{ success: false }, { success: true, updated: 2, has_more: false }, {}]) {
    const { add, route } = loadAddStop({ masterProperties: [manualLead()], writeResult });
    const { status, body } = await add({ address_hash: 'lead-hash' });
    assert.equal(status, 503);
    assert.equal(body.error, 'route_write_unconfirmed');
    assert.deepEqual(route().property_hashes, ['a', 'b', 'c']);
  }
});

// The conditional write is new and has only run against a stand-in database.
// If the real one never matches a route on its version, reps must still be able
// to add a door, and a real conflict must still be respected.
test('a version check that never matches an unchanged route does not lock reps out', async () => {
  const { add, calls, route } = loadAddStop({ masterProperties: [manualLead()], versionNeverMatches: true });
  const { status, body } = await add({ address_hash: 'lead-hash', after_hash: 'a' });
  assert.equal(status, 200);
  assert.equal(body.added, true);
  assert.deepEqual(route().property_hashes, ['a', 'lead-hash', 'b', 'c']);
  // One conditional try, then one direct write once the route read back unchanged.
  assert.equal(calls.updateMany.length, 1);
  assert.equal(calls.update.length, 1);
  assert.ok(calls.logs.some((line) => line.includes('conditional write did not match')));
});

test('a very old route with no version is written, then read back', async () => {
  const { add, calls, route } = loadAddStop({ masterProperties: [manualLead()], route: { ...baseRoute(), updated_date: undefined } });
  assert.equal((await add({ address_hash: 'lead-hash' })).body.added, true);
  assert.equal(calls.updateMany.length, 0);
  assert.deepEqual(route().property_hashes, ['a', 'b', 'c', 'lead-hash']);
});

test('only the rep the route is assigned to, or its manager, can add to it', async () => {
  const lead = { masterProperties: [manualLead()] };
  const refused = async (options, status, error) => {
    const { add, route } = loadAddStop({ ...lead, ...options });
    const result = await add({ address_hash: 'lead-hash' });
    assert.equal(result.status, status);
    assert.equal(result.body.error, error);
    if (route()) assert.deepEqual(route().property_hashes, ['a', 'b', 'c']);
  };
  // A teammate cannot claim someone else's roster row by editing their own profile.
  const teammate = { id: 'rep_2', email: 'other@flotilla.example', app_role: 'rep', team_manager_id: 'manager_1', team_member_id: 'member_1' };
  await refused({ user: teammate }, 403, 'not_assigned');
  await refused({ user: teammate, members: [{ ...repMember, user_id: '' }] }, 403, 'not_assigned');
  await refused({ members: [{ ...repMember, status: 'inactive' }] }, 403, 'not_assigned');
  await refused({ members: [{ ...repMember, manager_id: 'other_team' }] }, 403, 'not_assigned');
  await refused({ route: { ...baseRoute(), assigned_to: '' } }, 403, 'not_assigned');
  // Another company's route looks like it does not exist.
  await refused({ user: { ...rep, team_manager_id: 'other_team' } }, 404, 'route_not_found');
  await refused({ route: null }, 404, 'route_not_found');
  await refused({ route: { ...baseRoute(), status: 'COMPLETED' } }, 409, 'route_closed');

  for (const options of [
    {},                                                                  // linked roster row
    { members: [{ ...repMember, user_id: '' }] },                        // invitation with the rep's email, not linked yet
    { route: { ...baseRoute(), assigned_to: 'rep_1' } },                 // assigned by account id
    { user: manager, route: { ...baseRoute(), assigned_to: '' } },       // the manager, on their own route
  ]) {
    const { add } = loadAddStop({ ...lead, ...options });
    assert.equal((await add({ address_hash: 'lead-hash' })).body.added, true);
  }
});

test('an outage is a retryable error, never "not in your records", and leaks no internals', async () => {
  for (const options of [
    { routeGetError: outage(503) },
    { masterProperties: [manualLead()], masterPropertyError: outage(429) },
    { sqlError: new Error('connection to db-7.internal:5432 refused') },
  ]) {
    const { add, calls } = loadAddStop(options);
    const { status, body } = await add({ address_hash: 'lead-hash' });
    assert.equal(status, 503);
    assert.equal(body.error, 'temporarily_unavailable');
    assert.doesNotMatch(JSON.stringify(body), /db-7|upstream|refused/);
    assert.equal(calls.updateMany.length, 0);
  }
  // Bad requests are told what is wrong.
  const { add } = loadAddStop();
  assert.equal((await add({ route_id: '' , address_hash: 'x' })).status, 400);
  assert.equal((await add({})).body.error, 'missing_property');
});

test('a full route takes no more doors', async () => {
  const hashes = Array.from({ length: MAX_HOMES_PER_ROUTE }, (_, index) => `stop-${index}`);
  const { add, route } = loadAddStop({ masterProperties: [manualLead()], route: { ...baseRoute(), property_hashes: hashes } });
  const { status, body } = await add({ address_hash: 'lead-hash' });
  assert.equal(status, 409);
  assert.equal(body.error, 'route_full');
  assert.equal(route().property_hashes.length, MAX_HOMES_PER_ROUTE);
});

test('reps reach it from the Add as Lead form and from the house card', () => {
  const dialog = readSource('src/components/search/AddLeadFromAddressDialog.jsx');
  const search = readSource('src/components/rep/RepUnifiedSearch.jsx');
  const sheet = readSource('src/components/rep/PropertyDetailSheet.jsx');
  const repHome = readSource('src/pages/RepHome.jsx');

  assert.match(dialog, /Add to my route/);
  assert.match(dialog, /useState\(true\)/);
  assert.match(dialog, /addToRoute: Boolean\(routeOption\) && addToRoute/);
  assert.match(search, /if \(addToRoute\) \{\s*\/\/[^\n]*\n\s*onAddToRoute\?\.\(property\);/);

  assert.match(sheet, /\{onAddToRoute && \(/);
  assert.match(sheet, /Add to my route/);

  assert.match(repHome, /base44\.functions\.invoke\('addStopToRoute'/);
  assert.match(repHome, /routeForNewLeads=\{canAddStopsToActiveRoute \? \{ name: activeRoute\?\.name \} : null\}/);
  assert.match(repHome, /!isPropertyOnRoute\(activeRoute\?\.property_hashes, selectedProperty\)/);
  assert.match(repHome, /queryClient\.invalidateQueries\(\{ queryKey: \['myRoutes'\] \}\)/);
});

// ---- The Run Route tab (the map page reps and managers share) ----

// Field report (Flotilla, Dec 2026): a canvasser made Team Lead could not
// update the team's routes.
test('a verified Team Lead can add a house to any route on their team', async () => {
  const lead = { id: 'rep_2', email: 'lead@flotilla.example', app_role: 'rep', team_manager_id: 'manager_1', team_lead: true };
  const leadMember = { id: 'member_2', manager_id: 'manager_1', user_id: 'rep_2', email: 'lead@flotilla.example', status: 'active' };
  const grant = { id: 'grant_1', user_id: 'rep_2', manager_id: 'manager_1', team_member_id: 'member_2', active: true };
  const team = { user: lead, users: [manager, lead], members: [repMember, leadMember], masterProperties: [manualLead()] };
  const attempt = async (options) => {
    const { add, route, calls } = loadAddStop({ ...team, grants: [grant], ...options });
    const result = await add({ address_hash: 'lead-hash', after_hash: 'b' });
    return { ...result, hashes: route().property_hashes, grantChecks: calls.grantChecks };
  };

  // A teammate's route, and one nobody is assigned to yet.
  const added = await attempt({});
  assert.equal(added.status, 200);
  assert.deepEqual(added.hashes, ['a', 'b', 'lead-hash', 'c']);
  assert.equal((await attempt({ route: { ...baseRoute(), assigned_to: '' } })).body.added, true);

  // The grant decides, never the profile: no grant, a withdrawn grant, a grant
  // for another person or team, or a lead no longer on the roster is a rep.
  for (const options of [
    { grants: [] },
    { grants: [{ ...grant, active: false }] },
    { grants: [{ ...grant, user_id: 'rep_9' }] },
    { grants: [{ ...grant, manager_id: 'other_team' }] },
    { members: [repMember, { ...leadMember, status: 'inactive' }] },
    { members: [repMember, { ...leadMember, user_id: 'rep_9' }] },
  ]) {
    const refused = await attempt(options);
    assert.equal(refused.status, 403, JSON.stringify(options));
    assert.equal(refused.body.error, 'not_assigned');
    assert.deepEqual(refused.hashes, ['a', 'b', 'c']);
  }
  // Another company's route still looks like it does not exist.
  assert.equal((await attempt({ route: { ...baseRoute(), manager_id: 'other_team' } })).body.error, 'route_not_found');
  // A finished route takes no houses from anyone.
  assert.equal((await attempt({ route: { ...baseRoute(), status: 'COMPLETED' } })).body.error, 'route_closed');
  // "Could not check" is a retry, never a silent demotion to rep.
  const busy = await attempt({ grantError: outage() });
  assert.equal(busy.status, 503);
  assert.equal(busy.body.error, 'temporarily_unavailable');
  assert.deepEqual(busy.hashes, ['a', 'b', 'c']);

  // The rep a route is assigned to never pays for the Team Lead check.
  const own = loadAddStop({ masterProperties: [manualLead()], grants: [grant] });
  assert.equal((await own.add({ address_hash: 'lead-hash' })).body.added, true);
  assert.equal(own.calls.grantChecks, 0);
});

test('add-to-route is offered to the assigned rep and the owning manager, on open routes only', () => {
  const route = { id: 'route_1', manager_id: 'manager_1', assigned_to: 'member_1', status: 'ACTIVE' };
  const repScope = { userId: 'rep_1', managerAccount: false, assigneeIds: ['rep_1', 'member_1'] };
  assert.equal(canAddStopToRoute(route, repScope), true);
  assert.equal(canAddStopToRoute({ ...route, assigned_to: 'rep_1' }, repScope), true);
  assert.equal(canAddStopToRoute(route, { userId: 'manager_1', managerAccount: true, assigneeIds: ['manager_1'] }), true);
  // A teammate's route, an unassigned route, and another team's manager get no button.
  assert.equal(canAddStopToRoute({ ...route, assigned_to: 'member_2' }, repScope), false);
  assert.equal(canAddStopToRoute({ ...route, assigned_to: '' }, repScope), false);
  assert.equal(canAddStopToRoute(route, { userId: 'manager_2', managerAccount: true, assigneeIds: ['manager_2'] }), false);
  // A Team Lead gets it on every route of their manager's team, and no other.
  const leadScope = { userId: 'rep_2', managerAccount: true, teamLead: true, managerId: 'manager_1', assigneeIds: ['rep_2', 'member_2'] };
  assert.equal(canAddStopToRoute(route, leadScope), true);
  assert.equal(canAddStopToRoute({ ...route, assigned_to: '' }, leadScope), true);
  assert.equal(canAddStopToRoute({ ...route, manager_id: 'manager_2' }, leadScope), false);
  assert.equal(canAddStopToRoute({ ...route, status: 'COMPLETED' }, leadScope), false);
  assert.equal(canAddStopToRoute(route, { ...leadScope, managerId: '' }), false);
  // A rep whose id happens to equal manager_id is still not the manager.
  assert.equal(canAddStopToRoute({ ...route, assigned_to: '' }, { userId: 'manager_1', managerAccount: false, assigneeIds: ['manager_1'] }), false);
  for (const closed of [{ status: 'COMPLETED' }, { status: 'ARCHIVED' }, { isSaved: false }, { id: '' }]) {
    assert.equal(canAddStopToRoute({ ...route, ...closed }, repScope), false);
  }
  assert.equal(canAddStopToRoute(route, null), false);

  assert.equal(routeCanTakeProperty({ property_hashes: ['a'] }, { address_hash: 'z' }), true);
  assert.equal(routeCanTakeProperty({ property_hashes: ['a', 'old'] }, { address_hash: 'new', legacy_hash: 'old' }), false);
  assert.equal(routeCanTakeProperty({ property_hashes: ['a'] }, {}), false);
  // A route object with no saved stop list yet is never offered.
  assert.equal(routeCanTakeProperty({ id: 'route_1', properties: [{ address_hash: 'a' }] }, { address_hash: 'z' }), false);
  assert.equal(routeCanTakeProperty(null, { address_hash: 'z' }), false);
});

test('the Run Route tab sends the house to the backend and shows exactly what was saved', async () => {
  const route = {
    id: 'route_1', name: 'LakeWest', property_hashes: ['a', 'old-b', 'c'], metrics: { house_count: 3, distance: 2 },
    properties: [stop('a', -82.70), { address_hash: 'b', legacy_hash: 'old-b', lat: 28.3, lng: -82.69 }, stop('c', -82.68)],
  };
  const house = { address_hash: 'house-old', lat: 28.3001, lng: -82.6852, full_address: '12 Neighbor St' };
  const invoked = [];
  const client = {
    functions: { invoke: async (name, body) => { invoked.push({ name, body }); return { data: { success: true, added: true, address_hash: 'house-new' } }; } },
    entities: { SavedRoute: { get: async () => ({ id: 'route_1', property_hashes: ['a', 'old-b', 'house-new', 'c'], metrics: { house_count: 4, distance: 2.03 } }) } },
  };
  const result = await addSavedRouteStop({ route, property: house, client });
  assert.equal(invoked[0].name, 'addStopToRoute');
  assert.equal(invoked[0].body.route_id, 'route_1');
  assert.equal(invoked[0].body.address_hash, 'house-old');
  // Placed after the nearest stop, named by the hash the route actually stores.
  assert.equal(invoked[0].body.after_hash, 'old-b');
  assert.ok(invoked[0].body.added_miles > 0 && invoked[0].body.added_miles < 0.1);
  assert.equal(result.alreadyOnRoute, false);
  assert.equal(result.addressHash, 'house-new');

  const open = applyRouteStopAddition({ ...route, allProperties: route.properties }, result.savedRoute, house, result.addressHash);
  assert.deepEqual(open.property_hashes, ['a', 'old-b', 'house-new', 'c']);
  assert.deepEqual(open.properties.map((item) => item.full_address || item.address_hash), ['a', 'b', '12 Neighbor St', 'c']);
  assert.deepEqual(open.allProperties.map((item) => item.address_hash), ['a', 'b', 'house-new', 'c']);
  assert.equal(open.houseCount, 4);
  assert.equal(open.totalDistance, 2.03);
  assert.equal(open.name, 'LakeWest');
  // The original objects are untouched.
  assert.equal(house.address_hash, 'house-old');
  assert.equal(route.properties.length, 3);

  await assert.rejects(addSavedRouteStop({ route: { ...route, isSaved: false }, property: house, client }), /Save this route/);
  // Once the backend has added it, a failed reload says so instead of "could not be added".
  const unreadable = { ...client, entities: { SavedRoute: { get: async () => null } } };
  await assert.rejects(addSavedRouteStop({ route, property: house, client: unreadable }), /was added, but the route could not be reloaded/);
  const offline = { ...client, entities: { SavedRoute: { get: async () => { throw new Error('Network Error'); } } } };
  await assert.rejects(addSavedRouteStop({ route, property: house, client: offline }), /was added, but the route could not be reloaded/);
});

test('the Run Route tab offers it from Add as Lead and from the house card', () => {
  const home = readSource('src/pages/Home.jsx');
  const search = readSource('src/components/search/HomeUnifiedSearch.jsx');
  const sheet = readSource('src/components/map/ManagerPropertyDetailSheet.jsx');
  const button = readSource('src/components/routes/AddRouteStopButton.jsx');

  assert.match(home, /canAddStopToRoute\(activeRoute, savedRouteScope\)/);
  assert.match(home, /routeForNewLeads=\{canAddStopsToActiveRoute \? \{ name: activeRoute\?\.name \} : null\}/);
  assert.match(home, /canAddToRoute=\{canAddStopsToActiveRoute\}/);
  assert.match(home, /onRouteStopAdded=\{handleRouteStopAdded\}/);
  assert.match(search, /routeOption=\{routeForNewLeads && onAddToRoute \? routeForNewLeads : null\}/);
  assert.match(search, /if \(addToRoute\) \{\s*\/\/[^\n]*\n\s*onAddToRoute\?\.\(property\);/);
  assert.match(sheet, /\{canAddToRoute && routeCanTakeProperty\(route, selectedProperty\) && \(/);
  assert.match(sheet, /<AddRouteStopButton compact route=\{route\} property=\{selectedProperty\}/);
  // In the header, above the scrolling details, where a phone shows it without scrolling.
  assert.ok(sheet.indexOf('<AddRouteStopButton') < sheet.indexOf('<ScrollArea'));
  assert.match(button, /routeCanTakeProperty\(route, property\)/);
  assert.match(button, /error\?\.response\?\.data\?\.message/);
});
