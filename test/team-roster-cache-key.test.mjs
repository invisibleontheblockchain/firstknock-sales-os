import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { QueryClient } from '@tanstack/react-query';
import { teamRosterQueryKey, teamRosterQueryOptions } from '../src/lib/teamRosterQuery.js';

test('AdminTeam roster query key does not collide with Home teamMembers array cache for managers', async () => {
  const manager = { id: 'mgr-1', app_role: 'manager', full_name: 'Kevin', email: 'kevin@example.com' };
  const client = new QueryClient();
  // Home.jsx stores a raw TeamMember[] array at ['teamMembers', user.id, teamWorkspaceId].
  const homeKey = ['teamMembers', manager.id, manager.id];
  client.setQueryData(homeKey, [{ id: 'tm-1', name: 'Rep One' }]);

  let invokeCalls = 0;
  const rosterOptions = teamRosterQueryOptions(manager, {
    invoke: async (name) => {
      invokeCalls += 1;
      assert.equal(name, 'getTeamRoster');
      return {
        data: {
          success: true,
          manager_id: manager.id,
          manager: { id: manager.id, name: 'Kevin', role: 'manager' },
          members: [{ id: 'tm-1', name: 'Rep One', manager_id: manager.id, role: 'rep', status: 'active' }],
        },
      };
    },
    read: (fn) => fn(),
  });

  assert.notDeepEqual(rosterOptions.queryKey, homeKey);
  assert.deepEqual(rosterOptions.queryKey, teamRosterQueryKey(manager.id, manager.id));

  // AdminTeam fetches the verified server roster instead of reusing Home's raw array.
  const roster = await client.fetchQuery(rosterOptions);
  assert.equal(invokeCalls, 1);
  assert.equal(roster.members.length, 1);
  // Home's array cache stays untouched (never overwritten with a roster object).
  assert.ok(Array.isArray(client.getQueryData(homeKey)));

  // Prefix invalidation still invalidates BOTH Home and AdminTeam caches.
  await client.invalidateQueries({ queryKey: ['teamMembers'] });
  assert.equal(client.getQueryState(homeKey)?.isInvalidated, true);
  assert.equal(client.getQueryState(rosterOptions.queryKey)?.isInvalidated, true);
  client.clear();
});

test('AdminTeam uses dedicated roster query options and Layout/startupPrefetch warm Team roster', () => {
  const adminTeam = fs.readFileSync(new URL('../src/pages/AdminTeam.jsx', import.meta.url), 'utf8');
  assert.match(adminTeam, /teamRosterQueryOptions\(user,/);
  assert.match(adminTeam, /Array\.isArray\(teamRoster\?\.members\)/);

  const layout = fs.readFileSync(new URL('../src/Layout.jsx', import.meta.url), 'utf8');
  assert.match(layout, /teamRosterQueryOptions\(user,/);
  assert.match(layout, /onWarm=\{warmTeamRoster\}/);

  const prefetch = fs.readFileSync(new URL('../src/lib/startupPrefetch.js', import.meta.url), 'utf8');
  assert.match(prefetch, /if \(page === 'AdminTeam'\)/);
  assert.match(prefetch, /teamRosterQueryOptions\(user,/);
});
