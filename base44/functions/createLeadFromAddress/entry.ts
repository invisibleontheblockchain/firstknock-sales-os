import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';
import { createHash } from 'node:crypto';
import {
  addressDedupeKey,
  normalizeZip,
  parseHouseNumber,
  parseStreetName,
} from '../../shared/addressNormalize.js';
import { tenantManagerId, toEntityArray as toArray } from '../../shared/accountTenancy.js';

const DUPLICATE_SCAN_LIMIT = 400;
const SERVICE_CREATOR = /^service\+[^@\s]+@no-reply\.base44\.com$/i;
// Server-created team records every member of a team can load. Keep in step
// with addStopToRoute and getRoutePropertiesByHashes.
const TEAM_RECORD_SOURCES = ['csv_import', 'redfin_csv', 'manual'];
const normalized = (value) => String(value || '').trim().toLowerCase();

/**
 * Whether an existing record is this team's copy of the door: one the server
 * created for the team (lead or import), or one the manager created.
 *
 * Only such a record is "already in FirstKnock" for the caller. The same
 * address saved by another company is theirs: returning it would show this
 * team another company's customer, and a rep could never put it on a route,
 * because a route only takes records the whole team can load.
 */
export function isTeamCopy(row, managerId, managerEmail) {
  if (!managerId) return !row?.manager_id;
  const creator = normalized(row?.created_by);
  if (SERVICE_CREATOR.test(creator)) {
    return String(row?.manager_id || '') === String(managerId) && TEAM_RECORD_SOURCES.includes(row?.data_source);
  }
  return !!managerEmail && creator === normalized(managerEmail)
    && (!row?.manager_id || String(row.manager_id) === String(managerId));
}

function leadAddressHash(dedupeKey) {
  return createHash('sha256').update(`manual_lead|${dedupeKey}`).digest('hex');
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const address = String(body.address || '').trim();
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!address) return Response.json({ error: 'missing_address', message: 'An address is required to create a lead.' }, { status: 400 });
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180
      || (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)) {
      return Response.json({ error: 'invalid_coordinates', message: 'This address has no usable map location.' }, { status: 400 });
    }

    const zip = normalizeZip(body.zip);
    const dedupeKey = addressDedupeKey({ address, zip });
    const addressHash = leadAddressHash(dedupeKey);
    const managerId = tenantManagerId(user);
    const properties = base44.asServiceRole.entities.MasterProperty;
    const managerEmail = !managerId ? ''
      : String(managerId) === String(user.id) ? String(user.email || '')
        : String((await base44.asServiceRole.entities.User.get(managerId).catch(() => null))?.email || '');
    const teamCopy = (row) => isTeamCopy(row, managerId, managerEmail);

    // Server-side duplicate protection. A client-side check alone cannot stop
    // two devices creating the same lead at once. The hash is the same for
    // every company, so the match must also be this team's record.
    const existingByHash = toArray(
      await properties.filter({ address_hash: addressHash }, '-created_date', 50).catch(() => [])
    ).find(teamCopy) || null;
    if (existingByHash) {
      return Response.json({ success: true, duplicate: true, property: existingByHash });
    }

    const houseNumber = parseHouseNumber(body.house_number ?? address);
    const streetName = String(body.street_name || parseStreetName(address) || '').trim();
    if (houseNumber === null || !streetName) {
      return Response.json({
        error: 'incomplete_address',
        message: 'Add a house number and street so this lead can be placed on the map.',
      }, { status: 400 });
    }

    // Second duplicate pass against already-stored doors on the same street/ZIP,
    // so an imported provider record is reused instead of duplicated.
    const scans = !managerId ? [{ house_number: houseNumber }] : [
      { house_number: houseNumber, manager_id: managerId },
      ...(managerEmail ? [{ house_number: houseNumber, created_by: managerEmail }] : []),
    ];
    const sameStreet = (await Promise.all(scans.map((scan) => properties
      .filter(scan, '-created_date', DUPLICATE_SCAN_LIMIT).then(toArray).catch(() => [])))).flat();
    const duplicate = sameStreet.find((row) => teamCopy(row) && (
      addressDedupeKey({ address: row.full_address || row.address || `${row.house_number} ${row.street_name}`, zip: row.zip_code || row.zip }) === dedupeKey
    ));
    if (duplicate) return Response.json({ success: true, duplicate: true, property: duplicate });

    const created = await properties.create({
      address_hash: addressHash,
      house_number: houseNumber,
      street_name: streetName,
      full_address: address,
      address,
      city: String(body.city || '').trim() || undefined,
      state: String(body.state || '').trim() || undefined,
      zip_code: zip || undefined,
      lat,
      lng,
      original_status: 'ELIGIBLE',
      data_source: 'manual',
      route_active: true,
      manager_id: managerId || undefined,
      owner_full_name: String(body.owner_full_name || '').trim() || undefined,
      owner_phone: String(body.owner_phone || '').trim() || undefined,
      description: String(body.notes || '').trim() || undefined,
    });

    return Response.json({ success: true, duplicate: false, property: created });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
});