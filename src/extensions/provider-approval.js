// Server-side provider tools can incur charges before the Room receives a tool
// call. Intercept the outgoing request itself. Keep this separate from hub.list:
// the model must never see or invoke the approval callback.
import { AGENTS, AGENT_ORDER } from '../agents.js';
import { randomToken } from '../security.js';
import { VeniceClient } from '../ai/venice.js';

function features(body) {
  if (typeof body !== 'string') return [];
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return [];
  }
  // Exclude the Room's local function schemas. Never copy request content,
  // URLs, headers, file bytes, model prompts or credentials into the card.
  const tools = Array.isArray(data?.tools) ? data.tools : [];
  return tools.map((t) => t?.type).filter((t) => typeof t === 'string' && t !== 'function');
}

/**
 * Use instead of registry.create in the Room. requestApproval must resolve
 * to {id, allow:true} ONLY for the authenticated human's matching decision.
 * The Room owns card delivery, access checks and cancellation on logout.
 * One provider request may include several native tool uses. They cannot
 * be interrupted individually after the provider receives the request.
 */
export function createGuardedClient(
  registry,
  {
    agentId,
    authType,
    model,
    credentials,
    fetchImpl = fetch,
    requestApproval,
    currency = 'USD',
    costEstimate,
    ttlMs = 120000,
  },
) {
  if (!AGENT_ORDER.includes(agentId)) throw new Error('Unbekanntes Mitglied.');
  const provider = AGENTS[agentId].provider;
  if (!registry.authTypes(provider).includes(authType))
    throw new Error('Anmeldeart nicht verfügbar. Kein API-Wechsel.');
  if (
    typeof requestApproval !== 'function' ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < 1 ||
    ttlMs > 3600000 ||
    !/^[A-Z]{3}$/.test(currency)
  )
    throw new Error('Ungültige Freigabekonfiguration.');

  async function guardedFetch(url, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    const path = new URL(url).pathname;
    const signal = init.signal;
    signal?.throwIfAborted();
    // Only the existing model catalogue lookup is exempt.
    if (method === 'GET' && /\/models$/.test(path)) return fetchImpl(url, { ...init, redirect: 'error' });
    const operation =
      method === 'GET' ? 'Datei abrufen' : path.endsWith('/files') ? 'Datei übertragen' : 'Modellanfrage';
    const details = { provider, model, authType, operation, tools: features(init.body) };
    const cost = costEstimate?.(structuredClone(details)) ?? null;
    if (cost !== null && (!Number.isFinite(cost) || cost < 0)) throw new Error('Ungültige Kostenschätzung.');
    const id = randomToken(16);
    const expiresAt = Date.now() + ttlMs;
    const approvalSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(ttlMs)]) : AbortSignal.timeout(ttlMs);
    let cancel;
    const stop = new Promise((_, reject) => {
      cancel = () => reject(approvalSignal.reason);
      approvalSignal.addEventListener('abort', cancel, { once: true });
    });
    let answer;
    try {
      const card = {
        id,
        agentId,
        name: 'provider_request',
        permission: 'paid',
        paid: true,
        details,
        cost,
        currency,
        expiresAt,
        text: operation + ' · ' + provider + ' · ' + model + ' · mögliche Kosten inkl. Anbieterwerkzeuge',
      };
      answer = await Promise.race([requestApproval(card, approvalSignal), stop]);
    } finally {
      approvalSignal.removeEventListener('abort', cancel);
    }
    approvalSignal.throwIfAborted();
    if (answer?.id !== id || answer?.allow !== true || Date.now() >= expiresAt)
      throw new Error('Keine Freigabe für diese Anfrage.');
    return fetchImpl(url, { ...init, redirect: 'error' });
  }

  // authFetchImpl: Token-Erneuerung der Abo-Anmeldungen läuft ohne Freigabekarte (Claude, siehe PR #7).
  const result = registry.create({ provider, authType, model, credentials, fetchImpl: guardedFetch, authFetchImpl: fetchImpl });
  // „venice“ ist der Name des Registry-Eintrags. Nur der dazugehörige
  // Venice-Client mit dem expliziten Venice-Schlüssel ist hier zulässig.
  const venice = authType === 'venice' && result.client instanceof VeniceClient &&
    result.auth.name === 'venice' && result.auth.type === 'apiKey';
  if (!venice && result.auth.type !== authType) throw new Error('Abweichende Anmeldeart gesperrt.');
  return result;
}
