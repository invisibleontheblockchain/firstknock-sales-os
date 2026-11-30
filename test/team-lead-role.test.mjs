import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

import { resolveTeamLeadAccess, resolveTeamAssignee } from '../base44/shared/teamLeadAccess.js';
import { isValidRoutePoint } from '../base44/shared/routeBounds.js';
import { MAX_HOMES_PER_ROUTE } from '../base44/shared/routingBudgets.js';
import {
  createTeamLeadSavedRouteEntity,
  installTeamLeadRouteGateway,
  isTeamLeadUser,
  setTeamLeadRouteMode,
} from '../src/lib/teamLeadMode.js';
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

function gatewayHarness({ access = { managerId: 'kevin' }, routes = {}, members = {} } = {}) {
  const writes = [];
  let handler;
  const source = ts.transpileModule(read('base44/functions/teamLeadRoutes/entry.ts'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText.replace(/^import .*;\s*$/gm, '').replace(/^export\s+/gm, '');
  const svc = {
    entities: {
      SavedRoute: {
        get: async (id) => routes[id] || null,
        filter: async (query) => Object.values(routes).filter((r) => r.manager_id === query.manager_id),
        update: async (id, data) => { writes.push({ op: 'update', id, data }); return { ...routes[id], ...data }; },
        delete: async (id) => { writes.push({ op: 'delete', id }); return { success: true }; },
        updateMany: async (query, update) => { writes.push({ op: 'updateMany', query, update }); return { success: true, updated: 1, has_more: false }; },
      },
      TeamMember: { get: async (id) => members[id] || null, filter: async () => [] },
      User: { get: async (id) => (id === 'kevin' ? manager : null) },
    },
  };
  vm.runInNewContext(source, {
    Response, console, MAX_HOMES_PER_ROUTE, isValidRoutePoint,
    createClientFromRequest: () => ({ auth: { me: async () => lead }, asServiceRole: svc }),
    requireTeamLeadAccess: async () => {
      if (!access) throw Object.assign(new Error('Team Lead access is required for this.'), { status: 403 });
      return access;
    },
    resolveTeamAssignee,
    Deno: { serve: (fn) => { handler = fn; } },
  });
  const call = async (body) => {
    const response = await handler(new Request('https://x.test', { method: 'POST', body: JSON.stringify(body) }));
    return { status: response.status, data: await response.json() };
  };
  return { call, writes };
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
  assert.equal((await call({ op: 'filter', query: {} })).status, 403);
  assert.equal((await call({ op: 'update', id: 'r1', data: { name: 'x' } })).status, 403);
  assert.equal(writes.length, 0);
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
  setTeamLeadRouteMode(true);
  try {
    assert.deepEqual(await client.entities.SavedRoute.filter({ assigned_to: 'x' }, '-created_date', 10, 0), [{ id: 'r1' }]);
    await client.entities.SavedRoute.update('r1', { name: 'n' });
    assert.equal(client.entities.SavedRoute.subscribe(), 'subscribed');
    assert.equal(client.entities.TeamMember.tag, 'team');
  } finally {
    setTeamLeadRouteMode(false);
  }
  assert.deepEqual(calls.map((c) => [c.name, c.payload.op]), [['teamLeadRoutes', 'filter'], ['teamLeadRoutes', 'update']]);
  assert.equal(createTeamLeadSavedRouteEntity(client, realEntity).subscribe(), 'subscribed');

  const layout = read('src/Layout.jsx');
  assert.match(layout, /setTeamLeadRouteMode\(isTeamLead\);/);
  assert.match(layout, /const isRepNav = isRepAccount\(user\) && !isTeamLead;/);
  assert.match(read('src/api/base44Client.js'), /installTeamLeadRouteGateway\(base44\);/);
  const home = read('src/pages/Home.jsx');
  assert.match(home, /\{!teamLead && <TerritoryPrompt/);
  const team = read('src/pages/AdminTeam.jsx');
  assert.match(team, /base44\.functions\.invoke\('setTeamLead'/);
  assert.doesNotMatch(team, /promoteTeamMemberToManager/);
});
