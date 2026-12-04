import React, { useState, useMemo, useEffect, useRef } from 'react';
import { base44 } from '@/api/base44Client';
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useNavigate } from 'react-router-dom';
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Users, UserPlus, Map, CheckCircle2, AlertCircle, X, Key, Sparkles, TrendingUp, DollarSign, Home, Shield, Lock, Search, Loader2 } from 'lucide-react';
import { createPageUrl } from '../utils';
import { toast } from "sonner";
import TeamMemberCard from "@/components/team/TeamMemberCard";
import RouteAssignmentDialog from '@/components/routes/RouteAssignmentDialog';
import { buildRepRouteScope, collectKnockRoutes, fetchKnockRouteGroups } from '@/components/rep/repRouteCollection';
import DrivingTab from "@/components/team/DrivingTab";
import RepBasesTab from "@/components/team/RepBasesTab";
import CreateTeamDialog from "@/components/team/CreateTeamDialog";
import RepPerformanceDetail from "@/components/team/RepPerformanceDetail";
import TeamLeaderboard from '@/components/team/TeamLeaderboard';
import TeamAnalyticsSummary from '@/components/analytics/team/TeamAnalyticsSummary';
import TeamActivityTrend from '@/components/analytics/team/TeamActivityTrend';
import TeamOutcomeBreakdown from '@/components/analytics/team/TeamOutcomeBreakdown';
import UserActivityHeatmap from '@/components/analytics/team/UserActivityHeatmap';
import TeamDayBreakdown from '@/components/analytics/team/TeamDayBreakdown';
import TeamTvLeaderboard from '@/components/team/TeamTvLeaderboard';
import TeamReportsTab from '@/components/team/TeamReportsTab';
import { WORKSPACE_FEATURE, accountHasFeature } from '@/lib/workspaceFeatures';
import { getManagerIdForAccount, hasUnlimitedTeamAccess, isManagerAccount, isOwnerAccount, isRepAccount } from '@/lib/roles';
import { withReadDeadline } from '@/lib/readRequest';
import { subscribeToTeamUpdates, TEAM_ROUTE_FIELDS } from '@/lib/teamQueryLoading';
import { buildTeamRoster, getRepSeatCount } from '@/lib/teamRoster';
import { teamRosterQueryOptions } from '@/lib/teamRosterQuery';
import ActiveRepLocations from '@/components/team/ActiveRepLocations';
import TimeClockTab from '@/components/team/TimeClockTab';
import { noteServerRouteOptimization } from '@/lib/serverRouteOptimizationJobs';


const BRAND = {
    voidBlack: '#0A0A0A',
    gold: '#FFD700',
    charcoal: '#1F1F1F',
    offWhite: '#E5E5E5'
};

function assignmentWithoutRouteBounds(route, assignment) {
    return {
        ...assignment,
        start_location: null,
        end_location: null,
        route_origin_mode: 'none',
        metadata: {
            ...(route?.metadata || {}),
            route_bounds: { enabled: false, cleared_reason: 'assignee_changed' }
        }
    };
}

// The team route list leaves out metadata (saved road paths made it ~4 MB for
// 42 routes). Clearing bounds rewrites metadata, so read this one route's
// current metadata first, and never write metadata that was not read.
async function updateRouteWithoutBounds(routeId, assignment) {
    const rows = await base44.entities.SavedRoute.filter({ id: routeId }, '-created_date', 1, 0, ['id', 'metadata']);
    const current = Array.isArray(rows) ? rows[0] : rows?.items?.[0];
    if (!current?.id) throw new Error('This route could not be re-read, so its assignment was left unchanged.');
    return base44.entities.SavedRoute.update(routeId, assignmentWithoutRouteBounds(current, assignment));
}

// One shared empty roster while it loads. A fresh [] each render made a new
// route scope each render, which re-subscribed to live updates every time.
const EMPTY_MEMBERS = [];

function TeamDataState({ failed, onRetry, label = 'team performance' }) {
    return (
        <div role={failed ? 'alert' : 'status'} className="rounded-xl border border-white/10 bg-[#111] px-4 py-5 text-center text-sm text-gray-400">
            {failed ? (
                <>
                    <p>Could not load {label}. Totals are unavailable.</p>
                    <Button type="button" onClick={onRetry} variant="outline" className="mt-3">Try again</Button>
                </>
            ) : (
                <div className="flex items-center justify-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />Loading {label}...</div>
            )}
        </div>
    );
}

export default function AdminTeam() {
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const [isAddRepOpen, setIsAddRepOpen] = useState(false);
    const [routeSearch, setRouteSearch] = useState('');
    const [pendingAssignment, setPendingAssignment] = useState(null);
    const [newRep, setNewRep] = useState({ name: '', email: '', phone: '', role: 'rep' });
    const [newCode, setNewCode] = useState({ code: '', role: 'manager', label: '' });
    const [selectedRep, setSelectedRep] = useState(null); 
    const [activeTab, setActiveTab] = useState("analytics");
    const [createdCode, setCreatedCode] = useState(null); // For popup
    const [activeTeamCode, setActiveTeamCode] = useState('all'); // 'all' or specific code
    const [editingZips, setEditingZips] = useState(null); // { memberId, zips: string }
    const [isJoinTeamOpen, setIsJoinTeamOpen] = useState(false);
    const [joinTeamCode, setJoinTeamCode] = useState('');
    const [isJoiningTeam, setIsJoiningTeam] = useState(false);
    const [isOpeningSeatBilling, setIsOpeningSeatBilling] = useState(false);
    const [isSeatDialogOpen, setIsSeatDialogOpen] = useState(false);
    const [seatsToAdd, setSeatsToAdd] = useState(1);
    const [isCreateTeamOpen, setIsCreateTeamOpen] = useState(false);
    const [newTeamName, setNewTeamName] = useState('');
    const [isRoleSwitchOpen, setIsRoleSwitchOpen] = useState(false);
    // ?tv=1 opens straight into the TV leaderboard, so a TV browser can keep it bookmarked.
    const [showTv, setShowTv] = useState(() => new URLSearchParams(window.location.search).get('tv') === '1');

    // --- Queries ---
    const { data: user, isLoading: userLoading } = useQuery({
        queryKey: ['user'],
        queryFn: () => withReadDeadline(() => base44.auth.me()),
        staleTime: 1000 * 60 * 5
    });

    const isRepView = isRepAccount(user);
    const canManageTeam = isManagerAccount(user);
    const hasOwnerAccess = hasUnlimitedTeamAccess(user);
    const managerId = getManagerIdForAccount(user);
    const showDayBreakdown = canManageTeam && accountHasFeature(user, WORKSPACE_FEATURE.DAILY_BREAKDOWN);
    const canShowTv = canManageTeam && accountHasFeature(user, WORKSPACE_FEATURE.TV_LEADERBOARD);
    const showReports = canManageTeam && accountHasFeature(user, WORKSPACE_FEATURE.TEAM_REPORTS);

    useEffect(() => {
        if (isRepView && (activeTab === 'logistics' || activeTab === 'access' || activeTab === 'bases' || activeTab === 'locations' || activeTab === 'reports')) {
            setActiveTab('analytics');
        }
    }, [isRepView, activeTab]);

    const {
        data: teamRoster,
        error: teamLoadError,
        isError: teamLoadFailed,
        isLoading: teamLoading,
        refetch: refetchTeamMembers,
    } = useQuery({
        ...teamRosterQueryOptions(user, {
            invoke: (...args) => base44.functions.invoke(...args),
            read: withReadDeadline,
        }),
        refetchOnWindowFocus: true,
    });

    const teamMembers = Array.isArray(teamRoster?.members) ? teamRoster.members : EMPTY_MEMBERS;
    const repSeatCount = getRepSeatCount(teamMembers);
    // Managers already read their entire workspace via manager_id (matching
    // Home's buildRepRouteScope(user)). Keeping their scope independent of
    // teamMembers avoids a second route download when a manager also has their
    // own TeamMember row and the roster resolves.
    const routeScope = useMemo(
        () => buildRepRouteScope(user, canManageTeam ? EMPTY_MEMBERS : teamMembers),
        [user, canManageTeam, teamMembers]
    );

    const needsRouteInventory = ['analytics', 'roster', 'logistics'].includes(activeTab);
    const savedRoutesCacheKey = useMemo(() => [
        'savedRoutes',
        routeScope.userId,
        routeScope.managerId,
        routeScope.managerAccount ? 'manager' : 'rep',
        routeScope.userEmail,
    ], [routeScope]);
    const cachedSavedRoutesState = canManageTeam ? queryClient.getQueryState(savedRoutesCacheKey) : null;
    const cachedSavedRoutesInitial = useMemo(() => {
        if (!canManageTeam || !cachedSavedRoutesState?.data) return undefined;
        const raw = cachedSavedRoutesState.data;
        const items = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : null);
        if (!items) return undefined;
        return items.filter((route) => route.status !== 'ARCHIVED');
    }, [canManageTeam, cachedSavedRoutesState?.data]);
    const { data: routes = [], isSuccess: routesReady, isError: routesFailed, refetch: refetchRoutes } = useQuery({
        queryKey: ['allRoutes', managerId, user?.id, routeScope.assigneeIds.join(',')],
        staleTime: 1000 * 60 * 2,
        refetchOnWindowFocus: true,
        initialData: cachedSavedRoutesInitial,
        initialDataUpdatedAt: cachedSavedRoutesInitial ? cachedSavedRoutesState?.dataUpdatedAt : undefined,
        queryFn: async () => {
            if (!managerId) return [];
            const groups = await fetchKnockRouteGroups((filter, limit, skip, fields) => withReadDeadline(() => (
                base44.entities.SavedRoute.filter(filter, '-created_date', limit, skip, fields || TEAM_ROUTE_FIELDS)
            )), routeScope);
            const rows = collectKnockRoutes(groups, routeScope);
            return rows.filter((route) => route.status !== 'ARCHIVED');
        },
        // Managers already know their route scope from user.id, so route
        // inventory starts immediately alongside getTeamRoster instead of
        // waiting in a waterfall.
        enabled: !!managerId && (canManageTeam || !!teamRoster) && needsRouteInventory,
    });

    const { data: inviteCodes = [] } = useQuery({
        queryKey: ['inviteCodes', managerId],
        queryFn: async () => {
            if (!managerId || !canManageTeam) return [];
            const res = await withReadDeadline(() => base44.entities.InviteCode.filter({ linked_user_id: managerId }, '-created_date', 50));
            return Array.isArray(res) ? res : (res?.items || []);
        },
        enabled: !!managerId && canManageTeam
    });

    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const { data: teamMetrics, isSuccess: performanceReady, isLoading: metricsLoading,
        isError: performanceFailed, refetch: refetchPerformance } = useQuery({
        queryKey: ['teamMetrics', managerId, user?.id, activeTeamCode, timeZone],
        // These are all-time totals: a minute-old result is fine, and the poll
        // below keeps them current. Live door events refresh the leaderboard only.
        staleTime: 60_000,
        refetchInterval: 60_000,
        queryFn: async () => {
            const response = await withReadDeadline(() => base44.functions.invoke('getTeamMetrics', {
                active_team_code: activeTeamCode, time_zone: timeZone,
            }), 30_000);
            if (!response.data?.success || response.data.manager_id !== managerId) throw new Error('Unable to verify company activity.');
            return response.data;
        },
        // getTeamMetrics resolves the roster itself, so it does not wait for
        // getTeamRoster to finish first.
        enabled: !!managerId && !!user?.id,
        refetchOnWindowFocus: true,
    });
    useEffect(() => { setSelectedRep(null); }, [activeTeamCode]);
    const currentTeamRows = useRef({ routes, logs: [] });
    currentTeamRows.current = { routes, logs: [] };
    useEffect(() => {
        if (!managerId) return undefined;
        return subscribeToTeamUpdates({
            entities: base44.entities,
            managerId,
            routeScope,
            getRoutes: () => currentTeamRows.current.routes,
            getLogs: () => currentTeamRows.current.logs,
            // cancelRefetch: false lets a refresh already running finish; restarting
            // it on every event meant a slow refresh could never land.
            onRoutesChanged: () => queryClient.invalidateQueries({ queryKey: ['allRoutes', managerId] }, { cancelRefetch: false }),
            // With reps knocking, door events arrive every few seconds. They used to
            // re-run the all-time metrics every 15 s; those now follow their own
            // one-minute poll, and only the leaderboard refreshes live.
            onLogsChanged: () => queryClient.invalidateQueries({ queryKey: ['teamLeaderboard', managerId] }, { cancelRefetch: false }),
        });
    }, [managerId, queryClient, routeScope]);

    // --- Mutations ---
    const createRepMutation = useMutation({
        mutationFn: (data) => base44.entities.TeamMember.create({ ...data, status: 'active', color: '#FFD700' }),
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ['teamMembers'] });
            setIsAddRepOpen(false);
            setNewRep({ name: '', email: '', phone: '', role: 'rep' });
            toast.success("Team member added successfully");
        }
    });

    const assignRouteMutation = useMutation({
        mutationFn: async ({ routeId, memberId }) => (await base44.functions.invoke('manageRepAnchors', {
            action: 'assign', route_id: routeId, member_id: memberId,
        })).data,
        onSuccess: (data) => {
            noteServerRouteOptimization(data);
            queryClient.invalidateQueries({ queryKey: ['allRoutes'] });
            queryClient.invalidateQueries({ queryKey: ['savedRoutes'] });
            queryClient.invalidateQueries({ queryKey: ['myRoutes'] });
            queryClient.invalidateQueries({ queryKey: ['routeAnchor'] });
            toast.success("Route assigned");
            if (data.notice) toast.info(data.notice);
        },
        onError: error => toast.error(error.response?.data?.error || 'Could not assign this route.'),
    });

    const updateMemberZipsMutation = useMutation({
        mutationFn: ({ memberId, zips }) => 
            base44.entities.TeamMember.update(memberId, {
                assigned_zip_codes: zips
            }),
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ['teamMembers'] });
            setEditingZips(null);
            toast.success("Territory updated");
        }
    });

    const unassignAllRoutesMutation = useMutation({
        mutationFn: async (memberId) => {
            // Find all active routes for this member
            const memberRoutes = routes.filter(r => r.assigned_to === memberId && (r.status === 'ACTIVE' || r.status === 'IN_PROGRESS'));
            
            if (memberRoutes.length === 0) return;

            // Update each route to remove assignment
            const promises = memberRoutes.map(route => updateRouteWithoutBounds(route.id, {
                assigned_to: null,
                assigned_to_name: null,
                status: 'PENDING'
            }));
            
            await Promise.all(promises);
        },
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ['allRoutes'] });
            toast.success("All routes unassigned successfully");
        }
    });

    const createCodeMutation = useMutation({
        mutationFn: (data) => base44.entities.InviteCode.create({ ...data, linked_user_id: user.id, max_uses: data.max_uses ?? 0 }),
        onSuccess: (data) => {
            queryClient.invalidateQueries({ queryKey: ['inviteCodes'] });
            setNewCode({ code: '', role: 'rep', label: '' });
            setNewTeamName('');
            setIsCreateTeamOpen(false);
            setCreatedCode(data); // Trigger popup
            toast.success("Team created successfully!");
        },
        onError: (error) => {
            console.error("Failed to create code:", error);
            toast.error("Failed to create code. It might already exist.");
        }
    });

    const deleteCodeMutation = useMutation({
        mutationFn: (id) => base44.entities.InviteCode.delete(id),
        onSuccess: () => queryClient.invalidateQueries({ queryKey: ['inviteCodes'] })
    });

    // Team Lead keeps a rep on this team (their work stays in this workspace)
    // and lets them see the team map and results and build, edit and assign
    // routes. The old "switch to manager" moved a rep into a separate company
    // workspace, which is never what a manager means by promoting a rep.
    const setTeamLeadMutation = useMutation({
        mutationFn: async ({ member, enable }) => base44.functions.invoke('setTeamLead', { team_member_id: member.id, team_lead: enable }),
        onSuccess: (_response, { member, enable }) => {
            queryClient.invalidateQueries({ queryKey: ['teamMembers'] });
            toast.success(enable ? `${member.name} is now a Team Lead.` : `${member.name} is no longer a Team Lead.`);
        },
        onError: (error) => {
            toast.error(error?.response?.data?.error || error?.message || "Failed to change Team Lead access");
        }
    });

    const deleteRepMutation = useMutation({
        mutationFn: async (member) => {
            // 1. Unassign all routes from this rep
            const memberRoutes = routes.filter(r => r.assigned_to === member.id);
            if (memberRoutes.length > 0) {
                await Promise.all(memberRoutes.map(r =>
                    updateRouteWithoutBounds(r.id, { assigned_to: null, assigned_to_name: null, status: 'PENDING' })
                ));
            }
            // 2. A Team Lead loses that access with their seat. The server already
            // ignores a grant whose roster row is gone; this also takes their app
            // out of the Team Lead view. It must not block the removal itself.
            if (member.team_lead === true) {
                await base44.functions.invoke('setTeamLead', { team_member_id: member.id, team_lead: false })
                    .catch((error) => console.warn('Could not turn off Team Lead before removing this rep', error));
            }
            // 3. Delete the TeamMember record
            await base44.entities.TeamMember.delete(member.id);
        },
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ['teamMembers'] });
            queryClient.invalidateQueries({ queryKey: ['allRoutes'] });
            toast.success("Team member removed");
        },
        onError: (e) => {
            console.error(e);
            toast.error("Failed to remove team member");
        }
    });

    // Backup Handler
    const handleBackup = async () => {
        try {
            toast.info("Preparing backup...");
            const response = await base44.functions.invoke('backupData');
            const blob = new Blob([JSON.stringify(response.data, null, 2)], { type: 'application/json' });
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `firstknock_backup_${new Date().toISOString().slice(0, 10)}.json`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            window.URL.revokeObjectURL(url);
            toast.success("Backup downloaded successfully");
        } catch (e) {
            console.error(e);
            toast.error("Backup failed: " + e.message);
        }
    };

    // --- Derived State ---
    
    // Filter Team Members by Active Code
    const filteredTeamMembers = useMemo(
        () => buildTeamRoster(teamMembers, teamRoster?.manager, user?.id, activeTeamCode),
        [teamMembers, teamRoster?.manager, user?.id, activeTeamCode]
    );

    const routesByRep = useMemo(() => {
        const grouped = { unassigned: [] };
        // Initialize for filtered members only
        filteredTeamMembers.forEach(m => grouped[m.id] = []);
        
        routes.forEach(r => {
            if (r.assigned_to) {
                // Only include if assigned rep is in current view
                if (grouped[r.assigned_to]) {
                    grouped[r.assigned_to].push(r);
                }
            } else {
                // Show unassigned routes regardless of team filter? 
                // Or maybe filter unassigned? For now show all unassigned.
                grouped.unassigned.push(r);
            }
        });
        return grouped;
    }, [routes, filteredTeamMembers]);

    const activityMembers = useMemo(() => activeTeamCode === 'all' ? filteredTeamMembers
        : filteredTeamMembers.filter(member => !member.isManagerSelf && !member.isTeamManager), [filteredTeamMembers, activeTeamCode]);
    const performanceByMemberId = useMemo(() => new globalThis.Map(
        (teamMetrics?.all_time?.rows || []).map(row => [row.id, row])
    ), [teamMetrics]);
    const teamTotals = teamMetrics?.all_time?.totals || { doorsKnocked: 0, talkedTo: 0, sales: 0 };
    const teamAverage = useMemo(() => {
        const activeReps = performanceByMemberId.size || 1;
        return {
            knocks: teamTotals.doorsKnocked / activeReps,
            sales: teamTotals.sales / activeReps,
            conversion: teamTotals.doorsKnocked > 0 ? teamTotals.sales / teamTotals.doorsKnocked * 100 : 0,
        };
    }, [teamTotals, performanceByMemberId]);

    const roleSwitchCandidates = filteredTeamMembers.filter(member => !member.isManagerSelf && !member.isTeamManager && member.role !== 'manager');

    const teamToolsUnlocked = canManageTeam
        ? (isOwnerAccount(user) || user?.subscription_status === 'active' || user?.subscription_status === 'trialing')
        : !!managerId;
    const paidSeatLimit = hasOwnerAccess ? Infinity : (isOwnerAccount(user) || user?.subscription_paid_confirmed === true ? (user?.total_seats || 1) : 0);
    const seatLimitLabel = hasOwnerAccess ? 'Unlimited' : paidSeatLimit;
    const normalizedSeatPlan = 'precision';
    const seatUnitPrice = 99;
    const maxSeatsToAdd = hasOwnerAccess ? Number.MAX_SAFE_INTEGER : 100;
    const seatsToAddSafe = Math.max(1, Math.min(maxSeatsToAdd, Math.floor(Number(seatsToAdd) || 1)));
    const hasExistingStripeSubscription = !!user?.subscription_id && !!user?.stripe_customer_id;
    const currentSeatCount = hasOwnerAccess ? (user?.total_seats || 0) : (hasExistingStripeSubscription ? (user?.total_seats || 1) : 0);
    const targetSeatCount = currentSeatCount + seatsToAddSafe;
    const addedSeatMonthlyTotal = hasOwnerAccess ? 0 : seatsToAddSafe * seatUnitPrice;

    const handleJoinTeam = async () => {
        const code = joinTeamCode.trim().toUpperCase();
        if (!code) {
            toast.error("Enter your team code first.");
            return;
        }
        setIsJoiningTeam(true);
        try {
            const res = await base44.functions.invoke('redeemInviteCode', { code });
            if (!res.data?.success) {
                toast.error("Invalid or expired team code");
                return;
            }
            queryClient.invalidateQueries({ queryKey: ['user'] });
            toast.success("Joined team successfully.");
            setIsJoinTeamOpen(false);
            setJoinTeamCode('');
            navigate(res.data.role === 'manager' ? createPageUrl('Home') : createPageUrl('RepHome'));
        } catch (error) {
            const msg = error?.response?.data?.error || error?.message || "Failed to join team";
            toast.error(msg);
        } finally {
            setIsJoiningTeam(false);
        }
    };

    const handleAddSeat = () => {
        setSeatsToAdd(1);
        setIsSeatDialogOpen(true);
    };

    const handleCreateTeam = () => {
        const teamName = newTeamName.trim();
        if (!teamName) {
            toast.error("Enter a team name first.");
            return;
        }
        if (!teamToolsUnlocked) {
            navigate(createPageUrl('Billing'));
            return;
        }
        const randomCode = Math.floor(1000 + Math.random() * 9000).toString();
        createCodeMutation.mutate({ code: randomCode, max_uses: 0, role: 'rep', label: teamName });
    };

    const handleConfirmAddSeats = async () => {
        if (!hasOwnerAccess && window.self !== window.top) {
            toast.error("Open the app in a new tab to manage billing.");
            return;
        }
        setIsOpeningSeatBilling(true);
        try {
            if (hasOwnerAccess) {
                const res = await base44.functions.invoke('updateSubscriptionSeats', { quantity: targetSeatCount });
                if (res.data?.status !== 'owner_exempt' || !res.data?.success) {
                    throw new Error('Owner seat access could not be verified. Refresh your account and try again.');
                }
                await Promise.all([
                    queryClient.invalidateQueries({ queryKey: ['user'] }),
                    queryClient.invalidateQueries({ queryKey: ['inviteCodes'] })
                ]);
                toast.success('Seats added. Your team code supports unlimited reps.');
                setIsSeatDialogOpen(false);
                return;
            }
            const res = hasExistingStripeSubscription
                ? await base44.functions.invoke('updateSubscriptionSeats', {
                    quantity: targetSeatCount,
                    returnUrl: window.location.origin + createPageUrl('AdminTeam')
                })
                : await base44.functions.invoke('createCheckoutSession', {
                    planId: normalizedSeatPlan,
                    productName: 'FirstKnock Rep Seats',
                    quantity: seatsToAddSafe,
                    successUrl: window.location.origin + createPageUrl('AdminTeam'),
                    cancelUrl: window.location.origin + createPageUrl('AdminTeam')
                });
            const url = res?.data?.url || res?.data?.invoice_url || res?.url || res?.invoice_url;
            if (url) {
                window.location.href = url;
                return;
            }
            toast.success("Seat update sent to Stripe. Seats activate after payment clears.");
            setIsSeatDialogOpen(false);
            queryClient.invalidateQueries({ queryKey: ['user'] });
        } catch (error) {
            toast.error("Failed to update seats: " + (error?.response?.data?.error || error?.message || "Unknown error"));
        } finally {
            setIsOpeningSeatBilling(false);
        }
    };

    const handleAddRep = () => {
        if (!newRep.name || !newRep.email) {
            toast.error("Name and Email are required");
            return;
        }

        const normalizedEmail = newRep.email.trim().toLowerCase();

        if (!canManageTeam) {
            toast.error("Only the team creator can add reps.");
            return;
        }

        // Duplicate check — don't add if email matches manager or existing member
        if (normalizedEmail === user?.email?.toLowerCase()) {
            toast.error("That's your own email — you're already on the team as Manager.");
            return;
        }
        if (teamMembers.some(m => m.email?.toLowerCase() === normalizedEmail)) {
            toast.error("A team member with this email already exists.");
            return;
        }
        
        if (!teamToolsUnlocked) {
            toast.error("Team management requires an active plan.");
            navigate(createPageUrl('Billing'));
            return;
        }

        if (repSeatCount >= paidSeatLimit) {
             const message = `You have reached your paid seat limit (${paidSeatLimit}). Add a paid seat to add more users.`;
                
             toast.error(message);
             
             if(confirm(`${message} Add a paid seat now?`)) {
                 handleAddSeat();
             }
             return;
        }

        createRepMutation.mutate({
            ...newRep,
            email: normalizedEmail,
            manager_id: user.id
        });
    };

    const handleAssign = (routeId, memberId) => {
        if (!canManageTeam) {
            toast.error("Only the team creator can assign routes.");
            return;
        }
        if (!teamToolsUnlocked) {
            toast.error("Route assignment requires an active team plan.");
            navigate(createPageUrl('Billing'));
            return;
        }
        const member = teamMembers.find(m => m.id === memberId) || (memberId === user?.id ? teamRoster?.manager : null);
        const route = routes.find(r => r.id === routeId);
        if (!route || !member || route.assigned_to === memberId) return;
        setPendingAssignment({ routeId, memberId, routeName: route.name, memberName: member.name });
    };

    if (userLoading || teamLoading) {
        return <div className="p-10 text-center text-white">Loading Team Data...</div>;
    }

    if (teamLoadFailed && teamMembers.length === 0) {
        return (
            <div className="h-full overflow-y-auto bg-black p-4 text-white md:p-6">
                <div className="mx-auto flex min-h-[70vh] max-w-xl items-center justify-center">
                    <Card className="w-full border-red-400/20 bg-[#111] text-white">
                        <CardHeader className="text-center">
                            <AlertCircle className="mx-auto mb-2 h-7 w-7 text-red-300" />
                            <CardTitle>Team data is unavailable</CardTitle>
                            <CardDescription className="text-gray-400">
                                Team analytics could not verify the roster, so no one has been marked inactive.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="text-center">
                            <Button
                                type="button"
                                onClick={() => refetchTeamMembers()}
                                className="bg-white font-black text-black hover:bg-gray-200"
                            >
                                Retry
                            </Button>
                            {teamLoadError?.message && (
                                <p className="mt-3 text-xs text-gray-600">{teamLoadError.message}</p>
                            )}
                        </CardContent>
                    </Card>
                </div>
            </div>
        );
    }

    if (!teamToolsUnlocked) {
        return (
            <div className="h-full overflow-y-auto bg-black text-white p-4 md:p-6 pb-24">
                <div className="max-w-3xl mx-auto min-h-[70vh] flex items-center justify-center">
                    <Card className="bg-[#111] border-yellow-500/30 text-white shadow-[0_0_40px_rgba(255,215,0,0.08)]">
                        <CardHeader className="text-center space-y-3">
                            <div className="mx-auto w-14 h-14 rounded-2xl bg-yellow-500/10 border border-yellow-500/30 flex items-center justify-center">
                                <Lock className="w-7 h-7 text-yellow-500" />
                            </div>
                            <CardTitle className="text-2xl font-black">Team tools are a paid feature</CardTitle>
                            <CardDescription className="text-gray-400">
                                Add reps, assign routes, manage invite codes, and view team performance after starting a Canvas or Precision plan.
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="flex flex-col sm:flex-row justify-center gap-3 pb-6">
                            <Button onClick={() => navigate(createPageUrl('Billing'))} className="bg-yellow-500 text-black hover:bg-yellow-400 font-black">
                                View Plans
                            </Button>
                            <Dialog open={isJoinTeamOpen} onOpenChange={setIsJoinTeamOpen}>
                                <DialogTrigger asChild>
                                    <Button variant="outline" className="border-yellow-500/60 text-yellow-500 hover:bg-yellow-500/10 font-black">
                                        I'm a Rep
                                    </Button>
                                </DialogTrigger>
                                <DialogContent className="bg-[#111] border-gray-800 text-white sm:max-w-md">
                                    <DialogHeader>
                                        <DialogTitle>Join Your Team</DialogTitle>
                                    </DialogHeader>
                                    <div className="space-y-4 py-2">
                                        <p className="text-sm text-gray-400">Enter the team code your manager shared with you.</p>
                                        <Input
                                            value={joinTeamCode}
                                            onChange={(e) => setJoinTeamCode(e.target.value.toUpperCase())}
                                            placeholder="TEAM CODE"
                                            maxLength={8}
                                            className="bg-black border-gray-700 text-white text-center tracking-widest font-mono uppercase"
                                        />
                                        <Button onClick={handleJoinTeam} disabled={!joinTeamCode.trim() || isJoiningTeam} className="w-full bg-yellow-500 text-black hover:bg-yellow-400 font-black">
                                            {isJoiningTeam ? 'Joining...' : 'Join Team'}
                                        </Button>
                                    </div>
                                </DialogContent>
                            </Dialog>
                        </CardContent>
                    </Card>
                </div>
            </div>
        );
    }

    return (
        <div className="h-full overflow-y-auto bg-black text-white p-3 md:p-6 pb-24">
        <div className="max-w-7xl mx-auto space-y-4 md:space-y-8">
                
                {/* Header Section */}
                <div className="flex flex-col lg:flex-row justify-between items-start lg:items-center gap-3 lg:gap-4">
                    <div className="w-full lg:w-auto flex justify-between items-center gap-3">
                        <div className="flex flex-col min-w-0">
                            <h1 className="text-lg lg:text-3xl font-extrabold tracking-tight text-white flex items-center gap-2 lg:gap-3">
                            <Shield className="w-5 h-5 lg:w-8 lg:h-8 text-yellow-500 shrink-0" />
                            <span className="truncate">{canManageTeam ? 'Team Command Center' : 'Team'}</span>
                            </h1>
                            <p className="hidden lg:block text-gray-400 text-sm mt-1">
                                {canManageTeam
                                    ? 'See adoption, field activity, routes, and team performance.'
                                    : 'See your team and shared performance.'}
                            </p>
                        </div>
                        {/* Mobile + tablet Team Filter */}
                        <div className="lg:hidden shrink-0">
                            {inviteCodes.length > 0 && (
                                <Select value={activeTeamCode} onValueChange={setActiveTeamCode}>
                                    <SelectTrigger className="h-9 bg-black border-yellow-500/30 text-yellow-500 w-[124px] font-bold text-[11px]">
                                        <SelectValue placeholder="All Teams" />
                                    </SelectTrigger>
                                    <SelectContent className="bg-[#111] border-gray-800 text-white">
                                        <SelectItem value="all">All Teams</SelectItem>
                                        {inviteCodes.filter(c => c.linked_user_id === user?.id).map(code => (
                                            <SelectItem key={code.id} value={code.code}>
                                                Team {code.code}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            )}
                        </div>
                    </div>
                    
                    <div className="hidden lg:flex items-center gap-3">
                        {/* Desktop Team Code Filter Dropdown */}
                        {inviteCodes.length > 0 && (
                            <Select value={activeTeamCode} onValueChange={setActiveTeamCode}>
                                <SelectTrigger className="h-8 bg-black border-yellow-500/30 text-yellow-500 w-auto min-w-[140px] font-bold text-xs">
                                    <SelectValue placeholder="All Teams" />
                                </SelectTrigger>
                                <SelectContent className="bg-[#111] border-gray-800 text-white">
                                    <SelectItem value="all">All Teams</SelectItem>
                                    {inviteCodes.filter(c => c.linked_user_id === user?.id).map(code => (
                                        <SelectItem key={code.id} value={code.code}>
                                            Team {code.code} {code.label ? `(${code.label})` : ''}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        )}
                    </div>
                    {/* Team codes live under the Codes tab only, not in this header. */}
                    <div className={`${canManageTeam ? 'flex' : 'hidden'} w-full flex-wrap items-center gap-2 lg:w-auto lg:flex-nowrap`}>
                        <Dialog open={isRoleSwitchOpen} onOpenChange={setIsRoleSwitchOpen}>
                            <DialogTrigger asChild>
                                <Button
                                    variant="outline"
                                    className="h-10 flex-1 border-yellow-500/50 text-yellow-500 hover:bg-yellow-500/10 font-bold text-xs lg:h-9 lg:min-w-0 lg:flex-none lg:text-sm"
                                >
                                    <Shield className="w-4 h-4 mr-1.5" /> Team Leads
                                </Button>
                            </DialogTrigger>
                            <DialogContent className="bg-[#111] border-gray-800 text-white sm:max-w-md">
                                <DialogHeader>
                                    <DialogTitle>Team Leads</DialogTitle>
                                </DialogHeader>
                                <div className="space-y-4 py-2">
                                    <p className="text-sm text-gray-400">
                                        Team Leads see your team's map, routes and results, and can create, edit and assign routes.
                                        Billing, seats, your team code, Precision pulls and adding or removing people stay with you.
                                    </p>
                                    <div className="max-h-[50vh] space-y-2 overflow-y-auto pr-1">
                                        {roleSwitchCandidates.length === 0 && (
                                            <p className="text-sm text-gray-500">No reps on this team yet.</p>
                                        )}
                                        {roleSwitchCandidates.map(member => {
                                            const pending = setTeamLeadMutation.isPending && setTeamLeadMutation.variables?.member?.id === member.id;
                                            return (
                                                <label key={member.id} htmlFor={`team-lead-${member.id}`} className="flex items-center justify-between gap-3 rounded-lg border border-gray-800 bg-black/40 px-3 py-2.5">
                                                    <span className="min-w-0">
                                                        <span className="block truncate text-sm font-bold text-white">{member.name}</span>
                                                        <span className="block truncate text-xs text-gray-500">{member.email}</span>
                                                    </span>
                                                    {pending
                                                        ? <Loader2 className="h-4 w-4 animate-spin text-yellow-500" />
                                                        : <Switch
                                                            id={`team-lead-${member.id}`}
                                                            checked={member.team_lead === true}
                                                            disabled={setTeamLeadMutation.isPending || !member.user_id}
                                                            onCheckedChange={(enable) => setTeamLeadMutation.mutate({ member, enable })}
                                                        />}
                                                </label>
                                            );
                                        })}
                                    </div>
                                </div>
                            </DialogContent>
                        </Dialog>
                        {/* Code Created Success Dialog */}
                        <Dialog open={!!createdCode} onOpenChange={(open) => !open && setCreatedCode(null)}>
                            <DialogContent className="bg-[#111] border-gray-800 text-white sm:max-w-md">
                                <DialogHeader>
                                    <DialogTitle className="text-center text-2xl font-bold text-yellow-500 flex flex-col items-center gap-2">
                                        <CheckCircle2 className="w-12 h-12" />
                                        Team Created!
                                    </DialogTitle>
                                </DialogHeader>
                                <div className="py-6 text-center space-y-4">
                                    <p className="text-gray-400">{hasOwnerAccess ? 'Share this code with your reps to join immediately.' : 'Share this code after a paid rep seat is active.'}</p>
                                    <div className="bg-gray-900 border-2 border-dashed border-yellow-500/30 rounded-xl p-6 relative group cursor-pointer hover:bg-gray-800 transition-colors"
                                         onClick={() => {
                                             navigator.clipboard.writeText(createdCode?.code);
                                             toast.success("Copied to clipboard!");
                                         }}>
                                        <p className="text-sm text-gray-500 mb-1 uppercase font-bold tracking-widest">Team Code</p>
                                        <p className="text-5xl font-mono font-bold text-white tracking-widest">{createdCode?.code}</p>
                                        <div className="absolute inset-0 flex items-center justify-center bg-black/60 opacity-0 group-hover:opacity-100 transition-opacity rounded-xl">
                                            <span className="text-white font-bold">Click to Copy</span>
                                        </div>
                                    </div>
                                    <p className="text-sm text-gray-500">
                                        {hasOwnerAccess ? 'Owner access includes unlimited rep seats.' : 'This code unlocks only after a paid rep seat is confirmed.'}
                                    </p>
                                </div>
                                <div className="flex justify-center">
                                    <Button onClick={() => setCreatedCode(null)} className="w-full bg-yellow-500 text-black font-bold">
                                        Done
                                    </Button>
                                </div>
                            </DialogContent>
                        </Dialog>

                        <Button onClick={handleAddSeat} className="h-10 flex-1 bg-yellow-500 text-black font-bold hover:bg-yellow-400 text-xs lg:h-9 lg:w-auto lg:text-sm">
                            <UserPlus className="w-4 h-4 mr-1.5" /> Add Rep
                        </Button>
                    </div>
                </div>

                <Dialog open={isSeatDialogOpen} onOpenChange={setIsSeatDialogOpen}>
                    <DialogContent className="bg-[#111] border-gray-800 text-white sm:max-w-md">
                        <DialogHeader>
                            <DialogTitle>{hasOwnerAccess ? 'Add Rep Seats' : 'Add Paid Rep Seats'}</DialogTitle>
                        </DialogHeader>
                        <div className="space-y-5 py-2">
                            <p className="text-sm text-gray-400">{hasOwnerAccess ? 'Owner access includes unlimited reps. Add seats here and share your team code to let reps join immediately.' : 'How many rep seats do you want to add? Reps can use your team code after Stripe confirms payment.'}</p>
                            <div className="flex items-center justify-center gap-3">
                                <Button type="button" variant="outline" className="h-10 w-10 p-0" onClick={() => setSeatsToAdd(Math.max(1, seatsToAddSafe - 1))}>-</Button>
                                <Input
                                    type="number"
                                    min="1"
                                    max={maxSeatsToAdd}
                                    value={seatsToAdd}
                                    onChange={(e) => setSeatsToAdd(Math.max(1, Math.min(maxSeatsToAdd, Math.floor(Number(e.target.value) || 1))))}
                                    className="h-12 w-24 bg-black border-gray-700 text-white text-center text-xl font-black"
                                />
                                <Button type="button" variant="outline" className="h-10 w-10 p-0" onClick={() => setSeatsToAdd(Math.min(maxSeatsToAdd, seatsToAddSafe + 1))}>+</Button>
                            </div>
                            <div className="rounded-xl bg-black/50 border border-yellow-500/20 p-4 space-y-2">
                                <div className="flex justify-between text-sm">
                                    <span className="text-gray-400">Seats to add</span>
                                    <span className="font-bold text-white">{seatsToAddSafe}</span>
                                </div>
                                <div className="flex justify-between text-sm">
                                    <span className="text-gray-400">New seat total</span>
                                    <span className="font-bold text-white">{targetSeatCount}</span>
                                </div>
                                <div className="flex justify-between text-base border-t border-white/10 pt-2">
                                    <span className="text-gray-300">Added monthly cost</span>
                                    <span className="font-black text-yellow-500">${addedSeatMonthlyTotal}/mo</span>
                                </div>
                            </div>
                            <Button onClick={handleConfirmAddSeats} disabled={isOpeningSeatBilling} className="w-full bg-yellow-500 text-black hover:bg-yellow-400 font-black">
                                {isOpeningSeatBilling ? (hasOwnerAccess ? 'Adding Seats...' : 'Opening Stripe...') : `Confirm ${seatsToAddSafe} Seat${seatsToAddSafe === 1 ? '' : 's'}`}
                            </Button>
                        </div>
                    </DialogContent>
                </Dialog>

                {/* Streamlined Stats Bar */}
                <div className={`grid ${isRepView ? 'grid-cols-3' : 'grid-cols-4'} divide-x divide-gray-800 bg-[#111] border border-gray-800 rounded-lg md:rounded-xl overflow-hidden shadow-lg`}>
                    <div className="py-2 px-1 md:p-4 flex flex-col items-center justify-center">
                        <TrendingUp className="w-3 h-3 md:w-4 md:h-4 text-yellow-500 mb-0.5 md:mb-1" />
                        <span aria-label={!performanceReady ? 'Knock totals unavailable' : undefined} className="text-sm md:text-2xl font-extrabold text-white">{performanceReady ? teamTotals.doorsKnocked.toLocaleString() : performanceFailed ? '—' : '…'}</span>
                        <span className="text-[7px] md:text-[10px] font-bold text-gray-500 uppercase">All-time Knocks</span>
                    </div>
                    <div className="py-2 px-1 md:p-4 flex flex-col items-center justify-center">
                        <DollarSign className="w-3 h-3 md:w-4 md:h-4 text-green-500 mb-0.5 md:mb-1" />
                        <span aria-label={!performanceReady ? 'Sales totals unavailable' : undefined} className="text-sm md:text-2xl font-extrabold text-white">{performanceReady ? teamTotals.sales.toLocaleString() : performanceFailed ? '—' : '…'}</span>
                        <span className="text-[7px] md:text-[10px] font-bold text-gray-500 uppercase">All-time Sales</span>
                    </div>
                    {!isRepView && (
                    <div className="py-2 px-1 md:p-4 flex flex-col items-center justify-center cursor-pointer" onClick={() => navigate(createPageUrl('Billing'))}>
                        <Users className="w-3 h-3 md:w-4 md:h-4 text-blue-500 mb-0.5 md:mb-1" />
                        <div className="flex items-baseline gap-0.5">
                            <span className="text-sm md:text-2xl font-extrabold text-white">{repSeatCount}</span>
                            <span className="text-[8px] md:text-sm font-bold text-gray-500">/{seatLimitLabel}</span>
                        </div>
                        <span className="text-[7px] md:text-[10px] font-bold text-gray-500 uppercase">Seats</span>
                    </div>
                    )}
                    <div className="py-2 px-1 md:p-4 flex flex-col items-center justify-center">
                        <Map className="w-3 h-3 md:w-4 md:h-4 text-purple-500 mb-0.5 md:mb-1" />
                        <span aria-label={!routesReady ? 'Route totals unavailable' : undefined} className="text-sm md:text-2xl font-extrabold text-white">{routesReady ? routes.length : routesFailed ? '—' : '…'}</span>
                        <span className="text-[7px] md:text-[10px] font-bold text-gray-500 uppercase">Routes</span>
                    </div>
                </div>

                {/* Main Content Tabs */}
                <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-3 md:space-y-6">
                    <TabsList className="bg-[#111] border border-gray-800 p-0.5 md:p-1 h-9 md:h-12 w-full flex overflow-x-auto no-scrollbar justify-start">
                        <TabsTrigger value="analytics" className="flex-1 md:flex-none h-full px-2 md:px-6 data-[state=active]:bg-yellow-500 data-[state=active]:text-black font-bold text-[10px] md:text-xs uppercase tracking-wide">Analytics</TabsTrigger>
                        <TabsTrigger value="roster" className="flex-1 md:flex-none h-full px-2 md:px-6 data-[state=active]:bg-yellow-500 data-[state=active]:text-black font-bold text-[10px] md:text-xs uppercase tracking-wide">Roster</TabsTrigger>
                        {canManageTeam && <TabsTrigger value="bases" className="flex-1 md:flex-none h-full px-2 md:px-6 data-[state=active]:bg-yellow-500 data-[state=active]:text-black font-bold text-[10px] md:text-xs uppercase tracking-wide">Bases</TabsTrigger>}
                        <TabsTrigger value="logistics" className={`${canManageTeam ? 'flex' : 'hidden'} flex-1 md:flex-none h-full px-2 md:px-6 data-[state=active]:bg-yellow-500 data-[state=active]:text-black font-bold text-[10px] md:text-xs uppercase tracking-wide`}>Routes</TabsTrigger>
                        <TabsTrigger value="access" className={`${canManageTeam ? 'flex' : 'hidden'} flex-1 md:flex-none h-full px-2 md:px-6 data-[state=active]:bg-yellow-500 data-[state=active]:text-black font-bold text-[10px] md:text-xs uppercase tracking-wide`}>Codes</TabsTrigger>
                        <TabsTrigger value="driving" className="flex-1 md:flex-none h-full px-2 md:px-6 data-[state=active]:bg-yellow-500 data-[state=active]:text-black font-bold text-[10px] md:text-xs uppercase tracking-wide">Driving</TabsTrigger>
                        <TabsTrigger value="time-clock" className="flex-none h-full px-3 md:px-6 data-[state=active]:bg-yellow-500 data-[state=active]:text-black font-bold text-[10px] md:text-xs uppercase tracking-wide">Time Clock</TabsTrigger>
                        {canManageTeam && <TabsTrigger value="locations" className="flex-none h-full px-3 md:px-6 data-[state=active]:bg-yellow-500 data-[state=active]:text-black font-bold text-[10px] md:text-xs uppercase tracking-wide">Active Rep Locations</TabsTrigger>}
                        {showReports && <TabsTrigger value="reports" className="flex-none h-full px-3 md:px-6 data-[state=active]:bg-yellow-500 data-[state=active]:text-black font-bold text-[10px] md:text-xs uppercase tracking-wide">Reports</TabsTrigger>}
                    </TabsList>

                    {canManageTeam && <TabsContent value="bases" className="space-y-4">
                        <RepBasesTab members={filteredTeamMembers} managerId={managerId} />
                    </TabsContent>}
                    {showReports && <TabsContent value="reports">
                        <TeamReportsTab managerId={managerId} />
                    </TabsContent>}
                    {canManageTeam && <TabsContent value="locations">
                        <ActiveRepLocations managerId={managerId} activeTeamCode={activeTeamCode} />
                    </TabsContent>}

                    <TabsContent value="driving" className="space-y-3 md:space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
                        <DrivingTab members={filteredTeamMembers} currentUser={user} managerId={managerId} canManage={canManageTeam} allTeams={activeTeamCode === 'all'} teamLoading={teamLoading || teamLoadFailed} />
                    </TabsContent>
                    <TabsContent value="time-clock">
                        <TimeClockTab currentUser={user} managerId={managerId} canManage={canManageTeam} activeTeamCode={activeTeamCode} />
                    </TabsContent>

                    {/* ANALYTICS TAB */}
                    <TabsContent value="analytics" className="space-y-3 md:space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
                        <p className="text-right text-xs text-gray-400">{teamMetrics?.scope?.label || 'All-time team activity'}</p>
                        {/* The summary needs routes only for its active-route count, so it
                            does not wait for the route list. */}
                        {performanceReady ? (
                            <TeamAnalyticsSummary members={activityMembers} allTime={teamMetrics?.all_time} recent={teamMetrics?.recent}
                                routes={routes} routesReady={routesReady} routesFailed={routesFailed} />
                        ) : (
                            <TeamDataState failed={performanceFailed} onRetry={() => refetchPerformance()} />
                        )}
                        {showDayBreakdown && (
                            <TeamDayBreakdown members={activityMembers} currentUser={user}
                                onOpenTv={canShowTv ? () => setShowTv(true) : undefined} />
                        )}
                        {canManageTeam && (
                            <UserActivityHeatmap
                                members={filteredTeamMembers}
                                managerId={managerId}
                                mobileCardLayout
                            />
                        )}
                        {performanceReady && <div className="grid grid-cols-1 xl:grid-cols-[1.15fr,0.85fr] gap-3 md:gap-6">
                            <TeamActivityTrend daily={teamMetrics?.trend} />
                            <TeamOutcomeBreakdown counts={teamMetrics?.all_time?.outcome_counts} />
                        </div>}
                        <TeamLeaderboard
                            members={activityMembers} currentUser={user}
                            onSelectRep={(member) => {
                                if (!member) return;
                                setSelectedRep(member);
                                setActiveTab('roster');
                            }}
                        />
                    </TabsContent>

                    {/* ROSTER TAB */}
                    <TabsContent value="roster" className="animate-in fade-in slide-in-from-bottom-4 duration-500">
                        {selectedRep ? (performanceReady && routesReady ? (
                             <RepPerformanceDetail 
                                member={selectedRep}
                                performance={performanceByMemberId.get(selectedRep.id)}
                                metricsLoading={metricsLoading}
                                teamAverage={teamAverage}
                                onClose={() => setSelectedRep(null)}
                                routes={routesByRep[selectedRep.id] || []}
                                />
                        ) : <TeamDataState failed={performanceFailed || routesFailed} onRetry={() => { refetchPerformance(); refetchRoutes(); }} />) : (
                            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 md:gap-6">
                                {activityMembers.map(member => {
                                    const memberRoutes = routesByRep[member.id] || [];
                                    const memberMetrics = performanceByMemberId.get(member.id)?.metrics || { knocks: 0, doorsKnocked: 0, talkedTo: 0, sales: 0, conversion: 0 };
                                    const isEditing = editingZips?.memberId === member.id;
                                    
                                    // Prepare the Assign Zips Action Component
                                    const AssignZipsAction = member.isManagerSelf ? (
                                        <Button 
                                            variant="ghost" 
                                            size="sm" 
                                            className="h-6 text-[10px] bg-black/50 hover:bg-black/80 text-white backdrop-blur-sm border border-gray-700"
                                            onClick={(e) => { e.stopPropagation(); navigate(createPageUrl('Setup')); }}
                                        >
                                            {(member.assigned_zip_codes && member.assigned_zip_codes.length > 0) 
                                                ? `${member.assigned_zip_codes.length} Zips` 
                                                : 'Manage Zips'}
                                        </Button>
                                    ) : (
                                        <Popover open={isEditing} onOpenChange={(open) => {
                                            if (open) setEditingZips({ memberId: member.id, zips: (member.assigned_zip_codes || []).join(', ') });
                                            else setEditingZips(null);
                                        }}>
                                            <PopoverTrigger asChild>
                                                <Button variant="ghost" size="sm" className="h-6 text-[10px] bg-black/50 hover:bg-black/80 text-white backdrop-blur-sm border border-gray-700">
                                                    {(member.assigned_zip_codes && member.assigned_zip_codes.length > 0) 
                                                        ? `${member.assigned_zip_codes.length} Zips` 
                                                        : 'Assign Zips'}
                                                </Button>
                                            </PopoverTrigger>
                                            <PopoverContent className="w-64 bg-[#1F1F1F] border-gray-700 text-white p-3">
                                                <div className="space-y-2">
                                                    <h4 className="font-bold text-xs uppercase text-gray-400">Assign Territories</h4>
                                                    <Input 
                                                        value={editingZips?.zips || ''}
                                                        onChange={(e) => setEditingZips({...editingZips, zips: e.target.value})}
                                                        placeholder="e.g. 29412, 29455"
                                                        className="h-8 text-xs bg-black border-gray-600"
                                                    />
                                                    <div className="flex justify-end gap-2">
                                                        <Button size="sm" variant="ghost" onClick={(e) => { e.stopPropagation(); setEditingZips(null); }} className="h-7 text-xs">Cancel</Button>
                                                        <Button 
                                                            size="sm" 
                                                            className="h-7 text-xs bg-yellow-500 text-black hover:bg-yellow-400"
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                const zips = editingZips.zips.split(',').map(z => z.trim()).filter(z => /^\d{5}$/.test(z));
                                                                updateMemberZipsMutation.mutate({ memberId: member.id, zips });
                                                            }}
                                                        >
                                                            Save
                                                        </Button>
                                                    </div>
                                                </div>
                                            </PopoverContent>
                                        </Popover>
                                    );

                                    return (
                                        <div key={member.id} className="relative group">
                                            <div onClick={() => setSelectedRep(member)} className="cursor-pointer hover:scale-[1.02] transition-transform duration-200">
                                                <TeamMemberCard 
                                                    member={member} 
                                                    routes={memberRoutes} 
                                                    metrics={memberMetrics}
                                                    metricsLoading={!performanceReady && !performanceFailed}
                                                    metricsFailed={performanceFailed}
                                                    routesLoading={!routesReady}
                                                    allRoutes={routesByRep.unassigned}
                                                    onAssignRoute={(rId, mId) => handleAssign(rId, mId)}
                                                    onUnassignAll={() => {
                                                        if(confirm(`Unassign all ${memberRoutes.length} routes from ${member.name}?`)) {
                                                            unassignAllRoutesMutation.mutate(member.id);
                                                        }
                                                    }}
                                                    onDelete={(m) => {
                                                        if(confirm(`Remove ${m.name} from your team? Their routes will be unassigned.`)) {
                                                            deleteRepMutation.mutate(m);
                                                        }
                                                    }}
                                                    action={canManageTeam ? AssignZipsAction : null}
                                                    canManage={canManageTeam}
                                                />
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </TabsContent>

                    {/* LOGISTICS TAB */}
                    <TabsContent value="logistics" className="space-y-3 md:space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
                        {!routesReady && <TeamDataState failed={routesFailed} onRetry={() => refetchRoutes()} label="route inventory" />}
                        {/* Unassigned Routes Summary */}
                        {routesByRep.unassigned.length > 0 && (
                            <Card className="bg-[#111] border-red-900/30">
                                <CardHeader className="pb-2 md:pb-3 px-3 md:px-6 border-b border-gray-800">
                                    <div className="flex justify-between items-center">
                                        <CardTitle className="text-xs md:text-sm font-bold text-red-400 uppercase tracking-wide flex items-center gap-2">
                                            <AlertCircle className="w-3.5 h-3.5 md:w-4 md:h-4" />
                                            {routesByRep.unassigned.length} Unassigned
                                        </CardTitle>
                                    </div>
                                </CardHeader>
                                <CardContent className="p-2.5 md:p-4 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2 md:gap-3">
                                    {routesByRep.unassigned.slice(0, 8).map(route => (
                                        <div key={route.id} className="flex items-center justify-between p-2 md:p-3 bg-black/40 rounded border border-gray-800/50">
                                            <div className="min-w-0 mr-2">
                                                <p className="font-bold text-xs md:text-sm text-white truncate">{route.name}</p>
                                                <p className="text-[9px] md:text-[10px] text-gray-500">{route.metrics?.house_count || 0} homes</p>
                                            </div>
                                            <Select value={route.assigned_to || ''} onValueChange={(memberId) => handleAssign(route.id, memberId)} disabled={assignRouteMutation.isPending}>
                                                <SelectTrigger className="w-[100px] h-7 text-[10px] bg-[#000] border-yellow-500/50 text-yellow-500">
                                                    <SelectValue placeholder="Assign" />
                                                </SelectTrigger>
                                                <SelectContent className="bg-[#1F1F1F] border-gray-800 text-white">
                                                    {filteredTeamMembers.map(m => (
                                                        <SelectItem key={m.id} value={m.id}>{m.name}</SelectItem>
                                                    ))}
                                                </SelectContent>
                                            </Select>
                                        </div>
                                    ))}
                                    {routesByRep.unassigned.length > 8 && (
                                        <div className="flex items-center justify-center p-3 text-xs text-gray-500">
                                            + {routesByRep.unassigned.length - 8} more...
                                        </div>
                                    )}
                                </CardContent>
                            </Card>
                        )}

                        <Card className="bg-[#111] border-gray-800">
                            <CardHeader className="border-b border-gray-800 flex flex-col md:flex-row items-start md:items-center justify-between gap-2 px-3 md:px-6 py-3 md:py-4">
                                <div>
                                    <CardTitle className="text-sm md:text-lg font-bold text-white flex items-center gap-2">
                                        <Map className="w-4 h-4 md:w-5 md:h-5 text-blue-500" />
                                        Route Registry
                                    </CardTitle>
                                    <CardDescription className="text-gray-400 text-[10px] md:text-sm">Manage and assign routes.</CardDescription>
                                </div>
                                <div className="relative w-full md:w-64">
                                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 md:w-4 md:h-4 text-gray-500" />
                                    <Input 
                                        placeholder="Search routes..." 
                                        value={routeSearch}
                                        onChange={(e) => setRouteSearch(e.target.value)}
                                        className="bg-black border-gray-700 pl-8 md:pl-9 h-8 md:h-9 text-xs md:text-sm"
                                    />
                                </div>
                            </CardHeader>
                            <CardContent className="p-0">
                                <div className="divide-y divide-gray-800 max-h-[500px] md:max-h-[600px] overflow-y-auto">
                                    {routes
                                        .filter(r => r.name.toLowerCase().includes(routeSearch.toLowerCase()))
                                        .map(route => (
                                            <div key={route.id} onClick={() => navigate(createPageUrl('Home') + `?savedRoute=${route.id}`)} className="p-2.5 md:p-4 flex items-center justify-between hover:bg-white/5 transition-colors cursor-pointer">
                                                <div className="flex items-center gap-2 md:gap-4 min-w-0">
                                                    <div className={`w-1.5 md:w-2 h-8 md:h-12 rounded-full shrink-0 ${route.assigned_to ? 'bg-green-500' : 'bg-red-500'}`} />
                                                    <div className="min-w-0">
                                                        <h4 className="font-bold text-white text-xs md:text-base truncate">{route.name}</h4>
                                                        <div className="flex items-center gap-2 md:gap-3 mt-0.5 md:mt-1 text-[9px] md:text-xs text-gray-400 flex-wrap">
                                                            <span className="flex items-center gap-1"><Home className="w-3 h-3" /> {route.metrics?.house_count || 0}</span>
                                                            <span className="flex items-center gap-1"><Map className="w-3 h-3" /> {route.metrics?.distance || 0} mi</span>
                                                            
                                                            {/* Zip Code Display */}
                                                            {route.start_location?.address && (
                                                                <Badge variant="outline" className="border-gray-700 bg-gray-900 text-gray-300 text-[10px] px-2">
                                                                    {route.start_location.address.match(/\b\d{5}\b/)?.[0] || 'Zip N/A'}
                                                                </Badge>
                                                            )}

                                                            <Badge variant="outline" className={`border-0 text-[10px] px-2 ${route.status === 'COMPLETED' ? 'bg-green-900/30 text-green-400' : 'bg-gray-800'}`}>
                                                                {route.status}
                                                            </Badge>
                                                        </div>
                                                    </div>
                                                </div>
                                                <div className="flex items-center gap-2 md:gap-4 shrink-0">
                                                     {route.assigned_to_name ? (
                                                        <div className="text-right hidden sm:block">
                                                            <p className="text-[9px] md:text-[10px] text-gray-500 uppercase font-bold">Assigned</p>
                                                            <p className="text-xs md:text-sm font-bold text-white">{route.assigned_to_name}</p>
                                                        </div>
                                                    ) : (
                                                        <Badge className="bg-red-900/20 text-red-400 hover:bg-red-900/30 border-0 text-[8px] md:text-xs hidden sm:inline-flex">UNASSIGNED</Badge>
                                                    )}
                                                    
                                                    <div onClick={(e) => e.stopPropagation()}>
                                                    <Select value={route.assigned_to || ''} onValueChange={(memberId) => handleAssign(route.id, memberId)} disabled={assignRouteMutation.isPending}>
                                                       <SelectTrigger className="w-[90px] md:w-[160px] h-7 md:h-9 text-[9px] md:text-xs bg-[#000] border-gray-700">
                                                            <SelectValue placeholder="Assign" />
                                                        </SelectTrigger>
                                                        <SelectContent className="bg-[#1F1F1F] border-gray-800 text-white">
                                                            {filteredTeamMembers.map(m => (
                                                                <SelectItem key={m.id} value={m.id}>{m.name} ({m.email})</SelectItem>
                                                            ))}
                                                        </SelectContent>
                                                    </Select>
                                                     </div>
                                                </div>
                                            </div>
                                    ))}
                                </div>
                            </CardContent>
                        </Card>
                    </TabsContent>

                    {/* ACCESS TAB */}
                    <TabsContent value="access" className="animate-in fade-in slide-in-from-bottom-4 duration-500 max-w-2xl mx-auto">
                        <Card className="bg-[#111] border-gray-800">
                            <CardHeader className="border-b border-gray-800 flex flex-col md:flex-row items-start md:items-center justify-between gap-2 px-3 md:px-6 py-3 md:py-4">
                                <div>
                                    <CardTitle className="text-sm md:text-lg font-bold text-white flex items-center gap-2">
                                        <Key className="w-4 h-4 md:w-5 md:h-5 text-yellow-500" />
                                        Team Access
                                    </CardTitle>
                                    <CardDescription className="text-gray-400 text-[10px] md:text-sm">Manage invite codes.</CardDescription>
                                </div>
                                <div className="flex flex-wrap gap-2 w-full md:w-auto">
                                    <CreateTeamDialog
                                        open={isCreateTeamOpen}
                                        onOpenChange={setIsCreateTeamOpen}
                                        teamName={newTeamName}
                                        onTeamNameChange={setNewTeamName}
                                        onCreate={handleCreateTeam}
                                        isPending={createCodeMutation.isPending}
                                    />
                                    <Button onClick={handleAddSeat} size="sm" className="bg-yellow-500 text-black hover:bg-yellow-400 text-[10px] md:text-xs h-7 md:h-8 flex-1 md:flex-none font-bold">
                                        {isOpeningSeatBilling ? 'Opening...' : 'Add Seat'}
                                    </Button>
                                    <Button onClick={() => navigate(createPageUrl('Billing'))} variant="outline" size="sm" className="border-yellow-500 text-yellow-500 hover:bg-yellow-500/10 text-[10px] md:text-xs h-7 md:h-8 flex-1 md:flex-none">
                                        Seats ({repSeatCount}/{seatLimitLabel})
                                    </Button>
                                </div>
                            </CardHeader>
                            <CardContent className="p-3 md:p-6 space-y-4 md:space-y-8">
                                
                                {/* PRIMARY TEAM CODE */}
                                {inviteCodes.filter(c => c.linked_user_id === user?.id).map(code => (
                                    <div key={code.id} className="bg-gradient-to-r from-yellow-900/20 to-black p-3 md:p-6 rounded-xl border border-yellow-500/30 flex flex-col md:flex-row items-start md:items-center justify-between gap-3 relative overflow-hidden">
                                        <div className="absolute top-0 right-0 p-2 opacity-10">
                                            <Sparkles className="w-16 md:w-24 h-16 md:h-24 text-yellow-500" />
                                        </div>
                                        <div>
                                            <div className="flex items-center gap-2 mb-1 flex-wrap">
                                                <Badge className="bg-yellow-500 text-black font-bold hover:bg-yellow-400 text-[9px] md:text-xs">PRIMARY CODE</Badge>
                                            </div>
                                            <div className="text-2xl md:text-4xl font-mono font-bold text-white tracking-wider my-1 md:my-2">{code.code}</div>
                                            <p className="text-[10px] md:text-sm text-gray-400">
                                                {hasOwnerAccess ? `${repSeatCount} reps · Unlimited seats` : (code.max_uses > 0 ? `${repSeatCount} reps (Max ${code.max_uses})` : 'Locked until a rep seat is paid')}
                                            </p>
                                        </div>
                                        <Button 
                                            onClick={() => {
                                                navigator.clipboard.writeText(code.code);
                                                toast.success("Code copied!");
                                            }}
                                            className="bg-yellow-500 text-black font-bold hover:bg-yellow-400 z-10 text-xs h-8 md:h-9 w-full md:w-auto"
                                        >
                                            Copy Code
                                        </Button>
                                    </div>
                                ))}

                                <div className="space-y-3">
                                    <h3 className="text-xs font-bold text-gray-500 uppercase tracking-wide">Active Invites</h3>
                                    {inviteCodes.length === 0 ? (
                                        <div className="text-center p-8 bg-black/20 rounded-xl border border-dashed border-gray-800">
                                            <Lock className="w-8 h-8 text-gray-700 mx-auto mb-2" />
                                            <p className="text-sm text-gray-500">No active codes found</p>
                                        </div>
                                    ) : (
                                        <div className="grid gap-2">
                                            {inviteCodes.map(code => (
                                                <div key={code.id} className="flex items-center justify-between p-2.5 md:p-4 bg-[#0A0A0A] rounded-lg border border-gray-800 hover:border-gray-700 transition-colors">
                                                    <div className="flex items-center gap-2.5 md:gap-4 min-w-0">
                                                        <div className="w-9 h-9 md:w-12 md:h-12 rounded-lg bg-yellow-500/10 flex items-center justify-center border border-yellow-500/20 shrink-0">
                                                            <span className="font-mono font-bold text-yellow-500 text-sm md:text-lg">{code.code}</span>
                                                        </div>
                                                        <div className="min-w-0">
                                                            <p className="font-bold text-white text-xs md:text-sm truncate">{code.label || 'Unlabeled'}</p>
                                                            <Badge variant="outline" className="text-[8px] md:text-[10px] border-gray-700 text-gray-400 mt-0.5 md:mt-1">{code.role.toUpperCase()}</Badge>
                                                        </div>
                                                    </div>
                                                    <Button 
                                                        variant="ghost" 
                                                        size="icon"
                                                        onClick={() => deleteCodeMutation.mutate(code.id)}
                                                        className="text-red-500 hover:text-red-400 hover:bg-red-900/20"
                                                    >
                                                        <X className="w-4 h-4" />
                                                    </Button>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            </CardContent>
                        </Card>
                    </TabsContent>
                </Tabs>
                {pendingAssignment && <RouteAssignmentDialog
                    assignment={pendingAssignment}
                    onCancel={() => setPendingAssignment(null)}
                    onConfirm={assignment => assignRouteMutation.mutateAsync(assignment)}
                />}
                {showTv && canShowTv && (
                    <TeamTvLeaderboard members={activityMembers} currentUser={user} onClose={() => setShowTv(false)} />
                )}
            </div>
        </div>
    );
}
