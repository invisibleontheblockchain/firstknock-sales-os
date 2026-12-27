import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createServer } from 'vite';

let vite;
let buildOptimizedSplitPlan;
let buildSplitRouteRecords;
let splitRouteCode;
let splitRouteCreationMatchesPlan;
let routeMembershipMatches;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });
  ({
    buildOptimizedSplitPlan,
    buildSplitRouteRecords,
    splitRouteCode,
    splitRouteCreationMatchesPlan,
    routeMembershipMatches,
  } = await vite.ssrLoadModule('/src/components/routes/splitRouteUtils.jsx'));
});

after(async () => {
  await vite?.close();
});

function property(index, overrides = {}) {
  const subdivisionIndex = Math.floor(index / 24);
  const streetIndex = Math.floor(index / 6);
  return {
    id: `home-${index}`,
    address_hash: `home-${index}`,
    street_name: `Street ${streetIndex}`,
    house_number: 100 + index,
    subdivision_name: `Neighborhood ${subdivisionIndex}`,
    city: 'Charlotte',
    state: 'NC',
    zip_code: '28201',
    lat: 35.2 + subdivisionIndex * 0.02 + (index % 6) * 0.0003,
    lng: -80.9 + streetIndex * 0.002 + (index % 6) * 0.0002,
    effective_status: 'ELIGIBLE',
    ...overrides,
  };
}

function savedRoute(properties, overrides = {}) {
  return {
    id: 'source-route',
    name: 'Charlotte Precision Route 1',
    route_mode: 'precision',
    status: 'ACTIVE',
    manager_id: 'manager-1',
    property_hashes: properties.map((home) => home.address_hash),
    allProperties: properties,
    properties,
    metrics: { distance: 99, house_count: properties.length, score: 87 },
    ...overrides,
  };
}

function flattenedHashes(plan) {
  return plan.routes.flatMap((route) => route.propertyHashes);
}

test('186 homes with a maximum of 25 become eight balanced routes', () => {
  const homes = Array.from({ length: 186 }, (_, index) => property(index));
  const plan = buildOptimizedSplitPlan({
    route: savedRoute(homes),
    sizingMode: 'max_homes',
    value: 25,
  });

  assert.equal(plan.routeCount, 8);
  assert.deepEqual(
    plan.routes.map((route) => route.houseCount).sort((left, right) => left - right),
    [23, 23, 23, 23, 23, 23, 24, 24],
  );
  assert.ok(plan.routes.every((route) => route.houseCount <= 25));
  assert.deepEqual(flattenedHashes(plan).sort(), homes.map((home) => home.address_hash).sort());
  assert.equal(new Set(flattenedHashes(plan)).size, homes.length);
});

test('route-count mode creates the exact requested number with balanced sizes', () => {
  const homes = Array.from({ length: 10 }, (_, index) => property(index));
  const plan = buildOptimizedSplitPlan({
    route: savedRoute(homes),
    sizingMode: 'route_count',
    value: 3,
  });

  assert.equal(plan.routeCount, 3);
  assert.deepEqual(
    plan.routes.map((route) => route.houseCount).sort((left, right) => right - left),
    [4, 3, 3],
  );
});

test('alternating input is regrouped geographically before it is divided', () => {
  const west = Array.from({ length: 6 }, (_, index) => property(index, {
    id: `west-${index}`,
    address_hash: `west-${index}`,
    subdivision_name: 'West Charlotte',
    street_name: 'West Loop',
    lat: 35.2 + index * 0.0002,
    lng: -80.95 + index * 0.0002,
  }));
  const east = Array.from({ length: 6 }, (_, index) => property(index + 20, {
    id: `east-${index}`,
    address_hash: `east-${index}`,
    subdivision_name: 'East Charlotte',
    street_name: 'East Loop',
    lat: 35.2 + index * 0.0002,
    lng: -80.75 + index * 0.0002,
  }));
  const alternating = west.flatMap((home, index) => [home, east[index]]);
  const plan = buildOptimizedSplitPlan({
    route: savedRoute(alternating),
    sizingMode: 'route_count',
    value: 2,
  });

  const subdivisionsByRoute = plan.routes.map((route) => [
    ...new Set(route.stops.map((home) => home.subdivision_name)),
  ]);
  assert.ok(subdivisionsByRoute.every((subdivisions) => subdivisions.length === 1));
  assert.deepEqual(subdivisionsByRoute.flat().sort(), ['East Charlotte', 'West Charlotte']);
});

test('saved terminal members and duplicate street addresses remain exact-once members', () => {
  const statuses = ['ELIGIBLE', 'HARD_NO', 'DO_NOT_KNOCK', 'COOLDOWN', 'ELIGIBLE'];
  const homes = statuses.map((status, index) => property(index, {
    id: `member-${index}`,
    address_hash: `member-${index}`,
    street_name: 'Main Street',
    house_number: index === 4 ? 100 : 100 + index,
    effective_status: status,
    lat: String(35.2 + index * 0.0002),
    lng: String(-80.8 + index * 0.0002),
  }));
  const plan = buildOptimizedSplitPlan({
    route: savedRoute(homes),
    sizingMode: 'route_count',
    value: 2,
  });

  assert.deepEqual(flattenedHashes(plan).sort(), homes.map((home) => home.address_hash).sort());
});

test('child records use route names, real metrics, safe metadata, and pending dispatch state', () => {
  const homes = Array.from({ length: 186 }, (_, index) => property(index));
  const route = savedRoute(homes, {
    metadata: {
      keep_me: 'source context',
      route_bounds: { enabled: true },
      road_geometry: [[35.2, -80.8], [35.3, -80.7]],
      routing: { property_order_fingerprint: 'stale-parent-order' },
    },
  });
  const plan = buildOptimizedSplitPlan({ route, sizingMode: 'max_homes', value: 25 });
  const records = buildSplitRouteRecords({
    route,
    plan,
    managerId: 'manager-1',
    createdAt: '2026-08-05T12:00:00.000Z',
    operationId: 'split-operation-1',
  });

  assert.deepEqual(records.map((record) => record.name), [
    'Charlotte Precision Route 1A',
    'Charlotte Precision Route 1B',
    'Charlotte Precision Route 1C',
    'Charlotte Precision Route 1D',
    'Charlotte Precision Route 1E',
    'Charlotte Precision Route 1F',
    'Charlotte Precision Route 1G',
    'Charlotte Precision Route 1H',
  ]);
  records.forEach((record, index) => {
    assert.equal(record.status, 'PENDING');
    assert.equal(record.assigned_to, null);
    assert.equal(record.assigned_to_name, null);
    assert.equal(record.batch_date, null);
    assert.equal(record.parent_route_id, route.id);
    assert.equal(record.batch_number, index + 1);
    assert.equal(record.batch_total, records.length);
    assert.ok(record.metrics.distance > 0);
    assert.equal(record.metadata.keep_me, 'source context');
    assert.equal(record.metadata.route_bounds, undefined);
    assert.equal(record.metadata.road_geometry, undefined);
    assert.notEqual(record.metadata.routing?.property_order_fingerprint, 'stale-parent-order');
    assert.equal(record.metadata.split_source.created_at, '2026-08-05T12:00:00.000Z');
    assert.equal(record.metadata.split_source.operation_id, 'split-operation-1');
    assert.doesNotMatch(record.name, /batch|aug|2026/i);
  });
});

test('incomplete route hydration fails closed instead of dropping homes', () => {
  const homes = Array.from({ length: 5 }, (_, index) => property(index));
  const route = savedRoute(homes);
  route.properties = homes.slice(0, 4);
  route.allProperties = homes.slice(0, 4);

  assert.throws(
    () => buildOptimizedSplitPlan({ route, sizingMode: 'route_count', value: 2 }),
    /1 of 5 route homes are not loaded/,
  );
});

test('source archival requires every persisted child manifest and a unique saved ID', () => {
  const homes = Array.from({ length: 12 }, (_, index) => property(index));
  const route = savedRoute(homes);
  const plan = buildOptimizedSplitPlan({ route, sizingMode: 'route_count', value: 3 });
  const records = buildSplitRouteRecords({ route, plan, managerId: 'manager-1' });
  const persisted = records.map((record, index) => ({ ...record, id: `child-${index}` })).reverse();

  assert.equal(splitRouteCreationMatchesPlan(records, persisted), true);
  assert.equal(splitRouteCreationMatchesPlan(records, persisted.slice(1)), false);
  assert.equal(splitRouteCreationMatchesPlan(records, persisted.map((child) => ({ ...child, id: 'duplicate' }))), false);
  assert.equal(splitRouteCreationMatchesPlan(records, persisted.map((child, index) => (
    index === 0 ? { ...child, property_hashes: child.property_hashes.slice(1) } : child
  ))), false);
});

test('source membership comparison detects added, removed, and duplicated homes', () => {
  assert.equal(routeMembershipMatches(['a', 'b', 'c'], ['c', 'a', 'b']), true);
  assert.equal(routeMembershipMatches(['a', 'b', 'c'], ['a', 'b', 'd']), false);
  assert.equal(routeMembershipMatches(['a', 'b'], ['a', 'b', 'c']), false);
  assert.equal(routeMembershipMatches(['a', 'a'], ['a', 'a']), false);
});

test('modal reconciles child and archive responses before destructive cleanup', () => {
  const modal = readFileSync(new URL('../src/components/routes/SplitRouteModal.jsx', import.meta.url), 'utf8');
  assert.match(modal, /operationId = createSplitOperationId\(\)/);
  assert.match(modal, /findCreatedRoutesForOperation\(operationId\)/);
  assert.match(modal, /sourceArchivedForOperation\(confirmedSource, operationId, createdRoutes\)/);
  assert.match(modal, /result\.value\?\.success === true/);
  assert.match(modal, /routeMembershipMatches\(plannedSourceHashes, currentSource\?\.property_hashes\)/);
  assert.match(modal, /SavedRoute\.updateMany\(/);
  assert.match(modal, /updated_date: currentSource\.updated_date/);
  assert.match(modal, /Number\(archiveMutation\?\.updated\) === 1/);
  assert.match(modal, /Number\(archiveMutation\?\.updated\) === 0/);
});

test('route codes stay intuitive beyond twenty-six routes', () => {
  assert.equal(splitRouteCode(0, 26), 'A');
  assert.equal(splitRouteCode(25, 26), 'Z');
  assert.equal(splitRouteCode(0, 27), '01');
  assert.equal(splitRouteCode(26, 27), '27');
});

test('splitting 1,200 multi-county homes (>500 unique streets) yields geographically compact sub-routes', () => {
  const towns = [
    { lat: 34.85, lng: -82.40, weight: 0.40, spreadLat: 0.08, spreadLng: 0.08 },
    { lat: 34.94, lng: -82.22, weight: 0.16, spreadLat: 0.05, spreadLng: 0.05 },
    { lat: 34.74, lng: -82.25, weight: 0.16, spreadLat: 0.05, spreadLng: 0.05 },
    { lat: 34.83, lng: -82.60, weight: 0.11, spreadLat: 0.04, spreadLng: 0.04 },
    { lat: 34.68, lng: -82.84, weight: 0.09, spreadLat: 0.04, spreadLng: 0.04 },
    { lat: 34.76, lng: -83.06, weight: 0.08, spreadLat: 0.04, spreadLng: 0.04 },
  ];
  let seed = 0x77b3cafe;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const streetCount = 800;
  const streets = Array.from({ length: streetCount }, (_, idx) => {
    const pick = rand();
    let sum = 0;
    let town = towns[towns.length - 1];
    for (const candidate of towns) {
      sum += candidate.weight;
      if (pick <= sum) { town = candidate; break; }
    }
    return {
      name: `Split Corridor ${idx} St`,
      lat: town.lat + (rand() - 0.5) * 2 * town.spreadLat,
      lng: town.lng + (rand() - 0.5) * 2 * town.spreadLng,
    };
  });
  const homes = Array.from({ length: 1200 }, (_, i) => {
    const st = streets[i < streetCount ? i : i % streetCount];
    return property(i, {
      street_name: st.name,
      subdivision_name: '',
      house_number: 100 + Math.floor(i / streetCount) * 2,
      city: 'Upstate',
      state: 'SC',
      zip_code: '29601',
      lat: Number((st.lat + (i % 2) * 0.0001).toFixed(6)),
      lng: Number((st.lng + (i % 3) * 0.0001).toFixed(6)),
    });
  });

  const plan = buildOptimizedSplitPlan({
    route: savedRoute(homes, { name: 'Upstate Precision Route 1' }),
    sizingMode: 'route_count',
    value: 4,
  });

  assert.deepEqual(plan.routes.map((route) => route.houseCount), [300, 300, 300, 300]);
  assert.deepEqual(flattenedHashes(plan).sort(), homes.map((home) => home.address_hash).sort());
  assert.equal(new Set(flattenedHashes(plan)).size, homes.length);

  const lngSpan = (points) => {
    const lngs = points.map((p) => p.lng);
    return Math.max(...lngs) - Math.min(...lngs);
  };
  const fullLngSpan = lngSpan(homes);
  const avgChildLngSpan = plan.routes.reduce((sum, route) => sum + lngSpan(route.stops), 0) / plan.routes.length;
  assert.ok(
    avgChildLngSpan < fullLngSpan * 0.55,
    `expected compact sub-routes instead of full-width stripes (avg ${avgChildLngSpan.toFixed(3)}° vs full ${fullLngSpan.toFixed(3)}°)`,
  );
});
