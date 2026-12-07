import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { matchesUploadAge, newestUploadFirst, stopUploadedAt, uploadAgeDays, uploadAgeLabel, withStopsAdded } from '../src/lib/routeUploadAge.js';
import { preparePropertyImport } from '../src/components/import/propertyImportData.js';
import { savePropertyImport } from '../src/components/import/savePropertyImport.js';

const readSource = (relativePath) => fs.readFileSync(path.resolve(relativePath), 'utf8');
const at = (day, hour = 12) => new Date(2026, 11, day, hour).toISOString(); // local time, December 2026

test('a stop is dated by when it was added to the route, else when the house was first uploaded', () => {
  const route = { created_date: at(1), metadata: { stop_added_at: { a: at(3, 9) } } };
  assert.equal(stopUploadedAt(route, { address_hash: 'a', created_date: at(1) }), at(3, 9));
  assert.equal(stopUploadedAt(route, { address_hash: 'new', legacy_hash: 'a' }), at(3, 9));
  assert.equal(stopUploadedAt(route, { address_hash: 'b', created_date: at(2) }), at(2));
  assert.equal(stopUploadedAt(route, { address_hash: 'c' }), at(1));
  assert.equal(stopUploadedAt({}, { address_hash: 'c' }), null);
});

test('upload age counts calendar days and filters by them', () => {
  const now = new Date(2026, 11, 3, 16, 0);
  assert.equal(uploadAgeDays(at(3, 1), now), 0);
  assert.equal(uploadAgeDays(at(2, 23), now), 1);
  assert.equal(uploadAgeDays(new Date(2026, 10, 26, 12).toISOString(), now), 7);
  assert.equal(uploadAgeDays(null, now), null);
  assert.equal(uploadAgeLabel(0), 'Uploaded today');
  assert.equal(uploadAgeLabel(1), 'Uploaded yesterday');
  assert.equal(uploadAgeLabel(9), 'Uploaded 9d ago');

  assert.equal(matchesUploadAge(0, 'today'), true);
  assert.equal(matchesUploadAge(1, 'today'), false);
  assert.equal(matchesUploadAge(2, '3d'), true);
  assert.equal(matchesUploadAge(3, '3d'), false);
  assert.equal(matchesUploadAge(6, '7d'), true);
  assert.equal(matchesUploadAge(7, 'older'), true);
  assert.equal(matchesUploadAge(6, 'older'), false);
  assert.equal(matchesUploadAge(null, 'today'), false);
  assert.equal(matchesUploadAge(null, 'all'), true);
});

test('newest upload comes first, each upload keeping its walking order', () => {
  const now = new Date(2026, 11, 3, 16, 0);
  const uploaded = new Map([['o1', at(1)], ['n1', at(3, 8)], ['o2', at(1)], ['m1', at(2)], ['n2', at(3, 9)], ['x', null]]);
  assert.deepEqual(newestUploadFirst(['o1', 'n1', 'x', 'o2', 'm1', 'n2'], uploaded, now), ['n1', 'n2', 'm1', 'o1', 'o2', 'x']);
  assert.deepEqual(withStopsAdded({ a: 'kept' }, ['a', 'b', ''], 'now'), { a: 'kept', b: 'now' });
});

const user = { id: 'manager-1', email: 'manager@example.com', full_name: 'Manager' };
const located = async (addresses) => addresses.map((_, index) => ({ lat: 27.95 + index * 0.001, lng: -82.46, source: 'census' }));

function mockClient(initialRoute) {
  let route = structuredClone(initialRoute);
  const updates = [];
  const client = { entities: {
    SavedRoute: {
      get: async () => structuredClone(route),
      update: async (id, payload) => { updates.push(payload); route = { ...route, ...payload }; return route; },
    },
    MasterProperty: {
      filter: async () => [],
      bulkCreate: async (batch) => batch,
    },
  } };
  return { client, updates };
}

test('an upload to an existing route leads the route and records when its stops were added', async () => {
  const existing = [
    { address_hash: 'old-1', address: '1 Old St', full_address: '1 Old St', city: 'Tampa', state: 'FL', zip_code: '33605', lat: 27.9, lng: -82.4, created_date: at(1) },
    { address_hash: 'old-2', address: '2 Old St', full_address: '2 Old St', city: 'Tampa', state: 'FL', zip_code: '33605', lat: 27.91, lng: -82.4, created_date: at(1) },
  ];
  const route = { id: 'route-1', manager_id: user.id, status: 'ACTIVE', property_hashes: ['old-1', 'old-2'], metrics: {}, metadata: {} };
  const batch = await preparePropertyImport([
    { Address: '10 New Ave', City: 'Tampa', State: 'FL', Zip: '33605' },
    { Address: '12 New Ave', City: 'Tampa', State: 'FL', Zip: '33605' },
  ], 'Tampa.12.03.xlsx', { geocodeBatch: located });
  // The optimizer interleaves new and old stops by distance.
  const optimize = async (stops) => [stops[2], stops[0], stops[3], stops[1]];

  const plain = mockClient(route);
  const unchanged = await savePropertyImport(batch, { client: plain.client, user, routeId: route.id, loadRouteProperties: async () => existing, optimize });
  assert.equal(unchanged.route.metadata.stop_added_at, undefined);

  const mock = mockClient(route);
  const result = await savePropertyImport(batch, { client: mock.client, user, routeId: route.id, loadRouteProperties: async () => existing, optimize, uploadOrder: true });
  const hashes = result.route.property_hashes;
  const newHashes = batch.properties.map((property) => property.address_hash);
  assert.deepEqual(new Set(hashes.slice(0, 2)), new Set(newHashes));
  assert.deepEqual(hashes.slice(2), ['old-1', 'old-2']);
  const update = mock.updates.at(-1);
  for (const hash of newHashes) assert.ok(update.metadata.stop_added_at[hash]);
  assert.equal(update.metadata.stop_added_at['old-1'], undefined);
  assert.equal(update.metadata.upload_order, 'newest_first');
  assert.equal(result.optimization.uploadOrdered, true);
});

test('newest-upload-first is switched on per workspace', () => {
  assert.match(readSource('src/components/dashboard/CsvUploader.jsx'), /uploadOrder: accountHasFeature\(currentUser, WORKSPACE_FEATURE\.ROUTE_UPLOAD_AGE\)/);
  assert.match(readSource('src/pages/RepHome.jsx'), /useWorkspaceFeature\(WORKSPACE_FEATURE\.ROUTE_UPLOAD_AGE\)/);
  assert.match(readSource('src/components/routes/RouteChecklist.jsx'), /useWorkspaceFeature\(WORKSPACE_FEATURE\.ROUTE_UPLOAD_AGE\)/);
});

import { MAP_ROUTE_METADATA_KEYS } from '../src/lib/mapRouteFields.js';

test('the manager map keeps each stop\'s upload time on the routes it loads', () => {
  // The map asks Base44 for named metadata keys only; without these the route
  // checklist, and routes split from the map, lose the upload times.
  assert.ok(MAP_ROUTE_METADATA_KEYS.includes('stop_added_at'));
  assert.ok(MAP_ROUTE_METADATA_KEYS.includes('upload_order'));
  const checklist = readSource('src/components/routes/RouteChecklist.jsx');
  assert.match(checklist, /uploadAgeLabel\(uploadedDays\)/);
  // Three filter controls wrap on a phone instead of squeezing.
  assert.match(readSource('src/pages/RepHome.jsx'), /showUploadAge \? 'flex-wrap sm:flex-nowrap' : ''/);
});
