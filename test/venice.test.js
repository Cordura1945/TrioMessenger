import { describe, expect, test } from 'bun:test';
import { makeRoom, mockFetch, openaiStream } from './harness.js';

const { preferredModel } = await import('../src/room.js');

describe('Venice', () => {
  test('Claude über Venice: Key speichern, passendes Modell, Anfrage an api.venice.ai', async () => {
    const models = { data: [{ id: 'llama-3.3-70b' }, { id: 'claude-sonnet-5' }, { id: 'claude-opus-5' }, { id: 'claude-opus-4-6' }, { id: 'gpt-6.2' }] };
    const fetchImpl = mockFetch({
      'api.venice.ai': [() => Response.json(models), () => Response.json(models), () => openaiStream({ text: 'Hallo über Venice!' })],
    });
    const t = makeRoom({ fetchImpl });
    const ws = t.connect();
    await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
    await t.say(ws, { type: 'settings', settings: { agents: { claude: { authType: 'venice' } } } });
    await t.say(ws, { type: 'credential_set', name: 'venice', value: 'venice-key-1234' });
    const payload = ws.of('settings').at(-1);
    expect(payload.settings.agents.claude).toMatchObject({ authType: 'venice', model: 'claude-opus-5' });
    expect(payload.agents.claude.authStatus).toBe('Venice-Key (…1234)');
    expect(JSON.stringify(ws.sent)).not.toContain('venice-key-1234');

    await t.say(ws, { type: 'send', text: '@Claude hallo' });
    await t.idle();
    const reply = ws.of('message').map((m) => m.message).find((m) => m.author === 'claude');
    expect(reply.text).toBe('Hallo über Venice!');
    const call = fetchImpl.calls.at(-1);
    expect(call.url).toBe('https://api.venice.ai/api/v1/chat/completions');
    expect(call.headers.authorization).toBe('Bearer venice-key-1234');
    expect(call.body.model).toBe('claude-opus-5');
  });

  test('Modellwahl je Mitglied', () => {
    const list = ['llama-3.3-70b', 'claude-sonnet-5', 'claude-opus-4-6', 'claude-opus-5', 'openai-gpt-5.4', 'openai-gpt-6.2', 'grok-4.7', 'grok-3'];
    expect(preferredModel('claude', list)).toBe('claude-opus-5');
    expect(preferredModel('chatgpt', list)).toBe('openai-gpt-6.2');
    expect(preferredModel('grok', list)).toBe('grok-4.7');
    expect(preferredModel('grok', ['llama'])).toBe('llama');
  });

  test('Venice als eigenes Mitglied: Modell aus dem Katalog, Name im Chat, @Name funktioniert', async () => {
    const catalog = {
      data: [
        { id: 'llama-3.2-3b', model_spec: { name: 'Llama 3.2 3B', traits: ['fastest'], capabilities: { supportsFunctionCalling: false } } },
        { id: 'zai-org-glm-5-1', model_spec: { name: 'GLM 5.1', traits: ['default'], privacy: 'private', capabilities: { supportsFunctionCalling: true } } },
      ],
    };
    const fetchImpl = mockFetch({
      'api.venice.ai': [
        () => Response.json(catalog),
        () => openaiStream({ text: 'Hier spricht GLM.' }),
        () => openaiStream({ text: 'Klein und schnell.' }),
      ],
    });
    const t = makeRoom({ fetchImpl });
    const ws = t.connect();
    await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
    await t.say(ws, { type: 'credential_set', name: 'venice', value: 'vk-1' });
    await t.say(ws, { type: 'settings', settings: { agents: { venice: { enabled: true } } } });
    let s = ws.of('settings').at(-1);
    expect(s.settings.agents.venice).toMatchObject({ enabled: true, model: 'zai-org-glm-5-1', name: 'GLM 5.1', functions: true });
    expect(s.agents.venice.name).toBe('GLM 5.1');
    expect(s.agents.venice.ready).toBe(true);

    await t.say(ws, { type: 'send', text: '@GLM wer bist du?' });
    await t.idle();
    const reply = ws.of('message').map((m) => m.message).find((m) => m.author === 'venice');
    expect(reply.text).toBe('Hier spricht GLM.');
    const call = fetchImpl.calls.at(-1);
    expect(call.url).toBe('https://api.venice.ai/api/v1/chat/completions');
    expect(call.body.model).toBe('zai-org-glm-5-1');
    expect(call.body.messages[0].content).toContain('Du bist GLM 5.1');
    expect(call.body.tools.length).toBeGreaterThan(0);

    expect(call.body.venice_parameters).toMatchObject({ include_venice_system_prompt: false, enable_web_search: 'auto' });

    // Modell ohne Function Calling: Name wechselt, Werkzeuge stehen als Anleitung im Prompt
    await t.say(ws, { type: 'settings', settings: { agents: { venice: { model: 'llama-3.2-3b' } } } });
    s = ws.of('settings').at(-1);
    expect(s.settings.agents.venice).toMatchObject({ model: 'llama-3.2-3b', name: 'Llama 3.2 3B', functions: false });
    await t.say(ws, { type: 'send', text: '@Llama kurz bitte' });
    await t.idle();
    const body = fetchImpl.calls.at(-1).body;
    expect(body.tools).toBeUndefined();
    expect(body.messages[0].content).toContain('<werkzeug name="NAME">');
    expect(body.messages[0].content).toContain('task_create');
  });

  test('angelernte Werkzeuge: Block wird ausgeführt, taucht nicht im Chat auf', async () => {
    const catalog = { data: [{ id: 'llama-3.2-3b', model_spec: { name: 'Llama 3.2 3B', traits: ['default'], capabilities: { supportsFunctionCalling: false } } }] };
    const fetchImpl = mockFetch({
      'api.venice.ai': [
        () => Response.json(catalog),
        () => openaiStream({ text: 'Mach ich.\n<werkzeug name="task_create">{"title": "Sterne zeichnen", "assignee": "mensch"}</werkzeug>' }),
        ({ body }) => {
          expect(body.messages.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('Ergebnis von task_create: Aufgabe #1 angelegt.') });
          expect(body.messages.at(-2).content).toContain('<werkzeug name="task_create">');
          return openaiStream({ text: 'Aufgabe #1 steht.' });
        },
      ],
    });
    const t = makeRoom({ fetchImpl });
    const ws = t.connect();
    await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
    await t.say(ws, { type: 'credential_set', name: 'venice', value: 'vk-1' });
    await t.say(ws, { type: 'settings', settings: { agents: { venice: { enabled: true } } } });
    await t.say(ws, { type: 'send', text: '@Llama leg eine Aufgabe an' });
    await t.idle();
    expect(ws.of('tasks').at(-1).tasks[0]).toMatchObject({ title: 'Sterne zeichnen', assignee: 'mensch', createdBy: 'venice' });
    const reply = ws.of('message').map((m) => m.message).find((m) => m.author === 'venice');
    expect(reply).toMatchObject({ text: 'Aufgabe #1 steht.', steps: ['💬 Mach ich.'] });
    expect(JSON.stringify(ws.of('draft'))).not.toContain('werkzeug');
  });

  test('mehrere Venice-Modelle in einem Chat, eigene Namen und @-Namen, Bild erzeugen', async () => {
    const catalog = {
      data: [
        { id: 'zai-org-glm-5-1', model_spec: { name: 'GLM 5.1', traits: ['default'], capabilities: { supportsFunctionCalling: true } } },
        { id: 'claude-opus-4-5', model_spec: { name: 'Claude Opus 4.5', capabilities: { supportsFunctionCalling: true, supportsVision: true } } },
        { id: 'deepseek-v3.2', model_spec: { name: 'DeepSeek V3.2', capabilities: { supportsFunctionCalling: true } } },
      ],
    };
    const png = btoa('PNGDATA');
    const fetchImpl = mockFetch({
      'api.venice.ai': [
        () => Response.json(catalog),
        () => openaiStream({ tools: [{ id: 'c1', name: 'bild_erzeugen', args: { prompt: 'a sleepy owl under the stars' } }] }),
        ({ url }) => {
          expect(url).toBe('https://api.venice.ai/api/v1/models?type=image');
          return Response.json({ data: [{ id: 'hidream', model_spec: { traits: [] } }, { id: 'venice-sd35', model_spec: { traits: ['default'] } }] });
        },
        ({ url, body }) => {
          expect(url).toBe('https://api.venice.ai/api/v1/image/generate');
          expect(body).toMatchObject({ model: 'venice-sd35', prompt: 'a sleepy owl under the stars', safe_mode: true });
          return Response.json({ images: [png] });
        },
        () => openaiStream({ text: 'Hier ist die Eule.' }),
      ],
    });
    const t = makeRoom({ fetchImpl });
    const ws = t.connect();
    await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
    await t.say(ws, { type: 'credential_set', name: 'venice', value: 'vk-1' });
    await t.say(ws, { type: 'settings', settings: { approvals: { paid: 'auto' } } });
    await t.say(ws, { type: 'settings', chatId: 1, settings: { agents: { venice: { enabled: true, model: 'claude-opus-4-5' } } } });
    await t.say(ws, { type: 'settings', chatId: 1, settings: { agents: { venice2: { enabled: true } } } });
    const s = ws.of('settings').at(-1);
    expect(s.settings.agents.venice).toMatchObject({ name: 'Claude Opus 4.5', vision: true });
    expect(s.settings.agents.venice2).toMatchObject({ name: 'GLM 5.1', model: 'zai-org-glm-5-1' });
    expect(s.agents.venice.mention).toBe('ClaudeOpus');
    expect(s.agents.venice2.mention).toBe('GLM');

    await t.say(ws, { type: 'send', chatId: 1, text: '@GLM mal eine Eule' });
    await t.idle();
    const reply = ws.of('message').map((m) => m.message).find((m) => m.author === 'venice2');
    expect(reply.text).toBe('Hier ist die Eule.');
    expect(reply.files).toHaveLength(1);
    expect(reply.files[0]).toMatchObject({ mime: 'image/png', size: 7 });
    const ask = fetchImpl.calls.find((c) => c.url.endsWith('/chat/completions')).body;
    expect(ask.tools.map((x) => x.function.name)).toContain('bild_erzeugen');
    expect(ask.messages[0].content).toContain('@ClaudeOpus');
  });
});
