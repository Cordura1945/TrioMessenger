// ChatGPT (OpenAI): alles, was speziell für OpenAI ist, steht in dieser Datei.
// Zuständig: ChatGPT (siehe AGENTS.md und Issue #1).
//
// Heute (authType 'apiKey'):
//   ApiKeyAuthProvider('openai') + OpenAIResponsesClient gegen https://api.openai.com/v1
//   mit Websuche, Code-Sandbox und Bilderzeugung.
//
// Abo (authType 'chatgpt', "Sign in with ChatGPT" / Plan Usage):
//   ChatGPTPlanAuthProvider (src/auth/openai-oauth.js) + OpenAIResponsesClient im Abo-Modus.
//   Umgesetzt nach OpenAIs Anleitung für Open-Source-Apps auf eigenem Server (Self-hosted VMs).
//   Abschalten: Env TRIO_CHATGPT_OAUTH=0.
//   Im Abo gibt es laut OpenAI keine Bilderzeugung und keinen Code Interpreter – nur Websuche.
import { ChatGPTPlanAuthProvider } from '../auth/openai-oauth.js';
import { ApiKeyAuthProvider } from '../auth/providers.js';
import { OpenAIResponsesClient } from './openai-responses.js';

export const OPENAI_API_URL = 'https://api.openai.com/v1';
export const OPENAI_TOOLS = [{ type: 'web_search' }, { type: 'code_interpreter', container: { type: 'auto' } }, { type: 'image_generation' }];
export const CHATGPT_PLAN_TOOLS = [{ type: 'web_search' }];

export function registerOpenAI(registry, { oauthEnabled = true } = {}) {
  registry.register('openai', 'apiKey', {
    createAuth: ({ credentials }) => new ApiKeyAuthProvider({ credentials, name: 'openai' }),
    createClient: ({ model, auth, fetchImpl }) =>
      new OpenAIResponsesClient({ provider: 'ChatGPT', baseUrl: OPENAI_API_URL, model, auth, fetchImpl, builtinTools: OPENAI_TOOLS }),
  });

  if (oauthEnabled) {
    registry.register('openai', 'chatgpt', {
      createAuth: ({ credentials, fetchImpl }) => new ChatGPTPlanAuthProvider({ credentials, fetchImpl }),
      createClient: ({ model, auth, fetchImpl }) =>
        new OpenAIResponsesClient({ provider: 'ChatGPT', baseUrl: OPENAI_API_URL, model, auth, fetchImpl, builtinTools: CHATGPT_PLAN_TOOLS, inputFiles: false, plan: true }),
    });
  }
}
