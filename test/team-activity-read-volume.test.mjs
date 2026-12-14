import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { leaderboardClockHours } from '../base44/shared/teamShiftHours.js';

// Team stats used to read every SavedRoute whole (each carries its saved road
// path) and every InteractionLog whole about five times over, once per identity
// filter. For a 15-rep company that was ~270 MB per Team page refresh.

const manager = { id: 'manager', app_role: 'manager', full_name: 'Manager', email: 'manager@example.com' };
const members = [0, 1].map((i) => ({
    id: `member-${i}`, user_id: `rep-${i}`, manager_id: manager.id, name: `Rep ${i}`,
    email: `rep${i}@example.com`, role: 'rep', status: 'active',
}));
const recent = new Date(Date.now() - 60_000).toISOString();
const heavy = { property_address: '1 Main St', homeowner_name: 'Owner', description: 'note', image_url: 'https://x.test/p.jpg' };
const logs = [
    { id: 'modern-sold', manager_id: manager.id, logged_by_user_id: 'rep-0', rep_id: 'member-0', route_id: 'route-1',
        created_by: 'service@example.com', created_date: recent, parsed_status: 'SOLD', sale_amount: 500, ...heavy },
    { id: 'modern-no-answer', manager_id: manager.id, logged_by_user_id: 'rep-1', rep_id: 'member-1', route_id: 'route-1',
        created_by: 'service@example.com', created_date: recent, parsed_status: 'NO_ANSWER', ...heavy },
    // An older log with no tenant key, found only through the rep identity filters.
    { id: 'legacy-callback', rep_id: 'member-1', created_by: 'rep1@example.com', route_id: 'route-1',
        created_date: recent, parsed_status: 'CALLBACK', ...heavy },
    { id: 'other-company', manager_id: 'other', rep_id: 'member-1', created_by: 'rep1@example.com',
        created_date: recent, parsed_status: 'SOLD', ...heavy },
];
const routes = [{ id: 'route-1', manager_id: manager.id, created_by: manager.email, metadata: { road_geometry_segments: ['x'.repeat(5000)] } }];

function clientWithReadLog() {
    const reads = [];
    const matches = (row, query) => Object.entries(query).every(([field, cond]) => {
        if (field === '$or' && Array.isArray(cond)) return cond.some((branch) => matches(row, branch));
        if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
            if ('$exists' in cond && (row[field] !== undefined) !== Boolean(cond.$exists)) return false;
            if (cond.$in && !cond.$in.includes(row[field])) return false;
            return true;
        }
        return row[field] === cond;
    });
    const entity = (name, rows) => ({
        filter: async (query, sort, limit = 50, skip = 0, fields) => {
            reads.push({ entity: name, query, fields });
            return rows.filter((row) => matches(row, query)).slice(skip, skip + limit)
                .map((row) => fields ? Object.fromEntries(fields.filter((f) => row[f] !== undefined).map((f) => [f, row[f]])) : row);
        },
    });
    return {
        reads,
        client: {
            auth: { me: async () => manager },
            asServiceRole: { entities: {
                User: { get: async (id) => (id === manager.id ? manager : null) },
                TeamMember: entity('TeamMember', members),
                SavedRoute: entity('SavedRoute', routes),
                InteractionLog: entity('InteractionLog', logs),
            } },
        },
    };
}

function handlerFor(name, client) {
    let handler;
    const source = readFileSync(new URL(`../base44/functions/${name}/entry.ts`, import.meta.url), 'utf8');
    const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
        .outputText.replace(/^import .*;\s*$/gm, '');
    vm.runInNewContext(code, { createClientFromRequest: () => client, leaderboardClockHours, Response, Request, Intl, URL, console,
        Deno: { serve: (value) => { handler = value; } } });
    return async (body) => {
        const response = await handler(new Request(`https://example.test/${name}`, { method: 'POST', body: JSON.stringify(body) }));
        return { status: response.status, data: await response.json() };
    };
}

for (const [name, body, totalsOf] of [
    ['getTeamMetrics', { active_team_code: 'all', time_zone: 'UTC' }, (data) => data.all_time.totals],
    ['getTeamLeaderboard', { period: 'today', time_zone: 'UTC' }, (data) => data.rows.reduce((sum, row) => ({
        sales: sum.sales + row.metrics.sales, knocks: sum.knocks + row.metrics.knocks, callbacks: sum.callbacks + row.metrics.callbacks,
    }), { sales: 0, knocks: 0, callbacks: 0 })],
]) {
    test(`${name} reads routes and logs without their large fields, and still counts tenant-less logs once`, async () => {
        const { client, reads } = clientWithReadLog();
        const result = await handlerFor(name, client)(body);
        assert.equal(result.status, 200, JSON.stringify(result.data));

        const routeReads = reads.filter((read) => read.entity === 'SavedRoute');
        assert.ok(routeReads.length > 0);
        // The function runs in its own VM realm, so copy its arrays before comparing.
        for (const read of routeReads) assert.deepEqual([...read.fields], ['id', 'manager_id', 'created_by']);

        const logReads = reads.filter((read) => read.entity === 'InteractionLog');
        assert.ok(logReads.every((read) => Array.isArray(read.fields)), 'every log read names its fields');
        for (const read of logReads) {
            for (const field of ['property_address', 'homeowner_name', 'description', 'image_url']) assert.ok(!read.fields.includes(field));
        }
        // Only the tenant read and the by-id read of missed logs take metric fields.
        const fullReads = logReads.filter((read) => read.fields.includes('parsed_status'));
        assert.equal(fullReads.length, 2);
        assert.equal(fullReads[0].query.manager_id, manager.id);
        assert.deepEqual([...fullReads[1].query.id.$in], ['legacy-callback']);

        const totals = totalsOf(result.data);
        assert.equal(totals.sales, 1, 'another company\'s sale is never counted');
        assert.equal(totals.callbacks, 1, 'the legacy log is counted');
        assert.equal(totals.knocks, 3);
    });
}

for (const [name, body] of [['getTeamMetrics', { active_team_code: 'all', time_zone: 'UTC' }], ['getTeamLeaderboard', { period: 'today', time_zone: 'UTC' }]]) {
    test(`${name} starts the tenant log read without waiting for the roster`, async () => {
        const { client, reads } = clientWithReadLog();
        const roster = client.asServiceRole.entities.TeamMember;
        const order = [];
        let releaseRoster;
        const rosterGate = new Promise((resolve) => { releaseRoster = resolve; });
        client.asServiceRole.entities.TeamMember = { filter: async (...args) => {
            // The caller's own membership check must come first; only the team
            // roster read (by manager_id) is held back.
            if (!args[0]?.manager_id) return roster.filter(...args);
            order.push('roster-start');
            await rosterGate;
            order.push('roster-done');
            return roster.filter(...args);
        } };
        const logs = client.asServiceRole.entities.InteractionLog;
        client.asServiceRole.entities.InteractionLog = { filter: async (query, ...rest) => {
            if (query.manager_id && !order.includes('tenant-log')) order.push('tenant-log');
            return logs.filter(query, ...rest);
        } };
        const pending = handlerFor(name, client)(body);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.ok(order.includes('tenant-log') && !order.includes('roster-done'), order.join(','));
        releaseRoster();
        assert.equal((await pending).status, 200);
        assert.ok(reads.length > 0);
    });
}
