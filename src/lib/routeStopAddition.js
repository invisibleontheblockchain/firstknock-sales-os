import {
    chooseInsertionPoint,
    isPropertyOnRoute,
    propertyRouteAliases,
    routeAcceptsNewStops,
} from '../../base44/shared/routeStopInsertion.js';

const text = value => String(value || '').trim();
const stopKeys = stop => [stop?.address_hash, stop?.legacy_hash, stop?.id].filter(Boolean).map(String);

/**
 * Whether this account is offered "add to route" for a saved route: the rep it
 * is assigned to, or the manager who owns it. The addStopToRoute backend makes
 * the real decision; this only keeps the button off routes it would refuse.
 */
export function canAddStopToRoute(route, scope) {
    if (!route?.id || route.isSaved === false || !routeAcceptsNewStops(route)) return false;
    const userId = text(scope?.userId);
    if (!userId) return false;
    if (scope?.managerAccount && text(route.manager_id) === userId) return true;
    // A Team Lead edits every route on their manager's team.
    if (scope?.teamLead && !!text(scope.managerId) && text(route.manager_id) === text(scope.managerId)) return true;
    const assignee = text(route.assigned_to);
    return !!assignee && (scope?.assigneeIds || []).map(text).includes(assignee);
}

/**
 * Whether the house can be offered for this route: it has a record, and the
 * route's saved stop list is loaded and does not hold it. A route object with
 * no stop list (one still being built) is never offered, since every house
 * would look like it was missing from it.
 */
export function routeCanTakeProperty(route, property) {
    if (!Array.isArray(route?.property_hashes)) return false;
    return propertyRouteAliases(property).length > 0 && !isPropertyOnRoute(route.property_hashes, property);
}

function stopsInRouteOrder(route) {
    const byKey = new Map();
    [...(route?.allProperties || []), ...(route?.properties || [])].forEach(stop => {
        stopKeys(stop).forEach(key => { if (!byKey.has(key)) byKey.set(key, stop); });
    });
    return (route?.property_hashes || []).map(hash => byKey.get(String(hash))).filter(Boolean);
}

/**
 * Adds one house to a saved route through the backend, then reads the saved
 * stop list back so the screen shows exactly what was stored.
 */
export async function addSavedRouteStop({ route, property, client }) {
    if (!route?.id || route.isSaved === false) throw new Error('Save this route before adding an address.');
    const routeHashes = new Set((route.property_hashes || []).map(String));
    const placement = chooseInsertionPoint(
        stopsInRouteOrder(route),
        property,
        stop => stopKeys(stop).find(key => routeHashes.has(key)),
    );
    const response = await client.functions.invoke('addStopToRoute', {
        route_id: route.id,
        address_hash: property?.address_hash,
        legacy_hash: property?.legacy_hash || undefined,
        ...(placement ? { after_hash: placement.afterHash, added_miles: placement.addedMiles } : {}),
    });
    const result = response?.data || {};
    // From here the house is on the route. A failed reload must say so, not
    // read as "could not be added" and invite a second tap.
    const reloadFailed = () => new Error(result.already_on_route
        ? 'This house is already on the route, but the route could not be reloaded. Refresh to see it.'
        : 'The house was added, but the route could not be reloaded. Refresh to see it.');
    const saved = await client.entities.SavedRoute.get(route.id).catch(() => { throw reloadFailed(); });
    if (!Array.isArray(saved?.property_hashes)) throw reloadFailed();
    return {
        savedRoute: saved,
        alreadyOnRoute: result.already_on_route === true,
        // The route stores the house under this hash, which can be an alias of the one sent.
        addressHash: text(result.address_hash) || null,
    };
}

/** The open route with the saved stop list and the new house in its place. */
export function applyRouteStopAddition(route, savedRoute, property, addressHash = null) {
    const hashes = (savedRoute?.property_hashes || []).map(String);
    const added = property && addressHash && !stopKeys(property).includes(String(addressHash))
        ? { ...property, legacy_hash: property.legacy_hash || property.address_hash, address_hash: String(addressHash) }
        : property;
    const ordered = stops => {
        const byKey = new Map();
        [...stops, added].filter(Boolean).forEach(stop => {
            stopKeys(stop).forEach(key => { if (!byKey.has(key)) byKey.set(key, stop); });
        });
        return hashes.map(hash => byKey.get(hash)).filter(Boolean);
    };
    return {
        ...route,
        ...savedRoute,
        properties: ordered(route?.properties || []),
        allProperties: ordered([...(route?.allProperties || []), ...(route?.properties || [])]),
        houseCount: hashes.length,
        totalDistance: savedRoute?.metrics?.distance ?? route?.totalDistance ?? 0,
    };
}
