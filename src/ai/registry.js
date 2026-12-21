// ClientRegistry: Factory für KI-Clients, nach Anbieter und Anmeldeart.
//
//   registry.register(provider, authType, { createAuth, createClient })
//   registry.create({ provider, authType, model, credentials, fetchImpl }) → { auth, client }
//
// Die Chat-Logik ruft nur `create()` auf und spricht danach ausschließlich mit
// der AIClient-Schnittstelle. Eine neue Anmeldeart (z. B. Session für Grok) ist
// ein weiterer `register()`-Eintrag – sonst ändert sich nichts.
import { ApiKeyAuthProvider } from '../auth/providers.js';
import { AnthropicClient } from './anthropic.js';
import { registerGrok } from './grok.js';
import { registerOpenAI } from './openai.js';
import { registerVenice } from './venice.js';

export { OPENAI_TOOLS } from './openai.js';

export const PROVIDER_INFO = {
  anthropic: { label: 'Claude (ClewdR)', keyHint: 'Proxy-Passwort', keyUrl: 'https://clewdr-proxy-8392.onrender.com' },
  openai: { label: 'OpenAI', keyHint: 'sk-…', keyUrl: 'https://platform.openai.com/api-keys' },
  xai: { label: 'xAI', keyHint: 'xai-…', keyUrl: 'https://console.x.ai' },
  venice: { label: 'Venice', keyHint: 'Venice-Key', keyUrl: 'https://venice.ai/settings/api' },
};

export class ClientRegistry {
  constructor() {
    this.entries = new Map();
  }

  register(provider, authType, factories) {
    this.entries.set(`${provider}:${authType}`, factories);
    return this;
  }

  authTypes(provider) {
    return [...this.entries.keys()].filter((k) => k.startsWith(`${provider}:`)).map((k) => k.split(':')[1]);
  }

  /**
   * @param {Function} [o.authFetchImpl]  fetch für die Anmeldung (Token erneuern); Standard: fetchImpl.
   *        Getrennt, damit z. B. eine Freigabe-Prüfung nur Anbieteranfragen abfängt, nicht das Erneuern.
   */
  create({ provider, authType = 'apiKey', model, credentials, fetchImpl, authFetchImpl }) {
    const entry = this.entries.get(`${provider}:${authType}`) || this.entries.get(`${provider}:apiKey`);
    if (!entry) throw new Error(`Kein Client für ${provider} (${authType}) registriert.`);
    const auth = entry.createAuth({ credentials, fetchImpl: authFetchImpl || fetchImpl });
    return { auth, client: entry.createClient({ model, auth, fetchImpl }) };
  }
}

/**
 * Standard-Belegung: Claude über ClewdR-Proxy (Bearer-Passwort), andere mit API-Key.
 * @param {object} [options]
 * @param {boolean} [options.chatgptOAuth]  Sign in with ChatGPT anbieten (Feature-Flag, Standard aus)
 */
export function createDefaultRegistry({ chatgptOAuth = true } = {}) {
  const registry = new ClientRegistry();

  // Claude: API-Key-Feld wird für das ClewdR-Proxy-Passwort wiederverwendet (Bearer).
  registry.register('anthropic', 'apiKey', {
    createAuth: ({ credentials }) => new ApiKeyAuthProvider({ credentials, name: 'anthropic', header: 'authorization' }),
    createClient: ({ model, auth, fetchImpl }) => new AnthropicClient({ model, auth, fetchImpl }),
  });

  registerOpenAI(registry, { oauthEnabled: chatgptOAuth });
  registerGrok(registry);
  registerVenice(registry);
  return registry;
}
