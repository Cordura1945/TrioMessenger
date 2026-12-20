// Claude über die Anthropic Messages API (schlanker HTTP-Client, ohne SDK).
import { AIClient } from './client.js';
import { parseArgs, readServerSentEvents, request, requestJson } from './http.js';

const DEFAULT_BASE_URL = 'https://api.anthropic.com/v1';
const API_VERSION = '2023-06-01';

export class AnthropicClient extends AIClient {
  constructor({ model, auth, fetchImpl, baseUrl = DEFAULT_BASE_URL }) {
    super({ provider: 'Claude', model, auth, fetchImpl });
    this.baseUrl = baseUrl;
  }

  async #target(path) {
    const { headers, baseUrl } = await this.auth.getRequestAuth();
    return { url: `${baseUrl || this.baseUrl}${path}`, headers: { 'anthropic-version': API_VERSION, ...headers } };
  }

  #body({ system, messages, tools = [], maxTokens = 4096 }, stream) {
    const body = { model: this.model, max_tokens: maxTokens, system, messages: toAnthropicMessages(messages) };
    if (tools.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema }));
    if (stream) body.stream = true;
    return body;
  }

  async sendMessage(req) {
    const { url, headers } = await this.#target('/messages');
    const data = await requestJson(this.provider, this.fetchImpl, url, { headers, body: this.#body(req, false), signal: req.signal });
    return fromAnthropicMessage(data);
  }

  async *streamMessage(req) {
    const { url, headers } = await this.#target('/messages');
    const response = await request(this.provider, this.fetchImpl, url, {
      headers: { accept: 'text/event-stream', ...headers },
      body: this.#body(req, true),
      signal: req.signal,
    });

    const blocks = [];
    const usage = { input: 0, output: 0 };
    let stop = null;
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
          break;
        case 'content_block_start':
          blocks[event.index] = { ...event.content_block, json: '' };
          break;
        case 'content_block_delta': {
          const block = blocks[event.index];
          if (!block) break;
          if (event.delta?.type === 'text_delta') {
            block.text = (block.text || '') + event.delta.text;
            yield { type: 'text', delta: event.delta.text };
          } else if (event.delta?.type === 'input_json_delta') {
            block.json += event.delta.partial_json || '';
          }
          break;
        }
        case 'message_delta':
          stop = event.delta?.stop_reason || stop;
          usage.output = event.usage?.output_tokens || usage.output;
          break;
        case 'error':
          throw new Error(`Claude: ${event.error?.message || 'Fehler im Stream'}`);
        default:
          break;
      }
    }

    const done = blocks.filter(Boolean);
    yield {
      type: 'done',
      response: {
        text: done.filter((b) => b.type === 'text').map((b) => b.text || '').join('\n').trim(),
        toolCalls: done
          .filter((b) => b.type === 'tool_use')
          .map((b) => ({ id: b.id, name: b.name, args: b.json ? parseArgs(b.json) : b.input || {} })),
        usage,
        stop,
      },
    };
  }

  async getModels() {
    const { url, headers } = await this.#target('/models?limit=100');
    const data = await requestJson(this.provider, this.fetchImpl, url, { method: 'GET', headers, timeoutMs: 20_000 });
    return (data.data || []).map((m) => m.id);
  }
}

export function fromAnthropicMessage(data) {
  const blocks = Array.isArray(data.content) ? data.content : [];
  return {
    text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim(),
    toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input || {} })),
    usage: { input: data.usage?.input_tokens || 0, output: data.usage?.output_tokens || 0 },
    stop: data.stop_reason,
  };
}

/** Neutrales Format → Anthropic. Aufeinanderfolgende Werkzeug-Ergebnisse landen in einer User-Nachricht. */
export function toAnthropicMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      const content = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const call of m.toolCalls || []) {
        content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args || {} });
      }
      out.push({ role: 'assistant', content });
    } else if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content };
      const previous = out[out.length - 1];
      if (previous?.role === 'user' && Array.isArray(previous.content) && previous.content[0]?.type === 'tool_result') {
        previous.content.push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
    }
  }
  return out;
}
