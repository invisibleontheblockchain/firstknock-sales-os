import { MAIL_RECIPIENT_CHUNK } from '../../base44/shared/newMoverMail.js';

// The two long-running steps of a mailing, driven from the browser in small
// requests so no single function call runs long. Both are safe to repeat: the
// server ignores a home that was already added and never submits a piece twice.
//
// Dependencies are passed in so this runs the same in the browser and in tests.

// Raw address fields for a route home. The server rebuilds and validates the
// address itself; for area and pull audiences it ignores these entirely and
// reads the home from the property database.
const RAW_FIELDS = [
  'full_address', 'address', 'house_number', 'street_name', 'unit', 'city', 'state', 'zip_code',
  'owner_full_name', 'legacy_hash',
];

export function mailRecipientRequest(property = {}) {
  const request = { address_hash: String(property.address_hash || property.id || '') };
  if (property.route_id) request.route_id = String(property.route_id);
  for (const field of RAW_FIELDS) {
    const value = property[field];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'string' || typeof value === 'number') request[field] = String(value);
  }
  if (property.corporate_owned === true) request.corporate_owned = true;
  return request;
}

/**
 * Adds every recipient to a mailing, a chunk at a time. A chunk that errors is
 * retried once; if it fails again the mailing is left as it is so it can be
 * continued or cancelled.
 */
export async function addRecipientsInChunks({
  recipients = [],
  addChunk,
  onProgress = () => {},
  shouldContinue = () => true,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const total = recipients.length;
  const skipped = [];
  let added = 0;
  let done = 0;
  for (let start = 0; start < total; start += MAIL_RECIPIENT_CHUNK) {
    if (!shouldContinue()) return { added, skipped, total, stopped: true, error: null };
    const chunk = recipients.slice(start, start + MAIL_RECIPIENT_CHUNK);
    let response;
    try {
      response = await addChunk(chunk);
    } catch (firstError) {
      await wait(2000);
      try {
        response = await addChunk(chunk);
      } catch (error) {
        return { added, skipped, total, stopped: true, error };
      }
    }
    added += Number(response?.added) || 0;
    skipped.push(...(response?.skipped || []));
    done += chunk.length;
    onProgress({ done, total });
  }
  return { added, skipped, total, stopped: false, error: null };
}

/**
 * Submits a paid mailing to Lob chunk by chunk until the server says it is
 * done. A round that mails nothing (Lob rate limiting, a slow response) waits
 * before the next one, and several empty rounds in a row stop the loop so the
 * person can resume later rather than watch a spinner.
 */
export async function sendCampaignInChunks({
  sendChunk,
  onProgress = () => {},
  shouldContinue = () => true,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  maxIdleRounds = 5,
  maxRounds = 400,
}) {
  const totals = { submitted: 0, failed: 0, skipped: 0 };
  let idleRounds = 0;
  let campaign = null;
  for (let round = 0; round < maxRounds; round += 1) {
    if (!shouldContinue()) return { ...totals, done: false, stopped: true, campaign, error: null };
    let response;
    try {
      response = await sendChunk();
    } catch (firstError) {
      await wait(3000);
      try {
        response = await sendChunk();
      } catch (error) {
        return { ...totals, done: false, stopped: true, campaign, error };
      }
    }
    campaign = response?.campaign || campaign;
    const progressed = (Number(response?.submitted) || 0) + (Number(response?.failed) || 0) + (Number(response?.skipped) || 0);
    totals.submitted += Number(response?.submitted) || 0;
    totals.failed += Number(response?.failed) || 0;
    totals.skipped += Number(response?.skipped) || 0;
    onProgress({ ...totals, campaign });
    if (response?.done) return { ...totals, done: true, stopped: false, campaign, summary: response.summary || null, error: null };
    if (progressed > 0) {
      idleRounds = 0;
    } else {
      idleRounds += 1;
      if (idleRounds >= maxIdleRounds) return { ...totals, done: false, stopped: true, stalled: true, campaign, error: null };
      await wait(5000);
    }
  }
  return { ...totals, done: false, stopped: true, stalled: true, campaign, error: null };
}

/** Where Stripe sends the manager back to: this tab, on this mailing. */
export function mailCheckoutReturnUrls(location, campaignId) {
  const base = new URL(String(location?.href || 'https://firstknock.online/List'));
  base.hash = '';
  const build = (result) => {
    const url = new URL(base.toString());
    url.searchParams.set('tab', 'direct-mail');
    url.searchParams.set('mail_campaign', String(campaignId));
    url.searchParams.set('mail_payment', result);
    return url.toString();
  };
  return { success_url: build('success'), cancel_url: build('cancelled') };
}

/** The mailing a Checkout return is about, read from the page address. */
export function readMailCheckoutReturn(search) {
  const params = new URLSearchParams(String(search || ''));
  const campaignId = params.get('mail_campaign');
  const result = params.get('mail_payment');
  if (!campaignId || !['success', 'cancelled'].includes(result)) return null;
  return { campaignId, result };
}
