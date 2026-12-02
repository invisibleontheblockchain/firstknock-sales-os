import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as routeDisplayGeometry from '../base44/shared/routeDisplayGeometry.js';
import vm from 'node:vm';
import ts from 'typescript';
import { isValidRoutePoint, calculateRouteDistanceMiles } from '../base44/shared/routeBounds.js';
import { optimizeAnchoredStreetRoute } from '../base44/shared/routeAnchorRouting.js';
import { normalizeRouteOriginMode, isRoundTripRouteOriginMode, routeAnchorMarkerLabels, OPTIMIZE_MODES, ROUTE_ORIGIN_MODES, resolveOptimizeMode, routeOriginModeForOptimizeMode } from '../src/lib/routeOriginModes.js';
import { mergeAnchoredRoute } from '../src/lib/routeAnchorState.js';
import { hasCompleteRouteMapPoints } from '../src/components/logic/routeHydrationCore.js';
import { loadSavedRouteSelection } from '../src/components/logic/routeMapSelection.js';
import { readStoredRouteMetadata } from '../src/lib/mapRouteFields.js';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const home = { address: '123 Private Base, Phoenix, AZ', lat: 33.45, lng: -112.075 };
const custom = { address: '456 Route Meeting Point, Phoenix, AZ', lat: 33.46, lng: -112.065 };
const properties = [
    { address_hash: 'a', lat: 33.451, lng: -112.074 },
    { address_hash: 'b', lat: 33.471, lng: -112.064 },
    { address_hash: 'c', lat: 33.461, lng: -112.074 },
];
function setup({ actor = 'manager', base = home, auto = true, verified = true, pending = false, missingDoor = false, missingAnchorEntity = false, failLoad = null, teamLead = false } = {}) {
    const users = {
        manager: { id: 'manager', app_role: 'manager', full_name: 'Manager' },
        rep: { id: 'rep', app_role: 'rep', team_manager_id: verified ? 'manager' : 'other', email: 'rep@example.com', home_base: base, home_base_auto_assign: auto },
        peer: { id: 'peer', app_role: 'rep', team_manager_id: 'manager', email: 'peer@example.com', home_base: { ...home, address: 'Peer secret' } },
        other: { id: 'other', app_role: 'manager' },
    };
    const members = {
        member: { id: 'member', user_id: pending ? null : 'rep', manager_id: 'manager', name: 'Rep', email: 'rep@example.com', status: 'active' },
        peerMember: { id: 'peerMember', user_id: 'peer', manager_id: 'manager', name: 'Peer', email: 'peer@example.com', status: 'active' },
        foreign: { id: 'foreign', user_id: 'peer', manager_id: 'other', name: 'Foreign', email: 'peer@example.com', status: 'active' },
    };
    const route = { id: 'route', name: 'Excel imported route', manager_id: 'manager', assigned_to: 'member', status: 'ACTIVE', route_origin_mode: 'none', property_hashes: ['b', 'a', 'c'], metadata: { source: 'import', road_geometry: [[0, 0]], routing: {} }, metrics: { house_count: 3, distance: 2 } };
    const records = [];
    const writes = [];
    const queued = [];
    let failUpdate = false;
    const service = { entities: {
        User: { get: async id => users[id], update: async (id, value) => { writes.push(['user', id, value]); Object.assign(users[id], value); } },
        TeamMember: { get: async id => members[id], filter: async query => Object.values(members).filter(member => member.manager_id === query.manager_id && (!query.user_id || member.user_id === query.user_id)) },
        SavedRoute: { get: async id => id === route.id ? JSON.parse(JSON.stringify(route)) : null, update: async (id, value) => { if (failUpdate) throw new Error('write failed'); writes.push(['route', id, value]); Object.assign(route, value); } },
        RouteAnchor: {
            filter: async query => records.filter(record => record.route_id === query.route_id && record.manager_id === query.manager_id),
            create: async value => { const record = { ...value, id: `anchor${records.length + 1}` }; records.push(record); return record; },
            delete: async id => { const index = records.findIndex(record => record.id === id); if (index >= 0) records.splice(index, 1); },
        },
    } };
    if (missingAnchorEntity) {
        for (const method of ['filter', 'create', 'delete']) {
            service.entities.RouteAnchor[method] = async () => { throw new Error('Entity schema RouteAnchor not found in app'); };
        }
    }
    const client = { auth: { me: async () => users[actor] }, asServiceRole: service, functions: { invoke: async (name, body) => {
        assert.equal(name, 'getRoutePropertiesByHashes'); assert.equal(body.route_id, 'route');
        // A failed function call rejects the way the SDK does: an error carrying the response.
        if (failLoad) throw Object.assign(new Error(`Request failed with status code ${failLoad.status}`), { response: failLoad });
        return { data: { properties: properties.filter(property => body.address_hashes.includes(property.address_hash) && (!missingDoor || property.address_hash !== 'c')) } };
    } } };
    const source = ts.transpileModule(read('base44/functions/manageRepAnchors/entry.ts'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText.replace(/^import .*;\s*$/gm, '');
    let handler;
    // A verified Team Lead of the manager's team, when the test says the actor is one.
    vm.runInNewContext(source, { resolveTeamLeadAccess: async () => (teamLead ? { managerId: 'manager' } : null), createClientFromRequest: () => client, isValidRoutePoint, optimizeAnchoredStreetRoute, calculateRouteDistanceMiles,
        // The background road search the anchor change queues.
        enqueueRouteOptimizationJob: async (_service, job) => { queued.push(job); return { id: `job${queued.length}` }; },
        console: { error() {}, warn() {} }, Request, Response, Deno: { serve: fn => { handler = fn; } } });
    async function call(body) {
        const response = await handler(new Request('https://app.example.test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
        return { status: response.status, data: await response.json() };
    }
    return { call, route, records, writes, users, members, queued, setFailUpdate: () => { failUpdate = true; } };
}

test('only managers can list and edit rep bases; other teams cannot assign routes', async () => {
    for (const actor of ['rep', 'peer', 'other']) {
        const state = setup({ actor });
        if (actor !== 'other') {
            assert.equal((await state.call({ action: 'list' })).status, 403);
            assert.equal((await state.call({ action: 'save_base', member_id: 'member', home_base: custom })).status, 403);
        }
        assert.equal((await state.call({ action: 'assign', route_id: 'route', member_id: 'member' })).status, 403);
        assert.equal(state.writes.length, 0);
    }
});
test('manager bases list includes exact verified bases and rejects unverified links and foreign members', async () => {
    const state = setup();
    const result = await state.call({ action: 'list' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.data.bases.find(base => base.member_id === 'member').home_base, home);
    assert.equal(result.data.bases.some(base => base.member_id === 'foreign'), false);
    assert.equal((await state.call({ action: 'save_base', member_id: 'foreign', home_base: custom })).status, 403);
    const unverified = setup({ verified: false });
    assert.equal((await unverified.call({ action: 'list' })).data.bases.find(base => base.member_id === 'member').home_base, null);
    assert.equal((await unverified.call({ action: 'save_base', member_id: 'member', home_base: custom })).status, 409);
});
test('saving a base validates coordinates and changes only the verified user', async () => {
    const state = setup();
    assert.equal((await state.call({ action: 'save_base', member_id: 'member', home_base: { ...custom, lat: 200 } })).status, 400);
    assert.equal(state.writes.length, 0);
    assert.equal((await state.call({ action: 'save_base', member_id: 'member', home_base: custom, auto_assign: false })).status, 200);
    assert.deepEqual(JSON.parse(JSON.stringify(state.users.rep.home_base)), custom);
    assert.equal(state.users.rep.home_base_auto_assign, false);
    assert.equal(state.users.peer.home_base.address, 'Peer secret');
});
test('assignment automatically anchors and optimizes every imported door without exposing coordinates on shared routes', async () => {
    const state = setup();
    const result = await state.call({ action: 'assign', route_id: 'route', member_id: 'member' });
    assert.equal(result.status, 200);
    assert.equal(state.route.route_origin_mode, 'anchor_round_trip');
    assert.deepEqual(new Set(state.route.property_hashes), new Set(['a', 'b', 'c']));
    assert.equal(state.route.start_location, null);
    assert.equal(state.route.end_location, null);
    assert.equal(state.route.metadata.anchor.source, 'rep_base');
    const persisted = JSON.stringify(state.route);
    assert.equal(persisted.includes(home.address), false);
    assert.equal(persisted.includes(String(home.lng)), false);
    assert.equal(state.route.metadata.road_geometry, undefined);
    assert.equal(state.route.metadata.road_network_used, false);
    assert.equal(state.route.metadata.road_verification.verdict, 'unverified_local_fallback');
    assert.equal(state.route.metrics.distance, Math.round(calculateRouteDistanceMiles(state.route.property_hashes.map(hash => properties.find(property => property.address_hash === hash)), { startLocation: home, endLocation: home }) * 100) / 100);
    // The full road search follows in the background, from the anchor, over the saved order.
    assert.equal(state.queued.length, 1);
    const [job] = state.queued;
    assert.equal(job.source, 'rep_anchor_change');
    assert.equal(job.start.lat, home.lat); assert.equal(job.end.lng, home.lng);
    assert.deepEqual(job.properties.map(property => property.address_hash), state.route.property_hashes);
    assert.deepEqual(job.route.property_hashes, state.route.property_hashes);
    assert.equal(result.data.optimization_job_id, 'job1');
    assert.equal(JSON.stringify(result.data.route).includes(String(home.lng)), false);
});
test('rep preferences, explicit opt-out and absent bases keep assignment unanchored', async () => {
    for (const options of [{ auto: false }, { base: null }, { pending: true }, {}]) {
        const state = setup(options);
        const result = await state.call({ action: 'assign', route_id: 'route', member_id: 'member', ...(Object.keys(options).length ? {} : { use_rep_base: false }) });
        assert.equal(result.status, 200);
        assert.equal(state.route.assigned_to, 'member');
        assert.equal(state.route.route_origin_mode, 'none');
        assert.equal(state.records.length, 0);
    }
});
test('custom route address stays in private storage and only the assigned rep can retrieve it', async () => {
    const state = setup();
    assert.equal((await state.call({ action: 'set_route', route_id: 'route', source: 'custom', location: custom })).status, 200);
    assert.equal(state.records.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(state.records[0].location)), custom);
    assert.equal(JSON.stringify(state.route).includes(custom.address), false);
    assert.deepEqual((await state.call({ action: 'get_route', route_id: 'route' })).data.anchor, custom);
    for (const actor of ['rep', 'peer', 'other']) {
        const reader = setup({ actor });
        Object.assign(reader.route, state.route);
        reader.records.push(...state.records);
        const result = await reader.call({ action: 'get_route', route_id: 'route' });
        assert.equal(result.status, actor === 'rep' ? 200 : 403);
        if (actor !== 'rep') assert.equal(JSON.stringify(result.data).includes(custom.address), false);
    }
});
test('private base lookup verifies membership independently of editable roster rows', async () => {
    const state = setup({ actor: 'rep', verified: false });
    state.route.route_origin_mode = 'anchor_round_trip';
    state.route.metadata.anchor = { source: 'rep_base' };
    const result = await state.call({ action: 'get_route', route_id: 'route' });
    assert.equal(result.status, 409);
    assert.equal(JSON.stringify(result.data).includes(home.address), false);
});
test('missing route coordinates fail before changing assignment or private anchor', async () => {
    const state = setup({ missingDoor: true });
    const before = JSON.stringify(state.route);
    assert.equal((await state.call({ action: 'set_route', route_id: 'route', source: 'custom', location: custom })).status, 409);
    assert.equal(JSON.stringify(state.route), before);
    assert.equal(state.records.length, 0);
    assert.equal(state.writes.length, 0);
});
test('failed route writes roll back new private anchors and retain the previous one', async () => {
    const state = setup();
    await state.call({ action: 'set_route', route_id: 'route', source: 'custom', location: custom });
    const before = JSON.stringify(state.route);
    state.setFailUpdate();
    assert.equal((await state.call({ action: 'set_route', route_id: 'route', source: 'custom', location: home })).status, 500);
    assert.equal(state.records.length, 1);
    assert.equal(JSON.stringify(state.route), before);
    assert.deepEqual((await state.call({ action: 'get_route', route_id: 'route' })).data.anchor, custom);
});
test('reassignment discards the previous custom anchor and selects the new rep base', async () => {
    const state = setup();
    await state.call({ action: 'set_route', route_id: 'route', source: 'custom', location: custom });
    const result = await state.call({ action: 'assign', route_id: 'route', member_id: 'peerMember' });
    assert.equal(result.status, 200);
    assert.equal(state.records.length, 0);
    assert.equal(state.route.assigned_to, 'peerMember');
    assert.equal(result.data.anchor.address, 'Peer secret');
});
test('unassigning removes the private anchor and recalculates distance between doors', async () => {
    const state = setup();
    await state.call({ action: 'set_route', route_id: 'route', source: 'custom', location: custom });
    const result = await state.call({ action: 'assign', route_id: 'route', member_id: '' });
    assert.equal(result.status, 200);
    assert.equal(state.records.length, 0);
    assert.equal(state.route.route_origin_mode, 'none');
    assert.equal(state.route.assigned_to, null);
    assert.equal(state.route.status, 'PENDING');
    assert.equal(state.route.metrics.distance, Math.round(calculateRouteDistanceMiles(state.route.property_hashes.map(hash => properties.find(property => property.address_hash === hash))) * 100) / 100);
});
test('private anchor entity denies direct client access and hydrated map doors follow saved order', () => {
    const schema = JSON.parse(read('base44/entities/RouteAnchor.jsonc'));
    for (const operation of ['read', 'create', 'update', 'delete']) assert.equal(schema.rls[operation], false);
    assert.equal(JSON.parse(read('base44/entities/TeamMember.jsonc')).properties.home_base, undefined);
    const merged = mergeAnchoredRoute({ properties, startLocation: home }, { property_hashes: ['c', 'a', 'b'], route_origin_mode: 'anchor_round_trip', metrics: { distance: 1, house_count: 3 } });
    assert.deepEqual(merged.properties.map(property => property.address_hash), ['c', 'a', 'b']);
    assert.equal(merged.startLocation, null);
});

test('anchor optimization keeps each street sweep contiguous and preserves its original order or reverse', () => {
    const stops = [
        { id: 'a1', street_name: 'A St', lat: 33.451, lng: -112.074 },
        { id: 'a2', street_name: 'A St', lat: 33.481, lng: -112.074 },
        { id: 'a3', street_name: 'A St', lat: 33.471, lng: -112.074 },
        { id: 'b1', street_name: 'B St', lat: 33.451, lng: -112.073 },
        { id: 'b2', street_name: 'B St', lat: 33.481, lng: -112.073 },
    ];
    const ordered = optimizeAnchoredStreetRoute(stops, home);
    assert.deepEqual(new Set(ordered.map(stop => stop.id)), new Set(stops.map(stop => stop.id)));
    assert.equal(ordered.filter((stop, index) => index && stop.street_name !== ordered[index - 1].street_name).length, 1);
    const aOrder = ordered.filter(stop => stop.street_name === 'A St').map(stop => stop.id).join(',');
    assert.ok(['a1,a2,a3', 'a3,a2,a1'].includes(aOrder));
});

test('private anchors are recognized as round trips with an accurate marker label', () => {
    assert.equal(normalizeRouteOriginMode('anchor_round_trip'), 'anchor_round_trip');
    assert.equal(isRoundTripRouteOriginMode('anchor_round_trip'), true);
    assert.deepEqual(routeAnchorMarkerLabels('anchor_round_trip'), { start: 'Anchor • Start / Finish', end: null });
});

test('pending reps can receive a custom route anchor without granting access to any private User base', async () => {
    const state = setup({ pending: true });
    const result = await state.call({ action: 'set_route', route_id: 'route', source: 'custom', location: custom });
    assert.equal(result.status, 200);
    assert.equal(state.route.metadata.anchor.source, 'custom');
});

test('reoptimization preserves a private anchor by default but explicit route-only clears it', async () => {
    const executable = path => ts.transpileModule(read(path), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText.replace(/^import[\s\S]*?;\s*$/gm, '').replace(/^export\s*\{[^}]*\}\s*from[^;]*;\s*$/gm, '').replace(/^export\s+/gm, '');
    for (const explicit of [false, true]) {
        const requests = [];
        const writes = [];
        const errors = [];
        const context = vm.createContext({
            ...routeDisplayGeometry,
            hasCompleteRouteMapPoints, loadSavedRouteSelection, readStoredRouteMetadata,
            hydrateRouteForMap: () => assert.fail('anchor fixture homes are already loaded'),
            OPTIMIZE_MODES, ROUTE_ORIGIN_MODES, resolveOptimizeMode, routeOriginModeForOptimizeMode,
            isValidRoutePoint, console,
            base44: {
                functions: { invoke: async (name, body) => { requests.push({ name, body }); return { data: { anchor: home } }; } },
                entities: { SavedRoute: {
                    // Optimize saves onto the stored record (mapRouteFields.js).
                    get: async id => ({ id, metadata: { anchor: { source: 'rep_base' } } }),
                    update: async (id, update) => writes.push(update),
                } },
            },
            toast: { loading() {}, success() {}, info() {}, error: message => errors.push(message) },
            startOptimizeProgress: () => ({ update() {}, stop() {} }),
            LONG_OPTIMIZATION_STOPS: 150, startRoadOptimizationJob: () => ({ startRoute() {}, progress() {}, finish() {} }),
            ROAD_VERIFICATION: { ADOPTED: 'adopted' }, stampRoadVerification: () => ({ metadata: {} }),
            // One pass is the whole search here: nothing continues in the background.
            claimRouteOptimization: () => 1, routeGuardSnapshot: () => ({}), finishInBackground: async () => ({ saved: false }),
            optimizeFirstThenFinish: (order, bounds) => {
                assert.equal(bounds.start?.address || null, explicit ? null : home.address);
                assert.equal(bounds.end?.address || null, explicit ? null : home.address);
                const first = Promise.resolve({ more: false,
                    result: { order, objective: { applyCandidate: true, appliedDistance: 3, estimatedSavings: 1 }, routingMetadata: {} } });
                return { first, final: first };
            },
            countChangedRouteStops: (before, after) => after.filter((hash, i) => hash !== before[i]).length,
            persistOptimizedRoute: async ({ route, update, client }) => client.entities.SavedRoute.update(route.id, update),
        });
        vm.runInContext(executable('src/lib/routeOptimizationOutcome.js'), context);
        vm.runInContext(executable('src/lib/routeOptimizeUpdate.js'), context);
        vm.runInContext(executable('src/lib/reoptimizeRouteAction.js'), context);
        await context.reoptimizeRoute({
            id: 'route', assigned_to: 'rep', route_origin_mode: 'anchor_round_trip',
            property_hashes: ['a', 'b', 'c'], properties, metadata: { anchor: { source: 'rep_base' } },
        }, explicit ? { mode: 'route_only' } : {}, { user: { id: 'manager' } });
        assert.deepEqual(errors, []);
        assert.equal(writes.length, 1);
        assert.equal(requests.length, explicit ? 0 : 1);
        assert.equal(writes[0].route_origin_mode, explicit ? 'none' : 'anchor_round_trip');
        assert.equal(writes[0].metadata.anchor?.source, explicit ? undefined : 'rep_base');
        assert.equal(writes[0].start_location, null);
        assert.equal(writes[0].end_location, null);
        assert.equal(JSON.stringify(writes[0]).includes(home.address), false);
    }
});
test('legacy routes assigned by User ID resolve only the verified member of their owning team', async () => {
    const manager = setup();
    manager.route.assigned_to = 'rep';
    assert.equal((await manager.call({ action: 'set_route', route_id: 'route', source: 'rep_base' })).status, 200);
    for (const actor of ['rep', 'peer']) {
        const reader = setup({ actor });
        Object.assign(reader.route, manager.route);
        const result = await reader.call({ action: 'get_route', route_id: 'route' });
        assert.equal(result.status, actor === 'rep' ? 200 : 403);
        if (actor === 'rep') assert.deepEqual(result.data.anchor, home);
        else assert.equal(JSON.stringify(result.data).includes(home.address), false);
    }
    const unverified = setup({ verified: false });
    unverified.route.assigned_to = 'rep';
    assert.equal((await unverified.call({ action: 'set_route', route_id: 'route', source: 'rep_base' })).status, 409);
    assert.equal(unverified.writes.length, 0);
});
test('manager can repeatedly switch an anchored route from Me to a rep and back to Me', async () => {
    const state = setup();
    for (const repId of ['member', 'peerMember', 'member']) {
        assert.equal((await state.call({ action: 'assign', route_id: 'route', member_id: 'manager' })).status, 200);
        assert.equal(state.route.assigned_to, 'manager');
        assert.equal(state.route.status, 'ACTIVE');
        const assigned = await state.call({ action: 'assign', route_id: 'route', member_id: repId });
        assert.equal(assigned.status, 200);
        assert.equal(state.route.assigned_to, repId);
        assert.equal(state.route.route_origin_mode, 'anchor_round_trip');
        assert.equal((await state.call({ action: 'set_route', route_id: 'route', source: 'custom', location: custom })).status, 200);
        const returned = await state.call({ action: 'assign', route_id: 'route', member_id: 'manager' });
        assert.equal(returned.status, 200);
        assert.equal(state.route.assigned_to, 'manager');
        assert.equal(state.route.assigned_to_name, 'Manager');
        assert.equal(state.route.route_origin_mode, 'none');
        assert.equal(state.records.length, 0);
        assert.deepEqual(new Set(state.route.property_hashes), new Set(['a', 'b', 'c']));
    }
});

test('assignment and rep-to-manager reassignment work when custom anchor storage is unavailable', async () => {
    for (const options of [{}, { base: null }, { auto: false }, { pending: true }]) {
        const state = setup({ ...options, missingAnchorEntity: true });
        for (const memberId of ['manager', 'member', 'manager', 'peerMember', '']) {
            const result = await state.call({ action: 'assign', route_id: 'route', member_id: memberId });
            assert.equal(result.status, 200, JSON.stringify({ options, memberId, result }));
            assert.equal(state.route.assigned_to, memberId || null);
        }
        assert.equal(state.records.length, 0);
    }
});
test('custom anchor storage failures preserve assignment and previous private anchor metadata', async () => {
    const state = setup({ missingAnchorEntity: true });
    const before = JSON.stringify(state.route);
    assert.equal((await state.call({ action: 'set_route', route_id: 'route', source: 'custom', location: custom })).status, 500);
    assert.equal(JSON.stringify(state.route), before);
    assert.equal(state.writes.length, 0);
    state.route.metadata.anchor = { source: 'custom', record_id: 'existing-anchor' };
    state.route.route_origin_mode = 'anchor_round_trip';
    const anchoredBefore = JSON.stringify(state.route);
    assert.equal((await state.call({ action: 'assign', route_id: 'route', member_id: 'peerMember' })).status, 500);
    assert.equal(JSON.stringify(state.route), anchoredBefore);
    assert.equal(state.writes.length, 0);
});

test('rep loses both base and custom anchor access after manager reassignment', async () => {
    for (const source of ['rep_base', 'custom']) {
        const manager = setup();
        assert.equal((await manager.call({ action: 'set_route', route_id: 'route', source, ...(source === 'custom' ? { location: custom } : {}) })).status, 200);
        const previousRep = setup({ actor: 'rep' });
        Object.assign(previousRep.route, manager.route);
        previousRep.records.push(...manager.records);
        assert.equal((await previousRep.call({ action: 'get_route', route_id: 'route' })).status, 200);
        assert.equal((await manager.call({ action: 'assign', route_id: 'route', member_id: 'peerMember' })).status, 200);
        Object.assign(previousRep.route, manager.route);
        const denied = await previousRep.call({ action: 'get_route', route_id: 'route' });
        assert.equal(denied.status, 403);
        assert.equal(JSON.stringify(denied.data).includes(home.address), false);
        assert.equal(JSON.stringify(denied.data).includes(custom.address), false);
        const nextRep = setup({ actor: 'peer' });
        Object.assign(nextRep.route, manager.route);
        assert.equal((await nextRep.call({ action: 'get_route', route_id: 'route' })).status, 200);
    }
});

// Field report (Flotilla, Nov 2026): assigning a route to a rep failed outright
// with "Could not update anchors. Please retry." because loading the route's
// homes for the optional anchor sweep failed. The assignment must still save.
test('an assignment still saves when the anchor sweep cannot load the route homes', async () => {
    for (const failLoad of [
        { status: 500, data: { error: 'Database read timed out' } },
        { status: 403, data: { error: 'This route is not visible to the authenticated account.' } },
    ]) {
        const state = setup({ failLoad });
        const before = JSON.parse(JSON.stringify(state.route));
        const result = await state.call({ action: 'assign', route_id: 'route', member_id: 'peerMember' });
        assert.equal(result.status, 200, JSON.stringify(result.data));
        assert.equal(result.data.anchor_applied, false);
        assert.equal(state.route.assigned_to, 'peerMember');
        assert.equal(state.route.assigned_to_name, 'Peer');
        assert.equal(state.route.status, 'ACTIVE');
        // The order and anchor are left exactly as they were.
        assert.deepEqual(state.route.property_hashes, before.property_hashes);
        assert.equal(state.route.route_origin_mode, before.route_origin_mode);
        assert.deepEqual(state.route.metadata, before.metadata);
        assert.equal(state.queued.length, 0);
        // The manager is told what happened and why, never a bare generic error.
        assert.match(result.data.notice, /^Assigned\. The route could not be re-anchored to Peer's base/);
        assert.ok(result.data.notice.includes(failLoad.data.error));
        assert.equal(JSON.stringify(result.data).includes('Peer secret'), false);
    }
});

test('the Anchor control names why the route homes could not be loaded', async () => {
    const state = setup({ failLoad: { status: 403, data: { error: 'This route is not visible to the authenticated account.' } } });
    const before = JSON.stringify(state.route);
    const result = await state.call({ action: 'set_route', route_id: 'route', source: 'custom', location: custom });
    assert.equal(result.status, 409);
    assert.equal(result.data.error, "This route's homes could not be loaded: This route is not visible to the authenticated account.");
    assert.equal(JSON.stringify(state.route), before);
    assert.equal(state.records.length, 0);
});

// The anchor screen promises: "Exact addresses are only available to your
// manager and the rep assigned to this route." A Team Lead can assign and
// re-anchor a teammate's route, but that promise still holds for them.
test('a Team Lead manages route anchors without ever being sent a teammate\'s address', async () => {
    const state = setup({ actor: 'peer', teamLead: true });
    const leaks = result => /Private Base|33\.45\b|-112\.075|Route Meeting Point/.test(JSON.stringify(result.data));

    // Assign a teammate's route from their home base: saved, optimized, address withheld.
    const assigned = await state.call({ action: 'assign', route_id: 'route', member_id: 'member' });
    assert.equal(assigned.status, 200);
    assert.equal(state.route.route_origin_mode, 'anchor_round_trip');
    assert.equal(state.route.metadata.anchor.source, 'rep_base');
    assert.equal(assigned.data.anchor, null);
    assert.equal(assigned.data.anchor_hidden, true);
    assert.equal(leaks(assigned), false);

    const seen = await state.call({ action: 'get_route', route_id: 'route' });
    assert.equal(seen.status, 200);
    assert.deepEqual(seen.data, { anchor: null, source: 'rep_base', anchor_hidden: true });

    // A custom address on a teammate's route is withheld the same way.
    const customised = await state.call({ action: 'set_route', route_id: 'route', source: 'custom', location: custom });
    assert.equal(customised.status, 200);
    assert.equal(customised.data.anchor, null);
    assert.equal(leaks(customised), false);
    assert.deepEqual((await state.call({ action: 'get_route', route_id: 'route' })).data, { anchor: null, source: 'custom', anchor_hidden: true });

    // Their own route is theirs to see, like any assigned rep.
    const mine = await state.call({ action: 'assign', route_id: 'route', member_id: 'peerMember' });
    assert.equal(mine.data.anchor.address, 'Peer secret');
    assert.equal((await state.call({ action: 'get_route', route_id: 'route' })).data.anchor.address, 'Peer secret');

    // Handing it back to the teammate must not echo the teammate's home base,
    // even though the route was the Team Lead's own a moment ago.
    const handedBack = await state.call({ action: 'assign', route_id: 'route', member_id: 'member' });
    assert.equal(handedBack.status, 200);
    assert.equal(handedBack.data.anchor, null);
    assert.equal(leaks(handedBack), false);

    // An unanchored route has nothing to hide.
    await state.call({ action: 'set_route', route_id: 'route', source: 'none' });
    assert.deepEqual((await state.call({ action: 'get_route', route_id: 'route' })).data, { anchor: null, source: 'none', anchor_hidden: false });

    // Home bases themselves stay with the manager.
    assert.equal((await state.call({ action: 'list' })).status, 403);
    assert.equal((await state.call({ action: 'save_base', member_id: 'member', home_base: custom })).status, 403);

    // The manager and the assigned rep still get the address.
    const asManager = setup();
    await asManager.call({ action: 'assign', route_id: 'route', member_id: 'member' });
    assert.deepEqual((await asManager.call({ action: 'get_route', route_id: 'route' })).data.anchor, home);
    const screen = read('src/components/map/RouteAnchorSettings.jsx');
    assert.match(screen, /data\?\.anchor_hidden/);
    assert.match(read('src/lib/reoptimizeRouteAction.js'), /if \(response\.data\.anchor_hidden\) \{/);
});
