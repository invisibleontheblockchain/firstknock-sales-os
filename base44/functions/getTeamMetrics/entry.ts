// base44/functions/getTeamMetrics/entry.ts
import { createClientFromRequest } from "npm:@base44/sdk@0.8.31";

// base44/shared/teamActivity.js
var DAY_MS = 864e5;
var DOOR_STATUSES = /* @__PURE__ */ new Set(["SOLD", "QUALIFIED", "HARD_NO", "NOT_QUALIFIED", "CALLBACK", "NO_ANSWER", "NOT_MOVED_IN", "DM_NOT_HOME"]);
var TALKED_STATUSES = /* @__PURE__ */ new Set(["SOLD", "QUALIFIED", "HARD_NO", "NOT_QUALIFIED", "CALLBACK"]);
var NON_DOOR_SOURCES = /* @__PURE__ */ new Set(["house_note", "workflow_transition", "decision_clear"]);
var normalized = (value) => String(value || "").trim().toLowerCase();
var identifier = (value) => String(value || "").trim();
var dayFormatters = /* @__PURE__ */ new Map();
var dayKeyBuckets = /* @__PURE__ */ new Map();
var DAY_KEY_BUCKET_MS = 9e5;
function formatActivityDay(ms, timeZone) {
  if (!dayFormatters.has(timeZone)) dayFormatters.set(timeZone, new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }));
  const parts = Object.fromEntries(dayFormatters.get(timeZone).formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
// Formatting a date in a time zone is the slowest step here (~0.5 s per 40k
// logs). Every UTC offset is a multiple of 15 minutes, so local midnight falls
// on a 15-minute boundary and the whole bucket shares one day. A bucket is
// cached only when its first and last millisecond agree, so this stays exact.
function activityDayKey(value, timeZone = "UTC") {
  const ms = new Date(value).getTime();
  if (!Number.isFinite(ms)) return null;
  const bucket = Math.floor(ms / DAY_KEY_BUCKET_MS);
  let zone = dayKeyBuckets.get(timeZone);
  if (!zone || zone.size > 2e5) dayKeyBuckets.set(timeZone, zone = /* @__PURE__ */ new Map());
  const cached = zone.get(bucket);
  if (cached) return cached;
  const start = bucket * DAY_KEY_BUCKET_MS;
  const first = formatActivityDay(start, timeZone);
  if (first !== formatActivityDay(start + DAY_KEY_BUCKET_MS - 1, timeZone)) return formatActivityDay(ms, timeZone);
  zone.set(bucket, first);
  return first;
}
function isTeamDoorLog(log) {
  return log?.counts_as_knock !== false && DOOR_STATUSES.has(String(log?.parsed_status || "").trim().toUpperCase()) && !NON_DOOR_SOURCES.has(normalized(log?.source)) && normalized(log?.raw_input_text) !== "photo proof uploaded";
}
function isTeamLogInPeriod(log, period = "all", timeZone = "UTC", now = /* @__PURE__ */ new Date()) {
  if (!isTeamDoorLog(log)) return false;
  const date = new Date(log?.created_date);
  const current = new Date(now);
  if (!log?.created_date || !Number.isFinite(date.getTime())) return false;
  if (period === "all") return true;
  const limit = { today: 1, week: 7, month: 30 }[period];
  if (!limit) return false;
  const days = (Date.parse(activityDayKey(current, timeZone)) - Date.parse(activityDayKey(date, timeZone))) / DAY_MS;
  return days >= 0 && days < limit;
}
function indexIdentity(index, key, member) {
  const value = identifier(key);
  if (!value) return;
  if (index.has(value) && index.get(value) !== member) index.set(value, null);
  else if (!index.has(value)) index.set(value, member);
}
function buildTeamActivityIndex(members = []) {
  const byUserId = /* @__PURE__ */ new Map();
  const byMemberId = /* @__PURE__ */ new Map();
  const byEmail = /* @__PURE__ */ new Map();
  for (const member of members) {
    indexIdentity(byMemberId, member?.id, member);
    for (const alias of member?.activity_member_ids || []) indexIdentity(byMemberId, alias, member);
    indexIdentity(byUserId, member?.user_id || (member?.isTeamManager ? member.id : ""), member);
    indexIdentity(byEmail, normalized(member?.email), member);
  }
  return { byUserId, byMemberId, byEmail };
}
function resolveTeamLogMember(log, membersOrIndex = []) {
  const index = Array.isArray(membersOrIndex) ? buildTeamActivityIndex(membersOrIndex) : membersOrIndex;
  const resolveId = (id) => {
    const byUser = index.byUserId.has(id) ? index.byUserId.get(id) : void 0;
    const byMember = index.byMemberId.has(id) ? index.byMemberId.get(id) : void 0;
    if (byUser !== void 0 && byMember !== void 0 && byUser !== byMember) return null;
    return byUser || byMember || null;
  };
  const actorId = identifier(log?.logged_by_user_id);
  if (actorId) return resolveId(actorId);
  for (const field of ["rep_id", "actor_user_id", "created_by_id"]) {
    const id = identifier(log?.[field]);
    if (!id) continue;
    return resolveId(id);
  }
  return index.byEmail.get(normalized(log?.created_by)) || null;
}
function emptyMetrics() {
  return { sales: 0, knocks: 0, doorsKnocked: 0, talkedTo: 0, conversion: 0, contactRate: 0, revenue: 0, callbacks: 0, outcomes: {} };
}
function addLog(metrics, log) {
  const status = String(log.parsed_status || "").trim().toUpperCase();
  // Door decisions by outcome, so a day reads as "42 knocked, 3 set, 25 no answer".
  metrics.outcomes[status] = (metrics.outcomes[status] || 0) + 1;
  metrics.knocks += 1;
  metrics.doorsKnocked += 1;
  if (status === "SOLD") {
    metrics.sales += 1;
    const amount = Number(log.sale_amount || 0);
    if (Number.isFinite(amount) && amount > 0) metrics.revenue += amount;
  }
  if (TALKED_STATUSES.has(status)) metrics.talkedTo += 1;
  if (status === "CALLBACK") metrics.callbacks += 1;
}
function finishMetrics(metrics) {
  metrics.conversion = metrics.knocks ? metrics.sales / metrics.knocks * 100 : 0;
  metrics.contactRate = metrics.knocks ? metrics.talkedTo / metrics.knocks * 100 : 0;
  return metrics;
}
function dayBucket(days, day) {
  if (!days.has(day)) days.set(day, { date: day, ...emptyMetrics() });
  return days.get(day);
}
function activityKey(log, position) {
  if (log?.id) return `id:${log.id}`;
  return `legacy:${position}`;
}
function actionKey(log) {
  const actor = identifier(log?.logged_by_user_id || log?.rep_id || log?.actor_user_id || log?.created_by_id) || normalized(log?.created_by);
  return log?.idempotency_key && actor ? `${actor}:${log.idempotency_key}` : null;
}
function isTeamActivityScopeLog(log, {
  managerId,
  managerEmail = "",
  ownedRouteIds = []
} = {}, membersOrIndex = []) {
  const expectedManager = identifier(managerId);
  const tenant = identifier(log?.manager_id);
  if (tenant) return expectedManager ? tenant === expectedManager : !!resolveTeamLogMember(log, membersOrIndex);
  const ownedRoutes = ownedRouteIds instanceof Set ? ownedRouteIds : new Set(ownedRouteIds.map(identifier));
  if (identifier(log?.route_id) && ownedRoutes.has(identifier(log.route_id))) return true;
  const actorId = identifier(log?.logged_by_user_id || log?.rep_id || log?.actor_user_id || log?.created_by_id);
  const actor = actorId ? resolveTeamLogMember(log, membersOrIndex) : null;
  return !!expectedManager && (actorId ? actorId === expectedManager || actor?.isTeamManager === true : !!normalized(managerEmail) && normalized(log?.created_by) === normalized(managerEmail));
}
// Scope, de-duplicate and order the logs once. Nothing here depends on the
// period, so callers that need several periods share one result.
function prepareTeamActivityLogs({
  members = [],
  logs = [],
  managerId,
  managerEmail = "",
  ownedRouteIds = []
} = {}) {
  const index = buildTeamActivityIndex(members);
  const unique = /* @__PURE__ */ new Map();
  const scope = { managerId, managerEmail, ownedRouteIds: new Set(ownedRouteIds) };
  logs.forEach((log, position) => {
    if (!isTeamActivityScopeLog(log, scope, index)) return;
    const key = activityKey(log, position);
    const previous = unique.get(key);
    if (!previous || Date.parse(log.updated_date || log.created_date) > Date.parse(previous.updated_date || previous.created_date)) unique.set(key, log);
  });
  // Parse each timestamp once rather than twice per comparison. Same
  // comparison values on a stable sort, so the same order.
  const ordered = [...unique.values()].map((log) => [Date.parse(log.updated_date || log.created_date), log]).sort((a, b) => b[0] - a[0]).map((entry) => entry[1]);
  const actions = /* @__PURE__ */ new Set();
  const deduped = [];
  for (const log of ordered) {
    const action = actionKey(log);
    if (action && actions.has(action)) continue;
    if (action) actions.add(action);
    deduped.push(log);
  }
  return { index, logs: deduped };
}
function buildTeamActivity({
  members = [],
  logs = [],
  managerId,
  managerEmail = "",
  ownedRouteIds = [],
  restrictToMembers = false,
  period = "all",
  timeZone = "UTC",
  now = /* @__PURE__ */ new Date(),
  prepared = null
} = {}) {
  const { index, logs: orderedLogs } = prepared || prepareTeamActivityLogs({ members, logs, managerId, managerEmail, ownedRouteIds });
  const rows = members.filter((member) => member?.id).map((member) => ({
    id: member.id,
    user_id: member.user_id || null,
    name: member.name || member.full_name || "Team Member",
    email: member.email || "",
    role: member.role || "rep",
    status: member.status || "active",
    color: member.color || "#FFD700",
    metrics: emptyMetrics(),
    history: []
  }));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const memberDays = new Map(rows.map((row) => [row.id, /* @__PURE__ */ new Map()]));
  const totals = emptyMetrics();
  const outcomeCounts = Object.fromEntries([...DOOR_STATUSES].map((status) => [status, 0]));
  const days = /* @__PURE__ */ new Map();
  for (const log of orderedLogs) {
    if (!isTeamLogInPeriod(log, period, timeZone, now)) continue;
    const member = resolveTeamLogMember(log, index);
    if (restrictToMembers && !member) continue;
    const date = activityDayKey(log.created_date, timeZone);
    addLog(totals, log);
    outcomeCounts[String(log.parsed_status || "").trim().toUpperCase()] += 1;
    addLog(dayBucket(days, date), log);
    const row = member && byId.get(member.id);
    if (!row) continue;
    addLog(row.metrics, log);
    addLog(dayBucket(memberDays.get(row.id), date), log);
  }
  for (const row of rows) {
    finishMetrics(row.metrics);
    row.history = [...memberDays.get(row.id).values()].sort((a, b) => a.date.localeCompare(b.date)).map((day) => ({ ...finishMetrics(day), score: day.sales }));
  }
  return {
    rows,
    totals: finishMetrics(totals),
    outcome_counts: outcomeCounts,
    daily: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map(finishMetrics)
  };
}

// base44/shared/teamMembershipLifecycle.js
var normalized2 = (value) => String(value || "").trim().toLowerCase();
var identifier2 = (value) => String(value || "").trim();
function isActiveTeamRep(member) {
  return normalized2(member?.role) === "rep" && normalized2(member?.status) === "active";
}
async function loadAllTeamRows(entity, query, { sort = "-created_date", pageSize = 100, maxPages = 100 } = {}) {
  const rows = /* @__PURE__ */ new Map();
  const pages = /* @__PURE__ */ new Set();
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const response = await entity.filter(query, sort, pageSize, pageIndex * pageSize);
    const page = Array.isArray(response) ? response : response?.items;
    if (!Array.isArray(page)) throw new Error("The team membership response could not be verified.");
    for (const row of page) if (row?.id) rows.set(String(row.id), row);
    if (page.length < pageSize) return [...rows.values()];
    const signature = JSON.stringify(page.map((row) => String(row?.id || "")));
    if (pages.has(signature)) throw new Error("The team membership lookup repeated a page. Please retry.");
    pages.add(signature);
  }
  throw new Error("The team membership lookup exceeded its verification limit.");
}
function chronologicalMemberOrder(left, right) {
  const leftTime = Date.parse(left?.created_date);
  const rightTime = Date.parse(right?.created_date);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) return leftTime - rightTime;
  if (Number.isFinite(leftTime) !== Number.isFinite(rightTime)) return Number.isFinite(leftTime) ? -1 : 1;
  const leftId = identifier2(left?.id);
  const rightId = identifier2(right?.id);
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}
function selectCanonicalTeamMember(rows, user, {
  managerId,
  memberId = "",
  allowUnlinked = false,
  includeInactive = false
} = {}) {
  const userId = identifier2(user?.id);
  const email = normalized2(user?.email);
  const expectedManager = identifier2(managerId);
  if (!userId || !email || !expectedManager) return null;
  const matching = rows.filter((member) => {
    const linkedUser = identifier2(member?.user_id);
    const status = normalized2(member?.status);
    return identifier2(member?.id) && identifier2(member?.manager_id) === expectedManager && normalized2(member?.role) === "rep" && normalized2(member?.email) === email && (status === "active" || includeInactive && status === "inactive") && (linkedUser === userId || allowUnlinked && !linkedUser);
  });
  matching.sort((left, right) => {
    const activeDifference = Number(isActiveTeamRep(right)) - Number(isActiveTeamRep(left));
    if (activeDifference) return activeDifference;
    const linkedDifference = Number(identifier2(right.user_id) === userId) - Number(identifier2(left.user_id) === userId);
    if (linkedDifference) return linkedDifference;
    const cachedDifference = Number(identifier2(right.id) === identifier2(memberId)) - Number(identifier2(left.id) === identifier2(memberId));
    return cachedDifference || chronologicalMemberOrder(left, right);
  });
  return matching[0] || null;
}

// base44/shared/companySeatAccess.js
var normalized3 = (value) => String(value || "").trim().toLowerCase();
function isCompanyManager(user) {
  return user?.is_owner === true || ["manager", "admin"].includes(normalized3(user?.app_role || user?.data?.app_role)) || ["manager", "admin"].includes(normalized3(user?.role || user?.data?.role));
}
function membershipRequired() {
  return Object.assign(new Error("Your company membership needs to be verified. Ask your manager to check your team access."), {
    status: 403,
    code: "team_membership_required"
  });
}
async function resolveOutcomeBillingContext(base44, authenticatedUser) {
  const actor = await base44.asServiceRole.entities.User.get(authenticatedUser.id).catch(() => null);
  if (!actor || normalized3(actor.email) !== normalized3(authenticatedUser.email)) {
    throw Object.assign(new Error("The authenticated account could not be verified."), {
      status: 401,
      code: "invalid_authenticated_user"
    });
  }
  const personalContext = { actor, billingUser: actor, managerId: actor.id, teamMember: null };
  let managerId = String(actor.team_manager_id || actor.data?.team_manager_id || "").trim();
  const memberId = String(actor.team_member_id || actor.data?.team_member_id || "").trim();
  const appRole = normalized3(actor.app_role || actor.data?.app_role);
  const teamAccount = appRole === "rep" || !!memberId && !["manager", "admin"].includes(appRole);
  if (managerId === String(actor.id)) {
    if (teamAccount) throw membershipRequired();
    return personalContext;
  }
  if (!managerId && !teamAccount && (actor.is_owner === true || normalized3(actor.role) === "admin")) return personalContext;
  // Start the own-roster read alongside the membership check for non-owner
  // managers, without awaiting it here so downstream tenant log reads start
  // immediately as soon as the membership check clears.
  const mayBePersonalManager = !managerId && !teamAccount;
  const prefetchedOwnRosterPromise = mayBePersonalManager
    ? loadAllTeamRows(base44.asServiceRole.entities.TeamMember, { manager_id: actor.id }, { pageSize: 500 })
    : null;
  if (prefetchedOwnRosterPromise) prefetchedOwnRosterPromise.catch(() => {});
  const memberships = await loadAllTeamRows(base44.asServiceRole.entities.TeamMember, {
    user_id: actor.id,
    ...managerId ? { manager_id: managerId } : {}
  }, { sort: "-updated_date" });
  const verified = memberships.filter(
    (member) => String(member?.user_id || "") === String(actor.id) && !!member?.manager_id && (!managerId || String(member.manager_id) === managerId) && normalized3(member?.email) === normalized3(actor.email) && String(member.manager_id) !== String(actor.id) && isActiveTeamRep(member)
  );
  if (!managerId) {
    const managerIds = [...new Set(verified.map((member) => String(member.manager_id)))];
    if (!managerIds.length && !teamAccount) return { ...personalContext, prefetchedMembersPromise: prefetchedOwnRosterPromise };
    if (managerIds.length !== 1) throw membershipRequired();
    managerId = managerIds[0];
  }
  const teamMember = selectCanonicalTeamMember(verified, actor, { managerId, memberId });
  if (!teamMember) throw membershipRequired();
  const prefetchedTeamRosterPromise = loadAllTeamRows(base44.asServiceRole.entities.TeamMember, { manager_id: managerId }, { pageSize: 500 });
  prefetchedTeamRosterPromise.catch(() => {});
  const billingUser = await base44.asServiceRole.entities.User.get(managerId).catch(() => null);
  if (!billingUser || !isCompanyManager(billingUser)) throw membershipRequired();
  return { actor, billingUser, managerId, teamMember, prefetchedMembersPromise: prefetchedTeamRosterPromise };
}

// base44/shared/teamRoster.js
var normalized4 = (value) => String(value || "").trim().toLowerCase();
var isActive = (member) => normalized4(member?.status || "active") !== "inactive";
function matchesManager(member, manager) {
  return member.user_id ? member.user_id === manager.id : member.id === manager.id || !!member.email && normalized4(member.email) === normalized4(manager.email);
}
function buildTeamRoster(members = [], manager, currentUserId, activeTeamCode = "all") {
  const unique = /* @__PURE__ */ new Map();
  for (const member of members) {
    if (!member?.id || manager && matchesManager(member, manager)) continue;
    if (activeTeamCode !== "all" && member.invite_code !== activeTeamCode) continue;
    const key = member.user_id ? `user:${member.user_id}` : normalized4(member.email) || `member:${member.id}`;
    if (!unique.has(key) || !isActive(unique.get(key)) && isActive(member)) unique.set(key, member);
  }
  const roster = [...unique.values()];
  if (!manager?.id) return roster;
  const existing = members.find((member) => matchesManager(member, manager));
  return [{
    ...existing,
    ...manager,
    id: existing?.id || manager.id,
    isTeamManager: true,
    isManagerSelf: currentUserId === manager.id,
    auto_assign_enabled: false
  }, ...roster];
}

// base44/shared/teamActivityLogs.js
var identifier3 = (value) => String(value || "").trim();
var normalized5 = (value) => identifier3(value).toLowerCase();
var asArray = (value) => Array.isArray(value) ? value : value?.items;
var unavailable = (message) => Object.assign(new Error(message), { status: 503 });
var PAGE_WAVE_SIZE = 4;
async function loadPages(entity, query, { pageSize = 5e3, maxPages = 100, fields = void 0, countTotal = false } = {}) {
  const rows = /* @__PURE__ */ new Map();
  const signatures = /* @__PURE__ */ new Set();
  const absorbPage = (result) => {
    if (!Array.isArray(result)) throw unavailable("Team activity could not be verified. Please retry.");
    for (const row of result) if (row?.id) rows.set(String(row.id), row);
    if (result.length < pageSize) return true;
    const signature = JSON.stringify(result.map((row) => row?.id));
    if (signatures.has(signature)) throw unavailable("Team activity pagination did not advance. Please retry.");
    signatures.add(signature);
    return false;
  };
  const countPromise = countTotal && typeof entity.count === "function"
    ? Promise.resolve().then(() => entity.count(query)).then((value) => (Number.isFinite(Number(value)) ? Number(value) : null)).catch(() => null)
    : Promise.resolve(null);
  const first = asArray(await entity.filter(query, "-created_date", pageSize, 0, fields));
  if (absorbPage(first)) return [...rows.values()];
  const knownTotal = await countPromise;
  // When total count is known, request only the exact remaining pages instead
  // of firing wasted deep-skip scans past the end of the dataset.
  const exactPages = Number.isFinite(knownTotal) && knownTotal >= first.length
    ? Math.min(maxPages, Math.max(2, Math.ceil(knownTotal / pageSize)))
    : null;
  for (let page = 1; page < maxPages; ) {
    const waveLimit = exactPages && page < exactPages
      ? Math.min(PAGE_WAVE_SIZE, exactPages - page)
      : Math.min(PAGE_WAVE_SIZE, maxPages - page);
    const wave = await Promise.all(
      Array.from({ length: waveLimit }, (_, offset) => (
        entity.filter(query, "-created_date", pageSize, (page + offset) * pageSize, fields).then(asArray)
      ))
    );
    for (const result of wave) {
      if (absorbPage(result)) return [...rows.values()];
    }
    page += waveLimit;
  }
  throw unavailable("There is too much activity to summarize. Choose a shorter period.");
}
var DOOR_STATUS_LIST = [...DOOR_STATUSES];
var NON_DOOR_SOURCE_LIST = [...NON_DOOR_SOURCES];
var DOOR_LOG_QUERY = {
  parsed_status: { $in: DOOR_STATUS_LIST },
  counts_as_knock: { $ne: false },
  source: { $nin: NON_DOOR_SOURCE_LIST }
};
// Only what team activity reads. Full SavedRoute rows carry each route's saved
// road path (~120 KB a route), and full log rows carry addresses, notes and
// photo links; reading them whole made this ~270 MB for a 15-rep company.
var ROUTE_SCOPE_FIELDS = ["id", "manager_id", "created_by"];
var TEAM_ACTIVITY_LOG_FIELDS = [
  "id",
  "created_date",
  "updated_date",
  "created_by",
  "created_by_id",
  "manager_id",
  "logged_by_user_id",
  "rep_id",
  "actor_user_id",
  "route_id",
  "idempotency_key",
  "parsed_status",
  "sale_amount",
  "counts_as_knock",
  "source",
  "raw_input_text"
];
var LOG_TENANT_FIELDS = ["id", "manager_id"];
var LEGACY_SCOPE_FIELDS = [
  "id",
  "manager_id",
  "route_id",
  "logged_by_user_id",
  "rep_id",
  "actor_user_id",
  "created_by_id",
  "created_by"
];
var LEGACY_PROBE_LIMIT = 500;
var LOG_ID_BATCH = 100;
async function mapWithConcurrency(values, fn, concurrency = 3) {
  let next = 0;
  const results = [];
  await Promise.all(Array.from({ length: Math.min(values.length, concurrency) }, async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await fn(values[index]);
    }
  }));
  return results;
}
async function loadTenantDoorLogs(entity, managerId, dateQuery) {
  try {
    return await loadPages(
      entity,
      { manager_id: managerId, ...DOOR_LOG_QUERY, ...dateQuery },
      { fields: TEAM_ACTIVITY_LOG_FIELDS, countTotal: true }
    );
  } catch (error) {
    const status = Number(error?.status || error?.response?.status || 0);
    if (status !== 400) throw error;
    return loadPages(
      entity,
      { manager_id: managerId, ...dateQuery },
      { fields: TEAM_ACTIVITY_LOG_FIELDS, countTotal: true }
    );
  }
}
// Legacy tenant-less logs (missing/null/empty manager_id) are rare historical
// rows. Probing them once with two small indexed queries avoids firing 5-9
// unindexed $or full-collection scans on created_by/created_by_id on every Team
// load. If a deployment ever has >= 500 tenant-less logs, this falls back to
// scoped per-identity/per-route legacy reads.
async function probeLegacyInteractionLogs(entity, extraQuery) {
  const runPair = async (queryExtra) => {
    const [nullOrEmptyRaw, missingRaw] = await Promise.all([
      entity.filter({ manager_id: { $in: [null, ""] }, ...queryExtra }, "-created_date", LEGACY_PROBE_LIMIT, 0, LEGACY_SCOPE_FIELDS),
      entity.filter({ manager_id: { $exists: false }, ...queryExtra }, "-created_date", LEGACY_PROBE_LIMIT, 0, LEGACY_SCOPE_FIELDS)
    ]);
    const nullOrEmpty = asArray(nullOrEmptyRaw);
    const missing = asArray(missingRaw);
    if (!Array.isArray(nullOrEmpty) || !Array.isArray(missing)) return { complete: false, rows: [] };
    if (nullOrEmpty.length >= LEGACY_PROBE_LIMIT || missing.length >= LEGACY_PROBE_LIMIT) {
      return { complete: false, rows: [] };
    }
    const byId = /* @__PURE__ */ new Map();
    for (const row of [...nullOrEmpty, ...missing]) {
      const id = identifier3(row?.id);
      if (!id || identifier3(row?.manager_id)) continue;
      byId.set(id, row);
    }
    return { complete: true, rows: [...byId.values()] };
  };
  try {
    return await runPair({ ...DOOR_LOG_QUERY, ...extraQuery });
  } catch (error) {
    const status = Number(error?.status || error?.response?.status || 0);
    if (status !== 400) throw error;
    try {
      return await runPair(extraQuery);
    } catch (fallbackError) {
      const fallbackStatus = Number(fallbackError?.status || fallbackError?.response?.status || 0);
      if (fallbackStatus === 400) return { complete: false, rows: [] };
      throw fallbackError;
    }
  }
}
async function loadLegacyPages(entity, filter, extraQuery, options) {
  try {
    const [nullOrEmpty, missing] = await Promise.all([
      loadPages(entity, { ...filter, manager_id: { $in: [null, ""] }, ...extraQuery }, options),
      loadPages(entity, { ...filter, manager_id: { $exists: false }, ...extraQuery }, options)
    ]);
    const byId = /* @__PURE__ */ new Map();
    for (const row of [...nullOrEmpty, ...missing]) if (row?.id) byId.set(String(row.id), row);
    return [...byId.values()];
  } catch (error) {
    const status = Number(error?.status || error?.response?.status || 0);
    if (status !== 400) throw error;
    return loadPages(entity, { ...filter, ...extraQuery }, options);
  }
}
function managerProfile(manager) {
  return {
    id: manager.id,
    user_id: manager.id,
    manager_id: manager.id,
    name: manager.full_name || manager.data?.full_name || "Team Manager",
    email: manager.email,
    role: "manager",
    status: "active",
    color: "#FFD700",
    profile_image_url: manager.profile_image_url || manager.data?.profile_image_url || null
  };
}
async function loadTeamActivityContext(base44, { period = "all", now = /* @__PURE__ */ new Date() } = {}) {
  const identity = await base44.auth.me();
  if (!identity?.id) throw Object.assign(new Error("Sign in to view team activity."), { status: 401 });
  const context = await resolveOutcomeBillingContext(base44, identity);
  const managesTeam = !context.teamMember && isCompanyManager(context.actor);
  if (!context.teamMember && !managesTeam) {
    throw Object.assign(new Error("Join a team before viewing its activity."), { status: 403 });
  }
  const managerId = identifier3(context.managerId);
  if (!managerId || identifier3(context.billingUser?.id) !== managerId || !isCompanyManager(context.billingUser)) {
    throw Object.assign(new Error("Your team manager could not be verified."), { status: 403 });
  }
  const service = base44.asServiceRole.entities;
  const manager = managerProfile(context.billingUser);
  const days = { today: 1, week: 7, month: 30 }[period];
  const dateQuery = days ? {
    created_date: {
      $lte: new Date(new Date(now).getTime() + 2 * 864e5).toISOString(),
      $gte: new Date(new Date(now).getTime() - (days + 2) * 864e5).toISOString()
    }
  } : {};
  // Start the tenant door-log read and the lightweight legacy probe immediately
  // alongside the roster so Wave 0 stays well within the Worker's 6-connection
  // budget and skips SavedRoute + per-identity scans when no legacy rows apply.
  const tenantRowsPromise = loadTenantDoorLogs(service.InteractionLog, managerId, dateQuery);
  tenantRowsPromise.catch(() => {});
  const legacyProbePromise = probeLegacyInteractionLogs(service.InteractionLog, dateQuery);
  legacyProbePromise.catch(() => {});
  const rosterPromise = context.prefetchedMembersPromise || loadAllTeamRows(service.TeamMember, { manager_id: managerId }, { pageSize: 500 });
  const [rosterRows, legacyProbe] = await Promise.all([rosterPromise, legacyProbePromise]);
  const roster = rosterRows.filter((member) => identifier3(member.manager_id) === managerId);
  const members = buildTeamRoster(roster, manager, context.actor.id).map((member) => ({
    ...member,
    activity_member_ids: roster.filter((row) => row.user_id && identifier3(row.user_id) === identifier3(member.user_id)).map((row) => identifier3(row.id))
  }));
  const ownedRouteIds = /* @__PURE__ */ new Set();
  const missingIds = /* @__PURE__ */ new Set();
  let tenantRows;
  if (legacyProbe.complete) {
    const legacyRouteIds = [...new Set(legacyProbe.rows.map((row) => identifier3(row.route_id)).filter(Boolean))];
    const routeBatches = [];
    for (let offset = 0; offset < legacyRouteIds.length; offset += LOG_ID_BATCH) {
      routeBatches.push(legacyRouteIds.slice(offset, offset + LOG_ID_BATCH));
    }
    const [resolvedTenantRows, routeGroups] = await Promise.all([
      tenantRowsPromise,
      routeBatches.length
        ? mapWithConcurrency(routeBatches, (batch) => loadPages(service.SavedRoute, { id: { $in: batch } }, { pageSize: 500, fields: ROUTE_SCOPE_FIELDS }))
        : Promise.resolve([])
    ]);
    tenantRows = resolvedTenantRows;
    for (const group of routeGroups) for (const route of group) {
      const tenant = identifier3(route.manager_id);
      if (tenant === managerId || !tenant && normalized5(route.created_by) === normalized5(manager.email)) ownedRouteIds.add(identifier3(route.id));
    }
    const scopedLegacyScope = { managerId, managerEmail: manager.email || "", ownedRouteIds };
    const memberIndex = buildTeamActivityIndex(members);
    for (const row of legacyProbe.rows) {
      const id = identifier3(row.id);
      const tenant = identifier3(row.manager_id);
      if (id && !tenant && isTeamActivityScopeLog(row, scopedLegacyScope, memberIndex)) missingIds.add(id);
    }
  } else {
    const routePromises = [
      loadPages(service.SavedRoute, { manager_id: managerId }, { pageSize: 500, fields: ROUTE_SCOPE_FIELDS }),
      ...manager.email ? [loadLegacyPages(service.SavedRoute, { created_by: manager.email }, {}, { pageSize: 500, fields: ROUTE_SCOPE_FIELDS })] : []
    ];
    const routeGroups = await Promise.all(routePromises);
    for (const group of routeGroups) for (const route of group) {
      const tenant = identifier3(route.manager_id);
      if (tenant === managerId || !tenant && normalized5(route.created_by) === normalized5(manager.email)) ownedRouteIds.add(identifier3(route.id));
    }
    const identities = {
      logged_by_user_id: /* @__PURE__ */ new Set(),
      created_by_id: /* @__PURE__ */ new Set(),
      rep_id: /* @__PURE__ */ new Set(),
      created_by: /* @__PURE__ */ new Set(),
      route_id: ownedRouteIds
    };
    for (const member of members) {
      const userId = identifier3(member.user_id || (member.isTeamManager ? managerId : ""));
      for (const field of ["logged_by_user_id", "created_by_id"]) if (userId) identities[field].add(userId);
      for (const id of [member.id, userId, ...member.activity_member_ids || []]) if (id) identities.rep_id.add(identifier3(id));
      for (const email of [identifier3(member.email), normalized5(member.email)]) if (email) identities.created_by.add(email);
    }
    const filters = [];
    for (const [field, values] of Object.entries(identities)) {
      const items = [...values];
      for (let offset = 0; offset < items.length; offset += 100) filters.push({ [field]: { $in: items.slice(offset, offset + 100) } });
    }
    const [resolvedTenantRows, fallbackGroups] = await Promise.all([
      tenantRowsPromise,
      mapWithConcurrency(filters, (filter) => loadLegacyPages(
        service.InteractionLog,
        filter,
        dateQuery,
        { fields: LOG_TENANT_FIELDS }
      ))
    ]);
    tenantRows = resolvedTenantRows;
    for (const group of fallbackGroups) for (const row of group) {
      const id = identifier3(row.id);
      const tenant = identifier3(row.manager_id);
      if (id && (!tenant || tenant === managerId)) missingIds.add(id);
    }
  }
  const unique = /* @__PURE__ */ new Map();
  for (const log of tenantRows) {
    const tenant = identifier3(log.manager_id);
    if (!tenant || tenant === managerId) unique.set(identifier3(log.id), log);
  }
  const ids = [...missingIds].filter((id) => !unique.has(id));
  const idBatches = [];
  for (let offset = 0; offset < ids.length; offset += LOG_ID_BATCH) idBatches.push(ids.slice(offset, offset + LOG_ID_BATCH));
  const missingGroups = idBatches.length
    ? await mapWithConcurrency(idBatches, (batch) => loadPages(
      service.InteractionLog,
      { id: { $in: batch } },
      { fields: TEAM_ACTIVITY_LOG_FIELDS }
    ))
    : [];
  for (const group of missingGroups) for (const log of group) {
    const tenant = identifier3(log.manager_id);
    if (!tenant || tenant === managerId) unique.set(identifier3(log.id), log);
  }
  const candidates = [...unique.values()];
  const legacyScope = { ownedRouteIds: [...ownedRouteIds], managerEmail: manager.email || "" };
  const logs = candidates.filter((log) => isTeamActivityScopeLog(log, { managerId, ...legacyScope }, members));
  const visibleMembers = managesTeam ? members : members.filter(
    (member) => member.isTeamManager || normalized5(member.status) === "active"
  ).map((member) => Object.fromEntries([
    "id",
    "user_id",
    "manager_id",
    "name",
    "email",
    "role",
    "status",
    "color",
    "profile_image_url",
    "isTeamManager",
    "isManagerSelf",
    "activity_member_ids"
  ].filter((key) => member[key] !== void 0).map((key) => [key, member[key]])));
  return { managerId, manager, members: visibleMembers, logs, legacyScope };
}

// base44/functions/getTeamMetrics/entry.ts
var DAY_MS2 = 864e5;
Deno.serve(async (req) => {
  try {
    if (req.method === "OPTIONS") return new Response(null, { status: 204 });
    if (req.method !== "POST") return Response.json({ error: "Method not allowed." }, { status: 405 });
    const body = await req.json().catch(() => ({}));
    const timeZone = String(body.time_zone || "UTC").trim();
    try {
      new Intl.DateTimeFormat("en-US", { timeZone }).format(/* @__PURE__ */ new Date());
    } catch {
      return Response.json({ error: "Choose a valid time zone." }, { status: 400 });
    }
    const teamCode = String(body.active_team_code || "all").trim();
    if (!teamCode || teamCode.length > 100) return Response.json({ error: "Choose a valid team." }, { status: 400 });
    const base44 = createClientFromRequest(req);
    const context = await loadTeamActivityContext(base44, { period: "all" });
    const selectedMembers = teamCode === "all" ? context.members : context.members.filter(
      (member) => !member.isTeamManager && String(member.invite_code || "") === teamCode
    );
    if (teamCode !== "all" && !selectedMembers.length) {
      return Response.json({ error: "This team is not part of your company roster." }, { status: 404 });
    }
    const now = /* @__PURE__ */ new Date();
    const options = {
      members: selectedMembers,
      logs: context.logs,
      managerId: context.managerId,
      ...context.legacyScope,
      restrictToMembers: teamCode !== "all",
      timeZone,
      now
    };
    // Both periods share the same scoped, de-duplicated, ordered logs.
    const prepared = prepareTeamActivityLogs(options);
    const allTime = buildTeamActivity({ ...options, prepared, period: "all" });
    const recent = buildTeamActivity({ ...options, prepared, period: "week" });
    const today = Date.parse(activityDayKey(now, timeZone));
    const dailyByDate = new Map(allTime.daily.map((day) => [day.date, day]));
    const trend = Array.from({ length: 14 }, (_, index) => {
      const date = new Date(today - (13 - index) * DAY_MS2).toISOString().slice(0, 10);
      const day = dailyByDate.get(date) || {};
      return { date, knocks: day.knocks || 0, sales: day.sales || 0, talkedTo: day.talkedTo || 0 };
    });
    return Response.json({
      success: true,
      manager_id: context.managerId,
      scope: { active_team_code: teamCode, label: teamCode === "all" ? "All teams \xB7 all time" : "Selected team \xB7 all time" },
      time_zone: timeZone,
      all_time: allTime,
      recent,
      trend,
      generated_at: now.toISOString()
    });
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : Number(error?.response?.status) || 503;
    if (status >= 500) console.error("Team metrics could not be loaded:", error?.message || error);
    return Response.json({
      error: status >= 500 ? "Team activity is unavailable. Please retry." : error?.message || "Your company could not be verified.",
      ...typeof error?.code === "string" ? { code: error.code } : {}
    }, { status });
  }
});
