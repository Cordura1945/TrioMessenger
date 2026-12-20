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
import { OpenAIResponsesClient } from './openai-responses.js';

export const OPENAI_TOOLS = [{ type: 'web_search' }, { type: 'code_interpreter', container: { type: 'auto' } }, { type: 'image_generation' }];

export const PROVIDER_INFO = {
  anthropic: { label: 'Anthropic', keyHint: 'sk-ant-…', keyUrl: 'https://console.anthropic.com/settings/keys' },
  openai: { label: 'OpenAI', keyHint: 'sk-…', keyUrl: 'https://platform.openai.com/api-keys' },
  xai: { label: 'xAI', keyHint: 'xai-…', keyUrl: 'https://console.x.ai' },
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

  create({ provider, authType = 'apiKey', model, credentials, fetchImpl }) {
    const entry = this.entries.get(`${provider}:${authType}`) || this.entries.get(`${provider}:apiKey`);
    if (!entry) throw new Error(`Kein Client für ${provider} (${authType}) registriert.`);
    const auth = entry.createAuth({ credentials });
    return { auth, client: entry.createClient({ model, auth, fetchImpl }) };
  }
}

/** Standard-Belegung: alle drei Anbieter mit API-Key, Grok zusätzlich mit vorbereiteter Session. */
export function createDefaultRegistry() {
  const registry = new ClientRegistry();

  registry.register('anthropic', 'apiKey', {
    createAuth: ({ credentials }) => new ApiKeyAuthProvider({ credentials, name: 'anthropic', header: 'x-api-key' }),
    createClient: ({ model, auth, fetchImpl }) => new AnthropicClient({ model, auth, fetchImpl }),
  });

  registry.register('openai', 'apiKey', {
    createAuth: ({ credentials }) => new ApiKeyAuthProvider({ credentials, name: 'openai' }),
    createClient: ({ model, auth, fetchImpl }) =>
      new OpenAIResponsesClient({ provider: 'ChatGPT', baseUrl: 'https://api.openai.com/v1', model, auth, fetchImpl, builtinTools: OPENAI_TOOLS }),
  });

  registerGrok(registry);
  return registry;
}
