import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';
import { isManagerLikeAccount, memberIsActiveRepOf } from '../../shared/teamLeadAccess.js';

// A manager turns Team Lead on or off for one rep on their team. The grant row
// is the only thing that gives a rep Team Lead access; the TeamMember and User
// flags written here are display hints for the app and are never trusted.

const asRows = (value: any) => (Array.isArray(value) ? value : value?.items || []);
const normalized = (value: unknown) => String(value || '').trim().toLowerCase();

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const authUser = await base44.auth.me();
    if (!authUser?.id) throw new HttpError(401, 'Sign in to change team roles.');
    const service = base44.asServiceRole;
    const manager = await service.entities.User.get(authUser.id).catch(() => null);
    if (!manager || !isManagerLikeAccount(manager)) throw new HttpError(403, 'Only the team manager can change Team Leads.');

    const body = await req.json().catch(() => ({}));
    const memberId = String(body.team_member_id || '').trim();
    const enable = body.team_lead === true;
    if (!memberId) throw new HttpError(400, 'Choose a team member.');

    const member = await service.entities.TeamMember.get(memberId).catch(() => null);
    if (!member || String(member.manager_id) !== String(manager.id)) {
      throw new HttpError(404, 'That person is not on your team.');
    }
    if (enable) {
      if (!member.user_id) throw new HttpError(409, 'This rep needs to join your team before they can be a Team Lead.');
      const rep = await service.entities.User.get(member.user_id).catch(() => null);
      if (!rep || !memberIsActiveRepOf(member, { userId: rep.id, managerId: manager.id, email: rep.email })) {
        throw new HttpError(409, 'Only an active rep on your team can be a Team Lead.');
      }
      if (normalized(rep.app_role || rep.data?.app_role) !== 'rep'
        || String(rep.team_manager_id || rep.data?.team_manager_id || '') !== String(manager.id)) {
        throw new HttpError(409, 'This rep is not signed in to your team. Ask them to rejoin with your team code.');
      }
    }

    const existing = member.user_id
      ? asRows(await service.entities.TeamLeadGrant
        .filter({ manager_id: manager.id, user_id: member.user_id }, '-updated_date', 20)
        .catch(() => []))
      : [];
    if (enable) {
      const [keep, ...extra] = existing;
      const values = {
        manager_id: manager.id,
        team_member_id: member.id,
        user_id: member.user_id,
        email: normalized(member.email),
        active: true,
        granted_by: manager.id,
      };
      if (keep) await service.entities.TeamLeadGrant.update(keep.id, values);
      else await service.entities.TeamLeadGrant.create(values);
      for (const row of extra) await service.entities.TeamLeadGrant.update(row.id, { active: false, granted_by: manager.id });
    } else {
      for (const row of existing) {
        if (row.active !== false) await service.entities.TeamLeadGrant.update(row.id, { active: false, granted_by: manager.id });
      }
    }

    await service.entities.TeamMember.update(member.id, { team_lead: enable });
    if (member.user_id) {
      // The grant above is what gives or removes access. This flag is what puts
      // the rep's app into (or out of) the Team Lead view, so a failed write is
      // reported instead of swallowed: the manager would see the switch on
      // while the rep saw no change. Saving again is safe.
      try {
        await service.entities.User.update(member.user_id, { team_lead: enable });
      } catch (error) {
        console.warn('[setTeamLead] Could not update the rep app flag:', (error as Error)?.message);
        throw new HttpError(503, enable
          ? "Team Lead access was saved, but the rep's app could not be switched over yet. Turn it on again in a moment."
          : "Team Lead access was removed, but the rep's app could not be switched back yet. Turn it off again in a moment.");
      }
    }
    return Response.json({ success: true, team_member_id: member.id, team_lead: enable });
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    return Response.json({ error: error?.message || 'Could not change Team Lead access.' }, { status });
  }
});
