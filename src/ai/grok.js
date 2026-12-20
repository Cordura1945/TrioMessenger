// Grok (xAI): alles, was speziell für Grok ist, steht in dieser Datei.
//
// Heute (authType 'apiKey'):
//   ApiKeyAuthProvider('xai') + OpenAIResponsesClient gegen https://api.x.ai/v1
//   mit Grok-Werkzeugen: Websuche, Suche auf X, Code ausführen
//
// Später (authType 'session', z. B. Grok-Pro-Abo):
//   SessionAuthProvider('xai:session') liest eine Session-JSON (wie GROK_AUTH_JSON)
//   aus dem CredentialStore und liefert Cookies/Token als Header.
//   Der Chat ruft weiterhin nur AIClient.sendMessage/streamMessage auf.
//
// Umstellen in 3 Schritten:
//   1. GrokSessionClient unten fertigbauen (Endpunkt + Antwortformat der Session).
//      Spricht die Session dasselbe Format wie api.x.ai, reicht stattdessen
//      `useOpenAIFormatForSession = true` – dann bleibt der bestehende Client.
//   2. Session-JSON in den Einstellungen unter Grok → Zugang eintragen
//      (oder als Cloudflare-Secret GROK_AUTH_JSON).
//   3. In den Einstellungen bei Grok "Anmeldung: Session" wählen.
import { ApiKeyAuthProvider, SessionAuthProvider } from '../auth/providers.js';
import { AIClient } from './client.js';
import { OpenAICompatibleClient } from './openai-compatible.js';
import { OpenAIResponsesClient } from './openai-responses.js';

export const GROK_API_URL = 'https://api.x.ai/v1';
export const GROK_TOOLS = [{ type: 'web_search' }, { type: 'x_search' }, { type: 'code_interpreter' }];

/** Wenn die Session-Anmeldung dasselbe Protokoll wie die API nutzt, auf true setzen. */
const useOpenAIFormatForSession = false;

export function registerGrok(registry) {
  registry.register('xai', 'apiKey', {
    createAuth: ({ credentials }) => new ApiKeyAuthProvider({ credentials, name: 'xai' }),
    createClient: ({ model, auth, fetchImpl }) =>
      new OpenAIResponsesClient({ provider: 'Grok', baseUrl: GROK_API_URL, model, auth, fetchImpl, builtinTools: GROK_TOOLS, inputFiles: false }),
  });

  registry.register('xai', 'session', {
    createAuth: ({ credentials }) =>
      new SessionAuthProvider({
        credentials,
        name: 'xai:session',
        // Hier später das Erneuern einer ablaufenden Session einbauen.
        refresh: undefined,
      }),
    createClient: ({ model, auth, fetchImpl }) =>
      useOpenAIFormatForSession
        ? new OpenAICompatibleClient({ provider: 'Grok', baseUrl: GROK_API_URL, model, auth, fetchImpl, tokenParam: 'max_tokens' })
        : new GrokSessionClient({ model, auth, fetchImpl }),
  });
}

/**
 * Platzhalter für Grok über eine Session (ohne API-Key).
 * Header/Cookies kommen fertig aus `this.auth.getRequestAuth()`.
 * Zu ergänzen: Endpunkt, Anfrage- und Antwortformat (inkl. Streaming).
 */
export class GrokSessionClient extends AIClient {
  constructor({ model, auth, fetchImpl }) {
    super({ provider: 'Grok', model, auth, fetchImpl });
  }

  async sendMessage() {
    throw new Error('Grok über Session ist vorbereitet, aber noch nicht eingebaut (siehe src/ai/grok.js).');
  }

  async *streamMessage() {
    throw new Error('Grok über Session ist vorbereitet, aber noch nicht eingebaut (siehe src/ai/grok.js).');
  }
}
