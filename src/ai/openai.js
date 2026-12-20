// ChatGPT (OpenAI): alles, was speziell für OpenAI ist, steht in dieser Datei.
// Zuständig: ChatGPT (siehe AGENTS.md und Issue #1).
//
// Heute (authType 'apiKey'):
//   ApiKeyAuthProvider('openai') + OpenAIResponsesClient gegen https://api.openai.com/v1
//   mit Websuche, Code-Sandbox und Bilderzeugung.
//
// Geplant (authType 'chatgpt', "Sign in with ChatGPT"):
//   nur registrieren, wenn `oauthEnabled` gesetzt ist (Env TRIO_CHATGPT_OAUTH=1).
//   Standard: aus, bis die Freigabe für gehostete Nutzung geklärt ist.
import { ApiKeyAuthProvider } from '../auth/providers.js';
import { OpenAIResponsesClient } from './openai-responses.js';

export const OPENAI_API_URL = 'https://api.openai.com/v1';
export const OPENAI_TOOLS = [{ type: 'web_search' }, { type: 'code_interpreter', container: { type: 'auto' } }, { type: 'image_generation' }];

export function registerOpenAI(registry, { oauthEnabled = false } = {}) {
  registry.register('openai', 'apiKey', {
    createAuth: ({ credentials }) => new ApiKeyAuthProvider({ credentials, name: 'openai' }),
    createClient: ({ model, auth, fetchImpl }) =>
      new OpenAIResponsesClient({ provider: 'ChatGPT', baseUrl: OPENAI_API_URL, model, auth, fetchImpl, builtinTools: OPENAI_TOOLS }),
  });

  if (oauthEnabled) {
    // Issue #1: hier registry.register('openai', 'chatgpt', { createAuth, createClient }) ergänzen.
  }
}
