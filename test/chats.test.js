import { describe, expect, test } from 'bun:test';
import { anthropicStream, makeRoom, mockFetch, responsesStream } from './harness.js';

async function room(script) {
  const fetchImpl = mockFetch(script);
  const t = makeRoom({ fetchImpl });
  const ws = t.connect();
  await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
  for (const [name, value] of Object.entries({ anthropic: 'sk-ant-1', openai: 'sk-2', xai: 'xai-3' })) await t.say(ws, { type: 'credential_set', name, value });
  return { ...t, ws, fetchImpl };
}
const chatMessages = (ws, chatId) => ws.of('message').map((m) => m.message).filter((m) => m.chatId === chatId);

describe('Mehrere Chats', () => {
  test('Start: ein Chat „Trio“ mit allen Mitgliedern', async () => {
    const t = await room({});
    const init = t.ws.of('init')[0];
    expect(init.chats).toEqual([{ id: 1, name: 'Trio', members: ['chatgpt', 'grok', 'venice', 'venice2', 'venice3', 'venice4', 'claude'], created: expect.any(Number), icon: '🦉', projectId: null }]);
    expect(init.projects).toEqual([]);
    expect(init.chatId).toBe(1);
  });

  test('neuer Chat nur mit Grok: nur Grok antwortet, getrennter Verlauf', async () => {
    const t = await room({ xai: [() => responsesStream({ text: 'Nur ich hier.' })] });
    await t.say(t.ws, { type: 'chat_create', name: 'Grok allein', members: ['grok'] });
    const chatId = t.ws.of('chat_created')[0].chatId;
    expect(t.ws.of('chats').at(-1).chats.find((c) => c.id === chatId)).toMatchObject({ name: 'Grok allein', members: ['grok'] });

    await t.say(t.ws, { type: 'send', chatId, text: 'Hallo?' });
    await t.idle();
    expect(chatMessages(t.ws, chatId).map((m) => m.author)).toEqual(['mensch', 'grok']);
    expect(t.fetchImpl.calls.map((c) => c.provider)).toEqual(['xai']);
    // Grok sieht nur diesen Chat und nur sich als KI-Mitglied
    const body = t.fetchImpl.calls[0].body;
    expect(body.instructions).not.toContain('- Claude');
    await t.say(t.ws, { type: 'open_chat', chatId: 1 });
    expect(t.ws.of('history').at(-1)).toMatchObject({ chatId: 1, messages: [] });
    await t.say(t.ws, { type: 'open_chat', chatId });
    expect(t.ws.of('history').at(-1).messages.map((m) => m.text)).toEqual(['Hallo?', 'Nur ich hier.']);
  });

  test('KI aus einem Chat entfernen: Hinweis, @Name wirkt dort nicht mehr', async () => {
    const t = await room({ anthropic: [() => anthropicStream({ text: 'Ich bin da.' })] });
    await t.say(t.ws, { type: 'chat_update', chatId: 1, members: ['chatgpt', 'claude'] });
    expect(chatMessages(t.ws, 1).map((m) => m.text)).toEqual(['👋 Grok ist nicht mehr in diesem Chat.']);
    await t.say(t.ws, { type: 'send', chatId: 1, text: '@Grok @Claude hallo' });
    await t.idle();
    expect(chatMessages(t.ws, 1).filter((m) => m.kind === 'chat').map((m) => m.author)).toEqual(['mensch', 'claude']);
    await t.say(t.ws, { type: 'chat_update', chatId: 1, members: ['chatgpt', 'claude', 'grok'] });
    expect(chatMessages(t.ws, 1).at(-1).text).toBe('➕ Grok ist jetzt in diesem Chat.');
  });

  test('Chat ohne KI gibt einen Hinweis, höchstens 10 Chats, löschen, der letzte bleibt', async () => {
    const t = await room({});
    await t.say(t.ws, { type: 'chat_create', name: 'Leer', members: [] });
    const empty = t.ws.of('chat_created')[0].chatId;
    await t.say(t.ws, { type: 'send', chatId: empty, text: 'jemand da?' });
    expect(chatMessages(t.ws, empty).at(-1).text).toContain('keine KI');
    for (let i = 0; i < 12; i++) await t.say(t.ws, { type: 'chat_create', members: ['claude'] });
    expect(t.ws.of('chats').at(-1).chats).toHaveLength(10);
    expect(t.ws.of('error').at(-1).text).toBe('Höchstens 10 Chats.');
    expect(t.ws.of('chats').at(-1).chats.at(-1).name).toBe('Claude');
    for (const c of t.ws.of('chats').at(-1).chats) await t.say(t.ws, { type: 'chat_delete', chatId: c.id });
    expect(t.ws.of('chats').at(-1).chats).toHaveLength(1);
    expect(t.ws.of('error').at(-1).text).toBe('Der letzte Chat bleibt.');
  });

  test('zwei Chats arbeiten unabhängig: Stopp in einem hält den anderen nicht an', async () => {
    let release;
    const slow = ({ init }) => new Promise((resolve, reject) => {
      release = () => resolve(anthropicStream({ text: 'Fertig in Chat 1.' }));
      init.signal.addEventListener('abort', () => reject(new DOMException('abgebrochen', 'AbortError')));
    });
    const t = await room({ anthropic: [slow], xai: [() => responsesStream({ text: 'Grok in Chat 2.' })] });
    await t.say(t.ws, { type: 'chat_create', name: 'Zwei', members: ['grok'] });
    const two = t.ws.of('chat_created')[0].chatId;
    await t.say(t.ws, { type: 'send', chatId: 1, text: '@Claude langsam' });
    await t.say(t.ws, { type: 'send', chatId: two, text: 'schnell' });
    for (let i = 0; i < 100 && !chatMessages(t.ws, two).some((m) => m.author === 'grok'); i++) await Bun.sleep(5);
    expect(chatMessages(t.ws, two).some((m) => m.author === 'grok')).toBe(true);
    expect(t.room.runFor(1).running).toBe(true);
    await t.say(t.ws, { type: 'stop', chatId: two });
    expect(t.room.runFor(1).running).toBe(true);
    release();
    await t.idle();
    expect(chatMessages(t.ws, 1).find((m) => m.author === 'claude').text).toBe('Fertig in Chat 1.');
  });
});

describe('Reaktionen und Chat-Symbole', () => {
  test('Stern-Reaktion umschalten, KIs sehen sie im Verlauf', async () => {
    const t = await room({ anthropic: [() => anthropicStream({ text: 'Idee A' }), ({ body }) => {
      expect(JSON.stringify(body.messages)).toContain('Idee A (Projektleitung reagiert: ⭐)');
      return anthropicStream({ text: 'Danke!' });
    }] });
    await t.say(t.ws, { type: 'send', chatId: 1, text: '@Claude Idee?' });
    await t.idle();
    const idea = chatMessages(t.ws, 1).find((m) => m.author === 'claude');
    await t.say(t.ws, { type: 'react', messageId: idea.id, emoji: '⭐' });
    expect(t.ws.of('reaction').at(-1)).toMatchObject({ id: idea.id, chatId: 1, reactions: ['⭐'] });
    await t.say(t.ws, { type: 'send', chatId: 1, text: '@Claude weiter' });
    await t.idle();
    await t.say(t.ws, { type: 'react', messageId: idea.id, emoji: '⭐' });
    expect(t.ws.of('reaction').at(-1).reactions).toEqual([]);
    await t.say(t.ws, { type: 'react', messageId: idea.id, emoji: '<script>' });
    expect(t.ws.of('reaction')).toHaveLength(2);
  });

  test('Chat-Symbol: Trio hat die Eule, neue Chats ein eigenes Emoji', async () => {
    const t = await room({});
    expect(t.ws.of('init')[0].chats[0].icon).toBe('🦉');
    await t.say(t.ws, { type: 'chat_create', name: 'Design', icon: '🎨', members: ['chatgpt'] });
    const id = t.ws.of('chat_created')[0].chatId;
    expect(t.ws.of('chats').at(-1).chats.find((c) => c.id === id).icon).toBe('🎨');
    await t.say(t.ws, { type: 'chat_update', chatId: id, icon: '👩‍🚀 extra' });
    expect(t.ws.of('chats').at(-1).chats.find((c) => c.id === id).icon).toBe('👩‍🚀');
  });
});
