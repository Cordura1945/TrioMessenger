// Venice (venice.ai): ein API-Key für Claude, GPT und Grok über Venices anonymisierenden Proxy.
// OpenAI-kompatible Chat Completions unter https://api.venice.ai/api/v1.
// Welche Modelle es gibt, liest Trio zur Laufzeit über GET /models (IDs ändern sich oft).
// Einschränkung: Anbieter-Werkzeuge (Claude-Skills/Code-Sandbox, ChatGPT-Bilder) gibt es hier nicht.
import { ApiKeyAuthProvider } from '../auth/providers.js';
import { requestJson } from './http.js';
import { OpenAICompatibleClient } from './openai-compatible.js';

export const VENICE_API_URL = 'https://api.venice.ai/api/v1';
const NAMES = { anthropic: 'Claude', openai: 'ChatGPT', xai: 'Grok' };

/** Venice-Client mit Modellkatalog (Name, Werkzeug-Fähigkeit, Privatsphäre). */
export class VeniceClient extends OpenAICompatibleClient {
  constructor({ provider = 'Venice', model, auth, fetchImpl }) {
    super({ provider, baseUrl: VENICE_API_URL, model, auth, fetchImpl, tokenParam: 'max_tokens' });
  }

  async getModelInfo() {
    const { headers, baseUrl } = await this.auth.getRequestAuth();
    const data = await requestJson(this.provider, this.fetchImpl, `${baseUrl || VENICE_API_URL}/models`, { method: 'GET', headers, timeoutMs: 20_000 });
    return (data.data || []).map((m) => {
      const spec = m.model_spec || {};
      const caps = spec.capabilities || {};
      return {
        id: m.id,
        name: spec.name || prettyModelName(m.id),
        functions: caps.supportsFunctionCalling !== false,
        vision: Boolean(caps.supportsVision),
        privacy: spec.privacy || null,
        traits: Array.isArray(spec.traits) ? spec.traits : [],
      };
    });
  }

  async getModels() {
    return (await this.getModelInfo()).map((m) => m.id);
  }
}

/** „zai-org-glm-5-1“ → „Glm 5 1“ (nur falls Venice keinen Namen liefert). */
export function prettyModelName(id) {
  return String(id || 'Venice')
    .replace(/^[a-z0-9]+-org-/i, '')
    .split(/[-_/]+/)
    .map((w) => (/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ')
    .slice(0, 40);
}

export function registerVenice(registry) {
  // Venice als eigenes Mitglied (beliebiges Modell)
  registry.register('venice', 'apiKey', {
    createAuth: ({ credentials }) => new ApiKeyAuthProvider({ credentials, name: 'venice', label: 'Venice-Key' }),
    createClient: ({ model, auth, fetchImpl }) => new VeniceClient({ model, auth, fetchImpl }),
  });
  // Claude, ChatGPT, Grok über Venice
  for (const provider of Object.keys(NAMES)) {
    registry.register(provider, 'venice', {
      createAuth: ({ credentials }) => new ApiKeyAuthProvider({ credentials, name: 'venice', label: 'Venice-Key' }),
      createClient: ({ model, auth, fetchImpl }) =>
        new OpenAICompatibleClient({ provider: `${NAMES[provider]} (Venice)`, baseUrl: VENICE_API_URL, model, auth, fetchImpl, tokenParam: 'max_tokens' }),
    });
  }
}
