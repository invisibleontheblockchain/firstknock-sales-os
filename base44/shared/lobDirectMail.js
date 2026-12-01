/**
 * Direct mail through Lob (https://lob.com).
 *
 * FirstKnock does not print or mail anything itself. A manager picks homes from
 * saved routes and FirstKnock adds them to the Lob account's address book, so
 * the team can build postcards and letters to those homes inside Lob.
 *
 * Everything here is pure so the browser (preview, CSV) and the Deno function
 * (the authoritative send) build exactly the same Lob payload from the same
 * property fields. The server never trusts a payload the browser formatted: it
 * receives raw property fields and rebuilds the address with these helpers.
 */
import { addressDedupeKey } from './addressNormalize.js';

// Lob's documented US address limits.
export const LOB_NAME_MAX = 40;
export const LOB_LINE_MAX = 64;
export const LOB_CITY_MAX = 200;
export const LOB_DESCRIPTION_MAX = 255;
export const LOB_METADATA_MAX_KEYS = 20;
export const LOB_METADATA_KEY_MAX = 40;
export const LOB_METADATA_VALUE_MAX = 500;

// One backend call adds at most this many homes; the browser sends larger
// selections as consecutive chunks so no single function run gets long.
export const DIRECT_MAIL_CHUNK_SIZE = 100;
// The most homes one direct mail pull may contain.
export const DIRECT_MAIL_MAX_SELECTION = 5000;
// Matches the route-collection limit used when hydrating routes.
export const DIRECT_MAIL_MAX_ROUTES = 40;

export const DIRECT_MAIL_RECIPIENT_MODES = Object.freeze(['owner', 'resident']);
export const CURRENT_RESIDENT = 'Current Resident';

// Doors a team has closed, refused, or been told to stay away from. Mailing
// them a door-knocking offer is wasted postage at best.
export const DIRECT_MAIL_DEFAULT_EXCLUDED_STATUSES = Object.freeze(['SOLD', 'HARD_NO', 'DO_NOT_KNOCK']);

export const DIRECT_MAIL_SKIP_REASONS = Object.freeze({
    status: 'Sold, not interested, or do not knock',
    alreadySent: 'Already sent to Lob',
    duplicate: 'Same address listed twice',
    invalid: 'Incomplete mailing address',
    overLimit: 'Over the number you asked for',
});

const STATE_NAMES = {
    alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO',
    connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC', florida: 'FL', georgia: 'GA',
    hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY',
    louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN',
    mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH',
    'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND',
    ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI',
    'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT',
    virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
    'puerto rico': 'PR',
};

const UNIT_SEGMENT = /^(#\s*\S+|(apt|apartment|unit|ste|suite|bldg|building|fl|floor|lot|rm|room|spc|space|trlr|trailer|dept|department|ph|penthouse|lowr|uppr|rear|frnt|front)\b\.?\s*\S*)/i;
const ORGANIZATION_OWNER = /\b(llc|l\.l\.c|inc|incorporated|corp|corporation|co|company|trust|trustee|trustees|lp|llp|ltd|limited|holdings|properties|property|realty|investments?|partners|partnership|group|bank|association|assn|church|ministries|estate of|homes|builders?|capital|ventures|management|mgmt|fund|enterprises)\b\.?/i;

function clean(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function words(value) {
    return clean(value).split(' ').filter(Boolean);
}

function sameToken(left, right) {
    return String(left || '').replace(/[.,]/g, '').toLowerCase() === String(right || '').replace(/[.,]/g, '').toLowerCase();
}

function endsWithTokens(tokens, tail) {
    // Never strip down to the house number alone: "123 Toms River" in Toms
    // River is a street named after the town.
    if (!tail.length || tokens.length - tail.length < 2) return false;
    return tail.every((token, index) => sameToken(tokens[tokens.length - tail.length + index], token));
}

/** Two-letter state code, accepting a spelled-out state name. */
export function normalizeStateCode(value) {
    const text = clean(value).replace(/\./g, '');
    if (/^[a-z]{2}$/i.test(text)) return text.toUpperCase();
    return STATE_NAMES[text.toLowerCase()] || '';
}

/** "12345" or "12345-6789" as Lob expects, or "" when the value is not a ZIP. */
export function normalizeMailZip(value) {
    const raw = clean(value);
    if (!raw) return '';
    // Spreadsheets drop leading zeros: 2108 is Boston's 02108.
    if (/^\d{3,4}$/.test(raw)) return raw.padStart(5, '0');
    const match = raw.match(/^(\d{5})(?:[\s-]?(\d{4}))?$/);
    if (!match) return '';
    return match[2] ? `${match[1]}-${match[2]}` : match[1];
}

/**
 * City, state and ZIP recovered from a one-line address when the record lacks
 * its own columns: "123 Main St, Mesquite, TX, 75150" or "…, Phoenix, AZ 85001".
 */
function localityFromFullAddress(fullAddress) {
    const segments = String(fullAddress || '').split(',').map(clean).filter(Boolean);
    if (segments.length < 2) return { city: '', state: '', zip: '' };
    const tail = segments.slice(1).filter((segment) => !UNIT_SEGMENT.test(segment));
    let city = '';
    let state = '';
    let zip = '';
    for (const segment of tail) {
        const stateZip = segment.match(/^([a-z]{2}|[a-z][a-z ]+?)\s+(\d{5}(?:-?\d{4})?)$/i);
        if (stateZip && normalizeStateCode(stateZip[1])) {
            state = normalizeStateCode(stateZip[1]);
            zip = normalizeMailZip(stateZip[2]);
        } else if (/^\d{5}(?:-?\d{4})?$/.test(segment)) {
            zip = normalizeMailZip(segment);
        } else if (!state && /^[a-z]{2}$/i.test(segment) && normalizeStateCode(segment)) {
            state = normalizeStateCode(segment);
        } else if (!state && !city) {
            city = segment;
        } else if (!state && normalizeStateCode(segment)) {
            state = normalizeStateCode(segment);
        }
    }
    return { city, state, zip };
}

/**
 * The street lines to print. The first comma segment of the full address keeps
 * its original casing and any unit; a later segment that names a unit becomes
 * line 2. Without commas, a trailing ZIP, state and city are removed when they
 * repeat the record's own values.
 */
export function directMailStreetLines(property = {}) {
    const fullAddress = clean(property.full_address || property.address);
    if (!fullAddress) {
        const line1 = clean([property.house_number, property.street_name].filter((part) => part !== null && part !== undefined).join(' '));
        return { line1, line2: clean(property.unit || property.address_line2) };
    }

    const segments = fullAddress.split(',').map(clean).filter(Boolean);
    const tokens = words(segments[0]);
    const zip5 = normalizeMailZip(property.zip_code ?? property.zip).slice(0, 5);
    const stateTokens = words(property.state);
    const stateCode = normalizeStateCode(property.state);
    const cityTokens = words(property.city);

    let strippedLocality = false;
    const last = tokens[tokens.length - 1];
    if (tokens.length > 2 && /^\d{5}(?:-?\d{4})?$/.test(last || '')) {
        const afterState = /^[a-z]{2}$/i.test(tokens[tokens.length - 2] || '');
        if (last.slice(0, 5) === zip5 || (!zip5 && afterState)) {
            tokens.pop();
            strippedLocality = true;
        }
    }
    const stateTail = stateTokens.length && endsWithTokens(tokens, stateTokens)
        ? stateTokens
        : (stateCode && endsWithTokens(tokens, [stateCode]) ? [stateCode] : []);
    if (stateTail.length && (strippedLocality || endsWithTokens(tokens.slice(0, -stateTail.length), cityTokens))) {
        tokens.splice(tokens.length - stateTail.length, stateTail.length);
        strippedLocality = true;
    }
    if (strippedLocality && endsWithTokens(tokens, cityTokens)) {
        tokens.splice(tokens.length - cityTokens.length, cityTokens.length);
    }

    const unitSegments = segments.slice(1).filter((segment) => UNIT_SEGMENT.test(segment));
    return {
        line1: tokens.join(' '),
        line2: clean(unitSegments.join(' ') || property.unit || property.address_line2),
    };
}

function truncateWords(value, max) {
    const text = clean(value);
    if (text.length <= max) return text;
    const cut = text.slice(0, max + 1);
    const lastSpace = cut.lastIndexOf(' ');
    return (lastSpace > max * 0.5 ? cut.slice(0, lastSpace) : text.slice(0, max)).trim();
}

/** Whether an owner name belongs to a business, trust or estate rather than a person. */
export function isOrganizationOwner(property = {}) {
    if (property.corporate_owned === true || property.corporate_owned === 'true') return true;
    return ORGANIZATION_OWNER.test(clean(property.owner_full_name || property.owner_name));
}

/**
 * Who the piece is addressed to. "owner" uses the owner on record when there
 * is one (businesses go in Lob's company line) and falls back to Current
 * Resident; "resident" always prints Current Resident.
 */
export function directMailRecipient(property = {}, mode = 'owner') {
    const owner = truncateWords(property.owner_full_name || property.owner_name, LOB_NAME_MAX);
    if (mode !== 'owner' || !owner) return { name: CURRENT_RESIDENT, company: '' };
    if (isOrganizationOwner(property)) return { name: CURRENT_RESIDENT, company: owner };
    return { name: owner, company: '' };
}

/** Lob metadata: at most 20 string pairs, no quotes or backslashes. */
export function lobMetadata(values = {}) {
    const metadata = {};
    for (const [rawKey, rawValue] of Object.entries(values)) {
        if (Object.keys(metadata).length >= LOB_METADATA_MAX_KEYS) break;
        const key = String(rawKey).replace(/["\\]/g, '').slice(0, LOB_METADATA_KEY_MAX);
        const value = clean(rawValue).replace(/["\\]/g, '').slice(0, LOB_METADATA_VALUE_MAX);
        if (key && value) metadata[key] = value;
    }
    return metadata;
}

/**
 * The full Lob POST /v1/addresses body for one home, or the reason it cannot
 * be mailed. Fields Lob would reject are caught here so one bad record fails
 * on its own instead of after a round trip.
 */
export function buildLobAddress(property = {}, { recipient = 'owner', description = '', metadata = {} } = {}) {
    const { line1, line2 } = directMailStreetLines(property);
    const fallback = localityFromFullAddress(property.full_address || property.address);
    const city = clean(property.city) || fallback.city;
    const state = normalizeStateCode(property.state) || fallback.state;
    const zip = normalizeMailZip(property.zip_code ?? property.zip) || fallback.zip;

    if (!line1 || !/[a-z]/i.test(line1)) return { ok: false, code: 'missing_street', message: 'No street address.' };
    if (line1.length > LOB_LINE_MAX) return { ok: false, code: 'street_too_long', message: `Street line is over ${LOB_LINE_MAX} characters.` };
    if (line2.length > LOB_LINE_MAX) return { ok: false, code: 'unit_too_long', message: `Unit line is over ${LOB_LINE_MAX} characters.` };
    if (!city) return { ok: false, code: 'missing_city', message: 'No city.' };
    if (city.length > LOB_CITY_MAX) return { ok: false, code: 'city_too_long', message: 'City name is too long.' };
    if (!state) return { ok: false, code: 'missing_state', message: 'No two-letter state.' };
    if (!zip) return { ok: false, code: 'missing_zip', message: 'No valid ZIP code.' };

    const { name, company } = directMailRecipient(property, recipient);
    const payload = {
        name,
        address_line1: line1,
        address_city: city,
        address_state: state,
        address_zip: zip,
        address_country: 'US',
    };
    if (company) payload.company = company;
    if (line2) payload.address_line2 = line2;
    const text = clean(description).slice(0, LOB_DESCRIPTION_MAX);
    if (text) payload.description = text;
    const tags = lobMetadata(metadata);
    if (Object.keys(tags).length) payload.metadata = tags;
    return { ok: true, payload };
}

/** One key per mailbox, so a home on two routes is mailed once. */
export function directMailAddressKey(property = {}) {
    const { line1, line2 } = directMailStreetLines(property);
    const fallback = localityFromFullAddress(property.full_address || property.address);
    const zip = normalizeMailZip(property.zip_code ?? property.zip) || fallback.zip;
    return addressDedupeKey(/** @type {any} */ ({ address: [line1, line2].filter(Boolean).join(' '), zip }));
}

/**
 * Picks the homes to send, in route order, and accounts for every home left
 * out. `properties` carry `effective_status` and `address_hash`; `limit` of
 * 0, null or undefined means every eligible home (still capped at the maximum).
 */
export function selectDirectMailRecipients(properties = [], {
    limit = null,
    recipient = 'owner',
    excludeStatuses = DIRECT_MAIL_DEFAULT_EXCLUDED_STATUSES,
    alreadySentHashes = null,
} = {}) {
    const excluded = new Set((excludeStatuses || []).map((status) => String(status).toUpperCase()));
    const sent = alreadySentHashes instanceof Set ? alreadySentHashes : new Set(alreadySentHashes || []);
    const requested = Number(limit);
    const cap = Number.isFinite(requested) && requested > 0
        ? Math.min(Math.floor(requested), DIRECT_MAIL_MAX_SELECTION)
        : DIRECT_MAIL_MAX_SELECTION;

    const selected = [];
    const invalid = [];
    const skipped = { status: 0, alreadySent: 0, duplicate: 0, invalid: 0, overLimit: 0 };
    const seenAddresses = new Set();
    const seenHashes = new Set();

    for (const property of Array.isArray(properties) ? properties : []) {
        const hash = String(property?.address_hash || property?.id || '');
        if (!hash) {
            skipped.invalid += 1;
            invalid.push({ property, code: 'missing_identity', message: 'This home has no FirstKnock id.' });
            continue;
        }
        if (seenHashes.has(hash)) {
            skipped.duplicate += 1;
            continue;
        }
        seenHashes.add(hash);
        if (excluded.has(String(property.effective_status || '').toUpperCase())) {
            skipped.status += 1;
            continue;
        }
        if (sent.has(hash) || (property.legacy_hash && sent.has(String(property.legacy_hash)))) {
            skipped.alreadySent += 1;
            continue;
        }
        const built = buildLobAddress(property, { recipient });
        if (!built.ok) {
            skipped.invalid += 1;
            invalid.push({ property, code: built.code, message: built.message });
            continue;
        }
        const key = directMailAddressKey(property);
        if (seenAddresses.has(key)) {
            skipped.duplicate += 1;
            continue;
        }
        seenAddresses.add(key);
        if (selected.length >= cap) {
            skipped.overLimit += 1;
            continue;
        }
        selected.push({ property, payload: built.payload });
    }
    return { selected, skipped, invalid, cap };
}

function csvCell(value) {
    const text = String(value ?? '');
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const DIRECT_MAIL_CSV_COLUMNS = Object.freeze([
    'name', 'company', 'address_line1', 'address_line2', 'address_city', 'address_state', 'address_zip',
    'address_country', 'firstknock_route', 'firstknock_status', 'firstknock_id',
]);

/**
 * A CSV whose headers are Lob's own field names, for Lob's Campaigns audience
 * upload. Rows are `{ property, payload, routeName }` from the selection.
 */
export function directMailCsv(rows = []) {
    const lines = [DIRECT_MAIL_CSV_COLUMNS.join(',')];
    for (const row of rows) {
        const payload = row?.payload || {};
        const property = row?.property || {};
        lines.push([
            payload.name, payload.company, payload.address_line1, payload.address_line2,
            payload.address_city, payload.address_state, payload.address_zip, payload.address_country,
            row?.routeName, property.effective_status, property.address_hash || property.id,
        ].map(csvCell).join(','));
    }
    return `${lines.join('\r\n')}\r\n`;
}

/** "test" or "live" from Lob's key prefix, so nobody mistakes a sandbox send for real. */
export function lobKeyMode(apiKey) {
    const key = String(apiKey || '').trim();
    if (key.startsWith('test_')) return 'test';
    if (key.startsWith('live_')) return 'live';
    return 'unknown';
}

function isManagerLike(user) {
    if (!user) return false;
    const appRole = user.app_role || user.data?.app_role || '';
    const accountRole = user.role || user.data?.role || '';
    return user.is_owner === true || user.data?.is_owner === true
        || ['manager', 'admin'].includes(appRole) || ['manager', 'admin'].includes(accountRole);
}

/**
 * Who may push homes into FirstKnock's Lob account. Base44 admins always can.
 * LOB_DIRECT_MAIL_ALLOWED_EMAILS widens access: a comma-separated list of
 * manager emails, or "*" for every manager account. Unset, only admins see it.
 */
export function directMailAccess(user, allowedEmailsSetting = '') {
    if (!user) return { allowed: false, reason: 'unauthenticated' };
    const accountRole = String(user.role || user.data?.role || '').toLowerCase();
    if (accountRole === 'admin') return { allowed: true, reason: 'admin' };
    if (!isManagerLike(user)) return { allowed: false, reason: 'manager_required' };
    const setting = String(allowedEmailsSetting || '').trim();
    if (setting === '*') return { allowed: true, reason: 'all_managers' };
    const allowed = new Set(setting.split(/[\s,;]+/).map((email) => email.trim().toLowerCase()).filter(Boolean));
    const email = String(user.email || '').trim().toLowerCase();
    return email && allowed.has(email)
        ? { allowed: true, reason: 'allowlisted' }
        : { allowed: false, reason: 'not_enabled' };
}
