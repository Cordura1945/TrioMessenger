// Lokaler Testserver: echte Oberfläche + echter Chatraum, nur die KI-Antworten sind simuliert.
// Aufruf: bun test/serve.js [port]
import { iconPng, fontWoff } from '../src/icon.js';
import { previewPage } from '../src/preview.js';
import { UI_HTML } from '../src/ui.generated.js';
import { newJob } from '../src/jobs.js';
import { FakeMac } from './mac.js';
import { sha256Hex } from '../src/security.js';
import { CHROME, selfSigned, startChrome } from './chrome.js';
import { anthropicStream, makeRoom, mockFetch, openaiStream, responsesStream } from './harness.js';

const port = Number(process.argv[2] || 8787);
const d = 25; // ms pro Textstück → sichtbares Streaming

const repeat = (fn) => Array.from({ length: 50 }, () => fn);
const veniceCatalog = {
  data: [
    { id: 'zai-org-glm-5-1', model_spec: { name: 'GLM 5.1', traits: ['default'], privacy: 'private', capabilities: { supportsFunctionCalling: true } } },
    { id: 'qwen3-235b', model_spec: { name: 'Qwen 3 235B', privacy: 'private', capabilities: { supportsFunctionCalling: true } } },
    { id: 'llama-3.2-3b', model_spec: { name: 'Llama 3.2 3B', traits: ['fastest'], privacy: 'private', capabilities: { supportsFunctionCalling: false } } },
  ],
};
const fetchImpl = mockFetch({
  'api.venice.ai': ({ url }) => (url.endsWith('/models') ? Response.json(veniceCatalog) : openaiStream({ delayMs: d, text: 'Hier ist die Venice-Stimme mit einer dritten Idee: ein Sternbild zum Nachzeichnen.' })),
  anthropic: [
    () => anthropicStream({ delayMs: d, text: 'Gute Idee! Ich plane den **Sternen-Button** so: ein großer Knopf unten rechts, der den Nachthimmel einschaltet. Die Motive soll ChatGPT liefern.', tools: [{ id: 'tu1', name: 'task_create', args: { title: 'Drei kindgerechte Sternenmotive entwerfen', assignee: 'chatgpt' } }] }),
    () => anthropicStream({ delayMs: d, text: '@ChatGPT, kannst du die Motive übernehmen? Ich baue danach den Code:\n\n```swift\nButton(action: toggleSky) {\n  Image(systemName: "sparkles")\n}\n```' }),
    ...repeat(() => anthropicStream({ delayMs: d, text: 'Passt für mich. Ich setze es um, sobald du zustimmst.' })),
  ],
  openai: repeat(() => responsesStream({ delayMs: d, text: 'Juhu, Sterne! 🌟 Vorschläge: ein schlafender Mond, ein Komet mit Glitzerschweif und Lumis Laterne als Stern. @Grok, ist das für Zweijährige zu viel?' })),
  xai: repeat(() => responsesStream({ delayMs: d, text: 'Drei Motive sind okay, aber der Glitzerschweif sollte bei „Bewegung reduzieren“ ruhig bleiben. Sonst passt es.' })),
});

// Gemeinsames Browserfenster: echtes Chromium, falls eines da ist. Alle Adressen zeigen auf eine Beispielseite.
const PAGE = `<!doctype html><meta name="viewport" content="width=device-width"><title>Sternenladen</title><style>body{font:17px system-ui;margin:0;background:#fffaf0;color:#223}header{background:#223a7a;color:#fff;padding:22px 18px;font-size:22px;font-weight:700}main{padding:18px}button,input{font:inherit;padding:12px;border-radius:10px;border:1px solid #99a;width:100%;box-sizing:border-box;margin:6px 0}button{background:#f2b632;border:0;font-weight:600}</style><header>🌙 Sternenladen</header><main><h1>Mondlampe</h1><p>Leuchtet sanft beim Einschlafen.</p><input id="mail" placeholder="E-Mail"><input type="password" placeholder="Passwort"><button onclick="document.querySelector('h1').textContent='Willkommen, '+document.getElementById('mail').value">Anmelden</button><div style="height:900px"></div><p>Ende der Seite</p></main>`;
let BROWSER;
if (CHROME) {
  const site = Bun.serve({ port: 0, tls: selfSigned('beispiel'), fetch: () => new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } }) });
  const chrome = await startChrome({ mapTo: site.port });
  BROWSER = chrome.binding();
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { chrome.stop(); process.exit(0); });
}
const { room, connect } = makeRoom({ fetchImpl, env: { BROWSER } });
room.setKey('origin', `http://localhost:${port}`);
const sockets = new Map();

Bun.serve({
  port,
  fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === '/ws') return server.upgrade(req) ? undefined : new Response('kein WS', { status: 400 });
    if (url.pathname.startsWith('/api/files') || url.pathname.startsWith('/files/')) return room.fetch(req);
    if (/^\/vorschau\/[^/]+\/$/.test(url.pathname)) return previewPage();
    if (url.pathname.startsWith('/vorschau/')) return room.fetch(req);
    if (url.pathname.startsWith('/connect/')) return room.fetch(req);
    if (url.pathname === '/') return new Response(UI_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    if (url.pathname === '/font/bitter.woff') return new Response(fontWoff(), { headers: { 'content-type': 'font/woff' } });
    const icon = url.pathname.match(/^\/icon-(\d+)\.png$/);
    if (icon && iconPng(Number(icon[1]))) return new Response(iconPng(Number(icon[1])), { headers: { 'content-type': 'image/png' } });
    return new Response('nicht gefunden', { status: 404 });
  },
  websocket: {
    open(ws) {
      const fake = connect();
      fake.send = (text) => ws.send(text);
      sockets.set(ws, fake);
    },
    message(ws, msg) {
      if (msg === 'ping') return ws.send('pong');
      room.webSocketMessage(sockets.get(ws), String(msg));
    },
    close(ws) {
      sockets.delete(ws);
    },
  },
});
// Für Screenshots: Karten und Aufträge ohne echte Dienste zeigen (nur im Testserver).
Bun.serve({
  port: port + 1,
  fetch(req) {
    const show = new URL(req.url).searchParams.get('zeig');
    if (show === 'zugang') room.connections.begin({ service: 'cloudflare', reason: 'Protokolle des Workers ansehen', chatId: 1, agentId: 'claude' });
    if (show === 'fremd') room.connections.begin({ service: 'https://mcp.beispiel.com/mcp', reason: 'Wetterdaten', chatId: 1, agentId: 'grok' });
    if (show === 'verbunden') room.connections.store.set('connection:gitlab', { id: 'gitlab', label: 'GitLab', host: 'gitlab.com', since: Date.now(), tokens: {} });
    if (show === 'auftrag') room.saveJob(1, { ...newJob({ goal: 'Sternen-Button in der App, getestet und im Arbeitsstand', agentId: 'claude' }), state: 'wartet', pr: 12, steps: 6, spent: 0.42, wakeAt: Date.now() + 9e5, until: Date.now() + 9e5 });
    if (show === 'html') {
      const bytes = (text) => new TextEncoder().encode(text);
      const page = `<!doctype html><html lang="de"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="style.css"><title>Sterne zählen</title><h1>⭐ Sterne zählen</h1><p id="n">0 Sterne</p><button>Stern fangen</button><p><a href="https://example.com/">Mehr</a></p><img src="https://fremd.example.org/bild.png" alt=""><script>document.title = document.compatMode</script><script type="module" src="app.js"></script>`;
      const script = `const show = () => { document.querySelector('#n').textContent = (localStorage.sterne || 0) + ' Sterne'; }; document.querySelector('button').onclick = () => { localStorage.setItem('sterne', Number(localStorage.getItem('sterne')) + 1); show(); }; show(); document.body.dataset.bereit = 'ja'; try { parent.document.title; document.body.dataset.zugriff = 'ja'; } catch { document.body.dataset.zugriff = 'nein'; }`;
      return Promise.all([['sterne.html', page], ['style.css', 'body{font:18px system-ui;margin:0;padding:22px;background:linear-gradient(#1b2559,#3b2a72);color:#fff;min-height:100vh;box-sizing:border-box}button{font:600 18px system-ui;padding:14px 22px;border:0;border-radius:14px;background:#f5cd72;color:#223}a{color:#cfe}'], ['app.js', script]].map(([name, text]) => room.files.save({ name, mime: '', bytes: bytes(text), createdBy: 'claude' }))).then((files) => {
        room.addMessage('claude', 'So geht es als Code:\n```html\n<!doctype html><h1 id="a">Nur Code</h1><script>a.textContent += " läuft"</script>\n```', 'chat', [], 1);
        room.addMessage('claude', 'Hier ist das Spiel. Tipp auf „Ansehen“.', 'chat', files.map(({ id, name, mime, size }) => ({ id, name, mime, size })), 1);
        return new Response('ok');
      });
    }
    if (show === 'app') {
      // Ein Simulator, der bei jedem Tipp eine andere Farbe zeigt.
      const mac = Object.assign(new FakeMac(room, `http://localhost:${port}`), { token: 'nur-lokal' });
      const picture = (n) => btoa(unescape(encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="804" height="1748"><rect width="804" height="1748" fill="hsl(${230 + n * 40},45%,22%)"/><text x="402" y="420" font-size="64" font-family="sans-serif" fill="#fff" text-anchor="middle">Sterne zählen</text><text x="402" y="560" font-size="44" font-family="sans-serif" fill="#cde" text-anchor="middle">${n} Sterne</text><rect x="152" y="760" width="500" height="120" rx="36" fill="#f5cd72"/><text x="402" y="836" font-size="46" font-family="sans-serif" text-anchor="middle">Stern fangen</text></svg>`)));
      let n = 0;
      return sha256Hex(mac.token).then((hash) => {
        room.setKey('lab:1', { id: 'x', chatId: 1, agentId: 'claude', repo: 'florian/sterne', device: 'iPhone', hash, since: Date.now(), until: Date.now() + 9e5, status: 'startet die App', ready: false, nr: 0, app: { name: 'Sterne', version: '1.0 (3)', geraet: 'iPhone 17', system: 'iOS 26.2', hinweise: [] } });
        room.lab.changed(1);
        setTimeout(() => mac.drive((command) => { if (command?.aktion === 'tippen') n += 1; return { bild: picture(n), elemente: [{ art: 'Knopf', text: 'Stern fangen', x: 201, y: 410, b: 250, h: 60 }] }; }), 1500);
        return new Response('ok');
      });
    }
    if (show === 'hilfe') room.browser.open(1, 'claude', 'https://laden.example.com/').then(() => room.browser.handoff(1, 'claude', 'Bitte einmal anmelden')).catch(() => {});
    if (show === 'routine') room.addRoutine(1, { text: 'Prüf, ob die App läuft, und repariere sie, wenn nicht', at: '08:00' }, 'claude');
    return new Response('ok');
  },
});
console.log(`Trio-Testserver auf http://localhost:${port}`);
