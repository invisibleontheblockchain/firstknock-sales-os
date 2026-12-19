/**
 * The chat-style postcard designer.
 *
 * The model never writes HTML. Each turn it is given the current design
 * document, the brand kit and the manager's message, and it answers with a
 * short reply plus a list of operations (the tools in postcardDesign.js). The
 * server applies them, runs the print-spec validator, and if anything fails
 * asks the model once more to repair it before saving.
 *
 * Pure: the caller supplies the LLM. The same code runs in the function and in
 * the tests.
 */
import {
    POSTCARD_BACKGROUND_TYPES,
    POSTCARD_BODY_FONTS,
    POSTCARD_FRONT_LAYOUTS,
    POSTCARD_HEADING_FONTS,
    POSTCARD_LIMITS,
    POSTCARD_OFFER_STYLES,
    POSTCARD_SIZE_IDS,
    POSTCARD_TOOL_NAMES,
    POSTCARD_TOOLS,
    applyPostcardOperations,
    normalizePostcardDesign,
    validatePostcardDesign,
} from './postcardDesign.js';

export const DESIGNER_MAX_MESSAGE = 1000;
export const DESIGNER_HISTORY_TURNS = 8;
export const DESIGNER_MAX_REPAIRS = 1;

export const DESIGNER_QUICK_REPLIES = Object.freeze([
    'Welcome to the neighborhood',
    'Termite inspection offer',
    'Mosquito season special',
    'Free estimate for new homeowners',
]);

// One flat operation shape: structured-output schemas handle a list of flat
// objects far more reliably than a union of per-tool shapes.
export const DESIGNER_RESPONSE_SCHEMA = Object.freeze({
    type: 'object',
    properties: {
        reply: { type: 'string', description: 'One or two sentences telling the manager what changed.' },
        operations: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    tool: { type: 'string', enum: [...POSTCARD_TOOL_NAMES] },
                    size: { type: 'string', enum: [...POSTCARD_SIZE_IDS] },
                    layout: { type: 'string', enum: Object.keys(POSTCARD_FRONT_LAYOUTS) },
                    slot: { type: 'string', enum: ['headline', 'subhead', 'message', 'disclaimer'] },
                    text: { type: 'string' },
                    detail: { type: 'string' },
                    style: { type: 'string', enum: [...POSTCARD_OFFER_STYLES] },
                    items: { type: 'array', items: { type: 'string' } },
                    type: { type: 'string', enum: [...POSTCARD_BACKGROUND_TYPES] },
                    color: { type: 'string' },
                    color2: { type: 'string' },
                    overlay: { type: 'number' },
                    asset_id: { type: 'string' },
                    logo_asset_id: { type: 'string' },
                    business_name: { type: 'string' },
                    primary: { type: 'string' },
                    accent: { type: 'string' },
                    font_heading: { type: 'string', enum: [...POSTCARD_HEADING_FONTS] },
                    font_body: { type: 'string', enum: [...POSTCARD_BODY_FONTS] },
                    phone: { type: 'string' },
                    website: { type: 'string' },
                    show_phone: { type: 'boolean' },
                    show_website: { type: 'boolean' },
                    show_promo: { type: 'boolean' },
                },
                required: ['tool'],
            },
        },
        suggestions: { type: 'array', items: { type: 'string' }, description: 'Two or three short next steps the manager could ask for.' },
    },
    required: ['reply', 'operations'],
});

function clean(value, max) {
    return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function toolLines() {
    return POSTCARD_TOOLS.map((entry) => `- ${entry.tool}(${Object.entries(entry.args).map(([key, hint]) => `${key}: ${hint}`).join(', ')}) - ${entry.description}`).join('\n');
}

function assetLines(assets) {
    const list = (Array.isArray(assets) ? assets : []).slice(0, 20);
    if (!list.length) return 'None uploaded. Do not use a photo background or a logo until the manager uploads one; use colors instead and say so.';
    return list.map((asset) => `- ${asset.id}: ${asset.kind}${asset.label ? `, "${clean(asset.label, 60)}"` : ''}${asset.width && asset.height ? `, ${asset.width}x${asset.height}px` : ''}`).join('\n');
}

/** The full prompt for one designer turn. */
export function buildDesignerPrompt({ design, brandKit = {}, assets = [], history = [], message, problems = [] }) {
    const current = normalizePostcardDesign(design);
    const limits = POSTCARD_LIMITS.bySize[current.size];
    const turns = (Array.isArray(history) ? history : []).slice(-DESIGNER_HISTORY_TURNS)
        .map((turn) => `${turn.role === 'assistant' ? 'Designer' : 'Manager'}: ${clean(turn.content, 600)}`)
        .join('\n');
    const business = [
        brandKit.business_name && `Name: ${clean(brandKit.business_name, 80)}`,
        brandKit.services && `Services: ${clean(brandKit.services, 300)}`,
        brandKit.phone && `Phone: ${clean(brandKit.phone, 30)}`,
        brandKit.website && `Website: ${clean(brandKit.website, 80)}`,
    ].filter(Boolean).join('\n') || 'Not filled in yet.';

    const sections = [
        'You design direct-mail postcards for home service businesses mailing people who just moved into a home.',
        'You change the design only by returning operations. Never write HTML, CSS or markup of any kind.',
        '',
        'Rules:',
        '- One clear offer. If the manager gives an offer, put it in the offer block with set_offer.',
        `- Headline: ${POSTCARD_LIMITS.headline_words} words or fewer and under ${POSTCARD_LIMITS.headline} characters. Subhead under ${POSTCARD_LIMITS.subhead} characters.`,
        `- Offer text under ${POSTCARD_LIMITS.offer_text} characters (like "$50 OFF"); offer detail under ${POSTCARD_LIMITS.offer_detail} characters.`,
        `- The whole front: ${POSTCARD_LIMITS.front_words} words or fewer.`,
        `- This is a ${current.size} card. Back message under ${limits.message} characters, at most ${limits.bullets} bullets of under ${limits.bullet} characters each, fine print under ${limits.disclaimer} characters.`,
        '- The back must show the phone number or the website.',
        '- Never write a person\'s name, a street address or any {{placeholder}}. Greet the reader as a neighbor.',
        '- Colors are 6-digit hex. Keep strong contrast.',
        '- Only use an asset_id or logo_asset_id from the uploaded assets list.',
        '- Do not invent prices, licenses, guarantees or claims the manager did not give you.',
        '- Only change what the manager asked for, plus anything needed to keep the card valid.',
        '- reply: one or two plain sentences on what you changed. suggestions: two or three short next steps.',
        '- If the request is not about this postcard, return no operations and say what you can help with.',
        '',
        'Tools:',
        toolLines(),
        '',
        'Front layouts:',
        ...Object.entries(POSTCARD_FRONT_LAYOUTS).map(([id, description]) => `- ${id}: ${description}`),
        '',
        'Business:',
        business,
        '',
        'Uploaded assets:',
        assetLines(assets),
        '',
        'Current design (JSON):',
        JSON.stringify(current),
    ];
    if (turns) sections.push('', 'Conversation so far:', turns);
    sections.push('', `Manager: ${clean(message, DESIGNER_MAX_MESSAGE)}`);
    if (problems.length) {
        sections.push(
            '',
            'Your last operations left these print problems. Return operations that fix every one of them, and keep the reply about what the manager asked for:',
            ...problems.slice(0, 12).map((problem) => `- ${problem.field}: ${problem.message}`),
        );
    }
    return sections.join('\n');
}

/** Keeps only well-formed operations and bounded text from a model response. */
export function parseDesignerResponse(raw) {
    let value = raw;
    if (typeof value === 'string') {
        try { value = JSON.parse(value); } catch { value = { reply: value, operations: [] }; }
    }
    const operations = (Array.isArray(value?.operations) ? value.operations : [])
        .filter((operation) => operation && typeof operation === 'object' && POSTCARD_TOOL_NAMES.includes(operation.tool))
        .slice(0, 30);
    const suggestions = (Array.isArray(value?.suggestions) ? value.suggestions : [])
        .map((suggestion) => clean(suggestion, 60))
        .filter(Boolean)
        .slice(0, 3);
    return { reply: clean(value?.reply, 600), operations, suggestions };
}

/**
 * One designer turn: ask the model, apply its operations, validate, and give
 * it one chance to repair print problems. `invoke({ prompt, schema })` returns
 * the model's JSON. The design that comes back is always normalized; when the
 * model cannot produce a printable card the last attempt is returned with its
 * validation so the manager sees exactly what is wrong.
 */
export async function runDesignerTurn({ design, brandKit, assets = [], history = [], message, invoke }) {
    const start = normalizePostcardDesign(design);
    let working = start;
    let reply = '';
    let suggestions = [];
    let applied = [];
    let rejected = [];
    let validation = validatePostcardDesign(start);
    let problems = [];

    for (let attempt = 0; attempt <= DESIGNER_MAX_REPAIRS; attempt += 1) {
        const response = parseDesignerResponse(await invoke({
            prompt: buildDesignerPrompt({ design: working, brandKit, assets, history, message, problems }),
            schema: DESIGNER_RESPONSE_SCHEMA,
        }));
        const result = applyPostcardOperations(working, response.operations, { assets });
        working = result.design;
        applied = [...applied, ...result.applied];
        rejected = result.rejected;
        if (attempt === 0 || response.reply) reply = response.reply || reply;
        if (response.suggestions.length) suggestions = response.suggestions;
        validation = validatePostcardDesign(working);
        problems = [
            ...validation.errors,
            ...rejected.map((entry) => ({ field: entry.tool, message: entry.reason })),
        ];
        if (!problems.length) break;
    }

    return {
        design: working,
        changed: JSON.stringify(working) !== JSON.stringify(start),
        reply: reply || (applied.length ? 'Updated the card.' : 'I did not change the card. Tell me what you would like on it.'),
        suggestions,
        applied,
        rejected,
        validation,
    };
}
