// Client für die Responses API (OpenAI/ChatGPT und Grok über xAI).
//
// Fähigkeiten wie in den Apps, als eingebaute Werkzeuge des Anbieters:
//   web_search, code_interpreter, image_generation (OpenAI), x_search (Grok)
// Eigene Werkzeuge (Aufgaben, GitHub) laufen als Funktionen.
// Erzeugte Bilder und Dateien werden geladen und als `files` zurückgegeben.
import { AIClient, fromBase64, isImage, isTextFile, splitContent, toBase64 } from './client.js';
import { ApiError, parseArgs, readServerSentEvents, request, requestJson } from './http.js';

const ACTIVITY = {
  web_search_call: 'sucht im Web',
  x_search_call: 'durchsucht X',
  code_interpreter_call: 'führt Code aus',
  image_generation_call: 'malt ein Bild',
  file_search_call: 'durchsucht Dateien',
};

/** Dateien werden als Base64 mitgeschickt – größere würden den Arbeitsspeicher sprengen. */
const MAX_INLINE_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_BYTES = 200_000;

const LABELS = {
  web_search: 'im Web suchen',
  x_search: 'Beiträge auf X durchsuchen',
  code_interpreter: 'Code in einer Sandbox ausführen und Dateien erzeugen',
  image_generation: 'Bilder und Vorlagen erzeugen (sie erscheinen direkt im Chat)',
};

export class OpenAIResponsesClient extends AIClient {
  /**
   * @param {object} o
   * @param {string} o.provider        Anzeigename (ChatGPT, Grok)
   * @param {string} o.baseUrl         z. B. https://api.openai.com/v1
   * @param {object[]} [o.builtinTools] eingebaute Werkzeuge, z. B. [{ type: 'web_search' }]
   * @param {boolean} [o.inputFiles]   PDFs und andere Dateien als input_file mitsenden
   * @param {boolean} [o.plan]         ChatGPT-Abo (Plan Usage): store:false, kein previous_response_id,
   *                                   kein max_output_tokens; der Verlauf wird jede Runde ganz gesendet
   */
  constructor({ provider, baseUrl, model, auth, fetchImpl, builtinTools = [], inputFiles = true, plan = false, instructionsWithPrevious = true }) {
    super({ provider, model, auth, fetchImpl });
    // OpenAI übernimmt instructions nicht über previous_response_id (also erneut senden);
    // xAI lehnt beides zusammen ab (false): dann gehen die Anweisungen als Systemnachricht
    // in den input – so behält Grok seine Rolle auch nach Werkzeug-Runden (Vorschlag ChatGPT).
    this.instructionsWithPrevious = instructionsWithPrevious;
    this.baseUrl = baseUrl;
    this.builtinTools = builtinTools;
    this.inputFiles = inputFiles;
    this.plan = plan;
  }

  get capabilities() {
    return [...this.builtinTools.map((t) => LABELS[t.type]).filter(Boolean), 'Bilder im Chat ansehen', this.inputFiles ? 'Textdateien, PDF und Office-Dateien lesen' : 'Textdateien lesen'];
  }

  async #auth() {
    const { headers, baseUrl } = await this.auth.getRequestAuth();
    return { base: baseUrl || this.baseUrl, headers };
  }

  #tools(tools = []) {
    return [
      ...this.builtinTools,
      ...tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.schema })),
    ];
  }

  async *streamMessage(req) {
    const { base, headers } = await this.#auth();
    const tools = this.#tools(req.tools);
    const prepared = this.plan ? { input: await this.#fullInput(req.messages), previousId: null } : await this.#input(req.messages);
    const { previousId } = prepared;
    const input = previousId && !this.instructionsWithPrevious && req.system ? [{ role: 'system', content: req.system }, ...prepared.input] : prepared.input;
    const body = this.plan
      ? { model: this.model, instructions: req.system, input, stream: true, store: false, include: ['reasoning.encrypted_content'], ...(tools.length ? { tools } : {}) }
      : {
          model: this.model,
          ...(previousId && !this.instructionsWithPrevious ? {} : { instructions: req.system }),
          input,
          stream: true,
          max_output_tokens: req.maxTokens || 8192,
          ...(tools.length ? { tools } : {}),
          ...(previousId ? { previous_response_id: previousId } : {}),
        };
    if (req.effort && req.effort !== 'auto' && !this.rejectsEffort) body.reasoning = { effort: req.effort };
    const open = () => request(this.provider, this.fetchImpl, `${base}/responses`, { headers: { accept: 'text/event-stream', ...headers }, body, signal: req.signal, retries: 2 });
    let response;
    try {
      response = await open();
    } catch (error) {
      // Ältere Modelle kennen keine Denkstufe: einmal ohne versuchen.
      if (!body.reasoning || !(error instanceof ApiError) || error.status !== 400 || !/reason|effort/i.test(error.message)) throw error;
      this.rejectsEffort = true;
      delete body.reasoning;
      response = await open();
    }

    let final = null;
    // Mit store:false (Abo) kann response.completed ohne output kommen – deshalb die
    // fertigen Einträge und den gestreamten Text unterwegs mitschreiben.
    const items = [];
    let streamed = '';
    for await (const { data } of readServerSentEvents(response)) {
      if (data === '[DONE]') break;
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      switch (event.type) {
        case 'response.output_text.delta':
          if (event.delta) {
            streamed += event.delta;
            yield { type: 'text', delta: event.delta };
          }
          break;
        case 'response.output_item.done':
          if (event.item) items[Number.isInteger(event.output_index) ? event.output_index : items.length] = event.item;
          break;
        case 'response.output_item.added':
          if (ACTIVITY[event.item?.type]) yield { type: 'activity', text: ACTIVITY[event.item.type] };
          break;
        case 'response.completed':
        case 'response.incomplete':
          final = event.response;
          break;
        case 'response.failed':
          throw new Error(`${this.provider}: ${planError(event.response?.error) || event.response?.error?.message || 'Antwort fehlgeschlagen'}`);
        case 'error':
          throw new Error(`${this.provider}: ${event.message || event.error?.message || 'Fehler im Stream'}`);
        default:
          break;
      }
    }
    if (!final) throw new Error(`${this.provider}: Antwort unvollständig.`);
    if (!(Array.isArray(final.output) && final.output.length) && items.length) final = { ...final, output: items.filter(Boolean) };

    const result = await this.#fromResponse(final, base, headers);
    if (!result.text && streamed.trim()) result.text = streamed.trim();
    yield { type: 'done', response: result };
  }

  async #fromResponse(res, base, headers) {
    const output = Array.isArray(res.output) ? res.output : [];
    const textParts = [];
    const citations = [];
    const files = [];
    for (const item of output) {
      if (item.type === 'message') {
        for (const part of item.content || []) {
          if (part.type !== 'output_text') continue;
          textParts.push(part.text || '');
          for (const a of part.annotations || []) if (a.type === 'container_file_citation') citations.push(a);
        }
      } else if (item.type === 'image_generation_call' && item.result) {
        const format = item.output_format || 'png';
        files.push({ filename: `bild-${files.length + 1}.${format}`, mimeType: `image/${format === 'jpg' ? 'jpeg' : format}`, bytes: fromBase64(item.result) });
      }
    }
    const seen = new Set();
    for (const c of citations) {
      const key = `${c.container_id}/${c.file_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const r = await request(this.provider, this.fetchImpl, `${base}/containers/${encodeURIComponent(c.container_id)}/files/${encodeURIComponent(c.file_id)}/content`, { method: 'GET', headers, timeoutMs: 120_000 });
        files.push({ filename: c.filename || c.file_id, mimeType: r.headers.get('content-type') || guessMime(c.filename), bytes: new Uint8Array(await r.arrayBuffer()) });
      } catch (error) {
        textParts.push(`\n(Datei ${c.filename || c.file_id} konnte nicht geladen werden: ${error.message})`);
      }
    }
    return {
      text: textParts.join('').trim(),
      toolCalls: output
        .filter((i) => i.type === 'function_call')
        .map((i) => ({ id: i.call_id, name: i.name, args: parseArgs(i.arguments) })),
      files,
      usage: { input: res.usage?.input_tokens || 0, output: res.usage?.output_tokens || 0, cached: res.usage?.input_tokens_details?.cached_tokens || 0 },
      stop: res.status,
      raw: this.plan ? { provider: 'responses-plan', output: replayable(output) } : { provider: 'responses', id: res.id },
    };
  }

  /** Abo-Modus: ohne gespeicherte Antworten den ganzen Verlauf senden, inkl. Werkzeug-Runden. */
  async #fullInput(messages) {
    const input = [];
    for (const m of messages) {
      if (m.role === 'user') input.push({ role: 'user', content: await this.#userContent(m.content) });
      else if (m.role === 'assistant' && m.raw?.provider === 'responses-plan') input.push(...m.raw.output);
      else if (m.role === 'assistant' && m.content) input.push({ role: 'assistant', content: m.content });
      else if (m.role === 'tool') input.push({ type: 'function_call_output', call_id: m.toolCallId, output: m.content });
    }
    return input;
  }

  /**
   * Neutrale Nachrichten → Responses-Input.
   * Nach einer Werkzeug-Runde wird mit previous_response_id fortgesetzt und nur das Ergebnis gesendet.
   */
  async #input(messages) {
    let lastRaw = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant' && messages[i].raw?.provider === 'responses') {
        lastRaw = i;
        break;
      }
    }
    if (lastRaw >= 0) {
      const outputs = [];
      for (const m of messages.slice(lastRaw + 1)) {
        if (m.role === 'tool') outputs.push({ type: 'function_call_output', call_id: m.toolCallId, output: m.content });
        // Vom Werkzeug geöffnete Dateien (file_open) kommen als eigene Nachricht hinterher.
        else if (m.role === 'user') outputs.push({ role: 'user', content: await this.#userContent(m.content) });
      }
      return { input: outputs, previousId: messages[lastRaw].raw.id };
    }
    const input = [];
    for (const m of messages) {
      if (m.role === 'user') input.push({ role: 'user', content: await this.#userContent(m.content) });
      else if (m.role === 'assistant' && m.content) input.push({ role: 'assistant', content: m.content });
    }
    return { input, previousId: null };
  }

  async #userContent(content) {
    const { text, files } = splitContent(content);
    const parts = [];
    for (const f of files) {
      try {
        if (f.size > MAX_INLINE_BYTES) {
          parts.push({ type: 'input_text', text: `(Datei ${f.name} ist zu groß für die direkte Übergabe – bis 20 MB.)` });
        } else if (isImage(f.mimeType)) {
          parts.push({ type: 'input_image', image_url: `data:${f.mimeType};base64,${toBase64(await f.bytes())}` });
        } else if (isTextFile(f.name, f.mimeType) && f.size <= MAX_TEXT_BYTES) {
          parts.push({ type: 'input_text', text: `--- Datei ${f.name} ---\n${new TextDecoder().decode(await f.bytes())}\n--- Ende ${f.name} ---` });
        } else if (this.inputFiles) {
          parts.push({ type: 'input_file', filename: f.name, file_data: `data:${f.mimeType || 'application/octet-stream'};base64,${toBase64(await f.bytes())}` });
        } else {
          parts.push({ type: 'input_text', text: `(Datei ${f.name} kann ich hier nicht öffnen.)` });
        }
      } catch (error) {
        parts.push({ type: 'input_text', text: `(Datei ${f.name} konnte nicht übergeben werden: ${error.message})` });
      }
    }
    parts.push({ type: 'input_text', text });
    return parts;
  }

  async getModels() {
    const { base, headers } = await this.#auth();
    const data = await requestJson(this.provider, this.fetchImpl, `${base}/models`, { method: 'GET', headers, timeoutMs: 20_000 });
    // Abo-Modus: { models: [{ slug, visibility }] } in der Reihenfolge des Servers
    if (Array.isArray(data.models)) return data.models.filter((m) => !m.visibility || m.visibility === 'list').map((m) => m.slug || m.id).filter(Boolean);
    return (data.data || []).map((m) => m.id).sort();
  }
}

/** Ausgabe-Elemente, die im nächsten Aufruf wieder als Eingabe gehen (Abo-Modus, store:false). */
function replayable(output) {
  const out = [];
  for (const item of output) {
    if (item.type === 'reasoning' && item.encrypted_content) out.push({ type: 'reasoning', id: item.id, summary: item.summary || [], encrypted_content: item.encrypted_content });
    else if (item.type === 'function_call') out.push({ type: 'function_call', id: item.id, call_id: item.call_id, name: item.name, arguments: item.arguments });
    else if (item.type === 'message') {
      const text = (item.content || []).filter((c) => c.type === 'output_text').map((c) => ({ type: 'output_text', text: c.text || '' }));
      if (text.length) out.push({ type: 'message', role: 'assistant', content: text });
    }
  }
  return out;
}

function planError(error) {
  if (!error) return '';
  if (error.code === 'subscription_sharing_usage_limit_exceeded') return 'Das Nutzungslimit deines ChatGPT-Abos ist gerade erreicht. Es setzt sich nach einiger Zeit zurück (chatgpt.com/settings/usage).';
  if (error.code === 'subscription_sharing_usage_unavailable') return 'Die Abo-Nutzung ist für dein Konto gerade nicht verfügbar.';
  return '';
}

function guessMime(name = '') {
  const ext = name.split('.').pop().toLowerCase();
  return {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
    pdf: 'application/pdf', csv: 'text/csv', txt: 'text/plain', md: 'text/markdown', html: 'text/html', json: 'application/json',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    zip: 'application/zip',
  }[ext] || 'application/octet-stream';
}
