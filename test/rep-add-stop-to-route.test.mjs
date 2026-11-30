import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  chooseInsertionPoint,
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
  assert.deepEqual(chooseInsertionPoint(route, neighbor), { afterHash: 'b' });

  const { hashes, added, position } = insertHashIntoRoute(route.map((s) => s.address_hash), 'new', { afterHash: 'b' });
  assert.equal(added, true);
  assert.equal(position, 2);
  assert.deepEqual(hashes, ['a', 'b', 'new', 'c', 'd']);
});

test('a door before the first stop goes first; past the last goes last', () => {
  const route = [stop('a', -82.70), stop('b', -82.69), stop('c', -82.68)];
  assert.deepEqual(chooseInsertionPoint(route, { lat: 28.3, lng: -82.715 }), { afterHash: null });
  assert.deepEqual(chooseInsertionPoint(route, { lat: 28.3, lng: -82.665 }), { afterHash: 'c' });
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
  assert.deepEqual(chooseInsertionPoint(route, { lat: 28.3, lng: -82.6999 }, hashOf), { afterHash: 'old-a' });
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

test('the backend only lets the assigned rep add team-owned houses', () => {
  const source = readSource('base44/functions/addStopToRoute/entry.ts');
  // Same tenant as the route, and assigned to the caller (or the owning manager).
  assert.match(source, /String\(route\.manager_id \|\| ''\) !== String\(managerId\)/);
  assert.match(source, /Only the rep assigned to this route can add houses to it\./);
  assert.match(source, /filter\(\{ manager_id: managerId, user_id: user\.id \}/);
  // The house must be one of the team's records.
  assert.match(source, /manager_id: managerId \}, '-created_date', 5\)/);
  assert.match(source, /WHERE lower\(wp\.user_email\) = ANY/);
  assert.match(source, /Save it as a lead first\./);
  // Read-before-write and verify, so concurrent adds are not lost.
  assert.match(source, /for \(let attempt = 0; attempt < WRITE_ATTEMPTS; attempt \+= 1\)/);
  assert.match(source, /savedHashes\.includes\(routeHash\)/);
  assert.match(source, /MAX_HOMES_PER_ROUTE/);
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
