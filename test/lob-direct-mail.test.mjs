import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

import * as lob from '../base44/shared/lobDirectMail.js';
import * as tenancy from '../base44/shared/accountTenancy.js';
import {
  chunkDirectMailRecipients,
  directMailRecipientRequest,
  loadDirectMailCandidates,
  newDirectMailBatchId,
  sendDirectMailSelection,
} from '../src/lib/directMailLoading.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(testDir, '..');
const functionPath = 'base44/functions/lobDirectMail/entry.ts';
const readSource = (path) => readFileSync(resolve(rootDir, path), 'utf8');

const home = (overrides = {}) => ({
  address_hash: 'h1',
  full_address: '2135 Bamboo St, Mesquite, TX, 75150',
  city: 'Mesquite',
  state: 'TX',
  zip_code: '75150',
  owner_full_name: 'JANE SMITH',
  effective_status: 'ELIGIBLE',
  ...overrides,
});

// ---------------------------------------------------------------------------
// Address building

test('builds a Lob address from the street segment and the record\'s own locality', () => {
  const built = lob.buildLobAddress(home(), { description: 'FirstKnock - Route A', metadata: { fk_address_hash: 'h1' } });
  assert.equal(built.ok, true);
  assert.deepEqual(built.payload, {
    name: 'JANE SMITH',
    address_line1: '2135 Bamboo St',
    address_city: 'Mesquite',
    address_state: 'TX',
    address_zip: '75150',
    address_country: 'US',
    description: 'FirstKnock - Route A',
    metadata: { fk_address_hash: 'h1' },
  });
});

test('strips a repeated city, state and ZIP from a one-line address without commas', () => {
  const lines = lob.directMailStreetLines({ full_address: '317 Main St Phoenix AZ 85001-1234', city: 'Phoenix', state: 'AZ', zip_code: '85001' });
  assert.deepEqual(lines, { line1: '317 Main St', line2: '' });
  // A street named after its town keeps its name.
  assert.equal(lob.directMailStreetLines({ full_address: '123 Toms River Rd', city: 'Toms River', state: 'NJ', zip_code: '08753' }).line1, '123 Toms River Rd');
});

test('moves a unit segment to line 2 and recovers locality from the full address', () => {
  const built = lob.buildLobAddress({ address_hash: 'h', full_address: '107 Beechnut Dr, Apt 4, Phoenix, AZ 85001' });
  assert.equal(built.ok, true);
  assert.equal(built.payload.address_line1, '107 Beechnut Dr');
  assert.equal(built.payload.address_line2, 'Apt 4');
  assert.equal(built.payload.address_city, 'Phoenix');
  assert.equal(built.payload.address_state, 'AZ');
  assert.equal(built.payload.address_zip, '85001');
});

test('falls back to house number and street, spelled-out states, and zero-padded ZIPs', () => {
  const built = lob.buildLobAddress({ house_number: 12, street_name: 'Oak Ave', city: 'Boston', state: 'Massachusetts', zip_code: '2108' });
  assert.equal(built.ok, true);
  assert.equal(built.payload.address_line1, '12 Oak Ave');
  assert.equal(built.payload.address_state, 'MA');
  assert.equal(built.payload.address_zip, '02108');
  assert.equal(lob.normalizeMailZip('85001-1234'), '85001-1234');
  assert.equal(lob.normalizeMailZip('850011234'), '85001-1234');
  assert.equal(lob.normalizeMailZip('ABCDE'), '');
});

test('rejects addresses Lob would reject, with a reason', () => {
  assert.equal(lob.buildLobAddress({ full_address: '55 Elm', state: 'NJ', zip_code: '08753' }).code, 'missing_city');
  assert.equal(lob.buildLobAddress({ full_address: '55 Elm', city: 'Trenton', zip_code: '08753' }).code, 'missing_state');
  assert.equal(lob.buildLobAddress({ full_address: '55 Elm', city: 'Trenton', state: 'NJ' }).code, 'missing_zip');
  assert.equal(lob.buildLobAddress({ city: 'Trenton', state: 'NJ', zip_code: '08753' }).code, 'missing_street');
  assert.equal(lob.buildLobAddress({ full_address: `1 ${'Long '.repeat(15)}Rd`, city: 'Trenton', state: 'NJ', zip_code: '08753' }).code, 'street_too_long');
});

test('addresses businesses on the company line and honors Current Resident mode', () => {
  const llc = lob.directMailRecipient({ owner_full_name: 'Bamboo Holdings LLC' });
  assert.deepEqual(llc, { name: 'Current Resident', company: 'Bamboo Holdings LLC' });
  assert.deepEqual(lob.directMailRecipient({ owner_full_name: 'Jane Smith' }, 'resident'), { name: 'Current Resident', company: '' });
  assert.deepEqual(lob.directMailRecipient({}), { name: 'Current Resident', company: '' });
  const long = lob.directMailRecipient({ owner_full_name: 'Alexandria Montgomery-Wellington & Christopher Smith' });
  assert.ok(long.name.length <= lob.LOB_NAME_MAX);
  assert.ok(!long.name.endsWith(' '));
});

test('metadata keeps Lob\'s limits and drops quotes and backslashes', () => {
  const many = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`key${index}`, `v${index}`]));
  assert.equal(Object.keys(lob.lobMetadata(many)).length, 20);
  assert.deepEqual(lob.lobMetadata({ 'a"b': 'x\\"y', empty: '' }), { ab: 'xy' });
  assert.equal(lob.lobMetadata({ k: 'z'.repeat(600) }).k.length, 500);
});

// ---------------------------------------------------------------------------
// Selection

test('selection skips worked, already-sent, duplicate and invalid homes and honors the count', () => {
  const homes = [
    home({ address_hash: 'a' }),
    home({ address_hash: 'b', full_address: '2200 Anders Dr, Mesquite, TX, 75150', effective_status: 'SOLD' }),
    home({ address_hash: 'c', full_address: '2206 Anders Dr, Mesquite, TX, 75150' }),
    home({ address_hash: 'd', full_address: '2135 Bamboo Street, Mesquite, TX, 75150' }), // same mailbox as a
    home({ address_hash: 'e', full_address: '9 Nowhere', city: '' }),
    home({ address_hash: 'f', full_address: '2221 John Glenn Pkwy, Mesquite, TX, 75150' }),
    home({ address_hash: 'g', full_address: '2229 Aloha Dr, Mesquite, TX, 75150' }),
    home({ address_hash: 'a' }),
  ];
  const result = lob.selectDirectMailRecipients(homes, { limit: 2, alreadySentHashes: new Set(['c']) });
  assert.deepEqual(result.selected.map((row) => row.property.address_hash), ['a', 'f']);
  assert.deepEqual(result.skipped, { status: 1, alreadySent: 1, duplicate: 2, invalid: 1, overLimit: 1 });
  assert.equal(result.invalid[0].code, 'missing_city');

  const everything = lob.selectDirectMailRecipients(homes, { excludeStatuses: [], alreadySentHashes: null });
  assert.equal(everything.selected.length, 5);
});

test('CSV uses Lob field names and escapes values', () => {
  const rows = lob.selectDirectMailRecipients([home({ owner_full_name: 'Smith, "Jay"' })]).selected
    .map((row) => ({ ...row, routeName: 'Route A' }));
  const csv = lob.directMailCsv(rows);
  const [header, line] = csv.trim().split('\r\n');
  assert.equal(header, 'name,company,address_line1,address_line2,address_city,address_state,address_zip,address_country,firstknock_route,firstknock_status,firstknock_id');
  assert.equal(line, '"Smith, ""Jay""",,2135 Bamboo St,,Mesquite,TX,75150,US,Route A,ELIGIBLE,h1');
});

test('access: strictly allowlisted managers/admins only, never by admin role alone, reps never', () => {
  assert.deepEqual(lob.directMailAccess({ role: 'admin', email: 'a@x.com' }), { allowed: false, reason: 'not_enabled' });
  assert.deepEqual(
    lob.directMailAccess({ role: 'admin', app_role: 'manager', email: 'other-admin@x.com' }, 'christian@nativapest.com'),
    { allowed: false, reason: 'not_enabled' },
  );
  assert.deepEqual(
    lob.directMailAccess({ role: 'admin', app_role: 'manager', email: 'Christian@nativapest.com' }, 'christian@nativapest.com'),
    { allowed: true, reason: 'allowlisted' },
  );
  assert.deepEqual(
    lob.directMailAccess({ app_role: 'manager', data: { email: 'christian@nativapest.com' } }, 'christian@nativapest.com'),
    { allowed: true, reason: 'allowlisted' },
  );
  assert.equal(lob.directMailAccess({ app_role: 'manager', email: 'm@x.com' }).allowed, false);
  assert.equal(lob.directMailAccess({ app_role: 'manager', email: 'M@x.com' }, 'other@x.com, m@x.com').allowed, true);
  assert.equal(lob.directMailAccess({ app_role: 'manager', email: 'm@x.com' }, '*').allowed, true);
  assert.deepEqual(lob.directMailAccess({ app_role: 'rep', email: 'r@x.com' }, '*'), { allowed: false, reason: 'manager_required' });
  assert.equal(lob.directMailAccess(null).allowed, false);
  assert.equal(lob.lobKeyMode('test_abc'), 'test');
  assert.equal(lob.lobKeyMode('live_abc'), 'live');
  assert.equal(lob.lobKeyMode('abc'), 'unknown');
});

// ---------------------------------------------------------------------------
// Browser loading and sending

test('loads homes in route order with statuses, missing homes, and already-sent hashes', async () => {
  const routes = [
    { id: 'r1', name: 'Route A', property_hashes: ['a', 'b', 'missing'] },
    { id: 'r2', name: 'Route B', property_hashes: ['c'] },
  ];
  const readCalls = [];
  const result = await loadDirectMailCandidates({
    routes,
    hydrate: async () => [
      { id: 'r2', properties: [home({ address_hash: 'c' })] },
      { id: 'r1', allProperties: [home({ address_hash: 'a' }), home({ address_hash: 'b' })] },
    ],
    readLogs: async (hashes) => { readCalls.push(hashes); return [{ address_hash: 'b', parsed_status: 'SOLD' }]; },
    deriveStatus: (homes, logs) => homes.map((item) => ({
      ...item,
      effective_status: logs.find((log) => log.address_hash === item.address_hash)?.parsed_status || 'ELIGIBLE',
    })),
    checkSent: async (hashes) => hashes.filter((hash) => hash === 'c'),
  });
  assert.deepEqual(result.properties.map((item) => [item.address_hash, item.route_id, item.route_name, item.effective_status]), [
    ['a', 'r1', 'Route A', 'ELIGIBLE'],
    ['b', 'r1', 'Route A', 'SOLD'],
    ['c', 'r2', 'Route B', 'ELIGIBLE'],
  ]);
  assert.equal(result.missingCount, 1);
  assert.deepEqual([...result.sentHashes], ['c']);
  assert.deepEqual(readCalls, [['a', 'b', 'c']]);
});

test('recipient requests carry raw fields only, never a formatted payload', () => {
  const request = directMailRecipientRequest({ ...home(), route_id: 'r1', lat: 1, payload: { name: 'x' }, corporate_owned: true, house_number: 2135 });
  assert.deepEqual(request, {
    address_hash: 'h1', route_id: 'r1', full_address: '2135 Bamboo St, Mesquite, TX, 75150', house_number: '2135',
    city: 'Mesquite', state: 'TX', zip_code: '75150', owner_full_name: 'JANE SMITH', effective_status: 'ELIGIBLE',
    corporate_owned: true,
  });
  assert.deepEqual(chunkDirectMailRecipients([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.match(newDirectMailBatchId(0, () => 0), /^dm_0_000000$/);
});

test('sending chunks requeues homes Lob did not reach and retries a failed chunk once', async () => {
  const selected = Array.from({ length: 150 }, (_, index) => ({ property: home({ address_hash: `h${index}`, route_id: 'r1' }) }));
  const calls = [];
  let deferredOnce = false;
  let failedOnce = false;
  const outcome = await sendDirectMailSelection({
    selected,
    batchId: 'dm_test_batch',
    recipientMode: 'owner',
    wait: async () => {},
    sendChunk: async ({ recipients }) => {
      calls.push(recipients.map((recipient) => recipient.address_hash));
      if (calls.length === 2 && !failedOnce) {
        failedOnce = true;
        throw new Error('network');
      }
      const notAttempted = !deferredOnce ? recipients.slice(-3).map((recipient) => recipient.address_hash) : [];
      deferredOnce = true;
      const reached = recipients.filter((recipient) => !notAttempted.includes(recipient.address_hash));
      return {
        lob_mode: 'test',
        sent: reached.filter((recipient) => recipient.address_hash !== 'h5').map((recipient) => ({ address_hash: recipient.address_hash, lob_address_id: `adr_${recipient.address_hash}` })),
        failed: reached.filter((recipient) => recipient.address_hash === 'h5').map((recipient) => ({ address_hash: recipient.address_hash, code: 'lob_rejected_address', message: 'bad' })),
        skipped: [],
        not_attempted: notAttempted,
        history_saved: true,
      };
    },
  });
  assert.equal(calls[0].length, 100);
  assert.equal(outcome.sent.length, 149);
  assert.deepEqual(outcome.failed.map((row) => row.address_hash), ['h5']);
  assert.equal(outcome.stoppedEarly, false);
  assert.equal(outcome.lobMode, 'test');
  assert.equal(new Set(outcome.sent.map((row) => row.address_hash)).size, 149);
});

test('a chunk that fails twice stops the send and reports what was not sent', async () => {
  const selected = Array.from({ length: 3 }, (_, index) => ({ property: home({ address_hash: `h${index}`, route_id: 'r1' }) }));
  const outcome = await sendDirectMailSelection({
    selected, batchId: 'dm_test_batch', recipientMode: 'owner', wait: async () => {},
    sendChunk: async () => { throw new Error('down'); },
  });
  assert.equal(outcome.stoppedEarly, true);
  assert.equal(outcome.unsent.length, 3);
  assert.equal(outcome.error.message, 'down');
});

// ---------------------------------------------------------------------------
// Backend function

function loadHandler({ env = {}, base44, fetchImpl }) {
  const source = readSource(functionPath);
  const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: functionPath,
    reportDiagnostics: true,
  });
  assert.deepEqual((transpiled.diagnostics || []).filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error), []);
  let handler;
  vm.runInNewContext(transpiled.outputText.replace(/^import [\s\S]*?;\s*$/gm, ''), {
    ...lob,
    ...tenancy,
    console: { ...console, error: () => {} },
    createClientFromRequest: () => base44,
    fetch: fetchImpl,
    Deno: { env: { get: (key) => env[key] ?? null }, serve: (registered) => { handler = registered; } },
    Request, Response, URL, Headers, AbortController, setTimeout, clearTimeout, btoa, Date, Promise,
  }, { filename: functionPath });
  return handler;
}

function fakeBase44({ user, routes = [], exports = [] }) {
  const created = [];
  const routeFilters = [];
  return {
    created,
    routeFilters,
    auth: { me: async () => user },
    entities: {
      SavedRoute: {
        filter: async (query) => {
          routeFilters.push(query);
          const ids = query.id.$in;
          return routes.filter((route) => ids.includes(route.id));
        },
      },
    },
    asServiceRole: {
      entities: {
        DirectMailExport: {
          filter: async (query) => exports.filter((row) => Object.entries(query).every(([key, value]) => row[key] === value)),
          create: async (row) => { created.push(row); exports.unshift({ ...row, created_date: '2026-12-01T17:00:00Z' }); return row; },
        },
      },
    },
  };
}

const post = (body) => new Request('https://fn.test/lobDirectMail', { method: 'POST', body: JSON.stringify(body) });
const manager = { id: 'mgr1', email: 'nick@firstknock.online', app_role: 'manager' };
const route = { id: 'r1', name: 'Mesquite New Movers', manager_id: 'mgr1', property_hashes: ['h1', 'h2', 'h3'] };

test('capability reports access, configuration and key mode without leaking the key', async () => {
  const handler = loadHandler({ env: { LOB_API_KEY: 'test_secret', LOB_DIRECT_MAIL_ALLOWED_EMAILS: 'nick@firstknock.online' }, base44: fakeBase44({ user: manager }), fetchImpl: async () => { throw new Error('no network'); } });
  const response = await handler(post({ action: 'capability' }));
  const body = await response.json();
  assert.equal(body.allowed, true);
  assert.equal(body.configured, true);
  assert.equal(body.lob_mode, 'test');
  assert.ok(!JSON.stringify(body).includes('test_secret'));

  const closed = loadHandler({ env: { LOB_API_KEY: 'test_secret' }, base44: fakeBase44({ user: manager }), fetchImpl: async () => {} });
  const closedBody = await (await closed(post({ action: 'capability' }))).json();
  assert.equal(closedBody.allowed, false);
  assert.equal(closedBody.configured, false);
  const denied = await closed(post({ action: 'send', batch_id: 'dm_batch_0001', recipients: [] }));
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error, 'direct_mail_not_enabled');

  const otherAdmin = { id: 'adm2', email: 'invisibleontheblockchain@gmail.com', role: 'admin', app_role: 'manager', is_owner: true };
  const adminBlocked = loadHandler({
    env: { LOB_API_KEY: 'live_secret', LOB_DIRECT_MAIL_ALLOWED_EMAILS: 'christian@nativapest.com' },
    base44: fakeBase44({ user: otherAdmin }),
    fetchImpl: async () => { throw new Error('no network'); },
  });
  const adminBlockedCap = await (await adminBlocked(post({ action: 'capability' }))).json();
  assert.equal(adminBlockedCap.allowed, false);
  assert.equal(adminBlockedCap.configured, false);
  assert.equal(adminBlockedCap.lob_mode, null);
  const adminBlockedHistory = await adminBlocked(post({ action: 'history' }));
  assert.equal(adminBlockedHistory.status, 403);
  assert.equal((await adminBlockedHistory.json()).error, 'direct_mail_not_enabled');
});

test('send rebuilds each address on the server, posts it to Lob, retries 429, and records the batch', async () => {
  const lobCalls = [];
  let rateLimited = false;
  const fetchImpl = async (url, options) => {
    const payload = JSON.parse(options.body);
    lobCalls.push({ url, options, payload });
    if (payload.metadata.fk_address_hash === 'h2' && !rateLimited) {
      rateLimited = true;
      return new Response(JSON.stringify({ error: { message: 'slow down' } }), { status: 429, headers: { 'retry-after': '0' } });
    }
    if (payload.metadata.fk_address_hash === 'h3') {
      return Response.json({ error: { message: 'address_zip must be 5 or 9 digits', status_code: 422 } }, { status: 422 });
    }
    return Response.json({ id: `adr_${payload.metadata.fk_address_hash}` });
  };
  const base44 = fakeBase44({ user: manager, routes: [route] });
  const handler = loadHandler({ env: { LOB_API_KEY: 'live_secret', LOB_DIRECT_MAIL_ALLOWED_EMAILS: '*' }, base44, fetchImpl });
  const response = await handler(post({
    action: 'send',
    batch_id: 'dm_batch_0001',
    recipient_mode: 'owner',
    recipients: [
      { ...home(), address_hash: 'h1', route_id: 'r1', name: 'INJECTED', address_line1: 'INJECTED' },
      { address_hash: 'h2', route_id: 'r1', full_address: '2200 Anders Dr, Mesquite, TX, 75150', city: 'Mesquite', state: 'TX', zip_code: '75150', effective_status: 'NO_ANSWER' },
      { address_hash: 'h3', route_id: 'r1', full_address: '2206 Anders Dr, Mesquite, TX, 75150', city: 'Mesquite', state: 'TX', zip_code: '75150' },
      { address_hash: 'h1', route_id: 'r1', full_address: 'duplicate in request' },
    ],
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.sent.map((row) => row.lob_address_id).sort(), ['adr_h1', 'adr_h2']);
  assert.deepEqual(body.failed, [{ address_hash: 'h3', code: 'lob_rejected_address', message: 'address_zip must be 5 or 9 digits' }]);
  assert.equal(body.lob_mode, 'live');
  assert.equal(body.history_saved, true);

  const first = lobCalls.find((call) => call.payload.metadata.fk_address_hash === 'h1');
  assert.equal(first.url, 'https://api.lob.com/v1/addresses');
  assert.equal(first.options.headers.Authorization, `Basic ${btoa('live_secret:')}`);
  assert.equal(first.payload.name, 'JANE SMITH');
  assert.equal(first.payload.address_line1, '2135 Bamboo St');
  assert.equal(first.payload.description, 'FirstKnock - Mesquite New Movers');
  assert.deepEqual(first.payload.metadata, {
    source: 'firstknock', fk_address_hash: 'h1', fk_route_id: 'r1', fk_workspace_id: 'mgr1', fk_batch_id: 'dm_batch_0001', fk_status: 'ELIGIBLE',
  });
  assert.equal(lobCalls.filter((call) => call.payload.metadata.fk_address_hash === 'h2').length, 2);

  assert.equal(base44.created.length, 1);
  assert.equal(base44.created[0].manager_id, 'mgr1');
  assert.equal(base44.created[0].sent_count, 2);
  assert.equal(base44.created[0].failed_count, 1);
  // Rows come from the function's VM realm; compare their plain JSON form.
  assert.deepEqual(Array.from(base44.created[0].sent_hashes).sort(), ['h1', 'h2']);
  assert.deepEqual(JSON.parse(JSON.stringify(base44.routeFilters)), [{ id: { $in: ['r1'] } }]);

  // Resending the same chunk in the same batch does not add the homes twice.
  lobCalls.length = 0;
  const again = await (await handler(post({
    action: 'send',
    batch_id: 'dm_batch_0001',
    recipients: [{ ...home(), address_hash: 'h1', route_id: 'r1' }],
  }))).json();
  assert.deepEqual(again.skipped, [{ address_hash: 'h1', reason: 'already_sent' }]);
  assert.equal(lobCalls.length, 0);

  const sent = await (await handler(post({ action: 'check_sent', address_hashes: ['h1', 'h2', 'h3', 'zz'] }))).json();
  assert.deepEqual(sent.sent_hashes, ['h1', 'h2']);
  const history = await (await handler(post({ action: 'history' }))).json();
  assert.equal(history.batches.length, 1);
  assert.equal(history.batches[0].sent_count, 2);
  assert.equal(history.batches[0].route_count, 1);
});

test('send refuses homes that are not on the route and routes from another workspace', async () => {
  const fetchImpl = async () => { throw new Error('Lob must not be called'); };
  const env = { LOB_API_KEY: 'test_secret', LOB_DIRECT_MAIL_ALLOWED_EMAILS: '*' };

  const offRoute = loadHandler({ env, base44: fakeBase44({ user: manager, routes: [route] }), fetchImpl });
  const offRouteResponse = await offRoute(post({ action: 'send', batch_id: 'dm_batch_0002', recipients: [{ ...home(), address_hash: 'not-on-route', route_id: 'r1' }] }));
  assert.equal(offRouteResponse.status, 403);
  assert.equal((await offRouteResponse.json()).error, 'property_not_on_route');

  const otherTeam = loadHandler({ env, base44: fakeBase44({ user: manager, routes: [{ ...route, manager_id: 'someone_else' }] }), fetchImpl });
  const otherTeamResponse = await otherTeam(post({ action: 'send', batch_id: 'dm_batch_0003', recipients: [{ ...home(), address_hash: 'h1', route_id: 'r1' }] }));
  assert.equal(otherTeamResponse.status, 403);
  assert.equal((await otherTeamResponse.json()).error, 'route_not_in_workspace');

  const invisible = loadHandler({ env, base44: fakeBase44({ user: manager, routes: [] }), fetchImpl });
  const invisibleResponse = await invisible(post({ action: 'send', batch_id: 'dm_batch_0004', recipients: [{ ...home(), address_hash: 'h1', route_id: 'r1' }] }));
  assert.equal(invisibleResponse.status, 403);
  assert.equal((await invisibleResponse.json()).error, 'route_access_denied');

  const tooMany = loadHandler({ env, base44: fakeBase44({ user: manager, routes: [route] }), fetchImpl });
  const tooManyResponse = await tooMany(post({
    action: 'send',
    batch_id: 'dm_batch_0005',
    recipients: Array.from({ length: lob.DIRECT_MAIL_CHUNK_SIZE + 1 }, (_, index) => ({ address_hash: `h${index}`, route_id: 'r1' })),
  }));
  assert.equal(tooManyResponse.status, 400);
});

test('a rejected API key stops the send with a clear error and records nothing', async () => {
  let calls = 0;
  const base44 = fakeBase44({ user: manager, routes: [route] });
  const handler = loadHandler({
    env: { LOB_API_KEY: 'live_bad', LOB_DIRECT_MAIL_ALLOWED_EMAILS: '*' },
    base44,
    fetchImpl: async () => { calls += 1; return Response.json({ error: { message: 'Your API key is not valid.' } }, { status: 401 }); },
  });
  const response = await handler(post({
    action: 'send',
    batch_id: 'dm_batch_0006',
    recipients: ['h1', 'h2', 'h3'].map((hash) => ({ ...home(), address_hash: hash, route_id: 'r1' })),
  }));
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error, 'lob_auth_failed');
  assert.ok(calls <= 3);
  assert.equal(base44.created.length, 0);

  const unconfigured = loadHandler({ env: { LOB_DIRECT_MAIL_ALLOWED_EMAILS: '*' }, base44: fakeBase44({ user: manager, routes: [route] }), fetchImpl: async () => {} });
  const unconfiguredResponse = await unconfigured(post({ action: 'send', batch_id: 'dm_batch_0007', recipients: [{ address_hash: 'h1', route_id: 'r1' }] }));
  assert.equal(unconfiguredResponse.status, 503);
  assert.equal((await unconfiguredResponse.json()).error, 'lob_not_configured');
});

// ---------------------------------------------------------------------------
// Analytics wiring

test('Direct Mail is the fourth Analytics tab, beside Routes, and only for allowed managers', () => {
  const listSource = readSource('src/pages/List.jsx');
  assert.match(listSource, /const directMailTab = \{ id: 'direct-mail', label: 'Direct Mail', icon: Mail \}/);
  assert.match(listSource, /const tabs = \[\.\.\.primaryTabs, \.\.\.\(directMailEnabled \? \[directMailTab\] : \[\]\), routesTab\]/);
  assert.match(listSource, /const directMailEnabled = managerAnalytics && directMailCapability\?\.allowed === true/);
  assert.match(listSource, /activeTab === 'direct-mail' && directMailEnabled/);
  assert.match(listSource, /<DirectMailPanel routes=\{savedRoutes\} user=\{user\} capability=\{directMailCapability\} \/>/);

  assert.match(listSource, /staleTime:\s*0/);
  assert.match(listSource, /refetchOnMount:\s*'always'/);
  assert.match(listSource, /refetchOnWindowFocus:\s*true/);
  assert.match(listSource, /refetchOnReconnect:\s*true/);
  assert.match(listSource, /initialTabParam === 'direct-mail' && directMailEnabled/);

  const headerSource = readSource('src/components/analytics/rep/RepAnalyticsHeader.jsx');
  assert.match(headerSource, /flex-wrap items-center justify-between/);
  assert.match(headerSource, /\{onOpenDirectMail && \(/);
  assert.match(headerSource, /aria-pressed=\{directMailActive\}/);

  const panelSource = readSource('src/components/analytics/DirectMailPanel.jsx');
  assert.match(panelSource, /Nothing is mailed until you create the mailing in Lob/);
  assert.match(panelSource, /sendChunk: sendDirectMailChunk/);
});