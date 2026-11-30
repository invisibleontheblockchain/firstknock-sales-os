import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';
import { neon } from 'npm:@neondatabase/serverless@0.9.0';
import { tenantManagerId, toEntityArray as toArray } from '../../shared/accountTenancy.js';
import { MAX_HOMES_PER_ROUTE } from '../../shared/routingBudgets.js';
import {
  insertHashIntoRoute,
  isPropertyOnRoute,
  propertyRouteAliases,
  routeAcceptsNewStops,
} from '../../shared/routeStopInsertion.js';

// Adds one door to a route the caller is working. Reps found a house next to
// their route, set a lead, and need it on the route rather than only as a
// loose lead their manager has to route later.

const WRITE_ATTEMPTS = 3;

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const normalized = (value) => String(value || '').trim().toLowerCase();

function isManagerLike(user) {
  const appRole = user?.app_role || user?.data?.app_role || '';
  const accountRole = user?.role || user?.data?.role || '';
  return user?.is_owner === true || ['manager', 'admin'].includes(appRole) || ['manager', 'admin'].includes(accountRole);
}

/** The route must belong to the caller's team and be assigned to the caller. */
async function assertCallerWorksRoute(service, user, route) {
  const managerId = tenantManagerId(user);
  if (!managerId || String(route.manager_id || '') !== String(managerId)) {
    throw new HttpError(404, 'Route not found.', 'route_not_found');
  }
  const assignee = String(route.assigned_to || '');
  if (isManagerLike(user) && String(route.manager_id) === String(user.id)) return;
  if (!assignee) throw new HttpError(403, 'Only the rep assigned to this route can add houses to it.', 'not_assigned');
  if (assignee === String(user.id)) return;
  if (assignee === String(user.team_member_id || user.data?.team_member_id || '')) {
    const member = await service.entities.TeamMember.get(assignee).catch(() => null);
    if (member && String(member.manager_id) === String(managerId) && normalized(member.status) !== 'inactive'
      && (!member.user_id || String(member.user_id) === String(user.id))) return;
  }
  const memberships = toArray(await service.entities.TeamMember
    .filter({ manager_id: managerId, user_id: user.id }, '-created_date', 100)
    .catch(() => []));
  const ownsAssignment = memberships.some((member) => (
    String(member.id) === assignee && normalized(member.status) !== 'inactive'
  ));
  if (!ownsAssignment) {
    throw new HttpError(403, 'Only the rep assigned to this route can add houses to it.', 'not_assigned');
  }
}

/**
 * The hash this door is stored under, if it belongs to the caller's team:
 * a Base44 lead/record for the team, or a property linked to the team's
 * workspace in the property database. Anything else is refused, so a route
 * never carries a door its viewers are not allowed to load.
 */
async function authorizedRouteHash(service, user, managerId, requestedHashes) {
  for (const field of ['address_hash', 'legacy_hash']) {
    const rows = toArray(await service.entities.MasterProperty
      .filter({ [field]: { $in: requestedHashes }, manager_id: managerId }, '-created_date', 5)
      .catch(() => []));
    const match = rows.find((row) => String(row.manager_id) === String(managerId));
    if (match) return String(match.address_hash || match.legacy_hash);
  }

  const databaseUrl = Deno.env.get('DATABASE_URL');
  if (!databaseUrl) return null;
  const emails = new Set();
  if (user?.email) emails.add(normalized(user.email));
  if (managerId !== user.id) {
    const manager = await service.entities.User.get(managerId).catch(() => null);
    if (manager?.email) emails.add(normalized(manager.email));
  }
  if (!emails.size) return null;
  const sql = neon(databaseUrl);
  const rows = await sql`
    SELECT p.address_hash, p.legacy_hash
    FROM workspace_properties wp
    JOIN properties p ON p.id = wp.property_id
    WHERE lower(wp.user_email) = ANY(${[...emails]})
      AND (p.address_hash = ANY(${requestedHashes}) OR p.legacy_hash = ANY(${requestedHashes}))
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) return null;
  // Routes store the canonical hash; hydration resolves legacy aliases.
  return String(row.address_hash || row.legacy_hash);
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    const service = base44.asServiceRole;

    const body = await req.json().catch(() => ({}));
    const routeId = String(body.route_id || '').trim();
    const requestedHashes = propertyRouteAliases({ address_hash: body.address_hash, legacy_hash: body.legacy_hash });
    if (!routeId) throw new HttpError(400, 'Choose a route first.', 'missing_route');
    if (!requestedHashes.length) throw new HttpError(400, 'This house has no record to add.', 'missing_property');
    const placement = body.after_hash === null
      ? { afterHash: null }
      : (body.after_hash ? { afterHash: String(body.after_hash) } : undefined);

    const route = await service.entities.SavedRoute.get(routeId).catch(() => null);
    if (!route) throw new HttpError(404, 'Route not found.', 'route_not_found');
    await assertCallerWorksRoute(service, user, route);
    if (!routeAcceptsNewStops(route)) {
      throw new HttpError(409, 'This route is finished, so houses can no longer be added to it.', 'route_closed');
    }

    const managerId = String(route.manager_id);
    if (isPropertyOnRoute(route.property_hashes, { address_hash: body.address_hash, legacy_hash: body.legacy_hash })) {
      return Response.json({ success: true, added: false, already_on_route: true, route_id: route.id });
    }
    const routeHash = await authorizedRouteHash(service, user, managerId, requestedHashes);
    if (!routeHash) {
      throw new HttpError(403, "This house isn't in your team's records yet. Save it as a lead first.", 'property_not_in_workspace');
    }

    // Base44 has no conditional write, so re-read before each write and check
    // the result: two phones adding doors at once must not drop each other's.
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
      const latest = attempt === 0 ? route : await service.entities.SavedRoute.get(routeId);
      if (!routeAcceptsNewStops(latest)) {
        throw new HttpError(409, 'This route is finished, so houses can no longer be added to it.', 'route_closed');
      }
      const result = insertHashIntoRoute(latest.property_hashes, routeHash, placement);
      if (!result.added) {
        return Response.json({ success: true, added: false, already_on_route: true, route_id: latest.id });
      }
      if (result.hashes.length > MAX_HOMES_PER_ROUTE) {
        throw new HttpError(409, `Routes are limited to ${MAX_HOMES_PER_ROUTE} houses.`, 'route_full');
      }
      await service.entities.SavedRoute.update(latest.id, {
        property_hashes: result.hashes,
        metrics: { ...(latest.metrics || {}), house_count: result.hashes.length },
      });
      const saved = await service.entities.SavedRoute.get(latest.id);
      const savedHashes = (saved?.property_hashes || []).map(String);
      if (savedHashes.includes(routeHash)) {
        return Response.json({
          success: true,
          added: true,
          route_id: saved.id,
          address_hash: routeHash,
          position: savedHashes.indexOf(routeHash) + 1,
          house_count: savedHashes.length,
        });
      }
    }
    throw new HttpError(409, 'The route was changing at the same time. Please try again.', 'route_busy');
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    return Response.json({
      error: error?.code || 'add_stop_failed',
      message: error?.message || 'The house could not be added to the route.',
    }, { status });
  }
});
