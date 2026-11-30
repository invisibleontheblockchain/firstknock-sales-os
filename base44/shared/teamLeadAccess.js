// Team Lead: a rep a manager trusts to see and edit the team's routes.
//
// Field request (Flotilla, Nov 2026). A Team Lead stays a rep on the manager's
// team (app_role 'rep', team_manager_id = manager), so every record they touch
// stays in the manager's workspace. What a Team Lead may do beyond a rep is
// decided ONLY by an active TeamLeadGrant, which only the setTeamLead function
// (service role) writes. User profile fields are self-editable, so they are
// never trusted for this.
//
// Team Leads may: view the team map, routes, results and rep locations; create
// routes from houses already in the workspace; edit, reorder, split and assign
// routes to active reps on the team.
// Team Leads may not: run Precision pulls, change billing or seats, manage the
// team code or members, grant Team Lead, or delete routes.

const normalized = (value) => String(value || '').trim().toLowerCase();
const identifier = (value) => String(value || '').trim();
const asRows = (value) => (Array.isArray(value) ? value : value?.items || []);

export class TeamLeadAccessError extends Error {
  constructor(status, message, code = 'team_lead_required') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function isManagerLikeAccount(user) {
  const appRole = normalized(user?.app_role || user?.data?.app_role);
  const accountRole = normalized(user?.role || user?.data?.role);
  return user?.is_owner === true || user?.data?.is_owner === true
    || ['manager', 'admin'].includes(appRole) || ['manager', 'admin'].includes(accountRole);
}

/** Whether a grant row, as stored, still names this exact rep on this team. */
export function grantMatches(grant, { userId, managerId, member }) {
  return Boolean(grant)
    && grant.active === true
    && identifier(grant.user_id) === identifier(userId)
    && identifier(grant.manager_id) === identifier(managerId)
    && (!member || identifier(grant.team_member_id) === identifier(member.id));
}

/** Whether a TeamMember row is an active rep seat of this user on this team. */
export function memberIsActiveRepOf(member, { userId, managerId, email }) {
  return Boolean(member)
    && identifier(member.manager_id) === identifier(managerId)
    && identifier(member.user_id) === identifier(userId)
    && normalized(member.status || 'active') !== 'inactive'
    && (!email || normalized(member.email) === normalized(email));
}

/**
 * Resolve the caller's Team Lead access, verified with the service role.
 * Returns { managerId, manager, member, grant } or null when the caller is not
 * a Team Lead. Never throws for an ordinary rep or manager.
 */
export async function resolveTeamLeadAccess(service, authUser) {
  // Fail closed: any lookup problem means "not a Team Lead".
  try {
    return await lookupTeamLeadAccess(service, authUser);
  } catch (error) {
    console.warn('[teamLeadAccess] Team Lead check failed; treating the caller as a rep.', error?.message || error);
    return null;
  }
}

async function lookupTeamLeadAccess(service, authUser) {
  if (!authUser?.id) return null;
  const user = await service.entities.User.get(authUser.id).catch(() => null);
  if (!user || identifier(user.id) !== identifier(authUser.id)) return null;
  if (isManagerLikeAccount(user)) return null;
  if (normalized(user.app_role || user.data?.app_role) !== 'rep') return null;
  const managerId = identifier(user.team_manager_id || user.data?.team_manager_id);
  if (!managerId || managerId === identifier(user.id)) return null;

  const grants = asRows(await service.entities.TeamLeadGrant
    .filter({ user_id: user.id, manager_id: managerId, active: true }, '-updated_date', 5)
    .catch(() => []));
  const candidate = grants.find((grant) => grantMatches(grant, { userId: user.id, managerId }));
  if (!candidate) return null;

  const member = await service.entities.TeamMember.get(candidate.team_member_id).catch(() => null);
  if (!memberIsActiveRepOf(member, { userId: user.id, managerId, email: user.email })) return null;
  if (!grantMatches(candidate, { userId: user.id, managerId, member })) return null;

  const manager = await service.entities.User.get(managerId).catch(() => null);
  if (!manager || !isManagerLikeAccount(manager)) return null;
  return { managerId, manager, member, grant: candidate, user };
}

export async function requireTeamLeadAccess(service, authUser) {
  const access = await resolveTeamLeadAccess(service, authUser);
  if (!access) throw new TeamLeadAccessError(403, 'Team Lead access is required for this.');
  return access;
}

/** An active rep (or the manager) a Team Lead may assign a route to. */
export async function resolveTeamAssignee(service, managerId, assigneeId) {
  const id = identifier(assigneeId);
  if (!id) return null;
  if (id === identifier(managerId)) {
    const manager = await service.entities.User.get(managerId).catch(() => null);
    return manager ? { id: managerId, name: manager.full_name || 'Manager' } : null;
  }
  let member = await service.entities.TeamMember.get(id).catch(() => null);
  if (!member) {
    member = asRows(await service.entities.TeamMember
      .filter({ manager_id: managerId, user_id: id }, '-created_date', 50)
      .catch(() => []))
      .find((row) => identifier(row.user_id) === id);
  }
  if (!member || identifier(member.manager_id) !== identifier(managerId)
    || normalized(member.status || 'active') === 'inactive') return null;
  return { id: member.id, name: member.name || 'Team member' };
}
