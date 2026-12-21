// Bildet die Cloudflare-Laufzeit für Tests unter Bun nach:
// Durable Object (SQLite-Speicher, WebSockets) und ein Mock für fetch.
import { plugin } from 'bun';
import { Database } from 'bun:sqlite';

plugin({
  name: 'cloudflare-workers-shim',
  setup(build) {
    build.module('cloudflare:workers', () => ({
      exports: {
        DurableObject: class {
          constructor(ctx, env) {
            this.ctx = ctx;
            this.env = env;
          }
        },
      },
      loader: 'object',
    }));
  },
});

const { Room } = await import('../src/room.js');
const { RETRY } = await import('../src/ai/http.js');
RETRY.baseMs = 1; // in Tests nicht warten

export class FakeSocket {
  constructor() {
    this.sent = [];
    this.attachment = null;
    this.listeners = [];
  }
  send(text) {
    const data = JSON.parse(text);
    this.sent.push(data);
    for (const l of this.listeners) l(data);
  }
  serializeAttachment(v) {
    this.attachment = structuredClone(v);
  }
  deserializeAttachment() {
    return this.attachment;
  }
  close() {}
  onMessage(fn) {
    this.listeners.push(fn);
  }
  of(type) {
    return this.sent.filter((m) => m.type === type);
  }
}

export function makeRoom({ env = {}, fetchImpl } = {}) {
  const db = new Database(':memory:');
  const sockets = [];
  const ctx = {
    storage: {
      alarm: null,
      async setAlarm(time) {
        this.alarm = time;
      },
      sql: {
        exec(query, ...bindings) {
          const rows = db.query(query).all(...bindings);
          return { toArray: () => rows, one: () => rows[0] };
        },
      },
    },
    acceptWebSocket(ws) {
      sockets.push(ws);
    },
    getWebSockets() {
      return sockets;
    },
    waitUntil() {},
  };
  const room = new Room(ctx, env);
  room.fetchImpl = fetchImpl;
  return {
    room,
    connect() {
      const ws = new FakeSocket();
      ctx.acceptWebSocket(ws);
      ws.serializeAttachment({ auth: false });
      return ws;
    },
    async say(ws, data) {
      await room.webSocketMessage(ws, JSON.stringify(data));
    },
    async idle() {
      for (let i = 0; i < 400 && room.running; i++) await Bun.sleep(5);
    },
  };
}

// ------------------------------------------------------------- Mock-Antworten

const enc = new TextEncoder();

function sse(events, { delayMs = 0 } = {}) {
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (const e of events) {
          if (delayMs) await Bun.sleep(delayMs);
          controller.enqueue(enc.encode(e));
        }
        controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

/** Anthropic-Stream: Text (in Stücken) und optional Werkzeugaufrufe. */
export function anthropicStream({ text = '', tools = [], delayMs = 0 }) {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const out = [ev('message_start', { message: { usage: { input_tokens: 120 } } })];
  let index = 0;
  if (text) {
    out.push(ev('content_block_start', { index, content_block: { type: 'text', text: '' } }));
    for (const piece of text.match(/.{1,12}/gs)) out.push(ev('content_block_delta', { index, delta: { type: 'text_delta', text: piece } }));
    out.push(ev('content_block_stop', { index }));
    index++;
  }
  for (const t of tools) {
    out.push(ev('content_block_start', { index, content_block: { type: 'tool_use', id: t.id, name: t.name, input: {} } }));
    const json = JSON.stringify(t.args);
    out.push(ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: json.slice(0, 10) } }));
    out.push(ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: json.slice(10) } }));
    out.push(ev('content_block_stop', { index }));
    index++;
  }
  out.push(ev('message_delta', { delta: { stop_reason: tools.length ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 42 } }));
  out.push(ev('message_stop', {}));
  return sse(out, { delayMs });
}

/** OpenAI-kompatibler Stream (OpenAI und Grok). */
export function openaiStream({ text = '', tools = [], delayMs = 0, usage = true }) {
  const chunk = (o) => `data: ${JSON.stringify(o)}\n\n`;
  const out = [];
  for (const piece of text ? text.match(/.{1,12}/gs) : []) out.push(chunk({ choices: [{ index: 0, delta: { content: piece } }] }));
  tools.forEach((t, i) => {
    const json = JSON.stringify(t.args);
    out.push(chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: t.id, type: 'function', function: { name: t.name, arguments: json.slice(0, 7) } }] } }] }));
    out.push(chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: json.slice(7) } }] } }] }));
  });
  out.push(chunk({ choices: [{ index: 0, delta: {}, finish_reason: tools.length ? 'tool_calls' : 'stop' }] }));
  if (usage) out.push(chunk({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 30 } }));
  out.push('data: [DONE]\n\n');
  return sse(out, { delayMs });
}

/** Responses-API-Stream (OpenAI und Grok): Text, Funktionsaufrufe, erzeugte Bilder. */
export function responsesStream({ text = '', tools = [], images = [], id = 'resp_1', delayMs = 0 }) {
  const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  const out = [];
  const output = [];
  if (text) {
    out.push(ev({ type: 'response.output_item.added', item: { type: 'message' } }));
    for (const piece of text.match(/.{1,12}/gs)) out.push(ev({ type: 'response.output_text.delta', delta: piece }));
    output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] });
  }
  for (const b64 of images) {
    out.push(ev({ type: 'response.output_item.added', item: { type: 'image_generation_call' } }));
    output.push({ type: 'image_generation_call', result: b64, output_format: 'png' });
  }
  for (const t of tools) output.push({ type: 'function_call', call_id: t.id, name: t.name, arguments: JSON.stringify(t.args) });
  out.push(ev({ type: 'response.completed', response: { id, status: 'completed', output, usage: { input_tokens: 100, output_tokens: 30 } } }));
  return sse(out, { delayMs });
}

/**
 * fetch-Mock: pro Anbieter eine Warteschlange von Antworten (Funktionen, die eine Response liefern).
 * Alle Anfragen werden mitgeschrieben.
 */
export function mockFetch(script) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = String(url);
    const host = new URL(u).host;
    const provider = host.includes('anthropic') ? 'anthropic' : host.includes('openai') ? 'openai' : host.includes('x.ai') ? 'xai' : host.includes('github') ? 'github' : host;
    let body = init.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // kein JSON
      }
    }
    calls.push({ provider, url: u, method: init.method || 'GET', headers: init.headers || {}, body });
    if (init.signal?.aborted) throw new DOMException('Abgebrochen', 'AbortError');
    const queue = script[provider];
    const next = Array.isArray(queue) ? queue.shift() : queue;
    if (!next) return new Response(JSON.stringify({ error: { message: `kein Mock für ${provider}` } }), { status: 500 });
    return next({ url: u, body, init });
  };
  fn.calls = calls;
  return fn;
}

/** R2-Bucket im Speicher (createMultipartUpload, resumeMultipartUpload, get mit range, delete). */
export function memoryBucket() {
  const objects = new Map();
  const uploads = new Map();
  return {
    objects,
    async createMultipartUpload(key) {
      const uploadId = `u${uploads.size + 1}`;
      uploads.set(uploadId, { key, parts: new Map() });
      return { key, uploadId };
    },
    resumeMultipartUpload(key, uploadId) {
      const upload = uploads.get(uploadId);
      return {
        async uploadPart(n, data) {
          upload.parts.set(n, new Uint8Array(data));
          return { partNumber: n, etag: `e${n}` };
        },
        async complete(parts) {
          const chunks = parts.map((p) => upload.parts.get(p.partNumber));
          const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
          let offset = 0;
          for (const c of chunks) {
            out.set(c, offset);
            offset += c.length;
          }
          objects.set(key, out);
          uploads.delete(uploadId);
        },
        async abort() {
          uploads.delete(uploadId);
        },
      };
    },
    async get(key, options) {
      const data = objects.get(key);
      if (!data) return null;
      const slice = options?.range ? data.subarray(options.range.offset, options.range.offset + options.range.length) : data;
      return { body: new Response(slice).body, size: data.length };
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

/** Anthropic-Stream mit Text und einer erzeugten Datei aus der Code-Ausführung. */
export function anthropicFileStream({ text, fileId, containerId = 'cont_1' }) {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  return sse([
    ev('message_start', { message: { usage: { input_tokens: 10 }, container: { id: containerId } } }),
    ev('content_block_start', { index: 0, content_block: { type: 'server_tool_use', id: 'srv1', name: 'bash_code_execution', input: {} } }),
    ev('content_block_stop', { index: 0 }),
    ev('content_block_start', { index: 1, content_block: { type: 'bash_code_execution_tool_result', tool_use_id: 'srv1', content: { type: 'bash_code_execution_result', content: [{ type: 'bash_code_execution_output', file_id: fileId }] } } }),
    ev('content_block_stop', { index: 1 }),
    ev('content_block_start', { index: 2, content_block: { type: 'text', text: '' } }),
    ev('content_block_delta', { index: 2, delta: { type: 'text_delta', text } }),
    ev('content_block_stop', { index: 2 }),
    ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }),
  ]);
}

const caps = { supportsVision: true, supportsFunctionCalling: true, supportsReasoningEffort: true, reasoningEffortOptions: ['low', 'medium', 'high'] };
export const veniceCatalog = { data: [{ id: 'm1', model_spec: { name: 'M1', maxCompletionTokens: 9000, pricing: { input: { usd: 3 }, output: { usd: 15 }, cache_input: { usd: 0.3 } }, capabilities: caps } }] };

/** Raum, in dem alle drei über Venice laufen. reply(name, body) liefert die Antwort. */
export async function team(reply, { settings = {}, github, others, env } = {}) {
  const seen = [];
  const fetchImpl = mockFetch({
    github,
    ...others,
    'api.venice.ai': (r) => {
      if (r.url.endsWith('/models')) return Response.json(veniceCatalog);
      const name = r.body.messages[0].content.match(/Du bist (\S+) in/)[1];
      seen.push({ name, body: r.body, prompt: String(r.body.messages[1].content) });
      return reply(name, r.body, seen.filter((s) => s.name === name).length);
    },
  });
  const t = makeRoom({ fetchImpl, env });
  const ws = t.connect();
  await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
  const viaVenice = { authType: 'venice', model: 'm1' };
  await t.say(ws, { type: 'credential_set', name: 'venice', value: 'vk' });
  if (github) {
    await t.say(ws, { type: 'credential_set', name: 'github', value: 'gk' });
    await t.say(ws, { type: 'chat_update', chatId: 1, project: { name: 'Trio', repo: 'Cordura1945/TrioMessenger' } });
  }
  await t.say(ws, { type: 'settings', settings: { ...settings, agents: { claude: viaVenice, chatgpt: viaVenice, grok: viaVenice, ...settings.agents } } });
  const ask = async (text, extra = {}) => {
    await t.say(ws, { type: 'send', text, ...extra });
    await t.idle();
  };
  const chat = () => ws.of('message').map((m) => m.message).filter((m) => m.kind === 'chat');
  const events = () => ws.of('message').map((m) => m.message).filter((m) => m.kind !== 'chat').map((m) => m.text);
  return { ...t, ws, ask, chat, events, seen, fetchImpl };
}
