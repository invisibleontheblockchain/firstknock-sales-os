import { normalizePostcardDesign } from '../../base44/shared/postcardDesign.js';

// The "edit the card yourself" form. It works on a flat draft of the design
// and turns whatever changed into the same operations the AI designer uses, so
// a typed edit and a chat edit are saved, validated and undone the same way.

/** A flat, form-friendly copy of a design. */
export function draftFromDesign(input) {
  const design = normalizePostcardDesign(input);
  return {
    size: design.size,
    layout: design.front.layout,
    headline: design.front.headline,
    subhead: design.front.subhead,
    offerText: design.front.offer.text,
    offerDetail: design.front.offer.detail,
    offerStyle: design.front.offer.style,
    backgroundType: design.front.background.type,
    backgroundColor: design.front.background.color,
    backgroundColor2: design.front.background.color2,
    backgroundAssetId: design.front.background.image?.asset_id || '',
    overlay: design.front.background.overlay,
    message: design.back.message,
    bullets: design.back.bullets.join('\n'),
    disclaimer: design.back.disclaimer,
    showPhone: design.back.cta.show_phone,
    showWebsite: design.back.cta.show_website,
    showPromo: design.back.cta.show_promo,
    businessName: design.brand.business_name,
    phone: design.brand.phone,
    website: design.brand.website,
    primary: design.brand.primary,
    accent: design.brand.accent,
    fontHeading: design.brand.font_heading,
    fontBody: design.brand.font_body,
    logoAssetId: design.brand.logo?.asset_id || '',
  };
}

function bulletItems(text) {
  return String(text || '').split('\n').map((line) => line.replace(/^\s*[-•*]\s*/, '').trim()).filter(Boolean);
}

/** The operations that turn `design` into what the draft shows. Empty when nothing changed. */
export function operationsFromDraft(input, draft) {
  const base = draftFromDesign(input);
  const changed = (key) => draft[key] !== base[key];
  const operations = [];

  if (changed('size')) operations.push({ tool: 'set_size', size: draft.size });
  if (changed('layout')) operations.push({ tool: 'set_layout', layout: draft.layout });
  for (const [key, slot] of [['headline', 'headline'], ['subhead', 'subhead'], ['message', 'message'], ['disclaimer', 'disclaimer']]) {
    if (changed(key)) operations.push({ tool: 'set_text', slot, text: String(draft[key] ?? '') });
  }
  if (bulletItems(draft.bullets).join('\n') !== bulletItems(base.bullets).join('\n')) {
    operations.push({ tool: 'set_bullets', items: bulletItems(draft.bullets) });
  }
  if (changed('offerText') || changed('offerDetail') || changed('offerStyle')) {
    operations.push({ tool: 'set_offer', text: String(draft.offerText ?? ''), detail: String(draft.offerDetail ?? ''), style: draft.offerStyle });
  }

  const background = { tool: 'set_background' };
  // A photo is chosen first so switching to "photo" has something to show.
  if (changed('backgroundAssetId') && draft.backgroundAssetId) background.asset_id = draft.backgroundAssetId;
  if (changed('backgroundType')) background.type = draft.backgroundType;
  if (changed('backgroundColor')) background.color = draft.backgroundColor;
  if (changed('backgroundColor2')) background.color2 = draft.backgroundColor2;
  if (changed('overlay')) background.overlay = Number(draft.overlay);
  if (Object.keys(background).length > 1) operations.push(background);

  const cta = { tool: 'set_cta' };
  if (changed('showPhone')) cta.show_phone = draft.showPhone === true;
  if (changed('showWebsite')) cta.show_website = draft.showWebsite === true;
  if (changed('showPromo')) cta.show_promo = draft.showPromo === true;
  if (Object.keys(cta).length > 1) operations.push(cta);

  const brand = { tool: 'set_brand' };
  for (const [key, field] of [
    ['businessName', 'business_name'], ['phone', 'phone'], ['website', 'website'], ['primary', 'primary'],
    ['accent', 'accent'], ['fontHeading', 'font_heading'], ['fontBody', 'font_body'], ['logoAssetId', 'logo_asset_id'],
  ]) {
    if (changed(key)) brand[field] = String(draft[key] ?? '');
  }
  if (Object.keys(brand).length > 1) operations.push(brand);

  return operations;
}

/** The set_brand operation that copies a saved brand kit onto a card. */
export function brandOperationFromKit(kit = {}) {
  const operation = { tool: 'set_brand' };
  for (const key of ['business_name', 'phone', 'website', 'primary', 'accent', 'font_heading', 'font_body']) {
    if (kit[key]) operation[key] = String(kit[key]);
  }
  if (kit.logo_asset_id) operation.logo_asset_id = String(kit.logo_asset_id);
  return Object.keys(operation).length > 1 ? operation : null;
}

/** Natural pixel size of an image file, read in the browser before upload. */
export function readImageSize(file, { createUrl = (blob) => URL.createObjectURL(blob), revokeUrl = (url) => URL.revokeObjectURL(url), ImageClass = globalThis.Image } = {}) {
  return new Promise((resolve, reject) => {
    const url = createUrl(file);
    const image = new ImageClass();
    image.onload = () => {
      revokeUrl(url);
      resolve({ width: image.naturalWidth, height: image.naturalHeight });
    };
    image.onerror = () => {
      revokeUrl(url);
      reject(new Error('That file could not be read as an image.'));
    };
    image.src = url;
  });
}
