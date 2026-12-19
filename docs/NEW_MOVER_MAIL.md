# New Mover Mail

Postcards designed, priced, printed and mailed from inside FirstKnock, through Lob. A manager picks the homes, designs a card by describing it, approves a print proof, pays per card, and FirstKnock submits one postcard per home and tracks it to the mailbox.

It lives in **Analytics → Direct Mail → Postcards**. The original address-book export is still there under **Address book**.

This is the FirstKnock build of the "New Mover Mail" guide (Dec 19, 2026). The guide was written for Milecraft; here the customer is a FirstKnock workspace and nothing depends on Milecraft. What is built, what is deliberately different, and what is left for later are listed at the end.

## The flow

| Step | Manager | FirstKnock |
|---|---|---|
| 1. Audience | Draws an area, picks a completed pull, or picks saved routes. Narrows by move-in window and home type. | Counts the workspace's own homes that match, leaves out mailboxes already mailed, shows the all-in price. Counting is free. |
| 2. Postcard | Chats with the designer ("spring termite special, $50 off") or edits fields directly. | Applies validated operations to a design document, runs the print-spec validator, shows the exact HTML Lob will print. |
| 3. Proof | Requests a proof, opens the PDF, approves it. | Renders the card through Lob with a **test key**. Approval binds to that exact version; any later edit needs a new proof. |
| 4. Pay and send | Confirms, pays in Stripe Checkout. | Freezes and prices the recipient list, takes payment, then submits one Lob postcard per home with an idempotency key. |
| 5. Track | Opens the mailing. | Lob's webhooks move each piece: sent to print, in transit, delivered, returned. Cards that could not be mailed are refunded. |

Order is enforced on the server (`directMailCampaign`), not in the browser:

```
building → awaiting_payment → ready → sending → sent        (or cancelled before payment)
```

## Where homes come from

FirstKnock pays for every property it pulls, so a mailing never triggers a pull on its own. The manager chooses one of three sources:

- **Draw an area.** Homes already in the workspace's Neon data inside a freehand polygon. Defaults to single-family and townhomes that sold in the last 90 days.
- **Use a pull.** Every home from one completed Precision pull. To mail an area that has not been pulled, the screen links to the normal pull on the map (which uses Precision credits); the finished pull then appears in this list.
- **Saved routes.** Homes on routes the workspace owns, including imported routes.

For areas and pulls the browser only names homes; the addresses that are printed are read from Neon for the signed-in manager's own workspace. For routes, every home must be on a route the account owns, the same rule as the address-book export.

Homes the team marked Sold, Not interested or Do not knock are left out by default.

## Guard rails

- **Never the same mailbox twice.** A workspace's pieces are keyed by normalized address. A home is refused when it is added and checked again just before it is submitted. A cancelled mailing frees its homes.
- **Never mailed twice by a retry.** Every Lob postcard request carries `Idempotency-Key = fkmail-<mailing>-<hash of mailbox>`.
- **Nothing is sent before payment** when payment is required. The server confirms the Checkout session with Stripe (session, mailing, owner and amount must all match) and the Stripe webhook does the same for a customer who pays and closes the tab.
- **Real money is never taken for mail that is not printed.** With a Lob test key, a mailing is only charged when Stripe is in test mode too, so the whole flow can be rehearsed with test cards.
- **A mailing priced in test mode cannot go out on a live key** (and the reverse). Changing `LOB_API_KEY` between pricing and sending stops the send.
- **Proofs only ever use a test key.** A live key is never used to render a proof.
- **Refunds.** A paid card Lob refuses (undeliverable address) or that is skipped as a duplicate is refunded automatically, as its share of what was charged, tax included. A card Lob never confirmed after four attempts is marked *Needs review* and is neither refunded nor re-sent blindly.
- **No personal data on the artwork.** Lob does not allow a recipient's name or address outside the address block, so designs cannot contain `{{ }}` placeholders; the only merge variables are the campaign's phone number and promo code.
- **Access.** Same switch as the address-book export: manager accounts listed in `LOB_DIRECT_MAIL_ALLOWED_EMAILS`.

## The designer

A design is a JSON document (`base44/shared/postcardDesign.js`), never free-form HTML:

```json
{
  "size": "6x9",
  "brand": { "business_name": "…", "primary": "#1B5E20", "accent": "#F9A825", "phone": "…", "logo": { "url": "…" } },
  "front": { "layout": "hero_photo", "background": { "type": "gradient" }, "headline": "…", "subhead": "…", "offer": { "text": "$50 OFF", "detail": "…", "style": "burst" } },
  "back": { "message": "…", "bullets": ["…"], "cta": { "show_phone": true, "show_website": true, "show_promo": true }, "disclaimer": "" }
}
```

It changes only through eight operations (`set_size`, `set_layout`, `set_text`, `set_bullets`, `set_offer`, `set_background`, `set_brand`, `set_cta`). The AI designer returns operations; the edit form produces the same operations. Each saved change is a new version, and the last 15 can be undone.

One designer turn (`base44/shared/postcardDesigner.js`): the manager's message, the current design, the brand kit and the uploaded assets go to the model, which answers with a short reply, operations and suggestions. The server applies them, validates, and if anything fails sends the problems back once for repair.

**Print-spec validator** (deterministic, same code in the browser and on the server). Dimensions are Lob's published postcard specs, checked December 2026:

| Check | Rule |
|---|---|
| Sizes | 4x6 and 6x9. Artwork is built at bleed size: 6.25 × 4.25 in and 9.25 × 6.25 in. |
| Safe zone | Words and logos stay 1/8 in inside the trim edge (1/4 in from the artwork edge). |
| Ink-free zone | 4x6: 3.2835 × 2.375 in. 6x9: 4 × 2.375 in. Both 0.275 in from the right and 0.25 in from the bottom of the artwork. Nothing is placed there. |
| Personal data | No `{{ }}` placeholders in any text. |
| Photos | Rejected below 150 dpi at print size, warned below 300. |
| House rules | Headline ≤ 8 words; front ≤ 28 words; per-size limits on the back; a phone number or website on the back; text color chosen for contrast. |

**Renderer.** Fixed layouts (three fronts, one back) in absolutely positioned inches, which is what Lob recommends for HTML. Google web fonts, https images. Headlines and offers are sized so the longest word always fits.

Not included: stock-photo search and AI image generation. Generated images are about 1024 px, which is 110 dpi on a 6x9, so they would fail the print check. Managers upload their own logo and photos; the upload is measured in the browser so the dpi check has real numbers.

## Setup

1. **Lob keys** (Base44 → Secrets)
   - `LOB_API_KEY`: the key mailings are sent with. Start with the `test_…` key.
   - `LOB_TEST_API_KEY`: a `test_…` key for proofs. Only needed once `LOB_API_KEY` is live.
   - In Lob, set a default *mail use type* or leave it: every request declares `use_type: marketing`.
2. **Who can use it**: `LOB_DIRECT_MAIL_ALLOWED_EMAILS` (comma-separated manager emails, or `*`).
3. **Lob webhook** (Lob dashboard → Webhooks, once per environment): point it at the `lobWebhook` function's URL, subscribe to the `postcard.*` events, and put the webhook's secret in `LOB_WEBHOOK_SECRET` (comma-separate the test and live secrets to accept both). Lob only sends USPS tracking events in the live environment.
4. **Stripe**: uses the existing `STRIPE_SECRET_KEY` and the existing `stripeWebhook` endpoint (`checkout.session.completed`). Nothing new to configure.
5. **Prices** (optional): `DIRECT_MAIL_PRICE_CENTS_4X6`, `DIRECT_MAIL_PRICE_CENTS_6X9`. Defaults are the guide's Starter placeholders, **$1.79** and **$2.19**; set real ones once Lob quotes its per-piece cost.
6. **Billing off** (optional): `DIRECT_MAIL_BILLING=off` sends without charging in the app, for pilots invoiced by hand.

### Going live

1. With the test keys, run a mailing end to end: proof, approve, pay with a Stripe test card, send. Check the postcards in Lob's test dashboard.
2. Switch `LOB_API_KEY` to the live key and add `LOB_TEST_API_KEY`. From here every send prints and mails real postcards and is charged.
3. Send one small live mailing to addresses you control before opening it to customers.

## Data model

| Entity | Holds |
|---|---|
| `DirectMailBrandKit` | One per workspace: business name, contact details, colors, fonts, uploaded logo and photos, return address. |
| `DirectMailDesign` | The design document, its version history and conversation, the latest proof, the approval, Lob template IDs for proofs. |
| `DirectMailCampaign` | One mailing: design snapshot, audience, price, payment, Lob templates, counts, refund. |
| `DirectMailPiece` | One postcard to one home: address snapshot, mailbox key, status, Lob postcard ID, idempotency key. |
| `DirectMailEvent` | Raw Lob webhook events, stored once each. |

Every Lob postcard carries `metadata`: `fk_workspace_id`, `fk_campaign_id`, `fk_piece_id`, `fk_design_hash`, so Lob usage can be reconciled per workspace.

## Code map

| | |
|---|---|
| `base44/shared/postcardDesign.js` | Design document, operations, validator, geometry, renderer |
| `base44/shared/postcardDesigner.js` | Designer prompt, response schema, the turn-and-repair loop |
| `base44/shared/newMoverMail.js` | Audience selection, pricing, payment rules, Lob request, tracking, webhook signatures |
| `base44/shared/lobClient.js` | Lob HTTP calls and how each failure may be retried |
| `base44/functions/directMailStudio` | Brand kit, designs, chat, edit, undo, proof, approve |
| `base44/functions/directMailCampaign` | Audience preview, mailing lifecycle, Checkout, sending, tracking |
| `base44/functions/lobWebhook` | Signed Lob events → piece status |
| `base44/functions/stripeWebhook` | One added branch: marks a paid mailing ready |
| `src/components/analytics/mail/` | The screens |
| `src/lib/mailCampaignFlow.js`, `src/lib/postcardEdits.js` | Chunked build/send loops; edit form ↔ operations |
| `test/new-mover-mail.test.mjs`, `test/new-mover-mail-client.test.mjs` | Tests for all of the above |

## Against the build guide

| Guide | Here |
|---|---|
| Map-drawn targeting, live counts, suppression | Built. Audience comes from homes already pulled, or one pull, or routes. |
| Chat-style designer on structured JSON, validator, undo | Built. Layout library: three fronts, one back, 4x6 and 6x9. |
| `render_preview()` so the model checks its own work | Not built: it needs a headless browser on the server. The validator is deterministic and the proof is Lob's own render. |
| Stock and AI images | Not built (see above). Uploads only. |
| Lob templates, test-key proofs, per-piece Postcards API, idempotency, metadata | Built. |
| Charge before send, automatic credit for failed pieces | Built with Stripe Checkout and automatic partial refunds. |
| Webhooks and tracking | Built. |
| Address verification before charging | Addresses are validated for completeness before pricing. Lob's deliverability check happens at submission and failures are refunded. A pre-charge Lob verification pass is a follow-up. |
| Promo code attribution | A promo code per mailing can be printed. Call-tracking numbers and QR codes are Phase 2. |
| Always-On weekly sends, subscription tiers, spend caps, prepaid wallet | Phase 2, not built. Sending is driven from the open tab and resumes where it stopped. |
| Territory exclusivity, route-density suggestions, responders into door-knock routes | Phase 3, not built. |
| Monthly Lob-vs-Stripe reconciliation job | Not built. The metadata needed for it is on every piece. |

## Open questions from the guide that still apply

- **Data license.** Whether FirstKnock's upstream new-mover data (BatchData, RentCast) may be used for direct mail and resold as part of a per-card price. The guide calls this the biggest blocker; it needs a contract review before customers are charged.
- **Lob plan and per-piece cost** at projected volume, which sets the real prices.
- **Content liability** when many businesses' brands print through FirstKnock's Lob account: terms of service, and whether first mailings per workspace should be reviewed by a person.
