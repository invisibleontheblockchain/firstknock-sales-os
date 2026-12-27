import React, { useState, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { base44 } from '@/api/base44Client';
import { shouldRetryRead, withReadDeadline } from '@/lib/readRequest';
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, Navigation, CheckCircle2, Search, X, TrendingUp, MessageCircle, CalendarDays, Sparkles, ChevronDown } from 'lucide-react';
import localforage from 'localforage';
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getKnockWindowLabel } from '@/components/logic/knockTimeOptimizer';
import { determineEffectiveStatus } from '@/components/logic/territoryLogic';
import {
    hasCompleteRouteMapPoints,
    isRecoveryLimitedProperty,
    isRouteHydrationCacheable,
    orderRouteProperties,
} from '@/components/logic/routeHydrationCore';
import { hydrateRouteForMap } from '@/components/logic/routeHydration';
import { indexRouteLogs, logsForRouteProperty } from '@/components/logic/routeLogIndex';
import { optimizeRouteByStreetSweep } from '@/components/logic/routeOptimizer';
import { claimRouteOptimization, finishInBackground, optimizeFirstThenFinish, routeGuardSnapshot } from '@/lib/backgroundRouteImprovement';
import { LONG_OPTIMIZATION_STOPS, startRoadOptimizationJob } from '@/lib/roadOptimizationProgress';
import {
  buildPersistedRoadRoutingMetadata,
  createRouteContinuityContext,
} from '@/components/logic/routeRoadContext';
import { buildFullAddress, getRouteNavigationPlan, openNavigationBatch } from '@/components/logic/navigation';
import { collectUnretiredOutcomes, confirmOutcomeRow } from '@/components/logic/optimisticOutcomes';
import { getNavigationSessionProgress } from '@/components/logic/routeNavigation';
import {
  ROUTE_BULK_ACTIONS,
  buildWorkflowTransitionLogs,
  getLatestInteractionLog,
  getPropertyAliases,
  getPropertySelectionKey,
  getVisiblePropertyKeys,
  getWorkflowBucketFromLogs,
  orderRoutePropertiesByHashes,
  pruneSelectionToProperties,
  removeSelectedRouteStops,
  resolveWorkflowEffectiveStatus,
  selectionsEqual,
  togglePropertySelection,
  toggleVisiblePropertySelection,
} from '@/components/logic/routeBulkActions';
import RepMapView from '@/components/rep/RepMapView';
// Canvas field views carry the vector basemap and only Canvas assignments open
// them, so route-only reps no longer download them with Run Route.
const LazyCanvasFieldView = React.lazy(() => import('@/components/rep/CanvasFieldView'));
const LazyCanvasResidentialFieldView = React.lazy(() => import('@/components/rep/CanvasResidentialFieldView'));
const fieldViewFallback = <div className="h-screen bg-black" aria-hidden="true" />;
const CanvasFieldView = (props) => <React.Suspense fallback={fieldViewFallback}><LazyCanvasFieldView {...props} /></React.Suspense>;
const CanvasResidentialFieldView = (props) => <React.Suspense fallback={fieldViewFallback}><LazyCanvasResidentialFieldView {...props} /></React.Suspense>;
import { createCanvasOfflineStore } from '@/components/canvas/canvasOfflineStore';
import { getAllCanvasAssignmentIndex, getMyCanvasAssignments } from '@/components/canvas/canvasProductionClient';
import RepHeader from '@/components/rep/RepHeader';
import RepUnifiedSearch from '@/components/rep/RepUnifiedSearch';
import PropertyCard from '@/components/rep/PropertyCard';
import PropertyDetailSheet from '@/components/rep/PropertyDetailSheet';
import RouteFunnelTabs from '@/components/rep/RouteFunnelTabs';
import TodoRouteFilters from '@/components/rep/TodoRouteFilters';
import { countTodoRouteFilters, DEFAULT_TODO_ROUTE_FILTERS, matchesTodoRouteFilters } from '@/components/logic/todoRouteFilters';
import { splitWalkingOrder, walkingStopNumbers } from '@/components/logic/routeWalkingOrder';
import { chooseInsertionPoint, isPropertyOnRoute, propertyRouteAliases } from '../../base44/shared/routeStopInsertion.js';
import {
  buildRepRouteScope,
  buildSavedRouteQueryFilters,
  collectKnockRoutes,
  fetchAllSavedRoutePages,
  getKnockRouteCacheKey,
  routeIsVisibleInKnock,
  selectKnockRoute,
} from '@/components/rep/repRouteCollection';
import PullToRefresh from '@/components/mobile/PullToRefresh';
import RepAnalytics from '@/components/rep/RepAnalytics';
import TeamChat from '@/components/rep/TeamChat';
import KnockLimitSheet from '@/components/upgrade/KnockLimitSheet';
import KnockLimitBanner from '@/components/upgrade/KnockLimitBanner';
import { createOutcomeIdempotencyKey, getOutcomeGateFromError } from '@/components/upgrade/knockGate';
import { ensureRepRouteIdentity, repRouteIdentityNeedsClaim } from '@/lib/repRouteIdentity';
import { geocodeAddress } from '@/lib/geocoding';
import { WORKSPACE_FEATURE, useOutcomeVocabulary, useWorkspaceFeature } from '@/lib/workspaceFeatures';
import { UPLOAD_AGE_FILTERS, matchesUploadAge, stopUploadedAt, uploadAgeDays } from '@/lib/routeUploadAge';
import { calculateRouteDistanceMiles, isValidRoutePoint } from '@/lib/routeBounds';
import { getFieldRoutesCapability } from '@/api/fieldRoutes';
import { useFieldRoutesInspectionQueue } from '@/components/fieldroutes/useFieldRoutesInspectionQueue';
import {
  clearRunRoutePosition,
  findRestoreStopKey,
  firstVisibleStopKey,
  getRouteStopKey,
  readRunRoutePosition,
  writeRunRoutePosition,
} from '@/lib/runRoutePosition';

// Assignment packages are immutable and versioned. Window focus and online
// events handle normal refreshes; this is only a low-frequency recovery poll.
const CANVAS_ASSIGNMENT_POLL_MS = 5 * 60_000;
// Subscriptions and focus deliver assignments promptly. Spread the recovery
// poll across devices instead of listing every rep's routes four times/minute.
const ROUTE_RECOVERY_POLL_MS = 60_000 + Math.floor(Math.random() * 10_000);
// A device fix is warmed while the rep reads the house card, so an outcome tap
// almost always reuses it instead of waiting on the GPS radio.
const GPS_FIX_MAX_AGE_MS = 90_000;

function residentialAssignmentFromIndex(row) {
  return {
    ...row,
    session_id: row.campaign_id,
    session_name: 'Canvas Campaign',
    territory_model: 'residential_street_territory_v2',
    version: Number(row.assignment_index_version || 1),
    assignment_version: Number(row.assignment_index_version || 1),
    package_valid_until: row.valid_until,
    zone: {
      zone_id: row.zone_id,
      zone_number: null,
      name: 'Assigned area',
      color: '#A855F7',
    },
  };
}
// The fix resolves behind an already-closed sheet, so accuracy no longer costs
// the rep anything and this can stay generous.
const GPS_FIX_WAIT_MS = 4_000;

function requireUsableRouteContext(routingContext) {
  if (
    routingContext
    && ['full', 'cost-only', 'fallback'].includes(routingContext.mode)
    && typeof routingContext.accessGroupKey === 'function'
  ) return;
  throw new Error('The route optimizer could not initialize safely. The existing route was left unchanged.');
}

const INITIAL_VISIBLE_STOPS = 80;
const VISIBLE_STOPS_STEP = 80;

export default function RepHome() {
  const queryClient = useQueryClient();
  const [selectedProperty, setSelectedProperty] = useState(null);
  const [, setSelectedPropertyIndex] = useState(null);
  const [filterStatus, setFilterStatus] = useState('all');
  const { appointmentSetting, wins } = useOutcomeVocabulary();
  // Workspaces that work the newest upload first see when each stop was
  // uploaded and can filter by it.
  const showUploadAge = useWorkspaceFeature(WORKSPACE_FEATURE.ROUTE_UPLOAD_AGE);
  const [uploadAgeFilter, setUploadAgeFilter] = useState('all');
  const [showKeptOnFile, setShowKeptOnFile] = useState(false);
  const [todoRouteTypes, setTodoRouteTypes] = useState([...DEFAULT_TODO_ROUTE_FILTERS]);
  const [searchQuery, setSearchQuery] = useState('');
  const [uploading, setUploading] = useState(false);
  const [isOffline, setIsOffline] = useState(!navigator.onLine);
  const [showMap, setShowMap] = useState(false);
  const [focusProperty, setFocusProperty] = useState(null);
  const [showAnalytics, setShowAnalytics] = useState(false);
  const [showChat, setShowChat] = useState(false);
  const [showLimitSheet, setShowLimitSheet] = useState(false);
  const [limitDismissed, setLimitDismissed] = useState(false);
  const [gateMode, setGateMode] = useState('limit');
  const outcomeQueueRef = React.useRef(Promise.resolve());
  const pendingOutcomesRef = React.useRef(new Map());
  const gpsFixRef = React.useRef(null);
  const bulkWorkflowRetryRef = React.useRef(null);
  const appointmentRunFocusHandledRef = React.useRef(false);
  const loadMoreSentinelRef = React.useRef(null);
  const [visibleStopCount, setVisibleStopCount] = useState(INITIAL_VISIBLE_STOPS);
  const [soldDateFilter, setSoldDateFilter] = useState('all');
  const [decisionFilter, setDecisionFilter] = useState('all');
  const [selectedPropertyKeys, setSelectedPropertyKeys] = useState(() => new Set());
  const [navigationSession, setNavigationSession] = useState(null);
  const [navigationError, setNavigationError] = useState('');
  const [homeBaseAddress, setHomeBaseAddress] = useState('');
  const [homeBaseSaving, setHomeBaseSaving] = useState(false);
  const [homeBaseError, setHomeBaseError] = useState('');
  const [homeRouteOptimizing, setHomeRouteOptimizing] = useState(false);
  const [homeRouteError, setHomeRouteError] = useState('');
  const [homeBasePanelOpen, setHomeBasePanelOpen] = useState(false);
  const [canvasFieldDismissed, setCanvasFieldDismissed] = useState(false);
  const [canvasFieldOpen, setCanvasFieldOpen] = useState(false);
  const [canvasFieldMode, setCanvasFieldMode] = useState(null);
  const [canvasAssignmentNotice, setCanvasAssignmentNotice] = useState('');
  const previousCanvasAssignmentIdentityRef = React.useRef('');
  const hydratedHomeBaseUserRef = React.useRef(null);
  const routeSwitcherRef = React.useRef(null);
  const routeSwitcherCloseButtonRef = React.useRef(null);
  const routeSwitcherReturnFocusRef = React.useRef(null);
  // Run Route position memory: which route has been restored on this mount,
  // the stop still waiting to be scrolled into view, the last stop the rep
  // worked, and the rendered list (for the top visible stop on background).
  const restoredPositionRouteIdRef = React.useRef(null);
  const pendingScrollStopKeyRef = React.useRef(null);
  const lastStopKeyRef = React.useRef(null);
  const routeStopListRef = React.useRef(null);
  const canvasOfflineStore = useMemo(() => createCanvasOfflineStore(), []);

  // Offline Listener
  React.useEffect(() => {
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const { data: user, isLoading: userLoading, isLoadingError: userLoadFailed, refetch: retryUser } = useQuery({
    queryKey: ['user'], queryFn: () => withReadDeadline(() => base44.auth.me()), retry: shouldRetryRead,
  });

  React.useEffect(() => {
    if (!user?.id || hydratedHomeBaseUserRef.current === user.id) return;
    hydratedHomeBaseUserRef.current = user.id;
    setHomeBaseAddress(user.home_base?.address || '');
  }, [user?.home_base?.address, user?.id]);

  const [localNavigationApp, setLocalNavigationApp] = useState(() => {
    try {return localStorage.getItem('fk_navigation_app') || 'apple';} catch {return 'apple';}
  });
  const navigationApp = user?.navigation_app || localNavigationApp || 'apple';

  React.useEffect(() => {
    if (user?.navigation_app) setLocalNavigationApp(user.navigation_app);
  }, [user?.navigation_app]);

  React.useEffect(() => {
    const handler = (event) => {
      const nextApp = event.detail?.navigationApp;
      if (nextApp === 'apple' || nextApp === 'google') setLocalNavigationApp(nextApp);
    };
    window.addEventListener('fk-navigation-app-changed', handler);
    return () => window.removeEventListener('fk-navigation-app-changed', handler);
  }, []);

  const {
    isLoading: routeIdentityLoading,
    isError: routeIdentityError,
    refetch: retryRouteIdentity,
  } = useQuery({
    queryKey: ['verifiedRepRouteIdentity', user?.id],
    queryFn: async () => {
      const verifiedUser = await ensureRepRouteIdentity(base44, user);
      queryClient.setQueryData(['user'], verifiedUser);
      return true;
    },
    enabled: repRouteIdentityNeedsClaim(user),
    retry: false,
    staleTime: Infinity,
  });

  // 0. Fetch Team Member Profile (to link Auth User -> Team Member ID)
  const teamTenantIdentity = user?.team_manager_id || user?.data?.team_manager_id || user?.id || '';
  const userEmail = user?.email || user?.data?.email || '';
  const {
    data: teamMemberMatches = [],
    isLoading: teamMembersLoading,
    isError: teamMemberLookupFailed,
  } = useQuery({
    queryKey: ['myTeamMember', user?.id, userEmail, teamTenantIdentity],
    queryFn: async () => {
      if (!userEmail) return [];
      try {
        const emailLower = userEmail.trim().toLowerCase();
        const res = await withReadDeadline(() => base44.entities.TeamMember.filter({ email: emailLower }, '-created_date', 50));
        const allMatches = Array.isArray(res) ? res : res?.items || [];
        console.log(`[RepHome] TeamMember lookup returned ${allMatches.length} email match${allMatches.length === 1 ? '' : 'es'} before tenant scoping`);
        return allMatches;
      } catch (e) {
        console.error("Error fetching team member profile", e);
        throw e;
      }
    },
    enabled: !!userEmail,
    retry: shouldRetryRead,
  });

  // Knock Mode is always the rep's own routes, including for a Team Lead.
  const routeScope = useMemo(
    () => buildRepRouteScope(user, teamMemberMatches, { teamWorkspace: false }),
    [teamMemberMatches, user],
  );
  const teamMember = routeScope.primaryTeamMember;
  const allTeamMemberIds = routeScope.teamMemberIds;
  const repManagerId = routeScope.managerId;
  const routeCacheKey = getKnockRouteCacheKey(routeScope);

  const { data: fieldRoutesCapability = null } = useQuery({
    queryKey: ['fieldRoutesCapability', user?.id, repManagerId],
    queryFn: () => getFieldRoutesCapability(),
    enabled: !!user?.id && !!repManagerId,
    retry: false,
    staleTime: 60_000,
  });

  const {
    discardAttentionBySource: discardFieldRoutesDeviceAttention,
    pendingBySource: fieldRoutesPendingBySource,
    pendingCount: fieldRoutesPendingDeviceCount,
    submitInspection: submitFieldRoutesInspection,
  } = useFieldRoutesInspectionQueue({
    actorUserId: user?.id,
    managerId: repManagerId,
  });

  // 1. Fetch the complete route collection visible to this account/viewer.
  // Managers see every tenant route (including past and empty shell routes);
  // reps remain limited to routes assigned to their tenant-scoped identities.
  const myRoutesQueryKey = [
    'myRoutes',
    routeScope.userId,
    routeScope.managerId,
    routeScope.managerAccount ? 'manager' : 'rep',
    routeScope.assigneeIds.join(','),
    teamMemberLookupFailed ? 'identity-error' : 'identity-ok',
  ];
  const { data: routes = [], isLoading: routesLoading, isLoadingError: routesLoadFailed, refetch: retryRoutes } = useQuery({
    queryKey: myRoutesQueryKey,
    refetchOnWindowFocus: true,
    refetchInterval: ROUTE_RECOVERY_POLL_MS,
    queryFn: async () => {
      if (!user) return [];
      if (teamMemberLookupFailed && !routeScope.managerAccount) {
        // A failed identity lookup is not proof that this viewer has no routes.
        // Use only the already-scoped cache and do not replace it with an empty
        // network result built from incomplete TeamMember identities.
        try {
          const cached = await localforage.getItem(routeCacheKey);
          return collectKnockRoutes([Array.isArray(cached) ? cached : []], routeScope);
        } catch (cacheError) {
          console.warn('[RepHome] Could not read the offline route cache after identity lookup failed', cacheError);
          return [];
        }
      }
      try {
        // Server-side scoped queries: assigned-to-me + (managers) owned-by-me.
        // Name-based fallback removed — backfillRouteAssignments resolves legacy name-only assignments to IDs.
        const fetchRouteGroup = (filter) => fetchAllSavedRoutePages((limit, skip) => (
          withReadDeadline(() => base44.entities.SavedRoute.filter(filter, '-created_date', limit, skip))
        ));
        // Legacy routes may predate manager_id. The shared query plan includes
        // exact creator fallback for managers, then collectKnockRoutes applies
        // the final tenant boundary before anything reaches the UI or cache.
        const routeQueries = buildSavedRouteQueryFilters(routeScope).map(fetchRouteGroup);

        const routeGroups = await Promise.all(routeQueries);
        const accountRoutes = collectKnockRoutes(routeGroups, routeScope);

        const selectedRouteId = (() => {
          try {return localStorage.getItem('fk_selectedKnockRouteId');} catch {return null;}
        })();

        console.log(`[RepHome] Found ${accountRoutes.length} scoped routes for assignees [${routeScope.assigneeIds.join(', ')}], selected=${selectedRouteId || 'none'}`);

        try {
          // Write empty results too so a valid empty account does not revive a
          // stale route list the next time this viewer is offline.
          await localforage.setItem(routeCacheKey, accountRoutes);
        } catch (cacheError) {
          console.warn('[RepHome] Could not refresh the offline route cache', cacheError);
        }
        return accountRoutes;
      } catch (e) {
        console.error("Error fetching routes", e);
        const cached = await localforage.getItem(routeCacheKey).catch(() => null);
        if (Array.isArray(cached)) return collectKnockRoutes([cached], routeScope);
        // A failed request is not evidence of an empty account. Let Query
        // retry and show a recoverable error if this device has no snapshot.
        throw e;
      }
    },
    enabled: !!user && !teamMembersLoading && !routeIdentityLoading && !routeIdentityError
  });

  // --- Derived State ---

  // Get the Active Route (Highest priority or most recent active)
  const [manualRouteId, setManualRouteId] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('route') || (() => {try {return localStorage.getItem('fk_selectedKnockRouteId');} catch {return null;}})();
  });
  const [showRouteList, setShowRouteList] = useState(false);
  const openRouteSwitcher = React.useCallback((event) => {
    routeSwitcherReturnFocusRef.current = event?.currentTarget || document.activeElement;
    setShowRouteList(true);
  }, []);
  const closeRouteSwitcher = React.useCallback(() => setShowRouteList(false), []);
  const handleRouteSwitcherKeyDown = React.useCallback((event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeRouteSwitcher();
      return;
    }
    if (event.key !== 'Tab') return;

    const dialog = routeSwitcherRef.current;
    if (!dialog) return;
    const focusableElements = [...dialog.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
    )].filter((element) => element.getAttribute('aria-hidden') !== 'true');
    if (!focusableElements.length) {
      event.preventDefault();
      return;
    }

    const firstElement = focusableElements[0];
    const lastElement = focusableElements[focusableElements.length - 1];
    const focusOutsideDialog = !dialog.contains(document.activeElement);
    if (event.shiftKey && (document.activeElement === firstElement || focusOutsideDialog)) {
      event.preventDefault();
      lastElement.focus();
    } else if (!event.shiftKey && (document.activeElement === lastElement || focusOutsideDialog)) {
      event.preventDefault();
      firstElement.focus();
    }
  }, [closeRouteSwitcher]);

  React.useEffect(() => {
    if (!showRouteList) return undefined;
    const returnFocusTarget = routeSwitcherReturnFocusRef.current;
    const focusFrame = window.requestAnimationFrame(() => routeSwitcherCloseButtonRef.current?.focus());

    return () => {
      window.cancelAnimationFrame(focusFrame);
      if (returnFocusTarget && document.contains(returnFocusTarget)) returnFocusTarget.focus();
      routeSwitcherReturnFocusRef.current = null;
    };
  }, [showRouteList]);

  const activeRoute = useMemo(() => {
    return selectKnockRoute(routes, manualRouteId);
  }, [routes, manualRouteId]);
  const activeRouteStatus = String(activeRoute?.status || 'PENDING').toUpperCase();
  const activeRouteArchived = activeRouteStatus === 'ARCHIVED';
  const activeRouteCompleted = activeRouteStatus === 'COMPLETED';
  const activeRouteCanComplete = !activeRouteArchived && !activeRouteCompleted;
  const routeIdentityUnavailable = (teamMemberLookupFailed || routeIdentityError) && !routeScope.managerAccount;
  const activeRouteBelongsToCurrentUser = Boolean(
    activeRoute?.assigned_to && (
      activeRoute.assigned_to === user?.id || allTeamMemberIds.includes(activeRoute.assigned_to)
    )
  );
  const { data: routeAnchor, error: routeAnchorError } = useQuery({
    queryKey: ['routeAnchor', activeRoute?.id, user?.id],
    queryFn: async () => (await base44.functions.invoke('manageRepAnchors', { action: 'get_route', route_id: activeRoute.id })).data,
    enabled: !!user?.id && activeRouteBelongsToCurrentUser && activeRoute?.route_origin_mode === 'anchor_round_trip',
  });

  const {
    data: residentialCanvasPackage,
    isLoading: residentialCanvasAssignmentsLoading,
    isError: residentialCanvasAssignmentsUnavailable,
    refetch: refetchResidentialCanvasAssignments,
  } = useQuery({
    queryKey: ['myResidentialCanvasAssignmentIndex', user?.id],
    queryFn: async () => {
      try {
        const result = await getAllCanvasAssignmentIndex({ maxPages: 100 });
        const residentialAssignments = result.assignments.map(residentialAssignmentFromIndex);
        await canvasOfflineStore.putAssignmentIndex({
          actorUserId: user.id,
          assignments: residentialAssignments,
          serverTime: result.server_time,
          authoritativeComplete: result.complete === true,
        });
        return { ...result, assignments: residentialAssignments };
      } catch (error) {
        const cached = await canvasOfflineStore.getAssignmentIndex({ actorUserId: user.id });
        if (!cached?.assignments?.length) throw error;
        return {
          success: true,
          assignments: cached.assignments,
          server_time: cached.serverTime,
          offline_index: true,
        };
      }
    },
    enabled: !!user,
    retry: false,
    refetchOnWindowFocus: true,
    refetchInterval: canvasFieldOpen || (!activeRoute && !canvasFieldDismissed) ? CANVAS_ASSIGNMENT_POLL_MS : false,
  });

  // Legacy discovery is isolated to one compatibility read per app session.
  // Residential polling above never scans denormalized CanvasSession records.
  const {
    data: legacyCanvasPackage,
    isLoading: legacyCanvasAssignmentsLoading,
    isError: legacyCanvasAssignmentsUnavailable,
    refetch: refetchLegacyCanvasAssignments,
  } = useQuery({
    queryKey: ['myLegacyCanvasAssignments', user?.id],
    queryFn: async () => {
      const result = await getMyCanvasAssignments();
      return {
        ...result,
        assignments: (result.assignments || []).filter((assignment) => assignment?.territory_model !== 'residential_street_territory_v2'),
      };
    },
    enabled: !!user,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchInterval: false,
  });
  const residentialCanvasAssignments = residentialCanvasPackage?.assignments || [];
  const legacyCanvasAssignments = legacyCanvasPackage?.assignments || [];
  const canvasAssignments = useMemo(
    () => [...residentialCanvasAssignments, ...legacyCanvasAssignments],
    [legacyCanvasAssignments, residentialCanvasAssignments],
  );
  const canvasAssignmentPackage = useMemo(() => ({
    success: true,
    assignments: canvasAssignments,
    rejected_deployments: legacyCanvasPackage?.rejected_deployments || 0,
    truncated: legacyCanvasPackage?.truncated === true,
    offline_index: residentialCanvasPackage?.offline_index === true,
    server_time: residentialCanvasPackage?.server_time || legacyCanvasPackage?.server_time || null,
  }), [canvasAssignments, legacyCanvasPackage, residentialCanvasPackage]);
  const canvasAssignmentsLoading = residentialCanvasAssignmentsLoading || legacyCanvasAssignmentsLoading;
  const canvasAssignmentsUnavailable = residentialCanvasAssignmentsUnavailable
    || (legacyCanvasAssignmentsUnavailable && residentialCanvasAssignments.length === 0);
  const refetchCanvasAssignments = React.useCallback(() => Promise.all([
    refetchResidentialCanvasAssignments(),
    refetchLegacyCanvasAssignments(),
  ]), [refetchLegacyCanvasAssignments, refetchResidentialCanvasAssignments]);
  const canvasAssignmentIdentity = useMemo(() => canvasAssignments
    .map((assignment) => `${assignment.session_id}:${assignment.zone?.zone_id || assignment.zone?.zone_number || ''}:${assignment.package_id || assignment.version || ''}:${assignment.package_version || assignment.assignment_version || ''}:${assignment.manifest_hash || ''}`)
    .sort()
    .join('|'), [canvasAssignments]);

  React.useEffect(() => {
    if (canvasAssignmentsLoading) return;
    const previousIdentity = previousCanvasAssignmentIdentityRef.current;
    const canvasWasVisible = canvasFieldOpen || (!activeRoute?.id && !canvasFieldDismissed);
    if (previousIdentity && previousIdentity !== canvasAssignmentIdentity && canvasWasVisible) {
      if (canvasAssignmentIdentity) {
        toast.info('Your manager updated your Canvas assignment. The map now shows the current deployed area.');
        setCanvasAssignmentNotice('');
      } else {
        const notice = 'Your Canvas assignment was completed, recalled, or replaced. The old area has been removed from your map.';
        toast.info(notice);
        setCanvasAssignmentNotice(notice);
        setCanvasFieldOpen(false);
      }
    } else if (canvasAssignmentIdentity) {
      setCanvasAssignmentNotice('');
    }
    previousCanvasAssignmentIdentityRef.current = canvasAssignmentIdentity;
  }, [activeRoute?.id, canvasAssignmentIdentity, canvasAssignmentsLoading, canvasFieldDismissed, canvasFieldOpen]);

  React.useEffect(() => {
    if (!activeRoute?.id) return;
    const readyForWork = ['IN_PROGRESS', 'ACTIVE', 'PENDING'].includes(activeRouteStatus);
    const explicitlySelected = manualRouteId === activeRoute.id;
    try {
      if (readyForWork || explicitlySelected) localStorage.setItem('fk_selectedKnockRouteId', activeRoute.id);
      else localStorage.removeItem('fk_selectedKnockRouteId');
    } catch {}
  }, [activeRoute?.id, activeRouteStatus, manualRouteId]);

  const teamMemberIdsKey = allTeamMemberIds.join(',');
  React.useEffect(() => {
    if (!user) return;
    const unsubscribe = base44.entities.SavedRoute.subscribe((event) => {
      if (!event?.id) return;
      const isSelectedRoute = event.id === activeRoute?.id || event.id === manualRouteId;
      // Tenant guard: only react to create events that belong to this user/team.
      // Unscoped 'create' invalidation caused thundering-herd refetches at scale.
      const d = event.data;
      const isMine = !!d && routeIsVisibleInKnock({ ...d, id: event.id }, routeScope);
      if (isSelectedRoute) {
        queryClient.invalidateQueries({ queryKey: ['myRoutes'] });
        queryClient.invalidateQueries({ queryKey: ['routeProperties'] });
      } else if (isMine || routes.some(route => route.id === event.id)) {
        queryClient.invalidateQueries({ queryKey: ['myRoutes'] });
      }
    });
    return unsubscribe;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, activeRoute?.id, manualRouteId, queryClient, teamMemberIdsKey, routeScope, routes]);

  const activeRouteOrderKey = React.useMemo(
    () => (activeRoute?.property_hashes || []).join('|'),
    [activeRoute?.property_hashes]
  );

  // 2. Fetch Route Properties - batch filter by address_hash
  const { data: properties = [], isLoading: propsLoading, isLoadingError: propertiesLoadFailed, isPlaceholderData: propertiesPlaceholder, refetch: retryProperties } = useQuery({
    queryKey: ['routeProperties', activeRoute?.id, activeRoute?.updated_date, activeRouteOrderKey],
    refetchOnWindowFocus: true,
    // The route record changes under the rep (a manager edit, an optimization,
    // or just coming back from Maps and refetching). That changes this key, and
    // an empty cache for the new key would blank the page and remount the list
    // at stop #1. Keep showing the same route's homes while the new key loads;
    // switching to a different route still starts from a clean load.
    placeholderData: (previousData, previousQuery) => (
      previousQuery?.queryKey?.[1] === activeRoute?.id ? previousData : undefined
    ),
    queryFn: async () => {
      if (!activeRoute?.property_hashes?.length) return [];
      const hashes = activeRoute.property_hashes;

      try {
        console.log(`[RepHome] Fetching ${hashes.length} route properties from route lookup`);

        // Reuse the manager/map lookup and its in-flight/cache entry. Opening
        // Run Route must not download homes that this tab already hydrated.
        const hydratedRoute = await hydrateRouteForMap(activeRoute, user?.email);
        let bestRoute = hydratedRoute;
        let loaded = Array.isArray(hydratedRoute?.properties) ? hydratedRoute.properties : [];

        // A previously complete offline snapshot is safer than replacing the
        // route with a transient partial response. It only fills hashes that
        // are already present on this exact active route.
        if (!isRouteHydrationCacheable(hydratedRoute)) {
          const cached = await localforage.getItem(`cached_props_${activeRoute.id}`);
          if (Array.isArray(cached) && cached.length > 0) {
            if (cached.some(isRecoveryLimitedProperty)) {
              await localforage.removeItem(`cached_props_${activeRoute.id}`);
            } else {
              bestRoute = orderRouteProperties(hydratedRoute, cached);
              loaded = Array.isArray(bestRoute?.properties) ? bestRoute.properties : loaded;
            }
          }
        }
        console.log(`[RepHome] Found ${loaded.length}/${hashes.length} properties`);

        if (!hasCompleteRouteMapPoints(bestRoute)) {
          throw new Error('Some route homes could not be loaded. Please try again.');
        }

        if (isRouteHydrationCacheable(bestRoute)) {
          await localforage.setItem(`cached_props_${activeRoute.id}`, loaded).catch(cacheError => {
            console.warn('[RepHome] Could not save the offline property snapshot', cacheError);
          });
        }
        return loaded;
      } catch (e) {
        console.error("Error fetching properties", e);
        const cached = await localforage.getItem(`cached_props_${activeRoute.id}`).catch(() => null);
        if (!Array.isArray(cached) || cached.length === 0) throw e;
        if (cached.some(isRecoveryLimitedProperty)) {
          await localforage.removeItem(`cached_props_${activeRoute.id}`);
          throw e;
        }
        const cachedRoute = orderRouteProperties(activeRoute, cached);
        if (isRouteHydrationCacheable(cachedRoute)) return cachedRoute.properties;
        throw e;
      }
    },
    enabled: !!activeRoute
  });

  // Outcomes whose write has not settled yet survive any refetch that lands in
  // the meantime, so a door never flickers back to Todo under the rep.
  const withPendingOutcomes = React.useCallback((rows, addressHash = null) => {
    const unretired = collectUnretiredOutcomes(pendingOutcomesRef.current, rows, addressHash);
    return unretired.length ? [...rows, ...unretired] : rows;
  }, []);

  // 3. Fetch Interaction Logs (History for this route)
  const { data: logs = [], isLoading: logsLoading, isLoadingError: logsLoadFailed, refetch: retryLogs } = useQuery({
    queryKey: ['routeLogs', activeRoute?.id],
    queryFn: async () => {
      if (activeRoute?.property_hashes?.length > 0) {
        const ROUTE_HASH_FILTER_LIMIT = 250;
        const hashes = activeRoute.property_hashes;
        const useRemoteHashFilter = hashes.length <= ROUTE_HASH_FILTER_LIMIT;
        const [hashLogsRes, routeLogsRes] = await Promise.all([
          useRemoteHashFilter
            ? withReadDeadline(() => base44.entities.InteractionLog.filter({ address_hash: hashes }, '-created_date', 1000))
            : (user?.email
              ? withReadDeadline(() => base44.entities.InteractionLog.filter({ created_by: user.email }, '-created_date', 500))
                .then((res) => {
                  const hashSet = new Set(hashes);
                  const rows = Array.isArray(res) ? res : res?.items || [];
                  return rows.filter((log) => log?.address_hash && hashSet.has(log.address_hash));
                })
              : []),
          activeRoute.id ? withReadDeadline(() => base44.entities.InteractionLog.filter({ route_id: activeRoute.id }, '-created_date', 1000)) : []
        ]);
        const merged = [...(Array.isArray(hashLogsRes) ? hashLogsRes : hashLogsRes?.items || []), ...(Array.isArray(routeLogsRes) ? routeLogsRes : routeLogsRes?.items || [])];
        const seen = new Set();
        return withPendingOutcomes(merged.filter((log) => {
          const key = log.id || `${log.address_hash}-${log.created_date}-${log.parsed_status}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }));
      }
      if (user?.email) {
        const res = await withReadDeadline(() => base44.entities.InteractionLog.filter({ created_by: user.email }, '-created_date', 500));
        return withPendingOutcomes(Array.isArray(res) ? res : res?.items || []);
      }
      return withPendingOutcomes([]);
    },
    enabled: !!activeRoute || !!user
  });

  // Fetch ALL logs by this rep for analytics
  const { data: allMyLogs = [], isLoading: analyticsLoading, isLoadingError: analyticsLoadFailed, refetch: retryAnalytics } = useQuery({
    queryKey: ['allMyLogs', user?.email],
    queryFn: async () => {
      if (!user?.email) return [];
      const res = await withReadDeadline(() => base44.entities.InteractionLog.filter({ created_by: user.email }, '-created_date', 2000));
      return Array.isArray(res) ? res : res?.items || [];
    },
    enabled: !!user?.email && showAnalytics
  });

  // The server mutation is authoritative; cached browser billing flags never
  // prevent live Stripe verification from running. Archived routes remain
  // read-only regardless of billing state.
  const outcomeLoggingDisabled = activeRouteArchived;
  const showLimitBanner = limitDismissed;

  // REAL-TIME UPDATES: Prevent double-knocking (Team Mode)
  React.useEffect(() => {
    if (!user) return;
    const unsubscribe = base44.entities.InteractionLog.subscribe((event) => {
      if (event.type === 'create' && event.data && event.data.created_by !== user.email) {
        // If another rep knocks a door on our route, update immediately
        if (activeRoute && activeRoute.property_hashes?.includes(event.data.address_hash)) {
          queryClient.invalidateQueries({ queryKey: ['routeLogs'] });
          queryClient.invalidateQueries({ queryKey: ['routeProperties'] });
        }
      }
    });
    return unsubscribe;
  }, [user, activeRoute, queryClient]);

  // Fetch ALL logs for a selected property (for full history view - any rep, any time)
  const { data: selectedPropertyLogs = [] } = useQuery({
    queryKey: ['propertyHistory', selectedProperty?.address_hash],
    queryFn: async () => {
      if (!selectedProperty?.address_hash) return [];
      const res = await base44.entities.InteractionLog.filter(
        { address_hash: selectedProperty.address_hash },
        '-created_date', 100
      );
      return withPendingOutcomes(
        Array.isArray(res) ? res : res?.items || [],
        selectedProperty.address_hash
      );
    },
    enabled: !!selectedProperty?.address_hash
  });

  // Optimistic outcome rows are keyed by their own id so a rollback removes one
  // failed write without discarding outcomes the rep logged after it.
  const applyOptimisticLog = React.useCallback((entry) => {
    // Held until the write settles so a refetch triggered by an earlier outcome
    // cannot wipe rows whose own write is still queued behind it.
    pendingOutcomesRef.current.set(entry.id, entry);
    const insert = (old) => [...(Array.isArray(old) ? old : []), entry];
    queryClient.setQueryData(['routeLogs', activeRoute?.id], insert);
    queryClient.setQueryData(['propertyHistory', entry.address_hash], insert);
  }, [queryClient, activeRoute?.id]);

  const replaceOptimisticLog = React.useCallback((optimisticId, confirmedRow) => {
    if (!optimisticId || !confirmedRow) return;
    const swap = (old) => [
      ...(Array.isArray(old) ? old : []).filter((log) => log?.id !== optimisticId && log?.id !== confirmedRow.id),
      confirmedRow
    ];
    queryClient.setQueryData(['routeLogs', activeRoute?.id], swap);
    queryClient.setQueryData(['propertyHistory', confirmedRow.address_hash], swap);
  }, [queryClient, activeRoute?.id]);

  const dropOptimisticLog = React.useCallback((optimisticId, addressHash) => {
    if (!optimisticId) return;
    pendingOutcomesRef.current.delete(optimisticId);
    const remove = (old) => (Array.isArray(old) ? old.filter((log) => log?.id !== optimisticId) : old);
    queryClient.setQueryData(['routeLogs', activeRoute?.id], remove);
    queryClient.setQueryData(['propertyHistory', addressHash], remove);
  }, [queryClient, activeRoute?.id]);


  // Log Result Mutation
  const createLogMutation = useMutation({
    mutationFn: async (logData) => {
      const { property_snapshot, callback_contact_name, callback_contact_phone, callback_time, appointment_time, optimistic_id, ...persistedLog } = logData;
      const response = await base44.functions.invoke('recordKnockOutcome', {
        action: 'record',
        idempotency_key: createOutcomeIdempotencyKey('rep-knock'),
        interaction: {
          ...persistedLog,
          route_id: persistedLog.route_id || activeRoute?.id || null
        }
      });
      return response.data;
    },
    // The optimistic row is written at tap time by handleLog, not here: a queued
    // write can start seconds after the rep already moved on, and the door has
    // to read as done immediately.
    onError: (err, newLog) => {
      // A reverted door means the write failed; leave the reason in the console
      // so it can be read back without reproducing the tap.
      console.error('[RepHome] Outcome write failed; rolling the door back', err);
      dropOptimisticLog(newLog?.optimistic_id, newLog?.address_hash);
      const gate = getOutcomeGateFromError(err);
      if (gate) {
        setGateMode(gate);
        setShowLimitSheet(true);
        if (gate === 'limit') setLimitDismissed(true);
        return;
      }
      toast.error(
        err?.response?.data?.error
        || err?.message
        || 'Outcome could not be saved. Please try again.'
      );
    },
    onSettled: () => {
      // The optimistic row is deliberately left in place here; withPendingOutcomes
      // retires it when the refetch below actually returns the server row.
      queryClient.invalidateQueries({ queryKey: ['myLogs'] });
      queryClient.invalidateQueries({ queryKey: ['routeLogs'] });
      queryClient.invalidateQueries({ queryKey: ['allMyLogs'] });
      queryClient.invalidateQueries({ queryKey: ['propertyHistory'] });
    },
    onSuccess: async (result, logData) => {
      // Swap the authoritative row in for the optimistic sketch, so the door
      // reflects the real record and holds regardless of whether the log query
      // returns it yet.
      const confirmed = confirmOutcomeRow(
        pendingOutcomesRef.current,
        logData?.optimistic_id,
        result?.interaction
      );
      if (confirmed) replaceOptimisticLog(logData?.optimistic_id, confirmed);

      // A set (appointment-setting workspaces) books the appointment the rep
      // just made, so it shows in Appointments with the homeowner's contact.
      const appointmentSet = logData?.parsed_status === 'SOLD' && !!logData?.appointment_time;
      if ((logData?.parsed_status === 'CALLBACK' && logData?.next_eligible_date) || appointmentSet) {
        try {
          const p = logData.property_snapshot || {};
          const fullAddress = p.full_address || p.address || `${p.house_number || ''} ${p.street_name || ''}`.trim();
          if (fullAddress) {
            await base44.entities.Appointment.create({
              address_hash: logData.address_hash,
              manager_id: repManagerId,
              full_address: fullAddress,
              homeowner_name: logData.callback_contact_name || null,
              phone: logData.callback_contact_phone || null,
              scheduled_date: appointmentSet ? logData.appointment_time : logData.next_eligible_date,
              industry: 'other',
              status: 'scheduled',
              outcome: appointmentSet ? 'pending' : 'follow_up',
              route_id: result?.interaction?.route_id || logData.route_id || activeRoute?.id || null,
              assigned_rep: teamMember?.id || user?.id || null,
              assigned_rep_name: teamMember?.name || user?.full_name || null,
              zip_code: p.zip_code || p.zip || null,
              lat: p.lat || null,
              lng: p.lng || null,
              notes: logData.raw_input_text || (appointmentSet ? 'Appointment set from Run Route' : 'Callback scheduled from Run Route')
            });
            queryClient.invalidateQueries({ queryKey: ['appointments'] });
          }
        } catch (error) {
          console.error('Interaction saved, but callback appointment creation failed', error);
          toast.warning(appointmentSet
            ? 'Set saved, but the appointment could not be added to Appointments.'
            : 'Outcome saved, but the callback could not be added to Appointments.');
        }
      }

      if (Number.isFinite(result?.outcomes_logged)) {
        queryClient.setQueryData(['user'], (current) => ({
          ...(current || user || {}),
          outcomes_logged: result.outcomes_logged
        }));
      }
    }
  });

  const clearDecisionMutation = useMutation({
    mutationFn: async (log) => {
      if (activeRouteArchived) throw new Error('Archived routes are read-only.');
      const response = await base44.functions.invoke('recordKnockOutcome', {
        action: 'clear_decision',
        idempotency_key: createOutcomeIdempotencyKey('clear-decision'),
        interaction: {
          address_hash: log.address_hash,
          raw_input_text: 'Decision cleared — moved back to Todo',
          parsed_status: 'ELIGIBLE',
          counts_as_knock: false,
          workflow_action: 'CLEAR_TO_TODO',
          workflow_bucket: 'TODO',
          route_id: log.route_id || activeRoute?.id || null,
          gps_proof_lat: selectedProperty?.lat,
          gps_proof_lng: selectedProperty?.lng,
          gps_accuracy: 0
        }
      });
      return response.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['routeLogs'] });
      queryClient.invalidateQueries({ queryKey: ['allMyLogs'] });
      queryClient.invalidateQueries({ queryKey: ['propertyHistory'] });
      toast.success('Moved back to Todo');
    }
  });

  // Add a house the rep found in the field to the route they are walking.
  // The server checks the rep is assigned to the route and the house is in
  // the team's records; the app only picks where it lands (nearest gap).
  const canAddStopsToActiveRoute = Boolean(activeRoute?.id)
    && activeRouteBelongsToCurrentUser
    && !activeRouteArchived
    && !activeRouteCompleted;
  const addStopMutation = useMutation({
    mutationFn: async (property) => {
      const routeHashes = new Set((activeRoute?.property_hashes || []).map(String));
      const placement = chooseInsertionPoint(
        routeProperties,
        property,
        (stop) => propertyRouteAliases(stop).find((alias) => routeHashes.has(alias))
      );
      const response = await base44.functions.invoke('addStopToRoute', {
        route_id: activeRoute.id,
        address_hash: property?.address_hash,
        legacy_hash: property?.legacy_hash || undefined,
        ...(placement ? { after_hash: placement.afterHash, added_miles: placement.addedMiles } : {}),
      });
      return response?.data || {};
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: ['myRoutes'] });
      if (data.already_on_route) {
        toast.info('This house is already on your route.');
      } else {
        toast.success(`Added to ${activeRoute?.name || 'your route'}.`);
      }
    },
    onError: (error) => {
      toast.error(error?.response?.data?.message || error?.message || 'This house could not be added to your route.');
    },
  });
  const addPropertyToActiveRoute = React.useCallback((property) => {
    if (!canAddStopsToActiveRoute || !property || addStopMutation.isPending) return;
    addStopMutation.mutate(property);
  }, [addStopMutation, canAddStopsToActiveRoute]);

  // Complete Route Mutation
  const completeRouteMutation = useMutation({
    mutationFn: (routeId) => base44.entities.SavedRoute.update(routeId, {
      status: 'COMPLETED'
    }),
    onMutate: async (routeId) => {
      await queryClient.cancelQueries({ queryKey: myRoutesQueryKey });
      const cachedRoutes = queryClient.getQueryData(myRoutesQueryKey);
      const previousRoutes = Array.isArray(cachedRoutes) ? cachedRoutes : routes;
      const previousManualRouteId = manualRouteId;
      const previousUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      let previousStoredRouteId = null;
      try { previousStoredRouteId = localStorage.getItem('fk_selectedKnockRouteId'); } catch {}

      queryClient.setQueryData(myRoutesQueryKey, previousRoutes.map((route) => (
        route.id === routeId ? { ...route, status: 'COMPLETED' } : route
      )));
      setManualRouteId(null);
      try { localStorage.removeItem('fk_selectedKnockRouteId'); } catch {}
      // A finished route has no place to come back to.
      try { clearRunRoutePosition(localStorage, routeId); } catch {}
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.delete('route');
      window.history.replaceState({}, '', `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`);

      return { previousRoutes, previousManualRouteId, previousStoredRouteId, previousUrl };
    },
    onError: (error, _routeId, context) => {
      if (context?.previousRoutes) queryClient.setQueryData(myRoutesQueryKey, context.previousRoutes);
      setManualRouteId(context?.previousManualRouteId || null);
      try {
        if (context?.previousStoredRouteId) {
          localStorage.setItem('fk_selectedKnockRouteId', context.previousStoredRouteId);
        } else {
          localStorage.removeItem('fk_selectedKnockRouteId');
        }
      } catch {}
      if (context?.previousUrl) window.history.replaceState({}, '', context.previousUrl);
      toast.error(error?.message || 'The route could not be completed. Please try again.');
    },
    onSuccess: async () => {
      try {
        const completedRoutes = queryClient.getQueryData(myRoutesQueryKey);
        if (Array.isArray(completedRoutes)) {
          await localforage.setItem(routeCacheKey, completedRoutes);
        }
      } catch (cacheError) {
        console.warn('[RepHome] Could not update the offline route cache after completion', cacheError);
      }
      toast.success('Route completed.');
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['myRoutes'] });
    }
  });

  // Hydrate Route with Property Data & Status
  const routeProperties = useMemo(() => {
    if (!activeRoute || routesLoading || !properties.length) return [];

    const byHash = new Map();
    properties.forEach((p) => {
      if (p.address_hash) byHash.set(p.address_hash, p);
      if (p.legacy_hash) byHash.set(p.legacy_hash, p);
    });

    const rerunCreatedAt = activeRoute?.metadata?.rerun_created_at ? new Date(activeRoute.metadata.rerun_created_at).getTime() : null;
    const logsByHash = indexRouteLogs(logs);

    const orderedProps = (activeRoute.property_hashes || []).
    map((hash) => byHash.get(hash)).
    filter(Boolean).
    map((p) => {
      const pLogs = logsForRouteProperty(logsByHash, p, { routeId: activeRoute.id, rerunCreatedAt });
      const derivedStatus = determineEffectiveStatus(p, pLogs);
      const latestLog = getLatestInteractionLog(pLogs);
      const status = resolveWorkflowEffectiveStatus(derivedStatus, pLogs);
      return {
        ...p,
        effective_status: status,
        workflow_bucket: getWorkflowBucketFromLogs(pLogs),
        workflow_action: latestLog?.workflow_action || null,
        ...(showUploadAge ? { uploaded_age_days: uploadAgeDays(stopUploadedAt(activeRoute, p)) } : {}),
      };
    });

    // SavedRoute.property_hashes is the source of truth. Checklist/Optimize writes this order,
    // so Run Route must preserve it exactly instead of applying another local reorder.
    return orderedProps;
  }, [activeRoute, properties, logs, showUploadAge]);

  const expectedRoutePropertyCount = activeRoute?.property_hashes?.length || 0;
  const routeHydrationComplete = expectedRoutePropertyCount === 0 || (
    routeProperties.length === expectedRoutePropertyCount
    && routeProperties.every(isValidRoutePoint)
    && !routeProperties.some(isRecoveryLimitedProperty)
  );


  React.useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const focusHash = params.get('focus');
    if (!focusHash || appointmentRunFocusHandledRef.current || !routeProperties.length) return;

    const index = routeProperties.findIndex((property) =>
      property.address_hash === focusHash ||
      property.legacy_hash === focusHash ||
      property.id === focusHash
    );

    appointmentRunFocusHandledRef.current = true;
    if (index >= 0) {
      const property = routeProperties[index];
      setFilterStatus('all');
      setSearchQuery('');
      setSelectedProperty(property);
      setSelectedPropertyIndex(index);
      setFocusProperty(property);
      setShowMap(true);
      toast.success('Opened appointment route');
    } else {
      toast.error('Opened route, but this appointment address was not found on it.');
    }

    if (activeRoute?.id) {
      window.history.replaceState({}, '', `${window.location.pathname}?route=${encodeURIComponent(activeRoute.id)}`);
    }
  }, [routeProperties, activeRoute?.id]);

  // Put the rep back where they were on this route after the page reloaded
  // behind an app switch: the same tab, the house card they had open, and the
  // list scrolled to the stop they were working. Runs once per route per mount,
  // after the homes are loaded, and yields to an appointment deep link.
  React.useEffect(() => {
    const routeId = activeRoute?.id;
    if (!routeId || !routeProperties.length || restoredPositionRouteIdRef.current === routeId) return;
    restoredPositionRouteIdRef.current = routeId;
    pendingScrollStopKeyRef.current = null;
    if (appointmentRunFocusHandledRef.current) return;
    let saved = null;
    try { saved = readRunRoutePosition(localStorage, routeId); } catch {}
    if (!saved) return;
    if (saved.filterStatus) setFilterStatus(saved.filterStatus);
    if (saved.todoRouteTypes?.length) setTodoRouteTypes(saved.todoRouteTypes);
    if (saved.openStopKey) {
      const index = routeProperties.findIndex((property) => getRouteStopKey(property) === saved.openStopKey);
      if (index >= 0) {
        setSelectedProperty(routeProperties[index]);
        setSelectedPropertyIndex(index);
      }
    }
    lastStopKeyRef.current = saved.openStopKey || saved.stopKey || null;
    pendingScrollStopKeyRef.current = saved.openStopKey || saved.stopKey || null;
  }, [routeProperties, activeRoute?.id]);

  // The remembered position follows the rep: the card they open, the tab they
  // pick, the Todo filters. Nothing is written until the restore above has had
  // its turn, so a fresh mount cannot overwrite the saved place with defaults.
  const selectedStopKey = selectedProperty ? getRouteStopKey(selectedProperty) : '';
  React.useEffect(() => {
    if (selectedStopKey) lastStopKeyRef.current = selectedStopKey;
  }, [selectedStopKey]);
  React.useEffect(() => {
    const routeId = activeRoute?.id;
    if (!routeId || restoredPositionRouteIdRef.current !== routeId) return;
    try {
      writeRunRoutePosition(localStorage, {
        routeId,
        stopKey: lastStopKeyRef.current,
        openStopKey: selectedStopKey || null,
        filterStatus,
        todoRouteTypes,
      });
    } catch {}
  }, [activeRoute?.id, selectedStopKey, filterStatus, todoRouteTypes]);

  // Going to the background with no card open: remember the first stop still
  // on screen, so plain scrolling survives a reload too.
  React.useEffect(() => {
    const rememberVisibleStop = () => {
      if (document.visibilityState !== 'hidden') return;
      const routeId = activeRoute?.id;
      if (!routeId || restoredPositionRouteIdRef.current !== routeId || selectedStopKey) return;
      const list = routeStopListRef.current;
      const scroller = list?.parentElement;
      if (!list || !scroller) return;
      const listTop = scroller.getBoundingClientRect().top;
      const stops = [...list.querySelectorAll('[data-route-stop-hash]')].map((node) => {
        const rect = node.getBoundingClientRect();
        return { key: node.dataset.routeStopHash, top: rect.top, bottom: rect.bottom };
      });
      const visibleKey = firstVisibleStopKey(stops, listTop);
      if (!visibleKey) return;
      lastStopKeyRef.current = visibleKey;
      try {
        writeRunRoutePosition(localStorage, { routeId, stopKey: visibleKey, openStopKey: null, filterStatus, todoRouteTypes });
      } catch {}
    };
    document.addEventListener('visibilitychange', rememberVisibleStop);
    window.addEventListener('pagehide', rememberVisibleStop);
    return () => {
      document.removeEventListener('visibilitychange', rememberVisibleStop);
      window.removeEventListener('pagehide', rememberVisibleStop);
    };
  }, [activeRoute?.id, selectedStopKey, filterStatus, todoRouteTypes]);

  // Funnel counts are views of the route, not mutually exclusive workflow stages.
  // Todo intentionally keeps every opportunity except closed-won and closed-lost.
  const stats = useMemo(() => {
    const total = expectedRoutePropertyCount || routeProperties.length;
    if (!total) return { total: 0, done: 0, todo: 0, sold: 0, percent: 0 };
    const sold = routeProperties.filter((p) => p.effective_status === 'SOLD').length;
    const done = routeProperties.filter((p) => ['SOLD', 'HARD_NO', 'NOT_QUALIFIED'].includes(p.effective_status)).length;
    const todo = routeProperties.filter((p) => !['SOLD', 'HARD_NO', 'NOT_QUALIFIED'].includes(p.effective_status)).length;
    return {
      total,
      done,
      todo,
      sold,
      percent: Math.round(done / total * 100)
    };
  }, [expectedRoutePropertyCount, routeProperties]);

  const todoRouteTypeCounts = useMemo(
    () => countTodoRouteFilters(routeProperties),
    [routeProperties]
  );

  const filteredProperties = useMemo(() => {
    return routeProperties.filter((p) => {
      // Search filter
      if (searchQuery) {
        const searchLower = searchQuery.toLowerCase();
        const address = `${p.house_number} ${p.street_name}`.toLowerCase();
        if (!address.includes(searchLower)) return false;
      }

      // Sold date filter — filter by how recently the property was sold
      if (soldDateFilter !== 'all' && p.sold_date) {
        const soldDate = new Date(p.sold_date);
        if (!isNaN(soldDate.getTime())) {
          const now = new Date();
          let cutoff;
          switch (soldDateFilter) {
            case '1w':cutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);break;
            case '2w':cutoff = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);break;
            case '1m':cutoff = new Date(now.setMonth(now.getMonth() - 1));break;
            case '3m':cutoff = new Date(new Date().setMonth(new Date().getMonth() - 3));break;
            case '6m':cutoff = new Date(new Date().setMonth(new Date().getMonth() - 6));break;
            case '9m':cutoff = new Date(new Date().setMonth(new Date().getMonth() - 9));break;
            case '1y':cutoff = new Date(new Date().setFullYear(new Date().getFullYear() - 1));break;
            default:cutoff = null;
          }
          if (cutoff && soldDate < cutoff) return false;
        }
      }

      if (showUploadAge && !matchesUploadAge(p.uploaded_age_days, uploadAgeFilter)) return false;

      // Sales-funnel views: Todo keeps every non-terminal opportunity, Done
      // contains only closed-won and closed-lost outcomes.
      if (filterStatus === 'todo') return matchesTodoRouteFilters(p, todoRouteTypes);
      if (filterStatus === 'done') return ['SOLD', 'HARD_NO', 'NOT_QUALIFIED'].includes(p.effective_status);
      if (filterStatus === 'sold') return p.effective_status === 'SOLD';
      return true;
    });
  }, [routeProperties, filterStatus, searchQuery, soldDateFilter, todoRouteTypes, showUploadAge, uploadAgeFilter]);

  const visiblePropertyKeys = useMemo(
    () => getVisiblePropertyKeys(filteredProperties),
    [filteredProperties]
  );

  // Not Qualified doors stay on the route for the record but leave the walking
  // order: no stop number, no place in the middle of the list, off the line.
  const walkingStopNumberByKey = useMemo(
    () => walkingStopNumbers(routeProperties, getPropertySelectionKey),
    [routeProperties]
  );
  const walkingStopCount = walkingStopNumberByKey.size;
  const listedStops = useMemo(() => splitWalkingOrder(filteredProperties), [filteredProperties]);
  const visibleWalkingStops = useMemo(
    () => listedStops.walking.slice(0, visibleStopCount),
    [listedStops.walking, visibleStopCount]
  );
  const hiddenWalkingCount = Math.max(0, listedStops.walking.length - visibleWalkingStops.length);

  React.useEffect(() => {
    setVisibleStopCount(INITIAL_VISIBLE_STOPS);
  }, [activeRoute?.id, filterStatus, searchQuery, soldDateFilter, todoRouteTypes, uploadAgeFilter]);

  React.useEffect(() => {
    if (hiddenWalkingCount === 0) return undefined;
    const sentinel = loadMoreSentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') return undefined;
    const root = routeStopListRef.current?.parentElement || null;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisibleStopCount((count) => Math.min(listedStops.walking.length, count + VISIBLE_STOPS_STEP));
      }
    }, { root, rootMargin: '400px 0px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hiddenWalkingCount, listedStops.walking.length, visibleStopCount]);
  // The Done tab is where a rep looks for closed doors, so it shows them open.
  const keptOnFileOpen = showKeptOnFile || filterStatus === 'done';

  // Scroll the remembered stop into view once the restored tab has rendered.
  // A stop that left the current tab (it was just knocked) hands over to the
  // next visible stop in route order, which is where the rep was heading.
  React.useEffect(() => {
    const stopKey = pendingScrollStopKeyRef.current;
    if (!stopKey || !filteredProperties.length) return undefined;
    pendingScrollStopKeyRef.current = null;
    const targetKey = findRestoreStopKey(
      routeProperties.map(getRouteStopKey),
      filteredProperties.map(getRouteStopKey),
      stopKey
    );
    if (!targetKey) return undefined;
    const frame = window.requestAnimationFrame(() => {
      const node = [...(routeStopListRef.current?.querySelectorAll('[data-route-stop-hash]') || [])]
        .find((candidate) => candidate.dataset.routeStopHash === targetKey);
      node?.scrollIntoView({ block: 'center' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [filteredProperties, routeProperties]);
  const selectedProperties = useMemo(
    () => routeProperties.filter((property) => selectedPropertyKeys.has(getPropertySelectionKey(property))),
    [routeProperties, selectedPropertyKeys]
  );
  const allVisibleSelected = visiblePropertyKeys.length > 0
    && visiblePropertyKeys.every((key) => selectedPropertyKeys.has(key));

  React.useEffect(() => {
    setSelectedPropertyKeys(new Set());
    setNavigationSession(null);
    setNavigationError('');
  }, [activeRoute?.id]);

  React.useEffect(() => {
    setSelectedPropertyKeys((previous) => {
      const next = filterStatus === 'done'
        ? pruneSelectionToProperties(previous, filteredProperties)
        : new Set();
      return selectionsEqual(previous, next) ? previous : next;
    });
  }, [filterStatus, filteredProperties]);

  const invalidateBulkWorkflowQueries = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: ['myRoutes'] }),
    queryClient.invalidateQueries({ queryKey: ['savedRoutes'] }),
    queryClient.invalidateQueries({ queryKey: ['routeProperties'] }),
    queryClient.invalidateQueries({ queryKey: ['routeLogs'] }),
    queryClient.invalidateQueries({ queryKey: ['allMyLogs'] }),
    queryClient.invalidateQueries({ queryKey: ['myLogs'] }),
    queryClient.invalidateQueries({ queryKey: ['propertyHistory'] }),
    queryClient.invalidateQueries({ queryKey: ['interactionLogs'] }),
    queryClient.invalidateQueries({ queryKey: ['teamLogs'] }),
    queryClient.invalidateQueries({ queryKey: ['appointments'] }),
  ]);

  const bulkActionMutation = useMutation({
    mutationFn: async ({ action, properties: targetProperties, idempotencyKey }) => {
      if (!activeRoute?.id) throw new Error('No active route is available.');
      if (activeRouteArchived) throw new Error('Archived routes are read-only.');
      if (!routeHydrationComplete) {
        throw new Error(`Route recovery is incomplete (${routeProperties.length}/${expectedRoutePropertyCount} homes loaded). Refresh before changing this route.`);
      }
      if (!targetProperties?.length) throw new Error('Select at least one route stop.');

      if (action === ROUTE_BULK_ACTIONS.DELETE) {
        const latestRouteResult = await base44.entities.SavedRoute.filter({ id: activeRoute.id }, '-updated_date', 1);
        const latestRoute = Array.isArray(latestRouteResult) ? latestRouteResult[0] : latestRouteResult?.items?.[0];
        if (!latestRoute) throw new Error('This saved route could not be refreshed before deletion.');

        const { remainingHashes, removedHashes, unmatchedSelectionKeys } = removeSelectedRouteStops(
          latestRoute.property_hashes || [],
          targetProperties
        );
        if (unmatchedSelectionKeys.length > 0) {
          throw new Error('The route changed before every selected stop could be matched. Refresh and try again.');
        }
        if (!removedHashes.length) throw new Error('The selected stops were not found on this saved route.');

        const nextMetrics = {
          ...(latestRoute.metrics || {}),
          house_count: remainingHashes.length,
        };
        const { orderedProperties: remainingRouteProperties, unmatchedHashes } = orderRoutePropertiesByHashes(
          remainingHashes,
          routeProperties
        );
        const allRemainingCoordinatesAvailable = unmatchedHashes.length === 0
          && remainingRouteProperties.every(isValidRoutePoint);
        if (remainingHashes.length === 0) {
          nextMetrics.distance = 0;
        } else if (allRemainingCoordinatesAvailable) {
          const originMode = String(latestRoute.route_origin_mode || 'none').toLowerCase();
          const savedStart = isValidRoutePoint(latestRoute.start_location) ? latestRoute.start_location : null;
          const savedEnd = isValidRoutePoint(latestRoute.end_location) ? latestRoute.end_location : null;
          const homeBase = isValidRoutePoint(user?.home_base) ? user.home_base : null;
          let distanceBounds = null;

          if (originMode === 'anchor_round_trip') {
            const response = await base44.functions.invoke('manageRepAnchors', { action: 'get_route', route_id: latestRoute.id });
            if (!isValidRoutePoint(response.data.anchor)) throw new Error('The route anchor is unavailable. Ask your manager to configure it.');
            distanceBounds = { startLocation: response.data.anchor, endLocation: response.data.anchor };
          } else if (originMode === 'home_round_trip' && homeBase) {
            distanceBounds = { startLocation: homeBase, endLocation: homeBase };
          } else if (originMode === 'current_to_home') {
            const endLocation = savedEnd || homeBase;
            if (savedStart && endLocation) distanceBounds = { startLocation: savedStart, endLocation };
          } else if (savedStart && savedEnd) {
            distanceBounds = { startLocation: savedStart, endLocation: savedEnd };
          } else {
            distanceBounds = {};
          }

          if (distanceBounds) {
            nextMetrics.distance = Math.round(calculateRouteDistanceMiles(
              remainingRouteProperties,
              distanceBounds
            ) * 100) / 100;
          }
        }

        await base44.entities.SavedRoute.update(activeRoute.id, {
          property_hashes: remainingHashes,
          metrics: nextMetrics,
        });
        return { action, count: removedHashes.length };
      }

      const routeHashSet = new Set((activeRoute.property_hashes || []).map(String));
      const requestedTransitions = buildWorkflowTransitionLogs(targetProperties, action, {
        routeId: activeRoute.id,
      }).map((transition, index) => ({
        ...transition,
        address_hash: getPropertyAliases(targetProperties[index])
          .find((alias) => routeHashSet.has(alias))
          || transition.address_hash,
      }));
      const transitionLogs = [...new Map(
        requestedTransitions.map((transition) => [transition.address_hash, transition])
      ).values()];
      if (!idempotencyKey) throw new Error('This workflow update is missing its retry key.');
      const batchSize = 500;
      let completedCount = 0;
      for (let index = 0; index < transitionLogs.length; index += batchSize) {
        const batch = transitionLogs.slice(index, index + batchSize);
        try {
          const response = await base44.functions.invoke('recordKnockOutcome', {
            action: 'workflow_transition',
            route_id: activeRoute.id,
            address_hashes: batch.map((transition) => transition.address_hash),
            workflow_action: batch[0].workflow_action,
            idempotency_key: `${idempotencyKey}:${Math.floor(index / batchSize)}`,
          });
          const updatedCount = Number(response?.data?.updated_count);
          completedCount += Number.isFinite(updatedCount) ? updatedCount : batch.length;
        } catch (error) {
          const wrappedError = new Error(
            error?.response?.data?.error
            || error?.message
            || 'The workflow update could not be saved.'
          );
          wrappedError.completedCount = completedCount;
          throw wrappedError;
        }
      }
      return { action, count: completedCount };
    },
    onSuccess: async ({ action, count }) => {
      bulkWorkflowRetryRef.current = null;
      setSelectedPropertyKeys(new Set());
      await invalidateBulkWorkflowQueries();

      if (action === ROUTE_BULK_ACTIONS.TODO) {
        setFilterStatus('todo');
        toast.success(`${count} stop${count === 1 ? '' : 's'} moved to Todo`);
      } else if (action === ROUTE_BULK_ACTIONS.CALLBACK) {
        setFilterStatus('todo');
        setTodoRouteTypes((current) => current.includes('CALLBACK') ? current : [...current, 'CALLBACK']);
        toast.success(`${count} stop${count === 1 ? '' : 's'} moved to Callback`);
      } else if (action === ROUTE_BULK_ACTIONS.RE_KNOCK) {
        setFilterStatus('todo');
        toast.success(`${count} stop${count === 1 ? '' : 's'} queued for Re-Knock`);
      } else if (action === ROUTE_BULK_ACTIONS.DELETE) {
        toast.success(`${count} stop${count === 1 ? '' : 's'} removed from this route. History was preserved.`);
      }
    },
    onError: async (error) => {
      if (error?.completedCount > 0) {
        await invalidateBulkWorkflowQueries();
        toast.error(`${error.completedCount} stop${error.completedCount === 1 ? '' : 's'} updated before the request failed. The route was refreshed.`);
        return;
      }
      toast.error(error?.message || 'The selected stops could not be updated.');
    },
  });

  const knockWindow = getKnockWindowLabel(new Date());

  const remainingNavigationStops = routeProperties.filter(
    (property) => matchesTodoRouteFilters(property, todoRouteTypes)
  );
  const navigationProgress = getNavigationSessionProgress(
    navigationSession?.routeId === activeRoute?.id ? navigationSession : null,
    remainingNavigationStops
  );
  const hasNextNavigationBatch = navigationProgress.canAdvance;
  const canResumeNavigationBatch = navigationProgress.canResume;

  const handleStartRouteNavigation = () => {
    setNavigationError('');
    if (activeRouteArchived) {
      setNavigationError('Archived routes are read-only and cannot be started.');
      return;
    }
    if (!routeHydrationComplete) {
      setNavigationError(`Route recovery is incomplete (${routeProperties.length}/${expectedRoutePropertyCount} homes loaded). Refresh before starting navigation.`);
      return;
    }
    try {
      if (canResumeNavigationBatch) {
        const resumePlan = getRouteNavigationPlan(navigationProgress.remainingStops, navigationApp, {
          startDelaySeconds: 0,
          routingMetadata: activeRoute?.metadata?.routing,
        });
        openNavigationBatch(resumePlan, 0);
        return;
      }

      if (hasNextNavigationBatch) {
        const continuationPlan = getRouteNavigationPlan(navigationProgress.continuationStops, navigationApp, {
          startDelaySeconds: 0,
          routingMetadata: activeRoute?.metadata?.routing,
        });
        if (!continuationPlan.batches.length) return;
        const nextSession = { routeId: activeRoute?.id, plan: continuationPlan, batchIndex: 0 };
        setNavigationSession(nextSession);
        openNavigationBatch(continuationPlan, 0);
        return;
      }

      const plan = getRouteNavigationPlan(remainingNavigationStops, navigationApp, { startDelaySeconds: 0, routingMetadata: activeRoute?.metadata?.routing });
      if (!plan.batches.length) return;
      const nextSession = { routeId: activeRoute?.id, plan, batchIndex: 0 };
      setNavigationSession(nextSession);
      openNavigationBatch(plan, 0);
    } catch (error) {
      setNavigationError(error?.message || 'This route could not be opened in maps.');
    }
  };

  const warmGpsFix = React.useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (position) => {
        gpsFixRef.current = {
          gps_proof_lat: position.coords.latitude,
          gps_proof_lng: position.coords.longitude,
          gps_accuracy: position.coords.accuracy,
          capturedAt: Date.now(),
        };
      },
      () => {},
      { enableHighAccuracy: true, timeout: 10000, maximumAge: GPS_FIX_MAX_AGE_MS }
    );
  }, []);

  // Opening a house card is the cue that an outcome tap is coming next.
  const selectedPropertyHash = selectedProperty?.address_hash;
  React.useEffect(() => {
    if (!selectedPropertyHash) return;
    warmGpsFix();
  }, [selectedPropertyHash, warmGpsFix]);

  const resolveGpsProof = React.useCallback(async (prop) => {
    const fallback = {
      gps_proof_lat: prop?.lat ?? null,
      gps_proof_lng: prop?.lng ?? null,
      gps_accuracy: 0,
    };

    const cached = gpsFixRef.current;
    if (cached && Date.now() - cached.capturedAt < GPS_FIX_MAX_AGE_MS) {
      warmGpsFix();
      return {
        gps_proof_lat: cached.gps_proof_lat,
        gps_proof_lng: cached.gps_proof_lng,
        gps_accuracy: cached.gps_accuracy,
      };
    }

    if (typeof navigator === 'undefined' || !navigator.geolocation) return fallback;

    // The radio never holds the write hostage: after a short wait the outcome
    // saves against the property coordinates while the fix keeps warming.
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const timer = setTimeout(() => finish(fallback), GPS_FIX_WAIT_MS);

      navigator.geolocation.getCurrentPosition(
        (position) => {
          const proof = {
            gps_proof_lat: position.coords.latitude,
            gps_proof_lng: position.coords.longitude,
            gps_accuracy: position.coords.accuracy,
          };
          gpsFixRef.current = { ...proof, capturedAt: Date.now() };
          clearTimeout(timer);
          finish(proof);
        },
        () => {
          clearTimeout(timer);
          finish(fallback);
        },
        { enableHighAccuracy: true, timeout: GPS_FIX_WAIT_MS, maximumAge: GPS_FIX_MAX_AGE_MS }
      );
    });
  }, [warmGpsFix]);

  const handleSelectProperty = React.useCallback((property, index) => {
    setSelectedProperty(property);
    setSelectedPropertyIndex(index);
  }, []);

  const scrollToNextRouteProperty = React.useCallback((property) => {
    const currentIndex = routeProperties.findIndex((routeProperty) =>
      routeProperty.address_hash === property.address_hash
      || routeProperty.id === property.id
    );
    if (currentIndex < 0) return;
    let nextVisibleKey = null;
    for (let index = currentIndex + 1; index < routeProperties.length; index += 1) {
      if (!walkingStopNumberByKey.has(getPropertySelectionKey(routeProperties[index]))) continue;
      nextVisibleKey = getPropertySelectionKey(routeProperties[index]);
      break;
    }
    if (nextVisibleKey) {
      const nextVisibleIdx = listedStops.walking.findIndex(
        (stop) => getPropertySelectionKey(stop) === nextVisibleKey
      );
      if (nextVisibleIdx >= visibleStopCount) {
        setVisibleStopCount((count) => Math.max(count, nextVisibleIdx + 40));
      }
    }
    window.setTimeout(() => {
      const renderedStops = [...document.querySelectorAll('[data-route-stop-hash]')];
      for (let index = currentIndex + 1; index < routeProperties.length; index += 1) {
        if (!walkingStopNumberByKey.has(getPropertySelectionKey(routeProperties[index]))) continue;
        const nextHash = routeProperties[index].address_hash || routeProperties[index].id;
        const nextStop = renderedStops.find((node) => node.dataset.routeStopHash === String(nextHash));
        if (!nextStop) continue;
        nextStop.scrollIntoView({ behavior: 'smooth', block: 'center' });
        break;
      }
    }, 80);
  }, [routeProperties, walkingStopNumberByKey, listedStops.walking, visibleStopCount]);

  const handleTogglePropertySelection = React.useCallback((property) => {
    if (activeRouteArchived || bulkActionMutation.isPending) return;
    setSelectedPropertyKeys((previous) => togglePropertySelection(previous, property));
  }, [activeRouteArchived, bulkActionMutation.isPending]);

  if (userLoading || routeIdentityLoading || teamMembersLoading || routesLoading || propsLoading || logsLoading || (!activeRoute && canvasAssignmentsLoading)) {
    // Wait for route identity and data without flashing a loader or empty-route state.
    return <div className="h-screen w-full bg-black" aria-hidden="true" />;
  }

  if (userLoadFailed || routesLoadFailed || propertiesLoadFailed || logsLoadFailed) {
    return (
      <div className="flex h-screen items-center justify-center bg-black p-6 text-center text-white">
        <div className="max-w-sm">
          <h1 className="text-xl font-bold">Route data temporarily unavailable</h1>
          <p className="mt-3 text-sm text-gray-400">We could not finish loading your route. Check your connection and try again.</p>
          <Button className="mt-5 bg-[#2EEB57] font-bold text-black" onClick={() => {
            if (userLoadFailed) retryUser();
            if (routesLoadFailed) retryRoutes();
            if (propertiesLoadFailed) retryProperties();
            if (logsLoadFailed) retryLogs();
          }}>Try Again</Button>
        </div>
      </div>
    );
  }

  if (canvasAssignments.length > 0 && (canvasFieldOpen || (!activeRoute && !canvasFieldDismissed))) {
    const hasResidentialCanvas = residentialCanvasAssignments.length > 0;
    const hasLegacyCanvas = legacyCanvasAssignments.length > 0;
    if (hasResidentialCanvas && hasLegacyCanvas && !canvasFieldMode) {
      return <div className="flex h-screen flex-col items-center justify-center bg-black p-6 text-white"><Navigation className="h-11 w-11 text-purple-300" /><h1 className="mt-4 text-xl font-black">Choose Canvas assignments</h1><p className="mt-2 max-w-sm text-center text-sm text-gray-400">Your team has both current residential territories and legacy Canvas areas. Both remain available.</p><div className="mt-6 w-full max-w-sm space-y-3"><Button onClick={() => setCanvasFieldMode('residential')} className="h-14 w-full bg-purple-600 text-sm font-black text-white">Residential street territories · {residentialCanvasAssignments.length}</Button><Button onClick={() => setCanvasFieldMode('legacy')} className="h-14 w-full border border-white/15 bg-white/10 text-sm font-black text-white">Legacy Canvas areas · {legacyCanvasAssignments.length}</Button><Button onClick={() => { setCanvasFieldOpen(false); setCanvasFieldDismissed(true); }} className="h-11 w-full bg-transparent text-gray-400">Back to routes</Button></div></div>;
    }
    if (hasResidentialCanvas && (!hasLegacyCanvas || canvasFieldMode === 'residential')) {
      return <CanvasResidentialFieldView
        assignments={residentialCanvasAssignments}
        rejectedDeployments={canvasAssignmentPackage?.rejected_deployments || 0}
        user={user}
        navigationApp={navigationApp}
        onClose={() => { setCanvasFieldMode(null); setCanvasFieldOpen(false); setCanvasFieldDismissed(true); }}
      />;
    }
    return <CanvasFieldView
      assignments={legacyCanvasAssignments}
      truncated={canvasAssignmentPackage?.truncated === true}
      rejectedDeployments={canvasAssignmentPackage?.rejected_deployments || 0}
      user={user}
      navigationApp={navigationApp}
      fieldRoutesCapability={fieldRoutesCapability}
      fieldRoutesPendingBySource={fieldRoutesPendingBySource}
      fieldRoutesPendingDeviceCount={fieldRoutesPendingDeviceCount}
      onDiscardFieldRoutesDeviceAttention={discardFieldRoutesDeviceAttention}
      onScheduleFieldRoutesInspection={submitFieldRoutesInspection}
      onClose={() => { setCanvasFieldMode(null); setCanvasFieldOpen(false); setCanvasFieldDismissed(true); }}
    />;
  }

  if (!activeRoute) {
    return (
      <div className="flex h-screen flex-col items-center justify-center bg-black text-white p-6 text-center">
                <div className="w-20 h-20 bg-white/[0.04] border border-white/10 rounded-3xl flex items-center justify-center mb-6 shadow-[0_0_40px_rgba(46,235,87,0.12)]">
                    <Navigation className="w-10 h-10 text-[#2EEB57]" />
                </div>
                <h1 className="text-2xl font-bold mb-2">
                    {routeIdentityUnavailable ? 'Routes Temporarily Unavailable' : 'No Active Routes'}
                </h1>
                <p className="text-gray-400 mb-8 max-w-xs">
                    {routeIdentityUnavailable
                      ? 'We could not verify your team profile. Your saved route cache was preserved; try again when your connection is stable.'
                      : "You don't have any routes assigned yet. Ask your manager to assign one, or check back later."}
                </p>
                {canvasAssignmentNotice && (
                  <p className="mb-4 max-w-sm rounded-xl border border-purple-400/25 bg-purple-500/10 p-3 text-xs text-purple-100">
                    {canvasAssignmentNotice}
                  </p>
                )}
                {canvasAssignmentsUnavailable && (
                  <p className="mb-4 max-w-sm rounded-xl border border-amber-400/20 bg-amber-400/10 p-3 text-xs text-amber-200">
                    Canvas assignments are temporarily unavailable. No local or name-matched assignment was substituted.
                  </p>
                )}
                {Number(canvasAssignmentPackage?.rejected_deployments) > 0 && (
                  <p className="mb-4 max-w-sm rounded-xl border border-red-400/20 bg-red-400/10 p-3 text-xs text-red-200">
                    The server rejected {canvasAssignmentPackage.rejected_deployments} Canvas deployment{canvasAssignmentPackage.rejected_deployments === 1 ? '' : 's'} because its signed plan snapshot failed verification. Ask your manager to deploy a fresh plan.
                  </p>
                )}
                <Button onClick={() => {
                  if (routeIdentityError) retryRouteIdentity();
                  setCanvasFieldDismissed(false);
                  refetchCanvasAssignments();
                  queryClient.invalidateQueries({ queryKey: ['myTeamMember'] });
                  queryClient.invalidateQueries({ queryKey: ['myRoutes'] });
                }} variant="outline" className="border-gray-700 text-white">
                    {routeIdentityUnavailable ? 'Try Again' : 'Check Again'}
                </Button>
            </div>);

  }

  // --- RENDER HELPERS ---

  const handleClearDecision = (log) => {
    if (activeRouteArchived) {
      toast.error('Archived routes are read-only.');
      return;
    }
    if (!log?.address_hash) return;
    if (confirm('Clear this decision and move the home back to Todo?')) {
      clearDecisionMutation.mutate(log);
    }
  };

  const handleToggleVisibleSelection = () => {
    if (activeRouteArchived || bulkActionMutation.isPending || filteredProperties.length === 0) return;
    setSelectedPropertyKeys((previous) => toggleVisiblePropertySelection(previous, filteredProperties));
  };

  const handleBulkAction = (action) => {
    if (activeRouteArchived) {
      toast.error('Archived routes are read-only.');
      return;
    }
    if (bulkActionMutation.isPending) return;
    if (!selectedProperties.length) {
      toast.error('Select at least one completed stop.');
      return;
    }
    if (action === ROUTE_BULK_ACTIONS.DELETE) {
      const confirmed = confirm(
        `Remove ${selectedProperties.length} selected stop${selectedProperties.length === 1 ? '' : 's'} from this route? Global properties and interaction history will be preserved.`
      );
      if (!confirmed) return;
    }
    const selectionFingerprint = selectedProperties
      .map(getPropertySelectionKey)
      .filter(Boolean)
      .sort()
      .join('|');
    const retryFingerprint = `${activeRoute?.id || ''}:${action}:${selectionFingerprint}`;
    const retryState = bulkWorkflowRetryRef.current;
    const idempotencyKey = action === ROUTE_BULK_ACTIONS.DELETE
      ? null
      : retryState?.fingerprint === retryFingerprint
        ? retryState.idempotencyKey
        : createOutcomeIdempotencyKey('rep-workflow');

    if (action !== ROUTE_BULK_ACTIONS.DELETE) {
      bulkWorkflowRetryRef.current = { fingerprint: retryFingerprint, idempotencyKey };
    }
    bulkActionMutation.mutate({ action, properties: selectedProperties, idempotencyKey });
  };

  const handleLog = async (logData) => {
    if (activeRouteArchived) {
      toast.error('Archived routes are read-only.');
      return false;
    }
    if (!selectedProperty && !logData.address_hash) return false;
    const prop = selectedProperty || {};
    const addressHash = logData.address_hash || prop.address_hash;
    if (!addressHash) return false;

    const saleSnapshot = logData.parsed_status === 'SOLD'
      ? {
          sale_date: logData.sale_date || new Date().toISOString(),
          property_address: buildFullAddress(prop),
          homeowner_name: logData.callback_contact_name || prop.owner_full_name || prop.owner_name || prop.ownerFullName || null,
          rep_id: teamMember?.id || user?.id || null,
          rep_name: teamMember?.name || user?.full_name || user?.name || user?.email || null,
          route_name: activeRoute?.name || null,
        }
      : {};
    const optimisticId = `optimistic-${createOutcomeIdempotencyKey('rep-knock')}`;
    const enrichedLogData = {
      ...logData,
      ...saleSnapshot,
      address_hash: addressHash,
      optimistic_id: optimisticId,
      property_snapshot: prop,
      route_id: logData.route_id || activeRoute?.id || null,
    };

    // Haptic feedback
    if (navigator.vibrate) navigator.vibrate(50);

    // The door is marked and the sheet closes on the tap. The GPS fix and the
    // authoritative write run behind the rep, who is already at the next door;
    // a failure rolls the row back and surfaces the billing gate or an error.
    applyOptimisticLog({
      ...enrichedLogData,
      id: optimisticId,
      created_date: new Date().toISOString(),
      created_by: user?.email || null,
      property_snapshot: undefined,
    });
    setSelectedProperty(null);
    setSelectedPropertyIndex(null);
    scrollToNextRouteProperty(prop);

    // Every outcome write takes a per-user server lease, so concurrent taps
    // would collide with 409 outcome_write_in_progress. Queue them instead.
    outcomeQueueRef.current = outcomeQueueRef.current
      .then(async () => {
        const gpsProof = await resolveGpsProof(prop);
        await createLogMutation.mutateAsync({ ...enrichedLogData, ...gpsProof });
      })
      .catch(() => {
        // Mutation callbacks roll the row back and display gates and errors.
      });

    return true;
  };

  const handlePhotoUpload = async (e) => {
    if (activeRouteArchived) return;
    const file = e.target.files[0];
    if (!file || !selectedProperty) return;
    setUploading(true);
    try {
      if (navigator.vibrate) navigator.vibrate([50, 50, 50]);
      const { file_url } = await base44.integrations.Core.UploadFile({ file });
      handleLog({
        address_hash: selectedProperty.address_hash,
        raw_input_text: 'Photo proof uploaded',
        parsed_status: 'CALLBACK',
        image_url: file_url
      });
    } catch (error) {
      console.error(error);
    } finally {
      setUploading(false);
    }
  };

  const handleRouteRefresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: ['myRoutes'] }),
    queryClient.invalidateQueries({ queryKey: ['routeProperties'] }),
    queryClient.invalidateQueries({ queryKey: ['routeLogs'] })
  ]);

  const handleSaveRepHomeBase = async (event) => {
    event?.preventDefault();
    if (homeBaseSaving || homeRouteOptimizing) return;

    setHomeBaseSaving(true);
    setHomeBaseError('');
    setHomeRouteError('');
    toast.loading('Looking up your Home Base...', { id: 'rep-home-base' });
    try {
      const resolved = await geocodeAddress(homeBaseAddress);
      const exactHomeBase = {
        address: resolved.address,
        lat: Number(resolved.lat),
        lng: Number(resolved.lng)
      };
      if (!isValidRoutePoint(exactHomeBase)) throw new Error('Choose a valid Home Base address first.');

      await base44.auth.updateMe({ home_base: exactHomeBase });
      setHomeBaseAddress(exactHomeBase.address);
      queryClient.setQueryData(['user'], (current) => ({
        ...(current || user || {}),
        home_base: exactHomeBase
      }));

      await queryClient.invalidateQueries({ queryKey: ['user'] });
      toast.success('Home Base saved privately.', { id: 'rep-home-base' });
    } catch (error) {
      const message = error?.message || 'Could not save your Home Base. Please try again.';
      setHomeBaseError(message);
      toast.error(message, { id: 'rep-home-base', duration: 6000 });
    } finally {
      setHomeBaseSaving(false);
    }
  };

  const handleOptimizeSelectedRouteFromHome = async () => {
    if (homeRouteOptimizing || homeBaseSaving) return;
    if (activeRouteArchived) {
      const message = 'Archived routes are read-only and cannot be optimized.';
      setHomeRouteError(message);
      toast.error(message, { id: 'rep-home-route' });
      return;
    }
    if (!activeRoute?.id) {
      const message = 'Select a route before optimizing from home.';
      setHomeRouteError(message);
      toast.error(message, { id: 'rep-home-route' });
      return;
    }

    const routeToOptimize = activeRoute;
    if (!activeRouteBelongsToCurrentUser) {
      const message = 'This route must be assigned to you before you can optimize it from your Home Base.';
      setHomeRouteError(message);
      toast.error(message, { id: 'rep-home-route', duration: 6000 });
      return;
    }
    setHomeRouteOptimizing(true);
    setHomeRouteError('');
    toast.loading(routeToOptimize.route_origin_mode === 'anchor_round_trip' ? 'Optimizing from your route anchor...' : 'Optimizing the selected route from home...', { id: 'rep-home-route' });
    let job = null;
    let backgrounded = false;

    try {
      let freshUser = null;
      try {
        freshUser = await base44.auth.me();
        if (freshUser) queryClient.setQueryData(['user'], freshUser);
      } catch {
        freshUser = user;
      }

      const usesAnchor = routeToOptimize.route_origin_mode === 'anchor_round_trip';
      const exactHomeBase = usesAnchor
        ? (await base44.functions.invoke('manageRepAnchors', { action: 'get_route', route_id: routeToOptimize.id })).data.anchor
        : freshUser?.home_base || user?.home_base;
      if (!isValidRoutePoint(exactHomeBase)) {
        throw new Error('Save a Home Base above before optimizing this route.');
      }
      if (!routeProperties.length) throw new Error('No properties are loaded for the selected route.');

      const expectedPropertyCount = routeToOptimize.property_hashes?.length || 0;
      if (expectedPropertyCount > 0 && routeProperties.length !== expectedPropertyCount) {
        throw new Error(`Only ${routeProperties.length} of ${expectedPropertyCount} route properties loaded. Refresh and try again.`);
      }
      const invalidProperty = routeProperties.find((property) => !isValidRoutePoint(property));
      if (invalidProperty) throw new Error('A route property is missing map coordinates. Ask your manager to repair this route.');

      const { previewSavedRoadAwareBeta } = await import('@/lib/previewSavedRoadAwareBeta');
      const beta = await previewSavedRoadAwareBeta({
        route: routeToOptimize, properties: routeProperties,
        bounds: { startLocation: exactHomeBase, endLocation: exactHomeBase }, entryPoint: 'rep_home_optimize',
        buildUpdate: result => {
          const metadata = { ...routeToOptimize.metadata, ...result.metadata, road_aware_comparison_id: result.comparisonId,
            route_bounds: { enabled: true, mode: usesAnchor ? 'anchor_round_trip' : 'home_round_trip' } };
          delete metadata.road_geometry; delete metadata.road_geometry_segments;
          return { property_hashes: result.comparison.afterOrder,
            metrics: { ...routeToOptimize.metrics, house_count: result.properties.length,
              distance: result.comparison.fullMeasurement ? result.distanceMiles : routeToOptimize.metrics?.distance },
            start_location: null, end_location: null,
            route_origin_mode: usesAnchor ? 'anchor_round_trip' : 'home_round_trip', metadata };
        },
      });
      if (beta) {
        toast.dismiss('rep-home-route');
        if (beta.applied) {
          queryClient.setQueryData(myRoutesQueryKey, current => Array.isArray(current)
            ? current.map(route => route.id === routeToOptimize.id ? { ...route, ...beta.update } : route) : current);
          await Promise.all([queryClient.invalidateQueries({ queryKey: ['myRoutes'] }),
            queryClient.invalidateQueries({ queryKey: ['routeProperties'] })]);
          toast.success('Road-aware order applied. Previous order is available in Routing Beta history.');
          if (beta.historyWarning) toast.warning(beta.historyWarning);
        }
        return;
      }
      const routingContext = createRouteContinuityContext(routeProperties);
      requireUsableRouteContext(routingContext);
      // The same full search as the Optimize button, with the progress screen.
      job = startRoadOptimizationJob({ routes: [{ name: routeToOptimize.name, stops: routeProperties.length }], background: true });
      job.startRoute(0);
      if (routeProperties.length >= LONG_OPTIMIZATION_STOPS) toast.dismiss('rep-home-route');
      // First result fast: save pass 1 now, finish the search in the background.
      const optimizeRun = claimRouteOptimization(routeToOptimize.id);
      const search = optimizeFirstThenFinish(routeProperties, {
        start: exactHomeBase, end: exactHomeBase,
        onSearchProgress: (value) => job.progress(0, value),
      });
      const firstPhase = await search.first;
      const roadResult = firstPhase.result;
      const roadMeasurement = firstPhase.reason === 'current_order_measured_best' ? firstPhase.measurement : null;

      const buildHomeRouteUpdate = (result, measurement, baseRoute) => {
        const optimized = result?.order || (measurement ? routeProperties : optimizeRouteByStreetSweep(
          routeProperties,
          exactHomeBase,
          exactHomeBase,
          routingContext,
        ));
        if (optimized.length !== routeProperties.length) {
          throw new Error('The optimizer could not preserve every property in this route.');
        }

        const propertyHashes = optimized.map((property) => property.address_hash || property.legacy_hash || property.id);
        if (propertyHashes.some((hash) => !hash)) {
          throw new Error('A route property is missing its address identifier. Ask your manager to repair this route.');
        }
        const expectedHashes = new Set(routeProperties.map(
          (property) => property.address_hash || property.legacy_hash || property.id,
        ));
        if (
          new Set(propertyHashes).size !== expectedHashes.size
          || propertyHashes.some((hash) => !expectedHashes.has(hash))
        ) {
          throw new Error('Route integrity verification failed, so the existing route was left unchanged.');
        }

        const distance = Math.round((result?.objective.appliedDistance ?? measurement?.distanceMiles ?? calculateRouteDistanceMiles(optimized, {
          startLocation: exactHomeBase,
          endLocation: exactHomeBase,
        })) * 100) / 100;
        const existingMetadata = { ...(baseRoute.metadata || {}) };
        delete existingMetadata.road_geometry;
        const roadMetadata = { ...(result?.routingMetadata || measurement?.routingMetadata || {}) };
        // Home/anchor coordinates are an in-memory trip boundary. Persist the
        // measured order and review counts without the private boundary or path.
        for (const field of ['start_constraint', 'end_constraint', 'start_location', 'end_location', 'road_geometry', 'road_geometry_segments']) {
          delete roadMetadata[field];
        }
        return {
          distance,
          routeUpdate: {
            property_hashes: propertyHashes,
            metrics: {
              ...(baseRoute.metrics || {}),
              distance,
              house_count: optimized.length
            },
            start_location: null,
            end_location: null,
            route_origin_mode: usesAnchor ? 'anchor_round_trip' : 'home_round_trip',
            metadata: {
              ...existingMetadata,
              ...buildPersistedRoadRoutingMetadata(routingContext, null, propertyHashes),
              ...roadMetadata,
              route_bounds: { enabled: true, mode: usesAnchor ? 'anchor_round_trip' : 'home_round_trip' }
            }
          },
        };
      };
      const saveHomeRoute = async (routeUpdate) => {
        await base44.entities.SavedRoute.update(routeToOptimize.id, routeUpdate);
        queryClient.setQueryData(myRoutesQueryKey, (currentRoutes) =>
          Array.isArray(currentRoutes)
            ? currentRoutes.map((route) => route.id === routeToOptimize.id ? { ...route, ...routeUpdate } : route)
            : currentRoutes
        );
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['myRoutes'] }),
          queryClient.invalidateQueries({ queryKey: ['routeProperties'] })
        ]);
      };

      const { distance, routeUpdate } = buildHomeRouteUpdate(roadResult, roadMeasurement, routeToOptimize);
      await saveHomeRoute(routeUpdate);
      // One plain line. Without road distances the order is a street sweep,
      // which is worth saying; nothing else (search coverage, estimates) is.
      if (roadResult || roadMeasurement) {
        toast.success(`${usesAnchor ? 'Anchored round trip' : 'Home round trip'} optimized · ${distance} mi`, { id: 'rep-home-route', duration: 5000 });
      } else {
        toast.warning(`${usesAnchor ? 'Anchored round trip' : 'Home round trip'} saved in street order. Driving distances could not be checked.`, {
          id: 'rep-home-route', duration: 8000,
        });
      }
      if (firstPhase.more) {
        backgrounded = true;
        // The first result is the result; the remaining passes run silently.
        job.finish();
        const backgroundJob = job;
        finishInBackground({
          final: search.final, firstResult: roadResult, client: base44,
          snapshot: routeGuardSnapshot({ ...routeToOptimize, ...routeUpdate }, { run: optimizeRun }),
          save: async (finalResult, current) => {
            await saveHomeRoute(buildHomeRouteUpdate(finalResult, null, current).routeUpdate);
          },
        }).catch((error) => console.warn('[RepHome] background improvement was not saved', error))
          .finally(() => backgroundJob.finish());
      }
    } catch (error) {
      const message = error?.message || 'Could not optimize this route from home. Please try again.';
      setHomeRouteError(message);
      toast.error(message, { id: 'rep-home-route', duration: 6000 });
    } finally {
      if (!backgrounded) job?.finish();
      setHomeRouteOptimizing(false);
    }
  };

  return (
    <div className="h-full flex flex-col bg-black text-[#F0F0F5] relative overflow-hidden">
            <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_-10%,rgba(46,235,87,0.14),transparent_34%),linear-gradient(180deg,#000000_0%,#030303_45%,#000000_100%)]" />
            <div className="pointer-events-none absolute inset-x-0 top-0 h-40 bg-gradient-to-b from-white/[0.035] to-transparent" />
            <div className="relative z-10 h-full flex flex-col">
            {/* Compact Header */}
            <RepHeader
        user={user}
        isOffline={isOffline}
        activeRoute={activeRoute}
        stats={stats}
        knockWindow={knockWindow}
        routes={routes}
        onShowMap={() => setShowMap(true)}
        onShowRouteList={openRouteSwitcher}
        routeListOpen={showRouteList}
        routeProperties={routeProperties}
        onStartNavigation={handleStartRouteNavigation}
        navigationDisabled={activeRouteArchived || !routeHydrationComplete || (!hasNextNavigationBatch && remainingNavigationStops.length === 0)}
        navigationButtonLabel={hasNextNavigationBatch ? 'Next Batch' : canResumeNavigationBatch ? 'Resume' : 'Start'}
        navigationBatchLabel={hasNextNavigationBatch
          ? `${navigationProgress.continuationStops.length} left`
          : canResumeNavigationBatch
            ? `${navigationProgress.remainingStops.length} left`
            : remainingNavigationStops.length > 0 ? `${remainingNavigationStops.length} stops` : ''}
        navigationError={navigationError} />

            {showLimitBanner && <KnockLimitBanner mode={gateMode} />}

            {/* Placeholder homes from the previous route record can be a stop
                short for a moment while the refreshed list loads; that is not a
                recovery problem, so the warning waits for the real result. */}
            {!routeHydrationComplete && !propertiesPlaceholder &&
      <div className="mx-3 mt-2 rounded-xl border border-amber-400/35 bg-amber-400/10 px-3 py-2 text-[11px] leading-relaxed text-amber-100" role="alert">
                    Recovering this saved route: {routeProperties.length}/{expectedRoutePropertyCount} homes loaded. Pins already recovered remain visible, but navigation, bulk changes, optimization, and completion stay locked until every home is restored.
                    <button type="button" onClick={handleRouteRefresh} className="ml-2 font-black underline underline-offset-2">
                        Retry now
                    </button>
                </div>
      }

            {/* Filter tabs + search */}
            <div className="px-3 sm:px-[max(0.75rem,calc((100%-48rem)/2))] pt-2 pb-2 space-y-2 border-b border-white/10 bg-black/70 backdrop-blur-xl shadow-[0_12px_36px_rgba(0,0,0,0.32)] lg:grid lg:grid-cols-[minmax(520px,0.9fr)_minmax(360px,1.1fr)] lg:items-center lg:gap-4 lg:space-y-0 lg:px-6 lg:py-3">
                {/* Account-wide customer / address search (callback handling) */}
                <RepUnifiedSearch
                  routeProperties={routeProperties}
                  routeForNewLeads={canAddStopsToActiveRoute ? { name: activeRoute?.name } : null}
                  onAddToRoute={addPropertyToActiveRoute}
                  onOpenProperty={(property) => {
                    const index = routeProperties.findIndex((stop) => stop.address_hash === property.address_hash);
                    setSelectedProperty(property);
                    setSelectedPropertyIndex(index >= 0 ? index : null);
                  }}
                  onLocateOnRoute={(property) => {
                    setFocusProperty(property);
                    setShowMap(true);
                  }}
                />

                {/* Sales funnel: total route → open opportunities → completed outcomes → sales */}
                <RouteFunnelTabs
                  activeTab={filterStatus}
                  onChange={setFilterStatus}
                  tabs={[
                    { id: 'all', label: 'All', count: stats.total },
                    { id: 'todo', label: 'Todo', count: stats.todo },
                    { id: 'done', label: 'Done', count: stats.done },
                    { id: 'sold', label: appointmentSetting ? 'Set' : 'Sold', count: stats.sold },
                  ]}
                />

                {filterStatus === 'todo' &&
                  <TodoRouteFilters
                    selected={todoRouteTypes}
                    counts={todoRouteTypeCounts}
                    onChange={(next) => {
                      setTodoRouteTypes(next);
                      setNavigationSession(null);
                    }}
                  />
                }

                {/* Bottom Row: Date Filter & Search */}
                {/* With the upload filter there are three controls: on a phone the
                    search drops to its own line so none of them is squeezed. */}
                <div className={`flex items-center gap-2 lg:min-w-0 lg:justify-end ${showUploadAge ? 'flex-wrap sm:flex-nowrap' : ''}`}>
                    {/* Upload date filter (newest-upload-first workspaces) */}
                    {showUploadAge &&
          <div className="relative flex-1 min-w-0">
                        <select
              value={uploadAgeFilter}
              onChange={(e) => setUploadAgeFilter(e.target.value)}
              aria-label="Filter by upload date"
              className="appearance-none w-full h-8 pl-2.5 pr-7 text-[10px] font-bold bg-white/[0.04] border border-white/10 text-white rounded-lg outline-none focus:border-[#2EEB57]/60 cursor-pointer [color-scheme:dark] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] lg:h-12 lg:rounded-xl lg:pl-3 lg:pr-9 lg:text-xs">
                            {UPLOAD_AGE_FILTERS.map((option) =>
              <option key={option.id} className="bg-black text-white" value={option.id}>{option.label}</option>
              )}
                        </select>
                        <CalendarDays className="absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-[#8888A0] pointer-events-none" />
                    </div>
          }
                    {/* Sold Date Filter */}
                    <div className="relative flex-1 min-w-0">
                        <select
              value={soldDateFilter}
              onChange={(e) => setSoldDateFilter(e.target.value)}
              className="appearance-none w-full h-8 pl-2.5 pr-7 text-[10px] font-bold bg-white/[0.04] border border-white/10 text-white rounded-lg outline-none focus:border-[#2EEB57]/60 cursor-pointer [color-scheme:dark] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] lg:h-12 lg:rounded-xl lg:pl-3 lg:pr-9 lg:text-xs">
              
                            <option className="bg-black text-white" value="all">Sale: All Time</option>
                            <option className="bg-black text-white" value="1w">Sale: 1 Week</option>
                            <option className="bg-black text-white" value="2w">Sale: 2 Weeks</option>
                            <option className="bg-black text-white" value="1m">Sale: 1 Month</option>
                            <option className="bg-black text-white" value="3m">Sale: 3 Months</option>
                            <option className="bg-black text-white" value="6m">Sale: 6 Months</option>
                            <option className="bg-black text-white" value="9m">Sale: 9 Months</option>
                            <option className="bg-black text-white" value="1y">Sale: 1 Year</option>
                        </select>
                        <CalendarDays className="absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-[#8888A0] pointer-events-none" />
                    </div>

                    {/* Inline search */}
                    {routeProperties.length > 8 &&
          <div className={`relative ${showUploadAge ? 'w-full sm:w-auto sm:flex-1' : 'flex-1'}`}>
                            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-[#8888A0]" />
                            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search address..."
              className="h-8 w-full pl-7 pr-7 text-[10px] bg-white/[0.04] border border-white/10 text-white placeholder:text-white/35 focus:border-[#2EEB57]/60 rounded-lg shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] lg:h-12 lg:rounded-xl lg:pl-8 lg:text-xs" />
            
                            {searchQuery &&
            <button onClick={() => setSearchQuery('')} className="absolute right-2.5 top-1/2 -translate-y-1/2">
                                    <X className="w-3.5 h-3.5 text-[#8888A0]" />
                                </button>
            }
                        </div>
          }
                </div>
            </div>

            {/* Property List */}
            <PullToRefresh onRefresh={handleRouteRefresh} className="flex-1 touch-pan-y overflow-y-auto overscroll-y-contain px-2.5 py-2 pb-20 bg-transparent">
                {filteredProperties.length === 0 ?
        <div className="text-center py-16">
                        <div className="w-14 h-14 bg-gray-800 rounded-full flex items-center justify-center mx-auto mb-3">
                            {filterStatus === 'done' || filterStatus === 'sold' ? <CheckCircle2 className="w-7 h-7 text-green-500" /> : <Navigation className="w-7 h-7 text-gray-600" />}
                        </div>
                        <p className="text-gray-500 text-sm font-medium">
                            {searchQuery ? 'No matches' : filterStatus === 'done' ? 'No completed outcomes yet' : filterStatus === 'sold' ? `No ${wins.toLowerCase()} yet` : filterStatus === 'todo' ? 'No open opportunities' : 'No route stops'}
                        </p>
                    </div> :

        <div ref={routeStopListRef} className="space-y-1.5">
                        {visibleWalkingStops.map((prop) =>
          <PropertyCard
            key={getPropertySelectionKey(prop)}
            property={prop}
            index={(walkingStopNumberByKey.get(getPropertySelectionKey(prop)) || 0) - 1}
            navigationApp={navigationApp}
            onSelect={handleSelectProperty} />

          )}
                        {hiddenWalkingCount > 0 &&
          <div ref={loadMoreSentinelRef} className="py-2 text-center">
                                <button
              type="button"
              onClick={() => setVisibleStopCount((count) => Math.min(listedStops.walking.length, count + VISIBLE_STOPS_STEP))}
              className="w-full rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2.5 text-[11px] font-bold text-white/75 transition hover:border-[#2EEB57]/35 hover:bg-white/[0.07] hover:text-white">
                                    Show more stops ({visibleWalkingStops.length} of {listedStops.walking.length})
                                </button>
                            </div>
          }
                        {listedStops.keptOnFile.length > 0 &&
          <div className="pt-2">
                                <button
              type="button"
              onClick={() => setShowKeptOnFile((open) => !open)}
              aria-expanded={keptOnFileOpen}
              aria-controls="kept-on-file-stops"
              className="flex w-full items-center justify-between rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2.5 text-left active:scale-[0.99] transition-all">

                                    <span className="min-w-0">
                                        <span className="block text-[10px] font-black uppercase tracking-[0.16em] text-white/70">
                                            Not Qualified — kept on file ({listedStops.keptOnFile.length})
                                        </span>
                                        <span className="block text-[9px] text-white/40">On the route for the record. Not part of the walking order.</span>
                                    </span>
                                    <ChevronDown className={`h-4 w-4 shrink-0 text-white/45 transition-transform ${keptOnFileOpen ? 'rotate-180' : ''}`} />
                                </button>
                                {keptOnFileOpen &&
            <div id="kept-on-file-stops" className="mt-1.5 space-y-1.5">
                                        {listedStops.keptOnFile.map((prop) =>
              <PropertyCard
                key={getPropertySelectionKey(prop)}
                property={prop}
                index={null}
                navigationApp={navigationApp}
                onSelect={handleSelectProperty} />

              )}
                                    </div>
            }
                            </div>
          }
                    </div>
        }
            </PullToRefresh>

            {/* Floating action buttons */}
            <div className="fixed bottom-20 left-4 right-4 z-30 flex items-center gap-2 rounded-[28px] border border-white/10 bg-black/90 p-2 shadow-[0_22px_70px_rgba(0,0,0,0.65)]">
                {routeHydrationComplete && stats.percent >= 100 && activeRouteCanComplete &&
        <Button
          onClick={() => {
            if (confirm("Mark route as complete?")) completeRouteMutation.mutate(activeRoute.id);
          }}
          disabled={completeRouteMutation.isPending}
          className="flex-1 md:flex-none md:w-56 h-12 rounded-[20px] border border-white/15 bg-white/[0.08] text-white font-bold text-xs tracking-[0.16em] shadow-none transition-colors hover:bg-white/[0.14] hover:border-white/25 active:scale-[0.98]">
          
                        <CheckCircle2 className="mr-2 h-4 w-4 text-white/70" /> Complete Route
                    </Button>
        }
                <button
          onClick={() => setShowAnalytics(true)}
          className="group relative flex h-12 w-12 items-center justify-center overflow-hidden rounded-[20px] border border-white/15 bg-white/[0.08] text-white shadow-[0_14px_34px_rgba(255,255,255,0.12)] transition-all hover:-translate-y-0.5 hover:border-white/30 hover:bg-white/[0.14] active:translate-y-0 active:scale-95">
          
                    <span className="absolute inset-0 bg-gradient-to-br from-white/28 via-white/5 to-transparent opacity-80" />
                    <span className="absolute -bottom-5 left-1/2 h-10 w-10 -translate-x-1/2 rounded-full bg-white/20 blur-xl transition-opacity group-hover:opacity-100" />
                    <TrendingUp className="relative mx-auto h-4 w-4" />
                </button>
                <button
          onClick={() => setShowChat(true)}
          className="group relative flex h-12 w-12 items-center justify-center overflow-hidden rounded-[20px] border border-[#39FF4A]/50 bg-gradient-to-br from-[#39FF4A] via-[#2EEB57] to-[#139B38] text-black shadow-[0_14px_34px_rgba(46,235,87,0.32)] transition-all hover:-translate-y-0.5 hover:shadow-[0_18px_46px_rgba(57,255,74,0.45)] active:translate-y-0 active:scale-95">
          
                    <span className="absolute inset-0 bg-gradient-to-br from-white/45 via-transparent to-black/10" />
                    <span className="absolute -bottom-5 left-1/2 h-10 w-10 -translate-x-1/2 rounded-full bg-[#39FF4A]/60 blur-xl transition-opacity group-hover:opacity-100" />
                    <MessageCircle className="relative mx-auto h-4 w-4" />
                </button>
            </div>

            {/* Route Switching Drawer */}
            {showRouteList && createPortal(
      <div className="fixed inset-0 z-50 flex flex-col justify-end bg-black/60 backdrop-blur-sm" onClick={closeRouteSwitcher}>
                    <div ref={routeSwitcherRef} id="rep-route-switcher" role="dialog" aria-modal="true" aria-labelledby="rep-route-switcher-title" onKeyDown={handleRouteSwitcherKeyDown} className="min-h-0 max-h-[85dvh] overflow-hidden bg-[#050505]/95 backdrop-blur-2xl rounded-t-3xl border-t border-white/10 flex flex-col shadow-[0_-20px_70px_rgba(0,0,0,0.7)]" onClick={(e) => e.stopPropagation()}>
                        <div className="shrink-0 p-4 border-b border-white/10 flex justify-between items-center">
                            <div>
                                <h3 id="rep-route-switcher-title" className="font-bold text-white">Switch Route</h3>
                                <p className="mt-0.5 text-[10px] text-white/45">
                                    {routes.length} {routeScope.managerAccount ? 'account' : 'assigned'} route{routes.length === 1 ? '' : 's'}
                                </p>
                            </div>
                            <button ref={routeSwitcherCloseButtonRef} type="button" aria-label="Close route switcher" onClick={closeRouteSwitcher} className="-mr-2 flex h-10 w-10 items-center justify-center rounded-xl text-gray-500 transition hover:bg-white/[0.06] hover:text-white"><X className="w-5 h-5" /></button>
                        </div>
                        <div
                          id="rep-route-switcher-scroll-region"
                          tabIndex={0}
                          aria-label="Scrollable route switcher content"
                          className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-y-contain p-4 pb-[calc(2rem+env(safe-area-inset-bottom))] scroll-pb-[calc(2rem+env(safe-area-inset-bottom))] space-y-4 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[#39FF4A]/45"
                        >
                            {canvasAssignments.length > 0 && (
                              <button
                                type="button"
                                onClick={() => {
                                  setCanvasFieldDismissed(false);
                                  setCanvasFieldMode(null);
                                  setCanvasFieldOpen(true);
                                  closeRouteSwitcher();
                                }}
                                className="w-full rounded-2xl border border-purple-400/35 bg-purple-500/10 p-3.5 text-left transition-colors hover:bg-purple-500/15"
                              >
                                <div className="flex items-center justify-between gap-3">
                                  <div>
                                    <p className="text-sm font-black text-white">Canvas assignments</p>
                                    <p className="mt-0.5 text-[11px] text-purple-100/60">{canvasAssignments.length} deployed area{canvasAssignments.length === 1 ? '' : 's'} available</p>
                                  </div>
                                  <Navigation className="h-5 w-5 text-purple-300" />
                                </div>
                              </button>
                            )}
                            <section className="overflow-hidden rounded-2xl border border-[#2EEB57]/25 bg-[#2EEB57]/[0.06] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
                                <button
                                  id="rep-home-base-toggle"
                                  type="button"
                                  aria-expanded={homeBasePanelOpen}
                                  aria-controls="rep-home-base-controls"
                                  onClick={() => setHomeBasePanelOpen((open) => !open)}
                                  className="flex w-full items-center justify-between gap-3 p-3 text-left transition hover:bg-white/[0.035]"
                                >
                                    <div className="min-w-0">
                                        <p className="text-xs font-black text-white">Home Base &amp; optimization</p>
                                        <p className="mt-0.5 truncate text-[10px] text-white/45">
                                            {user?.home_base ? 'Saved privately' : 'Not set'} · {activeRoute?.name || 'No route selected'}
                                        </p>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-2">
                                        {user?.home_base &&
                    <span className="rounded-full border border-[#39FF4A]/30 bg-[#39FF4A]/10 px-2 py-1 text-[8px] font-black uppercase tracking-[0.12em] text-[#39FF4A]">
                                            Saved
                                        </span>
                    }
                                        <ChevronDown className={`h-4 w-4 text-white/45 transition-transform ${homeBasePanelOpen ? 'rotate-180' : ''}`} />
                                    </div>
                                </button>

                                {homeBasePanelOpen &&
                  <div id="rep-home-base-controls" role="region" aria-labelledby="rep-home-base-toggle" className="border-t border-white/10 p-3">
                                {activeRoute?.route_origin_mode === 'anchor_round_trip' && <p className="mb-3 text-xs text-yellow-300 break-words">
                                    {routeAnchorError ? 'Could not load your route anchor. Retry or contact your manager.' : routeAnchor?.anchor?.address ? `Route anchor: ${routeAnchor.anchor.address}` : routeAnchor ? 'No route anchor configured. Contact your manager.' : 'Loading route anchor…'}
                                </p>}
                                <p className="mb-3 text-[11px] leading-relaxed text-white/55">
                                    Set your private start and finish, then optimize the selected route.
                                </p>
                                <form onSubmit={handleSaveRepHomeBase} className="space-y-2.5">
                                    <label htmlFor="rep-home-base-address" className="block text-[10px] font-black uppercase tracking-[0.14em] text-white/50">
                                        Home address
                                    </label>
                                    <Input
                    id="rep-home-base-address"
                    value={homeBaseAddress}
                    onChange={(event) => {
                      setHomeBaseAddress(event.target.value);
                      setHomeBaseError('');
                    }}
                    autoComplete="street-address"
                    placeholder="Street, city, state, ZIP"
                    disabled={homeBaseSaving || homeRouteOptimizing}
                    className="h-11 rounded-xl border-white/10 bg-black/45 px-3 text-sm text-white placeholder:text-white/30 focus:border-[#2EEB57]/60" />

                                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                        <Button
                      type="submit"
                      disabled={!homeBaseAddress.trim() || homeBaseSaving || homeRouteOptimizing}
                      className="h-11 w-full rounded-xl border border-white/15 bg-white/[0.08] text-xs font-black text-white hover:bg-white/[0.14] disabled:opacity-45">
                                            {homeBaseSaving ?
                        <><Loader2 className="mr-2 h-4 w-4 animate-spin" />Saving...</> :
                        user?.home_base ? 'Change Home Base' : 'Save Home Base'
                      }
                                        </Button>
                                        <Button
                      type="button"
                      onClick={handleOptimizeSelectedRouteFromHome}
                      disabled={activeRouteArchived || !activeRouteBelongsToCurrentUser || !routeHydrationComplete || !routeProperties.length || homeRouteOptimizing || homeBaseSaving}
                      className="h-11 w-full rounded-xl bg-gradient-to-r from-[#2EEB57] to-[#B6FF5C] px-3 text-[11px] font-black text-black hover:brightness-110 disabled:opacity-45">
                                            {homeRouteOptimizing ?
                        <><Loader2 className="mr-2 h-4 w-4 animate-spin" />Optimizing...</> :
                        <><Sparkles className="mr-2 h-4 w-4" />{activeRoute?.route_origin_mode === 'anchor_round_trip' ? 'Optimize from route anchor' : 'Optimize selected route from home'}</>
                      }
                                        </Button>
                                    </div>
                                </form>

                                {(homeBaseError || homeRouteError) &&
                  <p aria-live="polite" className="mt-2.5 rounded-xl border border-red-500/25 bg-red-500/10 px-3 py-2 text-[11px] leading-relaxed text-red-200">
                                        {homeBaseError || homeRouteError}
                                </p>
                  }
                                <p className="mt-3 text-[10px] leading-relaxed text-white/40">
                                    Address lookup uses OpenStreetMap. Your exact address stays private; your manager can request only an approximate point for a route assigned to you. Optimization keeps streets and subdivisions together using local route data, and estimated mileage may differ from live navigation.
                                </p>
                  </div>
                  }
                            </section>

                            <div className="space-y-2" aria-label={`${routes.length} routes available`}>
                            <div className="flex items-center justify-between px-1">
                                <p className="text-[10px] font-black uppercase tracking-[0.14em] text-white/45">Routes</p>
                                <p className="text-[10px] text-white/35">Active and past routes</p>
                            </div>
                            {routes.map((route) =>
            <button
              type="button"
              key={route.id}
              aria-current={activeRoute?.id === route.id ? 'true' : undefined}
              onClick={() => {
                setManualRouteId(route.id);
                try {localStorage.setItem('fk_selectedKnockRouteId', route.id);} catch {}
                window.history.replaceState({}, '', `${window.location.pathname}?route=${route.id}`);
                closeRouteSwitcher();
              }}
              className={`w-full p-3 rounded-2xl border text-left transition-all ${activeRoute?.id === route.id ? 'bg-[#2EEB57]/10 border-[#2EEB57]/60 shadow-[0_0_24px_rgba(46,235,87,0.12)]' : 'bg-white/[0.04] border-white/10 hover:border-white/20'}`
              }>
              
                                    <div className="flex items-start justify-between gap-3">
                                        <span className={`min-w-0 truncate font-bold text-sm ${activeRoute?.id === route.id ? 'text-[#39FF4A]' : 'text-white'}`}>
                                            {route.name}
                                        </span>
                                        <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[8px] font-black uppercase tracking-[0.1em] ${['COMPLETED', 'ARCHIVED'].includes(String(route.status || '').toUpperCase()) ? 'border-white/10 bg-white/[0.05] text-white/40' : 'border-[#2EEB57]/25 bg-[#2EEB57]/10 text-[#39FF4A]'}`}>
                                            {String(route.status || 'PENDING').replaceAll('_', ' ')}
                                        </span>
                                    </div>
                                    <div className="mt-1.5 flex items-center justify-between gap-3 text-[10px] text-white/40">
                                        <span>{route.assigned_to_name || (routeScope.managerAccount ? 'Unassigned' : 'Assigned to you')}</span>
                                        <span>{route.metrics?.house_count || route.property_hashes?.length || 0} doors</span>
                                    </div>
                                </button>
            )}
                            </div>
                        </div>
                    </div>
                </div>,
      document.body
      )}

            {/* Map View */}
            {showMap &&
      <RepMapView
        properties={routeProperties}
        onSelectProperty={(p) => {
          setSelectedProperty(p);
          const routeIndex = routeProperties.findIndex((property) => getPropertySelectionKey(property) === getPropertySelectionKey(p));
          setSelectedPropertyIndex(routeIndex >= 0 ? routeIndex : null);
        }}
        onClose={() => {setShowMap(false);setFocusProperty(null);}}
        focusProperty={focusProperty}
        roadGeometry={activeRoute?.metadata?.road_geometry}
        roadMetadata={activeRoute?.metadata}
        roadGeometryFingerprint={activeRoute?.metadata?.routing?.property_order_fingerprint}
        anchorLabel={activeRoute?.route_origin_mode === 'anchor_round_trip' ? 'Anchor' : 'Home'}
        startLocation={activeRoute?.route_origin_mode === 'anchor_round_trip' ? routeAnchor?.anchor : activeRoute?.route_origin_mode === 'home_round_trip' ? user?.home_base : null}
        endLocation={activeRoute?.route_origin_mode === 'anchor_round_trip' ? routeAnchor?.anchor : ['home_round_trip', 'current_to_home'].includes(activeRoute?.route_origin_mode) ? user?.home_base : null} />

      }

            {/* Property Detail - Bottom Sheet (overlays map when map is open) */}
            {selectedProperty &&
      <PropertyDetailSheet
        key={getPropertySelectionKey(selectedProperty)}
        property={selectedProperty}
        route={activeRoute ? { ...activeRoute, properties: routeProperties } : null}
        onRouteUpdated={(_saved, nextStop) => {
          setNavigationSession(null);
          setSelectedProperty(nextStop?.property || null);
          setSelectedPropertyIndex(nextStop?.property ? nextStop.index : null);
          if (nextStop?.property) setFocusProperty(nextStop.property);
        }}
        logs={selectedPropertyLogs}
        onLog={handleLog}
        outcomeDisabled={outcomeLoggingDisabled}
        onBlockedAttempt={() => {
          if (activeRouteArchived) {
            toast.error('Archived routes are read-only.');
          }
        }}
        onClearDecision={activeRouteArchived ? undefined : handleClearDecision}
        onPhotoUpload={activeRouteArchived ? undefined : handlePhotoUpload}
        uploading={uploading}
        onClose={() => {setSelectedProperty(null);setSelectedPropertyIndex(null);}}
        routePosition={selectedProperty ? walkingStopNumberByKey.get(getPropertySelectionKey(selectedProperty)) || null : null}
        totalStops={walkingStopCount}
        navigationApp={navigationApp}
        onAddToRoute={canAddStopsToActiveRoute && selectedProperty && !isPropertyOnRoute(activeRoute?.property_hashes, selectedProperty)
          ? addPropertyToActiveRoute
          : undefined}
        addingToRoute={addStopMutation.isPending}
        onNoteSaved={(addressHash) => {
          // The saved note row is what the next open of this door reads back.
          queryClient.invalidateQueries({ queryKey: ['propertyHistory', addressHash] });
          queryClient.invalidateQueries({ queryKey: ['routeLogs'] });
        }}
        onViewOnMap={() => {
          const prop = selectedProperty;
          setSelectedProperty(null);
          setSelectedPropertyIndex(null);
          setFocusProperty(prop);
          setShowMap(true);
        }} />

      }

            {/* Team Chat */}
            {showChat &&
      <TeamChat
        user={user}
        teamMember={teamMember}
        onClose={() => setShowChat(false)} />

      }

            {/* Run Route freemium gate sheet */}
            <KnockLimitSheet
        open={showLimitSheet}
        mode={gateMode}
        onClose={() => {setShowLimitSheet(false);}} />
      
            </div>

            {/* Analytics — outside the z-10 wrapper so it renders above the app header */}
            {showAnalytics &&
      <RepAnalytics
        logs={allMyLogs}
        loading={analyticsLoading}
        loadFailed={analyticsLoadFailed}
        onRetry={retryAnalytics}
        routeProperties={routeProperties}
        activeRoute={activeRoute}
        onClose={() => setShowAnalytics(false)} />

      }
        </div>);

}
