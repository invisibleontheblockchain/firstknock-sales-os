import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { leaderboardClockHours } from '../base44/shared/teamShiftHours.js';

function compileFunction(name, client) {
  let handler;
  const source = fs.readFileSync(new URL(`../base44/functions/${name}/entry.ts`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).outputText.replace(/^import .*;\s*$/gm, '');
  vm.runInNewContext(code, {
    createClientFromRequest: () => client,
    leaderboardClockHours,
    Response,
    Request,
    Intl,
    URL,
    console,
    Deno: { serve: (fn) => { handler = fn; } },
  });
  return async (body = {}) => {
    const response = await handler(new Request(`https://example.test/${name}`, { method: 'POST', body: JSON.stringify(body) }));
    return { status: response.status, data: await response.json() };
  };
}

function matchesMongo(row, query) {
  return Object.entries(query).every(([field, cond]) => {
    if (field === '$or' && Array.isArray(cond)) return cond.some((branch) => matchesMongo(row, branch));
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      if ('$exists' in cond && (row[field] !== undefined) !== Boolean(cond.$exists)) return false;
      if (Array.isArray(cond.$in)) {
        const val = row[field];
        const hit = cond.$in.includes(val) || (val === undefined && cond.$in.includes(null));
        if (!hit) return false;
      }
      if (Array.isArray(cond.$nin) && cond.$nin.includes(row[field])) return false;
      if ('$ne' in cond && row[field] === cond.$ne) return false;
      if ('$gte' in cond && !(row[field] >= cond.$gte)) return false;
      if ('$lte' in cond && !(row[field] <= cond.$lte)) return false;
      return true;
    }
    return row[field] === cond;
  });
}

test('getTeamMetrics and getTeamLeaderboard avoid $or full scans, filter non-door logs server-side, and still count legacy missing/null/empty rows', async () => {
  const manager = { id: 'mgr-1', app_role: 'manager', full_name: 'Kevin', email: 'kevin@example.com' };
  const members = Array.from({ length: 15 }, (_, i) => ({
    id: `tm-${i}`, user_id: `rep-${i}`, manager_id: manager.id, name: `Rep ${i}`,
    email: `rep${i}@example.com`, role: 'rep', status: 'active',
  }));
  const routes = Array.from({ length: 120 }, (_, i) => ({
    id: `route-${i}`, manager_id: manager.id, created_by: manager.email,
  }));
  const nowIso = new Date(Date.now() - 60_000).toISOString();
  const modernLogs = Array.from({ length: 600 }, (_, i) => ({
    id: `modern-${i}`,
    manager_id: manager.id,
    logged_by_user_id: `rep-${i % 15}`,
    rep_id: `tm-${i % 15}`,
    route_id: `route-${i % 120}`,
    created_by: 'service@example.com',
    created_date: nowIso,
    parsed_status: i % 10 === 0 ? 'SOLD' : 'NO_ANSWER',
    sale_amount: i % 10 === 0 ? 100 : 0,
  }));
  const nonDoorLogs = Array.from({ length: 200 }, (_, i) => ({
    id: `note-${i}`,
    manager_id: manager.id,
    logged_by_user_id: `rep-${i % 15}`,
    created_date: nowIso,
    parsed_status: i % 2 === 0 ? 'ELIGIBLE' : 'NO_ANSWER',
    source: i % 2 === 0 ? 'house_note' : 'workflow_transition',
    counts_as_knock: false,
  }));
  const foreignLog = {
    id: 'foreign-1',
    manager_id: 'other-company',
    rep_id: 'tm-0',
    created_by: 'rep0@example.com',
    created_date: nowIso,
    parsed_status: 'SOLD',
  };
  const legacyMissing = {
    id: 'legacy-missing',
    rep_id: 'tm-0',
    created_by: 'rep0@example.com',
    route_id: 'route-0',
    created_date: nowIso,
    parsed_status: 'CALLBACK',
  };
  const legacyNull = {
    id: 'legacy-null',
    manager_id: null,
    rep_id: 'tm-1',
    created_by: 'rep1@example.com',
    route_id: 'route-1',
    created_date: nowIso,
    parsed_status: 'CALLBACK',
  };
  const legacyEmpty = {
    id: 'legacy-empty',
    manager_id: '',
    rep_id: 'tm-2',
    created_by: 'rep2@example.com',
    route_id: 'route-2',
    created_date: nowIso,
    parsed_status: 'CALLBACK',
  };
  const foreignLegacy = {
    id: 'legacy-foreign',
    manager_id: null,
    rep_id: 'other-rep',
    created_by: 'other@other.com',
    route_id: 'other-route',
    created_date: nowIso,
    parsed_status: 'SOLD',
  };
  const allLogs = [...modernLogs, ...nonDoorLogs, foreignLog, legacyMissing, legacyNull, legacyEmpty, foreignLegacy];

  for (const [fnName, body] of [
    ['getTeamMetrics', { active_team_code: 'all', time_zone: 'UTC' }],
    ['getTeamLeaderboard', { period: 'today', time_zone: 'UTC' }],
  ]) {
    let sawOrQuery = false;
    let routeFilterQueries = [];
    let tenantRowsReturned = 0;
    const client = {
      auth: { me: async () => manager },
      asServiceRole: {
        entities: {
          User: { get: async (id) => (id === manager.id ? manager : null) },
          TeamMember: { filter: async (q) => members.filter((r) => matchesMongo(r, q)) },
          SavedRoute: {
            filter: async (q, _s, limit = 500, skip = 0) => {
              routeFilterQueries.push(q);
              return routes.filter((r) => matchesMongo(r, q)).slice(skip, skip + limit);
            },
          },
          InteractionLog: {
            count: async (q) => allLogs.filter((r) => matchesMongo(r, q)).length,
            filter: async (q, _s, limit = 5000, skip = 0, fields) => {
              if (Array.isArray(q.$or)) sawOrQuery = true;
              const matched = allLogs.filter((r) => matchesMongo(r, q)).slice(skip, skip + limit);
              if (q.manager_id === manager.id) tenantRowsReturned += matched.length;
              return matched.map((r) => (fields ? Object.fromEntries(fields.filter((f) => r[f] !== undefined).map((f) => [f, r[f]])) : r));
            },
          },
        },
      },
    };

    const result = await compileFunction(fnName, client)(body);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(sawOrQuery, false, `${fnName} must not issue slow unindexed $or full-collection scans`);
    assert.equal(tenantRowsReturned, 600, `${fnName} should exclude the 200 non-door logs server-side`);
    // Only the specific route IDs referenced by legacy logs are fetched, not all 120 routes.
    assert.equal(routeFilterQueries.length, 1);
    assert.ok(Array.isArray(routeFilterQueries[0].id?.$in), 'legacy route lookup should target only legacy route IDs');
    const totals = fnName === 'getTeamMetrics'
      ? result.data.all_time.totals
      : result.data.rows.reduce((acc, row) => ({
        sales: acc.sales + row.metrics.sales,
        knocks: acc.knocks + row.metrics.knocks,
        callbacks: acc.callbacks + row.metrics.callbacks,
      }), { sales: 0, knocks: 0, callbacks: 0 });
    assert.equal(totals.sales, 60, 'foreign legacy sale must never be counted');
    assert.equal(totals.callbacks, 3);
    assert.equal(totals.knocks, 603);
  }
});

test('getTeamMetrics uses count-aware parallel waves (no wasted deep skips) and skips SavedRoute when no legacy rows exist', async () => {
  const manager = { id: 'mgr-1', app_role: 'manager', is_owner: true, full_name: 'Owner', email: 'owner@example.com' };
  const member = { id: 'tm-0', user_id: 'rep-0', manager_id: manager.id, name: 'Rep', email: 'rep@example.com', role: 'rep', status: 'active' };
  const nowIso = new Date(Date.now() - 60_000).toISOString();
  const total = 10_002;
  const logs = Array.from({ length: total }, (_, i) => ({
    id: `log-${i}`,
    manager_id: manager.id,
    logged_by_user_id: 'rep-0',
    created_date: nowIso,
    parsed_status: i === 0 ? 'SOLD' : 'NO_ANSWER',
  }));

  let inFlightTenantPages = 0;
  let maxConcurrentTenantPages = 0;
  let tenantSkips = [];
  let routeReads = 0;
  const client = {
    auth: { me: async () => manager },
    asServiceRole: {
      entities: {
        User: { get: async (id) => (id === manager.id ? manager : null) },
        TeamMember: { filter: async () => [member] },
        SavedRoute: { filter: async () => { routeReads += 1; return []; } },
        InteractionLog: {
          count: async (q) => logs.filter((r) => matchesMongo(r, q)).length,
          filter: async (q, _s, limit = 5000, skip = 0) => {
            if (q.manager_id === manager.id) {
              tenantSkips.push(skip);
              inFlightTenantPages += 1;
              maxConcurrentTenantPages = Math.max(maxConcurrentTenantPages, inFlightTenantPages);
              await new Promise((resolve) => setTimeout(resolve, 15));
              inFlightTenantPages -= 1;
              return logs.slice(skip, skip + limit);
            }
            return [];
          },
        },
      },
    },
  };

  const result = await compileFunction('getTeamMetrics', client)({ active_team_code: 'all', time_zone: 'UTC' });
  assert.equal(result.status, 200);
  assert.equal(result.data.all_time.totals.knocks, total);
  assert.equal(result.data.all_time.totals.sales, 1);
  assert.ok(maxConcurrentTenantPages >= 2, `expected parallel page wave, saw max concurrency ${maxConcurrentTenantPages}`);
  // Exact 3 pages (0, 5000, 10000) — zero wasted skip=15000 or skip=20000 scans!
  assert.deepEqual(tenantSkips.sort((a, b) => a - b), [0, 5000, 10000]);
  // Zero SavedRoute reads when no tenant-less legacy logs exist.
  assert.equal(routeReads, 0);
});

test('getTeamMetrics falls back cleanly when global legacy probe hits its 500-row cap', async () => {
  const manager = { id: 'mgr-1', app_role: 'manager', is_owner: true, full_name: 'Owner', email: 'owner@example.com' };
  const member = { id: 'tm-0', user_id: 'rep-0', manager_id: manager.id, name: 'Rep', email: 'rep@example.com', role: 'rep', status: 'active' };
  const nowIso = new Date(Date.now() - 60_000).toISOString();
  const foreignLegacy = Array.from({ length: 500 }, (_, i) => ({
    id: `other-legacy-${i}`,
    manager_id: null,
    rep_id: 'stranger',
    created_date: nowIso,
    parsed_status: 'NO_ANSWER',
  }));
  const ownLegacy = {
    id: 'own-legacy',
    manager_id: null,
    rep_id: member.id,
    route_id: 'route-own',
    created_date: nowIso,
    parsed_status: 'SOLD',
    sale_amount: 250,
  };
  const allLogs = [...foreignLegacy, ownLegacy];

  const client = {
    auth: { me: async () => manager },
    asServiceRole: {
      entities: {
        User: { get: async (id) => (id === manager.id ? manager : null) },
        TeamMember: { filter: async () => [member] },
        SavedRoute: { filter: async () => [{ id: 'route-own', manager_id: manager.id, created_by: manager.email }] },
        InteractionLog: {
          filter: async (q, _s, limit = 5000, skip = 0) => allLogs.filter((r) => matchesMongo(r, q)).slice(skip, skip + limit),
        },
      },
    },
  };

  const result = await compileFunction('getTeamMetrics', client)({ active_team_code: 'all', time_zone: 'UTC' });
  assert.equal(result.status, 200);
  assert.equal(result.data.all_time.totals.sales, 1);
  assert.equal(result.data.all_time.totals.knocks, 1);
  assert.equal(result.data.all_time.totals.revenue, 250);
});

test('getTeamRoster runs manager roster read in parallel with membership verification and preserves revocation safety', async () => {
  const manager = { id: 'mgr-1', app_role: 'manager', full_name: 'Kevin', email: 'kevin@example.com', territory_zip_codes: ['29412'] };
  const members = [
    { id: 'tm-1', user_id: 'rep-1', manager_id: manager.id, name: 'Rep One', email: 'rep1@example.com', role: 'rep', status: 'active' },
  ];
  let inFlight = 0;
  let maxInFlight = 0;
  let rosterReads = 0;
  const client = {
    auth: { me: async () => manager },
    asServiceRole: {
      entities: {
        User: { get: async (id) => (id === manager.id ? manager : null) },
        TeamMember: {
          filter: async (query) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 15));
            inFlight -= 1;
            if (query.manager_id === manager.id) {
              rosterReads += 1;
              return members;
            }
            return [];
          },
        },
      },
    },
  };

  const res = await compileFunction('getTeamRoster', client)({});
  assert.equal(res.status, 200);
  assert.equal(res.data.manager_id, manager.id);
  assert.equal(res.data.members.length, 1);
  assert.equal(rosterReads, 1, 'prefetched roster must be reused without a duplicate read');
  assert.equal(maxInFlight, 2, 'membership verification and own-roster read run in parallel');
});

test('AdminTeam avoids manager double route download, Layout clears pin cache on logout, and RepPerformanceDetail projects completed routes', () => {
  const adminTeam = fs.readFileSync(new URL('../src/pages/AdminTeam.jsx', import.meta.url), 'utf8');
  assert.match(adminTeam, /buildRepRouteScope\(user, canManageTeam \? EMPTY_MEMBERS : teamMembers\)/);
  assert.match(adminTeam, /enabled: !!managerId && \(canManageTeam \|\| !!teamRoster\) && needsRouteInventory/);
  assert.match(adminTeam, /initialData: cachedSavedRoutesInitial/);
  assert.match(adminTeam, /getTeamMetrics[\s\S]{0,160}30_000/);

  const layout = fs.readFileSync(new URL('../src/Layout.jsx', import.meta.url), 'utf8');
  assert.match(layout, /clearRouteMapPinCache\(localforage\)/);

  const prefetch = fs.readFileSync(new URL('../src/lib/startupPrefetch.js', import.meta.url), 'utf8');
  assert.match(prefetch, /readCachedRoutePins/);
  assert.match(prefetch, /queryKey:\s*\[\s*'savedRoutes'/);

  const repDetail = fs.readFileSync(new URL('../src/components/team/RepPerformanceDetail.jsx', import.meta.url), 'utf8');
  assert.match(repDetail, /SavedRoute\.filter\([\s\S]{0,180}\['id', 'name', 'updated_date', 'status', 'metrics', 'assigned_to'\]\)/);
});
