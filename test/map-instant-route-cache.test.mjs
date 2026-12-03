import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import {
  CACHED_MAP_PIN_FIELDS,
  clearRouteMapPinCache,
  readCachedRoutePins,
  routePinCacheKey,
  slimRoutePinForCache,
  writeCachedRoutePins,
} from '../src/lib/routeMapPinCache.js';
import { readCachedRunRouteList, runRouteListCacheKey } from '../src/lib/runRouteList.js';
import { buildRepRouteScope } from '../src/components/rep/repRouteCollection.js';
import { routeLocationHint } from '../src/components/logic/routeHydrationCore.js';
import { isHouseNoteLog } from '../src/components/logic/outcomeStatus.js';

function memoryForage(initial = {}, { writeDelayMs = 0 } = {}) {
  const store = new Map(Object.entries(initial));
  const wait = () => (writeDelayMs ? new Promise((resolve) => setTimeout(resolve, writeDelayMs)) : Promise.resolve());
  return {
    store,
    getItem: async (key) => {
      await wait();
      return store.has(key) ? structuredClone(store.get(key)) : null;
    },
    setItem: async (key, value) => {
      await wait();
      store.set(key, structuredClone(value));
    },
    removeItem: async (key) => { store.delete(key); },
    keys: async () => [...store.keys()],
  };
}

function matchesFilter(row, query) {
  return Object.entries(query).every(([field, cond]) => {
    if (field === '$or' && Array.isArray(cond)) return cond.some((branch) => matchesFilter(row, branch));
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      if ('$exists' in cond && (row[field] !== undefined) !== Boolean(cond.$exists)) return false;
      if (Array.isArray(cond.$nin) && cond.$nin.includes(row[field])) return false;
      if (Array.isArray(cond.$in) && !cond.$in.includes(row[field])) return false;
      return true;
    }
    return row[field] === cond;
  });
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
  masterProperties = [],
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
        MasterProperty: {
          filter: async (query) => {
            const [field, cond] = Object.entries(query || {})[0] || [];
            const vals = Array.isArray(cond) ? cond : (cond?.$in || [cond]);
            return masterProperties.filter((p) => vals.includes(p[field]) && (!query.manager_id || p.manager_id === query.manager_id));
          },
        },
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

test('fetchAccountInteractionLogs keeps description for legacy house notes, omits heavy fields, and explicitly matches missing/null/empty manager_id', async () => {
  const calls = [];
  const rows = [
    { id: 'log-1', manager_id: 'mgr-1', created_by: 'boss@example.com', parsed_status: 'SOLD', description: 'closed deal', image_url: 'https://img' },
    { id: 'log-note', manager_id: 'mgr-1', created_by: 'boss@example.com', description: 'gate code 1234' },
    { id: 'log-legacy-missing', created_by: 'boss@example.com', parsed_status: 'CALLBACK', description: 'call back' },
    { id: 'log-legacy-null', manager_id: null, created_by: 'boss@example.com', parsed_status: 'NO_ANSWER' },
    { id: 'log-legacy-empty', manager_id: '', created_by: 'boss@example.com', parsed_status: 'HARD_NO' },
  ];
  const { ACCOUNT_INTERACTION_LOG_FIELDS, fetchAccountInteractionLogs } = loadAccountInteractionLogs(async (query, sort, limit, skip, fields) => {
    calls.push({ query, fields });
    const matched = rows.filter((row) => matchesFilter(row, query));
    return matched.map((row) => Object.fromEntries(fields.filter((f) => row[f] !== undefined).map((f) => [f, row[f]])));
  });

  const result = await fetchAccountInteractionLogs({ id: 'mgr-1', email: 'boss@example.com' });
  assert.deepEqual([...result.map((r) => r.id)].sort(), ['log-1', 'log-legacy-empty', 'log-legacy-missing', 'log-legacy-null', 'log-note']);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.fields === ACCOUNT_INTERACTION_LOG_FIELDS));
  assert.ok(ACCOUNT_INTERACTION_LOG_FIELDS.includes('description'), 'description must be retained for legacy house-note detection');
  const noteRow = result.find((r) => r.id === 'log-note');
  assert.equal(isHouseNoteLog(noteRow), true, 'legacy note without source tag is still recognized as a house note');
  for (const heavy of ['image_url', 'property_address', 'homeowner_name', 'raw_input_text']) {
    assert.ok(!ACCOUNT_INTERACTION_LOG_FIELDS.includes(heavy));
  }
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1].query)), {
    created_by: 'boss@example.com',
    $or: [
      { manager_id: { $exists: false } },
      { manager_id: null },
      { manager_id: '' },
      { manager_id: { $nin: ['mgr-1'] } },
    ],
  });
});

test('fetchAccountInteractionLogs falls back cleanly if a runtime rejects $or with 400', async () => {
  const calls = [];
  const { fetchAccountInteractionLogs } = loadAccountInteractionLogs(async (query) => {
    calls.push(query);
    if (query?.$or) throw Object.assign(new Error('Unsupported operator'), { status: 400 });
    if (query?.manager_id === 'mgr-1') return [{ id: 'a', manager_id: 'mgr-1' }];
    return [{ id: 'a', manager_id: 'mgr-1' }, { id: 'b', created_by: 'boss@example.com' }];
  });
  const result = await fetchAccountInteractionLogs({ id: 'mgr-1', email: 'boss@example.com' });
  assert.deepEqual([...result.map((r) => r.id)], ['a', 'b']);
  assert.equal(calls.length, 3);
});

test('routeMapPinCache preserves confidence coloring and house detail fields, isolates viewers, and clears on logout', async () => {
  const cache = memoryForage();
  const fullProp = {
    id: 'p1', address_hash: 'h1', lat: 33.4, lng: -112.1, full_address: '100 Main St',
    sale_confidence: 'verified', beds: 4, baths: 3, sqft: 2450, lot_size: 8000, year_built: 2018,
    property_type: 'Single Family', sale_type: 'arms_length', owner_occupied: true,
    owner_phone: '555-0100', url: 'https://listing.test/1', raw_metadata: { county: 'Mecklenburg' },
    huge_unused_blob: 'x'.repeat(1000),
  };
  const route = {
    id: 'r1',
    updated_date: '2026-12-01T10:00:00Z',
    property_hashes: ['h1', 'h2'],
    properties: [
      fullProp,
      { id: 'p2', address_hash: 'h2', lat: 33.5, lng: -112.2, full_address: '102 Main St', sale_confidence: 'high' },
    ],
  };
  const recoveryOnly = {
    id: 'r-recovery',
    updated_date: '2026-12-01T10:00:00Z',
    property_hashes: ['h3'],
    properties: [{ id: 'p3', address_hash: 'h3', lat: 33.6, lng: -112.3, recovery_limited: true }],
  };

  for (const required of ['sale_confidence', 'beds', 'baths', 'sqft', 'year_built', 'property_type', 'raw_metadata', 'owner_phone', 'url']) {
    assert.ok(CACHED_MAP_PIN_FIELDS.includes(required), `missing ${required}`);
  }
  const slim = slimRoutePinForCache(fullProp);
  assert.equal(slim.sale_confidence, 'verified');
  assert.equal(slim.beds, 4);
  assert.equal(slim.baths, 3);
  assert.equal(slim.sqft, 2450);
  assert.equal(slim.year_built, 2018);
  assert.equal(slim.property_type, 'Single Family');
  assert.equal(slim.raw_metadata.county, 'Mecklenburg');
  assert.equal(slim.owner_phone, '555-0100');
  assert.equal(slim.url, 'https://listing.test/1');
  assert.equal(slim.huge_unused_blob, undefined);

  const written = await writeCachedRoutePins([route, recoveryOnly], 'boss@example.com', cache);
  assert.equal(written, 1, 'recovery-limited routes are never persisted');

  const hit = await readCachedRoutePins([{ id: 'r1', updated_date: '2026-12-01T10:00:00Z', property_hashes: ['h1', 'h2'] }], 'boss@example.com', cache);
  assert.equal(hit.length, 1);
  assert.equal(hit[0].properties[0].sale_confidence, 'verified');
  assert.equal(hit[0].properties[0].beds, 4);
  assert.equal(hit[0].properties[0].year_built, 2018);

  const otherViewer = await readCachedRoutePins([{ id: 'r1', updated_date: '2026-12-01T10:00:00Z', property_hashes: ['h1', 'h2'] }], 'other@example.com', cache);
  assert.equal(otherViewer.length, 0);

  const edited = await readCachedRoutePins([{ id: 'r1', updated_date: '2026-12-02T10:00:00Z', property_hashes: ['h1', 'h2'] }], 'boss@example.com', cache);
  assert.equal(edited.length, 0);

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

test('overlapping writeCachedRoutePins calls serialize so no route is lost from the shared index', async () => {
  const cache = memoryForage({}, { writeDelayMs: 5 });
  const makeRoute = (id) => ({
    id,
    updated_date: '2026-12-01T10:00:00Z',
    property_hashes: [`${id}-h1`],
    properties: [{ id: `${id}-p1`, address_hash: `${id}-h1`, lat: 33.4, lng: -112.1 }],
  });

  await Promise.all([
    writeCachedRoutePins([makeRoute('r1')], 'boss@example.com', cache),
    writeCachedRoutePins([makeRoute('r2')], 'boss@example.com', cache),
    writeCachedRoutePins([makeRoute('r3')], 'boss@example.com', cache),
  ]);

  const index = await cache.getItem('fk_route_map_pins_index_v2');
  assert.deepEqual(index.map((entry) => entry.key).sort(), [
    routePinCacheKey('boss@example.com', 'r1'),
    routePinCacheKey('boss@example.com', 'r2'),
    routePinCacheKey('boss@example.com', 'r3'),
  ]);
});

test('routeLocationHint finds coordinates from anchor, route_bounds, or end_location when road_geometry is omitted', () => {
  assert.deepEqual(routeLocationHint({ id: 'a', metadata: { anchor: { lat: 35.1, lng: -80.8 } } }), { lat: 35.1, lng: -80.8 });
  assert.deepEqual(routeLocationHint({ id: 'b', metadata: { route_bounds: { start: { lat: 35.2, lng: -80.7 } } } }), { lat: 35.2, lng: -80.7 });
  assert.deepEqual(routeLocationHint({ id: 'c', end_location: { lat: 35.3, lng: -80.6 } }), { lat: 35.3, lng: -80.6 });
});

test('getRoutePropertiesByHashes bulk route_ids keeps url/owner_phone/raw_metadata and resolves mixed Precision + import batches', async () => {
  const routes = [
    { id: 'p-1', manager_id: 'manager_1', created_by: 'manager@example.com', property_hashes: ['h1'], metadata: { source: 'precision_generation_job' } },
    { id: 'csv-2', manager_id: 'manager_1', created_by: 'manager@example.com', property_hashes: ['custom-hash-2'], metadata: { source: 'csv_import' } },
  ];
  const neonRows = [
    { id: 1, address_hash: 'h1', lat: 33.4, lng: -112.1, url: 'https://keep', owner_phone: '555-1234', h3_index: '8829', full_address: '1 Oak St', sale_confidence: 'high' },
  ];
  const masterProperties = [
    {
      id: 'imp-2', address_hash: 'custom-hash-2', manager_id: 'manager_1',
      created_by: 'service+abc@no-reply.base44.com', data_source: 'csv_import',
      lat: 33.5, lng: -112.2, full_address: '2 Elm St', raw_metadata: { county: 'Wake' },
    },
  ];
  const harness = loadRouteHydrationHandler({
    routes,
    workspaceRowsByEmail: { 'manager@example.com': neonRows },
    masterProperties,
  });

  const res = await harness.invoke({ route_ids: ['p-1', 'csv-2'], fields: 'map' });
  assert.equal(res.status, 200);
  assert.equal(harness.sqlCalls.length, 1);
  assert.ok(Array.isArray(harness.routeFilterCalls[0].fields), 'SavedRoute bulk read projects fields');
  assert.ok(!harness.routeFilterCalls[0].fields.includes('metadata'), 'road geometry is never read in bulk mode');
  assert.deepEqual(res.data.routes.map((r) => [r.id, r.properties.map((p) => p.address_hash)]), [
    ['p-1', ['h1']],
    ['csv-2', ['custom-hash-2']],
  ]);
  assert.equal(res.data.routes[0].properties[0].url, 'https://keep');
  assert.equal(res.data.routes[0].properties[0].owner_phone, '555-1234');
  assert.equal(res.data.routes[0].properties[0].h3_index, undefined);
  assert.equal(res.data.routes[1].properties[0].raw_metadata.county, 'Wake');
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
