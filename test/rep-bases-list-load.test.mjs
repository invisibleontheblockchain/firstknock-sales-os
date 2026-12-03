import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { isValidRoutePoint, calculateRouteDistanceMiles } from '../base44/shared/routeBounds.js';

// The Bases tab used to re-read every TeamMember and then its User one at a
// time: two serial reads per rep. It now reuses the member rows it already
// read and reads the reps' User records in parallel, with the same checks.

const base = { address: '1 Base St, Tampa, FL', lat: 27.95, lng: -82.46 };

function listHandler({ repCount = 30, userDelayMs = 15 } = {}) {
    const users = { manager: { id: 'manager', app_role: 'manager', full_name: 'Manager', home_base: base } };
    const members = [];
    for (let i = 0; i < repCount; i += 1) {
        users[`rep${i}`] = { id: `rep${i}`, team_manager_id: 'manager', email: `rep${i}@example.com`, home_base: base, home_base_auto_assign: i % 2 === 0 };
        members.push({ id: `member${i}`, user_id: `rep${i}`, manager_id: 'manager', email: `rep${i}@example.com`, status: 'active' });
    }
    // Rows that must stay unconfigurable: not yet joined, joined another team, email changed.
    members.push({ id: 'pending', user_id: null, manager_id: 'manager', email: 'pending@example.com', status: 'active' });
    users.moved = { id: 'moved', team_manager_id: 'other', email: 'moved@example.com', home_base: base };
    members.push({ id: 'movedMember', user_id: 'moved', manager_id: 'manager', email: 'moved@example.com', status: 'active' });
    users.renamed = { id: 'renamed', team_manager_id: 'manager', email: 'new@example.com', home_base: base };
    members.push({ id: 'renamedMember', user_id: 'renamed', manager_id: 'manager', email: 'old@example.com', status: 'active' });
    members.push({ id: 'inactive', user_id: 'rep0', manager_id: 'manager', email: 'rep0@example.com', status: 'inactive' });

    const counts = { memberGets: 0, userGets: 0, inFlight: 0, maxInFlight: 0 };
    const service = { entities: {
        User: { get: async (id) => {
            counts.userGets += 1;
            counts.inFlight += 1;
            counts.maxInFlight = Math.max(counts.maxInFlight, counts.inFlight);
            await new Promise((resolve) => setTimeout(resolve, userDelayMs));
            counts.inFlight -= 1;
            return users[id] || null;
        } },
        TeamMember: {
            get: async (id) => { counts.memberGets += 1; return members.find((member) => member.id === id) || null; },
            filter: async (query, sort, limit = 50, skip = 0) => members.filter((member) => member.manager_id === query.manager_id).slice(skip, skip + limit),
        },
    } };
    const client = { auth: { me: async () => users.manager }, asServiceRole: service };
    const source = ts.transpileModule(readFileSync(new URL('../base44/functions/manageRepAnchors/entry.ts', import.meta.url), 'utf8'),
        { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText.replace(/^import .*;\s*$/gm, '');
    let handler;
    vm.runInNewContext(source, { createClientFromRequest: () => client, isValidRoutePoint, calculateRouteDistanceMiles,
        resolveTeamLeadAccess: async () => null, optimizeAnchoredStreetRoute: () => null, enqueueRouteOptimizationJob: async () => null,
        console: { error() {}, warn() {} }, Request, Response, Deno: { serve: (fn) => { handler = fn; } } });
    return {
        counts,
        list: async () => {
            const response = await handler(new Request('https://app.example.test', { method: 'POST', body: JSON.stringify({ action: 'list' }) }));
            return { status: response.status, data: await response.json() };
        },
    };
}

test('Bases list reads rep accounts in parallel and never re-reads member rows', async () => {
    const { counts, list } = listHandler();
    const result = await list();
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(counts.memberGets, 0);
    // The handler's own saved-account read (which also gives the manager's base), then each joined rep once.
    assert.equal(counts.userGets, 1 + 30 + 2);
    assert.ok(counts.maxInFlight > 1, 'rep accounts are read in parallel');
    assert.ok(counts.maxInFlight <= 9, 'with a bounded number in flight');
});

test('Bases list keeps its order and only verified reps are configurable', async () => {
    const { list } = listHandler({ repCount: 3, userDelayMs: 0 });
    const { data } = await list();
    assert.deepEqual(data.bases.map((row) => row.member_id),
        ['manager', 'member0', 'member1', 'member2', 'pending', 'movedMember', 'renamedMember']);
    const byId = Object.fromEntries(data.bases.map((row) => [row.member_id, row]));
    for (const id of ['manager', 'member0', 'member1', 'member2']) {
        assert.equal(byId[id].configurable, true);
        assert.equal(byId[id].home_base.address, base.address);
    }
    assert.equal(byId.member0.auto_assign, true);
    assert.equal(byId.member1.auto_assign, false);
    for (const id of ['pending', 'movedMember', 'renamedMember']) {
        assert.deepEqual({ ...byId[id] }, { member_id: id, home_base: null, auto_assign: true, configurable: false });
    }
});
