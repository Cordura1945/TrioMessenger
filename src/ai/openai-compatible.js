// Client für OpenAI-kompatible Chat Completions (OpenAI selbst und Grok über api.x.ai).
// Schlanker HTTP-Client ohne SDK – Endpunkt und Anmeldung kommen von außen.
import { AIClient } from './client.js';
import { parseArgs, readServerSentEvents, request, requestJson } from './http.js';

const CHAT_RETRIES = 2;

export class OpenAICompatibleClient extends AIClient {
  /**
   * @param {object} o
   * @param {string} o.provider       Anzeigename (ChatGPT, Grok)
   * @param {string} o.baseUrl        z. B. https://api.openai.com/v1
   * @param {string} [o.tokenParam]   'max_completion_tokens' (OpenAI) oder 'max_tokens'
   * @param {boolean} [o.streamUsage] Verbrauch im Stream anfordern (stream_options)
   */
  constructor({ provider, baseUrl, model, auth, fetchImpl, tokenParam = 'max_tokens', streamUsage = false }) {
    super({ provider, model, auth, fetchImpl });
    this.baseUrl = baseUrl;
    this.tokenParam = tokenParam;
    this.streamUsage = streamUsage;
    /** Zusätzliche Felder im Anfrage-Body (z. B. venice_parameters). */
    this.extraBody = {};
  }

  async #target(path) {
    const { headers, baseUrl } = await this.auth.getRequestAuth();
    return { url: `${baseUrl || this.baseUrl}${path}`, headers };
  }

  #body({ system, messages, tools = [], maxTokens = 4096 }, stream) {
    const body = { model: this.model, messages: toOpenAIMessages(system, messages), [this.tokenParam]: maxTokens, ...this.extraBody };
    if (tools.length) {
      body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }));
      body.tool_choice = 'auto';
    }
    if (stream) {
      body.stream = true;
      if (this.streamUsage) body.stream_options = { include_usage: true };
    }
    return body;
  }

  async sendMessage(req) {
    const { url, headers } = await this.#target('/chat/completions');
    const data = await requestJson(this.provider, this.fetchImpl, url, { headers, body: this.#body(req, false), signal: req.signal, retries: CHAT_RETRIES });
    const choice = data.choices?.[0] || {};
    const message = choice.message || {};
    return {
      text: (typeof message.content === 'string' ? message.content : '').trim(),
      toolCalls: (message.tool_calls || []).map((c) => ({ id: c.id, name: c.function?.name, args: parseArgs(c.function?.arguments) })),
      usage: readUsage(data.usage),
      stop: choice.finish_reason,
      raw: reasoningOf(message),
    };
  }

  async *streamMessage(req) {
    const { url, headers } = await this.#target('/chat/completions');
    const response = await request(this.provider, this.fetchImpl, url, {
      headers: { accept: 'text/event-stream', ...headers },
      body: this.#body(req, true),
      signal: req.signal,
      retries: CHAT_RETRIES,
    });

    let text = '';
    let stop = null;
    let usage = readUsage();
    const calls = [];
    const thinking = { content: '', details: [], signature: null };
    for await (const { data } of readServerSentEvents(response)) {
      if (data === '[DONE]') break;
      let chunk;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      if (chunk.error) throw new Error(`${this.provider}: ${chunk.error.message || 'Fehler im Stream'}`);
      if (chunk.usage) usage = readUsage(chunk.usage);
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta || {};
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content;
        yield { type: 'text', delta: delta.content };
      }
      if (delta.reasoning_content) thinking.content += delta.reasoning_content;
      if (delta.thought_signature) thinking.signature = delta.thought_signature;
      for (const part of delta.reasoning_details || []) mergeDetail(thinking.details, part);
      for (const part of delta.tool_calls || []) {
        const index = part.index ?? calls.length;
        const call = (calls[index] ||= { id: '', name: '', json: '' });
        if (part.id) call.id = part.id;
        if (part.function?.name) call.name += part.function.name;
        if (part.function?.arguments) call.json += part.function.arguments;
      }
      if (choice.finish_reason) stop = choice.finish_reason;
    }

    yield {
      type: 'done',
      response: {
        text: text.trim(),
        toolCalls: calls.filter(Boolean).map((c, i) => ({ id: c.id || `call_${i}`, name: c.name, args: parseArgs(c.json) })),
        usage,
        stop,
        raw: reasoningOf({ reasoning_content: thinking.content, reasoning_details: thinking.details, thought_signature: thinking.signature }),
      },
    };
  }

  async getModels() {
    const { url, headers } = await this.#target('/models');
    const data = await requestJson(this.provider, this.fetchImpl, url, { method: 'GET', headers, timeoutMs: 20_000 });
    return (data.data || []).map((m) => m.id).sort();
  }
}

/** Verbrauch; der zwischengespeicherte Teil der Eingabe ist billiger und wird getrennt gezählt. */
function readUsage(u) {
  return {
    input: u?.prompt_tokens || 0,
    output: u?.completion_tokens || 0,
    cached: u?.prompt_tokens_details?.cached_tokens || 0,
    cacheWrite: u?.prompt_tokens_details?.cache_creation_input_tokens || 0,
  };
}

/**
 * Denkschritte für die nächste Werkzeug-Runde. Sie müssen unverändert zurück,
 * sonst fängt das Modell nach jedem Werkzeug wieder von vorn an zu denken.
 */
function reasoningOf(message) {
  const reasoning = {};
  if (message.reasoning_details?.length) reasoning.reasoning_details = message.reasoning_details;
  else if (message.reasoning_content) reasoning.reasoning_content = message.reasoning_content;
  if (message.thought_signature) reasoning.thought_signature = message.thought_signature;
  return Object.keys(reasoning).length ? { provider: 'chat', reasoning } : undefined;
}

/** Gestreamte Stücke eines Denkschritts zusammensetzen: Texte anhängen, alles andere übernehmen. */
function mergeDetail(details, part) {
  const last = part.index === undefined ? details.at(-1) : details.find((d) => d.index === part.index);
  if (!last || last.type !== part.type) {
    details.push({ ...part });
    return;
  }
  for (const [key, value] of Object.entries(part)) {
    if (value == null) continue;
    if (['text', 'data', 'summary'].includes(key) && typeof value === 'string') last[key] = (last[key] || '') + value;
    else last[key] = value;
  }
}

/** Neutrales Format → OpenAI-Chat-Format. */
export function toOpenAIMessages(system, messages) {
  const out = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      const entry = { role: 'assistant', content: m.content || null, ...(m.raw?.provider === 'chat' ? m.raw.reasoning : {}) };
      if (m.toolCalls?.length) {
        entry.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args || {}) },
        }));
      }
      out.push(entry);
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
    }
  }
  return out;
}
