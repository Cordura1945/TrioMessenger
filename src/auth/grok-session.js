// Grok über das Abo (SuperGrok / X Premium+) statt API-Key.
//
// Anmeldung per Gerätecode (OAuth 2.0 Device Authorization Grant) bei auth.x.ai:
// Trio zeigt einen Code, du bestätigst ihn bei xAI, der Server holt die Tokens
// und erneuert sie selbst. Es wird nichts aus Browser-Sitzungen kopiert.
//
// Hinweis: xAI bietet noch keine eigene Client-Registrierung für Drittanbieter an.
// Trio nutzt – wie andere Tools (Hermes, OpenClaw, LobeHub, Agno) – den öffentlichen
// Client der Grok-CLI. Florian hat das so entschieden (Issue #2).
import { postForm } from './oauth-http.js';
import { AuthError } from './providers.js';

export const XAI_DEVICE_CODE_URL = 'https://auth.x.ai/oauth2/device/code';
export const XAI_TOKEN_URL = 'https://auth.x.ai/oauth2/token';
export const XAI_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
export const XAI_SCOPE = 'openid profile email offline_access grok-cli:access api:access conversations:read conversations:write';
export const GROK_CREDENTIAL = 'xai:session';
const REFRESH_MARGIN_MS = 10 * 60 * 1000;

/** Schritt 1: Code anfordern. `pending` speichert der Server. */
export async function startGrokDeviceLogin(fetchImpl = fetch) {
  const { ok, data } = await postForm(fetchImpl, XAI_DEVICE_CODE_URL, { client_id: XAI_CLIENT_ID, scope: XAI_SCOPE });
  if (!ok || !data.device_code) throw new AuthError(`xAI-Anmeldung konnte nicht starten: ${data.error_description || data.error || 'unbekannt'}`);
  const expiresIn = Number(data.expires_in) || 900;
  return {
    show: {
      userCode: data.user_code,
      verificationUri: data.verification_uri,
      verificationUriComplete: data.verification_uri_complete || data.verification_uri,
      expiresIn,
      interval: Number(data.interval) || 5,
    },
    pending: { deviceCode: data.device_code, interval: Number(data.interval) || 5, expiresAt: Date.now() + expiresIn * 1000, lastPoll: 0 },
  };
}

/**
 * Schritt 2: nachfragen, ob bestätigt wurde.
 * @returns {Promise<{ status: 'pending', interval } | { status: 'done', session }>}
 */
export async function pollGrokDeviceLogin(pending, fetchImpl = fetch) {
  if (!pending || Date.now() > pending.expiresAt) throw new AuthError('Der Code ist abgelaufen – bitte neu starten.');
  const { ok, data } = await postForm(fetchImpl, XAI_TOKEN_URL, {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: pending.deviceCode,
    client_id: XAI_CLIENT_ID,
  });
  if (ok && data.access_token) return { status: 'done', session: sessionFromTokens(data, {}) };
  if (data.error === 'authorization_pending') return { status: 'pending', interval: pending.interval };
  if (data.error === 'slow_down') return { status: 'pending', interval: pending.interval + 5 };
  if (data.error === 'access_denied') throw new AuthError('Anmeldung bei xAI abgelehnt.');
  if (data.error === 'expired_token') throw new AuthError('Der Code ist abgelaufen – bitte neu starten.');
  throw new AuthError(`xAI-Anmeldung fehlgeschlagen: ${data.error_description || data.error || 'unbekannt'}`);
}

function sessionFromTokens(data, base) {
  const claims = data.id_token ? safeClaims(data.id_token) : {};
  return {
    ...base,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || base.refreshToken || null,
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    email: claims.email || base.email || '',
  };
}

function safeClaims(jwt) {
  try {
    const part = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(part + '==='.slice((part.length + 3) % 4)));
  } catch {
    return {};
  }
}

/** Nimmt auch das Format von ~/.grok/auth.json an ({ "https://auth.x.ai::…": { key, refresh_token } }). */
export function normalizeGrokSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let s = raw;
  if (!s.accessToken && !s.access_token && !s.key) {
    const nested = Object.entries(raw).find(([k, v]) => k.includes('::') && v && typeof v === 'object');
    if (nested) s = nested[1];
  }
  const accessToken = s.accessToken || s.access_token || s.key || null;
  if (!accessToken && !s.refreshToken && !s.refresh_token) return null;
  const expires = s.expiresAt || s.expires_at || null;
  return {
    accessToken,
    refreshToken: s.refreshToken || s.refresh_token || null,
    expiresAt: expires ? (Number(expires) < 1e12 ? Number(expires) * 1000 : Number(expires)) : null,
    baseUrl: s.baseUrl || raw.baseUrl || null,
    email: s.email || '',
  };
}

export async function refreshGrokSession(session, fetchImpl = fetch) {
  if (!session?.refreshToken) throw new AuthError('Grok-Anmeldung ist abgelaufen – bitte neu anmelden.');
  const { ok, data } = await postForm(fetchImpl, XAI_TOKEN_URL, { grant_type: 'refresh_token', refresh_token: session.refreshToken, client_id: XAI_CLIENT_ID });
  if (!ok || !data.access_token) {
    const error = new AuthError(data.error === 'invalid_grant' ? 'Grok-Anmeldung ist abgelaufen – bitte in den Einstellungen neu anmelden.' : `Grok-Token konnte nicht erneuert werden: ${data.error_description || data.error}`);
    error.invalidGrant = data.error === 'invalid_grant';
    throw error;
  }
  return sessionFromTokens(data, session);
}

const refreshing = new Map();

export class GrokSessionAuthProvider {
  constructor({ credentials, fetchImpl, name = GROK_CREDENTIAL }) {
    this.type = 'session';
    this.credentials = credentials;
    this.fetchImpl = fetchImpl || ((...args) => fetch(...args));
    this.name = name;
  }

  async load() {
    const raw = await this.credentials.get(this.name);
    if (!raw) return null;
    try {
      return normalizeGrokSession(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async isConfigured() {
    return Boolean((await this.load())?.accessToken);
  }

  async getRequestAuth() {
    let session = await this.load();
    if (!session?.accessToken) throw new AuthError('Grok ist nicht angemeldet – Einstellungen → Grok → „Mit Grok anmelden“.');
    if (session.expiresAt && session.expiresAt - Date.now() < REFRESH_MARGIN_MS && session.refreshToken) session = await this.#refresh();
    return { headers: { authorization: `Bearer ${session.accessToken}` }, baseUrl: session.baseUrl || undefined };
  }

  /** Merkt sich z. B. die funktionierende Adresse. */
  async update(patch) {
    const session = (await this.load()) || {};
    await this.credentials.set(this.name, JSON.stringify({ ...session, ...patch }));
  }

  async #refresh() {
    if (!refreshing.has(this.name)) {
      const run = (async () => {
        const current = await this.load();
        if (current?.expiresAt && current.expiresAt - Date.now() >= REFRESH_MARGIN_MS) return current;
        const next = await refreshGrokSession(current, this.fetchImpl);
        await this.credentials.set(this.name, JSON.stringify(next));
        return next;
      })().finally(() => refreshing.delete(this.name));
      refreshing.set(this.name, run);
    }
    return refreshing.get(this.name);
  }

  async describe() {
    const session = await this.load();
    return session?.accessToken ? `Grok-Abo${session.email ? ` (${session.email})` : ''}` : 'Grok-Abo: nicht angemeldet';
  }
}
