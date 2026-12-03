import { useQuery } from '@tanstack/react-query';
import { base44 } from '@/api/base44Client';
import { getManagerIdForAccount, isManagerAccount, isRepAccount } from '@/lib/roles';
import { leaderboardDayKey } from './teamLeaderboardDay.js';

export function useTeamLeaderboard(user, period = 'today', { refetchInterval = 60_000 } = {}) {
    const managerId = getManagerIdForAccount(user);
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    return useQuery({
        queryKey: ['teamLeaderboard', managerId, user?.id, period, timeZone, leaderboardDayKey(new Date(), timeZone)],
        queryFn: async () => {
            const response = await base44.functions.invoke('getTeamLeaderboard', { period, time_zone: timeZone });
            if (!response.data?.success || response.data.manager_id !== managerId) throw new Error('Unable to verify team leaderboard.');
            return response.data.rows;
        },
        enabled: !!managerId && (isManagerAccount(user) || isRepAccount(user)),
        // A result under a minute old is reused when the Team tab or dashboard
        // mounts again; the minute poll keeps it current.
        staleTime: Math.min(60_000, refetchInterval),
        refetchInterval,
    });
}

