// Verbundene Dienste (GitHub, Cloudflare, GitLab …). Eine KI bittet im Chat um Zugang, Florian tippt auf
// „Annehmen“, bestätigt beim Dienst selbst – fertig. Schlüssel kopiert niemand, und keine KI sieht sie.
//
//   GitHub           eigene GitHub-App des Nutzers, die Trio per Klick anlegt (App-Manifest), dann OAuth
//   alle anderen     MCP-Server des Dienstes mit OAuth (mcp.js)
//
// Ablauf: begin() → Karte → /connect/start → Anmeldung beim Dienst → /connect/callback → fertig.
import { AccessError, discover, openSession, pkce, registerClient, requestToken } from './mcp.js';
import { randomToken } from './security.js';
import { cleanUrl } from './tools/web.js';

/** scope: feste Rechte statt aller, die der Dienst anbietet. */
export const SERVICES = {
  github: { label: 'GitHub', can: 'Repositorys lesen und ändern, Pull Requests, Tests' },
  cloudflare: { label: 'Cloudflare', url: 'https://mcp.cloudflare.com/mcp', can: 'Worker, DNS, Speicher und Protokolle' },
  gitlab: { label: 'GitLab', url: 'https://gitlab.com/api/v4/mcp', scope: 'mcp', can: 'Repositorys, Merge Requests, Pipelines' },
  notion: { label: 'Notion', url: 'https://mcp.notion.com/mcp', can: 'Seiten und Datenbanken' },
  linear: { label: 'Linear', url: 'https://mcp.linear.app/mcp', can: 'Aufgaben und Projekte' },
  sentry: { label: 'Sentry', url: 'https://mcp.sentry.dev/mcp', can: 'Fehlerberichte' },
  supabase: { label: 'Supabase', url: 'https://mcp.supabase.com/mcp', can: 'Datenbanken und Projekte' },
};

const PENDING_MS = 24 * 60 * 60 * 1000;
const TOOLS_MS = 60 * 60 * 1000;
const GITHUB_PERMISSIONS = { contents: 'write', pull_requests: 'write', actions: 'write', workflows: 'write', metadata: 'read' };

export class Connections {
  /**
   * @param {object} o
   * @param {{ get(key), set(key, value), keys(prefix) }} o.store  value null löscht
   * @param {() => Function} o.http    fetch
   * @param {() => string} o.origin    https-Adresse dieses Servers
   * @param {(what: 'requested'|'refused'|'connected'|'lost'|'removed', data: object) => void} o.changed
   */
  constructor({ store, http, origin, changed }) {
    Object.assign(this, { store, http, origin, changed });
    this.refreshing = new Map();
  }

  // ---------------------------------------------------------------- Übersicht (ohne Zugangsdaten)

  list() {
    return this.store.keys('connection:').map((key) => this.store.get(key)).map(({ id, label, account, since, host }) => ({ id, label, account: account || null, since, host }));
  }

  has(id) {
    return Boolean(this.store.get(`connection:${id}`));
  }

  /** Offene Anfragen als Karten für die App. */
  pending() {
    const now = Date.now();
    const open = [];
    for (const key of this.store.keys('connect:')) {
      const p = this.store.get(key);
      if (p.until < now) this.store.set(key, null);
      else open.push({ id: key.slice(8), service: p.service.id, label: p.service.label, host: p.service.host, can: p.service.can || '', known: Boolean(SERVICES[p.service.id]), more: this.has(p.service.id), reason: p.reason, agentId: p.agentId, chatId: p.chatId, url: `${this.origin()}/connect/start?s=${key.slice(8)}` });
    }
    return open;
  }

  // ---------------------------------------------------------------- Anfragen

  /** Name („cloudflare“) oder Adresse eines MCP-Servers → Dienst. */
  resolve(value) {
    const text = String(value || '').trim();
    const id = text.toLowerCase();
    if (SERVICES[id]) return { id, ...SERVICES[id], host: SERVICES[id].url ? new URL(SERVICES[id].url).host : 'github.com' };
    const url = cleanUrl(text);
    if (!url) throw new Error(`„${text.slice(0, 80)}“ kennt Trio nicht. Möglich sind ${Object.keys(SERVICES).join(', ')} oder die https-Adresse eines MCP-Servers.`);
    const { host } = new URL(url);
    return { id: host.replace(/[^a-z0-9]+/g, '-'), label: host, url, host };
  }

  /** Neue Anfrage; eine offene für denselben Dienst wird wiederverwendet. */
  begin({ service, reason = '', chatId = null, agentId = null }) {
    if (!this.origin()) throw new Error('Die Adresse dieses Servers ist noch nicht bekannt. Bitte Trio einmal neu öffnen.');
    const target = this.resolve(service);
    const same = this.store.keys('connect:').find((key) => this.store.get(key).service.id === target.id && this.store.get(key).until > Date.now());
    const id = same ? same.slice(8) : randomToken(24);
    if (!same) this.store.set(`connect:${id}`, { service: target, reason: String(reason).trim().slice(0, 300), chatId, agentId, until: Date.now() + PENDING_MS });
    this.changed('requested', {});
    return { ...target, id, isNew: !same };
  }

  cancel(id) {
    const pending = this.store.get(`connect:${id}`);
    if (!pending) return null;
    this.store.set(`connect:${id}`, null);
    this.changed('refused', { ...pending, id });
    return pending;
  }

  // ---------------------------------------------------------------- Anmeldung im Browser

  /** Alle Adressen unter /connect/. Geschützt durch die zufällige Anfrage-Nummer (state). */
  async handle(url) {
    try {
      if (url.pathname === '/connect/client.json') return Response.json(this.#clientMetadata(true));
      if (url.pathname === '/connect/start') return await this.#start(url.searchParams.get('s'), url.searchParams.has('app'), url.searchParams.has('klein'));
      if (url.pathname === '/connect/github/created') return await this.#githubCreated(url.searchParams);
      if (url.pathname === '/connect/github/installed') return this.#githubInstalled();
      if (url.pathname === '/connect/callback') return await this.#callback(url.searchParams);
      return page('Nicht gefunden', 'Diese Seite gibt es nicht.', { status: 404 });
    } catch (error) {
      return page('Das hat nicht geklappt', `${error.message} Geh zurück zu Trio und tippe noch einmal auf „Annehmen“.`, { status: 400 });
    }
  }

  #open(state) {
    const pending = state && this.store.get(`connect:${state}`);
    if (!pending || pending.until < Date.now()) throw new Error('Diese Anfrage ist abgelaufen oder schon erledigt.');
    return pending;
  }

  #clientMetadata(withId) {
    const origin = this.origin();
    return {
      ...(withId ? { client_id: `${origin}/connect/client.json` } : {}),
      client_name: 'Trio',
      client_uri: origin,
      logo_uri: `${origin}/icon-192.png`,
      redirect_uris: [`${origin}/connect/callback`],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  async #start(state, inApp, small) {
    const pending = this.#open(state);
    const save = (more) => this.store.set(`connect:${state}`, { ...pending, inApp, ...more });
    if (pending.service.id === 'github') {
      save({});
      const app = this.#githubApp();
      if (!app) return this.#githubManifest(state, small);
      // Schon verbunden: Es fehlt etwas, also Repositorys und Rechte bei GitHub anpassen.
      return app.installed && !this.has('github') ? redirect(this.#githubAuthorize(app, state)) : this.#githubInstall(app, state);
    }
    const login = await discover(this.http(), pending.service.url);
    if (pending.service.scope) login.scope = pending.service.scope;
    const missing = this.store.get(`scope:${pending.service.id}`);
    if (missing) login.scope = [...new Set(`${login.scope} ${missing}`.trim().split(/\s+/))].join(' ');
    // Einmal angemeldet, merkt sich Trio seine Kennung beim Dienst (Dienste begrenzen neue Anmeldungen).
    const known = this.store.get(`client:${pending.service.id}`);
    const client = known?.origin === this.origin() ? known : { ...(await registerClient(this.http(), login, { documentUrl: `${this.origin()}/connect/client.json`, metadata: this.#clientMetadata(false) })), origin: this.origin() };
    this.store.set(`client:${pending.service.id}`, client);
    const { verifier, challenge } = await pkce();
    save({ login, verifier });
    const target = new URL(login.authorize);
    for (const [key, value] of Object.entries({
      response_type: 'code', client_id: client.id, redirect_uri: `${this.origin()}/connect/callback`, state, code_challenge: challenge, code_challenge_method: 'S256', resource: login.resource, ...(login.scope ? { scope: login.scope } : {}),
    })) target.searchParams.set(key, value);
    return redirect(target.href);
  }

  async #callback(params) {
    const state = params.get('state');
    const pending = this.#open(state);
    if (params.get('error')) throw new Error(params.get('error') === 'access_denied' ? 'Du hast beim Dienst abgelehnt.' : `Der Dienst meldet: ${(params.get('error_description') || params.get('error')).slice(0, 200)}.`);
    const code = params.get('code');
    if (!code) throw new Error('Der Dienst hat keine Bestätigung geschickt.');
    const { service, login } = pending;
    const redirectUri = `${this.origin()}/connect/callback`;
    const connection = { id: service.id, label: service.label, host: service.host, since: Date.now() };
    if (service.id === 'github') {
      const app = this.#githubApp();
      if (!app) throw new Error('Die GitHub-App von Trio fehlt.');
      connection.client = { id: app.id, secret: app.secret };
      connection.tokenUrl = 'https://github.com/login/oauth/access_token';
      connection.tokens = await requestToken(this.http(), connection.tokenUrl, connection.client, { code, redirect_uri: redirectUri });
      connection.account = await this.#githubLogin(connection.tokens.access);
    } else {
      if (!pending.verifier) throw new Error('Diese Anmeldung wurde nicht hier begonnen.');
      const { id, secret } = this.store.get(`client:${service.id}`);
      Object.assign(connection, { url: service.url, client: { id, secret }, tokenUrl: login.token, revokeUrl: login.revoke, resource: login.resource });
      connection.tokens = await requestToken(this.http(), login.token, connection.client, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: pending.verifier, resource: login.resource });
    }
    this.store.set(`connection:${service.id}`, connection);
    this.store.set(`scope:${service.id}`, null);
    this.store.set(`tools:${service.id}`, null);
    this.store.set(`connect:${state}`, null);
    this.changed('connected', { ...pending, id: state });
    return page(`${service.label} ist verbunden ✓`, 'Du kannst zurück zu Trio. Die KIs machen von allein weiter.', { inApp: pending.inApp });
  }

  // ---------------------------------------------------------------- GitHub

  /** Die App gehört zu genau einer Adresse; nach einem Umzug braucht es eine neue. */
  #githubApp() {
    const app = this.store.get('github:app');
    return app?.origin === this.origin() ? app : null;
  }

  /** Seite, die GitHub bittet, die Trio-App im Konto anzulegen. Alles ist vorausgefüllt. */
  #githubManifest(state, small) {
    const origin = this.origin();
    const manifest = {
      name: `Trio ${randomToken(4).replace(/[^a-z0-9]/gi, '').slice(0, 6)}`,
      url: origin,
      redirect_url: `${origin}/connect/github/created`,
      callback_urls: [`${origin}/connect/callback`],
      setup_url: `${origin}/connect/github/installed`,
      setup_on_update: true,
      hook_attributes: { url: `${origin}/connect/hook`, active: false },
      public: false,
      default_permissions: small ? GITHUB_PERMISSIONS : { ...GITHUB_PERMISSIONS, repository_creation: 'write' },
    };
    return page('Trio mit GitHub verbinden', 'Drei kurze Schritte bei GitHub, nur dieses eine Mal: App anlegen, Repositorys auswählen, bestätigen.', {
      formAction: 'https://github.com',
      extra: `<form method="post" action="https://github.com/settings/apps/new?state=${state}"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest))}"><button>Weiter zu GitHub</button></form>
        ${small ? '' : `<p class="small"><a href="/connect/start?s=${state}&klein=1">GitHub meldet einen Fehler bei den Rechten? Hier ohne das Recht, neue Repositorys anzulegen.</a></p>`}`,
    });
  }

  async #githubCreated(params) {
    const state = params.get('state');
    this.#open(state);
    const response = await this.http()(`https://api.github.com/app-manifests/${encodeURIComponent(params.get('code') || '')}/conversions`, { method: 'POST', headers: { accept: 'application/vnd.github+json', 'user-agent': 'trio-chat' }, signal: AbortSignal.timeout(20_000) });
    const app = await response.json().catch(() => ({}));
    if (!response.ok || !app.client_id || !app.client_secret) throw new Error(`GitHub hat die App nicht bestätigt (${response.status}).`);
    // Der private Schlüssel der App wird nicht gebraucht und deshalb nicht gespeichert.
    this.store.set('github:app', { id: app.client_id, secret: app.client_secret, slug: app.slug, origin: this.origin() });
    return this.#githubInstall(app, state);
  }

  /** Seite bei GitHub, auf der Florian auswählt, welche Repositorys Trio benutzen darf. */
  #githubInstall(app, state) {
    this.store.set('github:installing', { state, until: Date.now() + 60 * 60 * 1000 });
    return redirect(`https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new`);
  }

  /** Nach der Repo-Auswahl schickt GitHub keine Anfrage-Nummer mit – die Anmeldung danach schon. */
  #githubInstalled() {
    const installing = this.store.get('github:installing');
    const app = this.#githubApp();
    if (!app) throw new Error('Es gibt gerade keine Anfrage für GitHub.');
    this.store.set('github:app', { ...app, installed: true });
    if (!installing || installing.until < Date.now() || !this.store.get(`connect:${installing.state}`)) return page('Auswahl gespeichert ✓', 'Du kannst zurück zu Trio.', { inApp: true });
    return redirect(this.#githubAuthorize(app, installing.state));
  }

  #githubAuthorize(app, state) {
    return `https://github.com/login/oauth/authorize?${new URLSearchParams({ client_id: app.id, redirect_uri: `${this.origin()}/connect/callback`, state })}`;
  }

  async #githubLogin(token) {
    const response = await this.http()('https://api.github.com/user', { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'trio-chat' }, signal: AbortSignal.timeout(15_000) });
    return response.ok ? (await response.json()).login : null;
  }

  // ---------------------------------------------------------------- Benutzen

  /** Gültiges Token oder null; erneuert rechtzeitig und nur einmal gleichzeitig. */
  async token(id, { renew = false } = {}) {
    const c = this.store.get(`connection:${id}`);
    if (!c) return null;
    if (!renew && (!c.tokens.expiresAt || c.tokens.expiresAt - Date.now() > 2 * 60_000)) return c.tokens.access;
    if (!c.tokens.refresh) return this.#lost(id);
    if (!this.refreshing.has(id)) {
      this.refreshing.set(id, this.#refresh(id, c).finally(() => this.refreshing.delete(id)));
    }
    return this.refreshing.get(id);
  }

  async #refresh(id, c) {
    try {
      const fresh = await requestToken(this.http(), c.tokenUrl, c.client, { grant_type: 'refresh_token', refresh_token: c.tokens.refresh, ...(c.resource ? { resource: c.resource } : {}) });
      if (!this.has(id)) return null; // inzwischen getrennt
      this.store.set(`connection:${id}`, { ...c, tokens: { ...fresh, refresh: fresh.refresh || c.tokens.refresh } });
      return fresh.access;
    } catch (error) {
      if (error.final) return this.#lost(id);
      throw error;
    }
  }

  #lost(id) {
    const { label } = this.store.get(`connection:${id}`) || {};
    this.store.set(`connection:${id}`, null);
    if (label) this.changed('lost', { label });
    return null;
  }

  async remove(id) {
    const c = this.store.get(`connection:${id}`);
    if (!c) return;
    this.store.set(`connection:${id}`, null);
    this.store.set(`tools:${id}`, null);
    this.changed('removed', { label: c.label });
    if (c.revokeUrl) {
      const body = new URLSearchParams({ token: c.tokens.refresh || c.tokens.access, client_id: c.client.id, ...(c.client.secret ? { client_secret: c.client.secret } : {}) });
      await this.http()(c.revokeUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString(), signal: AbortSignal.timeout(10_000) }).catch(() => {});
    }
  }

  /** Führt `work` in einer Sitzung mit dem Dienst aus. Abgelaufener Zugang wird einmal erneuert. */
  async #with(id, signal, work, renew = false) {
    const c = this.store.get(`connection:${id}`);
    const token = c?.url && (await this.token(id, { renew }));
    if (!token) throw new AccessError(`${SERVICES[id]?.label || id} ist nicht verbunden.`);
    try {
      return await work(await openSession(this.http(), c.url, token, signal));
    } catch (error) {
      if (error.status === 401 && !renew) return this.#with(id, signal, work, true);
      if (error.status === 401) this.#lost(id);
      // Für die nächste Anfrage merken, welche Rechte gefehlt haben.
      if (error.status === 403) this.store.set(`scope:${id}`, error.scope || null);
      throw error;
    }
  }

  /** Werkzeuge eines Dienstes, kurz gemerkt. */
  async tools(id, signal) {
    const cached = this.store.get(`tools:${id}`);
    if (cached && Date.now() < cached.until && this.has(id)) return cached.tools;
    const tools = await this.#with(id, signal, (session) => session.tools());
    this.store.set(`tools:${id}`, { until: Date.now() + TOOLS_MS, tools });
    return tools;
  }

  call(id, name, args, signal) {
    return this.#with(id, signal, (session) => session.call(name, args));
  }
}

const redirect = (location) => new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
const escape = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title, text, { status = 200, inApp = false, extra = '', formAction = "'none'" } = {}) {
  // In der iPhone-App schließt die Adresse trio-oauth:// das Anmeldefenster von selbst.
  const back = inApp ? '<meta http-equiv="refresh" content="1;url=trio-oauth://fertig"><p><a class="button" href="trio-oauth://fertig">Zurück zu Trio</a></p>' : '';
  return new Response(
    `<!doctype html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-content:center;padding:24px;background:#0d1330;color:#eef1ff;font:17px/1.5 -apple-system,system-ui,sans-serif;text-align:center}main{max-width:420px}h1{font-size:24px;margin:0 0 10px}button,.button{display:inline-block;margin-top:18px;padding:14px 26px;border:0;border-radius:14px;background:#f5cd72;color:#1a1a2e;font:600 17px system-ui;text-decoration:none}.small{margin-top:28px;font-size:13px}.small a{color:#a9b4e6}</style>
<main><h1>${escape(title)}</h1><p>${escape(text)}</p>${extra}${back}</main></html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
        'cache-control': 'no-store',
        // GitHub soll sehen, von welcher Adresse das Formular kommt, mehr nicht.
        'referrer-policy': formAction === "'none'" ? 'no-referrer' : 'origin',
        'x-content-type-options': 'nosniff',
      },
    },
  );
}
