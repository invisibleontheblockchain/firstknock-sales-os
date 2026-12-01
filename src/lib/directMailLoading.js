import { DIRECT_MAIL_CHUNK_SIZE } from '../../base44/shared/lobDirectMail.js';
import { mapWithConcurrency } from './mapWithConcurrency.js';

const LOG_HASH_CHUNK = 250;

// The property fields the backend needs to rebuild a Lob address. The browser
// never sends a formatted payload; the function formats and validates it.
const RAW_FIELDS = [
  'full_address', 'address', 'house_number', 'street_name', 'unit', 'city', 'state', 'zip_code',
  'owner_full_name', 'effective_status', 'legacy_hash',
];

function routeHomes(route) {
  const loaded = route?.allProperties || route?.properties || [];
  return Array.isArray(loaded) ? loaded : [];
}

/**
 * Every home on the chosen routes, in route order, with the outcome status a
 * team member last logged and the homes this workspace already sent to Lob.
 *
 * Dependencies are passed in so this runs the same in the browser and in tests:
 *   hydrate(routes)          -> routes with their homes loaded
 *   readLogs(hashes)         -> account-scoped interaction logs for those homes
 *   deriveStatus(homes, logs)-> homes with effective_status
 *   checkSent(hashes)        -> hashes already sent to Lob
 */
export async function loadDirectMailCandidates({ routes = [], hydrate, readLogs, deriveStatus, checkSent }) {
  const hydrated = await hydrate(routes);
  const byId = new Map((Array.isArray(hydrated) ? hydrated : []).map((route) => [route?.id, route]));

  const homes = [];
  let missingCount = 0;
  for (const route of routes) {
    const loadedRoute = byId.get(route.id) || route;
    const loaded = routeHomes(loadedRoute);
    const covered = new Set(loaded.flatMap((home) => [home?.address_hash || home?.id, home?.legacy_hash]).filter(Boolean).map(String));
    missingCount += (route.property_hashes || []).filter((hash) => !covered.has(String(hash))).length;
    for (const home of loaded) {
      homes.push({ ...home, route_id: route.id, route_name: route.name || 'Untitled route' });
    }
  }

  const hashes = [...new Set(homes.flatMap((home) => [home.address_hash || home.id, home.legacy_hash]).filter(Boolean).map(String))];
  const chunks = [];
  for (let start = 0; start < hashes.length; start += LOG_HASH_CHUNK) chunks.push(hashes.slice(start, start + LOG_HASH_CHUNK));
  const logs = (await mapWithConcurrency(chunks, (chunk) => readLogs(chunk), 3)).flat();

  const sent = hashes.length ? await checkSent(hashes) : [];
  return {
    properties: deriveStatus(homes, logs),
    missingCount,
    sentHashes: new Set((sent || []).map(String)),
  };
}

/** The request body for one home: its route and raw address fields. */
export function directMailRecipientRequest(property = {}) {
  const request = {
    address_hash: String(property.address_hash || property.id || ''),
    route_id: String(property.route_id || ''),
  };
  for (const field of RAW_FIELDS) {
    const value = property[field];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'string' || typeof value === 'number') request[field] = String(value);
  }
  if (property.corporate_owned === true) request.corporate_owned = true;
  return request;
}

export function chunkDirectMailRecipients(items = [], size = DIRECT_MAIL_CHUNK_SIZE) {
  const chunks = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
}

export function newDirectMailBatchId(now = Date.now(), random = Math.random) {
  return `dm_${now.toString(36)}_${Math.floor(random() * 36 ** 6).toString(36).padStart(6, '0')}`;
}

/**
 * Sends the selection in chunks and keeps going through rate limits. Homes the
 * function did not reach in its time budget are queued again; a chunk that
 * errors is retried once (the function skips homes this batch already sent).
 *
 * @param {{
 *   selected?: Array<{ property: any }>,
 *   batchId: string,
 *   recipientMode: string,
 *   sendChunk: (request: { batchId: string, recipientMode: string, recipients: any[] }) => Promise<any>,
 *   onProgress?: (progress: { done: number, total: number }) => void,
 *   shouldContinue?: () => boolean,
 *   wait?: (ms: number) => Promise<unknown>,
 *   maxRequeues?: number,
 * }} options
 */
export async function sendDirectMailSelection({
  selected = [],
  batchId,
  recipientMode,
  sendChunk,
  onProgress = () => {},
  shouldContinue = () => true,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  maxRequeues = 3,
}) {
  const pending = selected.map(({ property }) => directMailRecipientRequest(property));
  const total = pending.length;
  const sent = [];
  const failed = [];
  const requeues = new Map();
  let stoppedEarly = false;
  let lobMode = null;
  let historySaved = true;

  while (pending.length) {
    if (!shouldContinue()) {
      stoppedEarly = true;
      break;
    }
    const chunk = pending.splice(0, DIRECT_MAIL_CHUNK_SIZE);
    let response;
    try {
      response = await sendChunk({ batchId, recipientMode, recipients: chunk });
    } catch (firstError) {
      await wait(2000);
      try {
        response = await sendChunk({ batchId, recipientMode, recipients: chunk });
      } catch (error) {
        return { sent, failed, total, stoppedEarly: true, error, unsent: [...chunk, ...pending], lobMode, historySaved };
      }
    }
    lobMode = response?.lob_mode || lobMode;
    if (response?.history_saved === false) historySaved = false;
    sent.push(...(response?.sent || []));
    failed.push(...(response?.failed || []));
    // Already-sent homes in this batch were sent by an earlier attempt.
    for (const skip of response?.skipped || []) {
      if (skip.reason === 'already_sent') sent.push({ address_hash: skip.address_hash, lob_address_id: null });
    }
    const retry = new Set(response?.not_attempted || []);
    if (retry.size) {
      const again = chunk.filter((recipient) => retry.has(recipient.address_hash));
      for (const recipient of again) {
        const count = (requeues.get(recipient.address_hash) || 0) + 1;
        requeues.set(recipient.address_hash, count);
        if (count > maxRequeues) {
          failed.push({ address_hash: recipient.address_hash, code: 'lob_rate_limited', message: 'Lob kept rate limiting this home. Try again later.' });
        } else {
          pending.push(recipient);
        }
      }
      await wait(5000);
    }
    onProgress({ done: sent.length + failed.length, total });
  }
  return { sent, failed, total, stoppedEarly, error: null, unsent: stoppedEarly ? pending : [], lobMode, historySaved };
}
