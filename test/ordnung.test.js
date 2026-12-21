// Leitung, Schreibrechte und Kontext: wer antwortet, wer darf was, was sieht jede KI?
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { anthropicStream, makeRoom, mockFetch, openaiStream, responsesStream } from './harness.js';

const png = new Uint8Array(readFileSync(new URL('../src/assets/icon-180.png', import.meta.url)));
const b64 = (text) => Buffer.from(text).toString('base64');
const missing = () => Response.json({ message: 'Not Found' }, { status: 404 });

/** GitHub mit dev-Branch und AGENTS.md. */
const github = ({ url }) => {
  if (url.includes('/contents/AGENTS.md')) return Response.json({ encoding: 'base64', content: b64('Regel eins: kleine Schritte.') });
  if (url.endsWith('/git/ref/heads/dev')) return Response.json({ object: { sha: 'dev1' } });
  return missing();
};

async function start(script, { keys = ['anthropic', 'openai', 'xai'], settings } = {}) {
  const fetchImpl = mockFetch(script);
  const t = makeRoom({ fetchImpl });
  const ws = t.connect();
  await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
  if (settings) await t.say(ws, { type: 'settings', settings });
  for (const name of keys) await t.say(ws, { type: 'credential_set', name, value: `key-${name}` });
  if (keys.includes('github')) await t.say(ws, { type: 'chat_update', chatId: 1, project: { name: 'Trio', repo: 'Cordura1945/TrioMessenger' } });
  const ask = async (text, extra = {}) => {
    await t.say(ws, { type: 'send', text, ...extra });
    await t.idle();
  };
  const messages = () => ws.of('message').map((m) => m.message);
  const authors = () => messages().filter((m) => m.kind === 'chat').map((m) => m.author);
  return { ...t, ws, fetchImpl, ask, messages, authors };
}

describe('Leitung', () => {
  test('ohne @ antwortet nur die Leitung; ist sie aus, das nächste aktive Mitglied', async () => {
    const t = await start({ anthropic: () => anthropicStream({ text: 'Plan' }), openai: () => responsesStream({ text: 'Ich übernehme' }) });
    await t.ask('Was nun?');
    expect(t.authors()).toEqual(['mensch', 'claude']);
    await t.say(t.ws, { type: 'settings', settings: { agents: { claude: { enabled: false } } } });
    await t.ask('Und jetzt?');
    expect(t.authors().slice(2)).toEqual(['mensch', 'chatgpt']);
  });

  test('ausgeschaltete KI angesprochen: Hinweis, niemand springt ein', async () => {
    const t = await start({ openai: () => responsesStream({ text: 'Ich mach das' }) }, { settings: { agents: { claude: { enabled: false } } } });
    await t.ask('@Claude ändere den Knopf');
    expect(t.authors()).toEqual(['mensch']);
    expect(t.messages().at(-1).text).toContain('Claude ist ausgeschaltet');
    expect(t.fetchImpl.calls).toHaveLength(0);
    // @alle nennt ausgeschaltete Mitglieder nicht einzeln
    await t.ask('@alle Hallo');
    expect(t.messages().filter((m) => m.text.includes('ausgeschaltet'))).toHaveLength(1);
  });
});

describe('Schreibrechte', () => {
  const toolNames = (body) => (body.tools || []).map((x) => x.name || x.type);

  test('nur Claude bekommt das Schreibwerkzeug; ein geratener Aufruf von Grok bewirkt nichts', async () => {
    const t = await start(
      {
        github,
        anthropic: () => anthropicStream({ text: 'ok' }),
        xai: [
          () => responsesStream({ tools: [{ id: 'g1', name: 'repo_propose_change', args: { branch: 'grok/x', title: 'x', files: [{ path: 'a.js', content: 'kaputt' }] } }] }),
          () => responsesStream({ text: 'Verstanden.' }),
        ],
      },
      { keys: ['anthropic', 'xai', 'github'], settings: { approvals: { github: 'auto' } } },
    );
    await t.ask('@Claude @Grok hallo');
    const body = (provider) => t.fetchImpl.calls.filter((c) => c.provider === provider).map((c) => c.body);
    expect(toolNames(body('anthropic')[0])).toContain('repo_propose_change');
    expect(toolNames(body('xai')[0])).not.toContain('repo_propose_change');
    expect(toolNames(body('xai')[0])).toContain('repo_search');
    expect(body('xai')[0].instructions).toContain('Du änderst keinen Code. Das darf nur Claude.');
    expect(body('xai')[1].input.find((i) => i.type === 'function_call_output').output).toContain('nicht verfügbar');
    expect(t.fetchImpl.calls.filter((c) => c.provider === 'github' && c.method !== 'GET')).toHaveLength(0);
  });

  test('das Recht lässt sich in den Einstellungen vergeben', async () => {
    const t = await start({ github, openai: () => responsesStream({ text: 'ok' }) }, { keys: ['openai', 'github'], settings: { agents: { chatgpt: { canWrite: true } } } });
    await t.ask('@ChatGPT hallo');
    expect(toolNames(t.fetchImpl.calls.find((c) => c.provider === 'openai').body)).toContain('repo_propose_change');
  });

  test('am Längenlimit abgeschnittene Aufrufe werden nicht ausgeführt', async () => {
    const cut = () => new Response('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'task_create', arguments: '{"title":"Halb","assignee":"mensch"}' } }] }, finish_reason: 'length' }] }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    const replies = [cut, () => openaiStream({ text: 'Kleiner.' })];
    const t = await start({ 'api.venice.ai': (r) => (r.url.endsWith('/models') ? Response.json({ data: [] }) : replies.shift()(r)) }, { keys: ['venice'], settings: { agents: { claude: { authType: 'venice', model: 'claude-sonnet-5-5' } } } });
    await t.ask('@Claude los');
    expect(t.ws.of('tasks')).toHaveLength(0);
    expect(t.fetchImpl.calls.at(-1).body.messages.at(-1).content).toContain('Längenlimit');
  });
});

describe('Bilder', () => {
  const catalog = { data: [
    { id: 'claude-sonnet-5-5', model_spec: { name: 'Claude', capabilities: { supportsVision: true, supportsFunctionCalling: true } } },
    { id: 'blind-1', model_spec: { name: 'Blind', capabilities: { supportsVision: false, supportsFunctionCalling: true } } },
  ] };
  const venice = (...replies) => ({ 'api.venice.ai': (r) => (r.url.endsWith('/models') ? Response.json(catalog) : replies.shift()()) });
  const viaVenice = (model) => ({ keys: ['venice'], settings: { agents: { claude: { authType: 'venice', model } } } });
  const images = (call) => JSON.stringify(call.body.messages).match(/data:image\/png;base64/g)?.length || 0;

  test('Claude über Venice sieht ein neues Bild und öffnet ein altes mit file_open', async () => {
    const t = await start(venice(() => openaiStream({ text: 'Eine Eule.' }), () => openaiStream({ tools: [{ id: 'f1', name: 'file_open', args: { name: 'eule.png' } }] }), () => openaiStream({ text: 'Immer noch eine Eule.' })), viaVenice('claude-sonnet-5-5'));
    const file = await t.room.files.save({ name: 'eule.png', mime: 'image/png', bytes: png, createdBy: 'mensch' });
    await t.ask('@Claude was ist das?', { files: [file.id] });
    await t.ask('@Claude schau noch mal');
    const chats = t.fetchImpl.calls.filter((c) => c.url.endsWith('/chat/completions'));
    expect(chats.map(images)).toEqual([1, 0, 1]);
    expect(t.authors()).toEqual(['mensch', 'claude', 'mensch', 'claude']);
  });

  test('ein Modell ohne Bilder sagt es und nennt, wer sehen kann', async () => {
    const t = await start({ ...venice(() => openaiStream({ text: 'Ich sehe es nicht.' })) }, viaVenice('blind-1'));
    const file = await t.room.files.save({ name: 'eule.png', mime: 'image/png', bytes: png, createdBy: 'mensch' });
    await t.ask('@Claude was ist das?', { files: [file.id] });
    const call = t.fetchImpl.calls.at(-1);
    expect(images(call)).toBe(0);
    expect(JSON.stringify(call.body.messages)).toContain('sieht keine Bilder. Das können: @ChatGPT, @Grok.');
  });

  test('file_open bei Claude (API) und Grok: Bild kommt mit dem Werkzeug-Ergebnis', async () => {
    const open = { id: 'f1', name: 'file_open', args: { name: 'eule.png' } };
    const t = await start({
      anthropic: [() => anthropicStream({ text: 'Moment.' }), () => anthropicStream({ tools: [open] }), () => anthropicStream({ text: 'Eule.' })],
      xai: [() => responsesStream({ text: 'Moment.' }), () => responsesStream({ tools: [open] }), () => responsesStream({ text: 'Eule.' })],
    });
    const file = await t.room.files.save({ name: 'eule.png', mime: 'image/png', bytes: png, createdBy: 'mensch' });
    await t.ask('@Claude @Grok hier', { files: [file.id] });
    await t.ask('@Claude @Grok noch mal ansehen');
    const last = (provider) => t.fetchImpl.calls.filter((c) => c.provider === provider).at(-1).body;
    expect(last('anthropic').messages.at(-1).content.map((b) => b.type)).toEqual(['tool_result', 'image', 'text']);
    const input = last('xai').input;
    expect(input.map((i) => i.type || i.role)).toEqual(['system', 'function_call_output', 'user'].map((x) => (x === 'system' ? input[0].role : x)));
    expect(input.at(-1).content[0].type).toBe('input_image');
  });
});

describe('Kontext', () => {
  test('AGENTS.md und Arbeitsstand stehen in den Anweisungen; die Vorschau zeigt genau das Gesendete', async () => {
    const t = await start({ github, anthropic: () => anthropicStream({ text: 'ok' }) }, { keys: ['anthropic', 'github'] });
    await t.ask('@Claude hallo');
    await t.say(t.ws, { type: 'context_preview', agent: 'claude' });
    const system = t.fetchImpl.calls.find((c) => c.provider === 'anthropic').body.system;
    expect(system).toContain('Regel eins: kleine Schritte.');
    expect(system).toContain('Arbeitsstand dev');
    const preview = t.ws.of('context_preview')[0];
    expect(preview.system).toBe(system);
    expect(preview).toMatchObject({ agent: 'claude', active: true, canWrite: true, sees: true });
    expect(JSON.stringify(preview)).not.toContain('key-github');
    // gemerkt, nicht bei jeder Antwort neu geladen
    expect(t.fetchImpl.calls.filter((c) => c.url.includes('AGENTS.md'))).toHaveLength(1);
  });

  test('Aufgaben gehören zu ihrem Chat', async () => {
    const t = await start({ anthropic: [() => anthropicStream({ tools: [{ id: 'u', name: 'task_update', args: { id: 1, status: 'erledigt' } }] }), () => anthropicStream({ text: 'ok' })] });
    await t.say(t.ws, { type: 'task_create', title: 'Nur im ersten Chat', assignee: 'mensch', chatId: 1 });
    await t.say(t.ws, { type: 'chat_create', name: 'Zweiter', members: ['claude'] });
    await t.ask('hallo', { chatId: 2 });
    expect(t.fetchImpl.calls[0].body.system).not.toContain('Nur im ersten Chat');
    expect(t.fetchImpl.calls[1].body.messages.at(-1).content[0].content).toContain('gibt es in diesem Chat nicht');
    expect(t.ws.of('tasks').at(-1).tasks[0]).toMatchObject({ chatId: 1, status: 'offen' });
    await t.say(t.ws, { type: 'chat_delete', chatId: 1 });
    expect(t.ws.of('tasks').at(-1).tasks).toHaveLength(0);
  });

  test('zu lange Texte werden mit Hinweis abgelehnt, nie gekürzt', async () => {
    const t = await start({});
    const project = 'p'.repeat(15_000);
    await t.say(t.ws, { type: 'settings', settings: { agents: { grok: { role: 'r'.repeat(3_000) } } } });
    await t.say(t.ws, { type: 'project_create', project: { name: 'P', description: project } });
    expect(t.ws.of('projects').at(-1).projects[0].description).toBe(project);
    expect(t.ws.of('settings').at(-1).settings.agents.grok.role).toHaveLength(3_000);
    await t.say(t.ws, { type: 'project_update', id: 1, project: { description: 'p'.repeat(20_001) } });
    expect(t.ws.of('error').at(-1).text).toContain('20.001 von höchstens 20.000');
    expect(t.room.projects.get(1).description).toBe(project);
    await t.ask('x'.repeat(32_001));
    expect(t.ws.of('error').at(-1).text).toContain('Die Nachricht ist zu lang');
    expect(t.authors()).toEqual([]);
  });

  test('bestehende Räume werden einmal umgestellt, eigene Texte bleiben', async () => {
    const t = await start({});
    const { room } = t;
    await t.say(t.ws, { type: 'chat_create', name: 'Zweiter', members: ['claude'] });
    await t.say(t.ws, { type: 'task_create', title: 'Alt', assignee: 'mensch', chatId: 2 });
    room.sql.exec('UPDATE tasks SET chat_id = 1');
    const old = { ...room.settings(), responders: 'alle' };
    old.agents.chatgpt.role = 'Kreative Ideen, Vorlagen, kindgerechte Texte und verspielte Gestaltung.';
    old.agents.grok.role = 'Meine eigene Rolle';
    delete old.agents.claude.canWrite;
    room.setKey('main', old);
    room.setKey('migration:ordnung', null);
    const again = new room.constructor(room.ctx, {});
    expect(again.settings()).toMatchObject({ responders: 'claude', agents: { grok: { role: 'Meine eigene Rolle', canWrite: false }, claude: { canWrite: true } } });
    expect(again.settings().agents.chatgpt.role).toContain('Gestaltung der Oberfläche');
    expect(again.listTasks()[0].chatId).toBe(2);
    again.saveSettings({ responders: 'alle' });
    expect(new room.constructor(room.ctx, {}).settings().responders).toBe('alle');
  });
});
