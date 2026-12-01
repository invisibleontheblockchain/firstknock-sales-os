// Team Lead: a rep a manager trusts to see and edit the team's routes.
//
// Field request (Flotilla, Nov 2026). A Team Lead stays a rep on the manager's
// team (app_role 'rep', team_manager_id = manager), so every record they touch
// stays in the manager's workspace. What a Team Lead may do beyond a rep is
// decided ONLY by an active TeamLeadGrant, which only the setTeamLead function
// (service role) writes. User profile fields are self-editable, so they are
// never trusted for this.
//
// Team Leads may: view the team map, routes and results; create routes from
// houses already in the workspace; edit, reorder, split and assign routes to
// active reps on the team.
// Team Leads may not: run Precision pulls, change billing or seats, manage the
// team code or members, grant Team Lead, delete the manager's routes, see where
// reps are (live locations) or where they live (home bases and anchor
// addresses).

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

/** A timeout, rate limit or server error: the answer is unknown, not "no". */
export function isTransientDataRead(error) {
  const status = Number(error?.status || error?.response?.status || 0);
  return status === 408 || status === 429 || status >= 500;
}

/** A record that does not exist is `fallback`; an outage is thrown. */
async function read(load, fallback) {
  try {
    return await load();
  } catch (error) {
    if (isTransientDataRead(error)) throw error;
    return fallback;
  }
}

const busy = () => new TeamLeadAccessError(503, 'FirstKnock is busy right now. Please try again in a moment.', 'temporarily_unavailable');
const carriesTeamLeadHint = (user) => user?.team_lead === true || user?.data?.team_lead === true;

/**
 * Resolve the caller's Team Lead access, verified with the service role.
 * Returns { managerId, manager, member, grant } or null when the caller is not
 * a Team Lead.
 *
 * It never fails an ordinary rep or manager: if the check cannot be completed
 * they are simply not a Team Lead. For an account whose profile says it is a
 * Team Lead, "could not check" is thrown as a retryable 503 instead, because
 * quietly treating them as a rep would show an empty map or "route not found"
 * for routes they are allowed to see. The profile hint only chooses between
 * those two failure messages; it never grants anything.
 */
export async function resolveTeamLeadAccess(service, authUser) {
  try {
    return await lookupTeamLeadAccess(service, authUser);
  } catch (error) {
    console.warn('[teamLeadAccess] Team Lead check could not be completed.', error?.message || error);
    if (carriesTeamLeadHint(authUser)) throw busy();
    return null;
  }
}

async function lookupTeamLeadAccess(service, authUser) {
  if (!authUser?.id) return null;
  // Decided from the signed-in profile alone, before any extra read: a manager
  // is never a Team Lead. This can only ever say "no", and it keeps the check
  // free for managers on the busy map endpoints that call it.
  if (isManagerLikeAccount(authUser)) return null;
  const user = await read(() => service.entities.User.get(authUser.id), null);
  if (!user || identifier(user.id) !== identifier(authUser.id)) return null;
  if (isManagerLikeAccount(user)) return null;
  if (normalized(user.app_role || user.data?.app_role) !== 'rep') return null;
  const managerId = identifier(user.team_manager_id || user.data?.team_manager_id);
  if (!managerId || managerId === identifier(user.id)) return null;

  const grants = asRows(await read(() => service.entities.TeamLeadGrant
    .filter({ user_id: user.id, manager_id: managerId, active: true }, '-updated_date', 5), []));
  const candidate = grants.find((grant) => grantMatches(grant, { userId: user.id, managerId }));
  if (!candidate) return null;

  const member = await read(() => service.entities.TeamMember.get(candidate.team_member_id), null);
  if (!memberIsActiveRepOf(member, { userId: user.id, managerId, email: user.email })) return null;
  if (!grantMatches(candidate, { userId: user.id, managerId, member })) return null;

  const manager = await read(() => service.entities.User.get(managerId), null);
  if (!manager || !isManagerLikeAccount(manager)) return null;
  return { managerId, manager, member, grant: candidate, user };
}

/**
 * For the Team Lead gateway, where the answer decides whether the app shows a
 * Team Lead anything at all. "Not a Team Lead" (403, team_lead_required) and
 * "could not check right now" (503) are different answers: the app drops back
 * to ordinary rep access on the first, and simply retries on the second. A
 * blip must never be reported as a lost grant.
 */
export async function requireTeamLeadAccess(service, authUser) {
  let access;
  try {
    access = await lookupTeamLeadAccess(service, authUser);
  } catch (error) {
    console.warn('[teamLeadAccess] Team Lead check could not be completed.', error?.message || error);
    throw busy();
  }
  if (!access) throw new TeamLeadAccessError(403, 'Team Lead access is required for this.');
  return access;
}

/** An active rep (or the manager) a Team Lead may assign a route to. */
export async function resolveTeamAssignee(service, managerId, assigneeId) {
  const id = identifier(assigneeId);
  if (!id) return null;
  if (id === identifier(managerId)) {
    const manager = await read(() => service.entities.User.get(managerId), null);
    return manager ? { id: managerId, name: manager.full_name || 'Manager' } : null;
  }
  let member = await read(() => service.entities.TeamMember.get(id), null);
  if (!member) {
    member = asRows(await read(() => service.entities.TeamMember
      .filter({ manager_id: managerId, user_id: id }, '-created_date', 50), []))
      .find((row) => identifier(row.user_id) === id);
  }
  if (!member || identifier(member.manager_id) !== identifier(managerId)
    || normalized(member.status || 'active') === 'inactive') return null;
  return { id: member.id, name: member.name || 'Team member' };
}
