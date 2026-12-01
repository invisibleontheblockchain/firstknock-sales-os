// Team Lead mode for the signed-in app.
//
// A Team Lead is a rep their manager trusts to see and edit the team's routes
// (Flotilla field request, Nov 2026). Entity access rules only show a rep the
// routes assigned to them, so while a Team Lead is signed in, every
// SavedRoute read and write in the app goes through the teamLeadRoutes backend
// function instead. That function re-checks the manager's grant on every call,
// so the profile flag used here only decides which screens to show: a rep who
// sets it on their own profile gets refused by the server, not extra access.

let routeModeActive = false;
let activeUserId = '';
// The profile flag is only a hint and can be stale: a manager turned Team Lead
// off, or removed the rep and added them again. When the server says this
// account has no grant, Team Lead mode is switched off for it and the app goes
// back to ordinary rep access. Without this a rep with a stale flag was sent to
// the gateway for every route, refused every time, and saw no routes at all,
// including their own.
let deniedUserId = '';

export const TEAM_LEAD_DENIED_EVENT = 'fk-team-lead-denied';

export function isTeamLeadUser(user) {
  if (!user) return false;
  if (deniedUserId && String(user.id || '') === deniedUserId) return false;
  const appRole = String(user.app_role || user.data?.app_role || '').toLowerCase();
  const accountRole = String(user.role || user.data?.role || '').toLowerCase();
  const managerLike = user.is_owner === true || user.data?.is_owner === true
    || ['manager', 'admin'].includes(appRole) || ['manager', 'admin'].includes(accountRole);
  return !managerLike && appRole === 'rep'
    && (user.team_lead === true || user.data?.team_lead === true)
    && Boolean(user.team_manager_id || user.data?.team_manager_id);
}

export function setTeamLeadRouteMode(active, userId = '') {
  activeUserId = String(userId || '');
  routeModeActive = Boolean(active) && !(deniedUserId && activeUserId === deniedUserId);
}

export function teamLeadRouteModeActive() {
  return routeModeActive;
}

/** True once the server has refused this account's Team Lead access this session. */
export function teamLeadAccessDenied(userId) {
  return Boolean(deniedUserId) && String(userId || '') === deniedUserId;
}

/** "This account is not a Team Lead", as opposed to a route-level refusal or an outage. */
function isGrantDenial(error) {
  return error?.response?.status === 403 && error?.response?.data?.error === 'team_lead_required';
}

function noteGrantDenied() {
  deniedUserId = activeUserId || deniedUserId;
  routeModeActive = false;
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(TEAM_LEAD_DENIED_EVENT, { detail: { userId: deniedUserId } }));
  }
}

function rowsOf(response) {
  const data = response?.data ?? response;
  return Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
}

function functionError(error) {
  const message = error?.response?.data?.message || error?.message || 'Route action failed.';
  return Object.assign(new Error(message), {
    status: error?.response?.status,
    response: error?.response,
  });
}

/**
 * A SavedRoute entity handler with the SDK's shape, backed by teamLeadRoutes.
 * Methods the gateway does not cover (subscribe, schema helpers) fall through
 * to the real handler, which still only shows what entity rules allow.
 *
 * If the server says the account is not a Team Lead, the same call is made on
 * the real handler instead, so the rep keeps the routes entity rules already
 * give them. Outages and route-level refusals are reported, never retried there.
 */
export function createTeamLeadSavedRouteEntity(client, realEntity) {
  const call = async (payload, read, ordinary) => {
    if (!routeModeActive) return ordinary();
    let response;
    try {
      response = await client.functions.invoke('teamLeadRoutes', payload);
    } catch (error) {
      if (!isGrantDenial(error)) throw functionError(error);
      noteGrantDenied();
      return ordinary();
    }
    return read(response);
  };
  const body = (response) => response?.data ?? response;
  const item = (response) => body(response)?.item || null;
  const handler = {
    async filter(query = {}, sort = '-created_date', limit = 50, skip = 0, fields = undefined) {
      return call({ op: 'filter', query, sort, limit, skip, fields }, rowsOf,
        () => realEntity.filter(query, sort, limit, skip, fields));
    },
    async list(sort = '-created_date', limit = 50, skip = 0, fields = undefined) {
      return call({ op: 'list', query: {}, sort, limit, skip, fields }, rowsOf,
        () => realEntity.list(sort, limit, skip, fields));
    },
    async get(id) {
      return call({ op: 'get', id }, item, () => realEntity.get(id));
    },
    async update(id, data) {
      return call({ op: 'update', id, data }, item, () => realEntity.update(id, data));
    },
    async updateMany(query, update) {
      return call({ op: 'update_many', query, update }, body, () => realEntity.updateMany(query, update));
    },
    async delete(id) {
      return call({ op: 'delete', id }, body, () => realEntity.delete(id));
    },
    async create() {
      throw new Error('Save new routes from the map; Team Leads create routes through the route builder.');
    },
  };
  return new Proxy(handler, {
    get(target, prop) {
      if (prop in target) return target[prop];
      const value = realEntity?.[prop];
      return typeof value === 'function' ? value.bind(realEntity) : value;
    },
  });
}

/**
 * Wraps a client's entities so SavedRoute resolves to the Team Lead gateway
 * while Team Lead mode is on. Every other entity is untouched.
 */
export function installTeamLeadRouteGateway(client) {
  const sdkEntities = client.entities;
  let gateway = null;
  client.entities = new Proxy(sdkEntities, {
    get(target, prop, receiver) {
      if (prop === 'SavedRoute' && routeModeActive) {
        if (!gateway) gateway = createTeamLeadSavedRouteEntity(client, Reflect.get(target, prop, receiver));
        return gateway;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return client;
}
