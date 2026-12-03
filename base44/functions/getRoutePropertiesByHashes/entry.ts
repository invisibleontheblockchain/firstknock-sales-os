import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';
import { neon } from 'npm:@neondatabase/serverless@0.9.0';
import { resolveTeamLeadAccess } from '../../shared/teamLeadAccess.js';

const LEGACY_CANONICAL_RECOVERY_CUTOFF = Date.parse('2026-07-24T01:52:18.000Z');
const ROUTE_HYDRATION_VERSION = '2026-10-14-batched-map-imports';
// Only the fields route hydration checks for auth, manifest order, imports and
// Precision puller verification. Omitting metadata.road_geometry_segments avoids
// transferring ~300 KB of driving paths per route in bulk collections.
const ROUTE_HYDRATION_FIELDS = [
    'id', 'manager_id', 'created_by', 'assigned_to', 'property_hashes',
    'created_date', 'updated_date',
    'metadata.source', 'metadata.imports', 'metadata.precision_area.job_id',
];
const MAP_PROPERTY_FIELDS = [
    'id', 'address_hash', 'legacy_hash', 'full_address', 'house_number', 'street_name',
    'subdivision_name', 'city', 'state', 'zip_code', 'county', 'lat', 'lng', 'owner_full_name',
    'owner_phone', 'owner_occupied', 'corporate_owned', 'investor_owned', 'beds', 'baths', 'sqft',
    'lot_size', 'year_built', 'price', 'sold_date', 'sale_type', 'property_type', 'mls_id', 'url',
    'data_source', 'sale_confidence', 'original_status', 'route_active', 'status',
    'next_eligible_date', 'raw_metadata', 'recovery_limited', 'created_date', 'updated_date',
];

function projectRouteProperty(property, fieldsMode) {
    if (fieldsMode !== 'map' || !property || typeof property !== 'object') return property;
    const slim = {};
    for (const field of MAP_PROPERTY_FIELDS) {
        if (property[field] !== undefined && property[field] !== null) {
            slim[field] = property[field];
        }
    }
    return slim;
}

class HttpError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

function asArray(value) {
    return Array.isArray(value) ? value : (value?.items || []);
}

function normalized(value) {
    return String(value || '').trim().toLowerCase();
}

function isTransientDataRead(error) {
    const status = Number(error?.status || error?.response?.status || 0);
    return status === 408 || status === 429 || status >= 500;
}

async function retryDataRead(read) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await read();
        } catch (error) {
            if (!isTransientDataRead(error) || attempt >= 3) throw error;
            const headers = error?.response?.headers || error?.originalError?.response?.headers;
            const retryAfter = Number(headers?.get?.('retry-after') ?? headers?.['retry-after']);
            // Let the browser honor long cooldowns instead of retrying inside
            // the same rate-limit window or holding a function past its deadline.
            if (retryAfter > 5) throw error;
            const delay = Number.isFinite(retryAfter) && retryAfter > 0
                ? retryAfter * 1000
                : 400 * 2 ** attempt + Math.floor(Math.random() * 200);
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
}

function normalizedHashes(value) {
    return (Array.isArray(value) ? value : [])
        .map(hash => String(hash || '').trim())
        .filter(Boolean);
}

function hasExactHashManifest(route, requestedHashes) {
    const routeHashes = normalizedHashes(route?.property_hashes);
    if (routeHashes.length !== requestedHashes.length) return false;

    const requestedCounts = new Map();
    requestedHashes.forEach(hash => requestedCounts.set(hash, (requestedCounts.get(hash) || 0) + 1));
    for (const hash of routeHashes) {
        const remaining = requestedCounts.get(hash) || 0;
        if (remaining === 0) return false;
        requestedCounts.set(hash, remaining - 1);
    }
    return true;
}

function isLegacyCanonicalRecoveryRoute(route) {
    const createdAt = Date.parse(String(route?.created_date || ''));
    return Number.isFinite(createdAt) && createdAt <= LEGACY_CANONICAL_RECOVERY_CUTOFF;
}

function hasFrozenLegacyManifest(route) {
    if (!isLegacyCanonicalRecoveryRoute(route)) return false;
    const updatedAt = Date.parse(String(route?.updated_date || route?.created_date || ''));
    return Number.isFinite(updatedAt) && updatedAt <= LEGACY_CANONICAL_RECOVERY_CUTOFF;
}

function pinSafeCanonicalProperty(property) {
    return {
        id: property.id,
        address_hash: property.address_hash,
        legacy_hash: property.legacy_hash,
        full_address: property.full_address,
        house_number: property.house_number,
        street_name: property.street_name,
        city: property.city,
        state: property.state,
        zip_code: property.zip_code,
        lat: property.lat,
        lng: property.lng,
        h3_index: property.h3_index,
        original_status: property.original_status,
        created_at: property.created_at,
        updated_at: property.updated_at,
        recovery_limited: true
    };
}

function hasCoordinates(property) {
    if (
        property?.lat === null
        || property?.lat === undefined
        || property?.lat === ''
        || property?.lng === null
        || property?.lng === undefined
        || property?.lng === ''
    ) {
        return false;
    }
    const latitude = Number(property?.lat);
    const longitude = Number(property?.lng);
    return Number.isFinite(latitude)
        && latitude >= -90
        && latitude <= 90
        && Number.isFinite(longitude)
        && longitude >= -180
        && longitude <= 180
        && !(Math.abs(latitude) < 0.0001 && Math.abs(longitude) < 0.0001);
}

function chooseExactVisibleRoute(rows, hashes, requestedOwner = '') {
    const exactRoutes = rows.filter(route => hasExactHashManifest(route, hashes));
    if (exactRoutes.length === 0) return null;

    const frozenLegacyRoutes = exactRoutes.filter(hasFrozenLegacyManifest);
    const legacyRoutes = exactRoutes.filter(isLegacyCanonicalRecoveryRoute);
    const candidates = frozenLegacyRoutes.length > 0
        ? frozenLegacyRoutes
        : (legacyRoutes.length > 0 ? legacyRoutes : exactRoutes);
    const ownerEmail = normalized(requestedOwner);
    return candidates.find(route => (
        ownerEmail && normalized(route?.created_by) === ownerEmail
    )) || candidates[0];
}

async function findExactVisibleRoute(entity, query, hashes, requestedOwner = '') {
    const rows = asArray(await retryDataRead(() => entity.filter(query, '-updated_date', 5000)));
    return chooseExactVisibleRoute(rows, hashes, requestedOwner);
}

async function findLegacyVisibleRoute(base44, user, requestedOwner, hashes) {
    const routes = base44.entities.SavedRoute;

    // Keep the indexed array query as a fast path, but never assume an empty
    // result means there is no route. Older Base44 runtimes can silently ignore
    // or return no rows for $all instead of throwing.
    if (requestedOwner) {
        try {
            const fastRows = asArray(await retryDataRead(() => routes.filter({
                created_by: requestedOwner,
                property_hashes: { $all: [...new Set(hashes)] }
            }, '-updated_date', 100)));
            const exact = chooseExactVisibleRoute(fastRows, hashes, requestedOwner);
            if (exact) return exact;
        } catch (error) {
            if (isTransientDataRead(error)) throw error;
            // Continue into RLS-scoped exact-manifest scans below.
        }
    }

    const scopedQueries = [];
    const seenQueries = new Set();
    const rememberQuery = (query) => {
        const key = JSON.stringify(query);
        if (seenQueries.has(key)) return;
        seenQueries.add(key);
        scopedQueries.push(query);
    };

    if (user?.id) rememberQuery({ manager_id: String(user.id) });
    const teamManagerId = user?.data?.team_manager_id || user?.team_manager_id;
    if (teamManagerId) {
        rememberQuery({ manager_id: String(teamManagerId) });
    }
    if (requestedOwner) rememberQuery({ created_by: requestedOwner });

    for (const query of scopedQueries) {
        try {
            const fastRows = asArray(await retryDataRead(() => routes.filter({
                ...query,
                property_hashes: { $all: [...new Set(hashes)] }
            }, '-updated_date', 100)));
            const fastExact = chooseExactVisibleRoute(
                fastRows,
                hashes,
                requestedOwner
            );
            if (fastExact) return fastExact;
        } catch (error) {
            if (isTransientDataRead(error)) throw error;
            // Continue to the bounded exact-manifest scan for runtimes without
            // reliable array-operator support.
        }
        try {
            const exact = await findExactVisibleRoute(
                routes,
                query,
                hashes,
                requestedOwner
            );
            if (exact) return exact;
        } catch (error) {
            if (isTransientDataRead(error)) throw error;
            // A narrower legacy index may not exist. Continue with the other
            // tenant-scoped queries; never fall back to an unbounded scan.
        }
    }
    return null;
}

async function resolveRouteTenantEmail(base44, user, route, requestedOwner) {
    const userEmail = String(user?.email || '').trim();
    const userId = String(user?.id || '').trim();
    const teamManagerId = String(
        user?.data?.team_manager_id || user?.team_manager_id || ''
    ).trim();
    const managerId = String(route?.manager_id || '').trim();

    // manager_id is the SavedRoute tenant key. created_by is audit metadata
    // and may name a rep, importer, old email, or service account.
    if (
        managerId
        && userEmail
        && (managerId === userId || normalized(managerId) === normalized(userEmail))
    ) {
        return { email: userEmail, repairEmail: userEmail };
    }

    if (managerId && managerId === teamManagerId) {
        const managerEntity = base44.asServiceRole?.entities?.User;
        const manager = managerEntity?.get
            ? await retryDataRead(() => managerEntity.get(managerId)).catch(error => {
                if (isTransientDataRead(error)) throw error;
                return null;
            })
            : null;
        if (manager?.email) {
            const managerEmail = String(manager.email).trim();
            return { email: managerEmail, repairEmail: managerEmail };
        }
    }

    const creatorEmail = String(route?.created_by || '').trim();
    if (creatorEmail) {
        return {
            email: creatorEmail,
            repairEmail: normalized(creatorEmail) === normalized(userEmail)
                ? userEmail
                : null
        };
    }

    if (requestedOwner && normalized(requestedOwner) === normalized(userEmail)) {
        return { email: userEmail, repairEmail: null };
    }
    return { email: userEmail, repairEmail: null };
}

// A Precision pull links its homes to the workspace of whoever ran it. Since
// rep-built Precision routes are saved in the team workspace (#236), the
// route's tenant is the manager while its homes stay linked to the rep, so the
// manager and every other teammate searched the wrong workspace and the map
// reported "1 route could not load all homes". The pull's owner is searched
// too, but only when the route is caller-visible and the pull belongs to the
// manager or to someone with a membership row on that same team. Editable route
// metadata names the pull; it never grants another team's workspace.
async function routePrecisionPullerEmail(base44, route) {
    const jobId = String(route?.metadata?.precision_area?.job_id || '').trim();
    const managerId = String(route?.manager_id || '').trim();
    const service = base44.asServiceRole?.entities;
    if (!jobId || !managerId || !service?.FetchJob?.get) return null;
    const job = await retryDataRead(() => service.FetchJob.get(jobId)).catch(error => {
        if (isTransientDataRead(error)) throw error;
        return null;
    });
    const pullerId = String(job?.precision_usage_user_id || '').trim();
    const pullerEmail = String(job?.user_email || '').trim();
    if (!pullerId || !pullerEmail) return null;
    if (pullerId === managerId) return pullerEmail;
    if (!service.TeamMember?.filter) return null;
    // Any status: a rep who later left the team still pulled these homes for it.
    const members = asArray(await retryDataRead(() => service.TeamMember.filter(
        { manager_id: managerId, user_id: pullerId }, '-created_date', 20
    )).catch(error => {
        if (isTransientDataRead(error)) throw error;
        return [];
    }));
    return members.some(member => String(member?.manager_id || '') === managerId
        && String(member?.user_id || '') === pullerId
        && normalized(member?.email) === normalized(pullerEmail))
        ? pullerEmail
        : null;
}

// Editable route metadata cannot grant access to another workspace's imports.
function verifiedImportManagerId(user, route) {
    const managerId = String(route?.manager_id || '').trim();
    if (!managerId) return null;
    const teamManagerId = String(user?.data?.team_manager_id || user?.team_manager_id || '').trim();
    return managerId === String(user?.id || '') || managerId === teamManagerId || normalized(user?.role) === 'admin'
        ? managerId : null;
}

// Team records the server creates and tags with the verified workspace: CSV and
// Redfin imports, and leads a rep adds by address (createLeadFromAddress, source
// "manual"). addStopToRoute puts those leads on routes, so they must load here
// for the rep, the manager and the rest of the team, or the route reports
// "could not load all homes". Keep addStopToRoute's list in step with this one.
const WORKSPACE_SERVICE_SOURCES = ['csv_import', 'redfin_csv', 'manual'];

function isWorkspaceServiceImport(property, managerId) {
    return !!managerId && property?.manager_id === managerId
        && /^service\+[^@\s]+@no-reply\.base44\.com$/i.test(String(property?.created_by || ''))
        && WORKSPACE_SERVICE_SOURCES.includes(property?.data_source);
}

async function filterMasterProperties(entity, field, hashes, managerId = null) {
    const collected = [];
    const seen = new Set();
    const tenantFilter = managerId ? { manager_id: managerId } : {};
    const collect = (result) => {
        for (const property of asArray(result)) {
            const id = String(property?.id || `${property?.address_hash || ''}:${property?.legacy_hash || ''}`);
            if (!id || seen.has(id)) continue;
            seen.add(id);
            collected.push(property);
        }
    };

    try {
        const result = await retryDataRead(() => entity.filter({ [field]: { $in: hashes }, ...tenantFilter }, '-created_date', hashes.length));
        collect(result);
    } catch (error) {
        if (isTransientDataRead(error)) throw error;
        // Retry below for older runtimes without explicit array operators.
    }
    if (hashes.every(hash => collected.some(property => String(property[field] || '') === hash))) return collected;
    try {
        const result = await retryDataRead(() => entity.filter({ [field]: hashes, ...tenantFilter }, '-created_date', hashes.length));
        collect(result);
    } catch (error) {
        if (isTransientDataRead(error)) throw error;
        // The caller will continue with the other canonical source.
    }
    return collected;
}

async function loadWorkspaceServiceImports(base44, user, route, hashes) {
    const managerId = verifiedImportManagerId(user, route);
    if (!managerId) return new Map();
    // Metadata is only a lookup hint; manager ownership and each property's
    // service creator/source are still verified below. Precision routes should
    // go straight to Neon instead of scanning Base44 for every provider hash.
    const metadata = route?.metadata || {};
    const importHint = ['csv_import', 'redfin_csv'].includes(metadata.source)
        || (Array.isArray(metadata.imports) && metadata.imports.length > 0)
        || hashes.some(hash => hash.startsWith('import_'));
    if (!importHint) return new Map();

    const byHash = new Map();
    // Imported doors live in Base44, not necessarily in Neon. Read the verified
    // team's copy first, without issuing eight overlapping lookups per batch.
    for (let offset = 0; offset < hashes.length; offset += 500) {
        const slice = hashes.slice(offset, offset + 500);
        const primary = await filterMasterProperties(base44.asServiceRole.entities.MasterProperty, 'address_hash', slice, managerId);
        const addProperties = (properties) => {
            for (const property of properties) {
                if (!hasCoordinates(property) || !isWorkspaceServiceImport(property, managerId)) continue;
                for (const hash of [property.address_hash, property.legacy_hash].map(String)) {
                    if (slice.includes(hash) && !byHash.has(hash)) byHash.set(hash, property);
                }
            }
        };
        addProperties(primary);
        const missing = slice.filter(hash => !byHash.has(hash));
        if (missing.length) {
            addProperties(await filterMasterProperties(base44.asServiceRole.entities.MasterProperty, 'legacy_hash', missing, managerId));
        }
    }
    return byHash;
}

async function queryWorkspaceNeonProperties(sql, workspaceEmail, hashes, limit) {
    return sql`
        SELECT DISTINCT ON (p.id)
            p.id,
            p.address_hash,
            p.legacy_hash,
            p.full_address,
            p.house_number,
            p.street_name,
            p.city,
            p.state,
            p.zip_code,
            p.lat,
            p.lng,
            p.h3_index,
            p.owner_full_name,
            NULLIF(to_jsonb(p) ->> 'owner_occupied', '')::BOOLEAN AS owner_occupied,
            NULLIF(to_jsonb(p) ->> 'corporate_owned', '')::BOOLEAN AS corporate_owned,
            NULLIF(to_jsonb(p) ->> 'investor_owned', '')::BOOLEAN AS investor_owned,
            p.beds,
            p.baths,
            p.sqft,
            p.lot_size,
            p.year_built,
            p.price,
            p.sold_date,
            p.sale_type,
            p.property_type,
            p.mls_id,
            p.url,
            p.data_source,
            p.sale_confidence,
            p.original_status,
            wp.route_active,
            wp.status,
            wp.assigned_route_id,
            p.created_at,
            p.updated_at
        FROM workspace_properties wp
        JOIN properties p ON p.id = wp.property_id
        WHERE wp.user_email = ${workspaceEmail}
          AND p.lat IS NOT NULL
          AND p.lng IS NOT NULL
          AND (p.address_hash = ANY(${hashes}) OR p.legacy_hash = ANY(${hashes}))
        ORDER BY p.id, wp.updated_at DESC
        LIMIT ${limit}
    `;
}

function normalizeNeonRow(row) {
    return {
        ...row,
        id: String(row.id),
        address_hash: row.address_hash || String(row.id),
        created_date: row.created_at,
        updated_date: row.updated_at,
    };
}

async function loadImportedRouteCollection(base44, user, routeIds, fieldsMode = null) {
    if (!Array.isArray(routeIds) || !routeIds.length || routeIds.length > 40
        || routeIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 256)) {
        throw new HttpError(400, 'invalid_route_collection', 'Select between 1 and 40 saved routes.');
    }
    const ids = [...new Set(routeIds.map(id => id.trim()))];
    // Resolve manifests through caller RLS, never service-role route reads or
    // a client-supplied manager id. Reps can only request their visible routes.
    const visible = asArray(await retryDataRead(() => base44.entities.SavedRoute.filter({
        id: { $in: ids }
    }, '-created_date', ids.length, 0, ROUTE_HYDRATION_FIELDS)));
    const byId = new Map(visible.filter(route => ids.includes(route.id)).map(route => [route.id, route]));
    const hidden = ids.filter(id => !byId.has(id));
    if (hidden.length) {
        // Entity rules show a Team Lead only their own routes. A verified Team
        // Lead may load the rest of their manager's workspace, and nothing else.
        const teamLead = await resolveTeamLeadAccess(base44.asServiceRole, user);
        if (teamLead) {
            const managerId = String(teamLead.managerId);
            const teamRoutes = asArray(await retryDataRead(() => base44.asServiceRole.entities.SavedRoute.filter({
                id: { $in: hidden }, manager_id: managerId
            }, '-created_date', hidden.length, 0, ROUTE_HYDRATION_FIELDS)));
            for (const route of teamRoutes) {
                if (hidden.includes(route?.id) && String(route.manager_id || '') === managerId) byId.set(route.id, route);
            }
        }
    }
    if (ids.some(id => !byId.has(id))) {
        throw new HttpError(403, 'route_access_denied', 'One of these routes is not visible to the authenticated account.');
    }
    const routes = ids.map(id => byId.get(id));
    const groups = new Map();
    const allHashes = new Set();
    for (const route of routes) {
        const managerId = verifiedImportManagerId(user, route);
        if (!managerId) throw new HttpError(403, 'workspace_access_denied', 'The route workspace could not be verified.');
        const hashes = normalizedHashes(route.property_hashes);
        if (hashes.some(hash => hash.length > 256)) throw new HttpError(400, 'invalid_property_lookup', 'Invalid route property hash.');
        hashes.forEach(hash => allHashes.add(hash));
        const routeMetadata = route?.metadata || {};
        const routeHasImportHint = ['csv_import', 'redfin_csv'].includes(routeMetadata.source)
            || (Array.isArray(routeMetadata.imports) && routeMetadata.imports.length > 0)
            || hashes.some(hash => hash.startsWith('import_'));
        if (!groups.has(managerId)) groups.set(managerId, { route, hasImportHint: false, hashes: new Set() });
        const group = groups.get(managerId);
        if (routeHasImportHint) {
            group.hasImportHint = true;
            group.route = route;
        }
        hashes.forEach(hash => group.hashes.add(hash));
    }
    if (allHashes.size > 5000) throw new HttpError(400, 'invalid_property_lookup', 'A route collection accepts at most 5,000 homes.');
    const propertiesByManager = new Map();
    for (const [managerId, group] of groups) {
        propertiesByManager.set(
            managerId,
            group.hasImportHint
                ? await loadWorkspaceServiceImports(base44, user, group.route, [...group.hashes])
                : new Map()
        );
    }

    // If every route was satisfied by Base44 workspace imports, return without
    // touching Neon. Otherwise hydrate remaining Precision/Neon hashes in one
    // batched Neon query per unique authorized workspace email.
    const unresolvedRoutes = routes.filter(route => (
        normalizedHashes(route.property_hashes).some(hash => !propertiesByManager.get(route.manager_id)?.has(hash))
    ));
    const neonByRouteId = new Map();
    if (unresolvedRoutes.length > 0) {
        const databaseUrl = Deno.env.get('DATABASE_URL');
        if (databaseUrl) {
            const sql = neon(databaseUrl);
            const tenantCache = new Map();
            const resolveTenantCached = async (route) => {
                const key = `${route.manager_id || ''}:${route.created_by || ''}`;
                if (!tenantCache.has(key)) {
                    tenantCache.set(key, await resolveRouteTenantEmail(base44, user, route, ''));
                }
                return tenantCache.get(key);
            };
            const hashesByWorkspace = new Map();
            const routeWorkspaceEmails = new Map();
            for (const route of unresolvedRoutes) {
                const tenant = await resolveTenantCached(route);
                const emails = [...new Set([tenant.email, route.created_by, user.email]
                    .map(value => String(value || '').trim()).filter(Boolean))];
                routeWorkspaceEmails.set(route.id, emails);
                const imported = propertiesByManager.get(route.manager_id);
                const missing = normalizedHashes(route.property_hashes).filter(hash => !imported?.has(hash));
                const primaryEmail = emails[0];
                if (primaryEmail && missing.length) {
                    if (!hashesByWorkspace.has(primaryEmail)) hashesByWorkspace.set(primaryEmail, new Set());
                    missing.forEach(hash => hashesByWorkspace.get(primaryEmail).add(hash));
                }
            }
            const workspaceHashMap = new Map();
            const queryIntoWorkspace = async (workspaceEmail, targetHashes) => {
                if (!workspaceEmail || !targetHashes.length) return;
                try {
                    const workspaceRows = await queryWorkspaceNeonProperties(
                        sql, workspaceEmail, targetHashes, Math.min(5000, targetHashes.length)
                    );
                    if (!workspaceHashMap.has(workspaceEmail)) workspaceHashMap.set(workspaceEmail, new Map());
                    const map = workspaceHashMap.get(workspaceEmail);
                    for (const row of workspaceRows) {
                        const property = normalizeNeonRow(row);
                        map.set(property.address_hash, property);
                        if (property.legacy_hash) map.set(property.legacy_hash, property);
                    }
                } catch (error) {
                    console.warn('Bulk workspace route hydration unavailable:', error.message);
                }
            };
            for (const [workspaceEmail, hashSet] of hashesByWorkspace) {
                await queryIntoWorkspace(workspaceEmail, [...hashSet]);
            }
            // Secondary workspace emails and Precision puller emails only for
            // hashes still uncovered after the primary workspace pass.
            const pullerCache = new Map();
            const secondaryByWorkspace = new Map();
            for (const route of unresolvedRoutes) {
                const imported = propertiesByManager.get(route.manager_id);
                const emails = routeWorkspaceEmails.get(route.id) || [];
                const primaryMap = workspaceHashMap.get(emails[0]);
                const stillMissing = normalizedHashes(route.property_hashes).filter(hash => (
                    !imported?.has(hash) && !primaryMap?.has(hash)
                ));
                if (!stillMissing.length) continue;
                const extraEmails = emails.slice(1);
                const jobId = String(route?.metadata?.precision_area?.job_id || '').trim();
                if (jobId) {
                    const pullerKey = `${route.manager_id || ''}:${jobId}`;
                    if (!pullerCache.has(pullerKey)) {
                        pullerCache.set(pullerKey, await routePrecisionPullerEmail(base44, route));
                    }
                    const pullerEmail = pullerCache.get(pullerKey);
                    if (pullerEmail && !emails.includes(pullerEmail)) extraEmails.push(pullerEmail);
                }
                routeWorkspaceEmails.set(route.id, [...emails, ...extraEmails]);
                for (const email of extraEmails) {
                    if (!secondaryByWorkspace.has(email)) secondaryByWorkspace.set(email, new Set());
                    stillMissing.forEach(hash => secondaryByWorkspace.get(email).add(hash));
                }
            }
            for (const [workspaceEmail, hashSet] of secondaryByWorkspace) {
                await queryIntoWorkspace(workspaceEmail, [...hashSet]);
            }
            for (const route of unresolvedRoutes) {
                const combined = new Map();
                for (const email of routeWorkspaceEmails.get(route.id) || []) {
                    const map = workspaceHashMap.get(email);
                    if (!map) continue;
                    for (const hash of normalizedHashes(route.property_hashes)) {
                        if (!combined.has(hash) && map.has(hash)) combined.set(hash, map.get(hash));
                    }
                }
                neonByRouteId.set(route.id, combined);
            }
        }
    }

    return {
        success: true,
        hydration_version: ROUTE_HYDRATION_VERSION,
        routes: routes.map(route => ({
            id: route.id,
            properties: normalizedHashes(route.property_hashes)
                .map(hash => propertiesByManager.get(route.manager_id)?.get(hash) || neonByRouteId.get(route.id)?.get(hash))
                .filter(Boolean)
                .map(property => projectRouteProperty(property, fieldsMode))
        }))
    };
}

async function loadVisibleInteractionOwners(base44, hashes) {
    const requestedHashes = new Set(hashes);
    const ownersByHash = new Map();
    let visibleLogs;
    try {
        visibleLogs = asArray(await base44.entities.InteractionLog.filter({
            address_hash: hashes
        }, '-created_date', Math.min(5000, Math.max(hashes.length * 5, 100))));
    } catch (error) {
        // Route/workspace hydration must remain available during an independent
        // interaction-log outage. No interaction-based authority is granted.
        console.warn('Interaction route hydration unavailable:', error.message);
        return ownersByHash;
    }
    for (const log of visibleLogs) {
        const hash = String(log?.address_hash || '');
        const ownerEmail = normalized(log?.created_by);
        if (!requestedHashes.has(hash) || !ownerEmail) continue;
        if (!ownersByHash.has(hash)) ownersByHash.set(hash, new Set());
        ownersByHash.get(hash).add(ownerEmail);
    }
    return ownersByHash;
}

Deno.serve(async (req) => {
    try {
        const base44 = createClientFromRequest(req);
        const user = await base44.auth.me();
        if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

        const body = await req.json().catch(() => ({}));
        const fieldsMode = body.fields === 'map' ? 'map' : null;
        if (Object.prototype.hasOwnProperty.call(body, 'route_ids')) {
            return Response.json(await loadImportedRouteCollection(base44, user, body.route_ids, fieldsMode));
        }
        const hashes = Array.isArray(body.address_hashes)
            ? body.address_hashes.map(String).map(h => h.trim()).filter(Boolean)
            : [];
        if (hashes.length > 5000 || hashes.some(hash => hash.length > 256)) {
            throw new HttpError(400, 'invalid_property_lookup', 'Property lookup accepts at most 5,000 valid address hashes.');
        }

        if (hashes.length === 0) {
            return Response.json({ success: true, count: 0, properties: [] });
        }

        let targetEmail = String(user.email || '').trim();
        const limit = Math.min(Math.max(Number(body.limit || hashes.length), 1), 5000);
        const routeId = body.route_id ? String(body.route_id).trim() : null;
        let authorizedRoute = null;
        let repairEmail = null;
        let interactionOwnersByHash = new Map();
        if (!routeId && !body.user_email) {
            // Appointments/callbacks intentionally carry no route identity.
            // Load their caller-visible owners before workspace hydration; exact
            // route discovery below remains independent authorization.
            interactionOwnersByHash = await loadVisibleInteractionOwners(base44, hashes);
            const missingProofHashes = hashes.filter(hash => (
                !interactionOwnersByHash.has(hash)
            ));
            if (
                interactionOwnersByHash.size > 0
                && missingProofHashes.length > 0
            ) {
                const additionalOwners = await loadVisibleInteractionOwners(
                    base44,
                    missingProofHashes
                );
                for (const [hash, owners] of additionalOwners) {
                    if (!interactionOwnersByHash.has(hash)) {
                        interactionOwnersByHash.set(hash, new Set());
                    }
                    owners.forEach(owner => interactionOwnersByHash.get(hash).add(owner));
                }
            }
        }
        if (routeId) {
            authorizedRoute = await retryDataRead(() => base44.entities.SavedRoute.get(routeId)).catch(error => {
                if (isTransientDataRead(error)) throw error;
                return null;
            });
            if (!authorizedRoute) {
                // A verified Team Lead may load any route in their manager's
                // workspace; entity rules only show them their own routes.
                const teamLead = await resolveTeamLeadAccess(base44.asServiceRole, user);
                if (teamLead) {
                    const teamRoute = await retryDataRead(() => base44.asServiceRole.entities.SavedRoute.get(routeId)).catch(error => {
                        if (isTransientDataRead(error)) throw error;
                        return null;
                    });
                    if (teamRoute && String(teamRoute.manager_id || '') === String(teamLead.managerId)) authorizedRoute = teamRoute;
                }
            }
            if (!authorizedRoute) {
                throw new HttpError(403, 'route_access_denied', 'This route is not visible to the authenticated account.');
            }
            const routeHashes = new Set(normalizedHashes(authorizedRoute.property_hashes));
            if (hashes.some(hash => !routeHashes.has(hash))) {
                throw new HttpError(403, 'route_hash_mismatch', 'The request contains a property that is not on this route.');
            }
            const tenant = await resolveRouteTenantEmail(
                base44,
                user,
                authorizedRoute,
                body.user_email
            );
            targetEmail = tenant.email;
            repairEmail = tenant.repairEmail;
        } else {
            // Compatibility for web/native clients released before route_id was
            // added to this request. RLS still limits the search to routes that
            // this caller may see, and the entire ordered manifest must match;
            // a partial or arbitrary hash request is never promoted to a route.
            // Manager-scoped discovery also covers old rep clients whose
            // service-created route has no created_by email to send.
            const requestedOwner = String(body.user_email || '').trim();
            authorizedRoute = await findLegacyVisibleRoute(
                base44,
                user,
                requestedOwner,
                hashes
            );
            if (authorizedRoute) {
                const tenant = await resolveRouteTenantEmail(
                    base44,
                    user,
                    authorizedRoute,
                    requestedOwner
                );
                targetEmail = tenant.email;
                repairEmail = tenant.repairEmail;
            } else if (normalized(user.role) === 'admin' && requestedOwner) {
                targetEmail = requestedOwner;
            }
        }
        if (!targetEmail) {
            throw new HttpError(403, 'workspace_owner_missing', 'No verifiable workspace owner is available for this lookup.');
        }

        const importedByHash = await loadWorkspaceServiceImports(base44, user, authorizedRoute, hashes);
        if (hashes.every(hash => importedByHash.has(hash))) {
            return Response.json({
                success: true,
                hydration_version: ROUTE_HYDRATION_VERSION,
                user_email: targetEmail,
                requested_count: hashes.length,
                count: hashes.length,
                properties: hashes.map(hash => projectRouteProperty(importedByHash.get(hash), fieldsMode))
            });
        }

        const databaseUrl = Deno.env.get('DATABASE_URL');
        if (!databaseUrl) return Response.json({ error: 'DATABASE_URL is not configured' }, { status: 500 });
        const sql = neon(databaseUrl);

        const interactionWorkspaceEmails = [];
        for (const owners of interactionOwnersByHash.values()) {
            interactionWorkspaceEmails.push(...owners);
        }
        const primaryWorkspaceEmails = [...new Set([
            targetEmail,
            authorizedRoute?.created_by,
            user.email,
            ...interactionWorkspaceEmails
        ].map(value => String(value || '').trim()).filter(Boolean))];
        const rowsById = new Map();
        const coveredHashes = new Set();
        const collectWorkspaceRows = async (workspaceEmail) => {
            const workspaceRows = await queryWorkspaceNeonProperties(sql, workspaceEmail, hashes, limit);
            for (const row of workspaceRows) {
                rowsById.set(String(row.id), row);
                if (row.address_hash) coveredHashes.add(String(row.address_hash));
                if (row.legacy_hash) coveredHashes.add(String(row.legacy_hash));
            }
        };
        let workspaceAvailable = true;
        for (const workspaceEmail of primaryWorkspaceEmails) {
            try {
                await collectWorkspaceRows(workspaceEmail);
                if (hashes.every(hash => coveredHashes.has(hash))) break;
            } catch (error) {
                // A missing or lagging workspace link table must not prevent a
                // caller-visible historical route from using its recovery copies.
                console.warn('Workspace route hydration unavailable:', error.message);
                workspaceAvailable = false;
                break;
            }
        }
        // Only check FetchJob + TeamMember when the primary workspace did not
        // already satisfy every hash on the route (e.g. rep-pulled Precision
        // routes saved into the team workspace).
        if (workspaceAvailable && authorizedRoute && hashes.some(hash => !coveredHashes.has(hash))) {
            const precisionPullerEmail = await routePrecisionPullerEmail(base44, authorizedRoute);
            if (precisionPullerEmail && !primaryWorkspaceEmails.includes(precisionPullerEmail)) {
                try {
                    await collectWorkspaceRows(precisionPullerEmail);
                } catch (error) {
                    console.warn('Workspace route hydration unavailable:', error.message);
                }
            }
        }
        const rows = [...rowsById.values()];

        const byHash = new Map(importedByHash);
        rows.forEach(row => {
            const property = {
                ...row,
                id: String(row.id),
                address_hash: row.address_hash || String(row.id),
                created_date: row.created_at,
                updated_date: row.updated_at
            };
            byHash.set(property.address_hash, property);
            if (property.legacy_hash) byHash.set(property.legacy_hash, property);
        });

        const missingWorkspaceHashes = hashes.filter(hash => !byHash.has(hash));
        const allowedOwnersByHash = new Map();
        if (authorizedRoute) {
            const ownerEmails = [
                targetEmail,
                authorizedRoute.created_by,
                user.email
            ].map(normalized).filter(Boolean);
            missingWorkspaceHashes.forEach(hash => (
                allowedOwnersByHash.set(hash, new Set(ownerEmails))
            ));
        }
        const hashesMissingInteractionProof = missingWorkspaceHashes.filter(hash => (
            !interactionOwnersByHash.has(hash)
        ));
        if (hashesMissingInteractionProof.length > 0 && !authorizedRoute) {
            // Compatibility clients that supply an owner hint can still be
            // callback lookups when no exact visible route exists. Query only
            // proof gaps so a skewed capped first page cannot hide a callback.
            const additionalOwners = await loadVisibleInteractionOwners(
                base44,
                hashesMissingInteractionProof
            );
            for (const [hash, owners] of additionalOwners) {
                if (!interactionOwnersByHash.has(hash)) {
                    interactionOwnersByHash.set(hash, new Set());
                }
                owners.forEach(owner => interactionOwnersByHash.get(hash).add(owner));
            }
        }
        const missingWorkspaceHashSet = new Set(missingWorkspaceHashes);
        for (const [hash, owners] of interactionOwnersByHash) {
            if (!missingWorkspaceHashSet.has(hash)) continue;
            if (!allowedOwnersByHash.has(hash)) allowedOwnersByHash.set(hash, new Set());
            owners.forEach(owner => allowedOwnersByHash.get(hash).add(owner));
        }

        // Historical routes can outlive their workspace_properties link. Only
        // hashes on an exact caller-visible route created before the hardened
        // link contract may use the global canonical recovery copy. Interaction
        // hashes are client-selectable and therefore never grant canonical
        // access; they remain useful only for scoped workspace and creator-owned
        // Base44 recovery below.
        const routeMayRecoverCanonical = authorizedRoute && isLegacyCanonicalRecoveryRoute(authorizedRoute);
        const canonicalAuthorizedHashes = missingWorkspaceHashes.filter(hash =>
            routeMayRecoverCanonical && allowedOwnersByHash.has(hash)
        );
        if (canonicalAuthorizedHashes.length > 0) {
            let routeRows = [];
            try {
                routeRows = await sql`
                    SELECT
                        p.id,
                        p.address_hash,
                        p.legacy_hash,
                        p.full_address,
                        p.house_number,
                        p.street_name,
                        p.city,
                        p.state,
                        p.zip_code,
                        p.lat,
                        p.lng,
                        p.h3_index,
                        p.owner_full_name,
                        NULLIF(to_jsonb(p) ->> 'owner_occupied', '')::BOOLEAN AS owner_occupied,
                        NULLIF(to_jsonb(p) ->> 'corporate_owned', '')::BOOLEAN AS corporate_owned,
                        NULLIF(to_jsonb(p) ->> 'investor_owned', '')::BOOLEAN AS investor_owned,
                        p.beds,
                        p.baths,
                        p.sqft,
                        p.lot_size,
                        p.year_built,
                        p.price,
                        p.sold_date,
                        p.sale_type,
                        p.property_type,
                        p.mls_id,
                        p.url,
                        p.data_source,
                        p.sale_confidence,
                        p.original_status,
                        p.created_at,
                        p.updated_at
                    FROM properties p
                    WHERE p.lat IS NOT NULL
                      AND p.lng IS NOT NULL
                      AND (p.address_hash = ANY(${canonicalAuthorizedHashes}) OR p.legacy_hash = ANY(${canonicalAuthorizedHashes}))
                    LIMIT ${Math.min(limit, canonicalAuthorizedHashes.length)}
                `;
            } catch (error) {
                // Base44 MasterProperty remains a tenant-checked recovery copy
                // when the canonical Neon schema is unavailable or mid-migration.
                console.warn('Canonical route hydration unavailable:', error.message);
            }

            for (const row of routeRows) {
                const recoveredRow = authorizedRoute && !hasFrozenLegacyManifest(authorizedRoute)
                    ? pinSafeCanonicalProperty(row)
                    : row;
                const property = {
                    ...recoveredRow,
                    id: String(recoveredRow.id),
                    address_hash: recoveredRow.address_hash || String(recoveredRow.id),
                    created_date: recoveredRow.created_at,
                    updated_date: recoveredRow.updated_at
                };
                if (property.address_hash) byHash.set(property.address_hash, property);
                if (property.legacy_hash) byHash.set(property.legacy_hash, property);
            }

            // Read-repair the missing tenant links after successful legacy
            // recovery. This is additive and preserves any existing status.
            if (
                hasFrozenLegacyManifest(authorizedRoute)
                && routeRows.length > 0
                && repairEmail
            ) {
                await sql`
                    INSERT INTO workspace_properties (
                        property_id,
                        user_email,
                        route_active,
                        status,
                        assigned_route_id,
                        updated_at
                    )
                    SELECT
                        p.id,
                        ${repairEmail},
                        TRUE,
                        COALESCE(p.original_status, 'ELIGIBLE'),
                        ${String(authorizedRoute.id)},
                        NOW()
                    FROM properties p
                    WHERE p.address_hash = ANY(${canonicalAuthorizedHashes})
                       OR p.legacy_hash = ANY(${canonicalAuthorizedHashes})
                    ON CONFLICT (property_id, user_email) DO NOTHING
                `.catch(error => console.warn('Legacy route link read-repair skipped:', error.message));
            }
        }

        // CSV-imported properties may exist only in Base44. Their fallback is
        // allowed only when a caller-visible route or interaction proves both
        // the requested hash and the original creator/workspace owner.
        const importManagerId = verifiedImportManagerId(user, authorizedRoute);
        const missingHashes = hashes.filter(hash => !byHash.has(hash));
        if (missingHashes.length > 0) {
            const authorizedHashes = missingHashes.filter(hash => allowedOwnersByHash.has(hash));
            const BATCH = 100;
            for (let i = 0; i < authorizedHashes.length; i += BATCH) {
                const slice = authorizedHashes.slice(i, i + BATCH);
                const [primaryResult, legacyResult, scopedPrimaryResult, scopedLegacyResult] = await Promise.all([
                    filterMasterProperties(
                        base44.asServiceRole.entities.MasterProperty,
                        'address_hash',
                        slice
                    ),
                    filterMasterProperties(
                        base44.asServiceRole.entities.MasterProperty,
                        'legacy_hash',
                        slice
                    ),
                    importManagerId ? filterMasterProperties(base44.asServiceRole.entities.MasterProperty, 'address_hash', slice, importManagerId) : [],
                    importManagerId ? filterMasterProperties(base44.asServiceRole.entities.MasterProperty, 'legacy_hash', slice, importManagerId) : [],
                ]);
                for (const property of [...asArray(primaryResult), ...asArray(legacyResult), ...asArray(scopedPrimaryResult), ...asArray(scopedLegacyResult)]) {
                    if (!hasCoordinates(property)) continue;
                    const requestedMatches = slice.filter(hash =>
                        hash === String(property.address_hash || '')
                        || hash === String(property.legacy_hash || '')
                    );
                    for (const requestedHash of requestedMatches) {
                        const allowedOwners = allowedOwnersByHash.get(requestedHash);
                        // Runtime service identities are shared by many teams;
                        // their audit email alone is never tenant ownership.
                        if (/^service\+[^@\s]+@no-reply\.base44\.com$/i.test(String(property.created_by || ''))
                            && !isWorkspaceServiceImport(property, importManagerId)) continue;
                        if (!allowedOwners?.has(normalized(property.created_by)) && !isWorkspaceServiceImport(property, importManagerId)) continue;
                        byHash.set(requestedHash, property);
                    }
                }
            }
        }

        const properties = hashes
            .map(hash => byHash.get(hash))
            .filter(Boolean)
            .map(property => projectRouteProperty(property, fieldsMode));

        return Response.json({
            success: true,
            hydration_version: ROUTE_HYDRATION_VERSION,
            user_email: targetEmail,
            requested_count: hashes.length,
            count: properties.length,
            properties
        });
    } catch (error) {
        const status = Number(error.status || error.response?.status || 500);
        const headers = error.response?.headers || error.originalError?.response?.headers;
        const retryAfter = headers?.get?.('retry-after') ?? headers?.['retry-after'];
        return Response.json({
            error: error.message,
            hydration_version: ROUTE_HYDRATION_VERSION,
            code: error.code || 'route_property_lookup_failed'
        }, { status, headers: status === 429 && retryAfter ? { 'Retry-After': String(retryAfter) } : {} });
    }
});
