// Grok (xAI): alles, was speziell für Grok ist, steht in dieser Datei.
//
// authType 'apiKey':  ApiKeyAuthProvider('xai') + OpenAIResponsesClient gegen https://api.x.ai/v1
// authType 'session': Grok-Abo (SuperGrok / X Premium+) – Anmeldung per Gerätecode
//                     (src/auth/grok-session.js), Tokens erneuert der Server selbst.
// Beide mit Grok-Werkzeugen: Websuche, Suche auf X, Code ausführen.
import { GrokSessionAuthProvider } from '../auth/grok-session.js';
import { ApiKeyAuthProvider } from '../auth/providers.js';
import { ApiError } from './http.js';
import { OpenAIResponsesClient } from './openai-responses.js';

export const GROK_API_URL = 'https://api.x.ai/v1';
/** Laut mehreren Tools läuft Abo-Verkehr teils über diesen Endpunkt – Ausweichadresse. */
export const GROK_SUBSCRIPTION_URL = 'https://cli-chat-proxy.grok.com/v1';
export const GROK_TOOLS = [{ type: 'web_search' }, { type: 'x_search' }, { type: 'code_interpreter' }];

export function registerGrok(registry) {
  registry.register('xai', 'apiKey', {
    createAuth: ({ credentials }) => new ApiKeyAuthProvider({ credentials, name: 'xai' }),
    createClient: ({ model, auth, fetchImpl }) =>
      new OpenAIResponsesClient({ provider: 'Grok', baseUrl: GROK_API_URL, model, auth, fetchImpl, builtinTools: GROK_TOOLS, inputFiles: false, instructionsWithPrevious: false }),
  });

  registry.register('xai', 'session', {
    createAuth: ({ credentials, fetchImpl }) => new GrokSessionAuthProvider({ credentials, fetchImpl }),
    createClient: ({ model, auth, fetchImpl }) => new GrokSessionClient({ model, auth, fetchImpl }),
  });
}

/**
 * Grok über das Abo: dieselbe Responses API, nur mit dem Abo-Token.
 * Lehnt api.x.ai das Token ab (401/403), wird einmal die Abo-Adresse versucht und gemerkt.
 */
export class GrokSessionClient extends OpenAIResponsesClient {
  constructor({ model, auth, fetchImpl }) {
    super({ provider: 'Grok', baseUrl: GROK_API_URL, model, auth, fetchImpl, builtinTools: GROK_TOOLS, inputFiles: false, instructionsWithPrevious: false });
  }

  async *streamMessage(req) {
    try {
      yield* super.streamMessage(req);
    } catch (error) {
      const session = await this.auth.load?.();
      const canSwitch = error instanceof ApiError && [401, 403].includes(error.status) && !session?.baseUrl;
      if (!canSwitch) throw error;
      await this.auth.update({ baseUrl: GROK_SUBSCRIPTION_URL });
      yield* super.streamMessage(req);
    }
  }
}
