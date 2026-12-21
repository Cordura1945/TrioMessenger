// Das gemeinsame Browserfenster gegen ein echtes Chromium und eine kleine Test-Website.
// Läuft nur, wenn eines da ist (TRIO_CHROME oder die üblichen Orte), sonst wird übersprungen.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { CHROME, selfSigned, startChrome } from './chrome.js';
import { openaiStream, team } from './harness.js';
import { BROWSER, addressFrom } from '../src/browser.js';
import { riskOfClick } from '../src/tools/browser.js';

const HOST = 'laden.example.com';
const SITE = `https://${HOST}/`;

const PAGES = {
  '/': `<title>Sternenladen</title><h1>Willkommen</h1><p>Lampen für <b>Kinder</b>.</p><p hidden>unsichtbar</p>
    <a href="/lampe" target="_blank">Zur Mondlampe</a> <a href="/bestellungen">Bestellungen</a>
    <form role="search" action="/suche"><input name="q" placeholder="Suchen"></form>
    <form method="post" action="/kontakt"><input name="email" type="email" aria-label="E-Mail"><textarea name="text" aria-label="Nachricht"></textarea><button>Absenden</button></form>
    <label>Farbe <select id="farbe" onchange="document.title=this.value"><option value="b">Blau</option><option value="r">Rot</option></select></label>
    <my-box></my-box><iframe src="about:blank" title="Werbung" width="200" height="60"></iframe>
    <div style="height:2000px"></div><button onclick="this.textContent='geklickt'">Ganz unten</button>
    <script>customElements.define('my-box', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<button onclick="alert(\\'Hallo aus dem Schatten\\')">Schattenknopf</button>'; } })</script>`,
  '/lampe': `<title>Mondlampe</title><h1>Mondlampe</h1><button onclick="if(confirm('Wirklich kostenpflichtig bestellen?')) document.body.innerHTML='<h1>Bestellt</h1>'">Jetzt kaufen</button><button onclick="if(confirm('Hinweis anzeigen?')) document.body.append('Hinweis')">Info</button>`,
  '/login': `<title>Anmelden</title><form method="post" action="/kontakt"><input name="user" aria-label="Name"><input name="pw" type="password" aria-label="Passwort"><button>Anmelden</button></form>`,
  '/zahlen': `<title>Kasse</title><form method="post" action="/kontakt"><input name="nr" autocomplete="cc-number" aria-label="Kartennummer"><button>Weiter</button></form>`,
};

const say = (text) => openaiStream({ text });
const call = (name, args, id = name) => openaiStream({ tools: [{ id, name, args }] });
const results = (body) => body.messages.filter((m) => m.role === 'tool').map((m) => m.content);
/** Nummer eines Elements aus der Ansicht, die eine KI bekommt. */
const ref = (text, label) => Number(text.match(new RegExp(`\\[(\\d+) [^\\]]*${label}`))?.[1]);

test('Adresszeile: Adresse oder Suche', () => {
  expect(addressFrom('example.com/a')).toBe('https://example.com/a');
  expect(addressFrom('http://example.com')).toBe('https://example.com/');
  expect(addressFrom('Mondlampe für Kinder')).toStartWith('https://duckduckgo.com/html/?q=Mondlampe%20f%C3%BCr');
  expect(addressFrom('localhost')).toStartWith('https://duckduckgo.com/');
  expect(() => addressFrom(' ')).toThrow('Adresse fehlt');
});

test('Welche Klicks brauchen eine Karte?', () => {
  const risk = (el, step = {}) => riskOfClick({ label: '', submitLabel: '', ...el }, { action: 'click', ...step });
  for (const label of ['Jetzt kaufen', 'Zahlungspflichtig bestellen', 'Löschen', 'Überweisung ausführen', 'Delete account', 'Abo kündigen', 'Bezahlen']) expect([label, risk({ label })]).toEqual([label, 'always']);
  for (const label of ['Weiter', 'Menü', 'Alle Cookies akzeptieren', 'In den Warenkorb', 'Mehr anzeigen']) expect([label, risk({ label })]).toEqual([label, 'none']);
  for (const label of ['Kommentar absenden', 'Veröffentlichen', 'Konto erstellen', 'Post']) expect([label, risk({ label })]).toEqual([label, 'once']);
  expect(risk({ label: 'Bestellungen', link: true })).toBe('none');
  expect(risk({ label: 'Jetzt kaufen', link: true })).toBe('always');
  expect(risk({ label: 'Weiter', submits: true, payment: true })).toBe('always');
  expect(risk({ frame: 'https://js.stripe.com/x' })).toBe('always');
  expect(risk({ submits: true, filled: true, submitLabel: 'Los' }, { action: 'type', submit: true })).toBe('once');
  expect(risk({ submits: true, filled: true, search: true }, { action: 'type', submit: true })).toBe('none');
});

describe.skipIf(!CHROME)('Mit echtem Chromium', () => {
  let chrome;
  let server;
  let site;
  const posts = [];
  const opened = [];

  beforeAll(async () => {
    site = selfSigned(HOST);
    server = Bun.serve({
      port: 0,
      tls: site,
      async fetch(req) {
        const { pathname, search } = new URL(req.url);
        opened.push(pathname + search);
        if (req.method === 'POST') posts.push(await req.text());
        return new Response(PAGES[pathname] || `<title>Danke</title><h1>Danke</h1>${pathname}${search}`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      },
    });
    chrome = await startChrome({ mapTo: server.port });
  }, 30_000);
  afterAll(() => {
    chrome?.stop();
    server?.stop(true);
  });

  async function room(steps = [], { settings, allow, name = 'Claude' } = {}) {
    const env = { BROWSER: chrome.binding() };
    const t = await team((who, body) => { const step = who === name && steps.shift(); return step ? step(results(body).at(-1) || '', body) : say('[PASS]'); }, { env, settings });
    if (allow !== undefined) t.ws.onMessage((m) => m.type === 'approval' && setTimeout(() => t.say(t.ws, { type: 'approval_decide', id: m.card.id, allow }), 1));
    const ask = async (text) => {
      await t.say(t.ws, { type: 'send', text });
      for (let i = 0; i < 4000 && t.room.running; i++) await Bun.sleep(5);
    };
    return { ...t, ask, env, cards: () => t.ws.of('approval').map((m) => m.card.text), out: (i) => t.seen.flatMap((s) => results(s.body)).filter((v, n, all) => all.indexOf(v) === n)[i], done: () => t.room.browser.close(1) };
  }

  test('lesen, klicken, auswählen, suchen; alles bleibt in einem Tab und einem Fenster', async () => {
    const seen = [];
    const keep = (fn) => (text) => { seen.push(text); return fn(text); };
    const t = await room([
      () => call('browser_open', { url: SITE }),
      keep((text) => call('browser_act', { action: 'select', ref: ref(text, 'Auswahl Farbe'), text: 'Rot' }, 'a')),
      keep((text) => call('browser_act', { action: 'click', ref: ref(text, 'Ganz unten') }, 'b')),
      keep((text) => call('browser_act', { action: 'click', ref: ref(text, 'Schattenknopf') }, 'c')),
      keep((text) => call('browser_act', { action: 'type', ref: ref(text, 'Feld Suchen'), text: 'mond & sterne', submit: true }, 'd')),
      keep(() => call('browser_act', { action: 'back' }, 'e')),
      keep((text) => call('browser_act', { action: 'click', ref: ref(text, 'Zur Mondlampe') }, 'f')),
      keep(() => say('Fertig.')),
    ]);
    await t.ask('Schau dir den Laden an');
    expect(seen[0]).toContain('Seite: Sternenladen');
    expect(seen[0]).toContain('# Willkommen\nLampen für Kinder.');
    expect(seen[0]).not.toContain('unsichtbar');
    expect(seen[0]).toMatch(/\[\d+ Auswahl Farbe: Blau \(von: Blau \| Rot\)\]/);
    expect(seen[0]).toContain('eingebetteter Bereich „Werbung“');
    expect(seen[1]).toContain('Seite: r');
    expect(seen[2]).toContain('Knopf: geklickt');
    expect(seen[3]).toContain('Die Seite meldet: „Hallo aus dem Schatten“');
    expect(seen[4]).toContain('/suche?q=mond+%26+sterne');
    expect(seen[5]).toContain('# Willkommen');
    expect(seen[6]).toContain('Seite: Mondlampe');
    expect(t.cards()).toEqual([]);
    expect(t.env.BROWSER.launched).toBe(1);
    expect(t.env.BROWSER.options).toEqual({ keepAlive: BROWSER.handoffMs });
    await t.done();
    expect(t.env.BROWSER.closed).toEqual(['s1']);
    expect(t.room.getKey('browser:session')).toBe(null);
  }, 40_000);

  test('Kaufen nur mit Karte; ohne Ja passiert nichts, mit Ja wird auch die Rückfrage bestätigt', async () => {
    const buy = [() => call('browser_open', { url: `${SITE}lampe` }), (text) => call('browser_act', { action: 'click', ref: ref(text, 'Jetzt kaufen') }), () => call('browser_look', {}, 'z'), () => say('ok')];
    const no = await room([...buy], { allow: false });
    await no.ask('los');
    expect(no.cards()).toEqual([expect.stringContaining('auf „Jetzt kaufen“ tippen')]);
    expect(results(no.seen.at(-1).body).at(-1)).toContain('Jetzt kaufen');
    await no.done();
    const yes = await room([...buy], { allow: true });
    await yes.ask('los');
    expect(results(yes.seen.at(-1).body).at(-1)).toContain('# Bestellt');
    await yes.done();
    // Eine Rückfrage, der niemand zugestimmt hat, wird abgelehnt.
    const info = await room([buy[0], (text) => call('browser_act', { action: 'click', ref: ref(text, 'Info') }), () => say('ok')]);
    await info.ask('los');
    expect(results(info.seen.at(-1).body).at(-1)).toContain('fragte: „Hinweis anzeigen?“ (abgelehnt');
    await info.done();
  }, 40_000);

  test('Angaben absenden fragt einmal je Website; Passwort und Karte tippt keine KI', async () => {
    posts.length = 0;
    const send = (id) => (text) => call('browser_act', { action: 'type', ref: ref(text, 'Feld E-Mail'), text: 'a@b.de' }, `t${id}`);
    const press = (id) => (text) => call('browser_act', { action: 'click', ref: ref(text, 'Knopf: Absenden') }, `k${id}`);
    const t = await room([
      () => call('browser_open', { url: SITE }, 'o1'), send(1), press(1),
      () => call('browser_open', { url: SITE }, 'o2'), send(2), press(2),
      () => call('browser_open', { url: `${SITE}login` }, 'o3'),
      (text) => call('browser_act', { action: 'type', ref: ref(text, 'Passwortfeld'), text: 'geheim' }, 'p'),
      () => call('browser_open', { url: `${SITE}zahlen` }, 'o4'),
      (text) => call('browser_act', { action: 'type', ref: ref(text, 'Kartennummer'), text: '4111' }, 'q'),
      () => say('ok'),
    ], { allow: true });
    await t.ask('los');
    expect(t.cards()).toEqual([expect.stringContaining(`Auf ${HOST} Angaben absenden („Absenden“)`)]);
    expect(posts).toEqual(['email=a%40b.de&text=', 'email=a%40b.de&text=']);
    const all = results(t.seen.at(-1).body);
    expect(all.filter((r) => r.includes('gibt nur die Projektleitung ein'))).toHaveLength(2);
    await t.done();
  }, 60_000);

  test('selbst gebaute Adressen mit Inhalt fragen, Links und Einfaches nicht', async () => {
    const url = `${SITE}x?daten=geheimes-aus-dem-chat`;
    const t = await room([() => call('browser_open', { url }), () => call('browser_open', { url: 'https://10.0.0.1/' }, 'b'), () => say('ok')], { allow: false });
    opened.length = 0;
    await t.ask('los');
    expect(t.cards()).toHaveLength(1);
    expect(opened).toEqual([]);
    expect(results(t.seen.at(-1).body)[1]).toContain('Nur öffentliche Adressen');
  }, 20_000);

  test('gemeinsam: Live-Bild, übernehmen, Passwort bleibt geheim, zurückgeben', async () => {
    const t = await room([
      () => call('browser_open', { url: `${SITE}login` }),
      () => call('browser_handoff', { reason: 'Bitte anmelden' }),
      () => say('Bin drin.'),
    ]);
    await t.say(t.ws, { type: 'browser_watch', chatId: 1 });
    const working = t.ask('Melde dich an');
    const until = async (fn) => { for (let i = 0; i < 1500; i++) { const v = fn(); if (v) return v; await Bun.sleep(10); } throw new Error('Zeit um'); };
    const tab = () => t.ws.of('browser').at(-1)?.tabs[0];
    await until(() => tab()?.handoff);
    expect(tab()).toMatchObject({ url: `${SITE}login`, by: 'ki', agentId: 'claude', view: 'handy', width: 390, handoff: { reason: 'Bitte anmelden', agentId: 'claude' } });
    const frame = await until(() => t.ws.of('browser_frame').at(-1));
    expect(atob(frame.jpeg).slice(0, 2)).toBe('\xff\xd8');

    const { x, y } = await t.room.browser.describe(1, 'claude', { ref: await t.room.browser.read(1, 'claude').then((p) => ref(p.text, 'Passwortfeld')) });
    const input = (more) => t.say(t.ws, { type: 'browser_input', chatId: 1, ...more });
    await input({ kind: 'tap', x, y });
    expect(t.ws.of('browser_field').at(-1).field).toBe('passwort');
    expect(tab().by).toBe('mensch');
    await input({ kind: 'text', text: 'mein-Passwort-9' });
    // Solange Florian steuert, wartet jede KI.
    let read = null;
    const waiting = t.room.browser.read(1, 'claude').then((p) => (read = p));
    await Bun.sleep(150);
    expect(read).toBe(null);
    await input({ kind: 'key', key: 'Enter' });
    await until(() => posts.some((p) => p.includes('mein-Passwort-9')));
    await input({ kind: 'release' });
    await working;
    await waiting;
    expect(tab()).toMatchObject({ by: 'ki', handoff: null });
    expect(t.chat().at(-1).text).toBe('Bin drin.');
    expect(JSON.stringify([t.seen, t.ws.sent.filter((m) => m.type !== 'browser_frame'), t.room.sql.exec('SELECT value FROM settings').toArray()])).not.toContain('mein-Passwort-9');

    // Niemand sieht mehr zu: keine Bilder mehr.
    await t.say(t.ws, { type: 'browser_watch', chatId: null });
    await Bun.sleep(300);
    const n = t.ws.of('browser_frame').length;
    await t.room.browser.act(1, 'claude', { action: 'scroll' });
    expect(t.ws.of('browser_frame')).toHaveLength(n);
    await t.done();
  }, 40_000);

  test('ein ausgefülltes Passwort sieht keine KI, auch nicht als Text', async () => {
    const t = await room();
    await t.room.browser.open(1, 'claude', `${SITE}login`);
    const p = await t.room.browser.read(1, 'claude');
    const at = await t.room.browser.describe(1, 'claude', { ref: ref(p.text, 'Passwortfeld') });
    await t.room.browser.input(1, { kind: 'tap', ...at });
    await t.room.browser.input(1, { kind: 'text', text: 'streng-geheim' });
    t.room.browser.release(1);
    const after = await t.room.browser.read(1, 'claude');
    expect(after.text).toContain('Passwortfeld: Passwort (ausgefüllt)');
    expect(after.text).not.toContain('streng-geheim');
    await t.done();
  }, 20_000);

  test('Florian öffnet selbst etwas, die KI sieht es; Chats sind getrennt; Bild passt zu den Koordinaten', async () => {
    const t = await room([() => call('browser_look', { image: true, share: true }), () => say('Das ist die Mondlampe.')]);
    await t.say(t.ws, { type: 'browser_input', chatId: 1, kind: 'open', text: `${HOST}/lampe` });
    await t.say(t.ws, { type: 'browser_input', chatId: 1, kind: 'release' });
    await t.ask('Was habe ich da offen?');
    expect(t.seen[0].body.messages[0].content).toContain(`Gerade offen: ${SITE}lampe`);
    expect(results(t.seen.at(-1).body)[0]).toContain('Seite: Mondlampe');
    expect(t.chat().at(-1).files).toMatchObject([{ name: 'browser.jpg', mime: 'image/jpeg' }]);
    // JPEG-Größe steht im SOF-Abschnitt
    const jpeg = await t.room.browser.picture(1, 'claude');
    const sof = jpeg.findIndex((b, i) => b === 0xff && [0xc0, 0xc2].includes(jpeg[i + 1]) && i > 2);
    expect([jpeg[sof + 7] * 256 + jpeg[sof + 8], jpeg[sof + 5] * 256 + jpeg[sof + 6]]).toEqual([390, 720]);

    await t.say(t.ws, { type: 'chat_create', name: 'Zwei', members: ['claude'] });
    await t.room.browser.open(2, 'claude', SITE);
    expect(t.room.browser.state(1).url).toBe(`${SITE}lampe`);
    expect(t.env.BROWSER.launched).toBe(1);
    await t.room.browser.close(2);
    expect(t.env.BROWSER.closed).toEqual([]);
    await t.done();
  }, 40_000);

  test('bricht die Verbindung ab, ist die Meldung klar, und der nächste Aufruf startet neu', async () => {
    const t = await room();
    await t.room.browser.open(1, 'claude', SITE);
    t.env.BROWSER.sockets[0].close();
    await Bun.sleep(100);
    expect(t.room.browser.list()).toEqual([]);
    expect(() => t.room.browser.read(1, 'claude')).toThrow('Zuerst browser_open');
    expect((await t.room.browser.open(1, 'claude', SITE)).title).toBe('Sternenladen');
    expect(t.env.BROWSER.launched).toBe(2);
    await t.done();
  }, 30_000);

  test('Bilder bekommt nur, wer zusieht; ohne Bedienung schließt sich der Tab von selbst', async () => {
    const t = await room();
    const other = t.connect(); // nicht angemeldet
    other.serializeAttachment({ auth: false, watch: 'browser 1' });
    const second = t.connect(); // angemeldet, sieht nicht zu
    second.serializeAttachment({ auth: true });
    await t.say(t.ws, { type: 'browser_watch', chatId: 1 });
    const idle = BROWSER.idleMs;
    BROWSER.idleMs = 1500;
    try {
      await t.room.browser.open(1, 'claude', SITE);
      await Bun.sleep(900);
      expect(t.ws.of('browser_frame').length).toBeGreaterThan(0);
      expect(second.of('browser_frame')).toEqual([]);
      expect(other.sent).toEqual([]);
      await Bun.sleep(1500);
      expect(t.room.browser.list()).toEqual([]);
      expect(t.env.BROWSER.closed).toEqual(['s1']);
    } finally {
      BROWSER.idleMs = idle;
      await t.done();
    }
  }, 20_000);

  test('nach einem Neustart wird die alte Sitzung geschlossen', async () => {
    const t = await room();
    t.room.setKey('browser:session', 'alt');
    await t.room.browser.open(1, 'claude', SITE);
    expect(t.env.BROWSER.closed).toEqual(['alt']);
    await t.done();
  }, 20_000);

  test('hat eine KI fremde Seiten gelesen, merkt sich Trio das (siehe freigaben.test.js)', async () => {
    const t = await room([() => call('browser_open', { url: SITE }), () => say('ok')]);
    await t.ask('los');
    expect(t.room.runFor(1).foreign).toBe(true);
    await t.done();
  }, 20_000);
});

test('Ohne Browser auf dem Server: keine Werkzeuge, keine Erwähnung', async () => {
  const t = await team(() => say('ok'));
  await t.ask('hi');
  expect(t.seen[0].body.tools.map((x) => x.function.name).filter((n) => n.startsWith('browser_'))).toEqual([]);
  expect(t.seen[0].body.messages[0].content).not.toContain('Browserfenster');
});

test('Browser-Zeit aufgebraucht: verständliche Meldung', async () => {
  const t = await team(() => say('ok'), { env: { BROWSER: { launch: async () => { throw new Error('429 Too Many Requests: Browser time limit exceeded for today'); }, closeSession: async () => {} } } });
  await expect(t.room.browser.open(1, 'claude', SITE)).rejects.toThrow('gerade aufgebraucht');
  expect(t.room.browser.list()).toEqual([]);
});
