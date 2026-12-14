import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';
import { neon } from 'npm:@neondatabase/serverless@0.9.0';
import { tenantManagerId, toEntityArray as toArray } from '../../shared/accountTenancy.js';
import { MAX_HOMES_PER_ROUTE } from '../../shared/routingBudgets.js';
import {
  buildRouteStopAdditionUpdate,
  hasRoutePoint,
  insertHashIntoRoute,
  isPropertyOnRoute,
  propertyRouteAliases,
  routeAcceptsNewStops,
} from '../../shared/routeStopInsertion.js';
import { resolveTeamLeadAccess } from '../../shared/teamLeadAccess.js';

// Adds one door to a route the caller is working. Reps found a house next to
// their route, set a lead, and need it on the route rather than only as a
// loose lead their manager has to route later.

const WRITE_ATTEMPTS = 4;
const SERVICE_CREATOR = /^service\+[^@\s]+@no-reply\.base44\.com$/i;
// Server-created team records that getRoutePropertiesByHashes returns to every
// viewer of a team route. Keep this list in step with that function.
const TEAM_RECORD_SOURCES = ['csv_import', 'redfin_csv', 'manual'];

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
const trimmed = (value) => String(value || '').trim();

function isTransientDataRead(error) {
  const status = Number(error?.status || error?.response?.status || 0);
  return status === 408 || status === 429 || status >= 500;
}

const busy = () => new HttpError(503, 'FirstKnock is busy right now. Please try again in a moment.', 'temporarily_unavailable');

/** A missing record is `fallback`; an outage is a retryable error, never "not found". */
async function read(load, fallback) {
  try {
    return await load();
  } catch (error) {
    if (isTransientDataRead(error)) throw busy();
    return fallback;
  }
}

function isManagerLike(user) {
  const appRole = user?.app_role || user?.data?.app_role || '';
  const accountRole = user?.role || user?.data?.role || '';
  return user?.is_owner === true || ['manager', 'admin'].includes(appRole) || ['manager', 'admin'].includes(accountRole);
}

/**
 * A Team Lead edits every route on their manager's team. The grant is verified
 * with the service role; nothing on the caller's own profile is trusted.
 */
async function leadsRouteTeam(service, user, route) {
  let lead;
  try {
    lead = await resolveTeamLeadAccess(service, user);
  } catch {
    // The check could not be completed for someone who may well be a Team Lead.
    throw busy();
  }
  return !!lead && String(lead.managerId) === String(route.manager_id);
}

/**
 * The route must belong to the caller's team, and the caller must work it: the
 * rep it is assigned to, the manager, or a Team Lead on that team.
 */
async function assertCallerWorksRoute(service, user, route) {
  const managerId = tenantManagerId(user);
  if (!managerId || String(route.manager_id || '') !== String(managerId)) {
    throw new HttpError(404, 'Route not found.', 'route_not_found');
  }
  if (isManagerLike(user) && String(route.manager_id) === String(user.id)) return;
  const assignee = String(route.assigned_to || '');
  if (assignee && assignee === String(user.id)) return;
  // Routes are usually assigned to a roster row. It must be this team's, active,
  // and this person's: linked to their account, or an invitation not yet linked
  // that carries their email. A profile field alone never claims a teammate's row.
  const member = assignee ? await read(() => service.entities.TeamMember.get(assignee), null) : null;
  const onTeam = member && String(member.manager_id || '') === String(managerId)
    && normalized(member.status) !== 'inactive';
  const theirs = onTeam && (member.user_id
    ? String(member.user_id) === String(user.id)
    : !!normalized(member.email) && normalized(member.email) === normalized(user.email));
  if (theirs) return;
  // Checked last, so a rep adding to their own route never pays for it.
  if (await leadsRouteTeam(service, user, route)) return;
  throw new HttpError(403, 'Only the rep assigned to this route can add houses to it.', 'not_assigned');
}

/**
 * A Base44 record every viewer of the route can load: a server-created team
 * record (lead or import) tagged with this team, or one the manager or the
 * route's creator made. Mirrors getRoutePropertiesByHashes; a record only the
 * caller could load is refused, or the route would break for everyone else.
 */
function everyViewerCanLoad(row, managerId, ownerEmails) {
  if (!hasRoutePoint(row)) return false;
  const creator = normalized(row?.created_by);
  if (SERVICE_CREATOR.test(creator)) {
    return String(row?.manager_id || '') === managerId && TEAM_RECORD_SOURCES.includes(row?.data_source);
  }
  return ownerEmails.has(creator);
}

async function teamRecordHash(service, managerId, ownerEmails, requestedHashes) {
  for (const scope of [{ manager_id: managerId }, {}]) {
    for (const field of ['address_hash', 'legacy_hash']) {
      const rows = toArray(await read(() => service.entities.MasterProperty
        .filter({ [field]: { $in: requestedHashes }, ...scope }, '-created_date', 50), []));
      const match = rows.find((row) => requestedHashes.includes(String(row?.[field] || ''))
        && everyViewerCanLoad(row, managerId, ownerEmails));
      if (match) return String(match[field]);
    }
  }
  return null;
}

/**
 * A pulled house, by the hash the route should store. Every viewer loads a team
 * route from the manager's workspace, so a house found only in the rep's own
 * pulled data is linked into the manager's workspace first (the same additive
 * link route loading writes when it repairs a route). It is never added while
 * only the rep could load it.
 */
async function workspaceHash(sql, { managerEmail, callerEmail, routeId, requestedHashes }) {
  const emails = [...new Set([managerEmail, callerEmail].filter(Boolean))];
  if (!managerEmail || !emails.length) return null;
  const find = (workspaceEmails) => sql`
    SELECT p.id, p.address_hash, p.legacy_hash, wp.user_email
    FROM workspace_properties wp
    JOIN properties p ON p.id = wp.property_id
    WHERE wp.user_email = ANY(${workspaceEmails})
      AND p.lat IS NOT NULL
      AND p.lng IS NOT NULL
      AND (p.address_hash = ANY(${requestedHashes}) OR p.legacy_hash = ANY(${requestedHashes}))
    LIMIT 20
  `;
  const hashOf = (row) => String(row.address_hash || row.legacy_hash || '');
  const rows = await find(emails);
  const teamRow = rows.find((row) => row.user_email === managerEmail && hashOf(row));
  if (teamRow) return hashOf(teamRow);
  const ownRow = rows.find((row) => row.user_email === callerEmail && hashOf(row));
  if (!ownRow) return null;

  await sql`
    INSERT INTO workspace_properties (
      property_id,
      user_email,
      route_active,
      status,
      assigned_route_id,
      updated_at
    )
    SELECT
      p.id,
      ${managerEmail},
      TRUE,
      COALESCE(p.original_status, 'ELIGIBLE'),
      ${routeId},
      NOW()
    FROM properties p
    WHERE p.id = ${ownRow.id}
    ON CONFLICT (property_id, user_email) DO NOTHING
  `;
  const linked = (await find([managerEmail])).find((row) => String(row.id) === String(ownRow.id));
  if (!linked) {
    throw new HttpError(503, "This house could not be shared with your team's map yet. Please try again.", 'workspace_link_failed');
  }
  return hashOf(linked);
}

/**
 * The hash this door is stored under, if every viewer of the route can load
 * it. Anything else is refused, so a route never carries a door that shows up
 * as "could not load all homes" for the manager or the rest of the team.
 */
async function authorizedRouteHash(service, user, route, requestedHashes) {
  const managerId = String(route.manager_id);
  const manager = managerId === String(user.id)
    ? user
    : await read(() => service.entities.User.get(managerId), null);
  const managerEmail = trimmed(manager?.email);
  const routeCreator = trimmed(route.created_by);
  const ownerEmails = new Set([managerEmail, SERVICE_CREATOR.test(routeCreator) ? '' : routeCreator]
    .map(normalized).filter(Boolean));

  const recordHash = await teamRecordHash(service, managerId, ownerEmails, requestedHashes);
  if (recordHash) return recordHash;

  const databaseUrl = Deno.env.get('DATABASE_URL');
  if (!databaseUrl) return null;
  try {
    return await workspaceHash(neon(databaseUrl), {
      managerEmail,
      callerEmail: trimmed(user.email),
      routeId: String(route.id),
      requestedHashes,
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    console.error('addStopToRoute workspace lookup failed:', error?.message || error);
    throw busy();
  }
}

/**
 * Writes only if the route is still the version that was read, so two phones
 * adding doors at once, or a manager editing the route, never overwrite each
 * other. Returns false when the route changed first.
 */
async function writeIfUnchanged(service, latest, update) {
  const routes = service.entities.SavedRoute;
  if (!latest.updated_date) {
    // No version to compare (very old record): write, then verify by reading back.
    await routes.update(latest.id, update);
    return true;
  }
  const mutation = await routes.updateMany(
    { id: latest.id, manager_id: latest.manager_id, updated_date: latest.updated_date },
    { $set: update },
  );
  const result = mutation?.data && typeof mutation.data === 'object' ? mutation.data : mutation;
  if (result?.success === true && Number(result.updated) === 1 && result.has_more !== true) return true;
  if (result?.success === true && Number(result.updated) === 0) return false;
  throw new HttpError(503, 'The route could not be saved. Please try again.', 'route_write_unconfirmed');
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
    if (!requestedHashes.length || requestedHashes.some((hash) => hash.length > 256)) {
      throw new HttpError(400, 'This house has no record to add.', 'missing_property');
    }
    const placement = body.after_hash === null
      ? { afterHash: null }
      : (body.after_hash ? { afterHash: String(body.after_hash) } : undefined);

    const route = await read(() => service.entities.SavedRoute.get(routeId), null);
    if (!route) throw new HttpError(404, 'Route not found.', 'route_not_found');
    await assertCallerWorksRoute(service, user, route);
    if (!routeAcceptsNewStops(route)) {
      throw new HttpError(409, 'This route is finished, so houses can no longer be added to it.', 'route_closed');
    }

    if (isPropertyOnRoute(route.property_hashes, { address_hash: body.address_hash, legacy_hash: body.legacy_hash })) {
      return Response.json({ success: true, added: false, already_on_route: true, route_id: route.id });
    }
    const routeHash = await authorizedRouteHash(service, user, route, requestedHashes);
    if (!routeHash) {
      throw new HttpError(403, "This house isn't in your team's records yet. Save it as a lead first.", 'property_not_in_workspace');
    }

    // The version the previous attempt read and was told had changed.
    let lostOn: string | null = null;
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
      const latest = attempt === 0 ? route : await service.entities.SavedRoute.get(routeId);
      if (!latest || String(latest.manager_id || '') !== String(route.manager_id)) {
        throw new HttpError(404, 'Route not found.', 'route_not_found');
      }
      if (!routeAcceptsNewStops(latest)) {
        throw new HttpError(409, 'This route is finished, so houses can no longer be added to it.', 'route_closed');
      }
      const result = insertHashIntoRoute(latest.property_hashes, routeHash, placement);
      if (!result.added || isPropertyOnRoute(latest.property_hashes, { address_hash: body.address_hash, legacy_hash: body.legacy_hash })) {
        return Response.json({ success: true, added: false, already_on_route: true, route_id: latest.id });
      }
      if (result.hashes.length > MAX_HOMES_PER_ROUTE) {
        throw new HttpError(409, `Routes are limited to ${MAX_HOMES_PER_ROUTE} houses.`, 'route_full');
      }
      const update = buildRouteStopAdditionUpdate(latest, result.hashes, { addedMiles: body.added_miles });
      const version = String(latest.updated_date || '');
      if (lostOn !== null && lostOn === version) {
        // Told the route had changed, yet it reads back as the very same
        // version: nobody else wrote, the version comparison itself did not
        // match. Write it directly rather than refuse a rep forever; the
        // read-back below still confirms the door landed.
        console.warn('addStopToRoute: conditional write did not match an unchanged route; writing directly.', routeId);
        await service.entities.SavedRoute.update(latest.id, update);
      } else if (!(await writeIfUnchanged(service, latest, update))) {
        lostOn = version;
        continue;
      }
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
    if (error instanceof HttpError) {
      return Response.json({ error: error.code, message: error.message }, { status: error.status });
    }
    // Internal details stay in the log, not on the rep's phone.
    console.error('addStopToRoute failed:', error?.message || error);
    const retryable = isTransientDataRead(error);
    return Response.json({
      error: retryable ? 'temporarily_unavailable' : 'add_stop_failed',
      message: retryable
        ? 'FirstKnock is busy right now. Please try again in a moment.'
        : 'The house could not be added to the route.',
    }, { status: retryable ? 503 : 500 });
  }
});
