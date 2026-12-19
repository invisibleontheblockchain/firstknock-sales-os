import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';
import { directMailAccess, lobKeyMode } from '../../shared/lobDirectMail.js';
import { tenantManagerId, toEntityArray } from '../../shared/accountTenancy.js';
import {
  DEFAULT_POSTCARD_SIZE,
  POSTCARD_BODY_FONTS,
  POSTCARD_HEADING_FONTS,
  POSTCARD_SIZE_IDS,
  applyPostcardOperations,
  defaultPostcardDesign,
  normalizeHexColor,
  normalizePostcardDesign,
  postcardDesignHash,
  postcardMergeVariables,
  renderPostcardHtml,
  validatePostcardDesign,
} from '../../shared/postcardDesign.js';
import { DESIGNER_MAX_MESSAGE, DESIGNER_QUICK_REPLIES, runDesignerTurn } from '../../shared/postcardDesigner.js';
import { mailReturnAddress } from '../../shared/newMoverMail.js';
import { createLobPostcard, createLobTemplate } from '../../shared/lobClient.js';

// The postcard studio: a workspace's brand kit, its postcard designs, the
// chat-style designer, and Lob test-mode proofs.
//
// A design is a JSON document (base44/shared/postcardDesign.js). It only
// changes through validated operations, whether they come from the AI
// designer ("chat") or from a field the manager edited ("edit"). Nothing here
// prints or mails anything: a proof is always created with a Lob TEST key.
//
// Secrets (Base44 dashboard -> Secrets):
//   LOB_DIRECT_MAIL_ALLOWED_EMAILS   Who may use direct mail (see lobDirectMail).
//   LOB_API_KEY                      Lob key used for mailings. When it is a
//                                    test key it is also used for proofs.
//   LOB_TEST_API_KEY                 Optional. A Lob test key for proofs when
//                                    LOB_API_KEY is a live key.

const MAX_DESIGNS = 60;
const MAX_ASSETS = 30;
const MAX_HISTORY = 15;
const MAX_MESSAGES = 40;
const PROOF_PROMO_CODE = 'WELCOME25';

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const nowIso = () => new Date().toISOString();

function text(value: unknown, max: number) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function identifier(value: unknown, field: string) {
  const id = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  if (!id || id.length > 128) throw new HttpError(400, 'invalid_request', `${field} is required.`);
  return id;
}

function proofApiKey() {
  const dedicated = String(Deno.env.get('LOB_TEST_API_KEY') || '').trim();
  if (lobKeyMode(dedicated) === 'test') return dedicated;
  const main = String(Deno.env.get('LOB_API_KEY') || '').trim();
  return lobKeyMode(main) === 'test' ? main : '';
}

// ---------------------------------------------------------------------------
// Brand kit

async function readBrandKit(base44: any, managerId: string) {
  return toEntityArray(await base44.asServiceRole.entities.DirectMailBrandKit.filter({ manager_id: managerId }, '-created_date', 1))[0] || null;
}

function kitAssets(kit: any) {
  return (Array.isArray(kit?.assets) ? kit.assets : []).filter((asset: any) => asset?.id && asset?.url);
}

function brandFromKit(kit: any) {
  const logo = kitAssets(kit).find((asset: any) => asset.id === kit?.logo_asset_id && asset.kind === 'logo');
  return {
    business_name: kit?.business_name || '',
    primary: kit?.primary || '',
    accent: kit?.accent || '',
    font_heading: kit?.font_heading || '',
    font_body: kit?.font_body || '',
    phone: kit?.phone || '',
    website: kit?.website || '',
    logo: logo ? { url: logo.url, width: logo.width, height: logo.height, asset_id: logo.id } : null,
  };
}

function kitView(kit: any) {
  if (!kit) return null;
  const returnAddress = mailReturnAddress(kit);
  return {
    business_name: kit.business_name || '',
    services: kit.services || '',
    phone: kit.phone || '',
    website: kit.website || '',
    primary: kit.primary || '',
    accent: kit.accent || '',
    font_heading: kit.font_heading || '',
    font_body: kit.font_body || '',
    logo_asset_id: kit.logo_asset_id || '',
    return_address: kit.return_address || {},
    return_address_ready: returnAddress.ok,
    return_address_problem: returnAddress.ok ? '' : returnAddress.message,
    assets: kitAssets(kit),
  };
}

async function saveBrandKit(base44: any, managerId: string, body: any) {
  const existing = await readBrandKit(base44, managerId);
  const input = body?.brand_kit && typeof body.brand_kit === 'object' ? body.brand_kit : {};
  const address = input.return_address && typeof input.return_address === 'object' ? input.return_address : {};
  const assets = kitAssets(existing);
  const logoAssetId = text(input.logo_asset_id, 64);
  const updates: Record<string, unknown> = {
    manager_id: managerId,
    business_name: text(input.business_name, 60),
    services: text(input.services, 300),
    phone: text(input.phone, 24),
    website: text(input.website, 60),
    primary: normalizeHexColor(input.primary, existing?.primary || ''),
    accent: normalizeHexColor(input.accent, existing?.accent || ''),
    font_heading: POSTCARD_HEADING_FONTS.includes(input.font_heading) ? input.font_heading : (existing?.font_heading || POSTCARD_HEADING_FONTS[0]),
    font_body: POSTCARD_BODY_FONTS.includes(input.font_body) ? input.font_body : (existing?.font_body || POSTCARD_BODY_FONTS[0]),
    logo_asset_id: assets.some((asset: any) => asset.id === logoAssetId && asset.kind === 'logo') ? logoAssetId : '',
    return_address: {
      line1: text(address.line1, 64),
      line2: text(address.line2, 64),
      city: text(address.city, 100),
      state: text(address.state, 30),
      zip: text(address.zip, 10),
    },
  };
  const saved = existing
    ? await base44.asServiceRole.entities.DirectMailBrandKit.update(existing.id, updates)
    : await base44.asServiceRole.entities.DirectMailBrandKit.create({ ...updates, assets: [] });
  return { ...(existing || {}), ...updates, ...(saved && typeof saved === 'object' ? saved : {}) };
}

async function addAsset(base44: any, managerId: string, body: any) {
  const kind = body?.kind === 'logo' ? 'logo' : body?.kind === 'photo' ? 'photo' : '';
  const url = String(body?.url || '').trim();
  if (!kind) throw new HttpError(400, 'invalid_request', 'Choose whether this is a logo or a photo.');
  if (!/^https:\/\/[^\s"'<>\\]+$/i.test(url) || url.length > 1000) throw new HttpError(400, 'invalid_request', 'The uploaded file did not return a usable address.');
  const width = Math.floor(Number(body?.width));
  const height = Math.floor(Number(body?.height));
  if (!(width > 0 && height > 0 && width < 40000 && height < 40000)) throw new HttpError(400, 'invalid_request', 'The image size could not be read.');

  const existing = await readBrandKit(base44, managerId);
  const assets = kitAssets(existing);
  if (assets.length >= MAX_ASSETS) throw new HttpError(400, 'asset_limit', `A workspace keeps up to ${MAX_ASSETS} images. Remove one first.`);
  const asset = {
    id: `ast_${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, '0')}`,
    kind,
    url,
    width,
    height,
    label: text(body?.label, 60),
    created_at: nowIso(),
  };
  const next = [...assets, asset];
  // The first logo a workspace uploads becomes its logo.
  const logoAssetId = existing?.logo_asset_id || (kind === 'logo' ? asset.id : '');
  if (existing) {
    await base44.asServiceRole.entities.DirectMailBrandKit.update(existing.id, { assets: next, logo_asset_id: logoAssetId });
  } else {
    await base44.asServiceRole.entities.DirectMailBrandKit.create({ manager_id: managerId, assets: next, logo_asset_id: logoAssetId });
  }
  return { asset, brand_kit: kitView({ ...(existing || { manager_id: managerId }), assets: next, logo_asset_id: logoAssetId }) };
}

async function removeAsset(base44: any, managerId: string, body: any) {
  const assetId = identifier(body?.asset_id, 'asset_id');
  const existing = await readBrandKit(base44, managerId);
  if (!existing) throw new HttpError(404, 'not_found', 'That image is no longer available.');
  const next = kitAssets(existing).filter((asset: any) => asset.id !== assetId);
  const logoAssetId = existing.logo_asset_id === assetId ? '' : existing.logo_asset_id || '';
  await base44.asServiceRole.entities.DirectMailBrandKit.update(existing.id, { assets: next, logo_asset_id: logoAssetId });
  return { brand_kit: kitView({ ...existing, assets: next, logo_asset_id: logoAssetId }) };
}

// ---------------------------------------------------------------------------
// Designs

async function readDesign(base44: any, managerId: string, designId: string) {
  const design = await base44.asServiceRole.entities.DirectMailDesign.get(designId).catch(() => null);
  if (!design || String(design.manager_id) !== managerId || design.archived === true) {
    throw new HttpError(404, 'design_not_found', 'That design is no longer available.');
  }
  return design;
}

function designSummary(record: any) {
  const hash = record.design_hash || postcardDesignHash(record.design);
  return {
    id: record.id,
    name: record.name || 'Untitled postcard',
    size: record.size,
    version: Number(record.version) || 1,
    updated_date: record.updated_date || record.created_date || null,
    approved: record.approved?.design_hash === hash,
    headline: text(record.design?.front?.headline, 80),
  };
}

function designView(record: any) {
  const design = normalizePostcardDesign(record.design);
  const hash = postcardDesignHash(design);
  const proof = record.proof?.design_hash === hash ? record.proof : null;
  return {
    ...designSummary({ ...record, design_hash: hash }),
    design,
    design_hash: hash,
    validation: validatePostcardDesign(design),
    messages: (Array.isArray(record.messages) ? record.messages : []).slice(-MAX_MESSAGES),
    suggestions: Array.isArray(record.suggestions) ? record.suggestions.slice(0, 3) : [],
    can_undo: Array.isArray(record.history) && record.history.length > 0,
    proof,
    proof_stale: !!record.proof && !proof,
  };
}

function nextVersion(record: any, design: any, source: string) {
  const history = [...(Array.isArray(record.history) ? record.history : []), {
    version: Number(record.version) || 1,
    design: normalizePostcardDesign(record.design),
    at: nowIso(),
    source,
  }].slice(-MAX_HISTORY);
  return {
    design,
    size: design.size,
    design_hash: postcardDesignHash(design),
    version: (Number(record.version) || 1) + 1,
    history,
  };
}

async function createDesign(base44: any, managerId: string, body: any) {
  const existing = toEntityArray(await base44.asServiceRole.entities.DirectMailDesign.filter({ manager_id: managerId }, '-created_date', MAX_DESIGNS + 1))
    .filter((design: any) => design.archived !== true);
  if (existing.length >= MAX_DESIGNS) throw new HttpError(400, 'design_limit', `A workspace keeps up to ${MAX_DESIGNS} designs. Remove one first.`);
  const kit = await readBrandKit(base44, managerId);
  const size = POSTCARD_SIZE_IDS.includes(body?.size) ? body.size : DEFAULT_POSTCARD_SIZE;
  const design = defaultPostcardDesign({ size, brand: brandFromKit(kit) });
  const created = await base44.asServiceRole.entities.DirectMailDesign.create({
    manager_id: managerId,
    name: text(body?.name, 80) || 'New mover postcard',
    size,
    design,
    version: 1,
    design_hash: postcardDesignHash(design),
    history: [],
    messages: [],
    suggestions: [...DESIGNER_QUICK_REPLIES].slice(0, 3),
    archived: false,
  });
  return designView(created);
}

async function chat(base44: any, managerId: string, body: any) {
  const record = await readDesign(base44, managerId, identifier(body?.design_id, 'design_id'));
  const message = text(body?.message, DESIGNER_MAX_MESSAGE);
  if (!message) throw new HttpError(400, 'invalid_request', 'Tell the designer what you would like on the card.');
  const kit = await readBrandKit(base44, managerId);

  let turn;
  try {
    turn = await runDesignerTurn({
      design: record.design,
      brandKit: kit || {},
      assets: kitAssets(kit),
      history: record.messages || [],
      message,
      invoke: ({ prompt, schema }: { prompt: string; schema: unknown }) => base44.integrations.Core.InvokeLLM({
        prompt,
        response_json_schema: schema,
        add_context_from_internet: false,
      }),
    });
  } catch (error) {
    console.error('Postcard designer failed:', (error as Error)?.message);
    throw new HttpError(502, 'designer_unavailable', 'The designer could not answer just now. Try again, or edit the card directly.');
  }

  const messages = [
    ...(Array.isArray(record.messages) ? record.messages : []),
    { role: 'user', content: message, at: nowIso() },
    { role: 'assistant', content: turn.reply, at: nowIso() },
  ].slice(-MAX_MESSAGES);
  const updates: Record<string, unknown> = { messages, suggestions: turn.suggestions };
  if (turn.changed) Object.assign(updates, nextVersion(record, turn.design, 'chat'));
  await base44.asServiceRole.entities.DirectMailDesign.update(record.id, updates);
  return { ...designView({ ...record, ...updates }), reply: turn.reply, changed: turn.changed, rejected: turn.rejected };
}

async function edit(base44: any, managerId: string, body: any) {
  const record = await readDesign(base44, managerId, identifier(body?.design_id, 'design_id'));
  if (!Array.isArray(body?.operations) || body.operations.length === 0 || body.operations.length > 40) {
    throw new HttpError(400, 'invalid_request', 'Send between 1 and 40 changes.');
  }
  const kit = await readBrandKit(base44, managerId);
  const result = applyPostcardOperations(record.design, body.operations, { assets: kitAssets(kit) });
  const changed = JSON.stringify(result.design) !== JSON.stringify(normalizePostcardDesign(record.design));
  const updates: Record<string, unknown> = {};
  const name = body?.name === undefined ? '' : text(body.name, 80);
  if (name && name !== record.name) updates.name = name;
  if (changed) Object.assign(updates, nextVersion(record, result.design, 'edit'));
  if (Object.keys(updates).length) await base44.asServiceRole.entities.DirectMailDesign.update(record.id, updates);
  return { ...designView({ ...record, ...updates }), changed, rejected: result.rejected };
}

async function undo(base44: any, managerId: string, body: any) {
  const record = await readDesign(base44, managerId, identifier(body?.design_id, 'design_id'));
  const history = Array.isArray(record.history) ? [...record.history] : [];
  const previous = history.pop();
  if (!previous?.design) throw new HttpError(400, 'nothing_to_undo', 'There is nothing to undo.');
  const design = normalizePostcardDesign(previous.design);
  const updates = {
    design,
    size: design.size,
    design_hash: postcardDesignHash(design),
    version: (Number(record.version) || 1) + 1,
    history,
  };
  await base44.asServiceRole.entities.DirectMailDesign.update(record.id, updates);
  return designView({ ...record, ...updates });
}

function lobFailure(result: any, what: string) {
  if (result.fatal) return new HttpError(502, 'lob_auth_failed', 'Lob rejected the test API key. Check the Lob keys in the Base44 secrets.');
  if (result.rejected) return new HttpError(422, 'lob_rejected', `Lob could not ${what}: ${result.message}`);
  return new HttpError(503, result.code || 'lob_unavailable', `Lob did not ${what} just now. Try again in a moment.`);
}

async function proof(base44: any, managerId: string, user: any, body: any) {
  const record = await readDesign(base44, managerId, identifier(body?.design_id, 'design_id'));
  const design = normalizePostcardDesign(record.design);
  const validation = validatePostcardDesign(design);
  if (!validation.ok) throw new HttpError(409, 'design_invalid', `Fix this before making a proof: ${validation.errors[0].message}`);
  const apiKey = proofApiKey();
  if (!apiKey) throw new HttpError(503, 'proof_key_missing', 'Add a Lob test key as LOB_TEST_API_KEY in the Base44 secrets to make proofs.');
  const kit = await readBrandKit(base44, managerId);
  const from = mailReturnAddress(kit || {});
  if (!from.ok) throw new HttpError(409, 'return_address_missing', `Finish your return address first. ${from.message}`);

  const hash = postcardDesignHash(design);
  let templates = record.lob_templates?.test?.design_hash === hash ? record.lob_templates.test : null;
  if (!templates?.front || !templates?.back) {
    const front = await createLobTemplate({ fetch, apiKey, description: `FirstKnock ${record.name || 'postcard'} front ${hash}`, html: renderPostcardHtml(design, 'front') });
    if (!front.ok) throw lobFailure(front, 'accept the front of the card');
    const back = await createLobTemplate({ fetch, apiKey, description: `FirstKnock ${record.name || 'postcard'} back ${hash}`, html: renderPostcardHtml(design, 'back') });
    if (!back.ok) throw lobFailure(back, 'accept the back of the card');
    templates = { design_hash: hash, front: front.id, back: back.id };
    await base44.asServiceRole.entities.DirectMailDesign.update(record.id, {
      lob_templates: { ...(record.lob_templates || {}), test: templates },
    });
  }

  // A test-key postcard is rendered by Lob but never printed or mailed. It is
  // addressed to the business itself so the address block shows real spacing.
  const postcard = await createLobPostcard({
    fetch,
    apiKey,
    body: {
      description: text(`FirstKnock proof - ${record.name || 'postcard'}`, 255),
      to: { ...from.payload, name: 'Current Resident' },
      from: from.payload,
      front: templates.front,
      back: templates.back,
      size: design.size,
      use_type: 'marketing',
      merge_variables: postcardMergeVariables(design, { promoCode: PROOF_PROMO_CODE }),
      metadata: { source: 'firstknock', fk_proof: 'true', fk_workspace_id: managerId, fk_design_id: String(record.id), fk_design_hash: hash },
    },
  });
  if (!postcard.ok) throw lobFailure(postcard, 'render the proof');

  const savedProof = {
    design_hash: hash,
    postcard_id: postcard.id,
    url: postcard.url,
    front_thumbnail: postcard.frontThumbnail,
    back_thumbnail: postcard.backThumbnail,
    created_at: nowIso(),
  };
  const lobTemplates = { ...(record.lob_templates || {}), test: templates };
  await base44.asServiceRole.entities.DirectMailDesign.update(record.id, { proof: savedProof, lob_templates: lobTemplates });
  return designView({ ...record, proof: savedProof, lob_templates: lobTemplates });
}

async function approve(base44: any, managerId: string, user: any, body: any) {
  const record = await readDesign(base44, managerId, identifier(body?.design_id, 'design_id'));
  const design = normalizePostcardDesign(record.design);
  const hash = postcardDesignHash(design);
  if (!validatePostcardDesign(design).ok) throw new HttpError(409, 'design_invalid', 'Fix the print problems before approving this card.');
  if (record.proof?.design_hash !== hash) throw new HttpError(409, 'proof_required', 'Make a print proof of this version before approving it.');
  const approved = { design_hash: hash, version: Number(record.version) || 1, at: nowIso(), by_email: String(user.email || '') };
  await base44.asServiceRole.entities.DirectMailDesign.update(record.id, { approved, design_hash: hash });
  return designView({ ...record, approved, design_hash: hash });
}

async function studioState(base44: any, managerId: string) {
  const [kit, designs] = await Promise.all([
    readBrandKit(base44, managerId),
    base44.asServiceRole.entities.DirectMailDesign.filter({ manager_id: managerId }, '-updated_date', MAX_DESIGNS + 20),
  ]);
  return {
    success: true,
    brand_kit: kitView(kit),
    designs: toEntityArray(designs).filter((design: any) => design.archived !== true).slice(0, MAX_DESIGNS).map(designSummary),
    proof_ready: !!proofApiKey(),
    quick_replies: DESIGNER_QUICK_REPLIES,
  };
}

Deno.serve(async (req) => {
  try {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) throw new HttpError(401, 'unauthorized', 'Sign in to use direct mail.');

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'invalid_request', 'Request body must be a JSON object.');
    }
    const access = directMailAccess(user, Deno.env.get('LOB_DIRECT_MAIL_ALLOWED_EMAILS') || '');
    if (!access.allowed) {
      throw new HttpError(403, access.reason === 'manager_required' ? 'manager_required' : 'direct_mail_not_enabled',
        'Direct mail is not enabled for this account.');
    }
    const managerId = String(tenantManagerId(user) || '');
    if (!managerId) throw new HttpError(403, 'manager_account_unavailable', 'This team account could not be resolved.');

    switch (String(body.action || '')) {
      case 'state':
        return json(await studioState(base44, managerId));
      case 'save_brand_kit':
        return json({ success: true, brand_kit: kitView(await saveBrandKit(base44, managerId, body)) });
      case 'add_asset':
        return json({ success: true, ...(await addAsset(base44, managerId, body)) });
      case 'remove_asset':
        return json({ success: true, ...(await removeAsset(base44, managerId, body)) });
      case 'create_design':
        return json({ success: true, design: await createDesign(base44, managerId, body) });
      case 'get_design':
        return json({ success: true, design: designView(await readDesign(base44, managerId, identifier(body.design_id, 'design_id'))) });
      case 'archive_design': {
        const record = await readDesign(base44, managerId, identifier(body.design_id, 'design_id'));
        await base44.asServiceRole.entities.DirectMailDesign.update(record.id, { archived: true });
        return json({ success: true });
      }
      case 'chat':
        return json({ success: true, design: await chat(base44, managerId, body) });
      case 'edit':
        return json({ success: true, design: await edit(base44, managerId, body) });
      case 'undo':
        return json({ success: true, design: await undo(base44, managerId, body) });
      case 'proof':
        return json({ success: true, design: await proof(base44, managerId, user, body) });
      case 'approve':
        return json({ success: true, design: await approve(base44, managerId, user, body) });
      default:
        throw new HttpError(400, 'unknown_action', 'Unknown studio action.');
    }
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.code, message: error.message }, error.status);
    console.error('directMailStudio failed:', (error as Error)?.message);
    return json({ error: 'studio_failed', message: 'The postcard studio request failed. Try again.' }, 500);
  }
});
