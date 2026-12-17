import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';
import {
  DIRECT_MAIL_CHUNK_SIZE,
  DIRECT_MAIL_MAX_ROUTES,
  DIRECT_MAIL_MAX_SELECTION,
  DIRECT_MAIL_RECIPIENT_MODES,
  buildLobAddress,
  directMailAccess,
  lobKeyMode,
} from '../../shared/lobDirectMail.js';
import { tenantManagerId, toEntityArray } from '../../shared/accountTenancy.js';

// Adds route homes to FirstKnock's Lob address book (POST /v1/addresses).
// Nothing is printed or mailed here: the team builds the mailing in Lob.
//
// Secrets (Base44 dashboard -> Secrets):
//   LOB_API_KEY                      Lob secret key, test_... or live_...
//   LOB_DIRECT_MAIL_ALLOWED_EMAILS   Required to enable access. Comma-separated
//                                    manager emails allowed to send, or "*" for
//                                    every manager. Unset disables direct mail
//                                    for all accounts (including Base44 admins).

const LOB_ADDRESSES_URL = 'https://api.lob.com/v1/addresses';
const LOB_TIMEOUT_MS = 9_000;
const LOB_CONCURRENCY = 6;
const LOB_MAX_ATTEMPTS = 3;
const LOB_DEFAULT_BACKOFF_MS = 5_000;
const LOB_MAX_BACKOFF_MS = 6_000;
// Stop starting new Lob calls after this long; the browser resubmits the rest.
const SEND_TIME_BUDGET_MS = 20_000;
const HISTORY_SCAN_LIMIT = 1000;
const RAW_FIELD_MAX = 300;
const RAW_FIELDS = [
  'full_address', 'address', 'house_number', 'street_name', 'unit', 'city', 'state', 'zip_code',
  'owner_full_name', 'effective_status', 'legacy_hash',
];

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function identifier(value: unknown, field: string, max = 256) {
  const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  if (!text || text.length > max) throw new HttpError(400, 'invalid_request', `${field} is required or invalid.`);
  return text;
}

function rawProperty(input: any) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'invalid_request', 'Each home must be an object.');
  }
  const property: Record<string, unknown> = {};
  for (const field of RAW_FIELDS) {
    const value = input[field];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw new HttpError(400, 'invalid_request', `${field} must be text.`);
    }
    const text = String(value);
    if (text.length > RAW_FIELD_MAX) throw new HttpError(400, 'invalid_request', `${field} is too long.`);
    property[field] = text;
  }
  property.corporate_owned = input.corporate_owned === true;
  return property;
}

function parseRecipients(value: unknown) {
  if (!Array.isArray(value) || value.length === 0 || value.length > DIRECT_MAIL_CHUNK_SIZE) {
    throw new HttpError(400, 'invalid_request', `Send between 1 and ${DIRECT_MAIL_CHUNK_SIZE} homes per request.`);
  }
  const seen = new Set<string>();
  const recipients = [];
  for (const entry of value as any[]) {
    const addressHash = identifier(entry?.address_hash, 'address_hash');
    const routeId = identifier(entry?.route_id, 'route_id');
    if (seen.has(addressHash)) continue;
    seen.add(addressHash);
    recipients.push({ addressHash, routeId, property: rawProperty(entry) });
  }
  return recipients;
}

function backoffMs(response: Response) {
  const retryAfter = Number(response.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter >= 0 && response.headers.has('retry-after')) {
    return Math.min(retryAfter * 1000, LOB_MAX_BACKOFF_MS);
  }
  const reset = Number(response.headers.get('ratelimit-reset'));
  if (Number.isFinite(reset) && reset > 0) {
    // Lob sends the reset as UTC epoch seconds.
    return Math.min(Math.max(reset * 1000 - Date.now(), 0), LOB_MAX_BACKOFF_MS);
  }
  return LOB_DEFAULT_BACKOFF_MS;
}

async function lobErrorMessage(response: Response) {
  const body = await response.json().catch(() => null);
  const message = String(body?.error?.message || body?.message || '').trim();
  return message.slice(0, 300);
}

type LobResult =
  | { ok: true; id: string }
  | { ok: false; code: string; message: string; fatal?: boolean; retryable?: boolean };

async function createLobAddress(apiKey: string, payload: unknown, deadline: number): Promise<LobResult> {
  for (let attempt = 1; ; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LOB_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(LOB_ADDRESSES_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${btoa(`${apiKey}:`)}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (error) {
      // The request may have reached Lob, so it is reported rather than retried.
      const timedOut = (error as Error)?.name === 'AbortError';
      return {
        ok: false,
        code: timedOut ? 'lob_timeout' : 'lob_network_error',
        message: timedOut
          ? 'Lob did not answer in time. Check Lob before resending this home.'
          : 'Lob could not be reached.',
      };
    } finally {
      clearTimeout(timer);
    }

    if (response.ok) {
      const body = await response.json().catch(() => null);
      const id = String(body?.id || '');
      return id.startsWith('adr_')
        ? { ok: true, id }
        : { ok: false, code: 'lob_bad_response', message: 'Lob did not return an address ID. Check Lob before resending.' };
    }

    if (response.status === 429) {
      const wait = backoffMs(response);
      await response.body?.cancel().catch(() => {});
      // A rate-limited request was not processed, so retrying cannot duplicate it.
      if (attempt < LOB_MAX_ATTEMPTS && Date.now() + wait < deadline) {
        await sleep(wait);
        continue;
      }
      return { ok: false, code: 'lob_rate_limited', message: 'Lob is rate limiting requests. Try again shortly.', retryable: true };
    }

    const detail = await lobErrorMessage(response);
    if (response.status === 401 || response.status === 403) {
      return { ok: false, code: 'lob_auth_failed', message: 'Lob rejected the API key. Check LOB_API_KEY.', fatal: true };
    }
    if (response.status === 400 || response.status === 404 || response.status === 422) {
      return { ok: false, code: 'lob_rejected_address', message: detail || 'Lob rejected this address.' };
    }
    return { ok: false, code: 'lob_unavailable', message: detail || `Lob returned an error (${response.status}).` };
  }
}

async function readExports(base44: any, filter: Record<string, unknown>, limit: number) {
  return toEntityArray(await base44.asServiceRole.entities.DirectMailExport.filter(filter, '-created_date', limit));
}

function hashesFrom(rows: any[]) {
  const hashes = new Set<string>();
  for (const row of rows) for (const hash of row?.sent_hashes || []) hashes.add(String(hash));
  return hashes;
}

function summarizeHistory(rows: any[]) {
  const batches = new Map<string, any>();
  for (const row of rows) {
    const id = String(row?.batch_id || row?.id || '');
    if (!id) continue;
    const batch = batches.get(id) || {
      batch_id: id,
      created_date: row.created_date,
      requested_by_email: row.requested_by_email || null,
      lob_mode: row.lob_mode || 'unknown',
      sent_count: 0,
      failed_count: 0,
      route_ids: new Set<string>(),
    };
    batch.sent_count += Number(row.sent_count) || 0;
    batch.failed_count += Number(row.failed_count) || 0;
    (row.route_ids || []).forEach((routeId: string) => batch.route_ids.add(routeId));
    // Rows are newest first; keep the earliest time the batch started.
    if (row.created_date && (!batch.created_date || row.created_date < batch.created_date)) batch.created_date = row.created_date;
    batches.set(id, batch);
  }
  return [...batches.values()]
    .map((batch) => ({ ...batch, route_count: batch.route_ids.size, route_ids: undefined }))
    .sort((left, right) => String(right.created_date || '').localeCompare(String(left.created_date || '')))
    .slice(0, 20);
}

async function loadAuthorizedRoutes(base44: any, user: any, managerId: string, routeIds: string[], isAdmin: boolean) {
  // Caller RLS, never the service role: a manager can only send homes from
  // routes this account can already open.
  const rows = toEntityArray(await base44.entities.SavedRoute.filter({ id: { $in: routeIds } }, '-created_date', routeIds.length));
  const byId = new Map(rows.filter((route: any) => routeIds.includes(route?.id)).map((route: any) => [route.id, route]));
  if (routeIds.some((id) => !byId.has(id))) {
    throw new HttpError(403, 'route_access_denied', 'One of these routes is not available to this account.');
  }
  const workspaces = new Set<string>();
  for (const route of byId.values() as Iterable<any>) {
    const routeManager = String(route.manager_id || '').trim();
    const ownLegacyRoute = !routeManager
      && String(route.created_by || '').trim().toLowerCase() === String(user.email || '').trim().toLowerCase();
    if (!isAdmin && routeManager !== managerId && !ownLegacyRoute) {
      throw new HttpError(403, 'route_not_in_workspace', 'Only routes from your own workspace can be sent.');
    }
    workspaces.add(routeManager || managerId);
  }
  if (workspaces.size !== 1) {
    throw new HttpError(400, 'mixed_workspaces', 'Send homes from one workspace at a time.');
  }
  return { routesById: byId, workspaceId: [...workspaces][0] };
}

async function sendHomes(base44: any, user: any, managerId: string, isAdmin: boolean, apiKey: string, body: any) {
  const batchId = identifier(body?.batch_id, 'batch_id', 64);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(batchId)) throw new HttpError(400, 'invalid_request', 'batch_id is invalid.');
  const recipientMode = DIRECT_MAIL_RECIPIENT_MODES.includes(body?.recipient_mode) ? body.recipient_mode : 'owner';
  const recipients = parseRecipients(body?.recipients);
  const routeIds = [...new Set(recipients.map((recipient) => recipient.routeId))];
  if (routeIds.length > DIRECT_MAIL_MAX_ROUTES) {
    throw new HttpError(400, 'invalid_request', `Send homes from at most ${DIRECT_MAIL_MAX_ROUTES} routes at a time.`);
  }

  const { routesById, workspaceId } = await loadAuthorizedRoutes(base44, user, managerId, routeIds, isAdmin);
  const routeHashes = new Map<string, Set<string>>();
  for (const [id, route] of routesById as Map<string, any>) {
    routeHashes.set(id, new Set((route.property_hashes || []).map((hash: unknown) => String(hash))));
  }
  for (const recipient of recipients) {
    const hashes = routeHashes.get(recipient.routeId);
    const legacy = String(recipient.property.legacy_hash || '');
    if (!hashes?.has(recipient.addressHash) && !(legacy && hashes?.has(legacy))) {
      throw new HttpError(403, 'property_not_on_route', 'A home in this request is not on the route it was sent with.');
    }
  }

  // A browser that timed out and resends a chunk must not add the same homes twice.
  const sentInBatch = hashesFrom(await readExports(base44, { manager_id: workspaceId, batch_id: batchId }, 200));

  const mode = lobKeyMode(apiKey);
  const sent: { address_hash: string; lob_address_id: string }[] = [];
  const failed: { address_hash: string; code: string; message: string }[] = [];
  const skipped: { address_hash: string; reason: string }[] = [];
  const notAttempted: string[] = [];
  const queue: { addressHash: string; payload: unknown }[] = [];

  for (const recipient of recipients) {
    if (sentInBatch.has(recipient.addressHash)) {
      skipped.push({ address_hash: recipient.addressHash, reason: 'already_sent' });
      continue;
    }
    const route = (routesById as Map<string, any>).get(recipient.routeId);
    const status = String(recipient.property.effective_status || '').toUpperCase();
    const built = buildLobAddress(recipient.property, {
      recipient: recipientMode,
      description: `FirstKnock - ${String(route?.name || 'Route').trim()}`,
      metadata: {
        source: 'firstknock',
        fk_address_hash: recipient.addressHash,
        fk_route_id: recipient.routeId,
        fk_workspace_id: workspaceId,
        fk_batch_id: batchId,
        fk_status: /^[A-Z_]{1,32}$/.test(status) ? status : '',
      },
    });
    if (!built.ok) {
      failed.push({ address_hash: recipient.addressHash, code: built.code, message: built.message });
      continue;
    }
    queue.push({ addressHash: recipient.addressHash, payload: built.payload });
  }

  const deadline = Date.now() + SEND_TIME_BUDGET_MS;
  let authFailed = false;
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const item = queue[next++];
      if (authFailed || Date.now() >= deadline) {
        notAttempted.push(item.addressHash);
        continue;
      }
      const result = await createLobAddress(apiKey, item.payload, deadline);
      if (result.ok) {
        sent.push({ address_hash: item.addressHash, lob_address_id: result.id });
      } else if (result.retryable) {
        notAttempted.push(item.addressHash);
      } else {
        if (result.fatal) authFailed = true;
        failed.push({ address_hash: item.addressHash, code: result.code, message: result.message });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOB_CONCURRENCY, queue.length) }, worker));

  if (authFailed && sent.length === 0) {
    throw new HttpError(502, 'lob_auth_failed', 'Lob rejected the API key. Check LOB_API_KEY in Base44 secrets.');
  }

  let historySaved = true;
  if (sent.length || failed.length) {
    try {
      await base44.asServiceRole.entities.DirectMailExport.create({
        manager_id: workspaceId,
        requested_by_user_id: String(user.id || ''),
        requested_by_email: String(user.email || ''),
        batch_id: batchId,
        lob_mode: mode,
        recipient_mode: recipientMode,
        route_ids: routeIds,
        sent_hashes: sent.map((row) => row.address_hash),
        lob_address_ids: sent.map((row) => row.lob_address_id),
        sent_count: sent.length,
        failed_count: failed.length,
        failures: failed.slice(0, DIRECT_MAIL_CHUNK_SIZE),
      });
    } catch (error) {
      // The homes are already in Lob; say so instead of failing the request.
      console.error('Direct mail history could not be saved:', (error as Error)?.message);
      historySaved = false;
    }
  }

  return {
    success: true,
    batch_id: batchId,
    lob_mode: mode,
    sent,
    failed,
    skipped,
    not_attempted: notAttempted,
    history_saved: historySaved,
  };
}

Deno.serve(async (req) => {
  try {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) throw new HttpError(401, 'unauthorized', 'Sign in to use direct mail.');

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'invalid_request', 'Request body must be a JSON object.');
    }
    const action = String(body.action || '');
    const access = directMailAccess(user, Deno.env.get('LOB_DIRECT_MAIL_ALLOWED_EMAILS') || '');
    const apiKey = String(Deno.env.get('LOB_API_KEY') || '').trim();

    if (action === 'capability') {
      return json({
        allowed: access.allowed,
        configured: access.allowed ? !!apiKey : false,
        lob_mode: access.allowed && apiKey ? lobKeyMode(apiKey) : null,
        limits: {
          chunk_size: DIRECT_MAIL_CHUNK_SIZE,
          max_selection: DIRECT_MAIL_MAX_SELECTION,
          max_routes: DIRECT_MAIL_MAX_ROUTES,
        },
      });
    }

    if (!access.allowed) {
      throw new HttpError(403, access.reason === 'manager_required' ? 'manager_required' : 'direct_mail_not_enabled',
        'Direct mail is not enabled for this account.');
    }
    const managerId = String(tenantManagerId(user) || '');
    if (!managerId) throw new HttpError(403, 'manager_account_unavailable', 'This team account could not be resolved.');
    const isAdmin = access.reason === 'admin';

    if (action === 'history') {
      return json({ success: true, batches: summarizeHistory(await readExports(base44, { manager_id: managerId }, 200)) });
    }

    if (action === 'check_sent') {
      const hashes = Array.isArray(body.address_hashes) ? body.address_hashes.map((hash: unknown) => String(hash || '').trim()).filter(Boolean) : [];
      if (hashes.length > DIRECT_MAIL_MAX_SELECTION * 2 || hashes.some((hash: string) => hash.length > 256)) {
        throw new HttpError(400, 'invalid_request', 'Too many homes to check at once.');
      }
      const workspaceId = isAdmin && typeof body.workspace_id === 'string' && body.workspace_id.trim()
        ? body.workspace_id.trim()
        : managerId;
      const sentHashes = hashesFrom(await readExports(base44, { manager_id: workspaceId }, HISTORY_SCAN_LIMIT));
      return json({ success: true, sent_hashes: hashes.filter((hash: string) => sentHashes.has(hash)) });
    }

    if (action === 'send') {
      if (!apiKey) throw new HttpError(503, 'lob_not_configured', 'Add LOB_API_KEY to the Base44 secrets first.');
      return json(await sendHomes(base44, user, managerId, isAdmin, apiKey, body));
    }

    throw new HttpError(400, 'unknown_action', 'Unknown direct mail action.');
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.code, message: error.message }, error.status);
    console.error('lobDirectMail failed:', (error as Error)?.message);
    return json({ error: 'direct_mail_failed', message: 'Direct mail request failed. Try again.' }, 500);
  }
});
