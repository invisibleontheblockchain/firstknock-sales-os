/**
 * New Mover Mail: postcards printed and mailed through Lob.
 *
 * A manager picks an audience (a drawn area over homes already pulled, one
 * completed pull, or saved routes), designs a postcard, approves a proof, pays
 * per card, and FirstKnock submits one Lob postcard per home.
 *
 * This module holds the rules shared by the browser, the Base44 functions and
 * the tests: who is in an audience, what a mailing costs, when payment is
 * required, what is sent to Lob for one home, and how Lob's tracking events
 * move a piece along. It is pure apart from Web Crypto for webhook signatures.
 */
import {
    CURRENT_RESIDENT,
    DIRECT_MAIL_RECIPIENT_MODES,
    buildLobAddress,
    directMailAddressKey,
    lobMetadata,
    normalizeMailZip,
    normalizeStateCode,
} from './lobDirectMail.js';
import { POSTCARD_SIZES } from './postcardDesign.js';

/** The most postcards one mailing may contain. */
export const MAIL_MAX_PIECES = 5000;
/** Homes added to a mailing per request. */
export const MAIL_RECIPIENT_CHUNK = 100;
/** Postcards submitted to Lob per request. */
export const MAIL_SEND_CHUNK = 40;
/** Workspace homes read for one drawn area before it is asked to be narrowed. */
export const MAIL_AREA_SCAN_LIMIT = 15000;
export const MAIL_MAX_POLYGON_POINTS = 2000;
export const MAIL_MAX_ROUTES = 40;

export const MAIL_MOVE_IN_WINDOWS = Object.freeze([30, 60, 90, 180, 365]);
export const MAIL_DEFAULT_MOVE_IN_DAYS = 90;

export const MAIL_HOME_TYPES = Object.freeze({
    single_family: 'Single family',
    townhome: 'Townhome',
    condo: 'Condo',
    multi_family: 'Multi-family',
    other: 'Other',
});
export const MAIL_DEFAULT_HOME_TYPES = Object.freeze(['single_family', 'townhome']);

export const MAIL_AUDIENCE_SOURCES = Object.freeze(['area', 'pull', 'routes']);

// All-in price per card in cents (data, print, postage, tracking). These are
// the guide's Starter-tier placeholders until Lob quotes real costs; override
// with the DIRECT_MAIL_PRICE_CENTS_4X6 / _6X9 secrets.
export const MAIL_DEFAULT_PRICE_CENTS = Object.freeze({ '4x6': 179, '6x9': 219 });
export const MAIL_MIN_PRICE_CENTS = 50;
export const MAIL_MAX_PRICE_CENTS = 2000;

export const DIRECT_MAIL_CHECKOUT_INTENT = 'direct_mail_campaign';

export const MAIL_CAMPAIGN_STATUS = Object.freeze({
    BUILDING: 'building',
    AWAITING_PAYMENT: 'awaiting_payment',
    READY: 'ready',
    SENDING: 'sending',
    SENT: 'sent',
    CANCELLED: 'cancelled',
});

export const MAIL_SKIP_REASONS = Object.freeze({
    outsideArea: 'Outside the drawn area',
    moveInWindow: 'Moved in before the selected window',
    homeType: 'Home type not selected',
    excluded: 'Sold, not interested, or do not knock',
    alreadyMailed: 'Already mailed a postcard',
    duplicate: 'Same address listed twice',
    invalid: 'Incomplete mailing address',
    overLimit: 'Over the number you asked for',
});

function clean(value, max = 500) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// Areas

/**
 * A drawn area as [{ lat, lng }], from the map's points, [lng, lat] pairs or a
 * GeoJSON Polygon. Null when it is not a usable polygon.
 */
export function normalizeMailPolygon(input) {
    let ring = input;
    if (input && typeof input === 'object' && !Array.isArray(input)) {
        if (input.type === 'Feature') ring = input.geometry?.coordinates?.[0];
        else if (input.type === 'Polygon') ring = input.coordinates?.[0];
        else return null;
    }
    if (!Array.isArray(ring)) return null;
    const points = [];
    for (const entry of ring) {
        const lat = Number(Array.isArray(entry) ? entry[1] : entry?.lat);
        const lng = Number(Array.isArray(entry) ? entry[0] : entry?.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
        const last = points[points.length - 1];
        if (last && last.lat === lat && last.lng === lng) continue;
        points.push({ lat, lng });
    }
    const first = points[0];
    const last = points[points.length - 1];
    if (points.length > 3 && first.lat === last.lat && first.lng === last.lng) points.pop();
    if (points.length < 3 || points.length > MAIL_MAX_POLYGON_POINTS) return null;
    return points;
}

export function mailPolygonBounds(polygon) {
    const lats = polygon.map((point) => point.lat);
    const lngs = polygon.map((point) => point.lng);
    return { minLat: Math.min(...lats), maxLat: Math.max(...lats), minLng: Math.min(...lngs), maxLng: Math.max(...lngs) };
}

/** Ray casting; a point on an edge may land on either side. */
export function pointInMailPolygon(point, polygon) {
    const lat = Number(point?.lat);
    const lng = Number(point?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
    let insidePolygon = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
        const a = polygon[i];
        const b = polygon[j];
        if ((a.lat > lat) !== (b.lat > lat) && lng < ((b.lng - a.lng) * (lat - a.lat)) / (b.lat - a.lat) + a.lng) {
            insidePolygon = !insidePolygon;
        }
    }
    return insidePolygon;
}

export function mailPolygonAreaSqMi(polygon) {
    const midLat = polygon.reduce((sum, point) => sum + point.lat, 0) / polygon.length;
    const milesPerLng = 69 * Math.cos((midLat * Math.PI) / 180);
    let sum = 0;
    for (let i = 0; i < polygon.length; i += 1) {
        const a = polygon[i];
        const b = polygon[(i + 1) % polygon.length];
        sum += (a.lng * milesPerLng) * (b.lat * 69) - (b.lng * milesPerLng) * (a.lat * 69);
    }
    return Math.abs(sum) / 2;
}

// ---------------------------------------------------------------------------
// Audience

/** One of MAIL_HOME_TYPES for a provider's property type string. */
export function mailHomeType(propertyType) {
    const text = clean(propertyType, 80).toLowerCase();
    if (!text) return 'other';
    if (/town\s?(home|house)|row\s?house/.test(text)) return 'townhome';
    if (/condo|co-?op|apartment/.test(text)) return 'condo';
    if (/multi|duplex|triplex|fourplex|quadplex|2-4|units/.test(text)) return 'multi_family';
    if (/single|sfr|residential|detached|house/.test(text)) return 'single_family';
    return 'other';
}

export function normalizeMoveInDays(value) {
    if (value === null || value === undefined || value === '' || value === 'any') return null;
    const days = Math.floor(Number(value));
    return Number.isFinite(days) && days >= 1 && days <= 3650 ? days : MAIL_DEFAULT_MOVE_IN_DAYS;
}

export function normalizeMailHomeTypes(value) {
    const known = Object.keys(MAIL_HOME_TYPES);
    const list = (Array.isArray(value) ? value : []).filter((type) => known.includes(type));
    return [...new Set(list)];
}

/** The earliest sale date (YYYY-MM-DD) that still counts as a new mover. */
export function mailMoveInCutoff(days, now = Date.now()) {
    if (!days) return null;
    return new Date(now - days * 86_400_000).toISOString().slice(0, 10);
}

function soldOnOrAfter(soldDate, cutoff) {
    if (!cutoff) return true;
    const time = new Date(soldDate).getTime();
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) >= cutoff;
}

/**
 * Picks the homes to mail, newest move-in first as given, and accounts for
 * every home left out. `mailedKeys` are mailbox keys this workspace already
 * mailed; `excludeHashes` are homes the team marked as closed or off-limits.
 */
export function selectMailAudience(properties = [], {
    polygon = null,
    movedWithinDays = null,
    homeTypes = [],
    excludeHashes = null,
    mailedKeys = null,
    recipient = 'resident',
    limit = null,
    now = Date.now(),
} = {}) {
    const excluded = excludeHashes instanceof Set ? excludeHashes : new Set(excludeHashes || []);
    const mailed = mailedKeys instanceof Set ? mailedKeys : new Set(mailedKeys || []);
    const types = new Set(normalizeMailHomeTypes(homeTypes));
    const cutoff = mailMoveInCutoff(movedWithinDays, now);
    const requested = Number(limit);
    const cap = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), MAIL_MAX_PIECES) : MAIL_MAX_PIECES;
    const mode = DIRECT_MAIL_RECIPIENT_MODES.includes(recipient) ? recipient : 'resident';

    const selected = [];
    const invalid = [];
    const skipped = { outsideArea: 0, moveInWindow: 0, homeType: 0, excluded: 0, alreadyMailed: 0, duplicate: 0, invalid: 0, overLimit: 0 };
    const seenHashes = new Set();
    const seenKeys = new Set();

    for (const property of Array.isArray(properties) ? properties : []) {
        const hash = String(property?.address_hash || property?.id || '');
        if (!hash) {
            skipped.invalid += 1;
            invalid.push({ property, code: 'missing_identity', message: 'This home has no FirstKnock id.' });
            continue;
        }
        if (seenHashes.has(hash)) { skipped.duplicate += 1; continue; }
        seenHashes.add(hash);
        if (polygon && !pointInMailPolygon(property, polygon)) { skipped.outsideArea += 1; continue; }
        if (!soldOnOrAfter(property.sold_date, cutoff)) { skipped.moveInWindow += 1; continue; }
        if (types.size && !types.has(mailHomeType(property.property_type))) { skipped.homeType += 1; continue; }
        if (excluded.has(hash) || (property.legacy_hash && excluded.has(String(property.legacy_hash)))) { skipped.excluded += 1; continue; }
        const built = buildLobAddress(property, { recipient: mode });
        if (!built.ok) {
            skipped.invalid += 1;
            invalid.push({ property, code: built.code, message: built.message });
            continue;
        }
        const key = directMailAddressKey(property);
        if (seenKeys.has(key)) { skipped.duplicate += 1; continue; }
        seenKeys.add(key);
        if (mailed.has(key)) { skipped.alreadyMailed += 1; continue; }
        if (selected.length >= cap) { skipped.overLimit += 1; continue; }
        selected.push({ property, payload: built.payload, key });
    }
    return { selected, skipped, invalid, cap };
}

// ---------------------------------------------------------------------------
// Pricing and payment

export function mailPriceCents(size, overrides = {}) {
    const fallback = MAIL_DEFAULT_PRICE_CENTS[size] ?? MAIL_DEFAULT_PRICE_CENTS['6x9'];
    const override = Math.floor(Number(overrides?.[size]));
    return Number.isFinite(override) && override >= MAIL_MIN_PRICE_CENTS && override <= MAIL_MAX_PRICE_CENTS ? override : fallback;
}

export function quoteMailCampaign({ count, size, prices = {} }) {
    const pieces = Math.max(0, Math.floor(Number(count) || 0));
    const pricePerCard = mailPriceCents(size, prices);
    return { count: pieces, size, price_per_card_cents: pricePerCard, amount_cents: pieces * pricePerCard };
}

export function formatCents(cents) {
    const value = Math.round(Number(cents) || 0);
    return `$${(value / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "test" or "live" from a Stripe secret or restricted key. */
export function stripeKeyMode(apiKey) {
    const key = String(apiKey || '').trim();
    if (/^(sk|rk)_test_/.test(key)) return 'test';
    if (/^(sk|rk)_live_/.test(key)) return 'live';
    return 'unknown';
}

/**
 * Whether a mailing must be paid for in the app before it is sent.
 *
 * Real mail is always charged. A Lob test key prints nothing, so it is only
 * charged when Stripe is in test mode too, which lets the whole flow be
 * rehearsed with test cards; real money is never taken for mail that is not
 * printed. DIRECT_MAIL_BILLING=off turns in-app charging off for teams billed
 * outside the app.
 */
export function mailPaymentRequired({ lobMode, stripeMode, billing = 'stripe' }) {
    if (String(billing || '').trim().toLowerCase() === 'off') return false;
    if (lobMode === 'live') return true;
    return lobMode === 'test' && stripeMode === 'test';
}

/**
 * Checks a completed Stripe Checkout Session against the mailing it claims to
 * pay for. Returns the campaign fields to save, or why it does not count.
 */
export function directMailPaymentFromSession(campaign, session, userId) {
    if (!campaign || !session) return { ok: false, reason: 'missing' };
    if (session.metadata?.checkout_intent !== DIRECT_MAIL_CHECKOUT_INTENT) return { ok: false, reason: 'wrong_intent' };
    if (String(session.metadata?.direct_mail_campaign_id || '') !== String(campaign.id)) return { ok: false, reason: 'wrong_campaign' };
    if (String(session.metadata?.base44_user_id || '') !== String(userId) || String(campaign.manager_id) !== String(userId)) {
        return { ok: false, reason: 'wrong_owner' };
    }
    if (String(campaign.stripe_checkout_session_id || '') !== String(session.id)) return { ok: false, reason: 'stale_session' };
    if (session.payment_status !== 'paid') return { ok: false, reason: 'unpaid' };
    // Tax can raise the total; it can never be less than the cards themselves.
    const subtotal = Number(session.amount_subtotal ?? session.amount_total ?? 0);
    if (!(subtotal >= Number(campaign.amount_cents || 0)) || Number(campaign.amount_cents || 0) <= 0) {
        return { ok: false, reason: 'amount_mismatch' };
    }
    if (campaign.status !== MAIL_CAMPAIGN_STATUS.AWAITING_PAYMENT) {
        return { ok: campaign.payment_status === 'paid', reason: 'already_recorded', updates: null };
    }
    const paymentIntent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id || '';
    return {
        ok: true,
        updates: {
            status: MAIL_CAMPAIGN_STATUS.READY,
            payment_status: 'paid',
            stripe_payment_intent_id: paymentIntent,
            amount_paid_cents: Math.max(0, Math.floor(Number(session.amount_total || 0))),
            paid_at: new Date().toISOString(),
        },
    };
}

// ---------------------------------------------------------------------------
// Lob requests

function shortHash(text) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    const value = String(text);
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        h1 = Math.imul(h1 ^ code, 2654435761);
        h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * One key per home per mailing. Lob returns the first response for a repeated
 * key, so a retried or duplicated request can never mail the same card twice.
 */
export function mailIdempotencyKey(campaignId, mailKey) {
    return `fkmail-${clean(campaignId, 64).replace(/[^A-Za-z0-9_-]/g, '')}-${shortHash(mailKey)}`.slice(0, 256);
}

/** A short code printed on the card so responses can be tied to the mailing. */
export function mailPromoCode(campaignId) {
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    let seed = parseInt(shortHash(`promo:${campaignId}`), 36);
    let code = '';
    for (let index = 0; index < 5; index += 1) {
        code += alphabet[seed % alphabet.length];
        seed = Math.floor(seed / alphabet.length);
    }
    return `FK${code}`;
}

/** The business's return address in Lob's field names, or why it is unusable. */
export function mailReturnAddress(brandKit = {}) {
    const address = brandKit.return_address || {};
    const name = clean(brandKit.business_name || address.name, 40);
    const line1 = clean(address.line1, 64);
    const line2 = clean(address.line2, 64);
    const city = clean(address.city, 200);
    const state = normalizeStateCode(address.state);
    const zip = normalizeMailZip(address.zip);
    if (!name) return { ok: false, code: 'missing_name', message: 'Add your business name.' };
    if (!line1 || !/[a-z]/i.test(line1)) return { ok: false, code: 'missing_street', message: 'Add the street line of your return address.' };
    if (!city) return { ok: false, code: 'missing_city', message: 'Add the city of your return address.' };
    if (!state) return { ok: false, code: 'missing_state', message: 'Add the two-letter state of your return address.' };
    if (!zip) return { ok: false, code: 'missing_zip', message: 'Add the ZIP code of your return address.' };
    const payload = { company: name, address_line1: line1, address_city: city, address_state: state, address_zip: zip, address_country: 'US' };
    if (line2) payload.address_line2 = line2;
    return { ok: true, payload };
}

/** The POST /v1/postcards body for one piece. */
export function buildLobPostcardRequest({ campaign, piece, from, frontTemplateId, backTemplateId, mergeVariables }) {
    const size = POSTCARD_SIZES[campaign.size] ? campaign.size : '6x9';
    const to = {
        name: clean(piece.to_name, 40) || CURRENT_RESIDENT,
        address_line1: clean(piece.to_line1, 64),
        address_city: clean(piece.to_city, 200),
        address_state: clean(piece.to_state, 2),
        address_zip: clean(piece.to_zip, 10),
        address_country: 'US',
    };
    if (piece.to_company) to.company = clean(piece.to_company, 40);
    if (piece.to_line2) to.address_line2 = clean(piece.to_line2, 64);
    return {
        description: clean(`FirstKnock - ${campaign.name || 'New Mover Mail'}`, 255),
        to,
        from,
        front: frontTemplateId,
        back: backTemplateId,
        size,
        mail_type: POSTCARD_SIZES[size].mailType,
        use_type: 'marketing',
        merge_variables: mergeVariables,
        metadata: lobMetadata({
            source: 'firstknock',
            fk_workspace_id: campaign.manager_id,
            fk_campaign_id: campaign.id,
            fk_piece_id: piece.id,
            fk_design_hash: campaign.design_hash,
        }),
    };
}

// ---------------------------------------------------------------------------
// Tracking

export const MAIL_PIECE_STATUS_LABELS = Object.freeze({
    pending: 'Waiting to send',
    submitted: 'Sent to printer',
    mailed: 'Mailed',
    in_transit: 'In transit',
    in_local_area: 'In local area',
    processed_for_delivery: 'Out for delivery',
    re_routed: 'Re-routed',
    delivered: 'Delivered',
    returned: 'Returned to sender',
    failed: 'Not mailed',
    skipped: 'Skipped',
    cancelled: 'Cancelled',
    needs_review: 'Needs review',
});

// Lob event type -> piece status. Events not listed are stored but change nothing.
export const LOB_POSTCARD_EVENT_STATUS = Object.freeze({
    'postcard.created': 'submitted',
    'postcard.mailed': 'mailed',
    'postcard.in_transit': 'in_transit',
    'postcard.in_local_area': 'in_local_area',
    'postcard.processed_for_delivery': 'processed_for_delivery',
    'postcard.re-routed': 're_routed',
    'postcard.delivered': 'delivered',
    'postcard.returned_to_sender': 'returned',
    'postcard.failed': 'failed',
    'postcard.deleted': 'cancelled',
});

const STATUS_RANK = Object.freeze({
    pending: 0, needs_review: 0, submitted: 1, mailed: 2, in_transit: 3, re_routed: 4, in_local_area: 4,
    processed_for_delivery: 5, delivered: 6, returned: 7, failed: 8, cancelled: 8, skipped: 8,
});

/**
 * The piece's status after a Lob event. USPS scans arrive out of order and are
 * replayed, so a piece only ever moves forward.
 */
export function mailPieceStatusAfterEvent(currentStatus, eventType) {
    const next = LOB_POSTCARD_EVENT_STATUS[String(eventType || '')];
    if (!next) return currentStatus;
    return (STATUS_RANK[next] ?? 0) > (STATUS_RANK[currentStatus] ?? 0) ? next : currentStatus;
}

/** Pieces Lob accepted: these are the cards a customer pays for. */
export const MAIL_ACCEPTED_STATUSES = Object.freeze([
    'submitted', 'mailed', 'in_transit', 'in_local_area', 'processed_for_delivery', 're_routed', 'delivered', 'returned',
]);
/** Pieces that will never be mailed and are refunded when already paid for. */
export const MAIL_REFUNDABLE_STATUSES = Object.freeze(['failed', 'skipped', 'cancelled']);

export function summarizeMailPieces(pieces = []) {
    const summary = { total: 0, pending: 0, accepted: 0, in_transit: 0, delivered: 0, returned: 0, not_mailed: 0, needs_review: 0 };
    for (const piece of pieces) {
        const status = String(piece?.status || 'pending');
        summary.total += 1;
        if (status === 'pending') summary.pending += 1;
        else if (status === 'needs_review') summary.needs_review += 1;
        else if (MAIL_REFUNDABLE_STATUSES.includes(status)) summary.not_mailed += 1;
        else {
            summary.accepted += 1;
            if (status === 'delivered') summary.delivered += 1;
            else if (status === 'returned') summary.returned += 1;
            else if (status !== 'submitted') summary.in_transit += 1;
        }
    }
    return summary;
}

/**
 * What to give back for cards that were paid for and never mailed: their share
 * of what was actually charged (so any tax on them is returned too), less
 * anything already refunded.
 */
export function mailRefundCents(campaign, summary) {
    if (campaign?.payment_status !== 'paid') return 0;
    const pieces = Math.max(0, Math.floor(Number(campaign.piece_count || 0)));
    const notMailed = Math.min(pieces, Math.max(0, Math.floor(Number(summary?.not_mailed || 0))));
    if (!pieces || !notMailed) return 0;
    const paid = Math.max(0, Math.floor(Number(campaign.amount_paid_cents || campaign.amount_cents || 0)));
    const owed = Math.floor((paid * notMailed) / pieces);
    return Math.max(0, owed - Math.max(0, Math.floor(Number(campaign.refunded_cents || 0))));
}

// ---------------------------------------------------------------------------
// Lob webhook signatures

function hex(buffer) {
    return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Hex HMAC-SHA256 of `<timestamp>.<raw body>`, which Lob sends as Lob-Signature. */
export async function lobWebhookSignature(secret, timestamp, body) {
    const encoder = new TextEncoder();
    const key = await globalThis.crypto.subtle.importKey('raw', encoder.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return hex(await globalThis.crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`)));
}

function sameText(left, right) {
    if (left.length !== right.length) return false;
    let difference = 0;
    for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
    return difference === 0;
}

/**
 * True when the request was signed with one of the configured webhook secrets
 * (Lob's test and live webhooks each have their own).
 */
export async function verifyLobWebhook({ secrets = [], signature, timestamp, body }) {
    const received = String(signature || '').trim().toLowerCase();
    const stamp = String(timestamp || '').trim();
    if (!received || !stamp || !/^[0-9a-f]{64}$/.test(received)) return false;
    for (const secret of secrets) {
        if (!secret) continue;
        if (sameText(await lobWebhookSignature(secret, stamp, body), received)) return true;
    }
    return false;
}
