// Venice (venice.ai): ein API-Key für Claude, GPT und Grok über Venices anonymisierenden Proxy.
// OpenAI-kompatible Chat Completions unter https://api.venice.ai/api/v1.
// Welche Modelle es gibt, liest Trio zur Laufzeit über GET /models (IDs ändern sich oft).
// Dazu kommen Venices eigene Funktionen: Websuche (nach Bedarf), Bilder ansehen (je nach Modell),
// Textdateien lesen und Bilder erzeugen (Werkzeug bild_erzeugen über /image/generate).
// Modelle ohne eingebautes Function Calling bekommen die Trio-Werkzeuge über eine Anleitung im
// Prompt („angelernt“): Sie schreiben <werkzeug name="…">{json}</werkzeug>, Trio führt aus.
import { ApiKeyAuthProvider } from '../auth/providers.js';
import { fromBase64, isImage, splitContent, toBase64 } from './client.js';
import { requestJson } from './http.js';
import { OpenAICompatibleClient } from './openai-compatible.js';

export const VENICE_API_URL = 'https://api.venice.ai/api/v1';
const NAMES = { anthropic: 'Claude', openai: 'ChatGPT', xai: 'Grok' };

const TEXT_FILE = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|x-sh|sql))/;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|js|mjs|ts|tsx|jsx|swift|kt|py|rb|go|rs|java|c|h|cpp|sh|sql|toml|ini|log)$/i;
const MAX_TEXT_FILE = 200_000;
const MAX_IMAGE = 15_000_000;
const TOOL_BLOCK = /<werkzeug\s+name="([^"]+)"\s*>([\s\S]*?)<\/werkzeug>/g;
const TOOL_OPEN = '<werkzeug';

/** Venice-Client mit Modellkatalog (Name, Werkzeug-Fähigkeit, Privatsphäre) und Venice-Funktionen. */
export class VeniceClient extends OpenAICompatibleClient {
  /**
   * @param {object} o
   * @param {boolean} [o.nativeTools]  Modell kann Function Calling (sonst: angelernt über den Prompt)
   * @param {boolean} [o.vision]       Modell sieht Bilder
   */
  constructor({ provider = 'Venice', model, auth, fetchImpl, nativeTools = true, vision = false }) {
    super({ provider, baseUrl: VENICE_API_URL, model, auth, fetchImpl, tokenParam: 'max_tokens' });
    this.nativeTools = nativeTools;
    this.vision = vision;
    this.extraBody = {
      venice_parameters: { include_venice_system_prompt: false, enable_web_search: 'auto', enable_web_citations: true, strip_thinking_response: true },
    };
  }

  get capabilities() {
    return [
      'Websuche über Venice (nach Bedarf)',
      this.vision ? 'Bilder im Chat ansehen' : null,
      'Textdateien aus dem Chat lesen',
      'Bilder erzeugen mit dem Werkzeug bild_erzeugen',
    ].filter(Boolean);
  }

  async *streamMessage(req) {
    const messages = await Promise.all(req.messages.map(async (m) => (m.role === 'user' ? { ...m, content: await this.#userContent(m.content) } : m)));
    const tools = req.tools || [];
    if (this.nativeTools || !tools.length) {
      yield* super.streamMessage({ ...req, messages });
      return;
    }
    // Angelernt: Werkzeuge stehen in der Anleitung, Aufrufe kommen als Text zurück.
    const system = `${req.system}\n\n${toolManual(tools)}`;
    let full = '';
    let shown = 0;
    let response = null;
    for await (const event of super.streamMessage({ ...req, system, messages: textToolMessages(messages), tools: [] })) {
      if (event.type === 'text') {
        full += event.delta;
        const safe = visiblePart(full);
        if (safe.length > shown) {
          yield { type: 'text', delta: safe.slice(shown) };
          shown = safe.length;
        }
      } else if (event.type === 'done') {
        response = event.response;
      } else {
        yield event;
      }
    }
    if (!response) return;
    const { text, toolCalls } = parseToolBlocks(full || response.text, new Set(tools.map((t) => t.name)));
    yield { type: 'done', response: { ...response, text, toolCalls } };
  }

  /** Dateien für Venice: Bilder (falls das Modell sieht), Textdateien als Text, sonst ein Hinweis. */
  async #userContent(content) {
    const { text, files } = splitContent(content);
    if (!files.length) return text;
    const parts = [];
    for (const f of files) {
      try {
        if (isImage(f.mimeType) && this.vision && f.size <= MAX_IMAGE) {
          parts.push({ type: 'image_url', image_url: { url: `data:${f.mimeType};base64,${toBase64(await f.bytes())}` } });
        } else if ((TEXT_FILE.test(f.mimeType || '') || TEXT_EXT.test(f.name || '')) && f.size <= MAX_TEXT_FILE) {
          parts.push({ type: 'text', text: `--- Datei ${f.name} ---\n${new TextDecoder().decode(await f.bytes())}\n--- Ende ${f.name} ---` });
        } else {
          parts.push({ type: 'text', text: `(Datei ${f.name} kann ich mit diesem Modell nicht öffnen.)` });
        }
      } catch (error) {
        parts.push({ type: 'text', text: `(Datei ${f.name} konnte nicht übergeben werden: ${error.message})` });
      }
    }
    parts.push({ type: 'text', text });
    return parts;
  }

  /** Bildmodelle bei Venice (das mit „default“ zuerst). */
  async getImageModels() {
    const { headers, baseUrl } = await this.auth.getRequestAuth();
    const data = await requestJson(this.provider, this.fetchImpl, `${baseUrl || VENICE_API_URL}/models?type=image`, { method: 'GET', headers, timeoutMs: 20_000 });
    const list = (data.data || []).map((m) => ({ id: m.id, traits: m.model_spec?.traits || [] }));
    return [...list.filter((m) => m.traits.includes('default')), ...list.filter((m) => !m.traits.includes('default'))].map((m) => m.id);
  }

  /** Bild erzeugen → { filename, mimeType, bytes }. */
  async generateImage({ prompt, model, signal }) {
    const imageModel = model || (await this.getImageModels())[0];
    if (!imageModel) throw new Error('Venice bietet gerade kein Bildmodell an.');
    const { headers, baseUrl } = await this.auth.getRequestAuth();
    const data = await requestJson(this.provider, this.fetchImpl, `${baseUrl || VENICE_API_URL}/image/generate`, {
      headers,
      body: { model: imageModel, prompt: String(prompt).slice(0, 1500), format: 'png', safe_mode: true },
      signal,
      timeoutMs: 120_000,
    });
    const b64 = data.images?.[0];
    if (!b64) throw new Error('Venice hat kein Bild geliefert.');
    return { filename: `bild-${Date.now().toString(36)}.png`, mimeType: 'image/png', bytes: fromBase64(b64), model: imageModel };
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

/** Anleitung für Modelle ohne eingebautes Function Calling. */
export function toolManual(tools) {
  const list = tools.map((t) => `- ${t.name}: ${t.description}\n  Felder: ${JSON.stringify(t.schema)}`).join('\n');
  return `Werkzeuge (so benutzt du sie):
Schreib für jeden Aufruf einen Block ans Ende deiner Nachricht, genau so:
<werkzeug name="NAME">{"feld": "wert"}</werkzeug>
Nur gültiges JSON zwischen den Tags. Danach bekommst du das Ergebnis und schreibst weiter. Ohne Block wird nichts ausgeführt; erfinde keine Ergebnisse.
${list}`;
}

/** Text bis vor einen (auch erst halb gestreamten) Werkzeug-Block. */
export function visiblePart(full) {
  const at = full.indexOf(TOOL_OPEN);
  if (at >= 0) return full.slice(0, at);
  const lt = full.lastIndexOf('<');
  if (lt >= 0 && TOOL_OPEN.startsWith(full.slice(lt))) return full.slice(0, lt);
  return full;
}

/** Werkzeug-Blöcke aus dem Text lösen. Unbekannte Namen bleiben Text. */
export function parseToolBlocks(full, known = null) {
  const toolCalls = [];
  const text = String(full || '').replace(TOOL_BLOCK, (block, name, json) => {
    if (known && !known.has(name)) return block;
    let args = {};
    try {
      args = JSON.parse(json.trim().replace(/^```(?:json)?\s*|```$/g, '').trim() || '{}');
    } catch {
      args = { _ungueltig: json.trim().slice(0, 200) };
    }
    toolCalls.push({ id: `werkzeug_${toolCalls.length + 1}_${Date.now().toString(36)}`, name, args });
    return '';
  });
  return { text: text.trim(), toolCalls };
}

/** Werkzeug-Runden als normale Nachrichten (für Modelle ohne Function Calling). */
export function textToolMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const blocks = m.toolCalls.map((c) => `<werkzeug name="${c.name}">${JSON.stringify(c.args || {})}</werkzeug>`).join('\n');
      out.push({ role: 'assistant', content: [m.content, blocks].filter(Boolean).join('\n') });
    } else if (m.role === 'tool') {
      const line = `Ergebnis von ${m.name || 'Werkzeug'}: ${m.content}`;
      const last = out.at(-1);
      if (last?.role === 'user' && last.toolResults) last.content += `\n${line}`;
      else out.push({ role: 'user', content: line, toolResults: true });
    } else {
      out.push(m);
    }
  }
  return out.map(({ toolResults, ...m }) => m);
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
      createClient: ({ model, auth, fetchImpl }) => new VeniceClient({ provider: `${NAMES[provider]} (Venice)`, model, auth, fetchImpl }),
    });
  }
}
