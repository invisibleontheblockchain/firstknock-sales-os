import { useQuery } from '@tanstack/react-query';
import { base44 } from '@/api/base44Client';
import { getManagerIdForAccount } from '@/lib/roles';
import { WORKSPACE_FEATURE, workspaceHasFeature } from '../../base44/shared/workspaceFeatures';
import { outcomeLabel, outcomeOptions, outcomeShortLabel } from '@/components/logic/outcomeStatus';

export { WORKSPACE_FEATURE };

// The workspace an account belongs to is its manager's: a rep's team_manager_id,
// or the manager's own id.
export function accountHasFeature(user, feature) {
    if (!user) return false;
    return workspaceHasFeature(getManagerIdForAccount(user), feature);
}

// Reads the signed-in account from the shared ['user'] query every page already
// keeps, so asking for a feature never costs another request once it is loaded.
export function useWorkspaceUser() {
    const { data: user } = useQuery({
        queryKey: ['user'],
        queryFn: () => base44.auth.me(),
        staleTime: 60_000,
        retry: false,
    });
    return user || null;
}

export function useWorkspaceFeature(feature) {
    return accountHasFeature(useWorkspaceUser(), feature);
}

// How this workspace names its outcomes. An appointment-setting team books
// appointments, so the outcome stored as SOLD reads "Set" everywhere it shows.
export function outcomeVocabulary(appointmentSetting = false) {
    const vocabulary = { appointmentSetting };
    return {
        appointmentSetting,
        options: outcomeOptions(vocabulary),
        label: (status) => outcomeLabel(status, vocabulary),
        shortLabel: (status) => outcomeShortLabel(status, vocabulary),
        // Plural noun for SOLD counts: "3 sets", "Sets".
        wins: appointmentSetting ? 'Sets' : 'Sales',
        win: appointmentSetting ? 'Set' : 'Sale',
    };
}

export function useOutcomeVocabulary() {
    return outcomeVocabulary(useWorkspaceFeature(WORKSPACE_FEATURE.APPOINTMENT_SETTING));
}
