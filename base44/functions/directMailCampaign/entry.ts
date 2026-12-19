import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';
import { neon } from 'npm:@neondatabase/serverless@0.9.0';
import Stripe from 'npm:stripe@14.14.0';
import {
  DIRECT_MAIL_RECIPIENT_MODES,
  buildLobAddress,
  directMailAccess,
  directMailAddressKey,
  lobKeyMode,
} from '../../shared/lobDirectMail.js';
import { tenantManagerId, toEntityArray } from '../../shared/accountTenancy.js';
import {
  normalizePostcardDesign,
  postcardDesignHash,
  postcardMergeVariables,
  renderPostcardHtml,
  validatePostcardDesign,
} from '../../shared/postcardDesign.js';
import {
  DIRECT_MAIL_CHECKOUT_INTENT,
  MAIL_ACCEPTED_STATUSES,
  MAIL_AREA_SCAN_LIMIT,
  MAIL_AUDIENCE_SOURCES,
  MAIL_CAMPAIGN_STATUS,
  MAIL_MAX_PIECES,
  MAIL_MAX_ROUTES,
  MAIL_RECIPIENT_CHUNK,
  MAIL_SEND_CHUNK,
  buildLobPostcardRequest,
  directMailPaymentFromSession,
  mailIdempotencyKey,
  mailMoveInCutoff,
  mailPaymentRequired,
  mailPolygonAreaSqMi,
  mailPolygonBounds,
  mailPriceCents,
  mailPromoCode,
  mailRefundCents,
  mailReturnAddress,
  normalizeMailHomeTypes,
  normalizeMailPolygon,
  normalizeMoveInDays,
  quoteMailCampaign,
  selectMailAudience,
  stripeKeyMode,
  summarizeMailPieces,
} from '../../shared/newMoverMail.js';
import { createLobPostcard, createLobTemplate } from '../../shared/lobClient.js';

// New Mover Mail campaigns: choose an audience, price it, take payment, and
// submit one Lob postcard per home.
//
// The order is fixed and enforced here, not in the browser:
//   building          recipients are added in chunks and verified server-side
//   awaiting_payment  the recipient list is frozen and priced
//   ready             paid (or payment not required); nothing has been mailed
//   sending           postcards are submitted in chunks; safe to resume
//   sent              every piece was accepted, refused or skipped; paid
//                     cards that could not be mailed are refunded
//
// Guard rails:
//   - A workspace never mails the same mailbox twice (checked when a home is
//     added and again just before it is submitted).
//   - Every Lob request carries an Idempotency-Key, so a retry never mails twice.
//   - Nothing is submitted before payment when payment is required.
//
// Secrets (Base44 dashboard -> Secrets):
//   LOB_DIRECT_MAIL_ALLOWED_EMAILS   Who may use direct mail (see lobDirectMail).
//   LOB_API_KEY                      Lob secret key. test_... prints nothing.
//   STRIPE_SECRET_KEY                Charges the per-card price before sending.
//   DATABASE_URL                     Neon, for homes already in the workspace.
//   DIRECT_MAIL_BILLING              Optional. "off" skips in-app charging for
//                                    teams billed outside the app.
//   DIRECT_MAIL_PRICE_CENTS_4X6      Optional per-card price overrides.
//   DIRECT_MAIL_PRICE_CENTS_6X9

const SEND_CONCURRENCY = 5;
const SEND_TIME_BUDGET_MS = 18_000;
const MAX_ATTEMPTS = 4;
const KEY_LOOKUP_CHUNK = 150;
const KEY_LOOKUP_PARALLEL = 4;
const PIECE_PAGE = 500;
const RAW_FIELD_MAX = 300;
const RAW_FIELDS = [
  'full_address', 'address', 'house_number', 'street_name', 'unit', 'city', 'state', 'zip_code',
  'owner_full_name', 'legacy_hash',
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
const nowIso = () => new Date().toISOString();

function text(value: unknown, max: number) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function identifier(value: unknown, field: string, max = 256) {
  const id = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  if (!id || id.length > max) throw new HttpError(400, 'invalid_request', `${field} is required or invalid.`);
  return id;
}

function chunked<T>(items: T[], size: number) {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
}

// ---------------------------------------------------------------------------
// Configuration

function settings() {
  const lobKey = String(Deno.env.get('LOB_API_KEY') || '').trim();
  const stripeKey = String(Deno.env.get('STRIPE_SECRET_KEY') || '').trim();
  const lobMode = lobKey ? lobKeyMode(lobKey) : null;
  const stripeMode = stripeKey ? stripeKeyMode(stripeKey) : null;
  const billing = String(Deno.env.get('DIRECT_MAIL_BILLING') || 'stripe').trim().toLowerCase();
  const prices = {
    '4x6': mailPriceCents('4x6', { '4x6': Deno.env.get('DIRECT_MAIL_PRICE_CENTS_4X6') }),
    '6x9': mailPriceCents('6x9', { '6x9': Deno.env.get('DIRECT_MAIL_PRICE_CENTS_6X9') }),
  };
  return {
    lobKey,
    stripeKey,
    lobMode,
    stripeMode,
    billing,
    prices,
    databaseUrl: String(Deno.env.get('DATABASE_URL') || '').trim(),
    paymentRequired: mailPaymentRequired({ lobMode, stripeMode, billing }),
  };
}

// ---------------------------------------------------------------------------
// Workspace homes (Neon)

type HomeQuery = {
  bounds?: { minLat: number; maxLat: number; minLng: number; maxLng: number } | null;
  soldAfter?: string | null;
  fetchJobId?: string | null;
  hashes?: string[] | null;
  limit: number;
};

async function loadWorkspaceHomes(databaseUrl: string, email: string, query: HomeQuery) {
  if (!databaseUrl) throw new HttpError(503, 'database_not_configured', 'The property database is not connected.');
  const sql = neon(databaseUrl);
  const bounds = query.bounds || null;
  const soldAfter = query.soldAfter || null;
  const fetchJobId = query.fetchJobId || null;
  const hashes = query.hashes && query.hashes.length ? query.hashes : null;
  // Same eligibility as the map: this account's own, active, non-rejected homes.
  return await sql`
    SELECT
      p.id::text AS id,
      COALESCE(NULLIF(p.address_hash, ''), p.id::text) AS address_hash,
      p.legacy_hash, p.full_address, p.house_number, p.street_name, p.city, p.state, p.zip_code,
      p.lat, p.lng, p.owner_full_name, p.corporate_owned, p.sold_date, p.property_type
    FROM workspace_properties wp
    JOIN properties p ON p.id = wp.property_id
    WHERE wp.user_email = ${email}
      AND wp.route_active = TRUE
      AND COALESCE(wp.status, '') <> 'REJECTED'
      AND COALESCE(p.original_status, '') <> 'REJECTED'
      AND COALESCE(p.sale_confidence, '') <> 'REJECTED'
      AND (${fetchJobId === null} OR wp.fetch_job_id = ${fetchJobId})
      AND (${soldAfter === null} OR (p.sold_date IS NOT NULL AND p.sold_date >= ${soldAfter}))
      AND (${bounds === null} OR (
        p.lat >= ${bounds?.minLat ?? 0} AND p.lat <= ${bounds?.maxLat ?? 0}
        AND p.lng >= ${bounds?.minLng ?? 0} AND p.lng <= ${bounds?.maxLng ?? 0}
      ))
      AND (${hashes === null} OR p.address_hash = ANY(${hashes ?? []}) OR p.id::text = ANY(${hashes ?? []}))
    ORDER BY p.sold_date DESC NULLS LAST, p.id
    LIMIT ${query.limit}
  `;
}

// ---------------------------------------------------------------------------
// Pieces

async function readPieces(base44: any, filter: Record<string, unknown>, limit: number, skip = 0, sort = 'created_date') {
  return toEntityArray(await base44.asServiceRole.entities.DirectMailPiece.filter(filter, sort, limit, skip));
}

async function readAllCampaignPieces(base44: any, campaignId: string) {
  const pieces: any[] = [];
  for (let skip = 0; skip < MAIL_MAX_PIECES + PIECE_PAGE; skip += PIECE_PAGE) {
    const page = await readPieces(base44, { campaign_id: campaignId }, PIECE_PAGE, skip);
    pieces.push(...page);
    if (page.length < PIECE_PAGE) break;
  }
  return pieces;
}

/**
 * Mailbox keys this workspace has already mailed, or has queued in another
 * mailing that is still going ahead. A cancelled mailing's pieces do not count.
 */
async function loadMailedKeys(base44: any, managerId: string, keys: string[], exceptCampaignId = '') {
  const mailed = new Set<string>();
  const queued = new Map<string, string[]>();
  const chunks = chunked([...new Set(keys)], KEY_LOOKUP_CHUNK);
  for (const group of chunked(chunks, KEY_LOOKUP_PARALLEL)) {
    const pages = await Promise.all(group.map((chunk) => (
      readPieces(base44, { manager_id: managerId, mail_key: { $in: chunk } }, 2000, 0, '-created_date')
    )));
    pages.forEach((pieces, index) => {
      const wanted = new Set(group[index]);
      for (const piece of pieces) {
        if (!wanted.has(piece.mail_key) || String(piece.campaign_id) === exceptCampaignId) continue;
        if (MAIL_ACCEPTED_STATUSES.includes(piece.status)) mailed.add(piece.mail_key);
        else if (piece.status === 'pending' || piece.status === 'needs_review') {
          queued.set(piece.campaign_id, [...(queued.get(piece.campaign_id) || []), piece.mail_key]);
        }
      }
    });
  }
  for (const [campaignId, campaignKeys] of queued) {
    const campaign = await base44.asServiceRole.entities.DirectMailCampaign.get(campaignId).catch(() => null);
    if (campaign && campaign.status !== MAIL_CAMPAIGN_STATUS.CANCELLED) campaignKeys.forEach((key) => mailed.add(key));
  }
  return mailed;
}

// ---------------------------------------------------------------------------
// Campaigns

async function readCampaign(base44: any, managerId: string, campaignId: string) {
  const campaign = await base44.asServiceRole.entities.DirectMailCampaign.get(campaignId).catch(() => null);
  if (!campaign || String(campaign.manager_id) !== managerId) {
    throw new HttpError(404, 'campaign_not_found', 'That mailing is no longer available.');
  }
  return campaign;
}

function campaignView(campaign: any) {
  return {
    id: campaign.id,
    name: campaign.name,
    size: campaign.size,
    status: campaign.status,
    design_id: campaign.design_id,
    headline: text(campaign.design?.front?.headline, 80),
    audience: {
      source: campaign.audience?.source,
      moved_within_days: campaign.audience?.moved_within_days ?? null,
      home_types: campaign.audience?.home_types || [],
      area_sq_mi: campaign.audience?.area_sq_mi ?? null,
      route_count: (campaign.audience?.route_ids || []).length,
    },
    recipient_mode: campaign.recipient_mode,
    payment_required: campaign.payment_required === true,
    payment_status: campaign.payment_status,
    price_per_card_cents: Number(campaign.price_per_card_cents) || 0,
    piece_count: Number(campaign.piece_count) || 0,
    amount_cents: Number(campaign.amount_cents) || 0,
    amount_paid_cents: Number(campaign.amount_paid_cents) || 0,
    refunded_cents: Number(campaign.refunded_cents) || 0,
    lob_mode: campaign.lob_mode,
    promo_code: campaign.promo_code || '',
    submitted_count: Number(campaign.submitted_count) || 0,
    not_mailed_count: Number(campaign.not_mailed_count) || 0,
    needs_review_count: Number(campaign.needs_review_count) || 0,
    created_date: campaign.created_date || null,
    created_by_email: campaign.created_by_email || '',
    sent_at: campaign.sent_at || null,
    last_error: campaign.last_error || '',
  };
}

function parseAudience(body: any) {
  const input = body?.audience && typeof body.audience === 'object' ? body.audience : {};
  const source = MAIL_AUDIENCE_SOURCES.includes(input.source) ? input.source : '';
  if (!source) throw new HttpError(400, 'invalid_request', 'Choose where the homes come from.');
  const polygon = input.polygon ? normalizeMailPolygon(input.polygon) : null;
  if (input.polygon && !polygon) throw new HttpError(400, 'invalid_area', 'That area could not be read. Draw it again.');
  if (source === 'area' && !polygon) throw new HttpError(400, 'invalid_area', 'Draw an area on the map first.');
  const fetchJobId = source === 'pull' ? identifier(input.fetch_job_id, 'fetch_job_id', 128) : '';
  const routeIds = source === 'routes'
    ? [...new Set((Array.isArray(input.route_ids) ? input.route_ids : []).map((id: unknown) => String(id || '').trim()).filter(Boolean))]
    : [];
  if (source === 'routes' && (routeIds.length === 0 || routeIds.length > MAIL_MAX_ROUTES)) {
    throw new HttpError(400, 'invalid_request', `Choose between 1 and ${MAIL_MAX_ROUTES} routes.`);
  }
  return {
    source,
    polygon,
    fetch_job_id: fetchJobId,
    route_ids: routeIds as string[],
    moved_within_days: normalizeMoveInDays(input.moved_within_days),
    home_types: normalizeMailHomeTypes(input.home_types),
    area_sq_mi: polygon ? Math.round(mailPolygonAreaSqMi(polygon) * 100) / 100 : null,
  };
}

function recipientMode(value: unknown) {
  return DIRECT_MAIL_RECIPIENT_MODES.includes(value as string) ? String(value) : 'resident';
}

async function verifyFetchJob(base44: any, user: any, fetchJobId: string) {
  const job = await base44.asServiceRole.entities.FetchJob.get(fetchJobId).catch(() => null);
  const owner = String(job?.user_email || '').trim().toLowerCase();
  if (!job || owner !== String(user.email || '').trim().toLowerCase()) {
    throw new HttpError(404, 'pull_not_found', 'That pull is not available to this account.');
  }
  return job;
}

async function audienceHomes(base44: any, user: any, config: ReturnType<typeof settings>, audience: ReturnType<typeof parseAudience>) {
  if (audience.source === 'pull') await verifyFetchJob(base44, user, audience.fetch_job_id);
  return await loadWorkspaceHomes(config.databaseUrl, String(user.email || ''), {
    bounds: audience.polygon ? mailPolygonBounds(audience.polygon) : null,
    soldAfter: mailMoveInCutoff(audience.moved_within_days),
    fetchJobId: audience.source === 'pull' ? audience.fetch_job_id : null,
    limit: MAIL_AREA_SCAN_LIMIT,
  });
}

async function audiencePreview(base44: any, user: any, managerId: string, config: ReturnType<typeof settings>, body: any) {
  const audience = parseAudience(body);
  if (audience.source === 'routes') throw new HttpError(400, 'invalid_request', 'Route audiences are previewed in the app.');
  const mode = recipientMode(body?.recipient_mode);
  const excludeHashes = new Set<string>((Array.isArray(body?.exclude_hashes) ? body.exclude_hashes : []).slice(0, 20000).map((hash: unknown) => String(hash)));
  const rows = await audienceHomes(base44, user, config, audience);
  const options = {
    polygon: audience.polygon,
    movedWithinDays: audience.moved_within_days,
    homeTypes: audience.home_types,
    excludeHashes,
    recipient: mode,
  };
  const candidates = selectMailAudience(rows, options);
  const mailedKeys = await loadMailedKeys(base44, managerId, candidates.selected.map((row: any) => row.key));
  const selection = selectMailAudience(rows, { ...options, mailedKeys, limit: body?.limit });
  const size = body?.size === '4x6' ? '4x6' : '6x9';
  return {
    success: true,
    audience,
    scanned: rows.length,
    scan_capped: rows.length >= MAIL_AREA_SCAN_LIMIT,
    count: selection.selected.length,
    skipped: selection.skipped,
    quote: quoteMailCampaign({ count: selection.selected.length, size, prices: config.prices }),
    payment_required: config.paymentRequired,
    hashes: selection.selected.map((row: any) => String(row.property.address_hash)),
    // For the map: where each selected home is (same order as `hashes`), without its address.
    points: selection.selected.map((row: any) => {
      const lat = Number(row.property.lat);
      const lng = Number(row.property.lng);
      return Number.isFinite(lat) && Number.isFinite(lng) ? [Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5] : null;
    }),
    sample: selection.selected.slice(0, 25).map((row: any) => ({
      address_hash: String(row.property.address_hash),
      name: row.payload.name,
      company: row.payload.company || '',
      line1: row.payload.address_line1,
      line2: row.payload.address_line2 || '',
      city: row.payload.address_city,
      state: row.payload.address_state,
      zip: row.payload.address_zip,
      sold_date: row.property.sold_date || null,
    })),
  };
}

async function createCampaign(base44: any, user: any, managerId: string, config: ReturnType<typeof settings>, body: any) {
  if (!config.lobKey) throw new HttpError(503, 'lob_not_configured', 'Add LOB_API_KEY to the Base44 secrets first.');
  const audience = parseAudience(body);
  const designRecord = await base44.asServiceRole.entities.DirectMailDesign.get(identifier(body?.design_id, 'design_id', 128)).catch(() => null);
  if (!designRecord || String(designRecord.manager_id) !== managerId || designRecord.archived === true) {
    throw new HttpError(404, 'design_not_found', 'That design is no longer available.');
  }
  const design = normalizePostcardDesign(designRecord.design);
  const hash = postcardDesignHash(design);
  if (!validatePostcardDesign(design).ok) throw new HttpError(409, 'design_invalid', 'Fix the print problems on this card first.');
  if (designRecord.approved?.design_hash !== hash) {
    throw new HttpError(409, 'design_not_approved', 'Approve a print proof of this card before mailing it.');
  }
  const kit = toEntityArray(await base44.asServiceRole.entities.DirectMailBrandKit.filter({ manager_id: managerId }, '-created_date', 1))[0];
  const from = mailReturnAddress(kit || {});
  if (!from.ok) throw new HttpError(409, 'return_address_missing', `Finish your return address first. ${from.message}`);
  if (audience.source === 'pull') await verifyFetchJob(base44, user, audience.fetch_job_id);

  const created = await base44.asServiceRole.entities.DirectMailCampaign.create({
    manager_id: managerId,
    name: text(body?.name, 80) || `${designRecord.name || 'Postcard'} - ${nowIso().slice(0, 10)}`,
    design_id: String(designRecord.id),
    design_version: Number(designRecord.version) || 1,
    design_hash: hash,
    design,
    size: design.size,
    audience,
    recipient_mode: recipientMode(body?.recipient_mode),
    status: MAIL_CAMPAIGN_STATUS.BUILDING,
    payment_required: config.paymentRequired,
    payment_status: config.paymentRequired ? 'unpaid' : 'not_required',
    price_per_card_cents: mailPriceCents(design.size, config.prices),
    piece_count: 0,
    amount_cents: 0,
    amount_paid_cents: 0,
    refunded_cents: 0,
    lob_mode: config.lobMode || 'unknown',
    phone: design.brand.phone,
    from_address: from.payload,
    submitted_count: 0,
    not_mailed_count: 0,
    needs_review_count: 0,
    created_by_user_id: String(user.id || ''),
    created_by_email: String(user.email || ''),
  });
  const promoCode = mailPromoCode(created.id);
  await base44.asServiceRole.entities.DirectMailCampaign.update(created.id, { promo_code: promoCode });
  return campaignView({ ...created, promo_code: promoCode });
}

function rawProperty(input: any) {
  const property: Record<string, unknown> = {};
  for (const field of RAW_FIELDS) {
    const value = input?.[field];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' && typeof value !== 'number') throw new HttpError(400, 'invalid_request', `${field} must be text.`);
    const valueText = String(value);
    if (valueText.length > RAW_FIELD_MAX) throw new HttpError(400, 'invalid_request', `${field} is too long.`);
    property[field] = valueText;
  }
  property.corporate_owned = input?.corporate_owned === true;
  return property;
}

async function authorizedRouteHashes(base44: any, user: any, managerId: string, routeIds: string[]) {
  // Caller RLS, never the service role: only routes this account can open.
  const rows = toEntityArray(await base44.entities.SavedRoute.filter({ id: { $in: routeIds } }, '-created_date', routeIds.length));
  const byId = new Map<string, any>(rows.filter((route: any) => routeIds.includes(route?.id)).map((route: any) => [route.id, route]));
  if (routeIds.some((id) => !byId.has(id))) throw new HttpError(403, 'route_access_denied', 'One of these routes is not available to this account.');
  const hashes = new Map<string, Set<string>>();
  for (const [id, route] of byId) {
    const routeManager = String(route.manager_id || '').trim();
    const ownLegacyRoute = !routeManager
      && String(route.created_by || '').trim().toLowerCase() === String(user.email || '').trim().toLowerCase();
    if (routeManager !== managerId && !ownLegacyRoute) {
      throw new HttpError(403, 'route_not_in_workspace', 'Only routes from your own workspace can be mailed.');
    }
    hashes.set(id, new Set((route.property_hashes || []).map((hash: unknown) => String(hash))));
  }
  return hashes;
}

async function addRecipients(base44: any, user: any, managerId: string, config: ReturnType<typeof settings>, body: any) {
  const campaign = await readCampaign(base44, managerId, identifier(body?.campaign_id, 'campaign_id', 128));
  if (campaign.status !== MAIL_CAMPAIGN_STATUS.BUILDING) throw new HttpError(409, 'campaign_locked', 'This mailing\'s recipient list is already final.');
  const requested = Array.isArray(body?.recipients) ? body.recipients : [];
  if (requested.length === 0 || requested.length > MAIL_RECIPIENT_CHUNK) {
    throw new HttpError(400, 'invalid_request', `Add between 1 and ${MAIL_RECIPIENT_CHUNK} homes per request.`);
  }
  const skipped: { address_hash: string; reason: string }[] = [];
  const seenHashes = new Set<string>();
  const entries: { addressHash: string; routeId: string; property: any }[] = [];
  for (const entry of requested) {
    const addressHash = identifier(entry?.address_hash, 'address_hash');
    if (seenHashes.has(addressHash)) continue;
    seenHashes.add(addressHash);
    entries.push({ addressHash, routeId: text(entry?.route_id, 128), property: entry });
  }

  // Where each home's address comes from depends on the audience. Homes from
  // the property database are read here, so the browser cannot choose what is
  // printed; route homes (which include imports) must be on a route this
  // account owns.
  const homes: { addressHash: string; routeId: string; property: any }[] = [];
  if (campaign.audience?.source === 'routes') {
    const allowedRoutes: string[] = campaign.audience?.route_ids || [];
    const routeIds = [...new Set(entries.map((entry) => entry.routeId))];
    if (routeIds.some((id) => !id || !allowedRoutes.includes(id))) {
      throw new HttpError(403, 'route_not_in_campaign', 'A home was sent with a route that is not part of this mailing.');
    }
    const routeHashes = await authorizedRouteHashes(base44, user, managerId, routeIds);
    for (const entry of entries) {
      const property = rawProperty(entry.property);
      const hashes = routeHashes.get(entry.routeId);
      const legacy = String(property.legacy_hash || '');
      if (!hashes?.has(entry.addressHash) && !(legacy && hashes?.has(legacy))) {
        throw new HttpError(403, 'property_not_on_route', 'A home in this request is not on the route it was sent with.');
      }
      homes.push({ ...entry, property: { ...property, address_hash: entry.addressHash } });
    }
  } else {
    const rows = await loadWorkspaceHomes(config.databaseUrl, String(user.email || ''), {
      hashes: entries.map((entry) => entry.addressHash),
      fetchJobId: campaign.audience?.source === 'pull' ? campaign.audience.fetch_job_id : null,
      limit: MAIL_RECIPIENT_CHUNK * 3,
    });
    const byHash = new Map<string, any>();
    for (const row of rows) {
      byHash.set(String(row.address_hash), row);
      byHash.set(String(row.id), row);
    }
    for (const entry of entries) {
      const row = byHash.get(entry.addressHash);
      if (!row) skipped.push({ address_hash: entry.addressHash, reason: 'not_in_workspace' });
      else homes.push({ ...entry, routeId: '', property: row });
    }
  }

  const built: { addressHash: string; routeId: string; key: string; payload: any }[] = [];
  const seenKeys = new Set<string>();
  for (const home of homes) {
    const address = buildLobAddress(home.property, { recipient: campaign.recipient_mode });
    if (!address.ok) {
      skipped.push({ address_hash: home.addressHash, reason: 'invalid_address' });
      continue;
    }
    const key = directMailAddressKey(home.property);
    if (seenKeys.has(key)) {
      skipped.push({ address_hash: home.addressHash, reason: 'duplicate' });
      continue;
    }
    seenKeys.add(key);
    built.push({ addressHash: home.addressHash, routeId: home.routeId, key, payload: address.payload });
  }

  const keys = built.map((row) => row.key);
  const alreadyInCampaign = new Set<string>();
  for (const chunk of chunked(keys, KEY_LOOKUP_CHUNK)) {
    for (const piece of await readPieces(base44, { campaign_id: campaign.id, mail_key: { $in: chunk } }, 1000)) alreadyInCampaign.add(piece.mail_key);
  }
  const mailedKeys = await loadMailedKeys(base44, managerId, keys, String(campaign.id));

  const pieceCount = Number(campaign.piece_count) || 0;
  const rows = [];
  for (const row of built) {
    // A browser that timed out and resends a chunk must not add a home twice.
    if (alreadyInCampaign.has(row.key)) { skipped.push({ address_hash: row.addressHash, reason: 'already_added' }); continue; }
    if (mailedKeys.has(row.key)) { skipped.push({ address_hash: row.addressHash, reason: 'already_mailed' }); continue; }
    if (pieceCount + rows.length >= MAIL_MAX_PIECES) { skipped.push({ address_hash: row.addressHash, reason: 'over_limit' }); continue; }
    rows.push({
      manager_id: managerId,
      campaign_id: String(campaign.id),
      address_hash: row.addressHash,
      mail_key: row.key,
      route_id: row.routeId,
      to_name: row.payload.name,
      to_company: row.payload.company || '',
      to_line1: row.payload.address_line1,
      to_line2: row.payload.address_line2 || '',
      to_city: row.payload.address_city,
      to_state: row.payload.address_state,
      to_zip: row.payload.address_zip,
      status: 'pending',
      lob_mode: campaign.lob_mode,
      idempotency_key: mailIdempotencyKey(campaign.id, row.key),
      attempts: 0,
      price_cents: Number(campaign.price_per_card_cents) || 0,
    });
  }
  if (rows.length) {
    await base44.asServiceRole.entities.DirectMailPiece.bulkCreate(rows);
    await base44.asServiceRole.entities.DirectMailCampaign.update(campaign.id, { piece_count: pieceCount + rows.length });
  }
  return { success: true, added: rows.length, skipped, piece_count: pieceCount + rows.length };
}

async function finalizeRecipients(base44: any, managerId: string, config: ReturnType<typeof settings>, body: any) {
  const campaign = await readCampaign(base44, managerId, identifier(body?.campaign_id, 'campaign_id', 128));
  if (campaign.status !== MAIL_CAMPAIGN_STATUS.BUILDING) return { success: true, campaign: campaignView(campaign) };
  if (!config.lobKey) throw new HttpError(503, 'lob_not_configured', 'Add LOB_API_KEY to the Base44 secrets first.');
  const pieces = await readAllCampaignPieces(base44, String(campaign.id));
  const count = pieces.filter((piece) => piece.status === 'pending').length;
  if (count === 0) throw new HttpError(409, 'no_recipients', 'None of the homes could be added to this mailing.');
  // Priced once, here, from the recipients actually stored.
  const quote = quoteMailCampaign({ count, size: campaign.size, prices: { [campaign.size]: campaign.price_per_card_cents } });
  const paymentRequired = config.paymentRequired;
  const updates = {
    piece_count: count,
    amount_cents: quote.amount_cents,
    lob_mode: config.lobMode || 'unknown',
    payment_required: paymentRequired,
    payment_status: paymentRequired ? 'unpaid' : 'not_required',
    status: paymentRequired ? MAIL_CAMPAIGN_STATUS.AWAITING_PAYMENT : MAIL_CAMPAIGN_STATUS.READY,
  };
  await base44.asServiceRole.entities.DirectMailCampaign.update(campaign.id, updates);
  return { success: true, campaign: campaignView({ ...campaign, ...updates }) };
}

// ---------------------------------------------------------------------------
// Payment (Stripe Checkout)

function stripeClient(config: ReturnType<typeof settings>) {
  if (!config.stripeKey) throw new HttpError(503, 'stripe_not_configured', 'Payments are not connected for this app.');
  return new Stripe(config.stripeKey);
}

// Same rule as the credit-pack Checkout: the app is served from more than one
// origin (web, custom domain, native shell), so any https address is accepted
// and anything else falls back to the app's own address.
function safeReturnUrl(candidate: unknown, fallbackPath: string) {
  const appUrl = String(Deno.env.get('BASE44_APP_URL') || '');
  const fallback = appUrl ? new URL(fallbackPath, appUrl).toString() : null;
  try {
    const url = new URL(String(candidate));
    return url.protocol === 'https:' || url.hostname === 'localhost' ? url.toString() : fallback;
  } catch {
    return fallback;
  }
}

async function ownedCustomerId(base44: any, stripe: any, user: any) {
  if (user.stripe_customer_id) {
    try {
      const customer = await stripe.customers.retrieve(String(user.stripe_customer_id));
      if (!customer?.deleted && String(customer?.metadata?.base44_user_id || '') === String(user.id)) return customer.id;
    } catch (error: any) {
      if (error?.raw?.code !== 'resource_missing' && error?.code !== 'resource_missing') throw error;
    }
  }
  const customer = await stripe.customers.create({ email: user.email, name: user.full_name, metadata: { base44_user_id: user.id } });
  await base44.asServiceRole.entities.User.update(user.id, { stripe_customer_id: customer.id });
  return customer.id;
}

async function recordPayment(base44: any, campaign: any, session: any, userId: string) {
  const result = directMailPaymentFromSession(campaign, session, userId);
  if (result.ok && result.updates) {
    await base44.asServiceRole.entities.DirectMailCampaign.update(campaign.id, result.updates);
    return { ...campaign, ...result.updates };
  }
  return campaign;
}

async function checkout(base44: any, user: any, managerId: string, config: ReturnType<typeof settings>, body: any) {
  let campaign = await readCampaign(base44, managerId, identifier(body?.campaign_id, 'campaign_id', 128));
  if (campaign.payment_status === 'paid') return { success: true, paid: true, campaign: campaignView(campaign) };
  if (campaign.status !== MAIL_CAMPAIGN_STATUS.AWAITING_PAYMENT) throw new HttpError(409, 'not_awaiting_payment', 'This mailing is not waiting for payment.');
  // Whoever pays must be the workspace owner: the payment and any refund are theirs.
  if (String(user.id) !== managerId) throw new HttpError(403, 'manager_required', 'Only the workspace owner can pay for a mailing.');
  const stripe = stripeClient(config);

  // One open Checkout per mailing: a second tab continues the same session
  // rather than creating one whose payment would not be recognized.
  if (campaign.stripe_checkout_session_id) {
    const existing = await stripe.checkout.sessions.retrieve(String(campaign.stripe_checkout_session_id)).catch(() => null);
    if (existing?.status === 'complete') {
      campaign = await recordPayment(base44, campaign, existing, String(user.id));
      if (campaign.payment_status === 'paid') return { success: true, paid: true, campaign: campaignView(campaign) };
    } else if (existing?.status === 'open' && existing.url) {
      return { success: true, paid: false, url: existing.url, campaign: campaignView(campaign) };
    }
  }

  const successUrl = safeReturnUrl(body?.success_url, '/List?tab=direct-mail');
  const cancelUrl = safeReturnUrl(body?.cancel_url, '/List?tab=direct-mail');
  if (!successUrl || !cancelUrl) throw new HttpError(400, 'invalid_request', 'Could not resolve a safe return address for Checkout.');
  const metadata = {
    base44_user_id: String(user.id),
    checkout_intent: DIRECT_MAIL_CHECKOUT_INTENT,
    direct_mail_campaign_id: String(campaign.id),
    direct_mail_pieces: String(campaign.piece_count),
  };
  const sessionRequest = {
    mode: 'payment',
    payment_method_types: ['card'],
    customer: await ownedCustomerId(base44, stripe, user),
    line_items: [{
      quantity: Number(campaign.piece_count),
      price_data: {
        currency: 'usd',
        unit_amount: Number(campaign.price_per_card_cents),
        product_data: {
          name: `FirstKnock postcards (${campaign.size})`,
          description: text(`${campaign.name}: printed, addressed and mailed`, 200),
        },
      },
    }],
    automatic_tax: { enabled: true },
    billing_address_collection: 'required',
    customer_update: { address: 'auto', name: 'auto' },
    success_url: successUrl,
    cancel_url: cancelUrl,
    client_reference_id: String(user.id),
    metadata,
    payment_intent_data: { metadata },
  };
  // Two clicks at once must end up on the same Checkout, so the session that
  // is paid is always the one recorded on the mailing. The key covers
  // everything the request depends on; a different return address is a
  // different request rather than a conflict.
  const idempotencyKey = mailIdempotencyKey(`checkout-${campaign.id}`, [
    campaign.piece_count, campaign.price_per_card_cents, campaign.stripe_checkout_session_id || 'first', successUrl, cancelUrl,
  ].join('|'));
  let session;
  try {
    session = await stripe.checkout.sessions.create(sessionRequest, { idempotencyKey });
  } catch (error: any) {
    const busy = error?.type === 'StripeIdempotencyError' || error?.code === 'idempotency_key_in_use' || error?.raw?.type === 'idempotency_error';
    if (!busy) throw error;
    // The other click is still creating the session; hand back its Checkout once it is saved.
    const latest = await readCampaign(base44, managerId, String(campaign.id));
    const other = latest.stripe_checkout_session_id
      ? await stripe.checkout.sessions.retrieve(String(latest.stripe_checkout_session_id)).catch(() => null)
      : null;
    if (other?.status === 'open' && other.url) return { success: true, paid: false, url: other.url, campaign: campaignView(latest) };
    throw new HttpError(409, 'checkout_in_progress', 'Checkout is already opening. Give it a moment and try again.');
  }
  await base44.asServiceRole.entities.DirectMailCampaign.update(campaign.id, { stripe_checkout_session_id: session.id });
  return { success: true, paid: false, url: session.url, campaign: campaignView({ ...campaign, stripe_checkout_session_id: session.id }) };
}

async function confirmPayment(base44: any, user: any, managerId: string, config: ReturnType<typeof settings>, body: any) {
  let campaign = await readCampaign(base44, managerId, identifier(body?.campaign_id, 'campaign_id', 128));
  if (campaign.payment_status !== 'paid' && campaign.status === MAIL_CAMPAIGN_STATUS.AWAITING_PAYMENT && campaign.stripe_checkout_session_id) {
    const session = await stripeClient(config).checkout.sessions.retrieve(String(campaign.stripe_checkout_session_id));
    campaign = await recordPayment(base44, campaign, session, managerId);
  }
  return { success: true, paid: campaign.payment_status === 'paid', campaign: campaignView(campaign) };
}

// ---------------------------------------------------------------------------
// Sending

async function ensureTemplates(base44: any, campaign: any, apiKey: string) {
  if (campaign.lob_front_template_id && campaign.lob_back_template_id) {
    return { front: campaign.lob_front_template_id, back: campaign.lob_back_template_id };
  }
  const label = `FirstKnock ${text(campaign.name, 120)} ${campaign.design_hash}`;
  const front = campaign.lob_front_template_id
    ? { ok: true, id: campaign.lob_front_template_id }
    : await createLobTemplate({ fetch, apiKey, description: `${label} front`, html: renderPostcardHtml(campaign.design, 'front') });
  if (!front.ok) return { error: front };
  if (!campaign.lob_front_template_id) await base44.asServiceRole.entities.DirectMailCampaign.update(campaign.id, { lob_front_template_id: front.id });
  const back = await createLobTemplate({ fetch, apiKey, description: `${label} back`, html: renderPostcardHtml(campaign.design, 'back') });
  if (!back.ok) return { error: back };
  await base44.asServiceRole.entities.DirectMailCampaign.update(campaign.id, { lob_back_template_id: back.id });
  return { front: front.id, back: back.id };
}

async function finishCampaign(base44: any, campaign: any, config: ReturnType<typeof settings>) {
  const summary = summarizeMailPieces(await readAllCampaignPieces(base44, String(campaign.id)));
  const updates: Record<string, unknown> = {
    status: MAIL_CAMPAIGN_STATUS.SENT,
    sent_at: campaign.sent_at || nowIso(),
    submitted_count: summary.accepted,
    not_mailed_count: summary.not_mailed,
    needs_review_count: summary.needs_review,
    last_error: '',
  };
  const refund = mailRefundCents(campaign, summary);
  if (refund > 0 && campaign.stripe_payment_intent_id) {
    const total = (Number(campaign.refunded_cents) || 0) + refund;
    try {
      await stripeClient(config).refunds.create({
        payment_intent: String(campaign.stripe_payment_intent_id),
        amount: refund,
        reason: 'requested_by_customer',
        metadata: { checkout_intent: DIRECT_MAIL_CHECKOUT_INTENT, direct_mail_campaign_id: String(campaign.id), not_mailed: String(summary.not_mailed) },
      }, { idempotencyKey: `fk-mail-refund-${campaign.id}-${total}` });
      updates.refunded_cents = total;
    } catch (error) {
      // The mail is out either way; the refund is retried the next time the mailing is opened.
      console.error('Direct mail refund failed:', (error as Error)?.message);
      updates.last_error = 'A refund for cards that could not be mailed did not go through yet. It will be retried.';
    }
  }
  await base44.asServiceRole.entities.DirectMailCampaign.update(campaign.id, updates);
  return { campaign: { ...campaign, ...updates }, summary };
}

async function sendChunk(base44: any, managerId: string, config: ReturnType<typeof settings>, body: any) {
  let campaign = await readCampaign(base44, managerId, identifier(body?.campaign_id, 'campaign_id', 128));
  if (campaign.status === MAIL_CAMPAIGN_STATUS.SENT) {
    // Reopening a finished mailing retries a refund that did not go through.
    if (campaign.last_error) campaign = (await finishCampaign(base44, campaign, config)).campaign;
    return { success: true, done: true, submitted: 0, failed: 0, skipped: 0, campaign: campaignView(campaign) };
  }
  if (campaign.status !== MAIL_CAMPAIGN_STATUS.READY && campaign.status !== MAIL_CAMPAIGN_STATUS.SENDING) {
    throw new HttpError(409, 'not_ready', campaign.status === MAIL_CAMPAIGN_STATUS.AWAITING_PAYMENT
      ? 'This mailing has not been paid for yet.'
      : 'This mailing is not ready to send.');
  }
  if (campaign.payment_required === true && campaign.payment_status !== 'paid') throw new HttpError(402, 'payment_required', 'This mailing has not been paid for yet.');
  if (!config.lobKey) throw new HttpError(503, 'lob_not_configured', 'Add LOB_API_KEY to the Base44 secrets first.');
  // A mailing priced against the test key must never go out on a live key.
  if ((config.lobMode || 'unknown') !== campaign.lob_mode) {
    throw new HttpError(409, 'lob_mode_changed', 'The Lob key changed since this mailing was priced. Create the mailing again.');
  }

  const templates: any = await ensureTemplates(base44, campaign, config.lobKey);
  if (templates.error) {
    if (templates.error.fatal) throw new HttpError(502, 'lob_auth_failed', 'Lob rejected the API key. Check LOB_API_KEY in the Base44 secrets.');
    if (templates.error.rejected) throw new HttpError(422, 'lob_rejected', `Lob could not accept the card design: ${templates.error.message}`);
    throw new HttpError(503, templates.error.code || 'lob_unavailable', 'Lob did not accept the card design just now. Try again in a moment.');
  }
  if (campaign.status === MAIL_CAMPAIGN_STATUS.READY) {
    await base44.asServiceRole.entities.DirectMailCampaign.update(campaign.id, { status: MAIL_CAMPAIGN_STATUS.SENDING });
    campaign = { ...campaign, status: MAIL_CAMPAIGN_STATUS.SENDING };
  }

  const pending = await readPieces(base44, { campaign_id: String(campaign.id), status: 'pending' }, MAIL_SEND_CHUNK);
  const mailedElsewhere = await loadMailedKeys(base44, managerId, pending.map((piece) => piece.mail_key), String(campaign.id));
  const mergeVariables = postcardMergeVariables(campaign.design, { promoCode: campaign.promo_code, phone: campaign.phone });
  const deadline = Date.now() + SEND_TIME_BUDGET_MS;
  const counts = { submitted: 0, failed: 0, skipped: 0, deferred: 0 };
  let authFailed = false;
  let next = 0;

  const update = (piece: any, changes: Record<string, unknown>) => base44.asServiceRole.entities.DirectMailPiece.update(piece.id, changes);
  const worker = async () => {
    while (next < pending.length) {
      const piece = pending[next++];
      if (authFailed || Date.now() >= deadline) { counts.deferred += 1; continue; }
      if (mailedElsewhere.has(piece.mail_key)) {
        await update(piece, { status: 'skipped', failure_code: 'already_mailed', failure_message: 'This address was already mailed by another mailing.' });
        counts.skipped += 1;
        continue;
      }
      const attempts = (Number(piece.attempts) || 0) + 1;
      const result: any = await createLobPostcard({
        fetch,
        apiKey: config.lobKey,
        idempotencyKey: piece.idempotency_key || mailIdempotencyKey(campaign.id, piece.mail_key),
        body: buildLobPostcardRequest({
          campaign,
          piece,
          from: campaign.from_address,
          frontTemplateId: templates.front,
          backTemplateId: templates.back,
          mergeVariables,
        }),
      });
      if (result.ok) {
        await update(piece, { status: 'submitted', lob_postcard_id: result.id, expected_delivery_date: result.expectedDeliveryDate, attempts, failure_code: '', failure_message: '' });
        counts.submitted += 1;
      } else if (result.fatal) {
        authFailed = true;
        counts.deferred += 1;
      } else if (result.rejected) {
        await update(piece, { status: 'failed', attempts, failure_code: result.code, failure_message: result.message });
        counts.failed += 1;
      } else if (result.retryable) {
        // Rate limited: Lob did not process it, so it does not count as an attempt.
        counts.deferred += 1;
      } else if (attempts >= MAX_ATTEMPTS) {
        // Lob may or may not have the card. It is never refunded or re-sent blindly.
        await update(piece, { status: 'needs_review', attempts, failure_code: result.code, failure_message: 'Lob did not confirm this card. Check it in Lob before sending it again.' });
        counts.deferred += 1;
      } else {
        await update(piece, { attempts, failure_code: result.code, failure_message: result.message });
        counts.deferred += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SEND_CONCURRENCY, pending.length) }, worker));

  if (authFailed && counts.submitted === 0) {
    throw new HttpError(502, 'lob_auth_failed', 'Lob rejected the API key. Check LOB_API_KEY in the Base44 secrets.');
  }
  const remaining = await readPieces(base44, { campaign_id: String(campaign.id), status: 'pending' }, 1);
  if (remaining.length === 0) {
    const finished = await finishCampaign(base44, campaign, config);
    return { success: true, done: true, ...counts, summary: finished.summary, campaign: campaignView(finished.campaign) };
  }
  return { success: true, done: false, ...counts, campaign: campaignView(campaign) };
}

async function cancelCampaign(base44: any, managerId: string, config: ReturnType<typeof settings>, body: any) {
  const campaign = await readCampaign(base44, managerId, identifier(body?.campaign_id, 'campaign_id', 128));
  if (campaign.status === MAIL_CAMPAIGN_STATUS.CANCELLED) return { success: true, campaign: campaignView(campaign) };
  const cancellable = campaign.status === MAIL_CAMPAIGN_STATUS.BUILDING
    || campaign.status === MAIL_CAMPAIGN_STATUS.AWAITING_PAYMENT
    || (campaign.status === MAIL_CAMPAIGN_STATUS.READY && campaign.payment_status !== 'paid');
  if (!cancellable) throw new HttpError(409, 'not_cancellable', 'A mailing that is paid for or already sending cannot be cancelled here.');
  if (campaign.stripe_checkout_session_id && config.stripeKey) {
    const stripe = stripeClient(config);
    const session = await stripe.checkout.sessions.retrieve(String(campaign.stripe_checkout_session_id)).catch(() => null);
    // A payment that landed while this was open wins over the cancel.
    if (session?.status === 'complete' && session.payment_status === 'paid') {
      const paid = await recordPayment(base44, campaign, session, managerId);
      if (paid.payment_status === 'paid') throw new HttpError(409, 'not_cancellable', 'This mailing was just paid for, so it was not cancelled.');
    }
    if (session?.status === 'open') await stripe.checkout.sessions.expire(session.id).catch(() => null);
  }
  const updates = { status: MAIL_CAMPAIGN_STATUS.CANCELLED, cancelled_at: nowIso() };
  await base44.asServiceRole.entities.DirectMailCampaign.update(campaign.id, updates);
  return { success: true, campaign: campaignView({ ...campaign, ...updates }) };
}

async function campaignDetail(base44: any, managerId: string, body: any) {
  const campaign = await readCampaign(base44, managerId, identifier(body?.campaign_id, 'campaign_id', 128));
  const pieces = await readAllCampaignPieces(base44, String(campaign.id));
  const problems = pieces
    .filter((piece) => ['failed', 'skipped', 'needs_review', 'returned'].includes(piece.status))
    .slice(0, 100)
    .map((piece) => ({
      address: [piece.to_line1, piece.to_line2, piece.to_city, piece.to_state, piece.to_zip].filter(Boolean).join(', '),
      status: piece.status,
      message: piece.failure_message || '',
    }));
  const expected = pieces.map((piece) => piece.expected_delivery_date).filter(Boolean).sort();
  return {
    success: true,
    campaign: campaignView(campaign),
    summary: summarizeMailPieces(pieces),
    problems,
    expected_delivery: expected.length ? { first: expected[0], last: expected[expected.length - 1] } : null,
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
    const config = settings();

    if (action === 'capability') {
      return json({
        allowed: access.allowed,
        configured: access.allowed ? !!config.lobKey : false,
        lob_mode: access.allowed ? config.lobMode : null,
        payment_required: access.allowed ? config.paymentRequired : null,
        payments_ready: access.allowed ? !config.paymentRequired || !!config.stripeKey : null,
        homes_ready: access.allowed ? !!config.databaseUrl : null,
        prices: config.prices,
        limits: { max_pieces: MAIL_MAX_PIECES, recipient_chunk: MAIL_RECIPIENT_CHUNK, max_routes: MAIL_MAX_ROUTES },
      });
    }

    if (!access.allowed) {
      throw new HttpError(403, access.reason === 'manager_required' ? 'manager_required' : 'direct_mail_not_enabled',
        'Direct mail is not enabled for this account.');
    }
    const managerId = String(tenantManagerId(user) || '');
    if (!managerId) throw new HttpError(403, 'manager_account_unavailable', 'This team account could not be resolved.');

    switch (action) {
      case 'audience_preview':
        return json(await audiencePreview(base44, user, managerId, config, body));
      case 'check_mailed': {
        const keys = (Array.isArray(body.mail_keys) ? body.mail_keys : []).map((key: unknown) => String(key || '')).filter(Boolean);
        if (keys.length > MAIL_MAX_PIECES * 2 || keys.some((key: string) => key.length > 300)) {
          throw new HttpError(400, 'invalid_request', 'Too many homes to check at once.');
        }
        return json({ success: true, mailed_keys: [...(await loadMailedKeys(base44, managerId, keys))] });
      }
      case 'create_campaign':
        return json({ success: true, campaign: await createCampaign(base44, user, managerId, config, body) });
      case 'add_recipients':
        return json(await addRecipients(base44, user, managerId, config, body));
      case 'finalize_recipients':
        return json(await finalizeRecipients(base44, managerId, config, body));
      case 'checkout':
        return json(await checkout(base44, user, managerId, config, body));
      case 'confirm_payment':
        return json(await confirmPayment(base44, user, managerId, config, body));
      case 'send':
        return json(await sendChunk(base44, managerId, config, body));
      case 'cancel':
        return json(await cancelCampaign(base44, managerId, config, body));
      case 'get_campaign':
        return json(await campaignDetail(base44, managerId, body));
      case 'list_campaigns': {
        const campaigns = toEntityArray(await base44.asServiceRole.entities.DirectMailCampaign.filter({ manager_id: managerId }, '-created_date', 40));
        return json({ success: true, campaigns: campaigns.map(campaignView) });
      }
      default:
        throw new HttpError(400, 'unknown_action', 'Unknown mailing action.');
    }
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.code, message: error.message }, error.status);
    console.error('directMailCampaign failed:', (error as Error)?.message);
    return json({ error: 'mailing_failed', message: 'The mailing request failed. Try again.' }, 500);
  }
});
