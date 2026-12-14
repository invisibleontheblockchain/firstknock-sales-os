import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

import { tenantManagerId, toEntityArray } from '../base44/shared/accountTenancy.js';
import { addressDedupeKey, normalizeZip, parseHouseNumber, parseStreetName } from '../base44/shared/addressNormalize.js';

const readSource = (relativePath) => fs.readFileSync(path.resolve(relativePath), 'utf8');
const SERVICE = 'service+runtime@no-reply.base44.com';
const manager = { id: 'manager_1', email: 'kevin@example.com', app_role: 'manager' };
const rep = { id: 'rep_1', email: 'rep@example.com', app_role: 'rep', team_manager_id: 'manager_1' };

function loadCreateLead({ user = rep, rows = [] } = {}) {
  const stored = rows.map((row) => ({ ...row }));
  const queries = [];
  let handler;
  const matches = (row, query) => Object.entries(query).every(([key, value]) => String(row[key] ?? '') === String(value));
  const service = { entities: {
    User: { get: async (id) => (id === manager.id ? manager : null) },
    MasterProperty: {
      filter: async (query) => { queries.push(query); return stored.filter((row) => matches(row, query)); },
      create: async (record) => {
        const row = { id: `new_${stored.length + 1}`, created_by: SERVICE, ...record };
        stored.push(row);
        return row;
      },
    },
  } };
  const source = ts.transpileModule(readSource('base44/functions/createLeadFromAddress/entry.ts'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText.replace(/^import [\s\S]*?;\s*$/gm, '').replace(/^export /gm, '');
  vm.runInNewContext(source, {
    createClientFromRequest: () => ({ auth: { me: async () => user }, asServiceRole: service }),
    createHash, addressDedupeKey, normalizeZip, parseHouseNumber, parseStreetName,
    tenantManagerId, toArray: toEntityArray,
    Deno: { serve: (candidate) => { handler = candidate; } },
    Response,
  });
  const create = async (body) => {
    const response = await handler({ json: async () => ({ address: '12 Palm Ave', zip: '33901', lat: 26.6, lng: -81.9, ...body }) });
    return { status: response.status, body: await response.json() };
  };
  return { create, stored, queries };
}

const leadHash = createHash('sha256').update(`manual_lead|${addressDedupeKey({ address: '12 Palm Ave', zip: '33901' })}`).digest('hex');
const record = (overrides = {}) => ({
  id: 'existing', address_hash: leadHash, house_number: 12, street_name: 'Palm Ave', full_address: '12 Palm Ave',
  zip_code: '33901', lat: 26.6, lng: -81.9, created_by: SERVICE, manager_id: 'manager_1', data_source: 'manual', ...overrides,
});

test('a rep\'s typed address becomes a team lead the route can take', async () => {
  const { create, stored } = loadCreateLead();
  const { status, body } = await create({ owner_full_name: 'Ana Ruiz' });
  assert.equal(status, 200);
  assert.equal(body.duplicate, false);
  assert.equal(body.property.manager_id, 'manager_1');
  assert.equal(body.property.data_source, 'manual');
  assert.equal(body.property.address_hash, leadHash);
  assert.equal(stored.length, 1);
});

test('the team\'s own copy of the address is reused, never duplicated', async () => {
  for (const existing of [
    record(),
    // An import of the same door, under a different hash.
    record({ id: 'imported', address_hash: 'csv-hash', data_source: 'csv_import' }),
    // A record the manager created from their own app.
    record({ id: 'managers', address_hash: 'old-hash', created_by: 'kevin@example.com', manager_id: undefined, data_source: 'local' }),
  ]) {
    const { create, stored } = loadCreateLead({ rows: [existing] });
    const { body } = await create();
    assert.equal(body.duplicate, true, existing.id);
    assert.equal(body.property.id, existing.id);
    assert.equal(stored.length, 1);
  }
});

test('another company\'s record of the same address is never returned or reused', async () => {
  // Same address, same lead hash, another workspace; and one only a rep could load.
  const foreign = record({ id: 'foreign', manager_id: 'other_manager', owner_full_name: 'Their Customer', owner_phone: '555-0199' });
  const repsOwn = record({ id: 'reps-own', address_hash: 'rep-hash', created_by: 'rep@example.com', manager_id: undefined, data_source: 'local' });
  const { create, stored, queries } = loadCreateLead({ rows: [foreign, repsOwn] });
  const { status, body } = await create();
  assert.equal(status, 200);
  assert.equal(body.duplicate, false);
  assert.equal(body.property.manager_id, 'manager_1');
  assert.notEqual(body.property.id, 'foreign');
  assert.equal(body.property.owner_phone, undefined);
  assert.equal(stored.length, 3);
  // The street scan only reads this team's records and the manager's own.
  const scans = queries.filter((query) => 'house_number' in query);
  assert.deepEqual(scans.map((query) => ({ ...query })), [
    { house_number: 12, manager_id: 'manager_1' },
    { house_number: 12, created_by: 'kevin@example.com' },
  ]);

  // Saving it again finds the team's new record, so retries do not pile up.
  const again = await create();
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.property.id, body.property.id);
  assert.equal(stored.length, 3);
});

test('a manager\'s lead is scoped to their own workspace', async () => {
  const { create } = loadCreateLead({ user: manager, rows: [record({ id: 'foreign', manager_id: 'other_manager' })] });
  const { body } = await create();
  assert.equal(body.duplicate, false);
  assert.equal(body.property.manager_id, 'manager_1');
});

test('the duplicate rule matches the records a route accepts', () => {
  const lead = readSource('base44/functions/createLeadFromAddress/entry.ts');
  const addStop = readSource('base44/functions/addStopToRoute/entry.ts');
  const sources = /const TEAM_RECORD_SOURCES = (\[[^\]]+\]);/;
  assert.equal(lead.match(sources)[1], addStop.match(sources)[1]);
  assert.match(lead, /SERVICE_CREATOR = \/\^service\\\+\[\^@\\s\]\+@no-reply\\\.base44\\\.com\$\/i/);
});
