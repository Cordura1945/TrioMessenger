import { describe, expect, test } from 'bun:test';
import { findMentions } from '../src/agents.js';
import { AnthropicClient, toAnthropicMessages } from '../src/ai/anthropic.js';
import { GrokSessionClient } from '../src/ai/grok.js';
import { OpenAICompatibleClient, toOpenAIMessages } from '../src/ai/openai-compatible.js';
import { createDefaultRegistry } from '../src/ai/registry.js';
import { CredentialStore } from '../src/auth/credentials.js';
import { ApiKeyAuthProvider, SessionAuthProvider } from '../src/auth/providers.js';
import { cleanReply } from '../src/prompt.js';
import { hashPassword, verifyPassword } from '../src/security.js';
import { anthropicStream, mockFetch, openaiStream, responsesStream } from './harness.js';
import { OpenAIResponsesClient } from '../src/ai/openai-responses.js';

function memoryStore(env = {}, initial = {}) {
  const data = new Map(Object.entries(initial));
  return new CredentialStore(
    { read: (n) => data.get(n) || null, write: (n, v) => data.set(n, v), remove: (n) => data.delete(n) },
    env,
  );
}

async function collect(stream) {
  let done;
  for await (const e of stream) if (e.type === 'done') done = e.response;
  return done;
}

const conversation = [
  { role: 'user', content: 'Verlauf' },
  { role: 'assistant', content: 'Ich lege das an.', toolCalls: [{ id: 't1', name: 'task_create', args: { title: 'A', assignee: 'grok' } }, { id: 't2', name: 'task_update', args: { id: 1 } }] },
  { role: 'tool', toolCallId: 't1', name: 'task_create', content: 'ok1' },
  { role: 'tool', toolCallId: 't2', name: 'task_update', content: 'ok2' },
];

describe('Erwähnungen', () => {
  test('findet Namen, Aliasse und @alle in Reihenfolge', () => {
    expect(findMentions('Hey @Grok und @claude!')).toEqual(['grok', 'claude']);
    expect(findMentions('@gpt bitte')).toEqual(['chatgpt']);
    expect(findMentions('@alle kurz')).toEqual(['chatgpt', 'grok', 'venice', 'venice2', 'venice3', 'venice4', 'claude']);
    expect(findMentions('mail@claude.de ist keine Erwähnung? @niemand')).toEqual(['claude']);
  });
  test('cleanReply entfernt nachgeahmte Präfixe', () => {
    expect(cleanReply('[12:03] Claude: Hallo', 'claude')).toBe('Hallo');
    expect(cleanReply('Grok: ok', 'grok')).toBe('ok');
  });
});

describe('Nachrichtenformate', () => {
  test('Anthropic: Werkzeug-Ergebnisse werden zusammengefasst', () => {
    const out = toAnthropicMessages(conversation);
    expect(out).toHaveLength(3);
    expect(out[1].content.map((b) => b.type)).toEqual(['text', 'tool_use', 'tool_use']);
    expect(out[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: 'ok1' },
        { type: 'tool_result', tool_use_id: 't2', content: 'ok2' },
      ],
    });
  });
  test('OpenAI: System, tool_calls und tool-Nachrichten', () => {
    const out = toOpenAIMessages('SYS', conversation);
    expect(out[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(out[2].tool_calls[0]).toEqual({ id: 't1', type: 'function', function: { name: 'task_create', arguments: '{"title":"A","assignee":"grok"}' } });
    expect(out[3]).toEqual({ role: 'tool', tool_call_id: 't1', content: 'ok1' });
  });
});

describe('Streaming', () => {
  test('Anthropic-Stream liefert Text und zusammengesetzte Werkzeug-Argumente', async () => {
    const fetchImpl = mockFetch({ anthropic: [() => anthropicStream({ text: 'Hallo zusammen, ich übernehme.', tools: [{ id: 'tu1', name: 'task_create', args: { title: 'Sterne', assignee: 'chatgpt' } }] })] });
    const client = new AnthropicClient({ model: 'm', auth: new ApiKeyAuthProvider({ credentials: memoryStore({}, { anthropic: 'sk-ant-123' }), name: 'anthropic', header: 'x-api-key' }), fetchImpl });
    const deltas = [];
    let done;
    for await (const e of client.streamMessage({ system: 's', messages: [{ role: 'user', content: 'x' }], tools: [{ name: 'task_create', description: 'd', schema: { type: 'object' } }] })) {
      if (e.type === 'text') deltas.push(e.delta);
      else done = e.response;
    }
    expect(deltas.join('')).toBe('Hallo zusammen, ich übernehme.');
    expect(done.toolCalls).toEqual([{ id: 'tu1', name: 'task_create', args: { title: 'Sterne', assignee: 'chatgpt' } }]);
    expect(done.usage).toEqual({ input: 120, output: 42 });
    const call = fetchImpl.calls[0];
    expect(call.headers['x-api-key']).toBe('sk-ant-123');
    expect(call.headers['anthropic-version']).toBe('2023-06-01');
    expect(call.body.stream).toBe(true);
    expect(call.body.tools.find((t) => t.name === 'task_create').input_schema).toEqual({ type: 'object' });
    expect(call.body.tools.map((t) => t.name)).toEqual(['web_search', 'web_fetch', 'code_execution', 'task_create']);
    expect(call.body.container.skills.map((s) => s.skill_id)).toEqual(['docx', 'xlsx', 'pptx', 'pdf']);
  });

  test('OpenAI-kompatibler Stream setzt Werkzeugaufrufe aus Stücken zusammen', async () => {
    const fetchImpl = mockFetch({ openai: [() => openaiStream({ text: 'Idee: Sterne!', tools: [{ id: 'c1', name: 'task_update', args: { id: 3, status: 'erledigt' } }] })] });
    const client = new OpenAICompatibleClient({ provider: 'ChatGPT', baseUrl: 'https://api.openai.com/v1', model: 'gpt', tokenParam: 'max_completion_tokens', streamUsage: true, auth: new ApiKeyAuthProvider({ credentials: memoryStore({ OPENAI_API_KEY: 'sk-env' }), name: 'openai' }), fetchImpl });
    const res = await collect(client.streamMessage({ system: 's', messages: [{ role: 'user', content: 'x' }], maxTokens: 500 }));
    expect(res.text).toBe('Idee: Sterne!');
    expect(res.toolCalls).toEqual([{ id: 'c1', name: 'task_update', args: { id: 3, status: 'erledigt' } }]);
    expect(res.usage).toMatchObject({ input: 100, output: 30 });
    const call = fetchImpl.calls[0];
    expect(call.headers.authorization).toBe('Bearer sk-env');
    expect(call.body.max_completion_tokens).toBe(500);
    expect(call.body.stream_options).toEqual({ include_usage: true });
  });
});

describe('Ohne Streaming', () => {
  test('sendMessage liest eine normale JSON-Antwort', async () => {
    const fetchImpl = mockFetch({ openai: [() => Response.json({ choices: [{ message: { content: ' Hallo ', tool_calls: [{ id: 'x', function: { name: 'task_update', arguments: '{"id":2}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 6 } })] });
    const client = new OpenAICompatibleClient({ provider: 'ChatGPT', baseUrl: 'https://api.openai.com/v1', model: 'gpt', auth: new ApiKeyAuthProvider({ credentials: memoryStore({}, { openai: 'k' }), name: 'openai' }), fetchImpl });
    expect(await client.sendMessage({ system: 's', messages: [] })).toMatchObject({ text: 'Hallo', toolCalls: [{ id: 'x', name: 'task_update', args: { id: 2 } }], usage: { input: 5, output: 6 }, stop: 'tool_calls' });
    expect(fetchImpl.calls[0].body.stream).toBeUndefined();
  });
  test('getModels fragt /models ab', async () => {
    const fetchImpl = mockFetch({ anthropic: [() => Response.json({ data: [{ id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5-5' }] })] });
    const client = new AnthropicClient({ model: 'm', auth: new ApiKeyAuthProvider({ credentials: memoryStore({}, { anthropic: 'k' }), name: 'anthropic', header: 'x-api-key' }), fetchImpl });
    expect(await client.getModels()).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
    expect(fetchImpl.calls[0]).toMatchObject({ method: 'GET', url: 'https://api.anthropic.com/v1/models?limit=100' });
  });
});

describe('Registry und Anmeldung', () => {
  test('Grok mit API-Key nutzt api.x.ai und Bearer-Key', async () => {
    const fetchImpl = mockFetch({ xai: [() => responsesStream({ text: 'Moment mal …' })] });
    const registry = createDefaultRegistry();
    const { auth, client } = registry.create({ provider: 'xai', authType: 'apiKey', model: 'grok-4.7', credentials: memoryStore({}, { xai: 'xai-abc' }), fetchImpl });
    expect(auth.type).toBe('apiKey');
    const res = await collect(client.streamMessage({ system: 's', messages: [{ role: 'user', content: 'x' }] }));
    expect(res.text).toBe('Moment mal …');
    expect(fetchImpl.calls[0].url).toBe('https://api.x.ai/v1/responses');
    expect(fetchImpl.calls[0].headers.authorization).toBe('Bearer xai-abc');
    expect(fetchImpl.calls[0].body.tools.map((t) => t.type)).toEqual(['web_search', 'x_search', 'code_interpreter']);
  });

  test('Grok mit Abo: Gerätecode-Provider, Responses-Client, auth.json-Format', async () => {
    const registry = createDefaultRegistry();
    expect(registry.authTypes('xai')).toEqual(['apiKey', 'session', 'venice']);
    expect(registry.authTypes('openai')).toEqual(['apiKey', 'chatgpt', 'venice']);
    expect(registry.authTypes('anthropic')).toEqual(['apiKey', 'venice']);
    const authJson = { 'https://auth.x.ai::b1a00492': { key: 'tok-abc', refresh_token: 'r1', expires_at: Math.floor(Date.now() / 1000) + 7200 } };
    const fetchImpl = mockFetch({ xai: [() => responsesStream({ text: 'Abo läuft.' })] });
    const { auth, client } = registry.create({ provider: 'xai', authType: 'session', model: 'grok-4.7', credentials: memoryStore({ GROK_AUTH_JSON: JSON.stringify(authJson) }), fetchImpl });
    expect(client).toBeInstanceOf(GrokSessionClient);
    expect(await auth.isConfigured()).toBe(true);
    const res = await collect(client.streamMessage({ system: 's', messages: [{ role: 'user', content: 'x' }] }));
    expect(res.text).toBe('Abo läuft.');
    expect(fetchImpl.calls[0].url).toBe('https://api.x.ai/v1/responses');
    expect(fetchImpl.calls[0].headers.authorization).toBe('Bearer tok-abc');
  });

  test('Unbekannte Anmeldeart fällt auf API-Key zurück', () => {
    const { auth } = createDefaultRegistry().create({ provider: 'openai', authType: 'session', model: 'x', credentials: memoryStore() });
    expect(auth.type).toBe('apiKey');
  });

  test('CredentialStore: App-Wert vor Secret, Anzeige nur gekürzt', async () => {
    const store = memoryStore({ XAI_API_KEY: 'xai-secret-9999' });
    expect(await store.describe('xai')).toEqual({ set: true, source: 'secret', hint: 'Cloudflare-Secret XAI_API_KEY' });
    await store.set('xai', 'xai-app-1234');
    expect(await store.get('xai')).toBe('xai-app-1234');
    expect(await store.describe('xai')).toEqual({ set: true, source: 'app', hint: '…1234' });
    await expect(store.set('fremd', 'x')).rejects.toThrow();
  });
});

describe('Passwort', () => {
  test('Hash prüfen', async () => {
    const stored = await hashPassword('geheimes-passwort');
    expect(await verifyPassword('geheimes-passwort', stored)).toBe(true);
    expect(await verifyPassword('falsch', stored)).toBe(false);
    expect(stored).not.toContain('geheimes');
  });
});

describe('Responses API (ChatGPT, Grok)', () => {
  const auth = () => new ApiKeyAuthProvider({ credentials: memoryStore({}, { openai: 'sk-x' }), name: 'openai' });
  test('Werkzeug-Runde wird mit previous_response_id fortgesetzt', async () => {
    const fetchImpl = mockFetch({ openai: [() => responsesStream({ text: 'Ich lege das an.', tools: [{ id: 'call_1', name: 'task_create', args: { title: 'Mond' } }], id: 'resp_a' })] });
    const client = new OpenAIResponsesClient({ provider: 'ChatGPT', baseUrl: 'https://api.openai.com/v1', model: 'gpt', auth: auth(), fetchImpl, builtinTools: [{ type: 'web_search' }] });
    const first = await collect(client.streamMessage({ system: 'sys', messages: [{ role: 'user', content: 'los' }], tools: [{ name: 'task_create', description: 'd', schema: { type: 'object' } }] }));
    expect(first.toolCalls).toEqual([{ id: 'call_1', name: 'task_create', args: { title: 'Mond' } }]);
    expect(first.raw).toEqual({ provider: 'responses', id: 'resp_a' });
    const body = fetchImpl.calls[0].body;
    expect(body.instructions).toBe('sys');
    expect(body.tools.map((t) => t.type)).toEqual(['web_search', 'function']);

    fetchImpl.calls.length = 0;
    const next = mockFetch({ openai: [() => responsesStream({ text: 'Erledigt.' })] });
    client.fetchImpl = next;
    const second = await collect(client.streamMessage({
      system: 'sys',
      messages: [{ role: 'user', content: 'los' }, { role: 'assistant', content: first.text, toolCalls: first.toolCalls, raw: first.raw }, { role: 'tool', toolCallId: 'call_1', name: 'task_create', content: 'ok' }],
    }));
    expect(second.text).toBe('Erledigt.');
    expect(next.calls[0].body.previous_response_id).toBe('resp_a');
    expect(next.calls[0].body.input).toEqual([{ type: 'function_call_output', call_id: 'call_1', output: 'ok' }]);
  });

  test('erzeugte Bilder kommen als Dateien zurück, Aktivität wird gemeldet', async () => {
    const fetchImpl = mockFetch({ openai: [() => responsesStream({ text: 'Hier ist die Eule.', images: [btoa('PNGDATA')] })] });
    const client = new OpenAIResponsesClient({ provider: 'ChatGPT', baseUrl: 'https://api.openai.com/v1', model: 'gpt', auth: auth(), fetchImpl });
    const activity = [];
    let res;
    for await (const e of client.streamMessage({ system: 's', messages: [{ role: 'user', content: 'mal was' }] })) {
      if (e.type === 'activity') activity.push(e.text);
      if (e.type === 'done') res = e.response;
    }
    expect(activity).toEqual(['malt ein Bild']);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]).toMatchObject({ filename: 'bild-1.png', mimeType: 'image/png' });
    expect(new TextDecoder().decode(res.files[0].bytes)).toBe('PNGDATA');
  });
});

describe('Erwähnungen', () => {
  test('zitierte Zeilen beim Antworten zählen nicht', () => {
    expect(findMentions('> ChatGPT: Ideen … @Grok, passt das?\n\n@ChatGPT bitte ohne Glitzer')).toEqual(['chatgpt']);
    expect(findMentions('@alle los')).toEqual(['chatgpt', 'grok', 'venice', 'venice2', 'venice3', 'venice4', 'claude']);
  });
});

describe('Grok: Werkzeug-Runde', () => {
  test('nach einem Werkzeug kein instructions zusammen mit previous_response_id (xAI lehnt das ab)', async () => {
    const fetchImpl = mockFetch({
      xai: [
        () => responsesStream({ text: 'Ich schaue nach.', tools: [{ id: 'call_g', name: 'repo_files', args: {} }], id: 'resp_g1' }),
        () => responsesStream({ text: '79 Dateien.' }),
      ],
    });
    const registry = createDefaultRegistry();
    const { client } = registry.create({ provider: 'xai', authType: 'apiKey', model: 'grok-4.7', credentials: memoryStore({}, { xai: 'xai-k' }), fetchImpl });
    const first = await collect(client.streamMessage({ system: 'sys', messages: [{ role: 'user', content: 'repo?' }], tools: [{ name: 'repo_files', description: 'd', schema: { type: 'object', properties: {} } }] }));
    expect(fetchImpl.calls[0].body.instructions).toBe('sys');
    await collect(client.streamMessage({
      system: 'sys',
      messages: [{ role: 'user', content: 'repo?' }, { role: 'assistant', content: first.text, toolCalls: first.toolCalls, raw: first.raw }, { role: 'tool', toolCallId: 'call_g', name: 'repo_files', content: '79 Dateien' }],
    }));
    expect(fetchImpl.calls[1].body.previous_response_id).toBe('resp_g1');
    expect(fetchImpl.calls[1].body.instructions).toBeUndefined();
    // Rolle bleibt erhalten: Anweisungen als Systemnachricht im input
    expect(fetchImpl.calls[1].body.input).toEqual([
      { role: 'system', content: 'sys' },
      { type: 'function_call_output', call_id: 'call_g', output: '79 Dateien' },
    ]);
  });
});
