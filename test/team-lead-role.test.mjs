import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

import {
  isTransientDataRead, requireTeamLeadAccess, resolveTeamLeadAccess, resolveTeamAssignee,
} from '../base44/shared/teamLeadAccess.js';
import { isValidRoutePoint } from '../base44/shared/routeBounds.js';
import { MAX_HOMES_PER_ROUTE } from '../base44/shared/routingBudgets.js';
import {
  TEAM_LEAD_DENIED_EVENT,
  createTeamLeadSavedRouteEntity,
  installTeamLeadRouteGateway,
  isTeamLeadUser,
  setTeamLeadRouteMode,
  teamLeadAccessDenied,
  teamLeadRouteModeActive,
} from '../src/lib/teamLeadMode.js';
import { MAP_ROUTE_METADATA_KEYS } from '../src/lib/mapRouteFields.js';
import { buildRepRouteScope, buildSavedRouteQueryFilters, routeIsVisibleInKnock } from '../src/components/rep/repRouteCollection.js';

const read = (relativePath) => fs.readFileSync(path.resolve(relativePath), 'utf8');

// Field request (Flotilla, Nov 2026): give some canvassers manager functions —
// see the team and add/update routes — without moving them off the team.
const manager = { id: 'kevin', email: 'kevin@flotilla.test', app_role: 'manager', full_name: 'Kevin' };
const lead = { id: 'lead-user', email: 'lead@flotilla.test', app_role: 'rep', team_manager_id: 'kevin', team_lead: true };
const leadMember = { id: 'tm-lead', manager_id: 'kevin', user_id: 'lead-user', email: 'lead@flotilla.test', status: 'active', name: 'Lead' };
const grant = { id: 'g1', manager_id: 'kevin', user_id: 'lead-user', team_member_id: 'tm-lead', active: true };

function service({ users = {}, members = {}, grants = [] } = {}) {
  return {
    entities: {
      User: { get: async (id) => users[id] || null },
      TeamMember: {
        get: async (id) => members[id] || null,
        filter: async (query) => Object.values(members).filter((m) => (
          Object.entries(query).every(([key, value]) => m[key] === value)
        )),
      },
      TeamLeadGrant: {
        filter: async (query) => grants.filter((g) => (
          Object.entries(query).every(([key, value]) => g[key] === value)
        )),
      },
    },
  };
}

const happy = () => service({
  users: { kevin: manager, 'lead-user': lead },
  members: { 'tm-lead': leadMember },
  grants: [grant],
});

test('an active grant from the manager makes a rep a Team Lead of that team only', async () => {
  const access = await resolveTeamLeadAccess(happy(), { id: 'lead-user' });
  assert.equal(access.managerId, 'kevin');
  assert.equal(access.member.id, 'tm-lead');
  assert.equal(access.manager.id, 'kevin');
});

test('the self-editable profile flag alone grants nothing', async () => {
  const svc = service({ users: { kevin: manager, 'lead-user': lead }, members: { 'tm-lead': leadMember }, grants: [] });
  assert.equal(await resolveTeamLeadAccess(svc, { id: 'lead-user' }), null);
});

test('revoked, mismatched or tampered grants grant nothing', async () => {
  const cases = [
    { grants: [{ ...grant, active: false }] },
    { grants: [{ ...grant, manager_id: 'other-manager' }] },
    // The rep pointed their profile at another manager.
    { users: { kevin: manager, 'lead-user': { ...lead, team_manager_id: 'other-manager' } } },
    // The TeamMember seat was deactivated or moved.
    { members: { 'tm-lead': { ...leadMember, status: 'inactive' } } },
    { members: { 'tm-lead': { ...leadMember, manager_id: 'other-manager' } } },
    // The "manager" is not actually a manager account.
    { users: { kevin: { ...manager, app_role: 'rep' }, 'lead-user': lead } },
    // Managers are never "Team Leads" of someone else.
    { users: { kevin: manager, 'lead-user': { ...lead, app_role: 'manager' } } },
  ];
  for (const overrides of cases) {
    const svc = service({
      users: overrides.users || { kevin: manager, 'lead-user': lead },
      members: overrides.members || { 'tm-lead': leadMember },
      grants: overrides.grants || [grant],
    });
    assert.equal(await resolveTeamLeadAccess(svc, { id: 'lead-user' }), null, JSON.stringify(overrides));
  }
});

test('a lookup failure fails closed', async () => {
  const broken = { entities: { User: { get: async () => { throw new Error('down'); } } } };
  assert.equal(await resolveTeamLeadAccess(broken, { id: 'lead-user' }), null);
  assert.equal(await resolveTeamLeadAccess({ entities: { User: { get: async () => lead } } }, { id: 'lead-user' }), null);
});

const outage = (status) => Object.assign(new Error(`upstream ${status}`), { status });

test('an outage is "try again", never "you are not a Team Lead"', async () => {
  // Each read in turn times out, is rate limited, or hits a server error.
  for (const failing of ['User', 'TeamLeadGrant', 'TeamMember']) {
    for (const status of [408, 429, 503]) {
      const svc = happy();
      const original = svc.entities[failing];
      svc.entities[failing] = { ...original, get: async () => { throw outage(status); }, filter: async () => { throw outage(status); } };
      // The gateway decides whether a Team Lead sees anything at all.
      await assert.rejects(requireTeamLeadAccess(svc, { id: 'lead-user' }), (error) => error.status === 503 && error.code === 'temporarily_unavailable');
      // Elsewhere an ordinary rep or manager is never failed by this feature...
      assert.equal(await resolveTeamLeadAccess(svc, { id: 'lead-user' }), null);
      // ...but an account that is shown as a Team Lead gets a retry, not an empty map.
      await assert.rejects(resolveTeamLeadAccess(svc, { id: 'lead-user', team_lead: true }), (error) => error.status === 503);
    }
  }
  // A real "no" stays a 403 the app can act on.
  const noGrant = service({ users: { kevin: manager, 'lead-user': lead }, members: { 'tm-lead': leadMember }, grants: [] });
  await assert.rejects(requireTeamLeadAccess(noGrant, { id: 'lead-user', team_lead: true }), (error) => error.status === 403 && error.code === 'team_lead_required');
  assert.equal((await requireTeamLeadAccess(happy(), { id: 'lead-user' })).managerId, 'kevin');
  assert.equal(isTransientDataRead({ status: 404 }), false);
  assert.equal(isTransientDataRead({ response: { status: 500 } }), true);
});

test('a manager is never looked up as a Team Lead', async () => {
  let reads = 0;
  const counting = { entities: { User: { get: async () => { reads += 1; return manager; } } } };
  assert.equal(await resolveTeamLeadAccess(counting, manager), null);
  assert.equal(await resolveTeamLeadAccess(counting, { id: 'owner', is_owner: true }), null);
  assert.equal(reads, 0);
});

test('Team Leads assign only to active members of their own team', async () => {
  const svc = service({
    users: { kevin: manager },
    members: {
      rep1: { id: 'rep1', manager_id: 'kevin', user_id: 'u1', status: 'active', name: 'Rep One' },
      gone: { id: 'gone', manager_id: 'kevin', user_id: 'u2', status: 'inactive', name: 'Gone' },
      other: { id: 'other', manager_id: 'someone-else', user_id: 'u3', status: 'active', name: 'Other' },
    },
  });
  assert.deepEqual(await resolveTeamAssignee(svc, 'kevin', 'rep1'), { id: 'rep1', name: 'Rep One' });
  assert.deepEqual(await resolveTeamAssignee(svc, 'kevin', 'kevin'), { id: 'kevin', name: 'Kevin' });
  assert.equal(await resolveTeamAssignee(svc, 'kevin', 'gone'), null);
  assert.equal(await resolveTeamAssignee(svc, 'kevin', 'other'), null);
});

function gatewayHarness({ access = { managerId: 'kevin' }, accessError = null, routes = {}, members = {}, routeGet = null, authUser = lead } = {}) {
  const writes = [];
  const reads = [];
  const logs = [];
  let handler;
  const source = ts.transpileModule(read('base44/functions/teamLeadRoutes/entry.ts'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText.replace(/^import .*;\s*$/gm, '').replace(/^export\s+/gm, '');
  const svc = {
    entities: {
      SavedRoute: {
        get: async (id) => (routeGet ? routeGet(id) : routes[id] || null),
        // Like Base44: with a field list, a row carries only those fields.
        filter: async (query, sort, limit, skip, fields) => {
          reads.push({ query, fields });
          const rows = Object.values(routes).filter((r) => r.manager_id === query.manager_id);
          return fields ? rows.map((r) => Object.fromEntries(fields.filter((f) => f in r).map((f) => [f, r[f]]))) : rows;
        },
        update: async (id, data) => { writes.push({ op: 'update', id, data }); return { ...routes[id], ...data }; },
        delete: async (id) => { writes.push({ op: 'delete', id }); return { success: true }; },
        updateMany: async (query, update) => { writes.push({ op: 'updateMany', query, update }); return { success: true, updated: 1, has_more: false }; },
      },
      TeamMember: { get: async (id) => members[id] || null, filter: async () => [] },
      User: {
        get: async (id) => (id === 'kevin' ? manager : null),
        update: async (id, data) => { writes.push({ op: 'userUpdate', id, data }); return { id, ...data }; },
      },
    },
  };
  vm.runInNewContext(source, {
    Response, MAX_HOMES_PER_ROUTE, isValidRoutePoint, isTransientDataRead,
    console: { ...console, error: (...args) => logs.push(args.join(' ')), warn: (...args) => logs.push(args.join(' ')) },
    createClientFromRequest: () => ({ auth: { me: async () => authUser }, asServiceRole: svc }),
    requireTeamLeadAccess: async () => {
      if (accessError) throw accessError;
      if (!access) throw Object.assign(new Error('Team Lead access is required for this.'), { status: 403, code: 'team_lead_required' });
      return access;
    },
    resolveTeamAssignee,
    Deno: { serve: (fn) => { handler = fn; } },
  });
  const call = async (body) => {
    const response = await handler(new Request('https://x.test', { method: 'POST', body: JSON.stringify(body) }));
    return { status: response.status, data: await response.json() };
  };
  return { call, writes, reads, logs };
}

const kevinRoute = { id: 'r1', manager_id: 'kevin', name: 'LakeWest', property_hashes: ['a', 'b'], metadata: { anchor: { source: 'custom', record_id: 'x' }, precision_area: { job_id: 'j1' } } };
const otherRoute = { id: 'r2', manager_id: 'someone-else', name: 'Not yours', property_hashes: ['z'] };

test('the gateway keeps every read inside the manager workspace', async () => {
  const { call } = gatewayHarness({ routes: { r1: kevinRoute, r2: otherRoute } });
  const listed = await call({ op: 'filter', query: {}, limit: 50 });
  assert.deepEqual(listed.data.items.map((r) => r.id), ['r1']);
  const spoofed = await call({ op: 'filter', query: { manager_id: 'someone-else' } });
  assert.deepEqual(spoofed.data.items, []);
  assert.equal((await call({ op: 'get', id: 'r2' })).status, 404);
  assert.equal((await call({ op: 'get', id: 'r1' })).data.item.id, 'r1');
});

test('the gateway refuses anyone without a verified grant', async () => {
  const { call, writes } = gatewayHarness({ access: null, routes: { r1: kevinRoute } });
  const refused = await call({ op: 'filter', query: {} });
  assert.equal(refused.status, 403);
  // The code the app keys on to fall back to ordinary rep access.
  assert.equal(refused.data.error, 'team_lead_required');
  assert.equal((await call({ op: 'update', id: 'r1', data: { name: 'x' } })).status, 403);
  // No route was touched; the only writes clear the stale profile flag that sent the app here.
  assert.deepEqual(writes.filter((write) => write.op !== 'userUpdate'), []);
  assert.deepEqual(JSON.parse(JSON.stringify(writes[0])), { op: 'userUpdate', id: 'lead-user', data: { team_lead: false } });

  // An account without the flag has nothing to clear.
  const plainRep = gatewayHarness({ access: null, routes: { r1: kevinRoute }, authUser: { ...lead, team_lead: false } });
  assert.equal((await plainRep.call({ op: 'filter', query: {} })).status, 403);
  assert.deepEqual(plainRep.writes, []);
});

test('a gateway outage is retryable, clears nothing, and hides internals', async () => {
  const unavailable = Object.assign(new Error('FirstKnock is busy right now. Please try again in a moment.'), { status: 503, code: 'temporarily_unavailable' });
  const checking = gatewayHarness({ accessError: unavailable, routes: { r1: kevinRoute } });
  const response = await checking.call({ op: 'filter', query: {} });
  assert.equal(response.status, 503);
  assert.equal(response.data.error, 'temporarily_unavailable');
  // The Team Lead flag survives a blip.
  assert.deepEqual(checking.writes, []);

  const down = gatewayHarness({ routes: { r1: kevinRoute }, routeGet: async () => { throw Object.assign(new Error('pool exhausted on db-7.internal'), { status: 503 }); } });
  const read = await down.call({ op: 'get', id: 'r1' });
  assert.equal(read.status, 503);
  assert.doesNotMatch(JSON.stringify(read.data), /db-7|pool/);

  const broken = gatewayHarness({ routes: { r1: kevinRoute }, routeGet: async () => { throw new TypeError("Cannot read properties of undefined (reading 'secret_field')"); } });
  // A non-outage read failure is "not found"; an unexpected crash is a plain 500.
  assert.equal((await broken.call({ op: 'get', id: 'r1' })).status, 404);
  const crash = gatewayHarness({ routes: { r1: { ...kevinRoute, get metadata() { throw new Error('boom at /srv/app/secret.ts:12'); } } } });
  const crashed = await crash.call({ op: 'update', id: 'r1', data: { metadata: { notes: 'x' } } });
  assert.equal(crashed.status, 500);
  assert.equal(crashed.data.message, 'Route action failed.');
  assert.ok(crash.logs.some((line) => line.includes('boom')));
});

test('asking for a few fields still returns the team routes', async () => {
  // The Team page asks for id and metadata only. Without manager_id on the row
  // the workspace check used to throw every route away.
  const { call, reads } = gatewayHarness({ routes: { r1: kevinRoute, r2: otherRoute } });
  const listed = await call({ op: 'filter', query: {}, fields: ['id', 'metadata'] });
  assert.deepEqual(listed.data.items.map((r) => r.id), ['r1']);
  assert.deepEqual([...reads[0].fields], ['id', 'metadata', 'manager_id']);
  assert.equal((await call({ op: 'list', fields: ['id', 'manager_id'] })).data.items.length, 1);
  assert.deepEqual([...reads[1].fields], ['id', 'manager_id']);
  await call({ op: 'filter', query: {} });
  assert.equal(reads[2].fields, undefined);
});

test('a Team Lead can drop an anchor only by re-optimizing from somewhere else', async () => {
  const anchored = { ...kevinRoute, route_origin_mode: 'anchor_round_trip' };
  const update = async (data) => {
    const { call, writes } = gatewayHarness({ routes: { r1: anchored } });
    const response = await call({ op: 'update', id: 'r1', data });
    assert.equal(response.status, 200);
    return writes[0].data;
  };
  // Re-optimized from home, with the anchor left out: it is gone, as in the manager's app.
  const removed = await update({ route_origin_mode: 'home_round_trip', metadata: { precision_area: { job_id: 'j1' }, notes: 'x' } });
  assert.equal('anchor' in removed.metadata, false);
  assert.equal(removed.route_origin_mode, 'home_round_trip');
  // Merely leaving it out of some other edit does not lose it...
  assert.deepEqual((await update({ metadata: { notes: 'x' } })).metadata.anchor, anchored.metadata.anchor);
  assert.deepEqual((await update({ route_origin_mode: 'anchor_round_trip', metadata: { notes: 'x' } })).metadata.anchor, anchored.metadata.anchor);
  // ...it cannot be repointed, even while changing the origin...
  assert.deepEqual((await update({ route_origin_mode: 'none', metadata: { anchor: { source: 'custom', record_id: 'someone-elses' } } })).metadata.anchor, anchored.metadata.anchor);
  // ...and it cannot be added to a route that has none.
  const { call, writes } = gatewayHarness({ routes: { r1: { ...kevinRoute, metadata: {} } } });
  await call({ op: 'update', id: 'r1', data: { metadata: { anchor: { source: 'rep_base' }, team_lead_creator_id: 'lead-user' } } });
  assert.deepEqual({ ...writes[0].data.metadata }, {});
});

test('Team Leads edit, reorder and assign, but protected route data is kept', async () => {
  const { call, writes } = gatewayHarness({
    routes: { r1: kevinRoute },
    members: { rep1: { id: 'rep1', manager_id: 'kevin', user_id: 'u1', status: 'active', name: 'Rep One' } },
  });
  const response = await call({ op: 'update', id: 'r1', data: {
    name: '  LakeWest 11.26 ', property_hashes: ['b', 'a'], assigned_to: 'rep1', assigned_to_name: 'Spoofed',
    metadata: { anchor: null, precision_area: { job_id: 'stolen' }, notes: 'ok' },
  } });
  assert.equal(response.status, 200);
  const { data } = writes[0];
  assert.equal(data.name, 'LakeWest 11.26');
  assert.deepEqual(data.property_hashes, ['b', 'a']);
  assert.equal(data.assigned_to, 'rep1');
  assert.equal(data.assigned_to_name, 'Rep One');
  assert.deepEqual(data.metadata.anchor, kevinRoute.metadata.anchor);
  assert.deepEqual(data.metadata.precision_area, kevinRoute.metadata.precision_area);
  assert.equal(data.metadata.notes, 'ok');
  assert.equal(data.metrics.house_count, 2);
});

test('Team Leads cannot move routes out, assign outsiders, or touch unknown fields', async () => {
  const { call, writes } = gatewayHarness({ routes: { r1: kevinRoute } });
  assert.equal((await call({ op: 'update', id: 'r1', data: { manager_id: 'someone-else' } })).status, 403);
  assert.equal((await call({ op: 'update', id: 'r1', data: { assigned_to: 'stranger' } })).status, 403);
  assert.equal((await call({ op: 'update', id: 'r1', data: { route_mode: 'canvas' } })).status, 403);
  assert.equal((await call({ op: 'update', id: 'r1', data: { property_hashes: ['a', 'a'] } })).status, 400);
  assert.equal((await call({ op: 'update', id: 'r2', data: { name: 'x' } })).status, 404);
  assert.equal(writes.length, 0);
});

test('splitting archives the source with a version-checked write inside the workspace', async () => {
  const { call, writes } = gatewayHarness({ routes: { r1: kevinRoute, r2: otherRoute } });
  const archived = await call({ op: 'update_many', query: { id: 'r1', status: 'ACTIVE', updated_date: 't1' },
    update: { $set: { status: 'ARCHIVED', assigned_to: null, assigned_to_name: null, metadata: { split_replacement: { child_route_ids: ['c1'] } } } } });
  assert.equal(archived.status, 200);
  assert.equal(archived.data.updated, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(writes[0].query)), { id: 'r1', status: 'ACTIVE', updated_date: 't1', manager_id: 'kevin' });
  assert.equal(writes[0].update.$set.status, 'ARCHIVED');
  assert.deepEqual(writes[0].update.$set.metadata.anchor, kevinRoute.metadata.anchor);
  assert.equal((await call({ op: 'update_many', query: { id: 'r2' }, update: { $set: { status: 'ARCHIVED' } } })).status, 404);
  assert.equal((await call({ op: 'update_many', query: { status: 'ACTIVE' }, update: { $set: { status: 'ARCHIVED' } } })).status, 400);
});

test("Team Leads delete only routes they created, never the manager's", async () => {
  const mine = { ...kevinRoute, id: 'r3', metadata: { team_lead_creator_id: 'lead-user' } };
  const { call, writes } = gatewayHarness({ routes: { r1: kevinRoute, r3: mine } });
  assert.equal((await call({ op: 'delete', id: 'r1' })).status, 403);
  assert.equal((await call({ op: 'delete', id: 'r3' })).status, 200);
  assert.deepEqual(writes, [{ op: 'delete', id: 'r3' }]);
});

test('setTeamLead is manager-only and writes the grant the gateway trusts', () => {
  const source = read('base44/functions/setTeamLead/entry.ts');
  assert.match(source, /if \(!manager \|\| !isManagerLikeAccount\(manager\)\) throw new HttpError\(403/);
  assert.match(source, /String\(member\.manager_id\) !== String\(manager\.id\)/);
  assert.match(source, /service\.entities\.TeamLeadGrant\.(create|update)\(/);
  const entity = JSON.parse(read('base44/entities/TeamLeadGrant.jsonc'));
  assert.equal(entity.rls.create, false);
  assert.equal(entity.rls.update, false);
  assert.equal(entity.rls.delete, false);
});

test('backend functions accept a verified Team Lead for team route work', () => {
  const create = read('base44/functions/createManagedRoute/entry.ts');
  assert.match(create, /const teamLead = rep \? await resolveTeamLeadAccess\(base44\.asServiceRole, user\) : null;/);
  assert.match(create, /if \(rep && !teamLead\) \{/);
  assert.match(create, /if \(teamLead\) metadata\.team_lead_creator_id = user\.id;/);
  const anchors = read('base44/functions/manageRepAnchors/entry.ts');
  assert.match(anchors, /!\(teamLead && \['assign', 'set_route'\]\.includes\(action\)\)/);
  assert.match(anchors, /const ownsRoute = !!workspaceId && route\.manager_id === workspaceId;/);
  const hydration = read('base44/functions/getRoutePropertiesByHashes/entry.ts');
  assert.match(hydration, /String\(teamRoute\.manager_id \|\| ''\) === String\(teamLead\.managerId\)/);
  const candidates = read('base44/functions/getRouteCandidatesFromNeon/entry.ts');
  assert.match(candidates, /teamLead\?\.manager\?\.email \|\| user\.email/);
});

test('the app shows Team Leads the team map and routes their SavedRoute calls through the gateway', async () => {
  assert.equal(isTeamLeadUser(lead), true);
  assert.equal(isTeamLeadUser({ ...lead, team_lead: false }), false);
  assert.equal(isTeamLeadUser({ ...lead, app_role: 'manager' }), false);
  assert.equal(isTeamLeadUser(manager), false);

  const scope = buildRepRouteScope(lead);
  assert.equal(scope.teamLead, true);
  assert.equal(scope.managerAccount, true);
  assert.equal(scope.managerId, 'kevin');
  assert.ok(buildSavedRouteQueryFilters(scope).some((f) => f.manager_id === 'kevin'));
  assert.equal(routeIsVisibleInKnock({ id: 'r1', manager_id: 'kevin', assigned_to: 'someone' }, scope), true);
  assert.equal(routeIsVisibleInKnock({ id: 'r2', manager_id: 'other', assigned_to: 'tm-lead' }, scope), false);
  const repScope = buildRepRouteScope({ ...lead, team_lead: false });
  assert.equal(repScope.managerAccount, false);

  const calls = [];
  const realEntity = { subscribe: () => 'subscribed', update: async () => assert.fail('must not use the entity API') };
  const client = {
    entities: { SavedRoute: realEntity, TeamMember: { tag: 'team' } },
    functions: { invoke: async (name, payload) => { calls.push({ name, payload }); return { data: { items: [{ id: 'r1' }], item: { id: 'r1' } } }; } },
  };
  installTeamLeadRouteGateway(client);
  assert.equal(client.entities.SavedRoute, realEntity);
  setTeamLeadRouteMode(true, 'lead-user');
  try {
    assert.deepEqual(await client.entities.SavedRoute.filter({ assigned_to: 'x' }, '-created_date', 10, 0), [{ id: 'r1' }]);
    await client.entities.SavedRoute.update('r1', { name: 'n' });
    assert.equal(client.entities.SavedRoute.subscribe(), 'subscribed');
    assert.equal(client.entities.TeamMember.tag, 'team');
  } finally {
    setTeamLeadRouteMode(false, 'lead-user');
  }
  assert.deepEqual(calls.map((c) => [c.name, c.payload.op]), [['teamLeadRoutes', 'filter'], ['teamLeadRoutes', 'update']]);
  assert.equal(createTeamLeadSavedRouteEntity(client, realEntity).subscribe(), 'subscribed');

  const layout = read('src/Layout.jsx');
  assert.match(layout, /setTeamLeadRouteMode\(isTeamLead, user\?\.id\);/);
  assert.match(layout, /const isRepNav = isRepAccount\(user\) && !isTeamLead;/);
  assert.match(read('src/api/base44Client.js'), /installTeamLeadRouteGateway\(base44\);/);
  const team = read('src/pages/AdminTeam.jsx');
  assert.match(team, /base44\.functions\.invoke\('setTeamLead'/);
  assert.doesNotMatch(team, /promoteTeamMemberToManager/);
});

// Kevin promotes a rep; the rep still walks their own route every day.
test('in Knock Mode a Team Lead opens on their own route, not a teammate\'s', () => {
  const member = { id: 'tm-lead', manager_id: 'kevin', user_id: 'lead-user', email: 'lead@flotilla.test', status: 'active' };
  const knock = buildRepRouteScope(lead, [member], { teamWorkspace: false });
  assert.equal(knock.managerAccount, false);
  assert.equal(knock.teamLead, false);
  assert.equal(knock.managerId, 'kevin');
  // Only routes assigned to them are asked for, and only those are shown.
  const filters = buildSavedRouteQueryFilters(knock);
  assert.ok(filters.length > 0 && filters.every((filter) => 'assigned_to' in filter));
  assert.equal(routeIsVisibleInKnock({ id: 'mine', manager_id: 'kevin', assigned_to: 'tm-lead' }, knock), true);
  assert.equal(routeIsVisibleInKnock({ id: 'teammates', manager_id: 'kevin', assigned_to: 'tm-other' }, knock), false);
  // The map and the Team page still get the whole team.
  assert.equal(buildRepRouteScope(lead, [member]).managerAccount, true);
  assert.match(read('src/pages/RepHome.jsx'), /buildRepRouteScope\(user, teamMemberMatches, \{ teamWorkspace: false \}\)/);
  // A manager in Knock Mode is unchanged.
  assert.equal(buildRepRouteScope(manager, [], { teamWorkspace: false }).managerAccount, true);
});

// The profile flag that turns Team Lead mode on can be stale: the manager
// turned it off, or removed the rep and added them again. The rep must keep
// their own routes instead of being refused every route in the app.
test('a rep whose Team Lead flag is stale keeps working as a rep', async () => {
  const events = [];
  const previousWindow = globalThis.window;
  globalThis.window = { dispatchEvent: (event) => { events.push(event); return true; } };
  const denied = Object.assign(new Error('Request failed with status code 403'), {
    response: { status: 403, data: { error: 'team_lead_required', message: 'Team Lead access is required for this.' } },
  });
  const realCalls = [];
  const realEntity = {
    filter: async (...args) => { realCalls.push(['filter', ...args]); return [{ id: 'my-route' }]; },
    list: async (...args) => { realCalls.push(['list', ...args]); return [{ id: 'my-route' }]; },
    get: async (id) => { realCalls.push(['get', id]); return { id }; },
    update: async (id, data) => { realCalls.push(['update', id, data]); return { id, ...data }; },
    updateMany: async (query, update) => { realCalls.push(['updateMany', query, update]); return { success: true, updated: 1, has_more: false }; },
    delete: async (id) => { realCalls.push(['delete', id]); return { success: true }; },
  };
  let gatewayCalls = 0;
  const client = {
    entities: { SavedRoute: realEntity },
    functions: { invoke: async () => { gatewayCalls += 1; throw denied; } },
  };
  installTeamLeadRouteGateway(client);
  const staleUser = { ...lead, id: 'stale-user' };
  try {
    setTeamLeadRouteMode(true, 'stale-user');
    const gateway = client.entities.SavedRoute;
    assert.notEqual(gateway, realEntity);
    // The refused call is answered with what entity rules already allow.
    assert.deepEqual(await gateway.filter({ assigned_to: 'tm-1' }, '-updated_date', 25, 5, ['id']), [{ id: 'my-route' }]);
    assert.deepEqual(realCalls[0], ['filter', { assigned_to: 'tm-1' }, '-updated_date', 25, 5, ['id']]);
    assert.equal(gatewayCalls, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, TEAM_LEAD_DENIED_EVENT);
    // Team Lead mode is off for this account from here on: no more refused round trips,
    assert.equal(teamLeadRouteModeActive(), false);
    assert.equal(teamLeadAccessDenied('stale-user'), true);
    assert.equal(isTeamLeadUser(staleUser), false);
    assert.equal(client.entities.SavedRoute, realEntity);
    // including through a handler some screen already holds on to.
    assert.deepEqual(await gateway.get('r9'), { id: 'r9' });
    await gateway.update('r9', { status: 'COMPLETED' });
    await gateway.updateMany({ id: 'r9' }, { $set: { status: 'ARCHIVED' } });
    await gateway.delete('r9');
    await gateway.list('-created_date', 10);
    assert.deepEqual(realCalls.slice(1).map((call) => call[0]), ['get', 'update', 'updateMany', 'delete', 'list']);
    assert.equal(gatewayCalls, 1);
    // A later render cannot switch it back on for the same account...
    setTeamLeadRouteMode(true, 'stale-user');
    assert.equal(teamLeadRouteModeActive(), false);
    // ...while a different account signing in on this device is unaffected.
    assert.equal(isTeamLeadUser(lead), true);
    setTeamLeadRouteMode(true, 'lead-user');
    assert.equal(teamLeadRouteModeActive(), true);
  } finally {
    setTeamLeadRouteMode(false, 'lead-user');
    globalThis.window = previousWindow;
  }

  const layout = read('src/Layout.jsx');
  assert.match(layout, /window\.addEventListener\(TEAM_LEAD_DENIED_EVENT, onTeamLeadDenied\)/);
  assert.match(layout, /queryClient\.setQueryData\(\['user'\], \(current\) => \(current \? \{ \.\.\.current, team_lead: false \} : current\)\)/);
});

test('an outage or a refused edit is reported, not quietly retried with rep access', async () => {
  const failures = [
    { response: { status: 503, data: { error: 'temporarily_unavailable', message: 'FirstKnock is busy right now.' } } },
    { response: { status: 403, data: { error: 'team_lead_route_failed', message: "Team Leads can't change route_mode on a route." } } },
    { response: { status: 404, data: { error: 'team_lead_route_failed', message: 'Route not found.' } } },
  ];
  for (const failure of failures) {
    const realEntity = { update: async () => assert.fail('must not fall back'), filter: async () => assert.fail('must not fall back') };
    const client = { entities: { SavedRoute: realEntity }, functions: { invoke: async () => { throw Object.assign(new Error('Request failed'), failure); } } };
    setTeamLeadRouteMode(true, 'lead-user');
    try {
      const gateway = createTeamLeadSavedRouteEntity(client, realEntity);
      await assert.rejects(gateway.update('r1', { route_mode: 'canvas' }), (error) => error.status === failure.response.status && error.message === failure.response.data.message);
      await assert.rejects(gateway.filter({}), (error) => error.status === failure.response.status);
      assert.equal(teamLeadRouteModeActive(), true);
    } finally {
      setTeamLeadRouteMode(false, 'lead-user');
    }
  }
});

test('a Team Lead can draw an area and build routes without the pull screens', () => {
  const home = read('src/pages/Home.jsx');
  // Managers keep TerritoryPrompt (drawing plus every Precision pull screen);
  // Team Leads get the drawing controls alone.
  assert.match(home, /\{!teamLead && <TerritoryPrompt/);
  assert.match(home, /\{teamLead && <TeamLeadDrawControls/);
  const controls = read('src/components/map/TeamLeadDrawControls.jsx');
  assert.match(controls, /aria-label="Confirm drawn area"/);
  assert.match(controls, /aria-label="Cancel drawing"/);
  assert.match(controls, /aria-label="Clear selected area"/);
  assert.match(controls, /window\.addEventListener\('fk-start-drawing', startDrawing\)/);
  // Nothing that pulls or prices data is reachable from it.
  assert.doesNotMatch(controls, /PrecisionPullPanel|usePrecisionUsage|fk-open-precision-pull|functions\.invoke/);
  // The map's setters are new functions every render; the effects must not depend on them.
  assert.match(controls, /\}, \[mode\]\);/);
  const toolbar = read('src/components/map/MapToolbar.jsx');
  assert.match(toolbar, /if \(hasDrawnArea && teamLead\) \{\s*\/\/[^\n]*\n\s*setShowCompare\(true\);/);
  assert.match(toolbar, /\{teamLead \? 'BUILD ROUTES' : 'PULL DATA'\}/);
});

test('direct mail stays on the manager account; Team Leads get team results only', () => {
  const list = read('src/pages/List.jsx');
  assert.match(list, /const managerAnalytics = isManagerAccount\(user\) \|\| isTeamLeadUser\(user\);/);
  // The capability is only ever requested for a real manager account, so for a
  // Team Lead it stays undefined and the tab cannot be switched on.
  const capabilityQuery = list.slice(list.indexOf("queryKey: ['lobDirectMail', 'capability'"), list.indexOf('const directMailEnabled'));
  assert.match(capabilityQuery, /enabled: userReady && isManagerAccount\(user\),/);
  assert.doesNotMatch(capabilityQuery, /managerAnalytics|isTeamLeadUser/);
  assert.match(list, /const directMailEnabled = managerAnalytics && directMailCapability\?\.allowed === true;/);
});

test('removing or demoting a Team Lead also switches their app back', () => {
  const team = read('src/pages/AdminTeam.jsx');
  assert.match(team, /if \(member\.team_lead === true\) \{\s*await base44\.functions\.invoke\('setTeamLead', \{ team_member_id: member\.id, team_lead: false \}\)/);
  const setLead = read('base44/functions/setTeamLead/entry.ts');
  // A failed write of the app flag is reported to the manager, not swallowed.
  assert.match(setLead, /await service\.entities\.User\.update\(member\.user_id, \{ team_lead: enable \}\);\s*\} catch \(error\) \{[\s\S]*?throw new HttpError\(503/);
  // The map list keeps the key that lets a Team Lead undo a route they made.
  assert.ok(MAP_ROUTE_METADATA_KEYS.includes('team_lead_creator_id'));
  // The entity file kept its original line endings (a whole-file rewrite hid the real change).
  const userEntity = fs.readFileSync(path.resolve('base44/entities/User.jsonc'));
  assert.ok(userEntity.includes(Buffer.from('\r\n')));
  assert.equal(userEntity.toString().split('\r\n').length - 1, userEntity.toString().split('\n').length - 1);
});
