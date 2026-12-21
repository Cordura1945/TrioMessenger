// Claude über den selbst gehosteten ClewdR-Reverse-Proxy (Claude-Pro-Websession).
// Kein offizieller Anthropic-API-Key mehr.
//
// Proxy:
//   Base: https://clewdr-proxy-8392.onrender.com
//   Messages: /v1/messages
//   Auth: Authorization: Bearer <CLEWDR_PASSWORD>
//
// Der Proxy ist OpenAI-kompatibel unter /v1 und Anthropic-kompatibel unter /v1/messages.
// Modellnamen bleiben die von Claude.
import { AIClient, isImage, isPdf, splitContent, toBase64 } from './client.js';
import { ApiError, parseArgs, readServerSentEvents, request, requestJson } from './http.js';

const DEFAULT_BASE_URL = 'https://clewdr-proxy-8392.onrender.com/v1';
const API_VERSION = '2023-06-01';
const DEFAULT_FEATURES = { webSearch: true, codeExecution: true, skills: ['docx', 'xlsx', 'pptx', 'pdf'] };
const MAX_PAUSES = 6;
const MAX_INLINE_BYTES = 4_500_000;
/** Ab dieser Größe wird gestreamt hochgeladen, damit die Datei nicht ganz im Arbeitsspeicher liegt. */
const STREAM_UPLOAD_BYTES = 8 * 1024 * 1024;

const ACTIVITY = {
  web_search: 'sucht im Web',
  web_fetch: 'liest eine Webseite',
  bash_code_execution: 'führt Code aus',
  text_editor_code_execution: 'schreibt Dateien',
  code_execution: 'führt Code aus',
};

export class AnthropicClient extends AIClient {
  constructor({ model, auth, fetchImpl, baseUrl = DEFAULT_BASE_URL, features = DEFAULT_FEATURES }) {
    super({ provider: 'Claude', model, auth, fetchImpl });
    this.baseUrl = baseUrl;
    this.features = { ...DEFAULT_FEATURES, ...features };
  }

  get capabilities() {
    const out = [];
    if (this.features.webSearch) out.push('im Web suchen und Webseiten lesen');
    if (this.features.codeExecution) out.push('Code in einer Sandbox ausführen und Dateien erzeugen (alles, was du in $OUTPUT_DIR speicherst, erscheint als Anhang im Chat)');
    if (this.features.codeExecution && this.features.skills.length) out.push('Word-, Excel-, PowerPoint- und PDF-Dateien mit den Skills erstellen');
    out.push('Bilder und PDFs im Chat ansehen');
    return out;
  }

  async #auth() {
    const { headers, baseUrl } = await this.auth.getRequestAuth();
    // ClewdR erwartet Bearer-Token (das Proxy-Passwort). anthropic-version bleibt für Kompatibilität.
    return { base: baseUrl || this.baseUrl, headers: { 'anthropic-version': API_VERSION, ...headers } };
  }

  #serverTools() {
    const tools = [];
    if (this.features.webSearch) {
      tools.push({ type: 'web_search_20260209', name: 'web_search' });
      tools.push({ type: 'web_fetch_20260209', name: 'web_fetch' });
    }
    if (this.features.codeExecution) tools.push({ type: 'code_execution_20260521', name: 'code_execution' });
    return tools;
  }

  #body({ system, tools = [], maxTokens = 8192 }, messages, containerId, stream) {
    const body = { model: this.model, max_tokens: maxTokens, system, messages };
    const all = [...this.#serverTools(), ...tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema }))];
    if (all.length) body.tools = all;
    if (this.features.codeExecution) {
      const container = {};
      if (containerId) container.id = containerId;
      if (this.features.skills.length) container.skills = this.features.skills.map((id) => ({ type: 'anthropic', skill_id: id, version: 'latest' }));
      if (Object.keys(container).length) body.container = container;
    }
    if (stream) body.stream = true;
    return body;
  }

  async *streamMessage(req) {
    const messages = await this.toMessages(req.messages);
    let containerId = req.state?.containerId || null;
    const allBlocks = [];
    const usage = { input: 0, output: 0 };
    let stop = null;

    for (let pause = 0; pause <= MAX_PAUSES; pause++) {
      let round;
      try {
        round = yield* this.#streamRound(req, messages, containerId);
      } catch (error) {
        // Abgelaufener Container oder Render-Cold-Start: einmal ohne Container neu versuchen.
        if (containerId && error instanceof ApiError && /container|timeout|503|504/i.test(error.message)) {
          containerId = null;
          round = yield* this.#streamRound(req, messages, null);
        } else {
          throw error;
        }
      }
      allBlocks.push(...round.blocks);
      usage.input += round.usage.input;
      usage.output += round.usage.output;
      stop = round.stop;
      if (round.containerId) containerId = round.containerId;
      if (stop !== 'pause_turn') break;
      messages.push({ role: 'assistant', content: round.blocks });
    }

    const files = [];
    for (const fileId of collectFileIds(allBlocks)) {
      try {
        files.push(await this.downloadFile(fileId));
      } catch (error) {
        files.push({ filename: `Datei ${fileId} (nicht ladbar: ${error.message})`, mimeType: 'text/plain', bytes: new Uint8Array() });
      }
    }

    yield {
      type: 'done',
      response: {
        text: allBlocks.filter((b) => b.type === 'text').map((b) => b.text || '').join('').trim(),
        toolCalls: allBlocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input || {} })),
        files: files.filter((f) => f.bytes.length),
        usage,
        stop,
        raw: { provider: 'anthropic', content: allBlocks },
        state: { containerId },
      },
    };
  }

  async *#streamRound(req, messages, containerId) {
    const { base, headers } = await this.#auth();
    const response = await request(this.provider, this.fetchImpl, `${base}/messages`, {
      headers: { accept: 'text/event-stream', ...headers },
      body: this.#body(req, messages, containerId, true),
      signal: req.signal,
    });

    const blocks = [];
    const usage = { input: 0, output: 0 };
    let stop = null;
    let newContainer = null;
    for await (const { data } of readServerSentEvents(response)) {
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      switch (event.type) {
        case 'message_start':
          usage.input = event.message?.usage?.input_tokens || 0;
          newContainer = event.message?.container?.id || newContainer;
          break;
        case 'content_block_start': {
          const block = structuredClone(event.content_block);
          if (block.type === 'text') block.text = block.text || '';
          if (block.type === 'tool_use' || block.type === 'server_tool_use') block._json = '';
          blocks[event.index] = block;
          if (block.type === 'server_tool_use' && ACTIVITY[block.name]) yield { type: 'activity', text: ACTIVITY[block.name] };
          break;
        }
        case 'content_block_delta': {
          const block = blocks[event.index];
          if (!block) break;
          if (event.delta?.type === 'text_delta') {
            block.text += event.delta.text;
            yield { type: 'text', delta: event.delta.text };
          } else if (event.delta?.type === 'input_json_delta') {
            block._json += event.delta.partial_json || '';
          } else if (event.delta?.type === 'citations_delta' && event.delta.citation) {
            (block.citations ||= []).push(event.delta.citation);
          }
          break;
        }
        case 'content_block_stop': {
          const block = blocks[event.index];
          if (block && '_json' in block) {
            block.input = block._json ? parseArgs(block._json) : block.input || {};
            delete block._json;
          }
          break;
        }
        case 'message_delta':
          stop = event.delta?.stop_reason || stop;
          usage.output = event.usage?.output_tokens || usage.output;
          newContainer = event.delta?.container?.id || event.container?.id || newContainer;
          break;
        case 'error':
          throw new Error(`Claude: ${event.error?.message || 'Fehler im Stream'}`);
        default:
          break;
      }
    }
    return { blocks: blocks.filter(Boolean), usage, stop, containerId: newContainer };
  }

  async sendMessage(req) {
    let result = null;
    for await (const event of this.streamMessage(req)) if (event.type === 'done') result = event.response;
    return result;
  }

  async getModels() {
    const { base, headers } = await this.#auth();
    try {
      const data = await requestJson(this.provider, this.fetchImpl, `${base}/models?limit=100`, { method: 'GET', headers, timeoutMs: 30_000 });
      return (data.data || []).map((m) => m.id);
    } catch (error) {
      // Render-Free kann langsam starten – bei Timeout eine klare Meldung geben.
      if (/timeout|503|504|ECONNRESET/i.test(error.message)) {
        throw new Error('ClewdR-Proxy wacht gerade auf (Render Free). Bitte in 30–60 Sekunden nochmal versuchen.');
      }
      throw error;
    }
  }

  /** Lädt eine von Claude erzeugte Datei. */
  async downloadFile(fileId) {
    const { base, headers } = await this.#auth();
    const meta = await requestJson(this.provider, this.fetchImpl, `${base}/files/${encodeURIComponent(fileId)}`, { method: 'GET', headers, timeoutMs: 30_000 });
    const response = await request(this.provider, this.fetchImpl, `${base}/files/${encodeURIComponent(fileId)}/content`, { method: 'GET', headers, timeoutMs: 120_000 });
    return { filename: meta.filename || fileId, mimeType: meta.mime_type || 'application/octet-stream', bytes: new Uint8Array(await response.arrayBuffer()) };
  }

  /** Lädt eine Datei hoch (für die Code-Sandbox) und gibt die file_id zurück. */
  async uploadFile(bytes, filename, mimeType) {
    const { base, headers } = await this.#auth();
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: mimeType || 'application/octet-stream' }), filename);
    const response = await this.fetchImpl(`${base}/files`, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(120_000) });
    const text = await response.text();
    if (!response.ok) throw new ApiError(this.provider, response.status, text);
    return JSON.parse(text).id;
  }

  /**
   * Lädt eine große Datei gestreamt hoch (multipart/form-data von Hand gebaut).
   * Braucht FixedLengthStream (Cloudflare Workers); sonst normaler Upload.
   */
  async uploadFileStream(source, size, filename, mimeType) {
    if (source instanceof Uint8Array || typeof FixedLengthStream === 'undefined') {
      const bytes = source instanceof Uint8Array ? source : new Uint8Array(await new Response(source).arrayBuffer());
      return this.uploadFile(bytes, filename, mimeType);
    }
    const { base, headers } = await this.#auth();
    const boundary = `trio-${crypto.randomUUID()}`;
    const enc = new TextEncoder();
    const head = enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"${String(filename).replace(/[\"\r\n]/g, '_')}\"\r\nContent-Type: ${mimeType || 'application/octet-stream'}\r\n\r\n`);
    const tail = enc.encode(`\r\n--${boundary}--\r\n`);
    // eslint-disable-next-line no-undef
    const { readable, writable } = new FixedLengthStream(head.length + size + tail.length);
    const pump = (async () => {
      const writer = writable.getWriter();
      await writer.write(head);
      const reader = source.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writer.write(value);
      }
      await writer.write(tail);
      await writer.close();
    })().catch((error) => error);
    const response = await this.fetchImpl(`${base}/files`, {
      method: 'POST',
      headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: readable,
      signal: AbortSignal.timeout(600_000),
    });
    const text = await response.text();
    const pumped = await pump;
    if (!response.ok) throw new ApiError(this.provider, response.status, text);
    if (pumped instanceof Error) throw pumped;
    return JSON.parse(text).id;
  }

  /** Neutrales Format → Anthropic (inkl. Dateien). */
  async toMessages(messages) {
    const out = [];
    for (const m of messages) {
      if (m.role === 'user') {
        out.push({ role: 'user', content: await this.#userContent(m.content) });
      } else if (m.role === 'assistant') {
        if (m.raw?.provider === 'anthropic') {
          out.push({ role: 'assistant', content: m.raw.content });
          continue;
        }
        const content = [];
        if (m.content) content.push({ type: 'text', text: m.content });
        for (const call of m.toolCalls || []) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args || {} });
        out.push({ role: 'assistant', content });
      } else if (m.role === 'tool') {
        const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content };
        const previous = out[out.length - 1];
        if (previous?.role === 'user' && Array.isArray(previous.content) && previous.content[0]?.type === 'tool_result') previous.content.push(block);
        else out.push({ role: 'user', content: [block] });
      }
    }
    return out;
  }

  async #userContent(content) {
    const { text, files } = splitContent(content);
    if (!files.length) return text;
    const blocks = [];
    for (const f of files) {
      try {
        if ((isImage(f.mimeType) || isPdf(f.mimeType)) && f.size <= MAX_INLINE_BYTES) {
          const data = toBase64(await f.bytes());
          blocks.push(isImage(f.mimeType)
            ? { type: 'image', source: { type: 'base64', media_type: f.mimeType, data } }
            : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data }, title: f.name });
        } else if (this.features.codeExecution) {
          let fileId = await f.refs?.get('anthropic');
          if (!fileId) {
            fileId = f.size > STREAM_UPLOAD_BYTES && f.stream
              ? await this.uploadFileStream(await f.stream(), f.size, f.name, f.mimeType)
              : await this.uploadFile(await f.bytes(), f.name, f.mimeType);
            await f.refs?.set('anthropic', fileId);
          }
          blocks.push({ type: 'container_upload', file_id: fileId });
        }
      } catch (error) {
        blocks.push({ type: 'text', text: `(Datei ${f.name} konnte nicht übergeben werden: ${error.message})` });
      }
    }
    blocks.push({ type: 'text', text });
    return blocks;
  }
}

function collectFileIds(blocks) {
  const ids = [];
  for (const b of blocks) {
    if (!/code_execution_tool_result$/.test(b.type || '')) continue;
    for (const item of b.content?.content || []) if (item?.file_id && !ids.includes(item.file_id)) ids.push(item.file_id);
  }
  return ids;
}

/** Für Tests und Werkzeuge ohne Dateien: synchrone Übersetzung reiner Textnachrichten. */
export function toAnthropicMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: splitContent(m.content).text });
    else if (m.role === 'assistant') {
      const content = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const call of m.toolCalls || []) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args || {} });
      out.push({ role: 'assistant', content });
    } else if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content };
      const previous = out[out.length - 1];
      if (previous?.role === 'user' && Array.isArray(previous.content) && previous.content[0]?.type === 'tool_result') previous.content.push(block);
      else out.push({ role: 'user', content: [block] });
    }
  }
  return out;
}
