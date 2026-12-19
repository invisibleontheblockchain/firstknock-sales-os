import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import * as design from '../base44/shared/postcardDesign.js';
import { MAIL_RECIPIENT_CHUNK } from '../base44/shared/newMoverMail.js';
import {
  addRecipientsInChunks,
  mailCheckoutReturnUrls,
  mailRecipientRequest,
  readMailCheckoutReturn,
  sendCampaignInChunks,
} from '../src/lib/mailCampaignFlow.js';
import { brandOperationFromKit, draftFromDesign, operationsFromDraft, readImageSize } from '../src/lib/postcardEdits.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readSource = (path) => readFileSync(resolve(rootDir, path), 'utf8');
const noWait = async () => {};
const brand = { business_name: 'Greenline Pest Control', primary: '#1B5E20', accent: '#F9A825', phone: '(575) 555-0142', website: 'greenlinepest.com' };

// ---------------------------------------------------------------------------
// Direct edits

test('an untouched edit form produces no operations', () => {
  const card = design.defaultPostcardDesign({ brand });
  assert.deepEqual(operationsFromDraft(card, draftFromDesign(card)), []);
});

test('typed edits become the same operations the designer uses, and applying them gives the typed card', () => {
  const card = design.defaultPostcardDesign({ brand });
  const assets = [
    { id: 'ast_photo', kind: 'photo', url: 'https://files.example.com/porch.jpg', width: 3000, height: 2100 },
    { id: 'ast_logo', kind: 'logo', url: 'https://files.example.com/logo.png', width: 900, height: 300 },
  ];
  const draft = {
    ...draftFromDesign(card),
    size: '4x6',
    layout: 'split_photo',
    headline: 'Welcome home!',
    offerText: '$50 OFF',
    offerDetail: 'your first service',
    offerStyle: 'coupon',
    backgroundType: 'photo',
    backgroundAssetId: 'ast_photo',
    overlay: 0.5,
    bullets: '- Free termite inspection\n\n• Pet and kid safe\n',
    showPromo: true,
    accent: '#FFCC00',
    logoAssetId: 'ast_logo',
  };
  const operations = operationsFromDraft(card, draft);
  assert.deepEqual(operations.map((operation) => operation.tool), ['set_size', 'set_layout', 'set_text', 'set_bullets', 'set_offer', 'set_background', 'set_cta', 'set_brand']);
  const result = design.applyPostcardOperations(card, operations, { assets });
  assert.deepEqual(result.rejected, []);
  assert.equal(result.design.size, '4x6');
  assert.equal(result.design.front.layout, 'split_photo');
  assert.equal(result.design.front.headline, 'Welcome home!');
  assert.deepEqual(result.design.front.offer, { text: '$50 OFF', detail: 'your first service', style: 'coupon' });
  assert.equal(result.design.front.background.type, 'photo');
  assert.equal(result.design.front.background.image.asset_id, 'ast_photo');
  assert.equal(result.design.front.background.overlay, 0.5);
  assert.deepEqual(result.design.back.bullets, ['Free termite inspection', 'Pet and kid safe']);
  assert.equal(result.design.back.cta.show_promo, true);
  assert.equal(result.design.brand.accent, '#FFCC00');
  assert.equal(result.design.brand.logo.asset_id, 'ast_logo');
  // Once saved, the form is clean again.
  assert.deepEqual(operationsFromDraft(result.design, draftFromDesign(result.design)), []);
});

test('a saved brand kit is copied onto a card as one brand operation', () => {
  assert.equal(brandOperationFromKit({}), null);
  assert.deepEqual(brandOperationFromKit({ business_name: 'Greenline', phone: '(575) 555-0142', primary: '#1B5E20', logo_asset_id: 'ast_1', services: 'ignored' }), {
    tool: 'set_brand', business_name: 'Greenline', phone: '(575) 555-0142', primary: '#1B5E20', logo_asset_id: 'ast_1',
  });
});

test('an upload is measured in the browser so the print-resolution check has real numbers', async () => {
  const revoked = [];
  const makeImage = (ok) => class {
    set src(_value) { queueMicrotask(() => (ok ? this.onload() : this.onerror())); }
    get naturalWidth() { return 2775; }
    get naturalHeight() { return 1875; }
  };
  const options = { createUrl: () => 'blob:1', revokeUrl: (url) => revoked.push(url) };
  assert.deepEqual(await readImageSize({}, { ...options, ImageClass: makeImage(true) }), { width: 2775, height: 1875 });
  await assert.rejects(() => readImageSize({}, { ...options, ImageClass: makeImage(false) }), /could not be read as an image/);
  assert.deepEqual(revoked, ['blob:1', 'blob:1']);
});

// ---------------------------------------------------------------------------
// Building and sending in chunks

test('recipients are added a chunk at a time, with one retry, and report what the server skipped', async () => {
  const recipients = Array.from({ length: 250 }, (_, index) => ({ address_hash: `h${index}` }));
  const sizes = [];
  let failNext = true;
  const progress = [];
  const result = await addRecipientsInChunks({
    recipients,
    addChunk: async (chunk) => {
      if (sizes.length === 1 && failNext) { failNext = false; throw new Error('network'); }
      sizes.push(chunk.length);
      return { added: chunk.length - 1, skipped: [{ address_hash: chunk[0].address_hash, reason: 'already_mailed' }] };
    },
    onProgress: (update) => progress.push(update.done),
    wait: noWait,
  });
  assert.deepEqual(sizes, [MAIL_RECIPIENT_CHUNK, MAIL_RECIPIENT_CHUNK, 50]);
  assert.equal(result.added, 247);
  assert.equal(result.skipped.length, 3);
  assert.deepEqual(progress, [100, 200, 250]);
  assert.equal(result.error, null);

  const broken = await addRecipientsInChunks({ recipients, addChunk: async () => { throw new Error('down'); }, wait: noWait });
  assert.equal(broken.stopped, true);
  assert.equal(broken.error.message, 'down');
  const stopped = await addRecipientsInChunks({ recipients, addChunk: async (chunk) => ({ added: chunk.length }), shouldContinue: () => false });
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.added, 0);
});

test('sending repeats until the server says done, and gives up politely when Lob stalls', async () => {
  const answers = [
    { done: false, submitted: 40, failed: 0, skipped: 0, campaign: { id: 'c1', status: 'sending' } },
    { done: false, submitted: 0, failed: 0, skipped: 0 },
    { done: true, submitted: 12, failed: 1, skipped: 1, campaign: { id: 'c1', status: 'sent' }, summary: { accepted: 52 } },
  ];
  const waits = [];
  const finished = await sendCampaignInChunks({ sendChunk: async () => answers.shift(), wait: async (ms) => waits.push(ms) });
  assert.equal(finished.done, true);
  assert.deepEqual([finished.submitted, finished.failed, finished.skipped], [52, 1, 1]);
  assert.equal(finished.campaign.status, 'sent');
  assert.deepEqual(waits, [5000], 'only the round that mailed nothing waits');

  let rounds = 0;
  const stalled = await sendCampaignInChunks({ sendChunk: async () => { rounds += 1; return { done: false, submitted: 0 }; }, wait: noWait, maxIdleRounds: 3 });
  assert.equal(stalled.stalled, true);
  assert.equal(stalled.done, false);
  assert.equal(rounds, 3);

  const failed = await sendCampaignInChunks({ sendChunk: async () => { throw new Error('lob_auth_failed'); }, wait: noWait });
  assert.equal(failed.error.message, 'lob_auth_failed');
  const paused = await sendCampaignInChunks({ sendChunk: async () => ({ done: false, submitted: 1 }), shouldContinue: () => false });
  assert.equal(paused.stopped, true);
  assert.equal(paused.submitted, 0);
});

test('a recipient request carries the home, its route and raw address fields only', () => {
  assert.deepEqual(mailRecipientRequest({ address_hash: 'h1', route_id: 'r1', full_address: '2135 Bamboo St', zip_code: 88001, lat: 32.3, effective_status: 'ELIGIBLE', corporate_owned: true }), {
    address_hash: 'h1', route_id: 'r1', full_address: '2135 Bamboo St', zip_code: '88001', corporate_owned: true,
  });
  assert.deepEqual(mailRecipientRequest({ id: 77 }), { address_hash: '77' });
});

test('Checkout returns to the Direct Mail tab on the same mailing, and the return is read back', () => {
  const urls = mailCheckoutReturnUrls({ href: 'https://firstknock.online/List?tab=performance&mail_payment=cancelled#top' }, 'camp_1');
  assert.equal(urls.success_url, 'https://firstknock.online/List?tab=direct-mail&mail_payment=success&mail_campaign=camp_1');
  assert.equal(urls.cancel_url, 'https://firstknock.online/List?tab=direct-mail&mail_payment=cancelled&mail_campaign=camp_1');
  assert.deepEqual(readMailCheckoutReturn(new URL(urls.success_url).search), { campaignId: 'camp_1', result: 'success' });
  assert.equal(readMailCheckoutReturn('?tab=direct-mail'), null);
  assert.equal(readMailCheckoutReturn('?mail_campaign=camp_1&mail_payment=maybe'), null);
});

// ---------------------------------------------------------------------------
// Wiring

test('Direct Mail opens on Postcards, keeps the address book export, and loads the studio on demand', () => {
  const panel = readSource('src/components/analytics/DirectMailPanel.jsx');
  assert.match(panel, /const PostcardCampaigns = React\.lazy\(\(\) => import\('@\/components\/analytics\/mail\/PostcardCampaigns'\)\)/);
  assert.match(panel, /useState\('postcards'\)/);
  assert.match(panel, /<PostcardCampaigns routes=\{routes\} user=\{user\} \/>/);
  assert.match(panel, /<AddressBookExport routes=\{routes\} user=\{user\} capability=\{capability\} \/>/);
});

test('the browser never holds a Lob or Stripe key and never calls Lob itself', () => {
  for (const path of [
    'src/api/newMoverMail.js', 'src/lib/mailCampaignFlow.js', 'src/lib/postcardEdits.js',
    'src/components/analytics/mail/PostcardCampaigns.jsx', 'src/components/analytics/mail/MailAudienceStep.jsx',
    'src/components/analytics/mail/PostcardDesigner.jsx', 'src/components/analytics/mail/MailSendStep.jsx',
    'src/components/analytics/mail/BrandKitForm.jsx', 'src/components/analytics/mail/PostcardPreview.jsx',
  ]) {
    const source = readSource(path);
    assert.doesNotMatch(source, /api\.lob\.com|LOB_API_KEY\s*[:=]|STRIPE_SECRET|sk_live|live_[a-z0-9]{8}/i, path);
  }
  // The card preview is the same HTML Lob prints, shown in a sandboxed frame that cannot run scripts.
  const preview = readSource('src/components/analytics/mail/PostcardPreview.jsx');
  assert.match(preview, /sandbox=""/);
  assert.match(preview, /renderPostcardPreviewHtml\(design, side\)/);
});

test('payment is confirmed with the server before anything is sent after Checkout', () => {
  const step = readSource('src/components/analytics/mail/MailSendStep.jsx');
  assert.match(step, /const response = await confirmMailPayment\(campaign\.id\);[\s\S]*?if \(response\.paid\) await sendAll\(response\.campaign\);/);
  assert.match(step, /if \(priced\.status === 'awaiting_payment'\) await pay\(priced\);\s*else await sendAll\(priced\);/);
  assert.match(step, /window\.location\.assign\(response\.url\)/);
});
