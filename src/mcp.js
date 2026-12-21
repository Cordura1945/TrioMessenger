// Dienste über das Model Context Protocol (MCP) ansprechen: Anmeldung per OAuth und Werkzeuge aufrufen.
// Nach https://modelcontextprotocol.io (Stand 2025-11-25). Reine Funktionen; Speichern macht connections.js.
import { readServerSentEvents } from './ai/http.js';
import { cleanUrl } from './tools/web.js';

const VERSION = '2025-11-25';
const TIMEOUT_MS = 60_000;

const timeout = (signal, ms = TIMEOUT_MS) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

/** Adresse eines Servers: nur öffentliche https-Ziele (siehe cleanUrl). */
function safe(url) {
  const clean = cleanUrl(url);
  if (!clean) throw new Error('Diese Adresse ist nicht erlaubt (nur öffentliche Server mit https).');
  return clean;
}

async function getJson(fetchImpl, url) {
  const response = await fetchImpl(safe(url), { headers: { accept: 'application/json' }, redirect: 'manual', signal: timeout(null, 15_000) });
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** Findet heraus, wo und wie man sich bei einem MCP-Server anmeldet. */
export async function discover(fetchImpl, serverUrl) {
  const server = new URL(safe(serverUrl));
  const probe = await fetchImpl(server.href, { method: 'POST', headers: rpcHeaders(), body: JSON.stringify(initialize()), redirect: 'manual', signal: timeout(null, 15_000) });
  const challenge = probe.headers.get('www-authenticate') || '';
  await probe.body?.cancel();
  const field = (name) => challenge.match(new RegExp(`${name}="([^"]+)"`))?.[1];

  const path = server.pathname === '/' ? '' : server.pathname;
  const places = [field('resource_metadata'), `${server.origin}/.well-known/oauth-protected-resource${path}`, `${server.origin}/.well-known/oauth-protected-resource`];
  let resource = null;
  for (const place of [...new Set(places.filter(Boolean))]) if ((resource = await getJson(fetchImpl, place))?.authorization_servers?.length) break;
  // Ältere Server ohne Beschreibung: Anmeldung liegt auf demselben Server.
  const issuer = new URL(safe(resource?.authorization_servers?.[0] || server.origin));

  const tenant = issuer.pathname === '/' ? '' : issuer.pathname.replace(/\/$/, '');
  const candidates = tenant
    ? [`${issuer.origin}/.well-known/oauth-authorization-server${tenant}`, `${issuer.origin}/.well-known/openid-configuration${tenant}`, `${issuer.origin}${tenant}/.well-known/openid-configuration`]
    : [`${issuer.origin}/.well-known/oauth-authorization-server`, `${issuer.origin}/.well-known/openid-configuration`];
  let login = null;
  for (const candidate of candidates) if ((login = await getJson(fetchImpl, candidate))?.authorization_endpoint) break;
  if (!login?.authorization_endpoint || !login.token_endpoint) throw new Error('Dieser Dienst bietet keine Anmeldung an, die Trio versteht.');
  if (!login.code_challenge_methods_supported?.includes('S256')) throw new Error('Dieser Dienst unterstützt die sichere Anmeldung (PKCE) nicht.');
  return {
    resource: sameServer(resource?.resource, server) ? resource.resource : server.href,
    scope: field('scope') || resource?.scopes_supported?.join(' ') || '',
    authorize: safe(login.authorization_endpoint),
    token: safe(login.token_endpoint),
    register: login.registration_endpoint ? safe(login.registration_endpoint) : null,
    revoke: login.revocation_endpoint ? safe(login.revocation_endpoint) : null,
    clientDocuments: login.client_id_metadata_document_supported === true,
  };
}

function sameServer(value, server) {
  try {
    return new URL(value).origin === server.origin;
  } catch {
    return false;
  }
}

/** Trio beim Dienst bekannt machen. Bevorzugt über die eigene Beschreibung unter documentUrl. */
export async function registerClient(fetchImpl, login, { documentUrl, metadata }) {
  if (login.clientDocuments) return { id: documentUrl };
  if (!login.register) throw new Error('Dieser Dienst lässt keine automatische Anmeldung neuer Apps zu.');
  const response = await fetchImpl(login.register, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ ...metadata, ...(login.scope ? { scope: login.scope } : {}) }),
    redirect: 'manual',
    signal: timeout(null, 20_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.client_id) throw new Error(`Der Dienst hat Trio nicht angenommen (${response.status}${data.error_description || data.error ? `: ${data.error_description || data.error}` : ''}).`);
  return { id: data.client_id, secret: data.client_secret };
}

/** Code oder Refresh-Token gegen Zugangsdaten tauschen → { access, refresh, expiresAt, scope }. */
export async function requestToken(fetchImpl, tokenUrl, client, fields) {
  const body = new URLSearchParams({ client_id: client.id, ...(client.secret ? { client_secret: client.secret } : {}), ...fields });
  const response = await fetchImpl(tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: body.toString(), redirect: 'manual', signal: timeout(null, 20_000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    const error = new Error(`Anmeldung fehlgeschlagen (${data.error_description || data.error || `HTTP ${response.status}`}).`);
    // Nur bei einer klaren Absage ist die Verbindung verloren, nicht bei einer Störung.
    error.final = ['invalid_grant', 'invalid_client', 'unauthorized_client', 'bad_refresh_token', 'incorrect_client_credentials'].includes(data.error);
    throw error;
  }
  return { access: data.access_token, refresh: data.refresh_token || null, expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : null, scope: data.scope || '' };
}

export async function pkce() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}
const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

// ------------------------------------------------------------ Werkzeuge

const rpcHeaders = ({ token, session, version } = {}) => ({
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  ...(version ? { 'mcp-protocol-version': version } : {}),
  ...(token ? { authorization: `Bearer ${token}` } : {}),
  ...(session ? { 'mcp-session-id': session } : {}),
});
const initialize = () => ({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: 'Trio', version: '1.0' } } });

/** Der Dienst will eine neue Anmeldung (Zugang abgelaufen oder Rechte reichen nicht). */
export class AccessError extends Error {
  constructor(message, { status = 0, scope = '' } = {}) {
    super(message);
    this.status = status;
    this.scope = scope;
  }
}

/** Eine kurze Sitzung mit einem MCP-Server. */
export async function openSession(fetchImpl, url, token, signal) {
  let session = null;
  let version = null;
  let nextId = 1;
  async function post(message) {
    const response = await fetchImpl(url, { method: 'POST', headers: rpcHeaders({ token, session, version }), body: JSON.stringify(message), redirect: 'manual', signal: timeout(signal) });
    session = response.headers.get('mcp-session-id') || session;
    if (response.status === 401 || response.status === 403) {
      const scope = (response.headers.get('www-authenticate') || '').match(/scope="([^"]+)"/)?.[1];
      await response.body?.cancel();
      throw new AccessError(response.status === 401 ? 'Der Zugang ist abgelaufen.' : 'Die Rechte reichen dafür nicht.', { status: response.status, scope });
    }
    if (!response.ok) throw new Error(`Der Dienst antwortet mit Fehler ${response.status}: ${(await response.text()).slice(0, 200)}`);
    if (message.id === undefined) {
      await response.body?.cancel();
      return null;
    }
    if (!(response.headers.get('content-type') || '').includes('text/event-stream')) return unwrap(await response.json());
    for await (const { data } of readServerSentEvents(response)) {
      const reply = JSON.parse(data);
      if (reply.id === message.id) return unwrap(reply);
    }
    throw new Error('Der Dienst hat die Verbindung ohne Antwort beendet.');
  }
  version = (await post(initialize())).protocolVersion || VERSION;
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const call = (method, params) => post({ jsonrpc: '2.0', id: nextId++, method, params });
  return {
    async tools() {
      const all = [];
      let cursor;
      do {
        const page = await call('tools/list', cursor ? { cursor } : {});
        all.push(...(page.tools || []));
        cursor = page.nextCursor;
      } while (cursor && all.length < 500);
      return all.map((t) => ({ name: t.name, description: t.description || t.title || '', schema: t.inputSchema || { type: 'object' }, readOnly: t.annotations?.readOnlyHint === true, destructive: t.annotations?.destructiveHint === true }));
    },
    async call(name, args) {
      const result = await call('tools/call', { name, arguments: args });
      const text = (result.content || []).map((c) => (c.type === 'text' ? c.text : c.type === 'resource' ? c.resource?.text || '' : `[${c.type}]`)).join('\n') || JSON.stringify(result.structuredContent ?? '');
      return { text, failed: result.isError === true };
    },
  };
}

function unwrap(reply) {
  if (reply.error) throw new Error(`Der Dienst meldet: ${String(reply.error.message || 'Fehler').slice(0, 300)}`);
  return reply.result || {};
}
