import { getManagerIdForAccount } from './roles.js';
import { withReadDeadline } from './readRequest.js';

// AdminTeam reads the verified server roster object ({ success, manager_id,
// manager, members }) while Home caches the raw TeamMember[] array under
// ['teamMembers', user.id, teamWorkspaceId]. For managers user.id === managerId,
// so sharing ['teamMembers', managerId, user.id] made AdminTeam read Home's
// array (whose .members is undefined) and skip getTeamRoster for the entire
// 2-minute staleTime — leaving the Roster tab blank. Keeping 'teamMembers' as
// the leading segment preserves every prefix invalidation across the app while
// keeping the two cache shapes disjoint.
export function teamRosterQueryKey(managerId, userId) {
  return ['teamMembers', 'roster', managerId, userId];
}

export function teamRosterQueryOptions(user, { invoke, read = withReadDeadline } = {}) {
  const managerId = getManagerIdForAccount(user);
  return {
    queryKey: teamRosterQueryKey(managerId, user?.id),
    queryFn: async () => {
      const res = await read(() => invoke('getTeamRoster', {}));
      if (!res?.data?.success || res.data.manager_id !== managerId) {
        throw new Error('Unable to verify the team roster.');
      }
      return res.data;
    },
    enabled: !!managerId,
    staleTime: 1000 * 60 * 2,
  };
}
