// Venice (venice.ai): ein API-Key für Claude, GPT und Grok über Venices anonymisierenden Proxy.
// OpenAI-kompatible Chat Completions unter https://api.venice.ai/api/v1.
// Welche Modelle es gibt, liest Trio zur Laufzeit über GET /models (IDs ändern sich oft).
// Dazu kommen Venices eigene Funktionen: Websuche (nach Bedarf), Bilder ansehen (je nach Modell),
// Textdateien lesen und Bilder erzeugen (Werkzeug bild_erzeugen über /image/generate).
// Modelle ohne eingebautes Function Calling bekommen die Trio-Werkzeuge über eine Anleitung im
// Prompt („angelernt“): Sie schreiben <werkzeug name="…">{json}</werkzeug>, Trio führt aus.
import { ApiKeyAuthProvider } from '../auth/providers.js';
import { fromBase64, isDocument, isImage, isTextFile, splitContent, toBase64 } from './client.js';
import { ApiError, requestJson } from './http.js';
import { OpenAICompatibleClient } from './openai-compatible.js';

export const VENICE_API_URL = 'https://api.venice.ai/api/v1';
const NAMES = { anthropic: 'Claude', openai: 'ChatGPT', xai: 'Grok' };

const MAX_TEXT_FILE = 200_000;
const MAX_IMAGE = 15_000_000;
const MAX_DOCUMENT = 15_000_000;
const TOOL_BLOCK = /<werkzeug\s+name="([^"]+)"\s*>([\s\S]*?)<\/werkzeug>/g;
const TOOL_OPEN = '<werkzeug';

/** Venice-Client mit Modellkatalog (Name, Werkzeug-Fähigkeit, Privatsphäre) und Venice-Funktionen. */
export class VeniceClient extends OpenAICompatibleClient {
  /**
   * @param {object} o
   * @param {boolean} [o.nativeTools]  Modell kann Function Calling (sonst: angelernt über den Prompt)
   * @param {boolean} [o.vision]       Modell sieht Bilder
   * Aus dem Katalog kommen später dazu (siehe useModel): efforts, maxOutput.
   */
  constructor({ provider = 'Venice', model, auth, fetchImpl, nativeTools = true, vision = false }) {
    super({ provider, baseUrl: VENICE_API_URL, model, auth, fetchImpl, tokenParam: 'max_completion_tokens', streamUsage: true });
    this.nativeTools = nativeTools;
    this.vision = vision;
    this.efforts = [];
    this.maxOutput = Infinity;
    this.extraBody = {
      venice_parameters: { include_venice_system_prompt: false, enable_web_search: 'auto', enable_web_citations: true },
    };
  }

  /** Fähigkeiten des gewählten Modells aus dem Katalog übernehmen (ohne Eintrag: vorsichtige Annahmen). */
  useModel(info) {
    if (!info) return;
    this.nativeTools = info.functions;
    this.vision = info.vision;
    this.efforts = info.efforts || [];
    this.maxOutput = info.maxOutput || Infinity;
  }

  get capabilities() {
    return [
      'Websuche über Venice (nach Bedarf)',
      this.vision ? 'Bilder im Chat ansehen' : null,
      'Textdateien, PDF, Word, Excel und PowerPoint lesen',
      'Bilder erzeugen mit dem Werkzeug bild_erzeugen',
    ].filter(Boolean);
  }

  /**
   * Lehnt das Modell die Denkstufe oder ein Dokument ab, geht die Anfrage einmal ohne weiter,
   * statt dass die KI ganz ausfällt.
   */
  async *streamMessage(req) {
    let effort = nearestEffort(req.effort, this.efforts);
    let documents = true;
    for (;;) {
      this.extraBody = { venice_parameters: this.extraBody.venice_parameters, ...(effort ? { reasoning_effort: effort } : {}) };
      let started = false;
      try {
        for await (const event of this.#stream({ ...req, maxTokens: Math.min(req.maxTokens || 8192, this.maxOutput) }, documents)) {
          started = true;
          yield event;
        }
        return;
      } catch (error) {
        const rejected = error instanceof ApiError && [400, 415, 422].includes(error.status) && !started;
        if (rejected && effort && /reason|effort|think/i.test(error.message)) effort = null;
        else if (rejected && documents && /file|document|parse|content type/i.test(error.message)) documents = false;
        else throw error;
      }
    }
  }

  async *#stream(req, documents) {
    const messages = await Promise.all(req.messages.map(async (m) => (m.role === 'user' ? { ...m, content: await this.#userContent(m.content, documents) } : m)));
    const tools = req.tools || [];
    if (this.nativeTools || !tools.length) {
      yield* withoutThinking(super.streamMessage({ ...req, messages }));
      return;
    }
    // Angelernt: Werkzeuge stehen in der Anleitung, Aufrufe kommen als Text zurück.
    const system = `${req.system}\n\n${toolManual(tools)}`;
    let full = '';
    let shown = 0;
    let response = null;
    for await (const event of withoutThinking(super.streamMessage({ ...req, system, messages: textToolMessages(messages), tools: [] }))) {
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

  /** Dateien für Venice: Bilder (falls das Modell sieht), Text als Text, PDF und Office liest Venice aus. */
  async #userContent(content, documents) {
    const { text, files } = splitContent(content);
    if (!files.length) return text;
    const parts = [];
    for (const f of files) {
      try {
        if (isImage(f.mimeType) && this.vision && f.size <= MAX_IMAGE) {
          parts.push({ type: 'image_url', image_url: { url: `data:${f.mimeType};base64,${toBase64(await f.bytes())}` } });
        } else if (isTextFile(f.name, f.mimeType) && f.size <= MAX_TEXT_FILE) {
          parts.push({ type: 'text', text: `--- Datei ${f.name} ---\n${new TextDecoder().decode(await f.bytes())}\n--- Ende ${f.name} ---` });
        } else if (documents && isDocument(f.name, f.mimeType) && f.size <= MAX_DOCUMENT) {
          parts.push({ type: 'file', file: { filename: f.name, file_data: `data:${f.mimeType || 'application/octet-stream'};base64,${toBase64(await f.bytes())}` } });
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
        efforts: caps.supportsReasoningEffort ? caps.reasoningEffortOptions || ['low', 'medium', 'high'] : [],
        maxOutput: spec.maxCompletionTokens || null,
        price: readPrice(spec.pricing),
        privacy: spec.privacy || null,
        traits: Array.isArray(spec.traits) ? spec.traits : [],
      };
    });
  }

  async getModels() {
    return (await this.getModelInfo()).map((m) => m.id);
  }
}

const EFFORT_SCALE = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Gewünschte Denkstufe auf die nächstliegende, die das Modell kennt. Ohne Angabe: Standard des Modells. */
export function nearestEffort(wanted, options) {
  const usable = options.filter((o) => EFFORT_SCALE.includes(o) && o !== 'none');
  if (!wanted || wanted === 'auto' || !usable.length) return null;
  const at = (level) => EFFORT_SCALE.indexOf(level);
  return usable.reduce((best, o) => (Math.abs(at(o) - at(wanted)) < Math.abs(at(best) - at(wanted)) ? o : best));
}

/** Preise in Dollar pro 1 Mio. Tokens. */
function readPrice(pricing) {
  if (!Number.isFinite(pricing?.input?.usd) || !Number.isFinite(pricing?.output?.usd)) return null;
  const input = pricing.input.usd;
  return { input, output: pricing.output.usd, cached: pricing.cache_input?.usd ?? input, cacheWrite: pricing.cache_write?.usd ?? input };
}

/** Manche Modelle schreiben ihr Nachdenken als <think>…</think> in den Text. Das gehört nicht in den Chat. */
export function stripThinking(text) {
  return text.replace(/<think>[\s\S]*?(<\/think>\s*|$)/g, '');
}

async function* withoutThinking(events) {
  let full = '';
  let shown = 0;
  for await (const event of events) {
    if (event.type === 'text') {
      full += event.delta;
      // Ein angefangenes „<thi“ am Ende noch zurückhalten, bis klar ist, was es wird.
      const visible = stripThinking(full).replace(/<(t(h(i(nk?)?)?)?)?$/, '');
      if (visible.length > shown) yield { type: 'text', delta: visible.slice(shown) };
      shown = Math.max(shown, visible.length);
    } else if (event.type === 'done') {
      yield { ...event, response: { ...event.response, text: stripThinking(event.response.text).trim() } };
    } else yield event;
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
