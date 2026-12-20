// ChatGPT-Abo („Sign in with ChatGPT“, Plan Usage) für Trio.
//
// Umsetzung nach OpenAIs Anleitung für Open-Source-Apps auf einem eigenen Server
// (developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms):
//   1. Der Server hat eine feste Host-ID (ext_agent_host_id).
//   2. Die Anmeldung läuft im Browser auf dem iPhone. Der Rückruf geht an
//      http://127.0.0.1:1455/auth/callback – die Trio-App fängt ihn ab
//      (in Safari: Adresse kopieren und in Trio einfügen).
//   3. Der Server tauscht den Code gegen Tokens, prüft das ID-Token und
//      speichert alles im CredentialStore. Erneuern macht der Server selbst.
// Tokens verlassen den Server nie; nach außen gibt es nur E-Mail und Status.
import { postForm } from './oauth-http.js';
import { AuthError } from './providers.js';

export const OPENAI_AUTH_ISSUER = 'https://auth.openai.com';
export const OPENAI_AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize';
export const OPENAI_TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token';
export const OPENAI_RESOURCE = 'https://api.openai.com/v1';
export const CHATGPT_SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
export const CHATGPT_REDIRECT_URI = 'http://127.0.0.1:1455/auth/callback';
export const CHATGPT_CREDENTIAL = 'openai:chatgpt';
const REFRESH_MARGIN_MS = 2 * 60 * 1000;
const PENDING_MAX_AGE_MS = 20 * 60 * 1000;

// ------------------------------------------------------------ kleine Helfer

export function base64url(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(text) {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export function randomString(bytes = 32) {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function pkceChallenge(verifier) {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

export function decodeJwt(token) {
  const [header, payload] = String(token).split('.');
  return { header: JSON.parse(new TextDecoder().decode(fromBase64url(header))), payload: JSON.parse(new TextDecoder().decode(fromBase64url(payload))) };
}

// ------------------------------------------------------------ Anmeldung

/**
 * Baut die Anmelde-Adresse. `pending` muss der Aufrufer sicher speichern (Server).
 * @param {object} o
 * @param {string} o.hostId           feste ext_agent_host_id des Servers (urn:uuid:…)
 * @param {string} [o.clientId]       bei erneuter Anmeldung die ausgegebene client_id
 * @param {string} [o.loginHint]
 */
export async function startChatGPTLogin({ hostId, clientId, loginHint, idTokenHint, redirectUri = CHATGPT_REDIRECT_URI, appName = 'Trio' }) {
  const state = randomString(24);
  const nonce = randomString(24);
  const verifier = randomString(48);
  const params = new URLSearchParams({
    client_id: clientId || 'dynamic_agent_client',
    ext_agent_host_id: hostId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: CHATGPT_SCOPE,
    resource: OPENAI_RESOURCE,
    state,
    nonce,
    code_challenge: await pkceChallenge(verifier),
    code_challenge_method: 'S256',
  });
  if (!clientId) params.set('agent_name_hint', appName);
  if (loginHint) params.set('login_hint', loginHint);
  if (idTokenHint) params.set('id_token_hint', idTokenHint);
  return {
    url: `${OPENAI_AUTHORIZE_URL}?${params}`,
    pending: { state, nonce, verifier, redirectUri, clientId: clientId || null, created: Date.now() },
  };
}

/**
 * Schließt die Anmeldung ab: Rückruf-Adresse prüfen, Code tauschen, ID-Token prüfen.
 * @returns {Promise<object>} Sitzung zum Speichern
 */
export async function finishChatGPTLogin({ callbackUrl, pending, hostId, fetchImpl = fetch, verifyIdToken = verifyOpenAIIdToken }) {
  if (!pending || Date.now() - pending.created > PENDING_MAX_AGE_MS) throw new AuthError('Anmeldung abgelaufen – bitte neu starten.');
  let url;
  try {
    url = new URL(String(callbackUrl).trim());
  } catch {
    throw new AuthError('Das ist keine gültige Adresse.');
  }
  const q = url.searchParams;
  if (q.get('state') !== pending.state) throw new AuthError('Die Anmeldung passt nicht zu dieser Anfrage (state). Bitte neu starten.');
  if (q.get('error')) throw new AuthError(q.get('error') === 'access_denied' ? 'Anmeldung abgebrochen.' : `Anmeldung fehlgeschlagen: ${q.get('error')}`);
  const code = q.get('code');
  if (!code) throw new AuthError('In der Adresse fehlt der Code.');
  const returnedClient = q.get('client_id');
  if (pending.clientId && returnedClient && returnedClient !== pending.clientId) throw new AuthError('Unerwartete client_id – Anmeldung verworfen.');
  const clientId = pending.clientId || returnedClient;
  if (!clientId) throw new AuthError('OpenAI hat keine client_id zurückgegeben.');

  const { ok, data } = await postForm(fetchImpl, OPENAI_TOKEN_URL, {
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    code_verifier: pending.verifier,
    redirect_uri: pending.redirectUri,
    resource: OPENAI_RESOURCE,
  });
  if (!ok || !data.access_token) throw new AuthError(`Code-Tausch fehlgeschlagen: ${data.error_description || data.error || 'unbekannt'}`);
  const scope = data.scope || q.get('scope') || '';
  if (!scope.split(/\s+/).includes('chatgpt.tokens.use.direct')) throw new AuthError('Dein Konto hat die Nutzung des Abos nicht freigegeben (Plus oder Pro nötig).');
  if (!data.id_token) throw new AuthError('OpenAI hat kein ID-Token geschickt.');
  const claims = await verifyIdToken(data.id_token, { clientId, nonce: pending.nonce, fetchImpl });

  return sessionFromTokens(data, { clientId, hostId, sub: claims.sub, email: claims.email || '' });
}

function sessionFromTokens(data, base) {
  const now = Date.now();
  return {
    ...base,
    accessToken: data.access_token,
    refreshToken: data.refresh_token || base.refreshToken || null,
    idToken: data.id_token || base.idToken || null,
    expiresAt: now + (Number(data.expires_in) || 3600) * 1000,
    earliestRefreshAt: data.earliest_refresh_at ? Number(data.earliest_refresh_at) * (String(data.earliest_refresh_at).length <= 10 ? 1000 : 1) : null,
  };
}

/** Erneuert die Tokens (Refresh-Token rotiert, deshalb immer das neue speichern). */
export async function refreshChatGPTSession(session, fetchImpl = fetch) {
  if (!session?.refreshToken || !session.clientId) throw new AuthError('ChatGPT-Anmeldung fehlt – bitte neu anmelden.');
  const { ok, data } = await postForm(fetchImpl, OPENAI_TOKEN_URL, {
    grant_type: 'refresh_token',
    client_id: session.clientId,
    refresh_token: session.refreshToken,
    resource: OPENAI_RESOURCE,
  });
  if (!ok || !data.access_token) {
    const error = new AuthError(data.error === 'invalid_grant' ? 'ChatGPT-Anmeldung ist abgelaufen – bitte in den Einstellungen neu anmelden.' : `ChatGPT-Token konnte nicht erneuert werden: ${data.error_description || data.error}`);
    error.invalidGrant = data.error === 'invalid_grant';
    throw error;
  }
  return sessionFromTokens(data, { ...session, refreshToken: data.refresh_token || session.refreshToken });
}

/** Meldet ab (Refresh-Token widerrufen). Fehler sind nicht schlimm – lokal wird trotzdem gelöscht. */
export async function revokeChatGPTSession(session, fetchImpl = fetch) {
  if (!session?.refreshToken) return false;
  try {
    const config = await (await fetchImpl(`${OPENAI_AUTH_ISSUER}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(15_000) })).json();
    if (!config.revocation_endpoint) return false;
    const { ok } = await postForm(fetchImpl, config.revocation_endpoint, { token: session.refreshToken, token_type_hint: 'refresh_token', client_id: session.clientId });
    return ok;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ ID-Token prüfen (RS256 über JWKS)

const jwksCache = { keys: null, at: 0 };

export async function verifyOpenAIIdToken(idToken, { clientId, nonce, fetchImpl = fetch }) {
  const [h, p, s] = String(idToken).split('.');
  if (!h || !p || !s) throw new AuthError('ID-Token ist ungültig.');
  const { header, payload } = decodeJwt(idToken);
  if (header.alg !== 'RS256') throw new AuthError('ID-Token: unbekannte Signatur.');
  if (!jwksCache.keys || Date.now() - jwksCache.at > 3_600_000) {
    const config = await (await fetchImpl(`${OPENAI_AUTH_ISSUER}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(15_000) })).json();
    const jwks = await (await fetchImpl(config.jwks_uri, { signal: AbortSignal.timeout(15_000) })).json();
    jwksCache.keys = jwks.keys || [];
    jwksCache.at = Date.now();
  }
  const jwk = jwksCache.keys.find((k) => k.kid === header.kid) || (jwksCache.keys.length === 1 ? jwksCache.keys[0] : null);
  if (!jwk) throw new AuthError('ID-Token: Schlüssel nicht gefunden.');
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromBase64url(s), new TextEncoder().encode(`${h}.${p}`));
  if (!valid) throw new AuthError('ID-Token: Signatur stimmt nicht.');
  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (payload.iss !== OPENAI_AUTH_ISSUER) throw new AuthError('ID-Token: falscher Aussteller.');
  if (!audience.includes(clientId)) throw new AuthError('ID-Token: falscher Empfänger.');
  if (payload.exp && payload.exp * 1000 < Date.now() - 60_000) throw new AuthError('ID-Token ist abgelaufen.');
  if (payload.nonce !== nonce) throw new AuthError('ID-Token: nonce stimmt nicht.');
  return payload;
}

// ------------------------------------------------------------ AuthProvider

const refreshing = new Map();

/** Liefert den Bearer-Token des ChatGPT-Abos und erneuert ihn rechtzeitig (serialisiert). */
export class ChatGPTPlanAuthProvider {
  constructor({ credentials, fetchImpl, name = CHATGPT_CREDENTIAL }) {
    this.type = 'chatgpt';
    this.credentials = credentials;
    this.fetchImpl = fetchImpl || ((...args) => fetch(...args));
    this.name = name;
  }

  async load() {
    const raw = await this.credentials.get(this.name);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async isConfigured() {
    const session = await this.load();
    return Boolean(session?.accessToken && session.refreshToken);
  }

  async getRequestAuth() {
    let session = await this.load();
    if (!session?.accessToken) throw new AuthError('ChatGPT ist nicht angemeldet – Einstellungen → ChatGPT → „Mit ChatGPT anmelden“.');
    if (session.expiresAt - Date.now() < REFRESH_MARGIN_MS) session = await this.#refresh();
    return { headers: { authorization: `Bearer ${session.accessToken}` } };
  }

  /** Nur eine Erneuerung gleichzeitig, weil das Refresh-Token dabei rotiert. */
  async #refresh() {
    if (!refreshing.has(this.name)) {
      const run = (async () => {
        const current = await this.load();
        if (current && current.expiresAt - Date.now() >= REFRESH_MARGIN_MS) return current;
        try {
          const next = await refreshChatGPTSession(current, this.fetchImpl);
          await this.credentials.set(this.name, JSON.stringify(next));
          return next;
        } catch (error) {
          if (error.invalidGrant) await this.credentials.set(this.name, JSON.stringify({ ...current, accessToken: null, refreshToken: null }));
          throw error;
        }
      })().finally(() => refreshing.delete(this.name));
      refreshing.set(this.name, run);
    }
    return refreshing.get(this.name);
  }

  async describe() {
    const session = await this.load();
    if (session?.accessToken && session.refreshToken) return `ChatGPT-Abo${session.email ? ` (${session.email})` : ''}`;
    return 'ChatGPT-Abo: nicht angemeldet';
  }
}
