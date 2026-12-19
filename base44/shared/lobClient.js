/**
 * Minimal Lob HTTP client for postcards and templates.
 *
 * The caller passes its own `fetch` so the Base44 functions and the tests use
 * the same code. Every outcome is a value, never a throw, and says whether the
 * request can be repeated safely:
 *
 *   rejected   Lob refused the request (bad address, bad HTML). Do not retry.
 *   fatal      The API key was refused. Stop the whole run.
 *   retryable  Lob did not process the request (rate limit). Retry later.
 *   uncertain  The request may have reached Lob (timeout, network, 5xx). Only
 *              safe to repeat with the same Idempotency-Key.
 */

export const LOB_API_BASE = 'https://api.lob.com/v1';
export const LOB_REQUEST_TIMEOUT_MS = 12_000;

async function errorMessage(response) {
    const body = await response.json().catch(() => null);
    return String(body?.error?.message || body?.message || '').replace(/\s+/g, ' ').trim().slice(0, 300);
}

function retryAfterMs(response, maxMs) {
    const retryAfter = Number(response.headers.get('retry-after'));
    if (response.headers.has('retry-after') && Number.isFinite(retryAfter) && retryAfter >= 0) return Math.min(retryAfter * 1000, maxMs);
    const reset = Number(response.headers.get('ratelimit-reset'));
    // Lob sends the reset as UTC epoch seconds.
    if (Number.isFinite(reset) && reset > 0) return Math.min(Math.max(reset * 1000 - Date.now(), 0), maxMs);
    return maxMs;
}

/**
 * POSTs JSON to Lob.
 * @param {{
 *   fetch: typeof fetch,
 *   apiKey: string,
 *   path: string,
 *   body: unknown,
 *   idempotencyKey?: string,
 *   timeoutMs?: number,
 * }} request
 */
export async function lobPost({ fetch: fetchImpl, apiKey, path, body, idempotencyKey = '', timeoutMs = LOB_REQUEST_TIMEOUT_MS }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers = {
        Authorization: `Basic ${btoa(`${apiKey}:`)}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
    };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

    let response;
    try {
        response = await fetchImpl(`${LOB_API_BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
    } catch (error) {
        const timedOut = error?.name === 'AbortError';
        return {
            ok: false,
            uncertain: true,
            code: timedOut ? 'lob_timeout' : 'lob_network_error',
            message: timedOut ? 'Lob did not answer in time.' : 'Lob could not be reached.',
        };
    } finally {
        clearTimeout(timer);
    }

    if (response.ok) {
        const data = await response.json().catch(() => null);
        if (data && typeof data === 'object' && data.id) return { ok: true, data };
        return { ok: false, uncertain: true, code: 'lob_bad_response', message: 'Lob answered without an ID.' };
    }
    if (response.status === 429) {
        const waitMs = retryAfterMs(response, 6_000);
        await response.body?.cancel().catch(() => {});
        return { ok: false, retryable: true, waitMs, code: 'lob_rate_limited', message: 'Lob is rate limiting requests. Try again shortly.' };
    }
    const detail = await errorMessage(response);
    if (response.status === 401 || response.status === 403) {
        return { ok: false, fatal: true, code: 'lob_auth_failed', message: detail || 'Lob rejected the API key.' };
    }
    if (response.status >= 500) {
        return { ok: false, uncertain: true, code: 'lob_unavailable', message: detail || `Lob returned an error (${response.status}).` };
    }
    return { ok: false, rejected: true, status: response.status, code: 'lob_rejected', message: detail || 'Lob rejected this request.' };
}

/** Uploads one side of a design as a saved HTML template; resolves to its tmpl_ ID. */
export async function createLobTemplate({ fetch: fetchImpl, apiKey, description, html }) {
    const result = await lobPost({ fetch: fetchImpl, apiKey, path: '/templates', body: { description: String(description).slice(0, 255), html } });
    if (!result.ok) return result;
    return String(result.data.id).startsWith('tmpl_')
        ? { ok: true, id: result.data.id }
        : { ok: false, uncertain: true, code: 'lob_bad_response', message: 'Lob did not return a template ID.' };
}

/** Creates one postcard; resolves to the fields FirstKnock keeps. */
export async function createLobPostcard({ fetch: fetchImpl, apiKey, body, idempotencyKey, timeoutMs }) {
    const result = await lobPost({ fetch: fetchImpl, apiKey, path: '/postcards', body, idempotencyKey, timeoutMs });
    if (!result.ok) return result;
    const data = result.data;
    if (!String(data.id).startsWith('psc_')) {
        return { ok: false, uncertain: true, code: 'lob_bad_response', message: 'Lob did not return a postcard ID.' };
    }
    const thumbnails = Array.isArray(data.thumbnails) ? data.thumbnails : [];
    return {
        ok: true,
        id: data.id,
        url: typeof data.url === 'string' ? data.url : '',
        expectedDeliveryDate: typeof data.expected_delivery_date === 'string' ? data.expected_delivery_date : '',
        frontThumbnail: String(thumbnails[0]?.large || thumbnails[0]?.medium || ''),
        backThumbnail: String(thumbnails[1]?.large || thumbnails[1]?.medium || ''),
    };
}
