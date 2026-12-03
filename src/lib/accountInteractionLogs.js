import { base44 } from '@/api/base44Client';
import {
  dedupeEntities,
  getTenantManagerId,
  getUserEmail,
  recordBelongsToCurrentAccount,
  toEntityArray,
} from '@/lib/accountScope';

// A global list('-created_date', 5000) is NOT account-scoped: an owner/admin can
// read every account's rows, so this account's sold outcomes fall outside that
// newest-5000 window and the map derives ELIGIBLE (route color instead of the
// green sold pin). Query by the tenant key and the author instead.
// An owner who is ALSO on a team (role admin + team_manager_id) has two valid
// tenant keys: their own id and their team manager's id. The outcome service
// stamps manager_id with the team manager, so scoping to only one of them threw
// away this account's own sold outcomes.
export function getAccountManagerIds(user) {
  return [getTenantManagerId(user), user?.team_manager_id || user?.data?.team_manager_id]
    .filter(Boolean)
    .filter((id, index, all) => all.indexOf(id) === index);
}

// Only the fields the map, route progress, dispatch recommendations and
// client-side status derivation read. Keep `description` so isHouseNoteLog's
// fallback rule (!parsed_status && typeof description === 'string') still
// recognizes legacy house notes saved without their source tag.
export const ACCOUNT_INTERACTION_LOG_FIELDS = Object.freeze([
  'id',
  'address_hash',
  'created_date',
  'updated_date',
  'created_by',
  'created_by_id',
  'manager_id',
  'logged_by_user_id',
  'rep_id',
  'route_id',
  'parsed_status',
  'counts_as_knock',
  'source',
  'description',
  'workflow_action',
  'workflow_bucket',
  'sale_amount',
  'gps_proof_lat',
  'gps_proof_lng',
]);

async function filterCreatedByFallback(email, managerIds, limit, fields) {
  if (!email) return [];
  if (!managerIds.length) {
    return base44.entities.InteractionLog.filter({ created_by: email }, '-created_date', limit, 0, fields);
  }
  // Almost every modern row authored by this user is already covered by the
  // manager_id read above. Explicitly match missing/null/empty manager_id plus
  // any foreign tenant key so older rows are never dropped regardless of how
  // the backend handles null/missing fields under $nin.
  try {
    return await base44.entities.InteractionLog.filter(
      {
        created_by: email,
        $or: [
          { manager_id: { $exists: false } },
          { manager_id: null },
          { manager_id: '' },
          { manager_id: { $nin: managerIds } },
        ],
      },
      '-created_date',
      limit,
      0,
      fields,
    );
  } catch (error) {
    const status = Number(error?.status || error?.response?.status || 0);
    if (status !== 400) throw error;
    return base44.entities.InteractionLog.filter({ created_by: email }, '-created_date', limit, 0, fields);
  }
}

export async function fetchAccountInteractionLogs(user, limit = 5000, fields = ACCOUNT_INTERACTION_LOG_FIELDS) {
  const email = getUserEmail(user);
  const managerIds = getAccountManagerIds(user);
  const groups = await Promise.all([
    ...managerIds.map((managerId) => (
      base44.entities.InteractionLog.filter({ manager_id: managerId }, '-created_date', limit, 0, fields)
    )),
    filterCreatedByFallback(email, managerIds, limit, fields),
  ]);
  return dedupeEntities(groups.flatMap(toEntityArray));
}

// Outcomes are written by the outcome service, so their created_by is a service
// address rather than a rep email. Those rows are still owned by the account
// through manager_id — filtering on emails alone dropped every logged sale, so
// sold doors kept rendering as ELIGIBLE on the map.
export function scopeInteractionLogsToAccount(rows, user, teamMembers = []) {
  const list = Array.isArray(rows) ? rows : (rows?.items || []);
  if (!user) return [];
  const validEmails = new Set(
    [user.email, ...(teamMembers || []).map((m) => m?.email)]
      .filter(Boolean)
      .map((email) => String(email).toLowerCase())
  );
  const managerIds = new Set(getAccountManagerIds(user));
  return list.filter((log) => (
    (log?.created_by && validEmails.has(String(log.created_by).toLowerCase()))
    || (log?.manager_id && managerIds.has(log.manager_id))
    || recordBelongsToCurrentAccount(log, user)
  ));
}