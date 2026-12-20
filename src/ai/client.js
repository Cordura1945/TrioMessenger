// AIClient: gemeinsame Schnittstelle aller KI-Clients (Claude, ChatGPT, Grok).
//
//   sendMessage(request)   → Promise<AIResponse>
//   streamMessage(request) → AsyncIterable<AIStreamEvent>
//   getModels()            → Promise<string[]>
//
// AIRequest  = { system, messages, tools?, maxTokens?, signal? }
// AIResponse = { text, toolCalls: [{ id, name, args }], usage: { input, output }, stop }
// AIStreamEvent:
//   { type: 'text', delta }        Textstück
//   { type: 'done', response }     Ende, vollständige AIResponse
//
// Nachrichten im neutralen Format (jeder Client übersetzt selbst):
//   { role: 'user', content }
//   { role: 'assistant', content, toolCalls?: [{ id, name, args }] }
//   { role: 'tool', toolCallId, name, content }
// Werkzeuge: { name, description, schema (JSON-Schema) }
//
// Ein Client bekommt seinen AuthProvider von außen (Dependency Injection) und fragt
// pro Anfrage nur `getRequestAuth()` ab. Er kennt weder Keys noch Sessions.

export class AIClient {
  /**
   * @param {object} o
   * @param {string} o.provider   Anzeigename, z. B. 'Grok'
   * @param {string} o.model
   * @param {object} o.auth       AuthProvider
   * @param {Function} [o.fetchImpl]
   */
  constructor({ provider, model, auth, fetchImpl }) {
    this.provider = provider;
    this.model = model;
    this.auth = auth;
    this.fetchImpl = fetchImpl || ((...args) => fetch(...args));
  }

  /** Standard: Antwort aus dem Stream zusammensetzen. */
  async sendMessage(request) {
    let response = null;
    for await (const event of this.streamMessage(request)) {
      if (event.type === 'done') response = event.response;
    }
    if (!response) throw new Error(`${this.provider}: keine Antwort erhalten.`);
    return response;
  }

  /** Standard: ohne echtes Streaming die ganze Antwort als ein Stück liefern. */
  async *streamMessage(request) {
    const response = await this.sendMessage(request);
    if (response.text) yield { type: 'text', delta: response.text };
    yield { type: 'done', response };
  }

  async getModels() {
    return [];
  }
}
