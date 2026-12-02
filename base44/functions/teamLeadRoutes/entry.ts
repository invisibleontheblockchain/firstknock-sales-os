import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';
import { MAX_HOMES_PER_ROUTE } from '../../shared/routingBudgets.js';
import { isValidRoutePoint } from '../../shared/routeBounds.js';
import { isTransientDataRead, requireTeamLeadAccess, resolveTeamAssignee } from '../../shared/teamLeadAccess.js';

// The SavedRoute gateway for Team Leads. Their app routes every SavedRoute
// read and write here instead of to the entity API, because entity access
// rules can only see self-editable profile fields. Each call re-verifies the
// caller's Team Lead grant and keeps every read and write inside the
// granting manager's workspace.

const asRows = (value: any) => (Array.isArray(value) ? value : value?.items || []);
const MAX_PAGE = 500;
const ROUTE_STATUSES = new Set(['PENDING', 'ACTIVE', 'IN_PROGRESS', 'COMPLETED', 'ARCHIVED']);
const ORIGIN_MODES = new Set(['none', 'home_round_trip', 'current_to_home', 'car_round_trip', 'custom_bounds', 'anchor_round_trip']);
// Workspace bookkeeping a Team Lead must not rewrite or lose: the Precision
// import a route came from, and save/rerun identities.
const PROTECTED_METADATA_KEYS = ['precision_area', 'save_request_id', 'team_lead_creator_id'];

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = 'team_lead_route_failed') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const busy = () => new HttpError(503, 'FirstKnock is busy right now. Please try again in a moment.', 'temporarily_unavailable');

function plainObject(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null;
}

async function loadTeamRoute(service: any, managerId: string, routeId: unknown) {
  const id = String(routeId || '').trim();
  if (!id) throw new HttpError(400, 'Choose a route.');
  const route = await service.entities.SavedRoute.get(id).catch((error: any) => {
    // An outage is "try again", never "this route does not exist".
    if (isTransientDataRead(error)) throw busy();
    return null;
  });
  if (!route || String(route.manager_id || '') !== managerId) throw new HttpError(404, 'Route not found.');
  return route;
}

/** The subset of a requested update a Team Lead may make, validated. */
export async function teamLeadRouteUpdate(service: any, managerId: string, route: any, data: Record<string, any>) {
  const update: Record<string, any> = {};
  for (const key of Object.keys(data)) {
    const value = data[key];
    switch (key) {
      case 'name': {
        if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, 'A route name is required.');
        update.name = value.trim().slice(0, 250);
        break;
      }
      case 'description':
        update.description = value == null ? null : String(value).slice(0, 2000);
        break;
      case 'status': {
        const status = String(value || '').toUpperCase();
        if (!ROUTE_STATUSES.has(status)) throw new HttpError(400, 'Invalid route status.');
        update.status = status;
        break;
      }
      case 'priority':
      case 'batch_number':
      case 'batch_total':
        if (value !== null && !Number.isFinite(Number(value))) throw new HttpError(400, `Invalid ${key}.`);
        update[key] = value === null ? null : Number(value);
        break;
      case 'batch_date':
        update.batch_date = value == null ? null : String(value).slice(0, 40);
        break;
      case 'property_hashes': {
        if (!Array.isArray(value) || value.length > MAX_HOMES_PER_ROUTE
          || value.some((hash) => typeof hash !== 'string' || !hash.trim() || hash.length > 500)
          || new Set(value).size !== value.length) {
          throw new HttpError(400, `A route holds 0 to ${MAX_HOMES_PER_ROUTE} unique homes.`);
        }
        update.property_hashes = value;
        break;
      }
      case 'metrics': {
        const metrics = plainObject(value);
        if (!metrics) throw new HttpError(400, 'Invalid route metrics.');
        update.metrics = metrics;
        break;
      }
      case 'metadata': {
        const metadata = plainObject(value);
        if (!metadata) throw new HttpError(400, 'Invalid route details.');
        const next = { ...metadata };
        const current = plainObject(route.metadata) || {};
        for (const protectedKey of PROTECTED_METADATA_KEYS) {
          if (protectedKey in current) next[protectedKey] = current[protectedKey];
          else delete next[protectedKey];
        }
        update.metadata = next;
        break;
      }
      case 'route_origin_mode': {
        const mode = String(value || 'none');
        if (!ORIGIN_MODES.has(mode)) throw new HttpError(400, 'Invalid route origin.');
        update.route_origin_mode = mode;
        break;
      }
      case 'start_location':
      case 'end_location':
        if (value !== null && !isValidRoutePoint(value)) throw new HttpError(400, 'Route bounds need valid coordinates.');
        update[key] = value === null ? null : {
          lat: Number(value.lat),
          lng: Number(value.lng),
          ...(typeof value.address === 'string' ? { address: value.address.slice(0, 1000) } : {}),
        };
        break;
      case 'assigned_to': {
        if (value === null || value === '') {
          update.assigned_to = null;
          update.assigned_to_name = null;
          break;
        }
        const assignee = await resolveTeamAssignee(service, managerId, value);
        if (!assignee) throw new HttpError(403, 'Choose an active member of your team.');
        update.assigned_to = assignee.id;
        update.assigned_to_name = assignee.name;
        break;
      }
      case 'assigned_to_name':
        // Always derived from assigned_to on the server.
        break;
      case 'manager_id':
        if (String(value || '') !== managerId) throw new HttpError(403, "Routes stay in your manager's workspace.");
        break;
      case 'id':
      case 'created_date':
      case 'updated_date':
      case 'created_by':
      case 'created_by_id':
        break;
      default:
        throw new HttpError(403, `Team Leads can't change ${key} on a route.`);
    }
  }
  if (update.metadata) {
    // The anchor is set only by manageRepAnchors (it points at a private
    // address), so a Team Lead cannot add or repoint one here, and an update
    // that merely leaves it out does not lose it. The one way it goes is the
    // way the manager's app removes it: the same update re-optimizes the route
    // from somewhere else, so the route no longer uses an anchor at all.
    const current = plainObject(route.metadata) || {};
    const leavesAnchor = update.route_origin_mode !== undefined && update.route_origin_mode !== 'anchor_round_trip';
    if (!('anchor' in current)) delete update.metadata.anchor;
    else if (!(leavesAnchor && !('anchor' in (plainObject(data.metadata) || {})))) update.metadata.anchor = current.anchor;
  }
  if (update.property_hashes && !('metrics' in update)) {
    update.metrics = { ...(plainObject(route.metrics) || {}), house_count: update.property_hashes.length };
  }
  return update;
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const authUser = await base44.auth.me();
    if (!authUser?.id) throw new HttpError(401, 'Sign in first.');
    const service = base44.asServiceRole;
    let access;
    try {
      access = await requireTeamLeadAccess(service, authUser);
    } catch (error) {
      // Not a Team Lead (as opposed to "could not check"): the profile flag that
      // sent this app here is stale. Clear it so the app stops opening in the
      // Team Lead view; the app itself falls back to ordinary rep access.
      if (error?.status === 403 && (authUser.team_lead === true || authUser.data?.team_lead === true)) {
        await service.entities.User.update(authUser.id, { team_lead: false }).catch((failure: any) => {
          console.warn('[teamLeadRoutes] Could not clear a stale Team Lead flag:', failure?.message || failure);
        });
      }
      throw error;
    }
    const managerId = String(access.managerId);

    const body = await req.json().catch(() => ({}));
    const op = String(body.op || '');

    if (op === 'filter' || op === 'list') {
      const query = plainObject(body.query) || {};
      if (query.manager_id !== undefined && String(query.manager_id) !== managerId) return Response.json({ items: [] });
      const limit = Math.max(1, Math.min(MAX_PAGE, Math.floor(Number(body.limit) || 50)));
      const skip = Math.max(0, Math.floor(Number(body.skip) || 0));
      const sort = typeof body.sort === 'string' ? body.sort : '-created_date';
      const requested = Array.isArray(body.fields) ? body.fields.filter((field: unknown) => typeof field === 'string') : [];
      // The workspace check below needs manager_id on every row. A caller that
      // asked for a few fields without it (the Team page asks for id and
      // metadata) used to get every row thrown away.
      const fields = requested.length ? [...new Set([...requested, 'manager_id'])] : undefined;
      const scoped = { ...query, manager_id: managerId };
      const rows = asRows(fields
        ? await service.entities.SavedRoute.filter(scoped, sort, limit, skip, fields)
        : await service.entities.SavedRoute.filter(scoped, sort, limit, skip));
      return Response.json({ items: rows.filter((route: any) => String(route?.manager_id || '') === managerId) });
    }

    if (op === 'get') {
      return Response.json({ item: await loadTeamRoute(service, managerId, body.id) });
    }

    if (op === 'update') {
      const route = await loadTeamRoute(service, managerId, body.id);
      const data = plainObject(body.data);
      if (!data) throw new HttpError(400, 'Nothing to change.');
      const update = await teamLeadRouteUpdate(service, managerId, route, data);
      if (!Object.keys(update).length) return Response.json({ item: route });
      const saved = await service.entities.SavedRoute.update(route.id, update);
      return Response.json({ item: { ...route, ...update, ...(plainObject(saved) || {}) } });
    }

    if (op === 'update_many') {
      // The split flow archives its source route with a version-checked write
      // (id + status + updated_date). Only that single-route form is supported.
      const query = plainObject(body.query) || {};
      if (!query.id) throw new HttpError(400, 'Choose a route.');
      const route = await loadTeamRoute(service, managerId, query.id);
      const set = plainObject(plainObject(body.update)?.$set);
      if (!set) throw new HttpError(400, 'Nothing to change.');
      const update = await teamLeadRouteUpdate(service, managerId, route, set);
      const result = await service.entities.SavedRoute.updateMany({ ...query, manager_id: managerId }, { $set: update });
      return Response.json(plainObject(result) || { success: true });
    }

    if (op === 'delete') {
      const route = await loadTeamRoute(service, managerId, body.id);
      // Team Leads may undo a route they made (for example a split that failed
      // half way), but not delete the manager's routes.
      if (String(route.metadata?.team_lead_creator_id || '') !== String(authUser.id)) {
        throw new HttpError(403, 'Only your manager can delete this route. You can archive it instead.');
      }
      await service.entities.SavedRoute.delete(route.id);
      return Response.json({ success: true });
    }

    throw new HttpError(400, 'Unknown route action.');
  } catch (error) {
    // HttpError and TeamLeadAccessError carry a status and a message written
    // for the person using the app. Anything else is an internal failure whose
    // details stay in the log.
    if (Number.isInteger(error?.status) && typeof error?.code === 'string') {
      return Response.json({ error: error.code, message: error.message }, { status: error.status });
    }
    console.error('[teamLeadRoutes]', error?.message || error);
    const retryable = isTransientDataRead(error);
    return Response.json({
      error: retryable ? 'temporarily_unavailable' : 'team_lead_route_failed',
      message: retryable ? 'FirstKnock is busy right now. Please try again in a moment.' : 'Route action failed.',
    }, { status: retryable ? 503 : 500 });
  }
});
