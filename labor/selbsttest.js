// Prüft auf dem Mac das ganze Zusammenspiel: Trio-Server (src/), Anmeldung, Umbau, Simulator, Fahrer.
// Nachgespielt sind nur die KI, GitHubs Startknopf und GitHubs Ausweisstelle.
// Aufruf: bun labor/selbsttest.js <Trio.ipa>
//
// Die App zeigt das echte Trio. Deshalb wird hier nie auf „Anmelden“ getippt.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { openaiStream, team } from '../test/harness.js';
import { fakeOidc } from '../test/mac.js';

const ORIGIN = 'https://trio.example.com';
const REPO = 'Cordura1945/TrioMessenger';
const begun = Date.now();
const log = (text) => console.log(`[${String(Math.round((Date.now() - begun) / 1000)).padStart(4)} s] ${text}`);
const oidc = await fakeOidc();
let mac;

// Trio unter einer lokalen Adresse, dazu die Ausweisstelle.
const server = Bun.serve({
  port: 0,
  idleTimeout: 120,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/ausweis') return Response.json({ value: await oidc.issue({ aud: ORIGIN, repository: REPO }) });
    const body = request.method === 'POST' ? await request.text() : undefined;
    const response = await t.room.fetch(new Request(`${ORIGIN}${url.pathname}`, { method: request.method, headers: request.headers, body }));
    if (url.pathname !== '/labor/anmelden') return response;
    return new Response((await response.text()).replaceAll(ORIGIN, server.url.origin), { status: response.status });
  },
});

const github = ({ url, body }) => {
  if (url.startsWith('https://token.actions.githubusercontent.com')) return oidc.jwks();
  const path = url.replace(`https://api.github.com/repos/${REPO}`, '');
  if (path === '') return Response.json({ full_name: REPO, default_branch: 'main' });
  if (!path.endsWith('/dispatches')) return Response.json({ message: 'Not Found' }, { status: 404 });
  const env = { ...process.env, LABOR_AUFTRAG: body.inputs.auftrag, LABOR_SERVER: server.url.origin, ACTIONS_ID_TOKEN_REQUEST_URL: `${server.url.origin}/ausweis?x=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'x', LABOR_LAUT: '1' };
  mac = spawn('python3', ['labor.py'], { cwd: import.meta.dir, env, stdio: 'inherit' });
  mac.on('exit', () => t.room.lab.stop(1)); // sonst wartet die KI vergeblich
  return new Response(null, { status: 204 });
};

// Die KI: je Schritt ein Werkzeugaufruf, der vom letzten Ergebnis abhängen darf.
const call = (name, args = {}) => openaiStream({ tools: [{ id: `${name}${seen.length}`, name, args }] });
const ref = (text, kind) => Number(text.match(new RegExp(`\\[(\\d+) ${kind}`))?.[1]) || undefined;
const seen = [];
let patience = 10;
const steps = [
  () => call('app_start'),
  // Trio lädt nach dem Start noch seine Seite.
  (last) => (ref(last, 'Passwortfeld') || !patience-- ? call('app_act', { action: 'schreiben', ref: ref(last, 'Passwortfeld'), text: 'nur ein Test' }) : (steps.unshift(again), call('app_act', { action: 'warten', seconds: 3 }))),
  (last) => call('app_act', { action: 'schreiben', ref: ref(last, 'Passwortfeld'), text: 'kurz', clear: true }),
  () => call('app_act', { action: 'wischen', direction: 'hoch' }),
  () => call('app_act', { action: 'start' }),
  () => call('app_act', { action: 'zurueck' }),
  () => {
    log(`Absturz auslösen: ${spawnSync('pkill', ['-SEGV', '-x', 'Trio']).status}`);
    return call('app_look', { logs: true });
  },
  () => call('app_act', { action: 'neustart', image: true }),
  () => call('app_stop'),
];
const again = steps[1]; // noch einmal dasselbe versuchen

const t = await team(
  (name, body) => {
    const last = body.messages.filter((m) => m.role === 'tool').at(-1)?.content || '';
    if (last) {
      seen.push(last);
      log(`${seen.length}: ${last.replace(/\s+/g, ' ').slice(0, 260)}`);
    }
    return steps.length ? steps.shift()(last) : openaiStream({ text: 'Fertig.' });
  },
  { github, settings: { autonomy: false } },
);
t.room.setKey('origin', ORIGIN);
t.ws.onMessage((m) => m.type === 'labs' && m.labs[0] && log(`Stand: ${m.labs[0].status}`));
t.room.addMessage('mensch', '', 'chat', [await t.room.files.save({ name: 'Trio.ipa', mime: '', bytes: new Uint8Array(readFileSync(process.argv[2])), createdBy: 'mensch' })], 1);

const shots = [];
const last = t.room.lab.last.bind(t.room.lab);
t.room.lab.last = (chatId) => {
  const state = last(chatId);
  if (state.image && shots.at(-1) !== state.image) shots.push(state.image);
  return state;
};

await t.say(t.ws, { type: 'send', text: 'Teste die App' });
while (t.room.running) await Bun.sleep(500);
await new Promise((resolve) => (mac?.exitCode === null ? mac.on('exit', resolve) : resolve()));

const folder = `${process.env.RUNNER_TEMP || '/tmp'}/selbsttest`;
mkdirSync(folder, { recursive: true });
shots.forEach((jpeg, i) => writeFileSync(`${folder}/${i}.jpg`, Buffer.from(jpeg, 'base64')));
writeFileSync(`${folder}/ergebnisse.txt`, seen.join('\n\n────────\n\n'));
// Das letzte Bild klein ins Protokoll (zeigt nur die öffentliche Anmeldeseite).
spawnSync('sips', ['-Z', '420', '-s', 'formatOptions', '40', `${folder}/${shots.length - 1}.jpg`, '--out', `${folder}/klein.jpg`]);
console.log(`BILD ${readFileSync(`${folder}/klein.jpg`).toString('base64')} ENDE`);

const typed = seen.findIndex((s) => s.includes('••••') || /Passwortfeld[^\]]*: „.{12}“/.test(s));
const checks = {
  gestartet: seen[0]?.startsWith('Trio 1.'),
  geschrieben: typed > 0,
  'gelöscht und neu geschrieben': /Passwortfeld[^\]]*: „.{4}“/.test(seen[typed + 1] || ''),
  'Home-Bildschirm': seen.some((s) => s.includes('im Hintergrund')),
  'Absturz erkannt': seen.some((s) => s.includes('❌ Die App ist abgestürzt') && s.includes('SEGV')),
  'neu gestartet': seen.at(-2)?.startsWith('Bildschirm'),
  beendet: seen.at(-1) === 'Beendet.' && mac?.exitCode === 0,
};
console.log(checks);
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
