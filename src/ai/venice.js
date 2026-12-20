// Venice (venice.ai): ein API-Key für Claude, GPT und Grok über Venices anonymisierenden Proxy.
// OpenAI-kompatible Chat Completions unter https://api.venice.ai/api/v1.
// Welche Modelle es gibt, liest Trio zur Laufzeit über GET /models (IDs ändern sich oft).
// Einschränkung: Anbieter-Werkzeuge (Claude-Skills/Code-Sandbox, ChatGPT-Bilder) gibt es hier nicht.
import { ApiKeyAuthProvider } from '../auth/providers.js';
import { OpenAICompatibleClient } from './openai-compatible.js';

export const VENICE_API_URL = 'https://api.venice.ai/api/v1';
const NAMES = { anthropic: 'Claude', openai: 'ChatGPT', xai: 'Grok' };

export function registerVenice(registry) {
  for (const provider of Object.keys(NAMES)) {
    registry.register(provider, 'venice', {
      createAuth: ({ credentials }) => new ApiKeyAuthProvider({ credentials, name: 'venice', label: 'Venice-Key' }),
      createClient: ({ model, auth, fetchImpl }) =>
        new OpenAICompatibleClient({ provider: `${NAMES[provider]} (Venice)`, baseUrl: VENICE_API_URL, model, auth, fetchImpl, tokenParam: 'max_tokens' }),
    });
  }
}
