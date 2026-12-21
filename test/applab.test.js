// App-Labor: IPA starten, bedienen, auswerten. Der Mac ist nachgespielt; der echte prüft sich in labor/selbsttest.py.
import { beforeAll, describe, expect, test } from 'bun:test';
import { openaiStream, team } from './harness.js';
import { FakeMac, fakeOidc } from './mac.js';
import { LAB, cleanView, describeView } from '../src/applab.js';
import { commandFor } from '../src/tools/app.js';

const ORIGIN = 'https://trio.example.com';
const REPO = 'Cordura1945/TrioMessenger';
const json = (o, status = 200) => Response.json(o, { status });
const call = (name, args = {}, id = name) => openaiStream({ tools: [{ id, name, args }] });
const say = (text) => openaiStream({ text });
const results = (t) => t.seen.at(-1).body.messages.filter((m) => m.role === 'tool').map((m) => m.content);
const until = async (fn) => { for (let i = 0; i < 1000; i++) { const v = fn(); if (v) return v; await Bun.sleep(5); } throw new Error('Zeit um'); };
const LOGIN = { elemente: [{ text: 'Willkommen', x: 200, y: 100, b: 200, h: 30 }, { art: 'Feld', text: '', platzhalter: 'Name', x: 200, y: 300, b: 300, h: 44 }, { art: 'Knopf', text: 'Weiter', x: 200, y: 400, b: 300, h: 50 }] };

let oidc;
beforeAll(async () => { oidc = await fakeOidc(); });

function github({ workflow = true, releases = [], artifacts = [] } = {}) {
  const g = { dispatched: [] };
  g.fetch = ({ url, init, body }) => {
    if (url.startsWith('https://token.actions.githubusercontent.com')) return oidc.jwks();
    const path = url.replace(`https://api.github.com/repos/${REPO}`, '');
    if (path === '/actions/workflows/app-labor.yml/dispatches') {
      if (!workflow) return json({ message: 'Not Found' }, 404);
      g.dispatched.push(body);
      return new Response(null, { status: 204 });
    }
    if (path === '') return json({ full_name: REPO, default_branch: 'main' });
    if (path.startsWith('/releases?')) return json(releases);
    if (path.startsWith('/actions/artifacts?')) return json({ artifacts });
    if (path.startsWith('/releases/assets/') || /artifacts\/\d+\/zip$/.test(path)) return new Response(null, { status: init.redirect === 'manual' ? 302 : 500, headers: { location: `https://speicher.example.com${path}` } });
    return json({ message: 'Not Found' }, 404);
  };
  return g;
}

/** Raum mit GitHub-Projekt; ipa: hängt eine an. mac(screen) meldet sich an, sobald ein Lauf startet. */
async function setup(steps = [], { hub = github(), ipa = true, settings, screen = () => LOGIN, claims = {} } = {}) {
  const t = await team((name, body, n) => (name === 'Claude' && steps[n - 1]?.()) || say('[PASS]'), { github: hub.fetch, settings: { autonomy: false, ...settings } });
  t.room.setKey('origin', ORIGIN);
  if (ipa) t.room.addMessage('mensch', '', 'chat', [await t.room.files.save({ name: 'Sterne.ipa', mime: '', bytes: new Uint8Array([80, 75]), createdBy: 'mensch' })], 1);
  const mac = new FakeMac(t.room, ORIGIN);
  const macLogin = async () => {
    const { inputs } = await until(() => hub.dispatched.at(-1));
    return mac.login(inputs.auftrag, await oidc.issue({ aud: ORIGIN, repository: REPO, ...claims }));
  };
  const serve = macLogin().then(async (login) => { mac.job = login; await mac.post('stand', { text: 'startet', app: { name: 'Sterne', version: '1.0 (3)', geraet: 'iPhone 17', system: 'iOS 26.2', hinweise: [] } }); return mac.drive(screen); }).catch((e) => e);
  const ask = async (text) => {
    await t.say(t.ws, { type: 'send', text });
    for (let i = 0; i < 4000 && t.room.running; i++) await Bun.sleep(5);
  };
  return { ...t, ask, hub, mac, serve };
}

describe('Eine KI testet eine App', () => {
  test('Anhang starten, bedienen, Absturz sehen, beenden', async () => {
    const t = await setup([
      () => call('app_start'),
      () => call('app_act', { action: 'schreiben', ref: 2, text: 'Lumi' }, 'a'),
      () => call('app_act', { action: 'tippen', ref: 3, image: true }, 'b'),
      () => call('app_look', { logs: true, share: true }, 'c'),
      () => call('app_stop'),
      () => say('Beim Tippen auf „Weiter“ stürzt sie ab.'),
    ], {
      screen: async (command) => {
        if (command?.aktion === 'ansehen') return { zustand: 'beendet', elemente: [] };
        if (command?.aktion !== 'tippen') return LOGIN;
        // Der Bericht entsteht erst nach dem Absturz.
        setTimeout(() => t.mac.post('protokoll', { zeilen: ['E Sterne: Index out of range'], absturz: 'Fehler: EXC_BREAKPOINT\n  Sterne  ContentView.weiter() ContentView.swift:42' }), 400);
        return { zustand: 'beendet', elemente: [] };
      },
    });
    await t.ask('Teste die App');
    expect((await t.serve).aktion).toBe('ende');
    expect(t.hub.dispatched).toEqual([{ ref: 'main', inputs: { auftrag: expect.stringMatching(/^[0-9a-f]{32}$/), server: ORIGIN } }]);
    expect(t.mac.job).toMatchObject({ geraet: 'iPhone', ipa: expect.stringMatching(new RegExp(`^${ORIGIN}/files/[0-9a-f]+/Sterne\\.ipa$`)) });
    expect(t.mac.commands).toMatchObject([{ aktion: 'schreiben', text: 'Lumi', x: 200, y: 300, nr: 1 }, { aktion: 'tippen', x: 200, y: 400, nr: 2 }, { aktion: 'ansehen', nr: 3 }]);
    const [start, typed, tapped, look, stopped] = results(t);
    expect(start).toContain('Sterne 1.0 (3) auf iPhone 17 mit iOS 26.2.');
    expect(start).toContain('Willkommen\n[2 Feld (ohne Beschriftung) (leer, „Name“)] 300×44\n[3 Knopf Weiter] 300×50');
    expect(typed).toContain('[3 Knopf Weiter]');
    expect(tapped).toContain('❌ Die App ist abgestürzt:\nFehler: EXC_BREAKPOINT');
    expect(tapped).toContain('ContentView.swift:42');
    expect(look).toContain('E Sterne: Index out of range');
    expect(look).not.toContain('EXC_BREAKPOINT'); // Der Bericht kommt genau einmal, und es wird nicht noch einmal gewartet.
    expect(stopped).toBe('Beendet.');
    expect(t.chat().at(-1).files).toMatchObject([{ name: 'app.jpg' }]);
    expect(t.ws.of('approval')).toEqual([]);
    expect(t.room.listLabs()).toEqual([]);
  });

  test('neueste IPA aus dem Repository, aus Veröffentlichung oder Bau-Ergebnis', async () => {
    const releases = [{ tag_name: 'v1', assets: [{ id: 5, name: 'Trio.ipa', updated_at: '2026-12-01T00:00:00Z' }, { id: 6, name: 'x.json', updated_at: '2026-12-20T00:00:00Z' }] }];
    const artifacts = [{ id: 9, name: 'Trio-ipa', expired: false, created_at: '2026-12-10T00:00:00Z' }, { id: 10, name: 'Trio-ipa', expired: true, created_at: '2026-12-15T00:00:00Z' }];
    for (const [list, url] of [[artifacts, '/actions/artifacts/9/zip'], [[], '/releases/assets/5']]) {
      const t = await setup([() => call('app_start', { source: 'repository' }), () => call('app_stop'), () => say('ok')], { hub: github({ releases, artifacts: list }) });
      await t.ask('los');
      expect(t.mac.job.ipa).toBe(`https://speicher.example.com${url}`);
    }
    const none = await setup([() => call('app_start'), () => say('ok')], { ipa: false });
    await none.ask('los');
    expect(results(none)[0]).toContain('gibt es keine IPA');
    expect(none.hub.dispatched).toEqual([]);
  });

  test('fehlt der Ablauf im Repository, bekommt die KI die fertige Datei und Florian einen klaren Satz', async () => {
    const t = await setup([() => call('app_start'), () => say('ok')], { hub: github({ workflow: false }) });
    await t.ask('los');
    expect(results(t)[0]).toContain('.github/workflows/app-labor.yml');
    expect(results(t)[0]).toContain(`uses: ${REPO}/.github/workflows/app-labor.yml@main`);
    expect(t.room.listLabs()).toEqual([]);
    await t.say(t.ws, { type: 'app_start', chatId: 1 });
    const error = await until(() => t.ws.of('app_error').at(-1));
    expect(error.text).toContain('gibt es keine IPA');
    await t.say(t.ws, { type: 'app_start', chatId: 1, fileId: t.room.files.list()[0].id });
    expect((await until(() => t.ws.of('app_error').at(1))).text).toBe(`Im Repository ${REPO} fehlt der Ablauf dafür. Sag einer KI: „Richte das App-Labor ein“.`);
  });

  test('geht es mit der IPA nicht, erfährt die KI den Grund', async () => {
    const t = await setup([() => call('app_start'), () => say('ok')], { screen: () => new Promise(() => {}) });
    const asking = t.ask('los');
    await until(() => t.mac.token);
    await t.mac.post('ende', { fehler: 'Die App ist verschlüsselt, sie stammt aus dem App Store.' });
    await asking;
    expect(results(t)[0]).toContain('verschlüsselt');
    expect(t.room.listLabs()).toEqual([]);
    expect((await t.mac.post('schritt', {})).status).toBe(410);
  });

  test('kommt der Bericht erst nach dem Neustart, heißt es „vorhin“; Hintergrund und Hänger sind benannt', async () => {
    const { crashMs } = LAB;
    LAB.crashMs = 50;
    try {
      const states = { ansehen: 'beendet', start: 'hinten', drehen: 'haengt' };
      const t = await setup([() => call('app_start'), () => call('app_look'), () => call('app_act', { action: 'neustart' }), () => call('app_act', { action: 'start' }), () => call('app_act', { action: 'drehen' }), () => call('app_stop'), () => say('ok')], {
        screen: async (command) => {
          if (command?.aktion === 'neustart') await t.mac.post('protokoll', { zeilen: [], absturz: 'Fehler: EXC_BAD_ACCESS' });
          return states[command?.aktion] ? { zustand: states[command.aktion], elemente: [] } : LOGIN;
        },
      });
      await t.ask('los');
      const [, look, again, home, stuck] = results(t);
      expect(look).toContain('ohne Bericht');
      expect(again).toContain('❌ Die App ist vorhin abgestürzt:\nFehler: EXC_BAD_ACCESS');
      expect(home).toContain('Die App ist im Hintergrund.');
      expect(stuck).toContain('antwortet aber nicht');
    } finally {
      LAB.crashMs = crashMs;
    }
  });

  test('meldet sich kein Mac, endet das Warten mit einer klaren Auskunft', async () => {
    const { startMs } = LAB;
    LAB.startMs = 60;
    try {
      const t = await setup([() => call('app_start'), () => say('ok')], { claims: { repository: 'x/y' } });
      await t.ask('los');
      expect(results(t)[0]).toContain('nicht rechtzeitig gemeldet');
      expect(t.room.listLabs()).toEqual([]);
    } finally {
      LAB.startMs = startMs;
    }
  });

  test('ohne GitHub keine Werkzeuge, ohne Repository eine klare Auskunft', async () => {
    const t = await team(() => say('ok'));
    await t.ask('hi');
    expect(t.seen[0].body.tools.map((x) => x.function.name).filter((n) => n.startsWith('app_'))).toEqual([]);
    await t.say(t.ws, { type: 'credential_set', name: 'github', value: 'gk' });
    await expect(t.room.startApp(1, {}, {})).rejects.toThrow('gehört kein Repository');
  });
});

describe('Wer darf ans Labor?', () => {
  test('nur ein Lauf aus dem richtigen Repository, mit gültigem Ausweis und nur einmal', async () => {
    const other = await fakeOidc();
    const bad = [
      ['anderes Repository', () => oidc.issue({ aud: ORIGIN, repository: 'boese/kopie' })],
      ['anderer Empfänger', () => oidc.issue({ aud: 'https://anderswo.example.com', repository: REPO })],
      ['Pull Request statt Auftrag', () => oidc.issue({ aud: ORIGIN, repository: REPO, event_name: 'pull_request' })],
      ['abgelaufen', () => oidc.issue({ aud: ORIGIN, repository: REPO, exp: 1000 })],
      ['anderer Aussteller', () => oidc.issue({ aud: ORIGIN, repository: REPO, iss: 'https://boese.example.com' })],
      ['fremde Unterschrift', () => other.issue({ aud: ORIGIN, repository: REPO })],
      ['ohne Unterschrift', () => oidc.issue({ aud: ORIGIN, repository: REPO }, { alg: 'none', kid: 'k1' })],
      ['Unsinn', () => 'quatsch'],
    ];
    const t = await setup([], { claims: { repository: 'x/y' } });
    t.room.startApp(1, {}, {}).catch(() => {});
    const { inputs } = await until(() => t.hub.dispatched.at(-1));
    const mac = new FakeMac(t.room, ORIGIN);
    for (const [why, token] of bad) expect([why, (await mac.login(inputs.auftrag, await token())).status]).toEqual([why, 403]);
    const good = await oidc.issue({ aud: ORIGIN, repository: REPO.toLowerCase() });
    expect((await mac.login('0'.repeat(32), good)).status).toBe(410);
    expect((await mac.login(inputs.auftrag, good)).status).toBe(200);
    expect((await new FakeMac(t.room, ORIGIN).login(inputs.auftrag, good)).status).toBe(410);
    for (const token of [null, 'falsch']) expect((await mac.post('schritt', LOGIN, token)).status).toBe(410);
    expect((await t.room.fetch(new Request(`${ORIGIN}/labor/anmelden`))).status).toBe(405);
    // Der Schein bleibt geheim: Trio speichert nur seine Prüfsumme und zeigt ihn nirgends.
    expect(JSON.stringify([t.ws.sent, t.room.sql.exec('SELECT value FROM settings').toArray()])).not.toContain(mac.token);
  });
});

describe('Florian bedient selbst', () => {
  test('starten, tippen, Bild nur für ihn; die KI wartet, bis er zurückgibt', async () => {
    const t = await setup([]);
    const second = t.connect();
    second.serializeAttachment({ auth: true });
    await t.say(t.ws, { type: 'app_watch', chatId: 1 });
    await t.say(t.ws, { type: 'app_start', chatId: 1, fileId: t.room.files.list()[0].id });
    await until(() => t.ws.of('labs').at(-1)?.labs[0]?.ready);
    expect(t.ws.of('labs').at(-1).labs[0]).toMatchObject({ agentId: null, by: 'ki', size: { width: 402, height: 874 }, app: { name: 'Sterne' } });
    await until(() => t.ws.of('app_frame').length);
    expect(second.of('app_frame')).toEqual([]);

    const input = (more) => t.say(t.ws, { type: 'app_input', chatId: 1, ...more });
    await input({ kind: 'tap', x: 10, y: 20 });
    await input({ kind: 'text', text: 'Hallo' });
    await input({ kind: 'delete' });
    await input({ kind: 'drag', x: 200, y: 600, x2: 200, y2: 100 });
    await input({ kind: 'unsinn' });
    expect(t.ws.of('labs').at(-1).labs[0].by).toBe('mensch');
    let seen = null;
    const waiting = t.room.lab.command(1, { aktion: 'ansehen' }).then((v) => (seen = v));
    await until(() => t.mac.commands.length >= 4);
    await Bun.sleep(100);
    expect(seen).toBe(null);
    await input({ kind: 'release' });
    await waiting;
    expect(t.mac.commands.filter((c) => c.aktion !== 'ansehen')).toMatchObject([{ aktion: 'tippen', x: 10, y: 20 }, { aktion: 'schreiben', text: 'Hallo' }, { aktion: 'schreiben', loeschen: 1 }, { aktion: 'ziehen', x: 200, y: 600, x2: 200, y2: 100 }]);
    await t.say(t.ws, { type: 'app_stop', chatId: 1 });
    expect((await t.serve).aktion).toBe('ende');
    expect(t.ws.of('labs').at(-1).labs).toEqual([]);
  });

  test('endet von selbst ohne Bedienung und übersteht einen Neustart des Servers', async () => {
    const { idleMs, pollMs } = LAB;
    Object.assign(LAB, { idleMs: 600, pollMs: 100 });
    try {
      const t = await setup([]);
      await t.room.startApp(1, {}, {});
      const fresh = new t.room.constructor(t.room.ctx, {});
      fresh.fetchImpl = t.fetchImpl;
      const mac = new FakeMac(fresh, ORIGIN);
      mac.token = t.mac.token;
      t.mac.token = 'weg';
      const driving = mac.drive(() => LOGIN);
      const view = await fresh.lab.command(1, { aktion: 'tippen', x: 1, y: 1 });
      expect(view.elements).toHaveLength(3);
      expect((await driving).aktion).toBe('ende');
      expect(fresh.listLabs()).toEqual([]);
    } finally {
      Object.assign(LAB, { idleMs, pollMs });
    }
  });
});

test('Angaben der KI werden zu Punkten auf dem Gerät', () => {
  const view = cleanView({ breite: 400, hoehe: 800, elemente: [{ text: 'Titel', x: 200, y: 50, b: 100, h: 20 }, { art: 'Feld', text: 'Name', wert: 'Lumi', x: 200, y: 900, b: 300, h: 40 }] });
  expect(commandFor({ action: 'tippen', x: 100, y: 300 }, view)).toMatchObject({ aktion: 'tippen', x: 50, y: 150 }); // Bild in doppelter Größe
  expect(commandFor({ action: 'tippen', ref: 2 }, view)).toMatchObject({ x: 200, y: 799 }); // bleibt auf dem Bildschirm
  expect(commandFor({ action: 'schreiben', ref: 2, text: 'Neu', clear: true }, view)).toMatchObject({ text: 'Neu', loeschen: 4 });
  expect(commandFor({ action: 'wischen', direction: 'hoch' }, view)).toMatchObject({ aktion: 'ziehen', x: 200, y: 400, x2: 200, y2: 144 });
  expect(commandFor({ action: 'warten', seconds: 500 }, view)).toEqual({ aktion: 'warten', sekunden: 30 });
  expect(() => commandFor({ action: 'tippen', ref: 1 }, view)).toThrow('Diese Nummer');
  expect(() => commandFor({ action: 'tippen' }, view)).toThrow('Wohin');
  expect(() => commandFor({ action: 'wischen' }, view)).toThrow('Richtung');
  expect(describeView({ ...view, state: 'beendet' })).toContain('läuft nicht mehr');
});
