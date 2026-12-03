import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import {
  clearRouteMapPinCache,
  readCachedRoutePins,
  routePinCacheKey,
  slimRoutePinForCache,
  writeCachedRoutePins,
} from '../src/lib/routeMapPinCache.js';
import { readCachedRunRouteList, runRouteListCacheKey } from '../src/lib/runRouteList.js';
import { buildRepRouteScope } from '../src/components/rep/repRouteCollection.js';
import { routeLocationHint } from '../src/components/logic/routeHydrationCore.js';

function memoryForage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: async (key) => (store.has(key) ? store.get(key) : null),
    setItem: async (key, value) => { store.set(key, value); },
    removeItem: async (key) => { store.delete(key); },
    keys: async () => [...store.keys()],
  };
}

function loadAccountInteractionLogs(filterFn) {
  const source = fs.readFileSync(new URL('../src/lib/accountInteractionLogs.js', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    require: (name) => {
      if (name === '@/api/base44Client') return { base44: { entities: { InteractionLog: { filter: filterFn } } } };
      if (name === '@/lib/accountScope') {
        return {
          dedupeEntities: (rows) => {
            const seen = new Set();
            return rows.filter((row) => {
              const id = row?.id;
              if (!id || seen.has(id)) return false;
              seen.add(id);
              return true;
            });
          },
          getTenantManagerId: (user) => user?.team_manager_id || user?.id || null,
          getUserEmail: (user) => String(user?.email || '').trim().toLowerCase(),
          recordBelongsToCurrentAccount: () => false,
          toEntityArray: (res) => (Array.isArray(res) ? res : (res?.items || [])),
        };
      }
      throw new Error(`Unexpected import: ${name}`);
    },
  });
  return exports;
}

function loadRouteHydrationHandler({
  user = { id: 'manager_1', email: 'manager@example.com', role: 'user' },
  routes = [],
  workspaceRowsByEmail = {},
  fetchJobs = {},
  teamMembers = [],
} = {}) {
  const source = fs.readFileSync(new URL('../base44/functions/getRoutePropertiesByHashes/entry.ts', import.meta.url), 'utf8')
    .replace(/^import .*;\s*$/gm, '');
  let handler;
  const sqlCalls = [];
  const routeFilterCalls = [];
  const fetchJobCalls = [];
  const sql = async (strings, ...values) => {
    const query = strings.join(' ');
    sqlCalls.push({ query, values });
    if (query.includes('FROM workspace_properties')) {
      const email = values[0];
      const hashes = values[1] || [];
      return (workspaceRowsByEmail[email] || []).filter((row) => (
        hashes.includes(row.address_hash) || hashes.includes(row.legacy_hash)
      ));
    }
    return [];
  };
  const base44 = {
    auth: { me: async () => user },
    entities: {
      SavedRoute: {
        get: async (id) => routes.find((r) => r.id === id) || null,
        filter: async (query, sort, limit, skip, fields) => {
          routeFilterCalls.push({ query, fields });
          const ids = query?.id?.$in || [];
          return routes.filter((r) => ids.includes(r.id));
        },
      },
      InteractionLog: { filter: async () => [] },
    },
    asServiceRole: {
      entities: {
        MasterProperty: { filter: async () => [] },
        SavedRoute: { get: async () => null, filter: async () => [] },
        FetchJob: {
          get: async (id) => {
            fetchJobCalls.push(id);
            return fetchJobs[id] || null;
          },
        },
        TeamMember: {
          filter: async (query) => teamMembers.filter((m) => Object.entries(query).every(([k, v]) => m[k] === v)),
        },
        User: { get: async () => null },
      },
    },
  };
  vm.runInNewContext(source, {
    createClientFromRequest: () => base44,
    neon: () => sql,
    resolveTeamLeadAccess: async () => null,
    Deno: { serve: (fn) => { handler = fn; }, env: { get: (k) => (k === 'DATABASE_URL' ? 'postgres://test' : undefined) } },
    Response,
    Request,
    console,
  });
  return {
    sqlCalls,
    routeFilterCalls,
    fetchJobCalls,
    invoke: async (body) => {
      const res = await handler(new Request('https://example.test/hydrate', { method: 'POST', body: JSON.stringify(body) }));
      return { status: res.status, data: await res.json() };
    },
  };
}

test('fetchAccountInteractionLogs projects compact map fields and skips duplicate created_by rows via $nin', async () => {
  const calls = [];
  const rows = [
    { id: 'log-1', manager_id: 'mgr-1', created_by: 'boss@example.com', parsed_status: 'SOLD', description: 'long note', image_url: 'https://img' },
    { id: 'log-legacy', created_by: 'boss@example.com', parsed_status: 'CALLBACK', description: 'legacy note' },
  ];
  const { ACCOUNT_INTERACTION_LOG_FIELDS, fetchAccountInteractionLogs } = loadAccountInteractionLogs(async (query, sort, limit, skip, fields) => {
    calls.push({ query, fields });
    const matched = rows.filter((row) => Object.entries(query).every(([k, v]) => (
      v && typeof v === 'object' && Array.isArray(v.$nin) ? !v.$nin.includes(row[k]) : row[k] === v
    )));
    return matched.map((row) => Object.fromEntries(fields.filter((f) => row[f] !== undefined).map((f) => [f, row[f]])));
  });

  const result = await fetchAccountInteractionLogs({ id: 'mgr-1', email: 'boss@example.com' });
  assert.deepEqual([...result.map((r) => r.id)].sort(), ['log-1', 'log-legacy']);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.fields === ACCOUNT_INTERACTION_LOG_FIELDS));
  for (const heavy of ['description', 'image_url', 'property_address', 'homeowner_name', 'raw_input_text']) {
    assert.ok(!ACCOUNT_INTERACTION_LOG_FIELDS.includes(heavy));
  }
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1].query)), { created_by: 'boss@example.com', manager_id: { $nin: ['mgr-1'] } });
});

test('fetchAccountInteractionLogs falls back cleanly if a runtime rejects $nin with 400', async () => {
  const calls = [];
  const { fetchAccountInteractionLogs } = loadAccountInteractionLogs(async (query) => {
    calls.push(query);
    if (query?.manager_id?.$nin) throw Object.assign(new Error('Unsupported operator'), { status: 400 });
    if (query?.manager_id === 'mgr-1') return [{ id: 'a', manager_id: 'mgr-1' }];
    return [{ id: 'a', manager_id: 'mgr-1' }, { id: 'b', created_by: 'boss@example.com' }];
  });
  const result = await fetchAccountInteractionLogs({ id: 'mgr-1', email: 'boss@example.com' });
  assert.deepEqual([...result.map((r) => r.id)], ['a', 'b']);
  assert.equal(calls.length, 3);
});

test('routeMapPinCache restores complete pins instantaneously, invalidates on manifest edit, isolates viewers, and clears on logout', async () => {
  const cache = memoryForage();
  const route = {
    id: 'r1',
    updated_date: '2026-12-01T10:00:00Z',
    property_hashes: ['h1', 'h2'],
    properties: [
      { id: 'p1', address_hash: 'h1', lat: 33.4, lng: -112.1, full_address: '100 Main St', url: 'https://heavy-omitted' },
      { id: 'p2', address_hash: 'h2', lat: 33.5, lng: -112.2, full_address: '102 Main St' },
    ],
  };
  const recoveryOnly = {
    id: 'r-recovery',
    updated_date: '2026-12-01T10:00:00Z',
    property_hashes: ['h3'],
    properties: [{ id: 'p3', address_hash: 'h3', lat: 33.6, lng: -112.3, recovery_limited: true }],
  };

  const written = await writeCachedRoutePins([route, recoveryOnly], 'boss@example.com', cache);
  assert.equal(written, 1, 'recovery-limited routes are never persisted');
  assert.equal(slimRoutePinForCache(route.properties[0]).url, undefined);

  const hit = await readCachedRoutePins([{ id: 'r1', updated_date: '2026-12-01T10:00:00Z', property_hashes: ['h1', 'h2'] }], 'boss@example.com', cache);
  assert.equal(hit.length, 1);
  assert.deepEqual(hit[0].properties.map((p) => p.address_hash), ['h1', 'h2']);

  // Viewer isolation: another account never reads boss@example.com's cached pins.
  const otherViewer = await readCachedRoutePins([{ id: 'r1', updated_date: '2026-12-01T10:00:00Z', property_hashes: ['h1', 'h2'] }], 'other@example.com', cache);
  assert.equal(otherViewer.length, 0);

  // Manifest / updated_date invalidation: edited route misses cache cleanly.
  const edited = await readCachedRoutePins([{ id: 'r1', updated_date: '2026-12-02T10:00:00Z', property_hashes: ['h1', 'h2'] }], 'boss@example.com', cache);
  assert.equal(edited.length, 0);

  // Also seed a run route list entry and verify clearRouteMapPinCache wipes both.
  const scope = buildRepRouteScope({ id: 'u1', email: 'boss@example.com', app_role: 'manager' });
  await cache.setItem(runRouteListCacheKey(scope), [
    { id: 'r1', manager_id: 'u1', created_date: '2026-12-01T00:00:00Z' },
    { id: 'foreign', manager_id: 'other', created_date: '2026-12-01T00:00:00Z' },
  ]);
  const snapshot = await readCachedRunRouteList({ scope, cache });
  assert.deepEqual(snapshot.map((r) => r.id), ['r1'], 'cached route list enforces tenant scope');

  await clearRouteMapPinCache(cache);
  assert.equal(cache.store.has(routePinCacheKey('boss@example.com', 'r1')), false);
  assert.equal(cache.store.has(runRouteListCacheKey(scope)), false);
});

test('routeLocationHint finds coordinates from anchor, route_bounds, or end_location when road_geometry is omitted', () => {
  assert.deepEqual(routeLocationHint({ id: 'a', metadata: { anchor: { lat: 35.1, lng: -80.8 } } }), { lat: 35.1, lng: -80.8 });
  assert.deepEqual(routeLocationHint({ id: 'b', metadata: { route_bounds: { start: { lat: 35.2, lng: -80.7 } } } }), { lat: 35.2, lng: -80.7 });
  assert.deepEqual(routeLocationHint({ id: 'c', end_location: { lat: 35.3, lng: -80.6 } }), { lat: 35.3, lng: -80.6 });
});

test('getRoutePropertiesByHashes bulk route_ids hydrates Precision routes in one Neon query with projected SavedRoute fields and map slimming', async () => {
  const routes = [
    { id: 'p-1', manager_id: 'manager_1', created_by: 'manager@example.com', property_hashes: ['h1', 'h2'], metadata: { source: 'precision_generation_job' } },
    { id: 'p-2', manager_id: 'manager_1', created_by: 'manager@example.com', property_hashes: ['h3'], metadata: { source: 'precision_generation_job' } },
  ];
  const neonRows = [
    { id: 1, address_hash: 'h1', lat: 33.4, lng: -112.1, url: 'https://omit', h3_index: '8829', full_address: '1 Oak St' },
    { id: 2, address_hash: 'h2', lat: 33.5, lng: -112.2, url: 'https://omit', h3_index: '8829', full_address: '2 Oak St' },
    { id: 3, address_hash: 'h3', lat: 33.6, lng: -112.3, url: 'https://omit', h3_index: '8829', full_address: '3 Oak St' },
  ];
  const harness = loadRouteHydrationHandler({
    routes,
    workspaceRowsByEmail: { 'manager@example.com': neonRows },
  });

  const res = await harness.invoke({ route_ids: ['p-1', 'p-2'], fields: 'map' });
  assert.equal(res.status, 200);
  assert.equal(harness.sqlCalls.length, 1, 'both Precision routes hydrate in a single batched Neon query');
  assert.ok(Array.isArray(harness.routeFilterCalls[0].fields), 'SavedRoute bulk read projects fields');
  assert.ok(!harness.routeFilterCalls[0].fields.includes('metadata'), 'road geometry is never read in bulk mode');
  assert.deepEqual(res.data.routes.map((r) => [r.id, r.properties.map((p) => p.address_hash)]), [
    ['p-1', ['h1', 'h2']],
    ['p-2', ['h3']],
  ]);
  assert.equal(res.data.routes[0].properties[0].url, undefined, 'fields=map strips heavy unused fields');
  assert.equal(res.data.routes[0].properties[0].full_address, '1 Oak St');
});

test('getRoutePropertiesByHashes skips FetchJob lookup when primary workspace already covers all route hashes', async () => {
  const route = {
    id: 'p-1',
    manager_id: 'manager_1',
    created_by: 'manager@example.com',
    property_hashes: ['h1'],
    metadata: { precision_area: { job_id: 'job_123' } },
  };
  const harness = loadRouteHydrationHandler({
    routes: [route],
    workspaceRowsByEmail: { 'manager@example.com': [{ id: 1, address_hash: 'h1', lat: 33.4, lng: -112.1 }] },
    fetchJobs: { job_123: { id: 'job_123', user_email: 'manager@example.com', precision_usage_user_id: 'manager_1' } },
  });

  const res = await harness.invoke({ route_id: 'p-1', address_hashes: ['h1'], fields: 'map' });
  assert.equal(res.status, 200);
  assert.equal(res.data.count, 1);
  assert.equal(harness.fetchJobCalls.length, 0, 'FetchJob.get is skipped when primary workspace has every hash');
});
