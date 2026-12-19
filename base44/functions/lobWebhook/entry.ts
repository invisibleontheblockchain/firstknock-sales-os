import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';
import { toEntityArray } from '../../shared/accountTenancy.js';
import { LOB_POSTCARD_EVENT_STATUS, mailPieceStatusAfterEvent, verifyLobWebhook } from '../../shared/newMoverMail.js';

// Receives Lob's postcard events (rendered, mailed, in transit, delivered,
// returned ...) and moves the matching New Mover Mail piece along.
//
// Set up in the Lob dashboard -> Webhooks, once per environment, pointing at
// this function's URL and subscribed to the postcard.* events. Lob only sends
// USPS tracking events in the Live environment.
//
// Secrets (Base44 dashboard -> Secrets):
//   LOB_WEBHOOK_SECRET   The webhook's secret from its details page in Lob.
//                        Comma-separate two values to accept both the test
//                        and the live webhook.
//
// A request is trusted only by its signature: Lob-Signature is the hex
// HMAC-SHA256 of "<Lob-Signature-Timestamp>.<raw body>" keyed with that secret.
// There is no timestamp window, because Lob replays old events on request.

const MAX_BODY_BYTES = 512_000;
const REFUND_DUE_NOTE = 'A card could not be mailed after it was sent to print. Open this mailing to settle its refund.';

const json = (body: unknown, status = 200) => Response.json(body, { status });

function webhookSecrets() {
  return String(Deno.env.get('LOB_WEBHOOK_SECRET') || '').split(',').map((secret) => secret.trim()).filter(Boolean);
}

function eventTime(value: unknown) {
  const time = new Date(String(value || '')).getTime();
  return Number.isFinite(time) ? new Date(time).toISOString() : new Date().toISOString();
}

Deno.serve(async (req) => {
  try {
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    const secrets = webhookSecrets();
    if (secrets.length === 0) {
      console.error('lobWebhook: LOB_WEBHOOK_SECRET is not set; refusing the event.');
      return json({ error: 'webhook_not_configured' }, 503);
    }
    const raw = await req.text();
    if (raw.length > MAX_BODY_BYTES) return json({ error: 'payload_too_large' }, 413);
    const trusted = await verifyLobWebhook({
      secrets,
      signature: req.headers.get('lob-signature'),
      timestamp: req.headers.get('lob-signature-timestamp'),
      body: raw,
    });
    if (!trusted) return json({ error: 'invalid_signature' }, 401);

    let event: any = null;
    try { event = JSON.parse(raw); } catch { event = null; }
    const eventId = String(event?.id || '');
    const eventType = String(event?.event_type?.id || '');
    const postcardId = String(event?.reference_id || event?.body?.id || '');
    if (!eventId || !eventType) return json({ error: 'invalid_event' }, 400);
    // Only postcards are sent by FirstKnock; anything else is acknowledged and dropped.
    if (!eventType.startsWith('postcard.') || !postcardId.startsWith('psc_')) return json({ received: true, ignored: 'not_a_postcard' });

    const base44 = createClientFromRequest(req);
    const entities = base44.asServiceRole.entities;
    const piece = toEntityArray(await entities.DirectMailPiece.filter({ lob_postcard_id: postcardId }, '-created_date', 1))[0];
    // Proofs and postcards created outside FirstKnock have no piece.
    if (!piece) return json({ received: true, ignored: 'unknown_postcard' });

    const seen = toEntityArray(await entities.DirectMailEvent.filter({ lob_event_id: eventId }, '-created_date', 1));
    if (seen.length > 0) return json({ received: true, duplicate: true });

    const occurredAt = eventTime(event.date_created);
    const status = mailPieceStatusAfterEvent(piece.status, eventType);
    // The newest event is shown on the piece even when it does not move the status.
    const isNewer = !piece.last_event_at || occurredAt >= piece.last_event_at;
    const updates: Record<string, unknown> = {};
    if (status !== piece.status) updates.status = status;
    if (isNewer && LOB_POSTCARD_EVENT_STATUS[eventType]) {
      updates.last_event_type = eventType;
      updates.last_event_at = occurredAt;
    }
    if (typeof event.body?.expected_delivery_date === 'string' && event.body.expected_delivery_date && !piece.expected_delivery_date) {
      updates.expected_delivery_date = event.body.expected_delivery_date;
    }
    // The piece is updated before the event is stored: if storing fails Lob
    // retries, and applying the same event twice changes nothing.
    if (Object.keys(updates).length) await entities.DirectMailPiece.update(piece.id, updates);

    // A card Lob accepted and then failed or cancelled was paid for and will
    // not be mailed. The mailing is flagged so its refund is settled the next
    // time it is opened (directMailCampaign recounts and refunds what is owed).
    if ((status === 'failed' || status === 'cancelled') && status !== piece.status && piece.campaign_id) {
      const campaign = await entities.DirectMailCampaign.get(String(piece.campaign_id)).catch(() => null);
      if (campaign && campaign.status === 'sent' && campaign.payment_status === 'paid') {
        await entities.DirectMailCampaign.update(campaign.id, { last_error: REFUND_DUE_NOTE });
      }
    }
    await entities.DirectMailEvent.create({
      manager_id: String(piece.manager_id),
      campaign_id: String(piece.campaign_id || ''),
      piece_id: String(piece.id),
      lob_event_id: eventId,
      lob_postcard_id: postcardId,
      event_type: eventType,
      occurred_at: occurredAt,
      payload: event,
    });
    return json({ received: true, status });
  } catch (error) {
    // A 5xx makes Lob retry, which is right for a storage hiccup.
    console.error('lobWebhook failed:', (error as Error)?.message);
    return json({ error: 'webhook_failed' }, 500);
  }
});
