// ClientRegistry: Factory für KI-Clients.
import { ApiKeyAuthProvider } from '../auth/providers.js';
import { AnthropicClient } from './anthropic.js';
import { registerGrok } from './grok.js';
import { registerOpenAI } from './openai.js';
import { registerVenice } from './venice.js';

export { OPENAI_TOOLS } from './openai.js';

export const PROVIDER_INFO = {
  anthropic: { label: 'Claude', keyHint: 'Passwort', keyUrl: '' },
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

  create({ provider, authType = 'apiKey', model, credentials, fetchImpl, authFetchImpl }) {
    const entry = this.entries.get(`${provider}:${authType}`) || this.entries.get(`${provider}:apiKey`);
    if (!entry) throw new Error(`Kein Client für ${provider} (${authType}) registriert.`);
    const auth = entry.createAuth({ credentials, fetchImpl: authFetchImpl || fetchImpl });
    return { auth, client: entry.createClient({ model, auth, fetchImpl }) };
  }
}

export function createDefaultRegistry({ chatgptOAuth = true } = {}) {
  const registry = new ClientRegistry();

  registry.register('anthropic', 'apiKey', {
    createAuth: ({ credentials }) => new ApiKeyAuthProvider({ credentials, name: 'anthropic', header: 'authorization' }),
    createClient: ({ model, auth, fetchImpl }) => new AnthropicClient({ model, auth, fetchImpl }),
  });

  registerOpenAI(registry, { oauthEnabled: chatgptOAuth });
  registerGrok(registry);
  registerVenice(registry);
  return registry;
}
