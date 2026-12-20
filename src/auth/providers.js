// AuthProvider: übersetzt Zugangsdaten aus dem CredentialStore in Anfrage-Daten.
//
// Schnittstelle (jede Implementierung):
//   type                     'apiKey' | 'session'
//   async isConfigured()     sind Anfragen möglich?
//   async getRequestAuth()   → { headers, baseUrl? }   (wirft AuthError)
//   async describe()         kurzer Text für die Einstellungen
//
// Die KI-Clients rufen nur getRequestAuth() auf. Woher Key oder Session kommen,
// wissen sie nicht – deshalb lässt sich die Anmeldung austauschen, ohne Clients
// oder Chat-Logik anzufassen.

export class AuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuthError';
  }
}

/** API-Key aus dem CredentialStore, als Bearer-Token oder in einem eigenen Header. */
export class ApiKeyAuthProvider {
  /**
   * @param {object} o
   * @param {import('./credentials.js').CredentialStore} o.credentials
   * @param {string} o.name      Name der Zugangsdaten, z. B. 'xai'
   * @param {string} [o.header]  'authorization' (Bearer) oder z. B. 'x-api-key'
   */
  constructor({ credentials, name, header = 'authorization', label = 'API-Key' }) {
    this.type = 'apiKey';
    this.credentials = credentials;
    this.name = name;
    this.header = header;
    this.label = label;
  }

  async isConfigured() {
    return Boolean(await this.credentials.get(this.name));
  }

  async getRequestAuth() {
    const key = await this.credentials.get(this.name);
    if (!key) throw new AuthError('Kein API-Key hinterlegt.');
    const headers = this.header === 'authorization' ? { authorization: `Bearer ${key}` } : { [this.header]: key };
    return { headers };
  }

  async describe() {
    const info = await this.credentials.describe(this.name);
    return info.set ? `${this.label} (${info.hint})` : `kein ${this.label}`;
  }
}

/**
 * Session statt API-Key (vorbereitet für Grok, ähnlich GROK_AUTH_JSON).
 *
 * Die Session wird als JSON in den CredentialStore gelegt (Einstellungen oder Secret).
 * Erwartetes Format (Felder nach Bedarf):
 *   {
 *     "accessToken": "…",            → Authorization: Bearer …
 *     "cookies": { "name": "wert" }, → Cookie-Header
 *     "headers": { "x-…": "…" },     → zusätzliche Header
 *     "baseUrl": "https://…",        → abweichender Endpunkt
 *     "expiresAt": 1767225600000     → Ablauf in ms (optional)
 *   }
 *
 * `refresh` (optional) erneuert eine ablaufende Session und gibt die neue zurück;
 * sie wird dann wieder im CredentialStore gespeichert.
 */
export class SessionAuthProvider {
  constructor({ credentials, name, refresh }) {
    this.type = 'session';
    this.credentials = credentials;
    this.name = name;
    this.refresh = refresh;
  }

  async load() {
    const raw = await this.credentials.get(this.name);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      throw new AuthError('Session-Daten sind kein gültiges JSON.');
    }
  }

  async isConfigured() {
    try {
      const session = await this.load();
      return Boolean(session && (session.accessToken || session.cookies));
    } catch {
      return false;
    }
  }

  async getRequestAuth() {
    let session = await this.load();
    if (!session) throw new AuthError('Keine Session hinterlegt.');
    if (session.expiresAt && session.expiresAt - Date.now() < 60_000) {
      if (!this.refresh) throw new AuthError('Session ist abgelaufen.');
      session = await this.refresh(session);
      await this.credentials.set(this.name, JSON.stringify(session));
    }
    const headers = { ...(session.headers || {}) };
    if (session.accessToken) headers.authorization = `Bearer ${session.accessToken}`;
    if (session.cookies && typeof session.cookies === 'object') {
      headers.cookie = Object.entries(session.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    }
    return { headers, baseUrl: session.baseUrl };
  }

  async describe() {
    return (await this.isConfigured()) ? 'Session hinterlegt' : 'keine Session';
  }
}
