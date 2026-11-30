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

export function isTeamLeadUser(user) {
  if (!user) return false;
  const appRole = String(user.app_role || user.data?.app_role || '').toLowerCase();
  const accountRole = String(user.role || user.data?.role || '').toLowerCase();
  const managerLike = user.is_owner === true || user.data?.is_owner === true
    || ['manager', 'admin'].includes(appRole) || ['manager', 'admin'].includes(accountRole);
  return !managerLike && appRole === 'rep'
    && (user.team_lead === true || user.data?.team_lead === true)
    && Boolean(user.team_manager_id || user.data?.team_manager_id);
}

export function setTeamLeadRouteMode(active) {
  routeModeActive = Boolean(active);
}

export function teamLeadRouteModeActive() {
  return routeModeActive;
}

function rowsOf(response) {
  const data = response?.data ?? response;
  return Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
}

function functionError(error) {
  const message = error?.response?.data?.message || error?.message || 'Route action failed.';
  const wrapped = new Error(message);
  wrapped.status = error?.response?.status;
  wrapped.response = error?.response;
  return wrapped;
}

/**
 * A SavedRoute entity handler with the SDK's shape, backed by teamLeadRoutes.
 * Methods the gateway does not cover (subscribe, schema helpers) fall through
 * to the real handler, which still only shows what entity rules allow.
 */
export function createTeamLeadSavedRouteEntity(client, realEntity) {
  const call = async (payload) => {
    try {
      return await client.functions.invoke('teamLeadRoutes', payload);
    } catch (error) {
      throw functionError(error);
    }
  };
  const handler = {
    async filter(query = {}, sort = '-created_date', limit = 50, skip = 0, fields = undefined) {
      return rowsOf(await call({ op: 'filter', query, sort, limit, skip, fields }));
    },
    async list(sort = '-created_date', limit = 50, skip = 0, fields = undefined) {
      return rowsOf(await call({ op: 'list', query: {}, sort, limit, skip, fields }));
    },
    async get(id) {
      const response = await call({ op: 'get', id });
      return (response?.data ?? response)?.item || null;
    },
    async update(id, data) {
      const response = await call({ op: 'update', id, data });
      return (response?.data ?? response)?.item || null;
    },
    async updateMany(query, update) {
      const response = await call({ op: 'update_many', query, update });
      return response?.data ?? response;
    },
    async delete(id) {
      const response = await call({ op: 'delete', id });
      return response?.data ?? response;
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
