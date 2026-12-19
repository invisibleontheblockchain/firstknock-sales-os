/**
 * Postcard designs for New Mover Mail.
 *
 * A design is a small JSON document, never free-form HTML. The designer (the
 * AI in the chat, or a manager editing a field) changes it only through the
 * operations below; a deterministic validator checks it against Lob's print
 * rules; and a deterministic renderer turns it into the HTML Lob prints. That
 * is what makes a design undoable, checkable and identical between the live
 * preview, the proof and the mailed card.
 *
 * Everything here is pure (no Deno, Node or browser imports) so the browser
 * preview, the Base44 functions and node:test all run the same code.
 *
 * Print rules come from Lob's postcard specs
 * (help.lob.com -> mail piece design specs -> postcards), checked Dec 2026:
 *   - artwork is built 1/8" larger than the trim size on every edge (bleed)
 *   - text and key artwork stay 1/8" inside the trim edge (safe zone)
 *   - the back keeps an ink-free zone for the address block and postage:
 *       4x6:   3.2835" x 2.375", 0.275" from the right and 0.25" from the
 *              bottom of the bleed artwork
 *       other: 4" x 2.375", same offsets
 *   - no personal information outside the ink-free zone
 */

export const POSTCARD_DESIGN_SCHEMA = 1;

export const POSTCARD_BLEED_IN = 0.125;
export const POSTCARD_SAFE_IN = 0.125;
/** Lob asks for 300 dpi at print size. Below this a photo is visibly soft. */
export const POSTCARD_MIN_DPI = 300;
/** Below this a photo prints blurry enough that the card is not worth mailing. */
export const POSTCARD_REJECT_DPI = 150;

// Inches, long edge first. `bleed` is the size of the HTML page sent to Lob.
export const POSTCARD_SIZES = Object.freeze({
    '4x6': Object.freeze({
        id: '4x6',
        label: '4 × 6 in',
        trim: Object.freeze({ w: 6, h: 4 }),
        bleed: Object.freeze({ w: 6.25, h: 4.25 }),
        inkFree: Object.freeze({ w: 3.2835, h: 2.375, right: 0.275, bottom: 0.25 }),
        mailType: 'usps_first_class',
    }),
    '6x9': Object.freeze({
        id: '6x9',
        label: '6 × 9 in',
        trim: Object.freeze({ w: 9, h: 6 }),
        bleed: Object.freeze({ w: 9.25, h: 6.25 }),
        inkFree: Object.freeze({ w: 4, h: 2.375, right: 0.275, bottom: 0.25 }),
        mailType: 'usps_first_class',
    }),
});
export const POSTCARD_SIZE_IDS = Object.freeze(Object.keys(POSTCARD_SIZES));
export const DEFAULT_POSTCARD_SIZE = '6x9';

export const POSTCARD_FRONT_LAYOUTS = Object.freeze({
    hero_photo: 'Full-card photo or color with the headline bottom-left and the offer on the right',
    bold_offer: 'Solid color with one very large offer in the middle',
    split_photo: 'Brand-color panel with the words on the left, photo on the right (needs an uploaded photo)',
});
export const POSTCARD_BACK_LAYOUTS = Object.freeze({
    message_left: 'Message and bullet points on the left, call to action above the address block',
});
export const POSTCARD_OFFER_STYLES = Object.freeze(['burst', 'ribbon', 'coupon', 'none']);
export const POSTCARD_BACKGROUND_TYPES = Object.freeze(['color', 'gradient', 'photo']);

// Google web fonts, which Lob's renderer loads by URL.
export const POSTCARD_HEADING_FONTS = Object.freeze(['Montserrat', 'Poppins', 'Oswald', 'Bebas Neue', 'Playfair Display', 'Merriweather']);
export const POSTCARD_BODY_FONTS = Object.freeze(['Inter', 'Open Sans', 'Lato', 'Roboto', 'Source Sans 3']);

// Values filled in per mailing. They are campaign-wide, never personal: Lob
// does not allow a recipient's name or address outside the address block.
export const POSTCARD_MERGE_VARIABLES = Object.freeze(['phone', 'promo_code']);

const TEXT_LIMITS = Object.freeze({
    '4x6': Object.freeze({ message: 150, bullets: 3, bullet: 30, disclaimer: 90 }),
    '6x9': Object.freeze({ message: 280, bullets: 4, bullet: 38, disclaimer: 140 }),
});
export const POSTCARD_LIMITS = Object.freeze({
    business_name: 60,
    headline: 48,
    headline_words: 8,
    subhead: 70,
    offer_text: 12,
    offer_detail: 30,
    front_words: 28,
    phone: 24,
    website: 60,
    bySize: TEXT_LIMITS,
});

const DEFAULT_PRIMARY = '#14532D';
const DEFAULT_ACCENT = '#FACC15';

// ---------------------------------------------------------------------------
// Small helpers

function clean(value, max = 500) {
    return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function clamp(value, min, max, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, number));
}

function oneOf(value, allowed, fallback) {
    return allowed.includes(value) ? value : fallback;
}

export function normalizeHexColor(value, fallback = '') {
    const text = String(value ?? '').trim();
    const short = text.match(/^#?([0-9a-f])([0-9a-f])([0-9a-f])$/i);
    if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toUpperCase();
    const long = text.match(/^#?([0-9a-f]{6})$/i);
    return long ? `#${long[1].toUpperCase()}` : fallback;
}

function rgb(hex) {
    const value = normalizeHexColor(hex, '#000000');
    return [1, 3, 5].map((start) => parseInt(value.slice(start, start + 2), 16));
}

/** WCAG relative luminance of a hex color. */
export function relativeLuminance(hex) {
    const [r, g, b] = rgb(hex).map((channel) => {
        const value = channel / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two hex colors, 1 to 21. */
export function contrastRatio(first, second) {
    const a = relativeLuminance(first);
    const b = relativeLuminance(second);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** White or near-black, whichever reads better on the given color. */
export function textColorOn(background) {
    return contrastRatio('#FFFFFF', background) >= contrastRatio('#111111', background) ? '#FFFFFF' : '#111111';
}

/** White or near-black, whichever keeps the most contrast across every color given. */
export function textColorOnAll(backgrounds) {
    const worst = (text) => Math.min(...backgrounds.map((background) => contrastRatio(text, background)));
    return worst('#FFFFFF') >= worst('#111111') ? '#FFFFFF' : '#111111';
}

function mixColors(first, second) {
    const a = rgb(first);
    const b = rgb(second);
    return `#${a.map((channel, index) => Math.round((channel + b[index]) / 2).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}

function httpsUrl(value) {
    const text = String(value ?? '').trim();
    if (!/^https:\/\/[^\s"'<>\\]+$/i.test(text) || text.length > 1000) return '';
    return text;
}

function normalizeImage(input) {
    const url = httpsUrl(input?.url);
    if (!url) return null;
    const image = { url };
    const width = Math.floor(Number(input?.width));
    const height = Math.floor(Number(input?.height));
    if (width > 0 && height > 0 && width < 40000 && height < 40000) {
        image.width = width;
        image.height = height;
    }
    const assetId = clean(input?.asset_id, 64);
    if (assetId) image.asset_id = assetId;
    return image;
}

export function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function wordCount(text) {
    return clean(text, 2000).split(' ').filter(Boolean).length;
}

// ---------------------------------------------------------------------------
// The design document

/** A blank, valid design for a business, ready for the designer to change. */
export function defaultPostcardDesign({ size = DEFAULT_POSTCARD_SIZE, brand = {} } = {}) {
    return normalizePostcardDesign({
        size,
        brand,
        front: {
            layout: 'hero_photo',
            background: { type: 'gradient' },
            headline: 'Welcome to the neighborhood!',
            subhead: 'A local offer for our newest neighbors',
            offer: { text: '', detail: '', style: 'burst' },
        },
        back: {
            layout: 'message_left',
            message: 'Hi neighbor, we help homes on your street every week and would love to help yours.',
            bullets: [],
            cta: { show_phone: true, show_website: true, show_promo: false },
            disclaimer: '',
        },
    });
}

/**
 * Coerces anything into a well-formed design: known keys only, known enum
 * values, bounded text, https image URLs, hex colors. It does not judge the
 * design; validatePostcardDesign does that.
 */
export function normalizePostcardDesign(input = {}) {
    const size = oneOf(input?.size, POSTCARD_SIZE_IDS, DEFAULT_POSTCARD_SIZE);
    const limits = TEXT_LIMITS[size];
    const brandIn = input?.brand || {};
    const frontIn = input?.front || {};
    const backIn = input?.back || {};
    const backgroundIn = frontIn.background || {};
    const offerIn = frontIn.offer || {};
    const ctaIn = backIn.cta || {};

    const primary = normalizeHexColor(brandIn.primary, DEFAULT_PRIMARY);
    const accent = normalizeHexColor(brandIn.accent, DEFAULT_ACCENT);
    const image = normalizeImage(backgroundIn.image);
    let backgroundType = oneOf(backgroundIn.type, POSTCARD_BACKGROUND_TYPES, 'gradient');
    if (backgroundType === 'photo' && !image) backgroundType = 'gradient';

    return {
        schema: POSTCARD_DESIGN_SCHEMA,
        size,
        brand: {
            business_name: clean(brandIn.business_name, POSTCARD_LIMITS.business_name),
            logo: normalizeImage(brandIn.logo),
            primary,
            accent,
            font_heading: oneOf(brandIn.font_heading, POSTCARD_HEADING_FONTS, POSTCARD_HEADING_FONTS[0]),
            font_body: oneOf(brandIn.font_body, POSTCARD_BODY_FONTS, POSTCARD_BODY_FONTS[0]),
            phone: clean(brandIn.phone, POSTCARD_LIMITS.phone),
            website: clean(brandIn.website, POSTCARD_LIMITS.website).replace(/^https?:\/\//i, '').replace(/\/$/, ''),
        },
        front: {
            layout: oneOf(frontIn.layout, Object.keys(POSTCARD_FRONT_LAYOUTS), 'hero_photo'),
            background: {
                type: backgroundType,
                color: normalizeHexColor(backgroundIn.color, primary),
                color2: normalizeHexColor(backgroundIn.color2, ''),
                image,
                overlay: clamp(backgroundIn.overlay, 0, 0.8, 0.4),
            },
            headline: clean(frontIn.headline, 200),
            subhead: clean(frontIn.subhead, 300),
            offer: {
                text: clean(offerIn.text, 60),
                detail: clean(offerIn.detail, 120),
                style: oneOf(offerIn.style, POSTCARD_OFFER_STYLES, 'burst'),
            },
        },
        back: {
            layout: oneOf(backIn.layout, Object.keys(POSTCARD_BACK_LAYOUTS), 'message_left'),
            message: clean(backIn.message, 1200),
            bullets: (Array.isArray(backIn.bullets) ? backIn.bullets : [])
                .map((bullet) => clean(bullet, 160))
                .filter(Boolean)
                .slice(0, Math.max(limits.bullets, 6)),
            cta: {
                show_phone: ctaIn.show_phone !== false,
                show_website: ctaIn.show_website !== false,
                show_promo: ctaIn.show_promo === true,
            },
            disclaimer: clean(backIn.disclaimer, 600),
        },
    };
}

/** Stable 53-bit hash of a design, so a proof and an approval bind to exact content. */
export function postcardDesignHash(design) {
    const text = JSON.stringify(normalizePostcardDesign(design));
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        h1 = Math.imul(h1 ^ code, 2654435761);
        h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `pd${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0')}`;
}

// ---------------------------------------------------------------------------
// Operations: the only way a design changes

export const POSTCARD_TOOLS = Object.freeze([
    { tool: 'set_size', description: 'Change the card size.', args: { size: POSTCARD_SIZE_IDS.join(' | ') } },
    { tool: 'set_layout', description: 'Pick the front layout.', args: { layout: Object.keys(POSTCARD_FRONT_LAYOUTS).join(' | ') } },
    { tool: 'set_text', description: 'Set one piece of text.', args: { slot: 'headline | subhead | message | disclaimer', text: 'string' } },
    { tool: 'set_bullets', description: 'Replace the bullet points on the back.', args: { items: 'string[]' } },
    { tool: 'set_offer', description: 'Set the offer block on the front. Empty text removes it.', args: { text: 'string, e.g. "$50 OFF"', detail: 'string, e.g. "your first service"', style: POSTCARD_OFFER_STYLES.join(' | ') } },
    { tool: 'set_background', description: 'Set the front background.', args: { type: POSTCARD_BACKGROUND_TYPES.join(' | '), color: '#RRGGBB', color2: '#RRGGBB (gradient end)', asset_id: 'id of an uploaded photo', overlay: '0 to 0.8, darkens a photo so text reads' } },
    { tool: 'set_brand', description: 'Update brand settings used on both sides.', args: { business_name: 'string', primary: '#RRGGBB', accent: '#RRGGBB', font_heading: POSTCARD_HEADING_FONTS.join(' | '), font_body: POSTCARD_BODY_FONTS.join(' | '), phone: 'string', website: 'string', logo_asset_id: 'id of an uploaded logo' } },
    { tool: 'set_cta', description: 'Choose what the call to action on the back shows.', args: { show_phone: 'boolean', show_website: 'boolean', show_promo: 'boolean (prints this mailing\'s promo code)' } },
]);
export const POSTCARD_TOOL_NAMES = Object.freeze(POSTCARD_TOOLS.map((entry) => entry.tool));

const TEXT_SLOTS = Object.freeze({ headline: 'front', subhead: 'front', message: 'back', disclaimer: 'back' });

function findAsset(assets, id, kind) {
    const wanted = clean(id, 64);
    if (!wanted) return null;
    const asset = (Array.isArray(assets) ? assets : []).find((entry) => String(entry?.id) === wanted);
    if (!asset || (kind && asset.kind !== kind)) return null;
    return normalizeImage({ url: asset.url, width: asset.width, height: asset.height, asset_id: asset.id });
}

function has(object, key) {
    return object != null && Object.prototype.hasOwnProperty.call(object, key) && object[key] !== undefined && object[key] !== null;
}

function applyOne(design, operation, assets) {
    const tool = String(operation?.tool || '');
    switch (tool) {
        case 'set_size': {
            if (!POSTCARD_SIZE_IDS.includes(operation.size)) return 'Unknown size.';
            design.size = operation.size;
            return null;
        }
        case 'set_layout': {
            if (!has(POSTCARD_FRONT_LAYOUTS, operation.layout)) return 'Unknown layout.';
            design.front.layout = operation.layout;
            return null;
        }
        case 'set_text': {
            const side = TEXT_SLOTS[operation.slot];
            if (!side) return 'Unknown text slot.';
            if (typeof operation.text !== 'string') return 'Text is required.';
            design[side][operation.slot] = operation.text;
            return null;
        }
        case 'set_bullets': {
            if (!Array.isArray(operation.items)) return 'Bullets must be a list.';
            design.back.bullets = operation.items.filter((item) => typeof item === 'string');
            return null;
        }
        case 'set_offer': {
            if (has(operation, 'text')) design.front.offer.text = String(operation.text);
            if (has(operation, 'detail')) design.front.offer.detail = String(operation.detail);
            if (has(operation, 'style')) {
                if (!POSTCARD_OFFER_STYLES.includes(operation.style)) return 'Unknown offer style.';
                design.front.offer.style = operation.style;
            }
            return null;
        }
        case 'set_background': {
            const background = design.front.background;
            if (has(operation, 'asset_id') && String(operation.asset_id).trim()) {
                const image = findAsset(assets, operation.asset_id, 'photo');
                if (!image) return 'That photo has not been uploaded.';
                background.image = image;
                background.type = 'photo';
            }
            if (has(operation, 'type')) {
                if (!POSTCARD_BACKGROUND_TYPES.includes(operation.type)) return 'Unknown background type.';
                if (operation.type === 'photo' && !background.image) return 'Upload a photo before using a photo background.';
                background.type = operation.type;
            }
            if (has(operation, 'color')) {
                const color = normalizeHexColor(operation.color);
                if (!color) return 'Colors must be hex, like #1B5E20.';
                background.color = color;
            }
            if (has(operation, 'color2')) {
                const color = normalizeHexColor(operation.color2);
                if (!color && String(operation.color2).trim()) return 'Colors must be hex, like #1B5E20.';
                background.color2 = color;
            }
            if (has(operation, 'overlay')) background.overlay = operation.overlay;
            return null;
        }
        case 'set_brand': {
            const brand = design.brand;
            for (const key of ['primary', 'accent']) {
                if (!has(operation, key)) continue;
                const color = normalizeHexColor(operation[key]);
                if (!color) return 'Colors must be hex, like #1B5E20.';
                // A background that was following the old brand color follows the new one.
                if (key === 'primary' && design.front.background.color === brand.primary) design.front.background.color = color;
                brand[key] = color;
            }
            if (has(operation, 'font_heading')) {
                if (!POSTCARD_HEADING_FONTS.includes(operation.font_heading)) return 'Unknown heading font.';
                brand.font_heading = operation.font_heading;
            }
            if (has(operation, 'font_body')) {
                if (!POSTCARD_BODY_FONTS.includes(operation.font_body)) return 'Unknown body font.';
                brand.font_body = operation.font_body;
            }
            for (const key of ['business_name', 'phone', 'website']) {
                if (has(operation, key)) brand[key] = String(operation[key]);
            }
            if (has(operation, 'logo_asset_id')) {
                if (!String(operation.logo_asset_id).trim()) {
                    brand.logo = null;
                } else {
                    const logo = findAsset(assets, operation.logo_asset_id, 'logo');
                    if (!logo) return 'That logo has not been uploaded.';
                    brand.logo = logo;
                }
            }
            return null;
        }
        case 'set_cta': {
            for (const key of ['show_phone', 'show_website', 'show_promo']) {
                if (has(operation, key)) design.back.cta[key] = operation[key] === true || operation[key] === 'true';
            }
            return null;
        }
        default:
            return 'Unknown tool.';
    }
}

/**
 * Applies operations in order to a copy of the design. An operation that
 * cannot be applied is reported and skipped; the rest still apply.
 */
export function applyPostcardOperations(design, operations = [], { assets = [] } = {}) {
    const next = normalizePostcardDesign(design);
    const applied = [];
    const rejected = [];
    for (const operation of (Array.isArray(operations) ? operations : []).slice(0, 40)) {
        if (!operation || typeof operation !== 'object') continue;
        const reason = applyOne(next, operation, assets);
        if (reason) rejected.push({ tool: String(operation.tool || ''), reason });
        else applied.push(String(operation.tool));
    }
    return { design: normalizePostcardDesign(next), applied, rejected };
}

// ---------------------------------------------------------------------------
// Geometry (inches on the bleed artwork, origin top-left)

function spec(design) {
    return POSTCARD_SIZES[design.size] || POSTCARD_SIZES[DEFAULT_POSTCARD_SIZE];
}

/** The ink-free rectangle on the back. */
export function postcardInkFreeRect(size) {
    const { bleed, inkFree } = POSTCARD_SIZES[size] || POSTCARD_SIZES[DEFAULT_POSTCARD_SIZE];
    const x = bleed.w - inkFree.right - inkFree.w;
    const y = bleed.h - inkFree.bottom - inkFree.h;
    return { x, y, w: inkFree.w, h: inkFree.h };
}

/** The rectangle all text and key artwork must stay inside. */
export function postcardSafeRect(size) {
    const { bleed } = POSTCARD_SIZES[size] || POSTCARD_SIZES[DEFAULT_POSTCARD_SIZE];
    const inset = POSTCARD_BLEED_IN + POSTCARD_SAFE_IN;
    return { x: inset, y: inset, w: bleed.w - inset * 2, h: bleed.h - inset * 2 };
}

function frontScale(design) {
    return spec(design).bleed.w / POSTCARD_SIZES['6x9'].bleed.w;
}

function offerVisible(design) {
    return design.front.offer.style !== 'none' && !!design.front.offer.text;
}

/**
 * Where each element sits. `text: true` boxes hold words or a logo and must
 * stay in the safe zone; on the back nothing may touch the ink-free zone.
 */
export function postcardLayoutBoxes(input, side) {
    const design = normalizePostcardDesign(input);
    const { bleed } = spec(design);
    const W = bleed.w;
    const H = bleed.h;
    const boxes = [];
    const add = (id, x, y, w, h, text = true) => boxes.push({ id, x, y, w, h, text });

    if (side === 'back') {
        const ink = postcardInkFreeRect(design.size);
        const small = design.size === '4x6';
        const left = 0.3;
        const top = 0.3;
        const columnWidth = ink.x - left - (small ? 0.2 : 0.25);
        add('column', left, top, columnWidth, H - top - 0.3);
        add('cta', ink.x, top, ink.w, ink.y - top - (small ? 0.15 : 0.2));
        return boxes;
    }

    const k = frontScale(design);
    const layout = design.front.layout;
    if (layout === 'split_photo') {
        const panel = 4.3 * k;
        add('panel', 0, 0, panel, H, false);
        add('photo', panel, 0, W - panel, H, false);
        add('logo', 0.45 * k, 0.45 * k, 2.6 * k, 0.9 * k);
        add('words', 0.45 * k, 1.6 * k, 3.5 * k, H - 1.6 * k - (offerVisible(design) ? 2.0 * k : 0.5 * k));
        if (offerVisible(design)) add('offer', 0.45 * k, H - 1.75 * k, 3.4 * k, 1.3 * k);
        return boxes;
    }
    if (layout === 'bold_offer') {
        add('words', 0.6 * k, 0.55 * k, W - 1.2 * k, 1.35 * k);
        add('offer', 0.6 * k, 1.95 * k, W - 1.2 * k, 2.3 * k);
        add('subhead', 0.6 * k, 4.3 * k, W - 1.2 * k, 0.65 * k);
        add('logo', (W - 2.4 * k) / 2, H - 0.3 - 0.65 * k, 2.4 * k, 0.65 * k);
        return boxes;
    }
    add('logo', 0.45 * k, 0.45 * k, 2.4 * k, 1.0 * k);
    add('words', 0.45 * k, H - 0.5 * k - 3.3 * k, (offerVisible(design) ? 5.1 : 8.3) * k, 3.3 * k);
    if (offerVisible(design)) {
        if (design.front.offer.style === 'ribbon') add('offer', W - 3.6 * k, H - 2.2 * k, 3.6 * k, 1.3 * k, false);
        else if (design.front.offer.style === 'coupon') add('offer', W - 0.5 * k - 2.9 * k, H - 0.6 * k - 1.7 * k, 2.9 * k, 1.7 * k);
        else add('offer', W - 0.55 * k - 2.5 * k, H - 0.6 * k - 2.5 * k, 2.5 * k, 2.5 * k);
    }
    return boxes;
}

function intersects(a, b) {
    const epsilon = 0.0005;
    return a.x < b.x + b.w - epsilon && a.x + a.w > b.x + epsilon && a.y < b.y + b.h - epsilon && a.y + a.h > b.y + epsilon;
}

function inside(inner, outer) {
    const epsilon = 0.0005;
    return inner.x >= outer.x - epsilon && inner.y >= outer.y - epsilon
        && inner.x + inner.w <= outer.x + outer.w + epsilon && inner.y + inner.h <= outer.y + outer.h + epsilon;
}

// ---------------------------------------------------------------------------
// Validation

/** Where a gradient background ends: the chosen second color, or a darker shade of the first. */
function gradientEnd(background) {
    return background.color2 || mixColors(background.color, '#000000');
}

/** The colors text on the front may sit on. A darkened photo is treated as black. */
function frontBackgroundColors(design) {
    const background = design.front.background;
    if (background.type === 'photo') return ['#000000'];
    if (background.type === 'gradient') return [background.color, gradientEnd(background)];
    return [background.color];
}

function frontBackgroundColor(design) {
    const colors = frontBackgroundColors(design);
    return colors.length > 1 ? mixColors(colors[0], colors[1]) : colors[0];
}

function imageDpi(image, printWidthIn, printHeightIn) {
    if (!image?.width || !image?.height) return null;
    return Math.min(image.width / printWidthIn, image.height / printHeightIn);
}

/**
 * The print-spec validator. `errors` block a proof and a send; `warnings`
 * are shown but do not block. Deterministic: the same design always gets the
 * same result, on the server and in the browser.
 */
export function validatePostcardDesign(input) {
    const design = normalizePostcardDesign(input);
    const limits = TEXT_LIMITS[design.size];
    const { bleed } = spec(design);
    const errors = [];
    const warnings = [];
    const error = (code, field, message) => errors.push({ code, field, message });
    const warn = (code, field, message) => warnings.push({ code, field, message });

    if (!POSTCARD_SIZE_IDS.includes(input?.size ?? design.size)) error('size', 'size', 'Choose a 4x6 or 6x9 card.');

    // Personal data: only campaign-wide values may be merged, and only by the renderer.
    const texts = [
        ['business_name', design.brand.business_name], ['phone', design.brand.phone], ['website', design.brand.website],
        ['headline', design.front.headline], ['subhead', design.front.subhead],
        ['offer', design.front.offer.text], ['offer', design.front.offer.detail],
        ['message', design.back.message], ['disclaimer', design.back.disclaimer],
        ...design.back.bullets.map((bullet) => ['bullets', bullet]),
    ];
    for (const [field, text] of texts) {
        if (/\{\{|\}\}/.test(text)) {
            error('merge_field', field, 'Remove the {{ }} placeholder. A recipient\'s name or address can only print in the address block.');
        }
    }

    // Front
    if (!design.front.headline) error('headline_missing', 'headline', 'Add a headline.');
    if (design.front.headline.length > POSTCARD_LIMITS.headline) error('headline_long', 'headline', `Keep the headline under ${POSTCARD_LIMITS.headline} characters.`);
    if (wordCount(design.front.headline) > POSTCARD_LIMITS.headline_words) error('headline_words', 'headline', `Keep the headline to ${POSTCARD_LIMITS.headline_words} words or fewer.`);
    if (design.front.subhead.length > POSTCARD_LIMITS.subhead) error('subhead_long', 'subhead', `Keep the subhead under ${POSTCARD_LIMITS.subhead} characters.`);
    if (design.front.offer.text.length > POSTCARD_LIMITS.offer_text) error('offer_long', 'offer', `Keep the offer to ${POSTCARD_LIMITS.offer_text} characters, like "$50 OFF".`);
    if (design.front.offer.detail.length > POSTCARD_LIMITS.offer_detail) error('offer_detail_long', 'offer', `Keep the offer detail under ${POSTCARD_LIMITS.offer_detail} characters.`);
    if (design.front.offer.detail && !design.front.offer.text) error('offer_text_missing', 'offer', 'Add the offer itself, like "$50 OFF", or remove the offer detail.');
    if (design.front.layout === 'bold_offer' && !offerVisible(design)) error('offer_missing', 'offer', 'The bold offer layout needs an offer. Add one or pick another layout.');
    const frontWords = wordCount(design.front.headline) + wordCount(design.front.subhead)
        + (offerVisible(design) ? wordCount(design.front.offer.text) + wordCount(design.front.offer.detail) : 0);
    if (frontWords > POSTCARD_LIMITS.front_words) error('front_words', 'front', `The front has ${frontWords} words. Keep it to ${POSTCARD_LIMITS.front_words} so it reads at a glance.`);

    const background = design.front.background;
    if (background.type === 'photo') {
        if (!background.image) {
            error('photo_missing', 'background', 'Upload a photo or switch to a color background.');
        } else {
            const k = frontScale(design);
            const printWidth = design.front.layout === 'split_photo' ? bleed.w - 4.3 * k : bleed.w;
            const dpi = imageDpi(background.image, printWidth, bleed.h);
            if (dpi !== null && dpi < POSTCARD_REJECT_DPI) {
                error('photo_resolution', 'background', `This photo is about ${Math.round(dpi)} dpi at print size and would print blurry. Use one at least ${Math.ceil(printWidth * POSTCARD_MIN_DPI)} × ${Math.ceil(bleed.h * POSTCARD_MIN_DPI)} px.`);
            } else if (dpi !== null && dpi < POSTCARD_MIN_DPI) {
                warn('photo_resolution', 'background', `This photo is about ${Math.round(dpi)} dpi at print size. Lob recommends ${POSTCARD_MIN_DPI}; it may look slightly soft.`);
            }
            if (design.front.layout !== 'split_photo' && background.overlay < 0.25) {
                warn('photo_overlay', 'background', 'Text over a photo can be hard to read. Darken the photo a little more.');
            }
        }
    }
    if (design.front.layout === 'split_photo' && background.type !== 'photo') {
        warn('split_needs_photo', 'background', 'This layout is made for a photo on the right. Upload one, or pick another layout.');
    }
    if (background.type === 'gradient' && design.front.layout !== 'split_photo') {
        const colors = frontBackgroundColors(design);
        const text = textColorOnAll(colors);
        if (Math.min(...colors.map((color) => contrastRatio(text, color))) < 3) {
            warn('gradient_contrast', 'background', 'This gradient runs from light to dark, so the words will be hard to read on part of it. Pick two colors closer in brightness.');
        }
    }
    if (offerVisible(design) && design.front.layout !== 'bold_offer') {
        const behind = design.front.layout === 'split_photo' ? design.brand.primary : frontBackgroundColor(design);
        if (background.type !== 'photo' && contrastRatio(design.brand.accent, behind) < 1.6) {
            warn('offer_contrast', 'offer', 'The offer color is close to the background color. Pick a stronger accent color.');
        }
    }
    if (design.brand.logo?.width && design.brand.logo?.height) {
        // A logo is scaled to fit its box, so only its limiting side matters.
        const k = frontScale(design);
        const fitDpi = Math.max(design.brand.logo.width / (2.4 * k), design.brand.logo.height / (0.9 * k));
        if (fitDpi < POSTCARD_REJECT_DPI) {
            warn('logo_resolution', 'logo', 'This logo is small and may print soft. Upload a larger version if you have one.');
        }
    }

    // Back
    if (!design.back.message) error('message_missing', 'message', 'Add a short message for the back.');
    if (design.back.message.length > limits.message) error('message_long', 'message', `Keep the message under ${limits.message} characters on a ${design.size} card.`);
    if (design.back.bullets.length > limits.bullets) error('bullets_count', 'bullets', `A ${design.size} card fits ${limits.bullets} bullet points.`);
    if (design.back.bullets.some((bullet) => bullet.length > limits.bullet)) error('bullet_long', 'bullets', `Keep each bullet under ${limits.bullet} characters.`);
    if (design.back.disclaimer.length > limits.disclaimer) error('disclaimer_long', 'disclaimer', `Keep the fine print under ${limits.disclaimer} characters.`);

    const phoneShown = design.back.cta.show_phone && !!design.brand.phone;
    const websiteShown = design.back.cta.show_website && !!design.brand.website;
    if (!phoneShown && !websiteShown) {
        error('cta_missing', 'cta', 'The back needs a way to respond: add your phone number or website.');
    }
    if (design.brand.phone && design.brand.phone.replace(/\D/g, '').length < 10) {
        error('phone_invalid', 'phone', 'Enter the full phone number with area code.');
    }
    if (!design.brand.business_name && !design.brand.logo) {
        error('business_missing', 'business_name', 'Add your business name or logo so people know who the card is from.');
    }

    // Geometry: the layouts are fixed, so this guards the layouts themselves.
    const safe = postcardSafeRect(design.size);
    const ink = postcardInkFreeRect(design.size);
    for (const side of ['front', 'back']) {
        for (const box of postcardLayoutBoxes(design, side)) {
            if (box.text && !inside(box, safe)) error('safe_zone', side, 'Part of the design sits outside the safe zone.');
            if (side === 'back' && intersects(box, ink)) error('ink_free_zone', side, 'Part of the design overlaps the address block.');
        }
    }

    return { ok: errors.length === 0, errors, warnings };
}

// ---------------------------------------------------------------------------
// Rendering to Lob-ready HTML

function inch(value) {
    return `${Math.round(value * 10000) / 10000}in`;
}

function pt(value) {
    return `${Math.round(value * 10) / 10}pt`;
}

function fontLink(design) {
    const families = [`${design.brand.font_heading}:700,800`, `${design.brand.font_body}:400,600,700`]
        .map((family) => family.replace(/ /g, '+'))
        .join('|');
    return `<link href="https://fonts.googleapis.com/css?family=${families}" rel="stylesheet" type="text/css">`;
}

function baseStyles(design, W, H) {
    return [
        '*, *:before, *:after { -webkit-box-sizing: border-box; box-sizing: border-box; }',
        `html, body { margin: 0; padding: 0; width: ${inch(W)}; height: ${inch(H)}; overflow: hidden; }`,
        `body { position: relative; font-family: '${design.brand.font_body}', Arial, Helvetica, sans-serif; background-color: #FFFFFF; }`,
        '.abs { position: absolute; overflow: hidden; }',
        `.heading { font-family: '${design.brand.font_heading}', Arial, Helvetica, sans-serif; font-weight: 800; word-wrap: break-word; }`,
        '.cell { display: table; width: 100%; height: 100%; }',
        '.cell > div { display: table-cell; }',
        '.logo { background-repeat: no-repeat; background-size: contain; }',
        'p { margin: 0; }',
    ].join('\n');
}

function box(rect, extra = '') {
    return `left: ${inch(rect.x)}; top: ${inch(rect.y)}; width: ${inch(rect.w)}; height: ${inch(rect.h)};${extra ? ` ${extra}` : ''}`;
}

function byId(boxes, id) {
    return boxes.find((entry) => entry.id === id);
}

function backgroundCss(design) {
    const background = design.front.background;
    if (background.type === 'photo' && background.image) {
        return `background-color: #222222; background-image: url('${background.image.url}'); background-size: cover; background-position: center center; background-repeat: no-repeat;`;
    }
    if (background.type === 'gradient') {
        const end = gradientEnd(background);
        return `background-color: ${background.color}; background-image: -webkit-linear-gradient(315deg, ${background.color}, ${end}); background-image: linear-gradient(135deg, ${background.color}, ${end});`;
    }
    return `background-color: ${background.color};`;
}

function stepped(length, steps) {
    for (const [max, size] of steps) if (length <= max) return size;
    return steps[steps.length - 1][1];
}

// Heavy display type averages about two-thirds of its size per character.
const HEADING_EM_PER_CHAR = 0.68;

/**
 * The largest size, up to `basePt`, at which the longest word of `text` still
 * fits on one line of a box `widthIn` inches wide. Words wrap; a single word
 * cannot, so without this a long word would be cut off at the box edge.
 */
function fitPt(text, widthIn, basePt) {
    const longest = Math.max(1, ...clean(text, 400).split(' ').map((word) => word.length));
    return Math.min(basePt, (widthIn * 72) / (longest * HEADING_EM_PER_CHAR));
}

function logoHtml(design, rect, position, fallbackColor, fontPt) {
    if (design.brand.logo) {
        return `<div class="abs logo" style="${box(rect)} background-image: url('${design.brand.logo.url}'); background-position: ${position};"></div>`;
    }
    if (!design.brand.business_name) return '';
    const align = position.startsWith('center') ? 'center' : 'left';
    return `<div class="abs heading" style="${box(rect)} color: ${fallbackColor}; font-size: ${pt(fontPt)}; line-height: 1.1; text-align: ${align};">${escapeHtml(design.brand.business_name)}</div>`;
}

function offerInner(design, k, color, innerWidthIn, big = 1) {
    const offer = design.front.offer;
    const textPt = fitPt(offer.text, innerWidthIn, stepped(offer.text.length, [[6, 40], [9, 32], [12, 25]]) * k * big);
    const detail = offer.detail
        ? `<div style="font-size: ${pt(12.5 * k * Math.min(big, 1.6))}; font-weight: 700; line-height: 1.15; margin-top: ${inch(0.05 * k)};">${escapeHtml(offer.detail)}</div>`
        : '';
    return `<div class="heading" style="font-size: ${pt(textPt)}; line-height: 1; color: ${color};">${escapeHtml(offer.text)}</div>${detail}`;
}

function renderFront(design) {
    const { bleed } = spec(design);
    const W = bleed.w;
    const H = bleed.h;
    const k = frontScale(design);
    const boxes = postcardLayoutBoxes(design, 'front');
    const accent = design.brand.accent;
    const onAccent = textColorOn(accent);
    const headlinePt = stepped(design.front.headline.length, [[18, 46], [30, 38], [48, 30]]) * k;
    const parts = [];

    if (design.front.layout === 'split_photo') {
        const panel = byId(boxes, 'panel');
        const photo = byId(boxes, 'photo');
        const onPanel = textColorOn(design.brand.primary);
        const words = byId(boxes, 'words');
        // Without a photo the right side takes the accent color, so the two halves still read as two.
        const rightSide = design.front.background.type === 'photo' ? backgroundCss(design) : `background-color: ${accent};`;
        parts.push(`<div class="abs" style="${box(photo)} ${rightSide}"></div>`);
        parts.push(`<div class="abs" style="${box(panel)} background-color: ${design.brand.primary};"></div>`);
        parts.push(logoHtml(design, byId(boxes, 'logo'), 'left top', onPanel, 20 * k));
        parts.push(`<div class="abs" style="${box(words)} color: ${onPanel};">`
            + `<div class="heading" style="font-size: ${pt(fitPt(design.front.headline, words.w, Math.min(headlinePt, 36 * k)))}; line-height: 1.06;">${escapeHtml(design.front.headline)}</div>`
            + (design.front.subhead ? `<p style="font-size: ${pt(15 * k)}; font-weight: 600; line-height: 1.25; margin-top: ${inch(0.14 * k)};">${escapeHtml(design.front.subhead)}</p>` : '')
            + '</div>');
        if (offerVisible(design)) {
            const offer = byId(boxes, 'offer');
            const coupon = design.front.offer.style === 'coupon';
            const style = coupon
                ? `border: ${inch(0.03)} dashed ${onPanel}; color: ${onPanel};`
                : `background-color: ${accent}; color: ${onAccent};`;
            parts.push(`<div class="abs" style="${box(offer)} ${style} -webkit-border-radius: ${inch(0.12 * k)}; border-radius: ${inch(0.12 * k)}; text-align: center;">`
                + `<div class="cell"><div style="vertical-align: middle; padding: 0 ${inch(0.15 * k)};">${offerInner(design, k * 0.9, coupon ? onPanel : onAccent, offer.w - 0.3 * k)}</div></div></div>`);
        }
    } else {
        const onBackground = textColorOnAll(frontBackgroundColors(design));
        parts.push(`<div class="abs" style="left: 0; top: 0; width: ${inch(W)}; height: ${inch(H)}; ${backgroundCss(design)}"></div>`);
        if (design.front.background.type === 'photo') {
            parts.push(`<div class="abs" style="left: 0; top: 0; width: ${inch(W)}; height: ${inch(H)}; background-color: rgba(0, 0, 0, ${design.front.background.overlay});"></div>`);
        }

        if (design.front.layout === 'bold_offer') {
            const offerBox = byId(boxes, 'offer');
            const accentReads = design.front.background.type !== 'photo'
                && Math.min(...frontBackgroundColors(design).map((color) => contrastRatio(accent, color))) >= 3;
            const offerColor = accentReads ? accent : onBackground;
            parts.push(`<div class="abs" style="${box(byId(boxes, 'words'))} color: ${onBackground}; text-align: center;">`
                + `<div class="cell"><div class="heading" style="vertical-align: middle; font-size: ${pt(fitPt(design.front.headline, byId(boxes, 'words').w, Math.min(headlinePt, 34 * k)))}; line-height: 1.08;">${escapeHtml(design.front.headline)}</div></div></div>`);
            parts.push(`<div class="abs" style="${box(offerBox)} color: ${onBackground}; text-align: center;">`
                + `<div class="cell"><div style="vertical-align: middle;">${offerInner(design, k, offerColor, offerBox.w, 2.4)}</div></div></div>`);
            if (design.front.subhead) {
                parts.push(`<div class="abs" style="${box(byId(boxes, 'subhead'))} color: ${onBackground}; text-align: center; font-size: ${pt(16 * k)}; font-weight: 600; line-height: 1.25;">${escapeHtml(design.front.subhead)}</div>`);
            }
            parts.push(logoHtml(design, byId(boxes, 'logo'), 'center center', onBackground, 18 * k));
        } else {
            parts.push(logoHtml(design, byId(boxes, 'logo'), 'left top', onBackground, 22 * k));
            parts.push(`<div class="abs" style="${box(byId(boxes, 'words'))} color: ${onBackground};">`
                + '<div class="cell"><div style="vertical-align: bottom;">'
                + `<div class="heading" style="font-size: ${pt(fitPt(design.front.headline, byId(boxes, 'words').w, headlinePt))}; line-height: 1.05;">${escapeHtml(design.front.headline)}</div>`
                + (design.front.subhead ? `<p style="font-size: ${pt(17 * k)}; font-weight: 600; line-height: 1.25; margin-top: ${inch(0.14 * k)};">${escapeHtml(design.front.subhead)}</p>` : '')
                + '</div></div></div>');
            if (offerVisible(design)) {
                const offer = byId(boxes, 'offer');
                const style = design.front.offer.style;
                if (style === 'ribbon') {
                    parts.push(`<div class="abs" style="${box(offer)} background-color: ${accent}; color: ${onAccent}; text-align: center;">`
                        + `<div class="cell"><div style="vertical-align: middle; padding: 0 ${inch(0.5 * k)} 0 ${inch(0.25 * k)};">${offerInner(design, k * 0.85, onAccent, offer.w - 0.75 * k)}</div></div></div>`);
                } else if (style === 'coupon') {
                    parts.push(`<div class="abs" style="${box(offer)} border: ${inch(0.035)} dashed ${onBackground}; color: ${onBackground}; background-color: rgba(0, 0, 0, 0.18); -webkit-border-radius: ${inch(0.1 * k)}; border-radius: ${inch(0.1 * k)}; text-align: center;">`
                        + `<div class="cell"><div style="vertical-align: middle; padding: 0 ${inch(0.15 * k)};">${offerInner(design, k * 0.9, onBackground, offer.w - 0.3 * k)}</div></div></div>`);
                } else {
                    parts.push(`<div class="abs" style="${box(offer)} background-color: ${accent}; color: ${onAccent}; -webkit-border-radius: 50%; border-radius: 50%; -webkit-transform: rotate(-8deg); transform: rotate(-8deg); text-align: center;">`
                        + `<div class="cell"><div style="vertical-align: middle; padding: 0 ${inch(0.2 * k)};">${offerInner(design, k, onAccent, offer.w - 0.5 * k)}</div></div></div>`);
                }
            }
        }
    }

    return `<html>\n<head>\n<meta charset="utf-8">\n${fontLink(design)}\n<style>\n${baseStyles(design, W, H)}\n</style>\n</head>\n<body>\n${parts.filter(Boolean).join('\n')}\n</body>\n</html>`;
}

function renderBack(design) {
    const { bleed } = spec(design);
    const W = bleed.w;
    const H = bleed.h;
    const small = design.size === '4x6';
    // Type scale for the back: a 6x9 has twice the room of a 4x6.
    const s = small ? 0.78 : 1.13;
    const boxes = postcardLayoutBoxes(design, 'back');
    const column = byId(boxes, 'column');
    const cta = byId(boxes, 'cta');
    const primary = design.brand.primary;
    const onPrimary = textColorOn(primary);
    const accentOnPrimary = contrastRatio(design.brand.accent, primary) >= 3 ? design.brand.accent : onPrimary;
    const bulletMark = contrastRatio(primary, '#FFFFFF') >= 3 ? primary : '#111111';
    const logoHeight = (small ? 0.5 : 0.75);
    const parts = [];

    // Column: logo, message, bullets, with fine print pinned to the bottom.
    const columnParts = [];
    if (design.brand.logo) {
        columnParts.push(`<div class="logo" style="width: ${inch(Math.min(column.w, small ? 1.6 : 2.4))}; height: ${inch(logoHeight)}; background-image: url('${design.brand.logo.url}'); background-position: left top;"></div>`);
    } else if (design.brand.business_name) {
        columnParts.push(`<div class="heading" style="font-size: ${pt(17 * s)}; line-height: 1.1; color: ${bulletMark};">${escapeHtml(design.brand.business_name)}</div>`);
    }
    columnParts.push(`<p style="font-size: ${pt(11.5 * s)}; line-height: 1.38; color: #1A1A1A; margin-top: ${inch(0.16 * s)};">${escapeHtml(design.back.message)}</p>`);
    if (design.back.bullets.length) {
        columnParts.push(`<div style="margin-top: ${inch(0.14 * s)};">${design.back.bullets.map((bullet) => (
            `<p style="font-size: ${pt(11.5 * s)}; line-height: 1.3; font-weight: 600; color: #1A1A1A; margin-top: ${inch(0.07 * s)};">`
            + `<span style="color: ${bulletMark}; font-weight: 700;">&#10003;</span>&nbsp; ${escapeHtml(bullet)}</p>`
        )).join('')}</div>`);
    }
    parts.push(`<div class="abs" style="${box(column)}">${columnParts.join('')}`
        + (design.back.disclaimer
            ? `<p style="position: absolute; left: 0; bottom: 0; width: 100%; font-size: ${pt(6.5 * (small ? 0.92 : 1))}; line-height: 1.25; color: #555555;">${escapeHtml(design.back.disclaimer)}</p>`
            : '')
        + '</div>');

    // Call to action, above the address block.
    const ctaParts = [];
    if (!small && offerVisible(design)) {
        ctaParts.push(`<div class="heading" style="font-size: ${pt(30)}; line-height: 1; color: ${accentOnPrimary};">${escapeHtml(design.front.offer.text)}</div>`);
        if (design.front.offer.detail) ctaParts.push(`<div style="font-size: ${pt(12)}; font-weight: 700; margin-top: ${inch(0.04)};">${escapeHtml(design.front.offer.detail)}</div>`);
        ctaParts.push(`<div style="height: ${inch(0.16)};"></div>`);
    }
    if (design.back.cta.show_phone && design.brand.phone) {
        ctaParts.push(`<div style="font-size: ${pt(small ? 8 : 10)}; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase;">Call today</div>`);
        ctaParts.push(`<div class="heading" style="font-size: ${pt(small ? 20 : 30)}; line-height: 1.05; margin-top: ${inch(0.02)};">{{phone}}</div>`);
    }
    if (design.back.cta.show_website && design.brand.website) {
        ctaParts.push(`<div style="font-size: ${pt(small ? 9.5 : 13)}; font-weight: 600; margin-top: ${inch(small ? 0.04 : 0.08)};">${escapeHtml(design.brand.website)}</div>`);
    }
    if (design.back.cta.show_promo) {
        ctaParts.push(`<div style="font-size: ${pt(small ? 8.5 : 11.5)}; font-weight: 700; margin-top: ${inch(small ? 0.05 : 0.12)};">Mention code <span style="color: ${accentOnPrimary};">{{promo_code}}</span></div>`);
    }
    parts.push(`<div class="abs" style="${box(cta)} background-color: ${primary}; color: ${onPrimary}; -webkit-border-radius: ${inch(0.1)}; border-radius: ${inch(0.1)}; text-align: center;">`
        + `<div class="cell"><div style="vertical-align: middle; padding: 0 ${inch(0.15)};">${ctaParts.join('')}</div></div></div>`);

    return `<html>\n<head>\n<meta charset="utf-8">\n${fontLink(design)}\n<style>\n${baseStyles(design, W, H)}\n</style>\n</head>\n<body>\n${parts.join('\n')}\n</body>\n</html>`;
}

/**
 * The exact HTML uploaded to Lob for one side, sized to the bleed artwork.
 * Campaign values stay as {{phone}} and {{promo_code}} merge variables.
 */
export function renderPostcardHtml(input, side) {
    const design = normalizePostcardDesign(input);
    return side === 'back' ? renderBack(design) : renderFront(design);
}

/** Merge variable values for a mailing of this design. */
export function postcardMergeVariables(input, { promoCode = '', phone = '' } = {}) {
    const design = normalizePostcardDesign(input);
    // Lob drops these values straight into the HTML, so nothing that could
    // open a tag or another placeholder is allowed through.
    const plain = (value, max) => clean(value, max).replace(/[<>{}&"']/g, '');
    return {
        phone: plain(phone || design.brand.phone, POSTCARD_LIMITS.phone),
        promo_code: plain(promoCode, 24),
    };
}

/** The rendered HTML with sample values merged in, for the on-screen preview. */
export function renderPostcardPreviewHtml(input, side, { promoCode = 'WELCOME25', phone = '' } = {}) {
    const design = normalizePostcardDesign(input);
    const variables = postcardMergeVariables(design, { promoCode, phone });
    return renderPostcardHtml(design, side).replace(/\{\{(\w+)\}\}/g, (_match, key) => escapeHtml(variables[key] ?? ''));
}
