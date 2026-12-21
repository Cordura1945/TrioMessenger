// AIClient: gemeinsame Schnittstelle aller KI-Clients (Claude, ChatGPT, Grok).
//
//   sendMessage(request)   → Promise<AIResponse>
//   streamMessage(request) → AsyncIterable<AIStreamEvent>
//   getModels()            → Promise<string[]>
//
// AIRequest = {
//   system, messages, tools?, maxTokens?, signal?,
//   effort?,    // Denkstufe: 'low' | 'auto' | 'high' | 'xhigh' (auto = Standard des Modells)
//   state?      // gespeicherter Zustand des Clients aus der letzten Runde (z. B. Container-ID)
// }
// AIResponse = {
//   text,
//   toolCalls: [{ id, name, args }],   // eigene Werkzeuge (Aufgaben, GitHub …)
//   files: [{ filename, mimeType, bytes }],   // von der KI erzeugte Dateien (Code, Skills, Bilder)
//   usage: { input, output, cached?, cacheWrite? },   // cached/cacheWrite sind Teil von input
//   stop,
//   raw?,       // anbieterspezifische Antwort für die nächste Werkzeug-Runde
//   state?,     // neuer Zustand zum Speichern
// }
// AIStreamEvent:
//   { type: 'text', delta }         Textstück
//   { type: 'activity', text }      z. B. "sucht im Web", "führt Code aus"
//   { type: 'done', response }      Ende, vollständige AIResponse
//
// Nachrichten im neutralen Format (jeder Client übersetzt selbst):
//   { role: 'user', content }       content: Text oder Liste von Teilen:
//        { type: 'text', text }
//        { type: 'file', name, mimeType, size, bytes: () => Promise<Uint8Array>, refs }
//          refs: { get(provider), set(provider, value) } – merkt sich z. B. Upload-IDs
//   { role: 'assistant', content, toolCalls?, raw? }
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

  /** Was der Client außer Text noch kann (für Systemanweisung und Einstellungen). */
  get capabilities() {
    return [];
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

/** Neutrale Inhalte in Text und Dateien aufteilen. */
export function splitContent(content) {
  if (typeof content === 'string') return { text: content, files: [] };
  const parts = Array.isArray(content) ? content : [];
  return {
    text: parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n\n'),
    files: parts.filter((p) => p.type === 'file'),
  };
}

export function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(b64) {
  const binary = atob(String(b64).replace(/\s/g, ''));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export const isImage = (mime) => /^image\/(png|jpe?g|gif|webp)$/.test(mime || '');
export const isPdf = (mime) => mime === 'application/pdf';

const TEXT_MIME = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|x-sh|sql))/;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|js|mjs|ts|tsx|jsx|swift|kt|py|rb|go|rs|java|c|h|cpp|sh|sql|toml|ini|log)$/i;
const DOCUMENT = /\.(pdf|epub|docx|pptx|xlsx?)$/i;
/** Dokumente, die Anbieter selbst auslesen können. */
export const isDocument = (name, mime) => DOCUMENT.test(name || '') || isPdf(mime);
export const isTextFile = (name, mime) => TEXT_MIME.test(mime || '') || TEXT_EXT.test(name || '');
