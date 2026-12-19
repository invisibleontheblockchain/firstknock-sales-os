import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

import * as lob from '../base44/shared/lobDirectMail.js';
import * as tenancy from '../base44/shared/accountTenancy.js';
import * as design from '../base44/shared/postcardDesign.js';
import * as designer from '../base44/shared/postcardDesigner.js';
import * as mail from '../base44/shared/newMoverMail.js';
import * as lobClient from '../base44/shared/lobClient.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readSource = (path) => readFileSync(resolve(rootDir, path), 'utf8');

const brand = { business_name: 'Greenline Pest Control', primary: '#1B5E20', accent: '#F9A825', phone: '(575) 555-0142', website: 'greenlinepest.com' };
const goodDesign = (size = '6x9', operations = []) => design.applyPostcardOperations(design.defaultPostcardDesign({ size, brand }), [
  { tool: 'set_offer', text: '$50 OFF', detail: 'your first service', style: 'burst' },
  { tool: 'set_bullets', items: ['Free termite inspection', 'Pet and kid safe', 'Locally owned'] },
  ...operations,
]).design;

// ---------------------------------------------------------------------------
// Design document, validator and renderer

test('a design only changes through known operations, and bad ones are reported, not applied', () => {
  const start = design.defaultPostcardDesign({ brand });
  const assets = [{ id: 'ast_photo', kind: 'photo', url: 'https://files.example.com/porch.jpg', width: 3000, height: 2000 }];
  const result = design.applyPostcardOperations(start, [
    { tool: 'set_text', slot: 'headline', text: 'Welcome home, neighbor!' },
    { tool: 'set_background', asset_id: 'ast_photo', overlay: 0.45 },
    { tool: 'set_background', asset_id: 'ast_missing' },
    { tool: 'set_layout', layout: 'spinning_cube' },
    { tool: 'run_script', code: 'alert(1)' },
    { tool: 'set_brand', primary: 'green' },
    { tool: 'set_brand', logo_asset_id: 'ast_photo' },
  ], { assets });
  assert.deepEqual(result.applied, ['set_text', 'set_background']);
  assert.deepEqual(result.rejected.map((entry) => entry.tool), ['set_background', 'set_layout', 'run_script', 'set_brand', 'set_brand']);
  assert.equal(result.design.front.headline, 'Welcome home, neighbor!');
  assert.equal(result.design.front.background.type, 'photo');
  assert.equal(result.design.front.background.image.asset_id, 'ast_photo');
  // The original is untouched, so every change can be undone.
  assert.equal(start.front.background.type, 'gradient');
});

test('normalizing a design drops unknown keys, non-https images and anything that is not a hex color', () => {
  const normalized = design.normalizePostcardDesign({
    size: '12x18',
    html: '<script>alert(1)</script>',
    brand: { primary: 'javascript:alert(1)', logo: { url: 'http://insecure.example.com/logo.png' }, font_heading: 'Comic Sans' },
    front: { layout: 'nope', background: { type: 'photo', image: { url: 'data:text/html,hi' } }, headline: 'Hi\u0000 there' },
  });
  assert.equal(normalized.size, '6x9');
  assert.equal(normalized.html, undefined);
  assert.equal(normalized.brand.primary, '#14532D');
  assert.equal(normalized.brand.logo, null);
  assert.equal(normalized.brand.font_heading, 'Montserrat');
  assert.equal(normalized.front.layout, 'hero_photo');
  assert.equal(normalized.front.background.type, 'gradient');
  assert.equal(normalized.front.headline, 'Hi there');
});

test('the ink-free zone and bleed sizes are Lob\'s published postcard dimensions', () => {
  assert.deepEqual(design.POSTCARD_SIZES['4x6'].bleed, { w: 6.25, h: 4.25 });
  assert.deepEqual(design.POSTCARD_SIZES['6x9'].bleed, { w: 9.25, h: 6.25 });
  const small = design.postcardInkFreeRect('4x6');
  assert.equal(small.w, 3.2835);
  assert.equal(small.h, 2.375);
  assert.ok(Math.abs(small.x + small.w - (6.25 - 0.275)) < 1e-9);
  assert.ok(Math.abs(small.y + small.h - (4.25 - 0.25)) < 1e-9);
  const large = design.postcardInkFreeRect('6x9');
  assert.equal(large.w, 4);
  assert.ok(Math.abs(large.x - (9.25 - 0.275 - 4)) < 1e-9);
  // Safe zone: 1/8" bleed plus 1/8" inside the trim edge.
  assert.deepEqual(design.postcardSafeRect('4x6'), { x: 0.25, y: 0.25, w: 5.75, h: 3.75 });
});

test('every layout keeps words in the safe zone and nothing on the back touches the address block', () => {
  const overlaps = (a, b) => a.x < b.x + b.w - 1e-6 && a.x + a.w > b.x + 1e-6 && a.y < b.y + b.h - 1e-6 && a.y + a.h > b.y + 1e-6;
  for (const size of design.POSTCARD_SIZE_IDS) {
    const safe = design.postcardSafeRect(size);
    const ink = design.postcardInkFreeRect(size);
    for (const layout of Object.keys(design.POSTCARD_FRONT_LAYOUTS)) {
      for (const style of ['burst', 'ribbon', 'coupon']) {
        const card = goodDesign(size, [{ tool: 'set_layout', layout }, { tool: 'set_offer', style }]);
        assert.deepEqual(design.validatePostcardDesign(card).errors, [], `${size} ${layout} ${style}`);
        for (const box of design.postcardLayoutBoxes(card, 'front').filter((entry) => entry.text)) {
          assert.ok(box.x >= safe.x - 1e-6 && box.y >= safe.y - 1e-6, `${size} ${layout} ${box.id} starts in the safe zone`);
          assert.ok(box.x + box.w <= safe.x + safe.w + 1e-6 && box.y + box.h <= safe.y + safe.h + 1e-6, `${size} ${layout} ${box.id} ends in the safe zone`);
        }
        const back = design.postcardLayoutBoxes(card, 'back');
        assert.ok(back.length >= 2);
        for (const box of back) assert.equal(overlaps(box, ink), false, `${size} back ${box.id} clears the ink-free zone`);
      }
    }
  }
});

test('the validator enforces the print rules a manager can break', () => {
  const codes = (card) => design.validatePostcardDesign(card).errors.map((error) => error.code);
  assert.deepEqual(codes(goodDesign()), []);
  assert.ok(codes(goodDesign('6x9', [{ tool: 'set_text', slot: 'headline', text: 'One two three four five six seven eight nine' }])).includes('headline_words'));
  assert.ok(codes(goodDesign('6x9', [{ tool: 'set_text', slot: 'headline', text: '' }])).includes('headline_missing'));
  assert.ok(codes(goodDesign('6x9', [{ tool: 'set_offer', text: 'FIFTY DOLLARS OFF TODAY' }])).includes('offer_long'));
  assert.ok(codes(goodDesign('6x9', [{ tool: 'set_layout', layout: 'bold_offer' }, { tool: 'set_offer', text: '' }])).includes('offer_missing'));
  // Recipient names and addresses may only print in the address block.
  assert.ok(codes(goodDesign('6x9', [{ tool: 'set_text', slot: 'message', text: 'Hi {{name}}, welcome to {{address_line1}}' }])).includes('merge_field'));
  // A 4x6 has less room on the back than a 6x9.
  const bullets = { tool: 'set_bullets', items: ['One', 'Two', 'Three', 'Four'] };
  assert.deepEqual(codes(goodDesign('6x9', [bullets])), []);
  assert.ok(codes(goodDesign('4x6', [bullets])).includes('bullets_count'));
  assert.ok(codes(goodDesign('4x6', [{ tool: 'set_text', slot: 'message', text: 'x'.repeat(200) }])).includes('message_long'));
  // The back must give a way to respond, and say who the card is from.
  assert.ok(codes(goodDesign('6x9', [{ tool: 'set_cta', show_phone: false, show_website: false }])).includes('cta_missing'));
  assert.ok(codes(goodDesign('6x9', [{ tool: 'set_brand', phone: '555-0142' }])).includes('phone_invalid'));
  assert.ok(codes(design.defaultPostcardDesign({})).includes('business_missing'));
});

test('a photo is rejected below 150 dpi at print size and warned about below 300', () => {
  const withPhoto = (width, height, size = '6x9') => design.applyPostcardOperations(goodDesign(size), [{ tool: 'set_background', asset_id: 'p' }], {
    assets: [{ id: 'p', kind: 'photo', url: 'https://files.example.com/p.jpg', width, height }],
  }).design;
  const blurry = design.validatePostcardDesign(withPhoto(1024, 692));
  assert.ok(blurry.errors.some((error) => error.code === 'photo_resolution'));
  const soft = design.validatePostcardDesign(withPhoto(2000, 1352));
  assert.equal(soft.ok, true);
  assert.ok(soft.warnings.some((warning) => warning.code === 'photo_resolution'));
  const sharp = design.validatePostcardDesign(withPhoto(2775, 1875));
  assert.equal(sharp.ok, true);
  assert.equal(sharp.warnings.some((warning) => warning.code === 'photo_resolution'), false);
});

test('the renderer produces a bleed-sized page with only campaign merge variables and escaped text', () => {
  const card = goodDesign('4x6', [
    { tool: 'set_text', slot: 'headline', text: 'Bugs <b>hate</b> us & "you" will too' },
    { tool: 'set_cta', show_promo: true },
  ]);
  const front = design.renderPostcardHtml(card, 'front');
  const back = design.renderPostcardHtml(card, 'back');
  for (const html of [front, back]) {
    assert.match(html, /width: 6\.25in; height: 4\.25in;/);
    assert.doesNotMatch(html, /<script/i);
    assert.ok(html.length < 100_000, 'fits Lob\'s template size limit');
  }
  assert.match(front, /Bugs &lt;b&gt;hate&lt;\/b&gt; us &amp; &quot;you&quot; will too/);
  const variables = new Set([...`${front}${back}`.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]));
  assert.deepEqual([...variables].sort(), ['phone', 'promo_code']);
  assert.deepEqual(design.postcardMergeVariables(card, { promoCode: 'FKAB2CD' }), { phone: '(575) 555-0142', promo_code: 'FKAB2CD' });
  // Merge values are inserted into the HTML by Lob, so markup characters are stripped.
  assert.deepEqual(design.postcardMergeVariables(card, { promoCode: '<b>{{x}}</b>', phone: '555 <script>' }), { phone: '555 script', promo_code: 'bx/b' });

  const preview = design.renderPostcardPreviewHtml(card, 'back', { promoCode: 'SPRING' });
  assert.doesNotMatch(preview, /\{\{/);
  assert.match(preview, /\(575\) 555-0142/);
  assert.match(preview, /SPRING/);
});

test('the design hash is stable for the same card and changes with any edit', () => {
  const card = goodDesign();
  assert.equal(design.postcardDesignHash(card), design.postcardDesignHash(JSON.parse(JSON.stringify(card))));
  const edited = design.applyPostcardOperations(card, [{ tool: 'set_text', slot: 'subhead', text: 'Now with mosquito control' }]).design;
  assert.notEqual(design.postcardDesignHash(card), design.postcardDesignHash(edited));
});

// ---------------------------------------------------------------------------
// Chat designer

test('the designer prompt forbids HTML and personal data and carries the current card', () => {
  const prompt = designer.buildDesignerPrompt({
    design: goodDesign('4x6'),
    brandKit: { business_name: 'Greenline Pest Control', services: 'Termite, mosquito and rodent control' },
    assets: [{ id: 'ast_1', kind: 'logo', label: 'Green logo', width: 900, height: 300 }],
    history: [{ role: 'user', content: 'Make it friendly' }, { role: 'assistant', content: 'Done.' }],
    message: 'Spring termite special, $50 off first service',
  });
  assert.match(prompt, /Never write HTML/);
  assert.match(prompt, /Never write a person's name, a street address or any \{\{placeholder\}\}/);
  assert.match(prompt, /This is a 4x6 card\. Back message under 150 characters, at most 3 bullets/);
  assert.match(prompt, /ast_1: logo, "Green logo", 900x300px/);
  assert.match(prompt, /"size":"4x6"/);
  assert.match(prompt, /Manager: Spring termite special, \$50 off first service/);
  assert.match(prompt, /set_offer\(/);
});

test('a designer turn applies the model\'s operations and makes it repair print problems', async () => {
  const prompts = [];
  const answers = [
    { reply: 'Added your termite offer.', operations: [
      { tool: 'set_text', slot: 'headline', text: 'Welcome home and protect it from termites right from day one' },
      { tool: 'set_offer', text: '$50 OFF', detail: 'your first service', style: 'burst' },
      { tool: 'write_html', html: '<div>' },
    ], suggestions: ['Make the offer bigger', 'Add a photo', 'Change the colors', 'A fourth'] },
    { reply: 'Shortened the headline.', operations: [{ tool: 'set_text', slot: 'headline', text: 'Welcome Home. Protect It.' }], suggestions: [] },
  ];
  const turn = await designer.runDesignerTurn({
    design: design.defaultPostcardDesign({ brand }),
    brandKit: brand,
    message: 'Spring termite special, $50 off first service',
    invoke: async ({ prompt, schema }) => {
      prompts.push(prompt);
      assert.equal(schema, designer.DESIGNER_RESPONSE_SCHEMA);
      return answers.shift();
    },
  });
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Your last operations left these print problems/);
  assert.match(prompts[1], /headline: Keep the headline/);
  assert.equal(turn.validation.ok, true);
  assert.equal(turn.changed, true);
  assert.equal(turn.design.front.headline, 'Welcome Home. Protect It.');
  assert.equal(turn.design.front.offer.text, '$50 OFF');
  assert.equal(turn.suggestions.length, 3);
  assert.ok(turn.reply);
});

test('a designer turn that changes nothing says so and never invents a change', async () => {
  const start = goodDesign();
  const turn = await designer.runDesignerTurn({ design: start, brandKit: brand, message: 'What is the weather?', invoke: async () => 'not json at all' });
  assert.equal(turn.changed, false);
  assert.deepEqual(turn.design, design.normalizePostcardDesign(start));
  assert.ok(turn.reply.length > 0);
});

// ---------------------------------------------------------------------------
// Audience, pricing, payment rules

const NOW = Date.parse('2026-12-19T18:00:00Z');
const square = [{ lat: 32.30, lng: -106.80 }, { lat: 32.30, lng: -106.70 }, { lat: 32.40, lng: -106.70 }, { lat: 32.40, lng: -106.80 }];
const mover = (overrides = {}) => ({
  address_hash: 'h1',
  full_address: '2135 Bamboo St, Las Cruces, NM, 88001',
  city: 'Las Cruces',
  state: 'NM',
  zip_code: '88001',
  lat: 32.35,
  lng: -106.75,
  sold_date: '2026-11-20',
  property_type: 'Single Family',
  owner_full_name: 'JANE SMITH',
  ...overrides,
});

test('a drawn area is read from map points or GeoJSON, and tested point by point', () => {
  const fromGeoJson = mail.normalizeMailPolygon({ type: 'Polygon', coordinates: [[[-106.80, 32.30], [-106.70, 32.30], [-106.70, 32.40], [-106.80, 32.40], [-106.80, 32.30]]] });
  assert.deepEqual(fromGeoJson, square);
  assert.equal(mail.normalizeMailPolygon([{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }]), null);
  assert.equal(mail.normalizeMailPolygon([{ lat: 91, lng: 0 }, { lat: 0, lng: 0 }, { lat: 1, lng: 1 }]), null);
  assert.equal(mail.pointInMailPolygon({ lat: 32.35, lng: -106.75 }, square), true);
  assert.equal(mail.pointInMailPolygon({ lat: 32.45, lng: -106.75 }, square), false);
  assert.equal(mail.pointInMailPolygon({ lat: 'x', lng: -106.75 }, square), false);
  const area = mail.mailPolygonAreaSqMi(square);
  assert.ok(area > 38 && area < 42, `about 40 square miles, got ${area}`);
});

test('the audience keeps new movers in the area and accounts for every home left out', () => {
  const homes = [
    mover(),
    mover({ address_hash: 'h2', full_address: '9 Elm Dr, Las Cruces, NM, 88001', lat: 32.50 }),
    mover({ address_hash: 'h3', full_address: '11 Oak Ave, Las Cruces, NM, 88001', sold_date: '2026-05-01' }),
    mover({ address_hash: 'h4', full_address: '12 Oak Ave, Las Cruces, NM, 88001', property_type: 'Condo' }),
    mover({ address_hash: 'h5', full_address: '13 Oak Ave, Las Cruces, NM, 88001' }),
    mover({ address_hash: 'h6', full_address: '14 Oak Ave, Las Cruces, NM, 88001' }),
    mover({ address_hash: 'h7', full_address: '2135 Bamboo Street, Las Cruces, NM, 88001' }),
    mover({ address_hash: 'h8', full_address: '15 Oak Ave', city: '' }),
    mover({ address_hash: 'h9', full_address: '16 Oak Ave, Las Cruces, NM, 88001', sold_date: null }),
    mover({ address_hash: 'h10', full_address: '17 Oak Ave, Las Cruces, NM, 88001', property_type: 'Townhouse' }),
    mover({ address_hash: 'h11', full_address: '18 Oak Ave, Las Cruces, NM, 88001' }),
  ];
  const mailedKey = lob.directMailAddressKey(homes[5]);
  const result = mail.selectMailAudience(homes, {
    polygon: square,
    movedWithinDays: 90,
    homeTypes: ['single_family', 'townhome'],
    excludeHashes: ['h5'],
    mailedKeys: [mailedKey],
    limit: 2,
    now: NOW,
  });
  assert.deepEqual(result.selected.map((row) => row.property.address_hash), ['h1', 'h10']);
  assert.deepEqual(result.skipped, { outsideArea: 1, moveInWindow: 2, homeType: 1, excluded: 1, alreadyMailed: 1, duplicate: 1, invalid: 1, overLimit: 1 });
  // New movers are addressed to Current Resident unless owner names are asked for.
  assert.equal(result.selected[0].payload.name, 'Current Resident');
  assert.equal(mail.selectMailAudience([mover()], { recipient: 'owner' }).selected[0].payload.name, 'JANE SMITH');
  // With no window, a home with no sale date still counts (saved routes).
  assert.equal(mail.selectMailAudience([mover({ sold_date: null })], {}).selected.length, 1);
});

test('home types and move-in windows are normalized', () => {
  assert.equal(mail.mailHomeType('Single Family Residential'), 'single_family');
  assert.equal(mail.mailHomeType('Townhouse'), 'townhome');
  assert.equal(mail.mailHomeType('Condominium'), 'condo');
  assert.equal(mail.mailHomeType('Duplex (2 units)'), 'multi_family');
  assert.equal(mail.mailHomeType(''), 'other');
  assert.equal(mail.normalizeMoveInDays('any'), null);
  assert.equal(mail.normalizeMoveInDays(60), 60);
  assert.equal(mail.normalizeMoveInDays('abc'), 90);
  assert.equal(mail.mailMoveInCutoff(30, NOW), '2026-11-19');
  assert.deepEqual(mail.normalizeMailHomeTypes(['condo', 'castle', 'condo']), ['condo']);
});

test('a mailing is priced per card, with overrides kept inside sane bounds', () => {
  assert.deepEqual(mail.quoteMailCampaign({ count: 375, size: '4x6' }), { count: 375, size: '4x6', price_per_card_cents: 179, amount_cents: 67125 });
  assert.equal(mail.quoteMailCampaign({ count: 10, size: '6x9', prices: { '6x9': '189' } }).amount_cents, 1890);
  assert.equal(mail.mailPriceCents('6x9', { '6x9': 5 }), 219);
  assert.equal(mail.mailPriceCents('6x9', { '6x9': 'free' }), 219);
  assert.equal(mail.formatCents(67125), '$671.25');
});

test('real mail is always charged; a Lob test key is only charged against Stripe test mode', () => {
  assert.equal(mail.mailPaymentRequired({ lobMode: 'live', stripeMode: 'live' }), true);
  assert.equal(mail.mailPaymentRequired({ lobMode: 'live', stripeMode: null }), true);
  assert.equal(mail.mailPaymentRequired({ lobMode: 'test', stripeMode: 'test' }), true);
  // Real money is never taken for mail that is not printed.
  assert.equal(mail.mailPaymentRequired({ lobMode: 'test', stripeMode: 'live' }), false);
  assert.equal(mail.mailPaymentRequired({ lobMode: 'live', stripeMode: 'live', billing: 'OFF' }), false);
  assert.equal(mail.stripeKeyMode('sk_test_abc'), 'test');
  assert.equal(mail.stripeKeyMode('rk_live_abc'), 'live');
  assert.equal(mail.stripeKeyMode(''), 'unknown');
});

test('a Checkout session only pays for the exact mailing, owner, session and amount it names', () => {
  const campaign = { id: 'c1', manager_id: 'mgr1', status: 'awaiting_payment', amount_cents: 67125, stripe_checkout_session_id: 'cs_1' };
  const session = {
    id: 'cs_1', payment_status: 'paid', amount_subtotal: 67125, amount_total: 72160, payment_intent: 'pi_1',
    metadata: { checkout_intent: 'direct_mail_campaign', direct_mail_campaign_id: 'c1', base44_user_id: 'mgr1' },
  };
  const paid = mail.directMailPaymentFromSession(campaign, session, 'mgr1');
  assert.equal(paid.ok, true);
  assert.equal(paid.updates.status, 'ready');
  assert.equal(paid.updates.payment_status, 'paid');
  assert.equal(paid.updates.amount_paid_cents, 72160);
  assert.equal(paid.updates.stripe_payment_intent_id, 'pi_1');

  const reason = (changes, user = 'mgr1', camp = campaign) => mail.directMailPaymentFromSession(camp, { ...session, ...changes }, user).reason;
  assert.equal(reason({ payment_status: 'unpaid' }), 'unpaid');
  assert.equal(reason({ id: 'cs_other' }), 'stale_session');
  assert.equal(reason({ amount_subtotal: 100, amount_total: 100 }), 'amount_mismatch');
  assert.equal(reason({ metadata: { ...session.metadata, direct_mail_campaign_id: 'c2' } }), 'wrong_campaign');
  assert.equal(reason({ metadata: { ...session.metadata, checkout_intent: 'precision_credit_pack' } }), 'wrong_intent');
  assert.equal(reason({}, 'someone_else'), 'wrong_owner');
  // A second notification for a mailing already marked paid changes nothing.
  const again = mail.directMailPaymentFromSession({ ...campaign, status: 'ready', payment_status: 'paid' }, session, 'mgr1');
  assert.equal(again.ok, true);
  assert.equal(again.updates, null);
});

test('idempotency keys and promo codes are stable per mailing and home', () => {
  const key = mail.mailIdempotencyKey('camp_1', '2135 bamboo st|88001');
  assert.equal(key, mail.mailIdempotencyKey('camp_1', '2135 bamboo st|88001'));
  assert.notEqual(key, mail.mailIdempotencyKey('camp_2', '2135 bamboo st|88001'));
  assert.notEqual(key, mail.mailIdempotencyKey('camp_1', '9 elm dr|88001'));
  assert.ok(mail.mailIdempotencyKey('c'.repeat(400), 'k'.repeat(400)).length <= 256);
  assert.match(mail.mailPromoCode('camp_1'), /^FK[A-HJKMNP-Z2-9]{5}$/);
  assert.equal(mail.mailPromoCode('camp_1'), mail.mailPromoCode('camp_1'));
});

test('the Lob postcard request declares marketing mail and tags the workspace, mailing and piece', () => {
  const body = mail.buildLobPostcardRequest({
    campaign: { id: 'c1', manager_id: 'mgr1', name: 'Mesilla Park movers', size: '4x6', design_hash: 'pd123' },
    piece: { id: 'p1', to_name: 'Current Resident', to_line1: '2135 Bamboo St', to_line2: 'Apt 4', to_city: 'Las Cruces', to_state: 'NM', to_zip: '88001' },
    from: { company: 'Greenline', address_line1: '414 N Main St', address_city: 'Las Cruces', address_state: 'NM', address_zip: '88001', address_country: 'US' },
    frontTemplateId: 'tmpl_front',
    backTemplateId: 'tmpl_back',
    mergeVariables: { phone: '(575) 555-0142', promo_code: 'FKAB2CD' },
  });
  assert.equal(body.use_type, 'marketing');
  assert.equal(body.size, '4x6');
  assert.equal(body.mail_type, 'usps_first_class');
  assert.equal(body.front, 'tmpl_front');
  assert.equal(body.back, 'tmpl_back');
  assert.deepEqual(body.to, { name: 'Current Resident', address_line1: '2135 Bamboo St', address_city: 'Las Cruces', address_state: 'NM', address_zip: '88001', address_country: 'US', address_line2: 'Apt 4' });
  assert.deepEqual(body.metadata, { source: 'firstknock', fk_workspace_id: 'mgr1', fk_campaign_id: 'c1', fk_piece_id: 'p1', fk_design_hash: 'pd123' });
  assert.deepEqual(body.merge_variables, { phone: '(575) 555-0142', promo_code: 'FKAB2CD' });
});

test('a return address must be complete before anything is mailed', () => {
  assert.equal(mail.mailReturnAddress({}).ok, false);
  assert.equal(mail.mailReturnAddress({ business_name: 'Greenline', return_address: { line1: '414 N Main St', city: 'Las Cruces', state: 'New Mexico' } }).code, 'missing_zip');
  const ready = mail.mailReturnAddress({ business_name: 'Greenline Pest Control', return_address: { line1: '414 N Main St', line2: 'Suite 1', city: 'Las Cruces', state: 'New Mexico', zip: '88001' } });
  assert.deepEqual(ready.payload, { company: 'Greenline Pest Control', address_line1: '414 N Main St', address_city: 'Las Cruces', address_state: 'NM', address_zip: '88001', address_country: 'US', address_line2: 'Suite 1' });
});

test('tracking only moves a piece forward, whatever order Lob\'s events arrive in', () => {
  let status = 'submitted';
  for (const event of ['postcard.in_transit', 'postcard.created', 'postcard.rendered_pdf', 'postcard.processed_for_delivery', 'postcard.in_local_area', 'postcard.delivered', 'postcard.in_transit']) {
    status = mail.mailPieceStatusAfterEvent(status, event);
  }
  assert.equal(status, 'delivered');
  assert.equal(mail.mailPieceStatusAfterEvent('in_transit', 'postcard.returned_to_sender'), 'returned');
  assert.equal(mail.mailPieceStatusAfterEvent('submitted', 'postcard.deleted'), 'cancelled');
  assert.equal(mail.mailPieceStatusAfterEvent('submitted', 'letter.delivered'), 'submitted');

  const summary = mail.summarizeMailPieces(['pending', 'submitted', 'in_transit', 'delivered', 'returned', 'failed', 'skipped', 'needs_review'].map((s) => ({ status: s })));
  assert.deepEqual(summary, { total: 8, pending: 1, accepted: 4, in_transit: 1, delivered: 1, returned: 1, not_mailed: 2, needs_review: 1 });
});

test('cards that were paid for and never mailed are refunded their share of what was charged', () => {
  const campaign = { payment_status: 'paid', piece_count: 100, amount_cents: 17900, amount_paid_cents: 19243, refunded_cents: 0 };
  assert.equal(mail.mailRefundCents(campaign, { not_mailed: 4 }), 769);
  assert.equal(mail.mailRefundCents({ ...campaign, refunded_cents: 769 }, { not_mailed: 4 }), 0);
  assert.equal(mail.mailRefundCents(campaign, { not_mailed: 0 }), 0);
  assert.equal(mail.mailRefundCents(campaign, { not_mailed: 500 }), 19243);
  assert.equal(mail.mailRefundCents({ ...campaign, payment_status: 'not_required' }, { not_mailed: 4 }), 0);
});

test('Lob webhook signatures are HMAC-SHA256 of timestamp.body, checked against every configured secret', async () => {
  const body = '{"id":"evt_1"}';
  const timestamp = '1766167200';
  const signature = createHmac('sha256', 'whsec_live').update(`${timestamp}.${body}`).digest('hex');
  assert.equal(await mail.lobWebhookSignature('whsec_live', timestamp, body), signature);
  assert.equal(await mail.verifyLobWebhook({ secrets: ['whsec_test', 'whsec_live'], signature, timestamp, body }), true);
  assert.equal(await mail.verifyLobWebhook({ secrets: ['whsec_test'], signature, timestamp, body }), false);
  assert.equal(await mail.verifyLobWebhook({ secrets: ['whsec_live'], signature, timestamp, body: `${body} ` }), false);
  assert.equal(await mail.verifyLobWebhook({ secrets: ['whsec_live'], signature: '', timestamp, body }), false);
  assert.equal(await mail.verifyLobWebhook({ secrets: [], signature, timestamp, body }), false);
});

test('the Lob client says whether a failed request is safe to repeat', async () => {
  const call = (response) => lobClient.lobPost({ fetch: async () => response, apiKey: 'test_k', path: '/postcards', body: {} });
  const reply = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });
  assert.equal((await call(reply(200, { id: 'psc_1' }))).ok, true);
  assert.equal((await call(reply(422, { error: { message: 'address is undeliverable' } }))).rejected, true);
  assert.equal((await call(reply(401, {}))).fatal, true);
  assert.equal((await call(reply(429, {}, { 'retry-after': '1' }))).retryable, true);
  assert.equal((await call(reply(503, {}))).uncertain, true);
  const offline = await lobClient.lobPost({ fetch: async () => { throw new Error('boom'); }, apiKey: 'test_k', path: '/postcards', body: {} });
  assert.equal(offline.uncertain, true);

  const seen = [];
  await lobClient.createLobPostcard({
    fetch: async (url, init) => { seen.push({ url, init }); return reply(200, { id: 'psc_9', url: 'https://lob.example/p.pdf', expected_delivery_date: '2026-12-28', thumbnails: [{ large: 'f.png' }, { large: 'b.png' }] }); },
    apiKey: 'test_k',
    body: { size: '4x6' },
    idempotencyKey: 'fkmail-c1-abc',
  });
  assert.equal(seen[0].url, 'https://api.lob.com/v1/postcards');
  assert.equal(seen[0].init.headers['Idempotency-Key'], 'fkmail-c1-abc');
  assert.equal(seen[0].init.headers.Authorization, `Basic ${btoa('test_k:')}`);
});

// ---------------------------------------------------------------------------
// Backend functions

function memoryEntity(prefix, rows = []) {
  let sequence = 0;
  const table = [];
  const clone = (row) => (row ? JSON.parse(JSON.stringify(row)) : row);
  const matches = (row, query) => Object.entries(query || {}).every(([key, value]) => {
    if (value && typeof value === 'object' && Array.isArray(value.$in)) return value.$in.includes(row[key]);
    return row[key] === value;
  });
  const insert = (row) => {
    sequence += 1;
    const created = { id: row.id || `${prefix}_${sequence}`, created_date: new Date(Date.UTC(2026, 11, 19, 12, 0, sequence)).toISOString(), ...clone(row) };
    table.push(created);
    return created;
  };
  rows.forEach(insert);
  return {
    table,
    filter: async (query, sort = 'created_date', limit = 50, skip = 0) => {
      const found = table.filter((row) => matches(row, query));
      if (String(sort).startsWith('-')) found.reverse();
      return found.slice(skip, skip + limit).map(clone);
    },
    get: async (id) => {
      const found = table.find((row) => row.id === id);
      if (!found) throw new Error('not found');
      return clone(found);
    },
    create: async (row) => clone(insert(row)),
    bulkCreate: async (list) => list.map((row) => clone(insert(row))),
    update: async (id, changes) => {
      const found = table.find((row) => row.id === id);
      if (!found) throw new Error('not found');
      Object.assign(found, clone(changes));
      return clone(found);
    },
  };
}

function fakeBase44({ user, routes = [], llm = async () => ({ reply: '', operations: [] }), seed = {} } = {}) {
  const entities = {
    DirectMailBrandKit: memoryEntity('kit', seed.kits),
    DirectMailDesign: memoryEntity('design', seed.designs),
    DirectMailCampaign: memoryEntity('camp', seed.campaigns),
    DirectMailPiece: memoryEntity('piece', seed.pieces),
    DirectMailEvent: memoryEntity('event', seed.events),
    FetchJob: memoryEntity('job', seed.jobs),
    User: memoryEntity('user', user ? [user] : []),
  };
  const llmCalls = [];
  return {
    store: entities,
    llmCalls,
    auth: { me: async () => user },
    integrations: { Core: { InvokeLLM: async (request) => { llmCalls.push(request); return llm(request); } } },
    entities: {
      SavedRoute: { filter: async (query) => routes.filter((route) => query.id.$in.includes(route.id)) },
    },
    asServiceRole: { entities },
  };
}

const sharedGlobals = { ...lob, ...tenancy, ...design, ...designer, ...mail, ...lobClient };

function loadFunction(path, { env = {}, base44, fetchImpl = async () => { throw new Error('no network in tests'); }, neonRows = () => [], stripe = null }) {
  const transpiled = ts.transpileModule(readSource(path), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: path,
    reportDiagnostics: true,
  });
  assert.deepEqual((transpiled.diagnostics || []).filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error), []);
  let handler;
  const queries = [];
  vm.runInNewContext(transpiled.outputText.replace(/^import [\s\S]*?;\s*$/gm, ''), {
    ...sharedGlobals,
    console: { ...console, error: () => {}, warn: () => {}, log: () => {} },
    createClientFromRequest: () => base44,
    fetch: fetchImpl,
    neon: () => async (strings, ...values) => { queries.push({ text: strings.join('?'), values }); return neonRows({ text: strings.join('?'), values }); },
    Stripe: class { constructor() { return stripe; } },
    Deno: { env: { get: (key) => env[key] ?? null }, serve: (registered) => { handler = registered; } },
    Request, Response, URL, Headers, AbortController, setTimeout, clearTimeout, btoa, Date, Promise, Math, JSON, crypto: globalThis.crypto, TextEncoder,
  }, { filename: path });
  assert.equal(typeof handler, 'function');
  handler.queries = queries;
  return handler;
}

const STUDIO = 'base44/functions/directMailStudio/entry.ts';
const CAMPAIGN = 'base44/functions/directMailCampaign/entry.ts';
const WEBHOOK = 'base44/functions/lobWebhook/entry.ts';
const post = (body, headers = {}) => new Request('https://fn.test/fn', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers });
const call = async (handler, body) => {
  const response = await handler(post(body));
  return { status: response.status, body: await response.json() };
};
const manager = { id: 'mgr1', email: 'nick@firstknock.online', app_role: 'manager', full_name: 'Nick Cohen' };
const allow = { LOB_DIRECT_MAIL_ALLOWED_EMAILS: 'nick@firstknock.online' };
const kit = {
  manager_id: 'mgr1', business_name: 'Greenline Pest Control', phone: '(575) 555-0142', website: 'greenlinepest.com',
  primary: '#1B5E20', accent: '#F9A825', return_address: { line1: '414 N Main St', line2: 'Suite 1', city: 'Las Cruces', state: 'NM', zip: '88001' }, assets: [],
};

function lobFake({ rejectLine1 = '' } = {}) {
  const calls = [];
  let sequence = 0;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, key: atob(init.headers.Authorization.replace('Basic ', '')).replace(/:$/, ''), idempotencyKey: init.headers['Idempotency-Key'] || '', body });
    sequence += 1;
    if (url.endsWith('/templates')) return Response.json({ id: `tmpl_${sequence}` });
    if (rejectLine1 && body.to?.address_line1 === rejectLine1) return Response.json({ error: { message: 'to address is undeliverable' } }, { status: 422 });
    return Response.json({ id: `psc_${sequence}`, url: `https://lob.example/${sequence}.pdf`, expected_delivery_date: '2026-12-28', thumbnails: [{ large: 'front.png' }, { large: 'back.png' }] });
  };
  return { calls, fetchImpl };
}

test('the studio is closed to accounts that are not allowlisted managers', async () => {
  const closed = loadFunction(STUDIO, { env: {}, base44: fakeBase44({ user: manager }) });
  assert.equal((await call(closed, { action: 'state' })).status, 403);
  const rep = loadFunction(STUDIO, { env: { LOB_DIRECT_MAIL_ALLOWED_EMAILS: '*' }, base44: fakeBase44({ user: { id: 'rep1', email: 'rep@x.com', app_role: 'rep', team_manager_id: 'mgr1' } }) });
  assert.equal((await call(rep, { action: 'state' })).body.error, 'manager_required');
  const anonymous = loadFunction(STUDIO, { env: allow, base44: fakeBase44({ user: null }) });
  assert.equal((await call(anonymous, { action: 'state' })).status, 401);
});

test('the brand kit, uploads and a new design are saved for the workspace only', async () => {
  const base44 = fakeBase44({ user: manager });
  const studio = loadFunction(STUDIO, { env: allow, base44 });
  const saved = await call(studio, { action: 'save_brand_kit', brand_kit: { ...kit, manager_id: 'someone_else', primary: 'not-a-color' } });
  assert.equal(saved.status, 200);
  assert.equal(base44.store.DirectMailBrandKit.table[0].manager_id, 'mgr1');
  assert.equal(saved.body.brand_kit.return_address_ready, true);
  assert.equal(saved.body.brand_kit.primary, '');

  assert.equal((await call(studio, { action: 'add_asset', kind: 'logo', url: 'http://insecure/logo.png', width: 900, height: 300 })).status, 400);
  const asset = await call(studio, { action: 'add_asset', kind: 'logo', url: 'https://files.example.com/logo.png', width: 900, height: 300, label: 'Green logo' });
  assert.equal(asset.body.brand_kit.logo_asset_id, asset.body.asset.id);

  const created = await call(studio, { action: 'create_design', name: 'Spring termite', size: '4x6' });
  assert.equal(created.body.design.size, '4x6');
  assert.equal(created.body.design.design.brand.business_name, 'Greenline Pest Control');
  assert.equal(created.body.design.design.brand.logo.asset_id, asset.body.asset.id);
  assert.equal(created.body.design.validation.ok, true);

  // Another workspace cannot open it.
  const other = loadFunction(STUDIO, { env: { LOB_DIRECT_MAIL_ALLOWED_EMAILS: '*' }, base44: Object.assign(fakeBase44({ user: { id: 'mgr2', email: 'other@x.com', app_role: 'manager' } }), { asServiceRole: base44.asServiceRole }) });
  assert.equal((await call(other, { action: 'get_design', design_id: created.body.design.id })).status, 404);
});

test('chatting changes the saved design through operations, keeps the conversation, and can be undone', async () => {
  const base44 = fakeBase44({
    user: manager,
    seed: { kits: [kit] },
    llm: async () => ({ reply: 'Added the $50 offer.', operations: [{ tool: 'set_offer', text: '$50 OFF', detail: 'your first service', style: 'burst' }], suggestions: ['Make it bigger'] }),
  });
  const studio = loadFunction(STUDIO, { env: allow, base44 });
  const created = (await call(studio, { action: 'create_design', name: 'Spring' })).body.design;
  const chatted = (await call(studio, { action: 'chat', design_id: created.id, message: 'Spring termite special, $50 off first service' })).body.design;
  assert.equal(chatted.design.front.offer.text, '$50 OFF');
  assert.equal(chatted.version, 2);
  assert.equal(chatted.can_undo, true);
  assert.deepEqual(chatted.messages.map((message) => message.role), ['user', 'assistant']);
  assert.equal(base44.llmCalls[0].add_context_from_internet, false);
  assert.ok(base44.llmCalls[0].response_json_schema);

  const edited = (await call(studio, { action: 'edit', design_id: created.id, operations: [{ tool: 'set_text', slot: 'headline', text: 'Welcome home!' }] })).body.design;
  assert.equal(edited.design.front.headline, 'Welcome home!');
  const undone = (await call(studio, { action: 'undo', design_id: created.id })).body.design;
  assert.equal(undone.design.front.headline, 'Welcome to the neighborhood!');
  assert.equal(undone.design.front.offer.text, '$50 OFF');

  const down = loadFunction(STUDIO, { env: allow, base44: Object.assign(base44, { integrations: { Core: { InvokeLLM: async () => { throw new Error('rate limited'); } } } }) });
  const failed = await call(down, { action: 'chat', design_id: created.id, message: 'anything' });
  assert.equal(failed.status, 502);
  assert.equal(failed.body.error, 'designer_unavailable');
});

test('a proof is only ever made with a Lob test key, and approval binds to that exact version', async () => {
  const base44 = fakeBase44({ user: manager, seed: { kits: [kit] } });
  const lobApi = lobFake();
  const liveOnly = loadFunction(STUDIO, { env: { ...allow, LOB_API_KEY: 'live_secret' }, base44, fetchImpl: lobApi.fetchImpl });
  const created = (await call(liveOnly, { action: 'create_design', name: 'Spring' })).body.design;
  const refused = await call(liveOnly, { action: 'proof', design_id: created.id });
  assert.equal(refused.body.error, 'proof_key_missing');
  assert.equal(lobApi.calls.length, 0, 'a live key is never used for a proof');
  assert.equal((await call(liveOnly, { action: 'approve', design_id: created.id })).body.error, 'proof_required');

  const studio = loadFunction(STUDIO, { env: { ...allow, LOB_API_KEY: 'live_secret', LOB_TEST_API_KEY: 'test_secret' }, base44, fetchImpl: lobApi.fetchImpl });
  const proofed = (await call(studio, { action: 'proof', design_id: created.id })).body.design;
  assert.deepEqual(lobApi.calls.map((entry) => entry.url.replace('https://api.lob.com/v1', '')), ['/templates', '/templates', '/postcards']);
  assert.ok(lobApi.calls.every((entry) => entry.key === 'test_secret'));
  const postcard = lobApi.calls[2].body;
  assert.equal(postcard.use_type, 'marketing');
  assert.equal(postcard.size, '6x9');
  assert.equal(postcard.metadata.fk_proof, 'true');
  assert.match(lobApi.calls[0].body.html, /width: 9\.25in/);
  assert.equal(proofed.proof.url, 'https://lob.example/3.pdf');

  // A second proof of the same version reuses its templates.
  await call(studio, { action: 'proof', design_id: created.id });
  assert.equal(lobApi.calls.filter((entry) => entry.url.endsWith('/templates')).length, 2);

  const approved = (await call(studio, { action: 'approve', design_id: created.id })).body.design;
  assert.equal(approved.approved, true);
  // Any edit afterwards needs a new proof and a new approval.
  const edited = (await call(studio, { action: 'edit', design_id: created.id, operations: [{ tool: 'set_text', slot: 'subhead', text: 'Now with mosquito control' }] })).body.design;
  assert.equal(edited.approved, false);
  assert.equal(edited.proof, null);
  assert.equal(edited.proof_stale, true);
});

test('a proof is refused while the card has print problems or no return address', async () => {
  const base44 = fakeBase44({ user: manager, seed: { kits: [{ ...kit, return_address: {} }] } });
  const lobApi = lobFake();
  const studio = loadFunction(STUDIO, { env: { ...allow, LOB_API_KEY: 'test_secret' }, base44, fetchImpl: lobApi.fetchImpl });
  const created = (await call(studio, { action: 'create_design', name: 'Spring' })).body.design;
  assert.equal((await call(studio, { action: 'proof', design_id: created.id })).body.error, 'return_address_missing');
  await call(studio, { action: 'edit', design_id: created.id, operations: [{ tool: 'set_text', slot: 'headline', text: '' }] });
  assert.equal((await call(studio, { action: 'proof', design_id: created.id })).body.error, 'design_invalid');
  assert.equal(lobApi.calls.length, 0);
});

// --- campaigns

const dbHomes = [
  { id: '101', address_hash: 'h1', full_address: '2135 Bamboo St, Las Cruces, NM, 88001', city: 'Las Cruces', state: 'NM', zip_code: '88001', lat: 32.35, lng: -106.75, sold_date: '2026-11-20', property_type: 'Single Family', owner_full_name: 'JANE SMITH' },
  { id: '102', address_hash: 'h2', full_address: '9 Elm Dr, Las Cruces, NM, 88001', city: 'Las Cruces', state: 'NM', zip_code: '88001', lat: 32.36, lng: -106.74, sold_date: '2026-11-25', property_type: 'Single Family', owner_full_name: 'BOB JONES' },
  { id: '103', address_hash: 'h3', full_address: '11 Oak Ave, Las Cruces, NM, 88001', city: 'Las Cruces', state: 'NM', zip_code: '88001', lat: 32.37, lng: -106.73, sold_date: '2026-12-01', property_type: 'Townhouse', owner_full_name: 'ACME HOLDINGS LLC' },
  { id: '104', address_hash: 'h4', full_address: '500 Far Rd, Las Cruces, NM, 88001', city: 'Las Cruces', state: 'NM', zip_code: '88001', lat: 32.90, lng: -106.75, sold_date: '2026-12-01', property_type: 'Single Family' },
];
// Answers the function's query the way Neon would for this workspace.
const neonRows = ({ values }) => {
  const hashes = values.find((value) => Array.isArray(value) && value.length);
  return hashes ? dbHomes.filter((home) => hashes.includes(home.address_hash) || hashes.includes(home.id)) : dbHomes;
};

function approvedDesignSeed() {
  const card = goodDesign('4x6');
  const hash = design.postcardDesignHash(card);
  return { id: 'design_ok', manager_id: 'mgr1', name: 'Spring termite', size: '4x6', design: card, version: 3, design_hash: hash, approved: { design_hash: hash, version: 3 }, proof: { design_hash: hash } };
}

function stripeFake({ paid = true } = {}) {
  const sessions = new Map();
  const calls = { create: [], refunds: [], expired: [] };
  return {
    calls,
    sessions,
    customers: {
      retrieve: async (id) => ({ id, metadata: { base44_user_id: 'mgr1' } }),
      create: async (input) => ({ id: 'cus_new', ...input }),
    },
    checkout: { sessions: {
      create: async (input, options) => {
        calls.create.push({ input, options });
        const subtotal = input.line_items[0].quantity * input.line_items[0].price_data.unit_amount;
        const session = { id: `cs_${calls.create.length}`, url: `https://checkout.stripe.test/cs_${calls.create.length}`, status: 'open', payment_status: 'unpaid', amount_subtotal: subtotal, amount_total: subtotal, metadata: input.metadata, payment_intent: null };
        sessions.set(session.id, session);
        return session;
      },
      retrieve: async (id) => {
        const session = sessions.get(id);
        if (!session) throw new Error('missing');
        return session;
      },
      expire: async (id) => { calls.expired.push(id); sessions.get(id).status = 'expired'; },
    } },
    refunds: { create: async (input, options) => { calls.refunds.push({ input, options }); return { id: 're_1' }; } },
    pay(id) { Object.assign(sessions.get(id), paid ? { status: 'complete', payment_status: 'paid', payment_intent: 'pi_1' } : {}); },
  };
}

const liveEnv = { ...allow, LOB_API_KEY: 'live_secret', STRIPE_SECRET_KEY: 'sk_live_x', DATABASE_URL: 'postgres://neon', BASE44_APP_URL: 'https://firstknock.online' };

test('capability reports modes, prices and whether payment is required, without leaking keys', async () => {
  const handler = loadFunction(CAMPAIGN, { env: { ...liveEnv, DIRECT_MAIL_PRICE_CENTS_4X6: '149' }, base44: fakeBase44({ user: manager }) });
  const { body } = await call(handler, { action: 'capability' });
  assert.equal(body.allowed, true);
  assert.equal(body.lob_mode, 'live');
  assert.equal(body.payment_required, true);
  assert.deepEqual(body.prices, { '4x6': 149, '6x9': 219 });
  assert.ok(!JSON.stringify(body).includes('live_secret') && !JSON.stringify(body).includes('sk_live_x'));
  const closed = loadFunction(CAMPAIGN, { env: { LOB_API_KEY: 'live_secret' }, base44: fakeBase44({ user: manager }) });
  const closedBody = (await call(closed, { action: 'capability' })).body;
  assert.equal(closedBody.allowed, false);
  assert.equal(closedBody.configured, false);
  assert.equal((await call(closed, { action: 'list_campaigns' })).status, 403);
});

test('an area preview counts this workspace\'s new movers in the polygon and prices them', async () => {
  const base44 = fakeBase44({ user: manager, seed: { pieces: [{ manager_id: 'mgr1', campaign_id: 'old', mail_key: lob.directMailAddressKey(dbHomes[1]), address_hash: 'h2', status: 'delivered' }] } });
  const handler = loadFunction(CAMPAIGN, { env: liveEnv, base44, neonRows });
  const { status, body } = await call(handler, {
    action: 'audience_preview',
    audience: { source: 'area', polygon: square, moved_within_days: 60, home_types: ['single_family', 'townhome'] },
    size: '4x6',
  });
  assert.equal(status, 200);
  assert.deepEqual(body.hashes, ['h1', 'h3']);
  assert.equal(body.skipped.outsideArea, 1);
  assert.equal(body.skipped.alreadyMailed, 1);
  assert.deepEqual(body.quote, { count: 2, size: '4x6', price_per_card_cents: 179, amount_cents: 358 });
  assert.equal(body.sample[0].name, 'Current Resident');
  // The query is scoped to the signed-in manager's own homes and the move-in window.
  const query = handler.queries[0];
  assert.match(query.text, /wp\.user_email = \?/);
  assert.ok(query.values.includes('nick@firstknock.online'));
  assert.ok(query.values.some((value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)));

  assert.equal((await call(handler, { action: 'audience_preview', audience: { source: 'area' } })).body.error, 'invalid_area');
  assert.equal((await call(handler, { action: 'audience_preview', audience: { source: 'pull', fetch_job_id: 'job_x' } })).body.error, 'pull_not_found');
});

test('a mailing cannot be created from a design that has no approved proof', async () => {
  const seed = approvedDesignSeed();
  const base44 = fakeBase44({ user: manager, seed: { kits: [kit], designs: [{ ...seed, approved: { design_hash: 'older' } }] } });
  const handler = loadFunction(CAMPAIGN, { env: liveEnv, base44, neonRows });
  const refused = await call(handler, { action: 'create_campaign', design_id: 'design_ok', audience: { source: 'area', polygon: square } });
  assert.equal(refused.body.error, 'design_not_approved');
  assert.equal(base44.store.DirectMailCampaign.table.length, 0);
});

test('the full paid flow: build, price, pay, send once, and refund what could not be mailed', async () => {
  const base44 = fakeBase44({ user: { ...manager, stripe_customer_id: 'cus_1' }, seed: { kits: [kit], designs: [approvedDesignSeed()] } });
  const lobApi = lobFake({ rejectLine1: '9 Elm Dr' });
  const stripe = stripeFake();
  const handler = loadFunction(CAMPAIGN, { env: liveEnv, base44, fetchImpl: lobApi.fetchImpl, neonRows, stripe });

  const created = (await call(handler, { action: 'create_campaign', name: 'Mesilla Park movers', design_id: 'design_ok', audience: { source: 'area', polygon: square, moved_within_days: 60 }, recipient_mode: 'resident' })).body.campaign;
  assert.equal(created.status, 'building');
  assert.equal(created.payment_required, true);
  assert.match(created.promo_code, /^FK/);

  // The browser names homes; the addresses printed come from the database.
  const added = (await call(handler, { action: 'add_recipients', campaign_id: created.id, recipients: [
    { address_hash: 'h1', full_address: '1 Attacker Chosen Blvd, Nowhere, TX, 75001' },
    { address_hash: 'h2' }, { address_hash: 'h3' }, { address_hash: 'not_mine' },
  ] })).body;
  assert.equal(added.added, 3);
  assert.deepEqual(added.skipped, [{ address_hash: 'not_mine', reason: 'not_in_workspace' }]);
  const pieces = base44.store.DirectMailPiece.table;
  assert.equal(pieces[0].to_line1, '2135 Bamboo St');
  assert.equal(pieces[0].to_name, 'Current Resident');
  // A resent chunk adds nothing twice.
  const again = (await call(handler, { action: 'add_recipients', campaign_id: created.id, recipients: [{ address_hash: 'h1' }] })).body;
  assert.equal(again.added, 0);
  assert.equal(again.skipped[0].reason, 'already_added');

  // Nothing can be sent before the list is final and paid for.
  assert.equal((await call(handler, { action: 'send', campaign_id: created.id })).body.error, 'not_ready');
  const priced = (await call(handler, { action: 'finalize_recipients', campaign_id: created.id })).body.campaign;
  assert.equal(priced.status, 'awaiting_payment');
  assert.equal(priced.piece_count, 3);
  assert.equal(priced.amount_cents, 537);
  assert.equal((await call(handler, { action: 'add_recipients', campaign_id: created.id, recipients: [{ address_hash: 'h4' }] })).body.error, 'campaign_locked');
  assert.equal((await call(handler, { action: 'send', campaign_id: created.id })).body.error, 'not_ready');
  assert.equal(lobApi.calls.length, 0);

  const checkout = (await call(handler, { action: 'checkout', campaign_id: created.id, success_url: 'https://firstknock.online/List?tab=direct-mail&mail_campaign=1', cancel_url: 'javascript:alert(1)' })).body;
  assert.equal(checkout.url, 'https://checkout.stripe.test/cs_1');
  const session = stripe.calls.create[0].input;
  assert.equal(session.mode, 'payment');
  assert.equal(session.customer, 'cus_1');
  assert.deepEqual(session.line_items[0].price_data.unit_amount, 179);
  assert.equal(session.line_items[0].quantity, 3);
  assert.equal(session.metadata.checkout_intent, 'direct_mail_campaign');
  assert.equal(session.metadata.direct_mail_campaign_id, created.id);
  assert.equal(session.success_url, 'https://firstknock.online/List?tab=direct-mail&mail_campaign=1');
  assert.equal(session.cancel_url, 'https://firstknock.online/List?tab=direct-mail', 'an unusable return address falls back to the app');
  assert.ok(stripe.calls.create[0].options.idempotencyKey.includes(created.id));
  assert.ok(stripe.calls.create[0].options.idempotencyKey.length <= 255);
  // A second click continues the same Checkout instead of opening another.
  assert.equal((await call(handler, { action: 'checkout', campaign_id: created.id })).body.url, checkout.url);
  assert.equal(stripe.calls.create.length, 1);

  assert.equal((await call(handler, { action: 'confirm_payment', campaign_id: created.id })).body.paid, false);
  assert.equal((await call(handler, { action: 'send', campaign_id: created.id })).body.error, 'not_ready');
  stripe.pay('cs_1');
  const confirmed = (await call(handler, { action: 'confirm_payment', campaign_id: created.id })).body;
  assert.equal(confirmed.paid, true);
  assert.equal(confirmed.campaign.status, 'ready');

  const sent = (await call(handler, { action: 'send', campaign_id: created.id })).body;
  assert.equal(sent.done, true);
  assert.equal(sent.submitted, 2);
  assert.equal(sent.failed, 1);
  const postcards = lobApi.calls.filter((entry) => entry.url.endsWith('/postcards'));
  assert.equal(lobApi.calls.filter((entry) => entry.url.endsWith('/templates')).length, 2);
  assert.equal(postcards.length, 3);
  assert.ok(lobApi.calls.every((entry) => entry.key === 'live_secret'));
  assert.equal(new Set(postcards.map((entry) => entry.idempotencyKey)).size, 3);
  assert.ok(postcards.every((entry) => entry.idempotencyKey.startsWith(`fkmail-${created.id}-`)));
  assert.equal(postcards[0].body.use_type, 'marketing');
  assert.equal(postcards[0].body.size, '4x6');
  assert.equal(postcards[0].body.from.company, 'Greenline Pest Control');
  assert.equal(postcards[0].body.merge_variables.promo_code, created.promo_code);
  assert.equal(postcards[0].body.metadata.fk_campaign_id, created.id);
  assert.deepEqual(pieces.map((piece) => piece.status), ['submitted', 'failed', 'submitted']);
  assert.equal(pieces[1].failure_message, 'to address is undeliverable');

  // The one card Lob refused is refunded: a third of what was paid.
  assert.equal(stripe.calls.refunds.length, 1);
  assert.equal(stripe.calls.refunds[0].input.payment_intent, 'pi_1');
  assert.equal(stripe.calls.refunds[0].input.amount, 179);
  assert.equal(sent.campaign.status, 'sent');
  assert.equal(sent.campaign.refunded_cents, 179);
  assert.equal(sent.campaign.submitted_count, 2);

  // Sending again mails nothing and refunds nothing more.
  const repeat = (await call(handler, { action: 'send', campaign_id: created.id })).body;
  assert.equal(repeat.done, true);
  assert.equal(lobApi.calls.filter((entry) => entry.url.endsWith('/postcards')).length, 3);
  assert.equal(stripe.calls.refunds.length, 1);

  // A card that fails after the mailing finished is refunded when the mailing is reopened, once.
  Object.assign(pieces[2], { status: 'failed' });
  Object.assign(base44.store.DirectMailCampaign.table[0], { last_error: 'A card could not be mailed after it was sent to print.' });
  const settled = (await call(handler, { action: 'send', campaign_id: created.id })).body;
  assert.equal(stripe.calls.refunds.length, 2);
  assert.equal(stripe.calls.refunds[1].input.amount, 179);
  assert.equal(settled.campaign.refunded_cents, 358);
  assert.equal(settled.campaign.last_error, '');
  await call(handler, { action: 'send', campaign_id: created.id });
  assert.equal(stripe.calls.refunds.length, 2);
  Object.assign(pieces[2], { status: 'submitted' });

  const detail = (await call(handler, { action: 'get_campaign', campaign_id: created.id })).body;
  assert.deepEqual(detail.summary, { total: 3, pending: 0, accepted: 2, in_transit: 0, delivered: 0, returned: 0, not_mailed: 1, needs_review: 0 });
  assert.equal(detail.problems[0].address, '9 Elm Dr, Las Cruces, NM, 88001');
  assert.deepEqual(detail.expected_delivery, { first: '2026-12-28', last: '2026-12-28' });
});

test('a workspace never mails the same mailbox twice, even across mailings', async () => {
  const base44 = fakeBase44({ user: manager, seed: { kits: [kit], designs: [approvedDesignSeed()] } });
  const lobApi = lobFake();
  const env = { ...liveEnv, DIRECT_MAIL_BILLING: 'off' };
  const handler = loadFunction(CAMPAIGN, { env, base44, fetchImpl: lobApi.fetchImpl, neonRows });
  const build = async (hashes) => {
    const campaign = (await call(handler, { action: 'create_campaign', design_id: 'design_ok', audience: { source: 'area', polygon: square } })).body.campaign;
    const added = (await call(handler, { action: 'add_recipients', campaign_id: campaign.id, recipients: hashes.map((hash) => ({ address_hash: hash })) })).body;
    return { campaign, added };
  };
  const first = await build(['h1', 'h2']);
  // Queued in a mailing that is going ahead counts as mailed for the next one.
  const second = await build(['h2', 'h3']);
  assert.equal(second.added.added, 1);
  assert.deepEqual(second.added.skipped, [{ address_hash: 'h2', reason: 'already_mailed' }]);

  // If the first mailing is cancelled, its homes are free again.
  await call(handler, { action: 'cancel', campaign_id: first.campaign.id });
  const third = await build(['h1']);
  assert.equal(third.added.added, 1);

  // Billing is off, so both go straight to ready and send without Stripe.
  assert.equal((await call(handler, { action: 'finalize_recipients', campaign_id: second.campaign.id })).body.campaign.status, 'ready');
  assert.equal((await call(handler, { action: 'finalize_recipients', campaign_id: third.campaign.id })).body.campaign.payment_status, 'not_required');
  assert.equal((await call(handler, { action: 'send', campaign_id: first.campaign.id })).body.error, 'not_ready');
  assert.equal((await call(handler, { action: 'send', campaign_id: second.campaign.id })).body.submitted, 1);

  // Last line of defence: a piece queued before another mailing sent that home is skipped at send time.
  base44.store.DirectMailPiece.table.push({ id: 'piece_race', manager_id: 'mgr1', campaign_id: third.campaign.id, address_hash: 'h3', mail_key: lob.directMailAddressKey(dbHomes[2]), status: 'pending', to_line1: '11 Oak Ave', to_city: 'Las Cruces', to_state: 'NM', to_zip: '88001' });
  const raced = (await call(handler, { action: 'send', campaign_id: third.campaign.id })).body;
  assert.equal(raced.submitted, 1);
  assert.equal(raced.skipped, 1);
  assert.equal(base44.store.DirectMailPiece.table.find((piece) => piece.id === 'piece_race').status, 'skipped');
  assert.equal(lobApi.calls.filter((entry) => entry.url.endsWith('/postcards') && entry.body.to.address_line1 === '11 Oak Ave').length, 1);
});

test('test-mode mail is never charged real money, and a mailing priced in test mode cannot go out live', async () => {
  const base44 = fakeBase44({ user: manager, seed: { kits: [kit], designs: [approvedDesignSeed()] } });
  const lobApi = lobFake();
  const testEnv = { ...liveEnv, LOB_API_KEY: 'test_secret' };
  const handler = loadFunction(CAMPAIGN, { env: testEnv, base44, fetchImpl: lobApi.fetchImpl, neonRows });
  assert.equal((await call(handler, { action: 'capability' })).body.payment_required, false);
  const campaign = (await call(handler, { action: 'create_campaign', design_id: 'design_ok', audience: { source: 'area', polygon: square } })).body.campaign;
  await call(handler, { action: 'add_recipients', campaign_id: campaign.id, recipients: [{ address_hash: 'h1' }] });
  const priced = (await call(handler, { action: 'finalize_recipients', campaign_id: campaign.id })).body.campaign;
  assert.equal(priced.status, 'ready');
  assert.equal(priced.lob_mode, 'test');

  const live = loadFunction(CAMPAIGN, { env: liveEnv, base44, fetchImpl: lobApi.fetchImpl, neonRows });
  assert.equal((await call(live, { action: 'send', campaign_id: campaign.id })).body.error, 'lob_mode_changed');
  assert.equal(lobApi.calls.length, 0);
  assert.equal((await call(handler, { action: 'send', campaign_id: campaign.id })).body.submitted, 1);
  assert.ok(lobApi.calls.every((entry) => entry.key === 'test_secret'));
});

test('a card Lob never confirms is flagged for review instead of being refunded or re-mailed blindly', async () => {
  const base44 = fakeBase44({ user: manager, seed: { kits: [kit], designs: [approvedDesignSeed()] } });
  let postcardCalls = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith('/templates')) return Response.json({ id: `tmpl_${Math.random().toString(36).slice(2)}` });
    postcardCalls += 1;
    return Response.json({}, { status: 503 });
  };
  const handler = loadFunction(CAMPAIGN, { env: { ...liveEnv, DIRECT_MAIL_BILLING: 'off' }, base44, fetchImpl, neonRows });
  const campaign = (await call(handler, { action: 'create_campaign', design_id: 'design_ok', audience: { source: 'area', polygon: square } })).body.campaign;
  await call(handler, { action: 'add_recipients', campaign_id: campaign.id, recipients: [{ address_hash: 'h1' }] });
  await call(handler, { action: 'finalize_recipients', campaign_id: campaign.id });
  let last;
  for (let attempt = 0; attempt < 4; attempt += 1) last = (await call(handler, { action: 'send', campaign_id: campaign.id })).body;
  assert.equal(postcardCalls, 4);
  assert.equal(last.done, true);
  assert.equal(base44.store.DirectMailPiece.table[0].status, 'needs_review');
  assert.equal(last.campaign.needs_review_count, 1);
  assert.equal(last.campaign.not_mailed_count, 0);
});

test('route audiences only accept homes that are on a route this workspace owns', async () => {
  const routes = [
    { id: 'r1', name: 'Mesilla', manager_id: 'mgr1', property_hashes: ['x1', 'x2'] },
    { id: 'r2', name: 'Other team', manager_id: 'mgr2', property_hashes: ['y1'] },
  ];
  const base44 = fakeBase44({ user: manager, routes, seed: { kits: [kit], designs: [approvedDesignSeed()] } });
  const handler = loadFunction(CAMPAIGN, { env: { ...liveEnv, DIRECT_MAIL_BILLING: 'off' }, base44, neonRows });
  const campaign = (await call(handler, { action: 'create_campaign', design_id: 'design_ok', audience: { source: 'routes', route_ids: ['r1'] }, recipient_mode: 'owner' })).body.campaign;
  const home = { address_hash: 'x1', route_id: 'r1', full_address: '77 Imported Ln, Las Cruces, NM, 88001', owner_full_name: 'PAT LEE' };
  const added = (await call(handler, { action: 'add_recipients', campaign_id: campaign.id, recipients: [home] })).body;
  assert.equal(added.added, 1);
  assert.equal(base44.store.DirectMailPiece.table[0].to_name, 'PAT LEE');
  assert.equal(base44.store.DirectMailPiece.table[0].route_id, 'r1');
  assert.equal((await call(handler, { action: 'add_recipients', campaign_id: campaign.id, recipients: [{ ...home, address_hash: 'zz' }] })).body.error, 'property_not_on_route');
  assert.equal((await call(handler, { action: 'add_recipients', campaign_id: campaign.id, recipients: [{ ...home, address_hash: 'y1', route_id: 'r2' }] })).body.error, 'route_not_in_campaign');

  const foreign = (await call(handler, { action: 'create_campaign', design_id: 'design_ok', audience: { source: 'routes', route_ids: ['r2'] } })).body.campaign;
  assert.equal((await call(handler, { action: 'add_recipients', campaign_id: foreign.id, recipients: [{ ...home, address_hash: 'y1', route_id: 'r2' }] })).body.error, 'route_not_in_workspace');
});

test('an unpaid mailing can be cancelled and its Checkout is closed; a paid one cannot', async () => {
  const base44 = fakeBase44({ user: manager, seed: { kits: [kit], designs: [approvedDesignSeed()] } });
  const stripe = stripeFake();
  const handler = loadFunction(CAMPAIGN, { env: liveEnv, base44, neonRows, stripe });
  const make = async () => {
    const campaign = (await call(handler, { action: 'create_campaign', design_id: 'design_ok', audience: { source: 'area', polygon: square } })).body.campaign;
    await call(handler, { action: 'add_recipients', campaign_id: campaign.id, recipients: [{ address_hash: campaign.id === 'camp_1' ? 'h1' : 'h3' }] });
    await call(handler, { action: 'finalize_recipients', campaign_id: campaign.id });
    await call(handler, { action: 'checkout', campaign_id: campaign.id });
    return campaign;
  };
  const first = await make();
  const cancelled = (await call(handler, { action: 'cancel', campaign_id: first.id })).body.campaign;
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(stripe.calls.expired, ['cs_1']);

  const second = await make();
  stripe.pay('cs_2');
  const refused = await call(handler, { action: 'cancel', campaign_id: second.id });
  assert.equal(refused.body.error, 'not_cancellable');
  assert.equal(base44.store.DirectMailCampaign.table.find((row) => row.id === second.id).status, 'ready');
});

// --- Lob webhook

function signedEvent(event, secret = 'whsec_live') {
  const body = JSON.stringify(event);
  const timestamp = '1766167200';
  return post(body, { 'lob-signature': createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex'), 'lob-signature-timestamp': timestamp });
}
const lobEvent = (id, type, reference = 'psc_abc', date = '2026-12-22T15:00:00Z') => ({ id, object: 'event', reference_id: reference, date_created: date, event_type: { id: type }, body: { id: reference } });

test('the Lob webhook rejects unsigned events and updates a piece from signed ones, once', async () => {
  const base44 = fakeBase44({ user: null, seed: { pieces: [{ id: 'p1', manager_id: 'mgr1', campaign_id: 'c1', mail_key: 'k', address_hash: 'h1', status: 'submitted', lob_postcard_id: 'psc_abc' }] } });
  const handler = loadFunction(WEBHOOK, { env: { LOB_WEBHOOK_SECRET: 'whsec_test, whsec_live' }, base44 });
  const piece = base44.store.DirectMailPiece.table[0];

  assert.equal((await handler(post(JSON.stringify(lobEvent('evt_1', 'postcard.delivered'))))).status, 401);
  assert.equal((await handler(signedEvent(lobEvent('evt_1', 'postcard.delivered'), 'wrong_secret'))).status, 401);
  assert.equal(piece.status, 'submitted');

  assert.equal((await handler(signedEvent(lobEvent('evt_2', 'postcard.in_transit')))).status, 200);
  assert.equal(piece.status, 'in_transit');
  assert.equal(piece.last_event_type, 'postcard.in_transit');
  assert.equal(base44.store.DirectMailEvent.table.length, 1);
  assert.equal(base44.store.DirectMailEvent.table[0].manager_id, 'mgr1');

  // A replay of the same event is acknowledged and stored once.
  assert.deepEqual(await (await handler(signedEvent(lobEvent('evt_2', 'postcard.in_transit')))).json(), { received: true, duplicate: true });
  assert.equal(base44.store.DirectMailEvent.table.length, 1);

  await handler(signedEvent(lobEvent('evt_3', 'postcard.delivered', 'psc_abc', '2026-12-24T15:00:00Z')));
  // A late scan never moves a delivered card backwards.
  await handler(signedEvent(lobEvent('evt_4', 'postcard.processed_for_delivery', 'psc_abc', '2026-12-23T15:00:00Z')));
  assert.equal(piece.status, 'delivered');
  assert.equal(piece.last_event_type, 'postcard.delivered');
  assert.equal(base44.store.DirectMailEvent.table.length, 3);

  // A card that fails after a paid mailing finished flags the mailing so its refund is settled.
  base44.store.DirectMailCampaign.table.push({ id: 'c1', manager_id: 'mgr1', status: 'sent', payment_status: 'paid', last_error: '' });
  base44.store.DirectMailPiece.table.push({ id: 'p2', manager_id: 'mgr1', campaign_id: 'c1', mail_key: 'k2', address_hash: 'h2', status: 'submitted', lob_postcard_id: 'psc_late' });
  await handler(signedEvent(lobEvent('evt_7', 'postcard.failed', 'psc_late')));
  assert.equal(base44.store.DirectMailPiece.table[1].status, 'failed');
  assert.match(base44.store.DirectMailCampaign.table[0].last_error, /settle its refund/);

  // Proofs and other products are acknowledged so Lob stops retrying, and change nothing.
  assert.deepEqual(await (await handler(signedEvent(lobEvent('evt_5', 'postcard.delivered', 'psc_proof')))).json(), { received: true, ignored: 'unknown_postcard' });
  assert.deepEqual(await (await handler(signedEvent(lobEvent('evt_6', 'letter.delivered', 'ltr_1')))).json(), { received: true, ignored: 'not_a_postcard' });
});

test('the Lob webhook refuses everything until its secret is configured', async () => {
  const handler = loadFunction(WEBHOOK, { env: {}, base44: fakeBase44({ user: null }) });
  assert.equal((await handler(signedEvent(lobEvent('evt_1', 'postcard.delivered')))).status, 503);
});

// --- Stripe webhook

function loadStripeWebhook({ base44, event }) {
  const path = 'base44/functions/stripeWebhook/entry.ts';
  const transpiled = ts.transpileModule(readSource(path), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }, fileName: path });
  let handler;
  vm.runInNewContext(transpiled.outputText.replace(/^import .*;\s*$/gm, ''), {
    console: { ...console, error: () => {}, warn: () => {}, log: () => {} },
    createClientFromRequest: () => base44,
    Stripe: class { constructor() { return { webhooks: { constructEventAsync: async () => event } }; } },
    Deno: { env: { get: () => 'test_secret' }, serve: (registered) => { handler = registered; } },
    Request, Response, URL,
  }, { filename: path });
  return handler;
}

test('the Stripe webhook marks a paid mailing ready, and ignores sessions that do not match it', async () => {
  const campaign = { id: 'camp_9', manager_id: 'mgr1', status: 'awaiting_payment', payment_status: 'unpaid', amount_cents: 537, stripe_checkout_session_id: 'cs_9' };
  const session = {
    id: 'cs_9', mode: 'payment', payment_status: 'paid', amount_subtotal: 537, amount_total: 580, payment_intent: 'pi_9', customer: 'cus_1',
    metadata: { base44_user_id: 'mgr1', checkout_intent: 'direct_mail_campaign', direct_mail_campaign_id: 'camp_9' },
  };
  const run = async (sessionChanges = {}, campaignChanges = {}) => {
    const base44 = fakeBase44({ user: null, seed: { campaigns: [{ ...campaign, ...campaignChanges }] } });
    const handler = loadStripeWebhook({ base44, event: { id: 'evt_1', type: 'checkout.session.completed', data: { object: { ...session, ...sessionChanges } } } });
    const response = await handler(new Request('https://fn.test/stripe', { method: 'POST', headers: { 'stripe-signature': 'sig' }, body: '{}' }));
    return { status: response.status, campaign: base44.store.DirectMailCampaign.table[0] };
  };

  const paid = await run();
  assert.equal(paid.status, 200);
  assert.equal(paid.campaign.status, 'ready');
  assert.equal(paid.campaign.payment_status, 'paid');
  assert.equal(paid.campaign.stripe_payment_intent_id, 'pi_9');
  assert.equal(paid.campaign.amount_paid_cents, 580);

  // None of these may mark the mailing paid, and none may make Stripe retry forever.
  for (const [sessionChanges, campaignChanges] of [
    [{ payment_status: 'unpaid' }, {}],
    [{ id: 'cs_other' }, {}],
    [{ amount_subtotal: 100, amount_total: 100 }, {}],
    [{}, { manager_id: 'mgr2' }],
    [{}, { status: 'cancelled' }],
    [{ metadata: { ...session.metadata, direct_mail_campaign_id: 'camp_missing' } }, {}],
  ]) {
    const result = await run(sessionChanges, campaignChanges);
    assert.equal(result.status, 200);
    assert.notEqual(result.campaign.payment_status, 'paid');
  }
});

// ---------------------------------------------------------------------------
// Legibility and fit

test('text on a gradient is chosen against both ends, so a dark brand color gets white words', () => {
  assert.equal(design.textColorOnAll(['#1B5E20', '#0E2F10']), '#FFFFFF');
  assert.equal(design.textColorOnAll(['#FDE68A', '#FFFFFF']), '#111111');
  const front = design.renderPostcardHtml(goodDesign(), 'front');
  assert.match(front, /color: #FFFFFF;"><div class="cell"><div style="vertical-align: bottom;">/);
  // A gradient that runs from light to dark cannot carry readable words end to end.
  const harsh = design.applyPostcardOperations(goodDesign(), [{ tool: 'set_background', type: 'gradient', color: '#FFFFFF', color2: '#000000' }]).design;
  assert.ok(design.validatePostcardDesign(harsh).warnings.some((warning) => warning.code === 'gradient_contrast'));
});

test('the split layout without a photo warns and fills its right side with the accent color', () => {
  const split = goodDesign('6x9', [{ tool: 'set_layout', layout: 'split_photo' }]);
  const result = design.validatePostcardDesign(split);
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((warning) => warning.code === 'split_needs_photo'));
  assert.match(design.renderPostcardHtml(split, 'front'), /background-color: #F9A825;"><\/div>/);
});

test('a headline is sized so its longest word fits the box instead of being cut off', () => {
  const sizeOf = (card) => Number(design.renderPostcardHtml(card, 'front').match(/class="heading" style="font-size: ([\d.]+)pt; line-height: 1\.06;"/)[1]);
  const short = goodDesign('4x6', [{ tool: 'set_layout', layout: 'split_photo' }, { tool: 'set_text', slot: 'headline', text: 'Hi there, new neighbor' }]);
  const long = goodDesign('4x6', [{ tool: 'set_layout', layout: 'split_photo' }, { tool: 'set_text', slot: 'headline', text: 'Congratulations, homeowners!' }]);
  assert.ok(sizeOf(long) < sizeOf(short));
  // 16 characters at 0.68 em each must fit the 3.5in-scaled column.
  const columnPt = design.postcardLayoutBoxes(long, 'front').find((box) => box.id === 'words').w * 72;
  assert.ok('Congratulations,'.length * 0.68 * sizeOf(long) <= columnPt + 0.5);
});

test('two Checkout clicks at once land on the same session instead of opening a second one', async () => {
  const base44 = fakeBase44({ user: { ...manager, stripe_customer_id: 'cus_1' }, seed: { kits: [kit], designs: [approvedDesignSeed()] } });
  const stripe = stripeFake();
  const handler = loadFunction(CAMPAIGN, { env: liveEnv, base44, neonRows, stripe });
  const campaign = (await call(handler, { action: 'create_campaign', design_id: 'design_ok', audience: { source: 'area', polygon: square } })).body.campaign;
  await call(handler, { action: 'add_recipients', campaign_id: campaign.id, recipients: [{ address_hash: 'h1' }] });
  await call(handler, { action: 'finalize_recipients', campaign_id: campaign.id });

  // The other click already holds Stripe's idempotency key and saves its session while this one waits.
  const create = stripe.checkout.sessions.create;
  stripe.checkout.sessions.create = async (input, options) => {
    const winner = await create(input, options);
    base44.store.DirectMailCampaign.table[0].stripe_checkout_session_id = winner.id;
    throw Object.assign(new Error('Keys for idempotent requests can only be used while the original request is finished.'), { code: 'idempotency_key_in_use' });
  };
  const second = await call(handler, { action: 'checkout', campaign_id: campaign.id });
  assert.equal(second.status, 200);
  assert.equal(second.body.url, 'https://checkout.stripe.test/cs_1');

  // With nothing saved yet, the click is told to wait rather than given a second session.
  base44.store.DirectMailCampaign.table[0].stripe_checkout_session_id = '';
  stripe.checkout.sessions.create = async () => { throw Object.assign(new Error('in use'), { type: 'StripeIdempotencyError' }); };
  const waiting = await call(handler, { action: 'checkout', campaign_id: campaign.id });
  assert.equal(waiting.status, 409);
  assert.equal(waiting.body.error, 'checkout_in_progress');
});
