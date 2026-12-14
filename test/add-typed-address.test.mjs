import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { geocodeAddress } from '../src/lib/geocoding.js';
import { areaFromStops, leadAddressDraft, leadAddressProblem, needsAddressEntry } from '../src/components/search/leadAddress.js';
import { groupResults, parseTypedAddress, rankResults, typedAddressResult, withTypedAddress } from '../src/components/search/searchQuery.js';

const readSource = (relativePath) => fs.readFileSync(path.resolve(relativePath), 'utf8');
const found = (street, extra = {}) => ({ type: 'address', source: 'external', name: street, formatted_address: `${street}, Apopka, Florida`, street, city: 'Apopka', state: 'Florida', zip: '32712', lat: 28.7, lng: -81.5, ...extra });

// Field report (Flotilla, Dec 2026): reps type a new address and cannot get it
// onto their route. The map lookup (OpenStreetMap) knew 11 of 36 addresses from
// the team's own upload files, and an unknown address had no way forward.
test('a street address the map lookup does not know can still be added', () => {
  const results = withTypedAddress([], '3320 Forest Packs Loop, Apopka, FL 32712');
  assert.equal(results.length, 1);
  assert.deepEqual(results[0], {
    type: 'address', source: 'typed',
    name: '3320 Forest Packs Loop, Apopka, FL 32712',
    formatted_address: '3320 Forest Packs Loop, Apopka, FL 32712',
    street: '3320 Forest Packs Loop', city: 'Apopka', state: 'FL', zip: '32712',
    lat: null, lng: null,
  });
  // It is listed with addresses, so the dropdown is never empty for a street address.
  assert.deepEqual(groupResults(results).map((group) => group.id), ['address']);
});

test('the typed row comes last and is left out when the lookup found the house', () => {
  const record = { type: 'record', id: 'r1', name: 'Ana Ruiz', formatted_address: '327 Ridge Ct, Apopka, FL', lat: 28.7, lng: -81.5 };
  const ranked = rankResults([record, found('Ridge Court')], '327 Ridge Ct Apopka', { limit: 8 });
  // The lookup knew the street but not the house: the typed address is offered after it.
  const withTyped = withTypedAddress(ranked, '327 Ridge Ct Apopka');
  assert.equal(withTyped.length, ranked.length + 1);
  assert.equal(withTyped.at(-1).source, 'typed');
  assert.deepEqual(withTyped.slice(0, -1), ranked);

  const exact = [found('327 Ridge Court')];
  assert.equal(withTypedAddress(exact, '327 Ridge Ct Apopka'), exact);
  // A different house on the same street is not the one that was typed.
  assert.equal(withTypedAddress([found('329 Ridge Court')], '327 Ridge Ct Apopka').length, 2);
});

test('names, ZIP codes, phone numbers and half-typed text are not offered as addresses', () => {
  for (const query of ['Amanda', 'Amanda Lane', '32712', '555 123 4567', '12', '12 a', '327', 'Ridge Ct Apopka']) {
    assert.equal(typedAddressResult(query), null, query);
    assert.deepEqual(withTypedAddress([], query), [], query);
  }
  assert.equal(typedAddressResult('12 Oak').street, '12 Oak');
  assert.equal(typedAddressResult('12B Oak St').street, '12B Oak St');
});

test('a one-line address is split into street, city, state and ZIP', () => {
  const cases = {
    '327 RIDGE CT Apopka FL 32712': ['327 RIDGE CT', 'Apopka', 'FL', '32712'],
    // "Ct" is Court here, not Connecticut.
    '327 Ridge Ct': ['327 Ridge Ct', '', '', ''],
    '100 Main St Hartford CT': ['100 Main St', 'Hartford', 'CT', ''],
    '1422 NE 18TH ST Cape Coral': ['1422 NE 18TH ST', 'Cape Coral', '', ''],
    '2160 Channel Way North Fort Myers, FL': ['2160 Channel Way', 'North Fort Myers', 'FL', ''],
    '9499 N Old Mill Way, Dunnellon, FL 34433': ['9499 N Old Mill Way', 'Dunnellon', 'FL', '34433'],
    '43514 Boardwalk Loop Punta Gorda': ['43514 Boardwalk Loop', 'Punta Gorda', '', ''],
    '12 Oak St NW Apt 4 Tampa FL': ['12 Oak St NW Apt 4', 'Tampa', 'FL', ''],
    '15465 Green Acres Ave #2518, Punta Gorda, FL 33982-1234': ['15465 Green Acres Ave #2518', 'Punta Gorda', 'FL', '33982'],
    // No street word to split on: the person fixes the fields in the form.
    '1144 Dunbridge Apopka': ['1144 Dunbridge Apopka', '', '', ''],
  };
  for (const [query, [street, city, state, zip]] of Object.entries(cases)) {
    assert.deepEqual(parseTypedAddress(query), { street, city, state, zip }, query);
  }
});

test('a found address with its house number is saved as found; anything else is checked first', () => {
  assert.equal(needsAddressEntry(found('327 Ridge Court')), false);
  assert.equal(needsAddressEntry(typedAddressResult('327 Ridge Ct Apopka FL')), true);
  // The lookup knew the street but not the house: saving it as-is was refused.
  assert.equal(needsAddressEntry(found('Ridge Court')), true);
  assert.equal(needsAddressEntry(found(null, { name: 'Ridge Plaza' })), true);
  assert.equal(needsAddressEntry(found('327 Ridge Court', { lat: 0, lng: 0 })), true);
  assert.equal(needsAddressEntry(null), false);
});

test('the form opens with what was typed, and the route\'s town when none was named', () => {
  const route = { city: 'Apopka', state: 'FL' };
  assert.deepEqual(leadAddressDraft(typedAddressResult('214 Oak St'), route), { street: '214 Oak St', city: 'Apopka', state: 'FL', zip: '' });
  // A named town or ZIP is never replaced by the route's.
  assert.deepEqual(leadAddressDraft(typedAddressResult('214 Oak St Sorrento'), route), { street: '214 Oak St', city: 'Sorrento', state: 'FL', zip: '' });
  assert.deepEqual(leadAddressDraft(typedAddressResult('214 Oak St 32776'), route), { street: '214 Oak St', city: '', state: '', zip: '32776' });
  assert.deepEqual(leadAddressDraft(typedAddressResult('214 Oak St Macon GA'), route), { street: '214 Oak St', city: 'Macon', state: 'GA', zip: '' });
  assert.deepEqual(leadAddressDraft(typedAddressResult('214 Oak St'), null), { street: '214 Oak St', city: '', state: '', zip: '' });
  // A street-only lookup result keeps its own town; the state becomes its code.
  assert.deepEqual(leadAddressDraft(found('Ridge Court', { zip: '32712-1100' }), { city: 'Tampa', state: 'FL' }), { street: 'Ridge Court', city: 'Apopka', state: 'FL', zip: '32712' });
});

test('the form says what is missing before it looks an address up', () => {
  assert.match(leadAddressProblem({ street: 'Ridge Court', city: 'Apopka', state: 'FL', zip: '' }), /house number/);
  assert.match(leadAddressProblem({ street: '', city: 'Apopka', state: 'FL', zip: '' }), /house number/);
  assert.match(leadAddressProblem({ street: '327 Ridge Ct', city: 'Apopka', state: '', zip: '' }), /city and state, or the ZIP/);
  assert.equal(leadAddressProblem({ street: '327 Ridge Ct', city: 'Apopka', state: 'FL', zip: '' }), '');
  assert.equal(leadAddressProblem({ street: '327 Ridge Ct', city: '', state: '', zip: '32712' }), '');
  // Standing at the house: the phone's location places it, so no town is needed.
  assert.equal(leadAddressProblem({ street: '327 Ridge Ct', city: '', state: '', zip: '' }, { needArea: false }), '');
  assert.match(leadAddressProblem({ street: 'Ridge Ct', city: '', state: '', zip: '' }, { needArea: false }), /house number/);
});

test('a route\'s town is the one most of its stops are in', () => {
  const stops = [
    { city: 'Apopka', state: 'FL' }, { city: 'APOPKA', state: 'Florida' }, { city: 'Sorrento', state: 'FL' },
    { city: '', state: 'FL' }, { city: 'Apopka' }, null,
  ];
  assert.deepEqual(areaFromStops(stops), { city: 'Apopka', state: 'FL' });
  assert.equal(areaFromStops([]), null);
  assert.equal(areaFromStops([{ full_address: '1 Main St' }]), null);
  assert.equal(areaFromStops(undefined), null);
});

test('an address no lookup knows is told apart from a lookup that is down', async () => {
  const none = await geocodeAddress({ address: '3320 Forest Packs Loop', city: 'Apopka', state: 'FL' }, {
    invokeGeocoder: async () => ({ data: { success: true, results: {} } }),
  }).catch((error) => error);
  assert.equal(none.code, 'address_not_found');

  const down = await geocodeAddress({ address: '3320 Forest Packs Loop', city: 'Apopka', state: 'FL' }, {
    invokeGeocoder: async () => { throw new Error('boom'); },
  }).catch((error) => error);
  assert.equal(down.code, undefined);
  assert.match(down.message, /temporarily unavailable/);
});

test('the form places a typed address with the import lookup, then the phone, never a dead end', () => {
  const dialog = readSource('src/components/search/AddLeadFromAddressDialog.jsx');
  // A found address is still sent exactly as before.
  assert.match(dialog, /address: enterAddress \? draft\.street\.trim\(\) : addressResult\.street \|\| addressResult\.formatted_address/);
  assert.match(dialog, /let point = enterAddress \? null : \{ lat: addressResult\.lat, lng: addressResult\.lng \}/);
  assert.match(dialog, /point = await lookupAddress\(\{ address: draft\.street\.trim\(\), city: draft\.city\.trim\(\), state: draft\.state\.trim\(\), zip: draft\.zip\.trim\(\) \}\)/);
  assert.match(dialog, /lookupAddress = geocodeAddress/);
  // A failed lookup offers the phone's location instead of only an error.
  assert.match(dialog, /setOfferLocation\(true\)/);
  assert.match(dialog, /await save\(await locate\(\)\)/);
  assert.match(dialog, /navigator\.geolocation\.getCurrentPosition/);
  // The location button never appears for an address that was found.
  assert.match(dialog, /\{enterAddress && offerLocation && \(/);
});

test('typed addresses reach the form from both search surfaces and stay out of recent searches', () => {
  const hook = readSource('src/components/search/useUnifiedMapSearch.js');
  assert.match(hook, /const ranked = enableExternalAddresses \? withTypedAddress\(found, intent\.query\) : found;/);
  // An outage of the record search is still reported when only the typed row shows.
  assert.match(hook, /setError\(found\.length === 0 \? internalError : ''\);/);

  const field = readSource('src/components/search/UnifiedMapSearch.jsx');
  assert.match(field, /if \(result\.source !== 'typed'\) setRecent\(addRecentSearch\(result\)\);/);

  const rep = readSource('src/components/rep/RepUnifiedSearch.jsx');
  assert.match(rep, /if \(result\.type === 'address'\) \{\s*setLeadDraft\(result\);/);
  assert.match(rep, /defaults=\{routeArea\}/);

  // The manager map has nowhere to drop a pin for an address with no location.
  const home = readSource('src/components/search/HomeUnifiedSearch.jsx');
  assert.match(home, /if \(!hasUsableCoordinates\(result\)\) \{[\s\S]*?setLeadDraft\(result\);\s*return;\s*\}\s*focusMapPoint\(mapRef, result, 18\);/);
});
