import { base44 } from '@/api/base44Client';

const FUNCTION_NAME = 'lobDirectMail';

const SAFE_ERROR_MESSAGES = Object.freeze({
  unauthorized: 'Sign in again to use direct mail.',
  manager_required: 'Only a team manager can send homes to Lob.',
  direct_mail_not_enabled: 'Direct mail is not enabled for this account.',
  manager_account_unavailable: 'FirstKnock could not resolve this team account. Sign in again.',
  lob_not_configured: 'Lob is not connected yet. Add LOB_API_KEY to the Base44 secrets.',
  lob_auth_failed: 'Lob rejected the API key. Check LOB_API_KEY in the Base44 secrets.',
  route_access_denied: 'One of the selected routes is no longer available.',
  route_not_in_workspace: 'Only routes from your own workspace can be sent.',
  property_not_on_route: 'A home is no longer on its route. Reload the addresses and try again.',
  mixed_workspaces: 'Send homes from one workspace at a time.',
  invalid_request: 'The request was not valid. Reload the addresses and try again.',
});

export function directMailErrorMessage(error) {
  const data = error?.response?.data || error?.data || {};
  return SAFE_ERROR_MESSAGES[data.error] || data.message || error?.message || 'Direct mail request failed.';
}

async function call(action, payload = {}, timeoutMs = 45_000) {
  let timer;
  try {
    const response = await Promise.race([
      base44.functions.invoke(FUNCTION_NAME, { action, ...payload }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('Lob is taking too long to answer. Try again.'), { code: 'TIMEOUT' })), timeoutMs);
      }),
    ]);
    return response?.data ?? response;
  } finally {
    clearTimeout(timer);
  }
}

export const getDirectMailCapability = () => call('capability', {}, 15_000);
export const getDirectMailHistory = () => call('history', {}, 20_000);
export const checkDirectMailSent = (addressHashes) => call('check_sent', { address_hashes: addressHashes }, 30_000);
export const sendDirectMailChunk = ({ batchId, recipientMode, recipients }) => call('send', {
  batch_id: batchId,
  recipient_mode: recipientMode,
  recipients,
});
