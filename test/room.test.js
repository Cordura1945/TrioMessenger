import { describe, expect, test } from 'bun:test';
import { anthropicStream, makeRoom, mockFetch, responsesStream } from './harness.js';

async function loggedIn(script, env = {}) {
  const fetchImpl = mockFetch(script);
  const t = makeRoom({ env, fetchImpl });
  const ws = t.connect();
  await t.say(ws, { type: 'hello' });
  expect(ws.of('auth_required')[0]).toEqual({ type: 'auth_required', setup: true });
  await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
  expect(ws.of('session')).toHaveLength(1);
  expect(ws.of('init')).toHaveLength(1);
  for (const [name, value] of Object.entries({ anthropic: 'sk-ant-1', openai: 'sk-2', xai: 'xai-3' })) {
    await t.say(ws, { type: 'credential_set', name, value });
  }
  return { ...t, ws, fetchImpl };
}

describe('Anmeldung', () => {
  test('ohne Passwort nichts, mit Sitzung direkt rein, falsches Passwort abgelehnt', async () => {
    const t = makeRoom({ fetchImpl: mockFetch({}) });
    const a = t.connect();
    await t.say(a, { type: 'send', text: 'Hallo?' });
    expect(a.of('message')).toHaveLength(0);
    await t.say(a, { type: 'setup', password: 'kurz' });
    expect(a.sent.at(-1).error).toBe('Mindestens 8 Zeichen.');
    await t.say(a, { type: 'setup', password: 'langes-passwort' });
    const token = a.of('session')[0].token;

    const b = t.connect();
    await t.say(b, { type: 'setup', password: 'anderes-passwort' });
    expect(b.sent.at(-1).error).toBe('Es gibt schon ein Passwort.');
    await t.say(b, { type: 'login', password: 'falsch-falsch' });
    expect(b.sent.at(-1).error).toBe('Passwort stimmt nicht.');
    await t.say(b, { type: 'hello', token });
    expect(b.of('init')).toHaveLength(1);
    // Keys tauchen nie im Klartext auf
    await t.say(b, { type: 'credential_set', name: 'openai', value: 'sk-geheim-abcd' });
    expect(JSON.stringify(b.sent)).not.toContain('sk-geheim');
    expect(b.of('settings').at(-1).credentials.openai).toEqual({ set: true, source: 'app', hint: '…abcd' });
  });
});

describe('Gruppenchat', () => {
  test('@Claude leitet, legt Aufgabe für ChatGPT an; ruft ChatGPT Grok, entscheidet Claude', async () => {
    const t = await loggedIn({
      anthropic: [
        () => anthropicStream({ text: 'Mach ich. ', tools: [{ id: 'tu1', name: 'task_create', args: { title: 'Drei Sternenmotive entwerfen', assignee: 'chatgpt' } }] }),
        () => anthropicStream({ text: 'Der Button ist eingeplant. @ChatGPT, deine Motive bitte.' }),
        () => anthropicStream({ text: '[PASS]' }),
      ],
      openai: [() => responsesStream({ text: 'Hier drei Motive: Mond, Komet, Laterne. @Grok, passt das für Kinder?' })],
      xai: [],
    });
    await t.say(t.ws, { type: 'send', text: '@Claude bau einen Sternen-Button' });
    await t.idle();

    const chat = t.ws.of('message').map((m) => m.message).filter((m) => m.kind === 'chat');
    expect(chat.map((m) => m.author)).toEqual(['mensch', 'claude', 'chatgpt']);
    // Die kurze Ansage vor dem Werkzeug steht bei den Schritten, nicht in der Antwort.
    expect(chat[1].text).toBe('Der Button ist eingeplant. @ChatGPT, deine Motive bitte.');
    expect(chat[1].steps).toEqual(['💬 Mach ich.']);
    const events = t.ws.of('message').map((m) => m.message).filter((m) => m.kind === 'event').map((m) => m.text);
    expect(events[0]).toContain('Claude → ChatGPT: #1 Drei Sternenmotive entwerfen');

    // Claude (2 Runden wegen Werkzeug), ChatGPT, dann wieder die Leitung statt direkt Grok
    expect(t.fetchImpl.calls.map((c) => c.provider)).toEqual(['anthropic', 'anthropic', 'openai', 'anthropic']);
    // Zweite Claude-Runde enthält das Werkzeug-Ergebnis
    const second = t.fetchImpl.calls[1].body.messages;
    expect(second.at(-1).content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'tu1' });
    // ChatGPT sieht Claudes Nachricht und die Aufgabe
    const gptBody = t.fetchImpl.calls[2].body;
    expect(gptBody.input[0].content.at(-1).text).toContain('Claude: Der Button ist eingeplant.');
    expect(gptBody.instructions).toContain('#1 [offen] → ChatGPT: Drei Sternenmotive entwerfen');
    // [PASS] → keine Nachricht
    expect(chat.some((m) => m.text.includes('[PASS]'))).toBe(false);
    // Entwürfe wurden gestreamt und am Ende geleert
    expect(t.ws.of('draft').some((d) => d.agent === 'claude' && d.text.length > 0)).toBe(true);
    expect(t.ws.of('draft').filter((d) => d.agent === 'claude').at(-1).text).toBe('');
    expect(t.ws.of('busy').at(-1).busy).toBe(false);
    expect(t.ws.of('tasks').at(-1).tasks[0]).toMatchObject({ id: 1, assignee: 'chatgpt', status: 'offen' });
  });

  test('Einstellung „Alle“: ohne @ antworten alle in der Reihenfolge ChatGPT → Grok → Claude', async () => {
    const t = await loggedIn({
      openai: [() => responsesStream({ text: 'Idee A' })],
      xai: [() => responsesStream({ text: 'Einwand B' })],
      anthropic: [() => anthropicStream({ text: 'Plan C' })],
    });
    await t.say(t.ws, { type: 'settings', settings: { responders: 'alle' } });
    await t.say(t.ws, { type: 'send', text: 'Wie machen wir den Nachtmodus?' });
    await t.idle();
    const authors = t.ws.of('message').map((m) => m.message).filter((m) => m.kind === 'chat').map((m) => m.author);
    expect(authors).toEqual(['mensch', 'chatgpt', 'grok', 'claude']);
  });

  test('Rundenlimit stoppt Ping-Pong', async () => {
    const pingPong = () => anthropicStream({ text: '@ChatGPT du bist dran' });
    const pongPing = () => responsesStream({ text: '@Claude nein, du' });
    const t = await loggedIn({ anthropic: Array(10).fill(pingPong), openai: Array(10).fill(pongPing) });
    await t.say(t.ws, { type: 'settings', settings: { maxTurns: 3 } });
    await t.say(t.ws, { type: 'send', text: '@Claude los' });
    await t.idle();
    const msgs = t.ws.of('message').map((m) => m.message);
    expect(msgs.filter((m) => m.kind === 'chat' && m.author !== 'mensch')).toHaveLength(3);
    expect(msgs.at(-1).text).toContain('3 KI-Antworten am Stück');
  });

  test('fehlender Key → Hinweis statt Absturz; API-Fehler wird angezeigt', async () => {
    const fetchImpl = mockFetch({
      anthropic: [() => new Response(JSON.stringify({ error: { message: 'invalid x-api-key' } }), { status: 401 })],
    });
    const t = makeRoom({ fetchImpl });
    const ws = t.connect();
    await t.say(ws, { type: 'setup', password: 'langes-passwort' });
    await t.say(ws, { type: 'credential_set', name: 'anthropic', value: 'sk-ant-falsch' });
    await t.say(ws, { type: 'send', text: '@Claude @Grok hallo' });
    await t.idle();
    const texts = ws.of('message').map((m) => m.message);
    expect(texts.find((m) => m.kind === 'error').text).toContain('Claude: HTTP 401 – invalid x-api-key');
    expect(texts.find((m) => m.text.includes('Grok hat noch keinen Zugang'))).toBeTruthy();
  });

  test('Stopp bricht eine laufende Antwort ab', async () => {
    const slow = ({ init }) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('abgebrochen', 'AbortError')));
      });
    const t = await loggedIn({ anthropic: [slow] });
    await t.say(t.ws, { type: 'send', text: '@Claude erzähl was Langes' });
    await Bun.sleep(20);
    expect(t.room.running).toBe(true);
    await t.say(t.ws, { type: 'stop' });
    await t.idle();
    expect(t.room.running).toBe(false);
    const msgs = t.ws.of('message').map((m) => m.message);
    expect(msgs.at(-1).text).toBe('⏹ Gestoppt.');
    expect(msgs.some((m) => m.kind === 'error')).toBe(false);
  });

  test('Einstellungen: Grok auf Abo umstellen ohne Anmeldung → klarer Hinweis', async () => {
    const t = await loggedIn({});
    await t.say(t.ws, { type: 'settings', settings: { agents: { grok: { authType: 'session' } } } });
    const payload = t.ws.of('settings').at(-1);
    expect(payload.settings.agents.grok.authType).toBe('session');
    expect(payload.agents.grok.ready).toBe(false);
    expect(payload.agents.grok.authStatus).toBe('Grok-Abo: nicht angemeldet');
    await t.say(t.ws, { type: 'send', text: '@Grok hallo' });
    await t.idle();
    expect(t.ws.of('message').map((m) => m.message).some((m) => m.text.includes('Grok hat noch keinen Zugang'))).toBe(true);
    expect(t.fetchImpl.calls).toHaveLength(0);
  });
});
