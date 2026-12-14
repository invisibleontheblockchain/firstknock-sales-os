import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ExcelJS from 'exceljs';
import ts from 'typescript';
import { parsePropertyImportFile, workbookToRows } from '../src/components/import/propertyImportFile.js';
import { preparePropertyImport, propertyAddressKey, mergeImportedStops, geocodePropertyImportBatch, legacyImportHash, findImportedStopsOnOtherRoutes, sameImportedAddress } from '../src/components/import/propertyImportData.js';
import { savePropertyImport, canAppendToRoute } from '../src/components/import/savePropertyImport.js';
import { buildRouteNavigationPlan } from '../src/components/logic/routeNavigation.js';

const user = { id: 'manager-1', email: 'manager@example.com', full_name: 'Manager' };
const sourceRow = (overrides = {}) => ({ 'Husband Name': 'Jody', 'Wife Name': 'April', 'Last Name': 'Davis ', Address: '3103 E 23rd Ave', City: 'Tampa', State: 'FL', Zip: 33605, County: 'Hills', ...overrides });
const locate = async addresses => addresses.map(() => ({ lat: 27.95, lng: -82.46, source: 'census' }));
const prepare = (rows, options = {}) => preparePropertyImport(rows, 'Tampa.xlsx', { geocodeBatch: locate, ...options });
const property = (hash, address, zip = '33605') => ({ address_hash: hash, address, full_address: address, zip_code: zip, city: 'Tampa', state: 'FL', lat: 27.95, lng: -82.46 });

test('CSV and Excel imports navigate to the written house number even with imprecise coordinates', async () => {
  const csv = 'Address,City,State,ZIP,Latitude,Longitude\n317 Main St,Phoenix,AZ,85001,33.4,-112.1';
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Addresses');
  sheet.addRow(['Address', 'City', 'State', 'ZIP', 'Latitude', 'Longitude']);
  sheet.addRow(['317 Main St', 'Phoenix', 'AZ', '85001', 33.4, -112.1]);
  const buffer = await workbook.xlsx.writeBuffer();
  for (const file of [
    { name: 'homes.csv', text: async () => csv },
    { name: 'homes.xlsx', arrayBuffer: async () => buffer },
  ]) {
    const rows = await parsePropertyImportFile(file);
    const prepared = await preparePropertyImport(rows, file.name);
    assert.equal(prepared.properties[0].full_address, '317 Main St');
    for (const provider of ['google', 'apple']) {
      const plan = buildRouteNavigationPlan(prepared.properties, { provider });
      assert.equal(new URL(plan.batches[0].url).searchParams.get('destination'), '317 Main St, Phoenix, AZ 85001');
    }
  }
});

test('Tampa columns preserve names, county and ZIP and deduplicate before geocoding', async () => {
  let requested;
  const batch = await prepare([sourceRow(), sourceRow({ Address: '3103 e 23rd Avenue' })], {
    geocodeBatch: async addresses => { requested = addresses; return locate(addresses); },
  });
  assert.equal(requested.length, 1);
  assert.equal('Husband Name' in requested[0], false);
  assert.equal(batch.properties[0].owner_full_name, 'Jody & April Davis');
  assert.equal(batch.properties[0].zip_code, '33605');
  assert.equal(batch.properties[0].raw_metadata.County, 'Hills');
  assert.deepEqual(batch.summary, { ready: 1, skipped: 0, duplicatesRemoved: 1 });
  const again = await prepare([sourceRow()], { geocodeBatch: async () => [{ lat: 27.95001, lng: -82.46001 }] });
  assert.equal(batch.properties[0].address_hash, again.properties[0].address_hash);
});

test('Excel reads title rows, multiple visible sheets, cached formulas and ignores formatting-only cells', async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Tampa');
  sheet.addRow(['Tampa addresses']);
  sheet.addRow(['Address', 'City', 'State', 'Zip', null, 'Last Name']);
  sheet.addRow(['123 Main St', 'Tampa', 'FL', { formula: '33605', result: 33605 }, null, { richText: [{ text: 'Davis' }] }]);
  sheet.getCell('P80').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF000000' } };
  const second = workbook.addWorksheet('More');
  second.addRow(['Address', 'City', 'State', 'Zip']);
  second.addRow(['125 Main St', 'Tampa', 'FL', 33605]);
  const hidden = workbook.addWorksheet('Hidden', { state: 'hidden' });
  hidden.addRow(['Address', 'City']); hidden.addRow(['999 Wrong St', 'Elsewhere']);
  const bytes = await workbook.xlsx.writeBuffer();
  const rows = await parsePropertyImportFile({ name: 'Tampa.xlsx', arrayBuffer: async () => bytes });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].Zip, 33605);
  assert.equal(rows[0]['Last Name'], 'Davis');
  assert.equal(Object.keys(rows[0]).some(header => !header), false);
  assert.throws(() => workbookToRows(new ExcelJS.Workbook()), /No property rows/);
  const history = new ExcelJS.Workbook();
  const historySheet = history.addWorksheet('Activity History');
  historySheet.addRow(['address_hash', 'status']);
  historySheet.addRow(['legacy-stop', 'SOLD']);
  assert.deepEqual(workbookToRows(history), [{ address_hash: 'legacy-stop', status: 'SOLD' }]);
});

// Flotilla's 12.03 files: the header row had been pasted across the whole
// sheet (1,024 copies, out to column XEV). The last copy of "Address" was empty
// and replaced the real column, so every upload failed with "No properties
// could be located".
test('a header row copied across the sheet still reads the real columns', async () => {
  const headers = ['Husband Name', 'Wife Name', 'Last Name', 'Address', 'City', 'State', 'ZIP', 'County'];
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Sheet1');
  for (let copy = 0; copy < 1024; copy += 1) {
    headers.forEach((header, index) => { sheet.getRow(1).getCell(copy * 16 + index + 1).value = header; });
  }
  sheet.getRow(2).values = [null, 'April', 'Davis', '3103 E 23rd Ave', 'Tampa', 'FL', 33605, 'Hillsborough'];
  sheet.getRow(3).values = [null, 'Occupant', null, '317 Main St', 'Tampa', 'FL', 33606, 'Hillsborough'];
  const bytes = await workbook.xlsx.writeBuffer();

  const started = Date.now();
  const rows = await parsePropertyImportFile({ name: 'Clay.12.03.xlsx', arrayBuffer: async () => bytes });
  assert.ok(Date.now() - started < 5000);
  assert.equal(rows.length, 2);
  // Only the real columns: empty copies are not carried into every house.
  assert.deepEqual(Object.keys(rows[0]), headers);
  assert.equal(rows[0].Address, '3103 E 23rd Ave');
  assert.equal(rows[1].ZIP, 33606);

  let looked;
  const prepared = await preparePropertyImport(rows, 'Clay.12.03.xlsx', {
    geocodeBatch: async addresses => { looked = addresses; return locate(addresses); },
  });
  assert.deepEqual(looked.map(item => item.address), ['3103 E 23rd Ave', '317 Main St']);
  assert.deepEqual(prepared.summary, { ready: 2, skipped: 0, duplicatesRemoved: 0 });
  assert.deepEqual(Object.keys(prepared.properties[0].raw_metadata).filter(key => !['geocoding_source', 'county'].includes(key)), headers);
});

test('a repeated header that holds data keeps the first column and its own copy', async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Sheet1');
  sheet.addRow(['Address', 'City', 'State', 'Zip', 'Address', 'Notes', 'Notes']);
  sheet.addRow(['123 Main St', 'Tampa', 'FL', 33605, 'PO Box 9', 'gate code 1234', null]);
  const bytes = await workbook.xlsx.writeBuffer();
  const rows = await parsePropertyImportFile({ name: 'list.xlsx', arrayBuffer: async () => bytes });
  assert.deepEqual(rows, [{ Address: '123 Main St', City: 'Tampa', State: 'FL', Zip: 33605, 'Address (2)': 'PO Box 9', Notes: 'gate code 1234' }]);
  const prepared = await prepare(rows);
  assert.equal(prepared.properties[0].address, '123 Main St');
});

test('an Address column that is empty on every row says so instead of blaming the addresses', async () => {
  const blank = [sourceRow({ Address: null }), sourceRow({ Address: '  ' })];
  await assert.rejects(prepare(blank, { geocodeBatch: () => assert.fail('nothing to look up') }), /Every row in Tampa\.xlsx has an empty Address column/);
  // A real lookup miss keeps the original message.
  await assert.rejects(prepare([sourceRow(), sourceRow({ Address: '' })], { geocodeBatch: async () => [{ reason: 'No match' }] }), /No properties could be located/);
});

test('CSV and wrapped JSON share the same property pipeline; malformed files fail', async () => {
  const csv = await parsePropertyImportFile({ name: 'LIST.CSV', text: async () => 'Address,City,State,Zip\n123 Main St,Tampa,FL,33605\n' });
  const json = await parsePropertyImportFile({ name: 'list.json', text: async () => JSON.stringify({ properties: [sourceRow()] }) });
  assert.equal(csv.length, 1); assert.equal(json.length, 1);
  await assert.rejects(parsePropertyImportFile({ name: 'list.csv', text: async () => 'Address,City\n"bad,Tampa' }), /unclosed quote/);
  await assert.rejects(parsePropertyImportFile({ name: 'list.xls' }), /xlsx/);
  await assert.rejects(parsePropertyImportFile({ name: 'list.json', text: async () => '[1,2]' }), /property objects/);
});

test('coordinates bypass lookup, invalid coordinates are located and lookup failures never masquerade as success', async () => {
  const batch = await prepare([sourceRow({ lat: '27.95', lng: '-82.46' })], { geocodeBatch: () => assert.fail('should not geocode') });
  assert.equal(batch.summary.ready, 1);
  const partial = await prepare([sourceRow(), sourceRow({ Address: '999 Unknown St' }), sourceRow({ Address: '' })], {
    geocodeBatch: async () => [{ lat: 27.95, lng: -82.46 }, { reason: 'No match' }],
  });
  assert.equal(partial.summary.skipped, 2);
  assert.equal(partial.skippedRows[0].reason, 'Missing address and coordinates');
  assert.equal(partial.skippedRows[1].reason, 'No match');
  await assert.rejects(prepare([sourceRow()], { geocodeBatch: async () => { throw new Error('Service down'); } }), /Service down/);
  await assert.rejects(prepare([sourceRow()], { geocodeBatch: async () => [] }), /incomplete/);
  await assert.rejects(prepare([sourceRow()], { geocodeBatch: async () => [null] }), /No properties could be located/);
});

test('address lookup runs in bounded batches and different addresses without a locality do not collide', async () => {
  const sizes = [];
  const batch = await prepare(Array.from({ length: 205 }, (_, i) => sourceRow({ Address: `${i + 1} Main St` })), {
    geocodeBatch: async addresses => { sizes.push(addresses.length); return locate(addresses); },
  });
  assert.deepEqual(sizes, [100, 100, 5]); assert.equal(batch.properties.length, 205);
  const noArea = await prepare([sourceRow({ Address: '1 Main St', Zip: '', State: '', City: '' }), sourceRow({ Address: '2 Main St', Zip: '', State: '', City: '' })]);
  assert.equal(noArea.properties.length, 2);
  assert.notEqual(noArea.properties[0].address_hash, noArea.properties[1].address_hash);
});

test('merge preserves legacy stop hashes and order and keeps different ZIPs and units distinct', () => {
  const route = { property_hashes: ['old-b', 'old-a'] };
  const existing = [property('old-b', '3103 E 23rd Ave'), property('old-a', '125 Main St')];
  const merged = mergeImportedStops(route, existing, [property('new-same', '3103 East 23rd Avenue'), property('new-unit', '3103 E 23rd Ave Apt 2'), property('new-zip', '3103 E 23rd Ave', '33606')]);
  assert.equal(merged.duplicatesRemoved, 1);
  assert.deepEqual(merged.propertyHashes, ['old-b', 'old-a', 'new-unit', 'new-zip']);
  assert.notEqual(propertyAddressKey(existing[0]), propertyAddressKey(property('x', '3103 E 23rd Ave Apt 2')));
  assert.notEqual(propertyAddressKey(existing[0]), propertyAddressKey(property('x', '3103 E 23rd Ave, Apt 2')));
  assert.equal(propertyAddressKey(property('x', '3103 E 23rd Ave #2')), propertyAddressKey(property('x', '3103 E 23rd Ave Apt 2')));
});

function mockClient(initialRoute, initialProperties = []) {
  let route = structuredClone(initialRoute);
  const properties = [...initialProperties];
  const writes = { createdRoutes: [], routeUpdates: [], propertyBatches: [] };
  const client = { entities: {
    SavedRoute: {
      get: async () => structuredClone(route),
      create: async payload => { writes.createdRoutes.push(payload); route = { id: 'new-route', ...payload }; return route; },
      update: async (id, payload) => { writes.routeUpdates.push({ id, payload }); route = { ...route, ...payload }; return route; },
    },
    MasterProperty: {
      filter: async filter => properties.filter(p => (!filter.created_by || p.created_by === filter.created_by) && (!filter.manager_id || p.manager_id === filter.manager_id) && filter.address_hash.$in.includes(p.address_hash)),
      bulkCreate: async batch => { writes.propertyBatches.push(batch); properties.push(...batch); return batch; },
    },
  } };
  return { client, properties, writes, setRoute: value => { route = value; } };
}

const existingRoute = { id: 'route-1', name: 'Tampa route', manager_id: user.id, assigned_to: 'rep-1', assigned_to_name: 'Alex', status: 'IN_PROGRESS', property_hashes: ['legacy-a'], metrics: { house_count: 1, score: 82 }, metadata: { campaign: 'Tampa' }, start_location: { lat: 27.94, lng: -82.47 } };

test('saving an additional file updates the existing route without changing assignment, progress or order', async () => {
  const old = property('legacy-a', '3103 E 23rd Ave');
  const mock = mockClient(existingRoute);
  const batch = await prepare([sourceRow(), sourceRow({ Address: '3200 E 23rd Ave' })]);
  const result = await savePropertyImport(batch, { client: mock.client, user, routeId: existingRoute.id, loadRouteProperties: async () => [old] });
  assert.equal(mock.writes.createdRoutes.length, 0);
  assert.equal(mock.writes.propertyBatches[0].length, 1);
  assert.equal(result.added, 1); assert.equal(result.total, 2); assert.equal(result.duplicatesRemoved, 1);
  assert.equal(result.route.property_hashes[0], 'legacy-a');
  for (const key of ['name', 'assigned_to', 'assigned_to_name', 'status', 'manager_id', 'start_location']) assert.deepEqual(result.route[key], existingRoute[key]);
  assert.equal(result.route.metrics.score, 82); assert.equal(result.route.metadata.campaign, 'Tampa');
  assert.equal(result.route.metadata.imports[0].file_name, 'Tampa.xlsx');
});

test('reimporting an identical file adds nothing and writes no new properties or route', async () => {
  const batch = await prepare([sourceRow()]);
  const mock = mockClient(existingRoute);
  const result = await savePropertyImport(batch, { client: mock.client, user, routeId: existingRoute.id, loadRouteProperties: async () => [property('legacy-a', '3103 E 23rd Ave')] });
  assert.equal(result.added, 0); assert.equal(result.duplicatesRemoved, 1);
  assert.equal(mock.writes.routeUpdates.length, 0); assert.equal(mock.writes.propertyBatches.length, 0);
});

test('new route uses the chosen name, reuses persisted records on retry and isolates rep tenant ownership', async () => {
  const batch = await prepare([sourceRow()]);
  const cached = { ...batch.properties[0], created_by: user.email, original_status: 'HARD_NO', id: 'property-1' };
  const mock = mockClient(null, [cached]);
  const result = await savePropertyImport({ ...batch, routeName: 'Tampa October' }, { client: mock.client, user });
  assert.equal(result.route.name, 'Tampa October'); assert.equal(mock.writes.propertyBatches.length, 0);
  assert.equal(mock.properties[0].original_status, 'HARD_NO');
  const rep = { id: 'rep-1', email: 'rep@example.com', data: { team_manager_id: user.id } };
  const repMock = mockClient(null);
  const repResult = await savePropertyImport(batch, { client: repMock.client, user: rep });
  assert.equal(repResult.route.manager_id, user.id); assert.equal(repResult.route.assigned_to, 'rep-1');
});

test('unauthorized, completed, incomplete and concurrently changed routes fail safely', async () => {
  const batch = await prepare([sourceRow({ Address: '3200 E 23rd Ave' })]);
  for (const route of [{ ...existingRoute, manager_id: 'other-manager' }, { ...existingRoute, status: 'COMPLETED' }]) {
    const mock = mockClient(route);
    await assert.rejects(savePropertyImport(batch, { client: mock.client, user, routeId: route.id }), /unavailable/);
    assert.equal(mock.writes.propertyBatches.length, 0);
  }
  const missing = mockClient(existingRoute);
  await assert.rejects(savePropertyImport(batch, { client: missing.client, user, routeId: existingRoute.id, loadRouteProperties: async () => [] }), /could not be loaded/);
  assert.equal(missing.writes.propertyBatches.length, 0);
  const changed = mockClient(existingRoute);
  await assert.rejects(savePropertyImport(batch, {
    client: changed.client, user, routeId: existingRoute.id,
    loadRouteProperties: async () => { changed.setRoute({ ...existingRoute, property_hashes: ['legacy-a', 'other-new'] }); return [property('legacy-a', '3103 E 23rd Ave')]; },
  }), /changed during/);
  assert.equal(changed.writes.routeUpdates.length, 0);
  assert.equal(canAppendToRoute({ ...existingRoute, status: 'ARCHIVED' }, user), false);
});

const persistenceSource = fs.readFileSync(new URL('../base44/functions/persistImportedProperties/entry.ts', import.meta.url), 'utf8')
  .replace(/^import .*?;\s*/gm, '').replace(/Deno\.serve\([\s\S]*$/, '');
const persistenceJs = ts.transpileModule(persistenceSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
const { persistProperties } = await import(`data:text/javascript;base64,${Buffer.from(persistenceJs).toString('base64')}`);

test('trusted property persistence saves rep additions under their verified manager and strips forged system fields', async () => {
  const batch = await prepare([sourceRow()]);
  const mock = mockClient(existingRoute);
  mock.client.asServiceRole = { entities: { MasterProperty: serviceImportEntity(mock), User: { get: async id => id === user.id ? user : null } } };
  const rep = { id: 'rep-1', email: 'rep@example.com', data: { team_manager_id: user.id } };
  const result = await persistProperties(mock.client, rep, {
    route_id: existingRoute.id,
    properties: [{ ...batch.properties[0], id: 'forged-id', created_by: 'outsider@example.com', manager_id: 'other-team' }],
  });
  assert.equal(result.status, 200);
  assert.equal(result.properties[0].created_by, 'service+test-runtime@no-reply.base44.com');
  assert.equal(result.properties[0].manager_id, user.id);
  assert.notEqual(result.properties[0].id, 'forged-id');
  const again = await persistProperties(mock.client, rep, { route_id: existingRoute.id, properties: batch.properties });
  assert.equal(again.status, 200);
  assert.equal(mock.writes.propertyBatches.length, 1);
});

test('trusted property persistence rejects foreign routes, unverified owners and malformed property batches', async () => {
  const batch = await prepare([sourceRow()]);
  const mock = mockClient({ ...existingRoute, manager_id: 'other-team', created_by: user.email });
  mock.client.asServiceRole = { entities: { MasterProperty: mock.client.entities.MasterProperty, User: { get: async () => null } } };
  assert.equal(canAppendToRoute({ ...existingRoute, manager_id: 'other-team', created_by: user.email }, user), false);
  assert.equal((await persistProperties(mock.client, user, { route_id: existingRoute.id, properties: batch.properties })).status, 403);
  const rep = { id: 'rep-1', email: 'rep@example.com', data: { team_manager_id: user.id } };
  assert.equal((await persistProperties(mock.client, rep, { properties: batch.properties })).status, 403);
  for (const properties of [[], [{ ...batch.properties[0], lat: null }], [{ ...batch.properties[0], lat: 91 }], [batch.properties[0], batch.properties[0]]]) {
    assert.equal((await persistProperties(mock.client, user, { properties })).status, 400);
  }
  assert.equal(mock.writes.propertyBatches.length, 0);
});

test('route is never updated after incomplete trusted persistence', async () => {
  const batch = await prepare([sourceRow({ Address: '3200 E 23rd Ave' })]);
  const mock = mockClient(existingRoute);
  await assert.rejects(savePropertyImport(batch, {
    client: mock.client, user, routeId: existingRoute.id,
    loadRouteProperties: async () => [property('legacy-a', '3103 E 23rd Ave')],
    persistProperties: async () => [],
  }), /could not be saved/);
  assert.equal(mock.writes.routeUpdates.length, 0);
});

test('existing address service and fallback preserve input order and geocoder provenance', async () => {
  const addresses = [{ address: '1 Main St' }, { address: '2 Main St' }, { address: '3 Main St' }];
  const results = await geocodePropertyImportBatch(addresses, {
    geocodeBatch: async items => {
      assert.deepEqual(items.map(item => item.id), ['0', '1', '2']);
      return { '2': { lat: 28.2, lng: -82.2, source: 'geocodio' }, '0': { lat: 28, lng: -82, source: 'census' } };
    },
    geocodeOne: async query => { assert.equal(query.address, '2 Main St'); return { lat: 28.1, lng: -82.1 }; },
    delayMs: 0,
  });
  assert.deepEqual(results.map(result => result.lat), [28, 28.1, 28.2]);
  assert.deepEqual(results.map(result => result.source), ['census', 'nominatim', 'geocodio']);
  await assert.rejects(geocodePropertyImportBatch(addresses, { geocodeBatch: async () => { throw new Error('offline'); } }), /unavailable/);
});

test('existing address-list aliases and county metadata remain supported', async () => {
  const batch = await prepare([{ SiteAddress: '1 Main St', Town: 'Tampa', State: 'Florida', Zip5: '33605', FirstName: 'Sam', Surname: 'Rivera', CountyName: 'Hillsborough County' }]);
  assert.equal(batch.properties[0].owner_full_name, 'Sam Rivera');
  assert.equal(batch.properties[0].state, 'FL');
  assert.equal(batch.properties[0].raw_metadata.county, 'Hillsborough');
});

function serviceImportEntity(mock) {
  return {
    filter: mock.client.entities.MasterProperty.filter,
    bulkCreate: async batch => {
      assert.ok(batch.every(property => !('created_by' in property)), 'Audit ownership must be left to Base44');
      const records = batch.map((property, index) => ({ ...property, id: 'service-record-' + index, created_by: 'service+test-runtime@no-reply.base44.com' }));
      return mock.client.entities.MasterProperty.bulkCreate(records);
    },
  };
}

test('service-created records are reused by verified workspace without losing existing outcomes', async () => {
  const batch = await prepare([sourceRow()]);
  const owned = { ...batch.properties[0], id: 'owned', manager_id: user.id, created_by: 'service+test-runtime@no-reply.base44.com', original_status: 'HARD_NO' };
  const foreign = { ...owned, id: 'foreign', manager_id: 'other-workspace', original_status: 'SOLD' };
  const mock = mockClient(existingRoute, [foreign, owned]);
  mock.client.asServiceRole = { entities: { MasterProperty: serviceImportEntity(mock) } };
  const result = await persistProperties(mock.client, user, {route_id: existingRoute.id, properties: batch.properties});
  assert.equal(result.status, 200);
  assert.equal(result.properties[0].id, 'owned');
  assert.equal(result.properties[0].original_status, 'HARD_NO');
  assert.equal(mock.writes.propertyBatches.length, 0);
});

test('a platform that drops the verified workspace tag fails persistence instead of saving an unreadable route', async () => {
  const batch = await prepare([sourceRow()]);
  const mock = mockClient(existingRoute);
  const entity = serviceImportEntity(mock);
  mock.client.asServiceRole = { entities: { MasterProperty: { ...entity, bulkCreate: async batch => entity.bulkCreate(batch.map(({ manager_id, ...property }) => property)) } } };
  const result = await persistProperties(mock.client, user, {properties: batch.properties});
  assert.equal(result.status, 502);
});

test('service imports read back by manager id when bulk create returns no records', async () => {
  const batch = await prepare([sourceRow()]);
  const mock = mockClient(existingRoute);
  const entity = serviceImportEntity(mock);
  mock.client.asServiceRole = { entities: { MasterProperty: { ...entity, bulkCreate: async batch => { await entity.bulkCreate(batch); return []; } } } };
  const result = await persistProperties(mock.client, user, { properties: batch.properties });
  assert.equal(result.status, 200);
  assert.equal(result.properties[0].manager_id, user.id);
  assert.equal(result.properties[0].created_by, 'service+test-runtime@no-reply.base44.com');
});

test('addresses spelled differently across sources are one door inside a file', async () => {
  let requested;
  const batch = await prepare([
    sourceRow({ Address: '123 Water Street' }),
    sourceRow({ Address: '123 WATER ST.' }),
    sourceRow({ Address: '123 Water Str' }),
    sourceRow({ Address: '5 Oak Trail' }),
    sourceRow({ Address: '5 Oak Trl' }),
    // One source has no ZIP column; the other has it. Same city and state, same door.
    sourceRow({ Address: '77 Bay Pkwy', Zip: '' }),
    sourceRow({ Address: '77 Bay Parkway' }),
    // One source puts the whole address in a single column with no locality columns.
    sourceRow({ Address: '9 Elm St, Tampa, FL 33605', Zip: '', City: '', State: '' }),
    sourceRow({ Address: '9 Elm Street' }),
    // Same street number in another ZIP stays a different house.
    sourceRow({ Address: '9 Elm Street', Zip: '33606' }),
  ], { geocodeBatch: async addresses => { requested = addresses; return locate(addresses); } });
  // The row that names its ZIP is the one kept for a door that another row left without one.
  assert.deepEqual(batch.properties.map(p => p.full_address), ['123 Water Street', '5 Oak Trail', '77 Bay Parkway', '9 Elm Street', '9 Elm Street']);
  assert.deepEqual(batch.properties.map(p => p.zip_code), ['33605', '33605', '33605', '33605', '33606']);
  assert.equal(batch.summary.duplicatesRemoved, 5);
  assert.equal(requested.length, 5);
  // The saved hash is the same whichever spelling a later file uses.
  const again = await prepare([sourceRow({ Address: '123 water st' }), sourceRow({ Address: '5 OAK TRL' })]);
  assert.equal(again.properties[0].address_hash, batch.properties[0].address_hash);
  assert.equal(again.properties[1].address_hash, batch.properties[1].address_hash);
  assert.ok(sameImportedAddress({ address: '123 Water Street', zip_code: '33605' }, { address: '123 Water St', zip_code: '33605-1234' }));
  assert.equal(sameImportedAddress({ address: '123 Water Street', zip_code: '33605' }, { address: '123 Water St', zip_code: '33606' }), false);
  assert.equal(sameImportedAddress({ address: '123 Water Street' }, { address: '123 Water St' }), false, 'no locality at all never matches');
});

test('merge recognizes the same door when a route stop lacks a ZIP or a street line', () => {
  const route = { property_hashes: ['legacy-a', 'prov-b'] };
  const existing = [
    { address_hash: 'legacy-a', full_address: '123 Water Street', city: 'Toms River', state: 'NJ', lat: 40, lng: -74 },
    { address_hash: 'prov-b', house_number: 44, street_name: 'Bay Pkwy', zip_code: '08753', lat: 40, lng: -74 },
  ];
  const merged = mergeImportedStops(route, existing, [
    { address_hash: 'n1', address: '123 Water St', city: 'Toms River', state: 'NJ', zip_code: '08753', lat: 40, lng: -74 },
    { address_hash: 'n2', address: '44 Bay Parkway', zip_code: '08753', lat: 40, lng: -74 },
    { address_hash: 'n3', address: '44 Bay Parkway', zip_code: '08754', lat: 40, lng: -74 },
    { address_hash: 'n4', address: '123 Water St Apt 2', city: 'Toms River', state: 'NJ', zip_code: '08753', lat: 40, lng: -74 },
  ]);
  assert.equal(merged.duplicatesRemoved, 2);
  assert.deepEqual(merged.propertyHashes, ['legacy-a', 'prov-b', 'n3', 'n4']);
});

test('re-imports reuse records saved under the previous import hash and keep that hash on the route', async () => {
  const batch = await prepare([sourceRow({ Address: '5 Oak Trail' }), sourceRow({ Address: '3103 E 23rd Ave' })]);
  const [trail, ave] = batch.properties;
  // Only addresses whose normalization changed carry the old hash alongside the new one.
  assert.equal(trail.legacy_hash, legacyImportHash(trail));
  assert.notEqual(trail.legacy_hash, trail.address_hash);
  assert.equal(ave.legacy_hash, undefined);

  const old = { ...trail, address_hash: trail.legacy_hash, legacy_hash: undefined, created_by: user.email, id: 'old-trail', original_status: 'HARD_NO' };
  const mock = mockClient(null, [old]);
  const result = await savePropertyImport({ ...batch, properties: [trail] }, { client: mock.client, user, createRoute: async route => ({ id: 'new-route', ...route }) });
  assert.equal(mock.writes.propertyBatches.length, 0);
  assert.deepEqual(result.route.property_hashes, [trail.legacy_hash]);
  assert.equal(result.route.properties[0].original_status, 'HARD_NO');

  const serviceOld = { ...old, manager_id: user.id, created_by: 'service+test-runtime@no-reply.base44.com' };
  const reused = mockClient(existingRoute, [serviceOld]);
  reused.client.asServiceRole = { entities: { MasterProperty: serviceImportEntity(reused) } };
  const persisted = await persistProperties(reused.client, user, { route_id: existingRoute.id, properties: [trail, ave] });
  assert.equal(persisted.status, 200);
  assert.equal(persisted.properties[0].id, 'old-trail');
  assert.equal(persisted.properties[0].address_hash, trail.legacy_hash);
  assert.equal(persisted.properties[1].address_hash, ave.address_hash);
  assert.equal(reused.writes.propertyBatches.length, 1);
  assert.deepEqual(reused.writes.propertyBatches[0].map(property => property.address_hash), [ave.address_hash]);

  // A brand new record keeps the old hash too, so an older route's hash still finds it.
  const fresh = mockClient(existingRoute);
  fresh.client.asServiceRole = { entities: { MasterProperty: serviceImportEntity(fresh) } };
  const created = await persistProperties(fresh.client, user, { route_id: existingRoute.id, properties: [trail] });
  assert.equal(created.properties[0].legacy_hash, trail.legacy_hash);
  assert.equal((await persistProperties(fresh.client, user, { properties: [{ ...trail, legacy_hash: 42 }] })).status, 400);
  assert.equal((await persistProperties(fresh.client, user, { properties: [{ ...trail, legacy_hash: '' }] })).status, 400);
});

test('a file whose addresses are already on other active routes is flagged, skipping finished routes and the destination', async () => {
  const batch = await prepare([sourceRow(), sourceRow({ Address: '5 Oak Trail' }), sourceRow({ Address: '9 Elm St' })]);
  const [ave, trail, elm] = batch.properties;
  const routes = [
    { id: 'r1', name: 'North', status: 'ACTIVE', property_hashes: [ave.address_hash] },
    { id: 'r2', name: 'South', status: 'IN_PROGRESS', property_hashes: [trail.legacy_hash] },
    { id: 'r3', name: 'Old', status: 'COMPLETED', property_hashes: [elm.address_hash] },
    { id: 'r4', name: 'Destination', status: 'ACTIVE', property_hashes: [elm.address_hash] },
  ];
  const matches = findImportedStopsOnOtherRoutes(batch.properties, routes, { excludeRouteId: 'r4' });
  assert.equal(matches.count, 2);
  assert.deepEqual([...matches.hashes].sort(), [ave.address_hash, trail.address_hash].sort());
  assert.deepEqual(matches.routes, [{ id: 'r1', name: 'North', count: 1 }, { id: 'r2', name: 'South', count: 1 }]);
  assert.equal(findImportedStopsOnOtherRoutes(batch.properties, routes).count, 3);
  assert.equal(findImportedStopsOnOtherRoutes(batch.properties, []).count, 0);
  assert.equal(findImportedStopsOnOtherRoutes([], routes).count, 0);
});

test('the uploader checks the file against every active route and leaves shared doors out by default', () => {
  const uploader = fs.readFileSync(new URL('../src/components/dashboard/CsvUploader.jsx', import.meta.url), 'utf8');
  const summary = fs.readFileSync(new URL('../src/components/import/PropertyImportSummary.jsx', import.meta.url), 'utf8');
  assert.match(uploader, /const \[skipOtherRouteStops, setSkipOtherRouteStops\] = useState\(true\)/);
  assert.match(uploader, /\(routeDestination === 'existing' \|\| !!pendingImport\)/);
  assert.match(uploader, /findImportedStopsOnOtherRoutes\(pendingImport\.properties, routes, \{ excludeRouteId: pendingImport\.routeId \}\)/);
  assert.match(uploader, /mergeImportedStops\(loaded\.route, loaded\.properties, importProperties\)/);
  assert.match(uploader, /savePropertyImport\(\{ \.\.\.pendingImport, properties: importProperties \}/);
  assert.match(uploader, /setSkipOtherRouteStops\(true\);\s*\n\s*setPendingImport\(/);
  assert.match(summary, /onChange=\{event => onSkipOtherRouteStopsChange\?\.\(event\.target\.checked\)\}/);
  assert.match(summary, /\(!adding && \(!importBatch\.routeName\.trim\(\) \|\| stopsToImport === 0\)\)/);
});

test('a verified Team Lead can add a file to a teammate\'s route; an unverified rep cannot', async () => {
  const batch = await prepare([sourceRow({ Address: '3300 E 23rd Ave' })]);
  const lead = { id: 'lead-1', email: 'lead@example.com', app_role: 'rep', team_lead: true, team_manager_id: user.id };
  // Entity rules hide a teammate's route from a rep, so the user-scoped read finds nothing.
  const teamRoute = { ...existingRoute, assigned_to: 'someone-else' };
  const hidden = (route = teamRoute) => {
    const mock = mockClient(route);
    mock.client.entities.SavedRoute.get = async () => { throw Object.assign(new Error('Not found'), { status: 404 }); };
    mock.client.asServiceRole = { entities: {
      MasterProperty: serviceImportEntity(mock),
      User: { get: async id => (id === user.id ? user : null) },
      SavedRoute: { get: async () => structuredClone(route) },
    } };
    return mock;
  };
  const body = { route_id: existingRoute.id, properties: batch.properties };
  const granted = async () => ({ managerId: user.id });

  const ok = hidden();
  const saved = await persistProperties(ok.client, lead, body, { teamLeadAccess: granted });
  assert.equal(saved.status, 200);
  assert.equal(saved.properties[0].manager_id, user.id);

  // No grant: refused exactly as before, and nothing is written.
  const plainRep = hidden();
  const refused = await persistProperties(plainRep.client, { ...lead, team_lead: false }, body, { teamLeadAccess: async () => null });
  assert.equal(refused.status, 403);
  assert.equal(refused.error, 'Choose an active route you can edit.');
  assert.equal(plainRep.writes.propertyBatches.length, 0);

  // A grant from one manager never reaches another manager's route.
  const foreign = hidden({ ...teamRoute, manager_id: 'other-manager' });
  assert.equal((await persistProperties(foreign.client, lead, body, { teamLeadAccess: granted })).status, 403);
  assert.equal(foreign.writes.propertyBatches.length, 0);

  // A finished route stays closed, and "could not check" is a retry, not a refusal.
  const done = hidden({ ...teamRoute, status: 'COMPLETED' });
  assert.equal((await persistProperties(done.client, lead, body, { teamLeadAccess: granted })).status, 403);
  const busy = hidden();
  const retry = await persistProperties(busy.client, lead, body, { teamLeadAccess: async () => { throw new Error('busy'); } });
  assert.equal(retry.status, 503);
  assert.equal(busy.writes.propertyBatches.length, 0);

  // The grant is only consulted when the caller cannot see the route themselves.
  const visible = mockClient(existingRoute);
  visible.client.asServiceRole = { entities: { MasterProperty: serviceImportEntity(visible), User: { get: async id => (id === user.id ? user : null) } } };
  const own = await persistProperties(visible.client, { id: 'rep-1', email: 'rep@example.com', data: { team_manager_id: user.id } }, body,
    { teamLeadAccess: async () => { throw new Error('must not be called'); } });
  assert.equal(own.status, 200);
});
