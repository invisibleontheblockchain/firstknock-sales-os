import { base44 } from '@/api/base44Client';

// Calls to the postcard studio (designs, brand kit, proofs) and to mailings
// (audience, pricing, payment, sending, tracking). Both functions decide what
// is allowed; this file only carries requests and turns errors into sentences.

const STUDIO = 'directMailStudio';
const CAMPAIGN = 'directMailCampaign';

const SAFE_ERROR_MESSAGES = Object.freeze({
  unauthorized: 'Sign in again to use direct mail.',
  manager_required: 'Only the workspace owner can do that.',
  direct_mail_not_enabled: 'Direct mail is not enabled for this account.',
  manager_account_unavailable: 'FirstKnock could not resolve this team account. Sign in again.',
  lob_not_configured: 'Lob is not connected yet. Add LOB_API_KEY to the Base44 secrets.',
  lob_auth_failed: 'Lob rejected the API key. Check the Lob keys in the Base44 secrets.',
  stripe_not_configured: 'Payments are not connected for this app yet.',
  database_not_configured: 'The property database is not connected, so homes cannot be loaded.',
});

export function mailErrorMessage(error) {
  const data = error?.response?.data || error?.data || {};
  return SAFE_ERROR_MESSAGES[data.error] || data.message || error?.message || 'That did not work. Try again.';
}

export function mailErrorCode(error) {
  return (error?.response?.data || error?.data || {}).error || error?.code || '';
}

async function call(functionName, action, payload = {}, timeoutMs = 45_000) {
  let timer;
  try {
    const response = await Promise.race([
      base44.functions.invoke(functionName, { action, ...payload }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('That is taking too long. Try again.'), { code: 'TIMEOUT' })), timeoutMs);
      }),
    ]);
    return response?.data ?? response;
  } finally {
    clearTimeout(timer);
  }
}

// Studio
export const getStudioState = () => call(STUDIO, 'state', {}, 30_000);
export const saveBrandKit = (brandKit) => call(STUDIO, 'save_brand_kit', { brand_kit: brandKit }, 30_000);
export const addStudioAsset = (asset) => call(STUDIO, 'add_asset', asset, 30_000);
export const removeStudioAsset = (assetId) => call(STUDIO, 'remove_asset', { asset_id: assetId }, 30_000);
export const createDesign = ({ name, size }) => call(STUDIO, 'create_design', { name, size }, 30_000);
export const getDesign = (designId) => call(STUDIO, 'get_design', { design_id: designId }, 30_000);
export const archiveDesign = (designId) => call(STUDIO, 'archive_design', { design_id: designId }, 30_000);
// The designer may take two model calls when it has to repair a print problem.
export const chatWithDesigner = (designId, message) => call(STUDIO, 'chat', { design_id: designId, message }, 120_000);
export const editDesign = (designId, operations, name) => call(STUDIO, 'edit', { design_id: designId, operations, name }, 30_000);
export const undoDesign = (designId) => call(STUDIO, 'undo', { design_id: designId }, 30_000);
export const proofDesign = (designId) => call(STUDIO, 'proof', { design_id: designId }, 60_000);
export const approveDesign = (designId) => call(STUDIO, 'approve', { design_id: designId }, 30_000);

// Mailings
export const getMailCapability = () => call(CAMPAIGN, 'capability', {}, 20_000);
export const previewMailAudience = (request) => call(CAMPAIGN, 'audience_preview', request, 60_000);
export const checkMailedKeys = (mailKeys) => call(CAMPAIGN, 'check_mailed', { mail_keys: mailKeys }, 60_000);
export const createMailCampaign = (request) => call(CAMPAIGN, 'create_campaign', request, 30_000);
export const addMailRecipients = (campaignId, recipients) => call(CAMPAIGN, 'add_recipients', { campaign_id: campaignId, recipients }, 60_000);
export const finalizeMailRecipients = (campaignId) => call(CAMPAIGN, 'finalize_recipients', { campaign_id: campaignId }, 60_000);
export const startMailCheckout = (campaignId, urls) => call(CAMPAIGN, 'checkout', { campaign_id: campaignId, ...urls }, 30_000);
export const confirmMailPayment = (campaignId) => call(CAMPAIGN, 'confirm_payment', { campaign_id: campaignId }, 30_000);
export const sendMailChunk = (campaignId) => call(CAMPAIGN, 'send', { campaign_id: campaignId }, 60_000);
export const cancelMailCampaign = (campaignId) => call(CAMPAIGN, 'cancel', { campaign_id: campaignId }, 30_000);
export const getMailCampaign = (campaignId) => call(CAMPAIGN, 'get_campaign', { campaign_id: campaignId }, 60_000);
export const listMailCampaigns = () => call(CAMPAIGN, 'list_campaigns', {}, 30_000);
