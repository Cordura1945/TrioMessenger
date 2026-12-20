// CredentialStore: der einzige Ort, an dem Zugangsdaten gelesen und geschrieben werden.
//
// Quellen (in dieser Reihenfolge):
//   1. App-Konfiguration (in den Einstellungen eingetragen, liegt im Durable Object)
//   2. Cloudflare-Secret / Umgebungsvariable (siehe ENV_NAMES)
//
// Namen der Zugangsdaten:
//   anthropic, openai, xai, github   – API-Keys / Token
//   xai:session                      – Grok-Abo (Tokens aus der Gerätecode-Anmeldung) als JSON
//   openai:chatgpt                   – ChatGPT-Abo (Tokens aus „Sign in with ChatGPT“) als JSON
//   venice                           – ein Venice-API-Key für alle drei (anonymisierter Proxy)
//
// Werte verlassen den Server nie im Klartext; nach außen gibt es nur `describe()`.

export const ENV_NAMES = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  xai: 'XAI_API_KEY',
  github: 'GITHUB_TOKEN',
  'xai:session': 'GROK_AUTH_JSON',
  'openai:chatgpt': 'CHATGPT_AUTH_JSON',
  venice: 'VENICE_API_KEY',
};

export const CREDENTIAL_NAMES = Object.keys(ENV_NAMES);

export class CredentialStore {
  /**
   * @param {object} backend  { read(name), write(name, value), remove(name) } – synchron oder async
   * @param {object} env      Worker-Umgebung
   */
  constructor(backend, env = {}) {
    this.backend = backend;
    this.env = env;
  }

  /** @returns {Promise<string|null>} */
  async get(name) {
    const stored = await this.backend.read(name);
    if (stored) return stored;
    const envName = ENV_NAMES[name];
    return (envName && this.env[envName]) || null;
  }

  async set(name, value) {
    if (!CREDENTIAL_NAMES.includes(name)) throw new Error(`Unbekannte Zugangsdaten: ${name}`);
    const clean = String(value || '').trim();
    if (!clean) return this.delete(name);
    if (clean.length > 20_000) throw new Error('Wert ist zu lang.');
    await this.backend.write(name, clean);
  }

  async delete(name) {
    await this.backend.remove(name);
  }

  /** Für die Einstellungen: Quelle und gekürzte Anzeige, nie der Wert selbst. */
  async describe(name) {
    const stored = await this.backend.read(name);
    if (stored) return { set: true, source: 'app', hint: mask(stored) };
    const envName = ENV_NAMES[name];
    if (envName && this.env[envName]) return { set: true, source: 'secret', hint: `Cloudflare-Secret ${envName}` };
    return { set: false, source: null, hint: '' };
  }

  async describeAll() {
    const out = {};
    for (const name of CREDENTIAL_NAMES) out[name] = await this.describe(name);
    return out;
  }
}

function mask(value) {
  if (value.trim().startsWith('{')) return 'Session-Daten';
  return `…${value.slice(-4)}`;
}
