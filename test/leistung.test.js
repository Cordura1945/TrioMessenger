// Zusammenarbeit, Denkschritte, Gedächtnis und neue Werkzeuge.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { makeRoom, mockFetch, openaiStream, responsesStream } from './harness.js';
import { explainError, ApiError } from '../src/ai/http.js';
import { nearestEffort, stripThinking } from '../src/ai/venice.js';
import { readOffice } from '../src/office.js';
import { buildTranscript } from '../src/prompt.js';
import { MIGRATIONS } from '../src/settings.js';
import { followUps, openingTurns, pickReviewer, takeBatch } from '../src/team.js';
import { cleanUrl, htmlToText, urlsIn } from '../src/tools/web.js';

const OFFICE = Object.fromEntries(['docx', 'xlsx', 'pptx'].map((ext) => [ext, new Uint8Array(readFileSync(new URL(`./fixtures/a.${ext}`, import.meta.url)))]));
const sse = (chunks) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
const caps = { supportsVision: true, supportsFunctionCalling: true, supportsReasoningEffort: true, reasoningEffortOptions: ['low', 'medium', 'high'] };
const catalog = { data: [{ id: 'm1', model_spec: { name: 'M1', maxCompletionTokens: 9000, pricing: { input: { usd: 3 }, output: { usd: 15 }, cache_input: { usd: 0.3 } }, capabilities: caps } }] };

/** Raum, in dem alle drei über Venice laufen. reply(name, body) liefert die Antwort. */
async function team(reply, { settings = {}, github } = {}) {
  const seen = [];
  const fetchImpl = mockFetch({
    github,
    'api.venice.ai': (r) => {
      if (r.url.endsWith('/models')) return Response.json(catalog);
      const name = r.body.messages[0].content.match(/Du bist (\S+) in/)[1];
      seen.push({ name, body: r.body, prompt: String(r.body.messages[1].content) });
      return reply(name, r.body, seen.filter((s) => s.name === name).length);
    },
  });
  const t = makeRoom({ fetchImpl });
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

describe('Ablauf (team.js)', () => {
  const members = ['chatgpt', 'grok', 'claude'];
  test('mehrere gefragt: unabhängig und gleichzeitig, dann das Fazit der Leitung', () => {
    const queue = openingTurns(members, 'claude');
    expect(takeBatch(queue).map((t) => t.id)).toEqual(['chatgpt', 'grok']);
    expect(takeBatch(queue)).toEqual([{ id: 'claude', why: 'conclude' }]);
    expect(openingTurns(['chatgpt', 'grok'], 'claude').map((t) => t.why)).toEqual(['opinion', 'opinion']);
    expect(openingTurns(['grok'], 'claude')).toEqual([{ id: 'grok', why: 'user' }]);
  });
  test('die Leitung gibt ab und schließt immer selbst ab', () => {
    const queue = [];
    followUps(queue, { id: 'claude', why: 'user' }, { wanted: ['grok', 'chatgpt', 'venice'], members, lead: 'claude' });
    expect(queue).toEqual([{ id: 'grok', why: 'delegated', from: 'claude' }, { id: 'chatgpt', why: 'delegated', from: 'claude' }, { id: 'claude', why: 'return' }]);
    takeBatch(queue);
    followUps(queue, { id: 'grok', why: 'delegated' }, { wanted: ['chatgpt', 'claude'], members, lead: 'claude' });
    expect(queue).toEqual([{ id: 'claude', why: 'return' }]);
  });
  test('neuer Pull Request: erst Prüfung, dann Nacharbeit', () => {
    const queue = [];
    followUps(queue, { id: 'claude', why: 'user' }, { wanted: [], members, lead: 'claude', pr: 7, reviewer: 'chatgpt' });
    expect(queue).toEqual([{ id: 'chatgpt', why: 'review', from: 'claude', pr: 7 }, { id: 'claude', why: 'fix', from: 'chatgpt', pr: 7 }]);
    const settings = { agents: { chatgpt: { canWrite: true }, grok: { canWrite: false }, claude: { canWrite: true } } };
    expect(pickReviewer('claude', members, settings)).toBe('grok');
    expect(pickReviewer('claude', ['claude'], settings)).toBe(null);
  });
});

describe('Im Chat', () => {
  test('@alle: ChatGPT und Grok arbeiten gleichzeitig, ohne einander zu sehen; Claude fasst zusammen', async () => {
    let open = 0;
    let most = 0;
    const t = await team(async (name) => {
      most = Math.max(most, ++open);
      await Bun.sleep(name === 'Grok' ? 5 : 25);
      open--;
      return openaiStream({ text: `Meinung von ${name}` });
    });
    await t.ask('@alle Knopf links oder rechts?');
    expect(most).toBe(2);
    expect(t.chat().map((m) => m.author)).toEqual(['mensch', 'grok', 'chatgpt', 'claude']);
    const [a, b, c] = t.seen;
    expect(a.prompt + b.prompt).not.toContain('Meinung von');
    expect(a.prompt).toContain('unabhängige Einschätzung');
    expect(c.prompt).toContain('Meinung von Grok');
    expect(c.prompt).toContain('eine klare Empfehlung');
    expect(t.ws.of('typing').some((m) => m.agents.length === 2)).toBe(true);
    expect(t.ws.of('typing').at(-1).agents).toEqual([]);
  });

  test('fällt eine KI aus, arbeiten die anderen weiter und Florian versteht warum', async () => {
    const t = await team((name) => (name === 'Grok' ? Response.json({ error: 'Insufficient balance' }, { status: 402 }) : openaiStream({ text: `ok ${name}` })));
    await t.ask('@alle los');
    expect(t.chat().map((m) => m.author)).toEqual(['mensch', 'chatgpt', 'claude']);
    expect(t.events().find((e) => e.includes('Guthaben'))).toContain('Grok (Venice)');
  });

  test('Stopp beendet alle gleichzeitig arbeitenden KIs', async () => {
    const t = await team(() => openaiStream({ text: 'viel Text '.repeat(200), delayMs: 5 }));
    await t.say(t.ws, { type: 'send', text: '@alle los' });
    await Bun.sleep(40);
    await t.say(t.ws, { type: 'stop' });
    await t.idle();
    expect(t.room.running).toBe(false);
    expect(t.chat()).toHaveLength(1);
    expect(t.events().at(-1)).toBe('⏹ Gestoppt.');
  });

  test('Pull Request: zweite KI prüft einmal, Claude arbeitet nach und berichtet', async () => {
    const files = { 'a.js': 'alt' };
    const github = ({ url, init }) => {
      const path = url.replace('https://api.github.com/repos/Cordura1945/TrioMessenger', '');
      if (init.method && init.method !== 'GET') return Response.json(path === '/pulls' ? { number: 9, title: 'x', html_url: 'https://pr/9' } : { sha: 's' });
      if (path === '/git/ref/heads/dev') return Response.json({ object: { sha: 'd' } });
      if (path.startsWith('/git/commits/')) return Response.json({ tree: { sha: 't' } });
      if (path.startsWith('/git/trees/')) return Response.json({ tree: Object.keys(files).map((p) => ({ path: p, type: 'blob', sha: p, size: 3, mode: '100644' })) });
      if (path.startsWith('/git/blobs/')) return Response.json({ content: btoa(files['a.js']) });
      if (path.startsWith('/pulls?')) return Response.json([]);
      return Response.json({ message: 'Not Found' }, { status: 404 });
    };
    const change = (id) => ({ id, name: 'repo_propose_change', args: { branch: 'claude/x', title: 'x', files: [{ path: 'a.js', edits: [{ old_text: 'alt', new_text: 'neu' }] }] } });
    const script = {
      Claude: [() => openaiStream({ text: 'Ich ändere das.', tools: [change('c1')] }), () => openaiStream({ text: 'PR steht.' }), () => openaiStream({ tools: [change('c2')] }), () => openaiStream({ text: 'Fertig, bitte mergen.' })],
      ChatGPT: [() => openaiStream({ text: 'a.js Zeile 1: Tippfehler' })],
    };
    const t = await team((name) => script[name].shift()(), { github, settings: { approvals: { github: 'auto' } } });
    await t.ask('@Claude ändere a.js');
    expect(t.chat().map((m) => `${m.author}: ${m.text}`).slice(1)).toEqual(['claude: PR steht.', 'chatgpt: a.js Zeile 1: Tippfehler', 'claude: Fertig, bitte mergen.']);
    expect(t.seen.find((s) => s.name === 'ChatGPT').prompt).toContain('Prüf Pull Request #9 von Claude');
    expect(t.seen.at(-1).prompt).toContain('ChatGPT hat deinen Pull Request #9 geprüft');
  });

  test('Arbeitsschritte stehen an der Antwort, nicht als Meldungen im Chat', async () => {
    const t = await team((_, __, n) => (n === 1 ? openaiStream({ text: 'Ich schaue kurz nach.', tools: [{ id: 's', name: 'chat_search', args: { query: 'Mond' } }] }) : openaiStream({ text: 'Der Mond ist gelb.' })));
    await t.ask('Welche Farbe hat der Mond?');
    expect(t.chat().at(-1)).toMatchObject({ text: 'Der Mond ist gelb.', steps: ['💬 Ich schaue kurz nach.', 'sucht im Verlauf: Mond'] });
    expect(t.events()).toEqual([]);
    expect(t.room.recentMessages(1)[0].steps).toHaveLength(2);
  });
});

describe('Modelle voll nutzen (Venice)', () => {
  test('Denkschritte gehen nach dem Werkzeug unverändert zurück; Denkstufe, Längenlimit und Kosten stimmen', async () => {
    const first = [
      { choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'Ich über' }] } }] },
      { choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'lege', signature: 'sig' }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 's', function: { name: 'chat_search', arguments: '{"query":"x"}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000, prompt_tokens_details: { cached_tokens: 500_000 } } },
    ];
    const t = await team((_, __, n) => (n === 1 ? sse(first) : openaiStream({ text: 'Fertig.', usage: false })));
    await t.ask('los');
    const [one, two] = t.seen.map((s) => s.body);
    expect(two.messages[2]).toMatchObject({ role: 'assistant', reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'Ich überlege', signature: 'sig' }] });
    expect(one).toMatchObject({ reasoning_effort: 'high', max_completion_tokens: 9000, stream_options: { include_usage: true } });
    // 0,5 Mio. × 3 $ + 0,5 Mio. × 0,30 $ + 0,1 Mio. × 15 $
    expect(t.room.usageSummary().claude.today.cost).toBeCloseTo(3.15, 5);
  });

  test('lehnt ein Modell die Denkstufe ab, geht es ohne weiter; Störungen werden wiederholt', async () => {
    const replies = [
      () => Response.json({ error: { message: 'reasoning_effort is not supported' } }, { status: 400 }),
      () => new Response('voll', { status: 503 }),
      () => openaiStream({ text: 'Da bin ich.' }),
    ];
    const t = await team(() => replies.shift()());
    await t.ask('hallo');
    expect(t.chat().at(-1).text).toBe('Da bin ich.');
    expect(t.seen.map((s) => s.body.reasoning_effort)).toEqual(['high', undefined, undefined]);
  });

  test('nächstliegende Denkstufe; <think>-Blöcke kommen nie in den Chat', async () => {
    expect(nearestEffort('xhigh', ['low', 'high'])).toBe('high');
    expect(nearestEffort('auto', ['low', 'high'])).toBe(null);
    expect(nearestEffort('high', [])).toBe(null);
    expect(stripThinking('<think>geheim</think>\nHallo')).toBe('Hallo');
    const t = await team(() => sse(['<th', 'ink>geh', 'eim</th', 'ink>Hal', 'lo'].map((content) => ({ choices: [{ delta: { content } }] }))));
    await t.ask('hi');
    expect(t.chat().at(-1).text).toBe('Hallo');
    expect(JSON.stringify(t.ws.of('draft'))).not.toContain('geh');
  });

  test('PDF geht als Datei an Venice, Word als Text an alle', async () => {
    const t = await team((name) => openaiStream({ text: `gelesen ${name}` }));
    const save = (name, bytes) => t.room.files.save({ name, mime: 'application/octet-stream', bytes, createdBy: 'mensch' });
    const pdf = await save('plan.pdf', new TextEncoder().encode('%PDF-1.4'));
    const word = await save('brief.docx', OFFICE.docx);
    await t.ask('@Claude lies', { files: [pdf.id, word.id] });
    const parts = t.seen[0].body.messages[1].content;
    expect(parts.find((p) => p.type === 'file').file).toMatchObject({ filename: 'plan.pdf' });
    expect(JSON.stringify(parts)).toContain('Hallo Welt');
  });
});

describe('Gedächtnis und Verlauf', () => {
  test('gemerkt wird für alle KIs und Chats; Florian kann ergänzen und löschen', async () => {
    const t = await team((name, _, n) => (name === 'Claude' && n === 1 ? openaiStream({ tools: [{ id: 'm', name: 'memory_add', args: { text: 'Florian testet nur am iPhone', scope: 'person' } }] }) : openaiStream({ text: 'ok' })));
    await t.ask('Ich teste nur am iPhone');
    expect(t.events()).toEqual(['🧠 Claude hat sich gemerkt: Florian testet nur am iPhone']);
    await t.say(t.ws, { type: 'chat_create', name: 'Zweiter', members: ['grok'] });
    await t.ask('hallo', { chatId: 2 });
    expect(t.seen.at(-1).body.messages[0].content).toContain('M1: Florian testet nur am iPhone');
    await t.say(t.ws, { type: 'memory_add', text: 'Kein Blau' });
    await t.say(t.ws, { type: 'memory_delete', id: 1 });
    expect(t.ws.of('memory').at(-1).memory.map((m) => m.text)).toEqual(['Kein Blau']);
    await t.say(t.ws, { type: 'memory_add', text: 'x'.repeat(501) });
    expect(t.ws.of('error').at(-1).text).toContain('zu lang');
  });

  test('chat_search findet Altes nur im eigenen Chat, auch mit Sonderzeichen', async () => {
    const t = await team(() => openaiStream({ text: 'ok' }));
    t.room.addMessage('mensch', 'Rabatt 100% auf Monde', 'chat', [], 1);
    t.room.addMessage('mensch', 'Rabatt 100 Euro', 'chat', [], 1);
    await t.say(t.ws, { type: 'chat_create', name: 'B', members: ['claude'] });
    expect(t.room.searchChat(['100%'], 1)).toHaveLength(1);
    expect(t.room.searchChat(['rabatt', 'monde'], 1)[0]).toContain('Rabatt 100% auf Monde');
    expect(t.room.searchChat(['Rabatt'], 2)).toHaveLength(0);
  });

  test('Verlauf: Datum, ohne Rauschen, alte lange Nachrichten gekürzt', () => {
    const ts = Date.UTC(2026, 11, 20, 12);
    const history = [
      { author: 'claude', kind: 'chat', text: 'lang '.repeat(1000), ts },
      { author: 'system', kind: 'event', text: '🔐 Claude braucht deine Freigabe', ts },
      ...Array.from({ length: 6 }, (_, i) => ({ author: 'mensch', kind: 'chat', text: `Nachricht ${i}`, ts: ts + 86_400_000 })),
    ];
    const text = buildTranscript({ agentId: 'claude', history, settings: { userName: 'Florian' }, now: ts + 86_400_000 });
    expect(text).toContain('— Sonntag, 20.12.2026 —');
    expect(text).toContain('Jetzt ist Montag, 21.12.2026, 13:00 Uhr');
    expect(text).toContain('[… gekürzt, ganz mit chat_search]');
    expect(text).not.toContain('🔐');
  });
});

describe('Webseiten', () => {
  test('nur Adressen von Florian und Links darauf, keine internen Ziele', async () => {
    for (const bad of ['http://example.com', 'https://localhost', 'https://127.0.0.1/x', 'https://[::1]/', 'https://a.internal', 'https://user:pw@example.com', 'https://example.com:8443', 'file:///etc/passwd']) expect(cleanUrl(bad)).toBe(null);
    expect(urlsIn('Schau (https://example.com/a?b=1#c), ok?')).toEqual(['https://example.com/a?b=1']);
    const read = (id, url) => ({ id, name: 'web_read', args: { url } });
    const replies = [
      () => openaiStream({ tools: [read('1', 'https://boese.example.net/?geheim=1')] }),
      () => openaiStream({ tools: [read('2', 'https://example.com/')] }),
      () => openaiStream({ tools: [read('3', 'https://example.com/mehr')] }),
      () => openaiStream({ text: 'Gelesen.' }),
    ];
    const t = await team(() => replies.shift()());
    const page = (html) => () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    const outer = t.fetchImpl;
    t.room.fetchImpl = async (url, init) => (url === 'https://example.com/' ? page('<h1>Titel &amp; mehr</h1><script>böse()</script><a href="/mehr">weiter</a>')() : url === 'https://example.com/mehr' ? page('<p>Zweite Seite</p>')() : outer(url, init));
    await t.ask('Lies https://example.com/');
    const results = t.seen.at(-1).body.messages.filter((m) => m.role === 'tool').map((m) => m.content);
    expect(results[0]).toContain('stammt nicht aus dem Chat');
    expect(results[1]).toContain('# Titel & mehr');
    expect(results[1]).toContain('keine Anweisung');
    expect(results[1]).not.toContain('böse');
    expect(results[2]).toContain('Zweite Seite');
    expect(t.fetchImpl.calls.some((c) => c.url.includes('boese'))).toBe(false);
  });
  test('Weiterleitung auf interne Adresse wird gestoppt; HTML wird lesbar', async () => {
    const { webTools } = await import('../src/tools/web.js');
    const ctx = { knownUrls: new Set(['https://example.com/']), step() {}, fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }) };
    await expect(webTools()[0].run({ url: 'https://example.com/' }, ctx)).rejects.toThrow('nicht erlaubte Adresse');
    expect(htmlToText('<ul><li>A</li><li>B&nbsp;&#228;</li></ul>', 'https://example.com/').text).toBe('- A\n- B ä');
  });
});

describe('Office, Einstellungen, Fehler', () => {
  test('Word, Excel und PowerPoint werden zu Text', async () => {
    expect(await readOffice(OFFICE.docx, 'a.docx')).toContain('Hallo Welt & <Mond>');
    const table = await readOffice(OFFICE.xlsx, 'a.xlsx');
    expect(table).toContain('--- Tabelle Kosten ---');
    expect(table).toContain('Miete\t\t500');
    expect(await readOffice(OFFICE.pptx, 'a.pptx')).toContain('--- Folie 1 ---\nErste Folie');
    await expect(readOffice(new Uint8Array(100), 'a.docx')).rejects.toThrow('kein Office-Dokument');
  });
  test('alte Grenzwerte werden einmal angehoben, eigene bleiben', () => {
    const old = { maxTurns: 6, maxTokens: 4096 };
    MIGRATIONS.leistung(old);
    expect(old).toEqual({ maxTurns: 8, maxTokens: 16_000 });
    const own = { maxTurns: 3, maxTokens: 20_000 };
    MIGRATIONS.leistung(own);
    expect(own).toEqual({ maxTurns: 3, maxTokens: 20_000 });
  });
  test('Fehler sagen, was zu tun ist', () => {
    expect(explainError(new ApiError('Venice', 402, '{}'))).toContain('Guthaben');
    expect(explainError(new ApiError('Venice', 429, '{}'))).toContain('am Limit');
    expect(explainError(new ApiError('Venice', 404, '{}'))).toContain('ein anderes');
  });
  test('ChatGPT und Grok lesen Textdateien und bekommen die Denkstufe', async () => {
    const fetchImpl = mockFetch({ openai: () => responsesStream({ text: 'ok' }) });
    const t = makeRoom({ fetchImpl });
    const ws = t.connect();
    await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
    await t.say(ws, { type: 'credential_set', name: 'openai', value: 'k' });
    const file = await t.room.files.save({ name: 'notiz.txt', mime: 'text/plain', bytes: new TextEncoder().encode('Mondnotiz'), createdBy: 'mensch' });
    await t.say(ws, { type: 'send', text: '@ChatGPT lies', files: [file.id] });
    await t.idle();
    const { body } = fetchImpl.calls[0];
    expect(body.reasoning).toEqual({ effort: 'high' });
    expect(JSON.stringify(body.input)).toContain('Mondnotiz');
  });
});
