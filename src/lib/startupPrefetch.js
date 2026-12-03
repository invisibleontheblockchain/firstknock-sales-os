import localforage from 'localforage';
import { base44 } from '@/api/base44Client';
import { mapTerritoryBootstrapOptions } from '@/components/map/mapTerritoryLoading';
import { seedHydratedRouteCache } from '@/components/logic/routeHydration';
import { buildRepRouteScope } from '@/components/rep/repRouteCollection';
import { fetchAccountInteractionLogs } from '@/lib/accountInteractionLogs';
import { MAP_ROUTE_FIELDS } from '@/lib/mapRouteFields';
import { withReadDeadline } from '@/lib/readRequest';
import { isManagerAccount, landingPageForAccount } from '@/lib/roles';
import { readCachedRoutePins } from '@/lib/routeMapPinCache';
import { loadRunRouteList, readCachedRunRouteList } from '@/lib/runRouteList';
import { pageNameForPath, preloadPage } from '@/lib/pagePreload';
import { warmMapTiles } from '@/lib/mapTileWarmup';
import { teamRosterQueryOptions } from '@/lib/teamRosterQuery';

// Pages that only route the account onward. Their destination is known as soon
// as the account loads, so its chunk and first reads can start right away.
const ROUTING_PAGES = new Set(['RoleSelect']);

function destinationPage(user, pathname) {
  const current = pageNameForPath(pathname);
  // "/" is the marketing page for browsers, so nothing is prefetched there.
  if (!current || !ROUTING_PAGES.has(current)) return current;
  // Signed-in roles skip RoleSelect; first-run accounts stay there.
  return user?.app_role ? landingPageForAccount(user) : current;
}

// Runs once sign-in resolves. The map used to issue its first reads only after
// its 300 KB chunk finished downloading; these share the exact query keys and
// fetches the map uses, so the map picks up the in-flight or cached result.
export function startLandingPrefetch(queryClient, user, pathname = globalThis.location?.pathname) {
  if (!user) return;
  const page = destinationPage(user, pathname);
  preloadPage(page);
  if (page === 'AdminTeam') {
    const rosterOptions = teamRosterQueryOptions(user, {
      invoke: (...args) => base44.functions.invoke(...args),
      read: withReadDeadline,
    });
    if (rosterOptions.enabled) queryClient.prefetchQuery(rosterOptions);
    return;
  }
  if (page !== 'Home' || !isManagerAccount(user)) return;
  // The saved view's basemap tiles download while the map chunk does.
  warmMapTiles(user);
  const invoke = (...args) => base44.functions.invoke(...args);
  queryClient.prefetchQuery(mapTerritoryBootstrapOptions(user, invoke, withReadDeadline));
  // Same key and read as Home's account outcomes query. Nothing is pending at
  // startup, so Home's pending-outcome merge would return these rows unchanged.
  queryClient.prefetchQuery({
    queryKey: ['interactionLogs', user.email],
    staleTime: 1000 * 60 * 2,
    queryFn: () => withReadDeadline(() => fetchAccountInteractionLogs(user)),
  });
  // Start loading the saved route list alongside territory and outcomes so the
  // map does not wait for its 300 KB chunk before requesting routes.
  const savedRouteScope = buildRepRouteScope(user);
  if (savedRouteScope.userId) {
    // Warm the in-memory route pin cache from IndexedDB while the map chunk
    // downloads so unchanged saved routes paint immediately without waiting
    // on backend pin lookups.
    readCachedRunRouteList({ scope: savedRouteScope, cache: localforage })
      .then((cachedRoutes) => (
        cachedRoutes?.length ? readCachedRoutePins(cachedRoutes, user.email, localforage) : []
      ))
      .then((hydrated) => {
        if (hydrated.length) seedHydratedRouteCache(hydrated, user.email);
      })
      .catch(() => {});
    queryClient.prefetchQuery({
      queryKey: [
        'savedRoutes',
        savedRouteScope.userId,
        savedRouteScope.managerId,
        savedRouteScope.managerAccount ? 'manager' : 'rep',
        savedRouteScope.userEmail,
      ],
      staleTime: 1000 * 60 * 2,
      queryFn: () => loadRunRouteList({
        fetchFilterPage: (filter, limit, skip, fields) => (
          base44.entities.SavedRoute.filter(filter, '-created_date', limit, skip, fields || MAP_ROUTE_FIELDS)
        ),
        scope: savedRouteScope,
        cache: localforage,
      }),
    });
  }
}
