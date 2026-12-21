// Lokaler Testserver: echte Oberfläche + echter Chatraum, nur die KI-Antworten sind simuliert.
// Aufruf: bun test/serve.js [port]
import { iconPng, fontWoff } from '../src/icon.js';
import { UI_HTML } from '../src/ui.generated.js';
import { newJob } from '../src/jobs.js';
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
    if (show === 'hilfe') room.browser.open(1, 'claude', 'https://laden.example.com/').then(() => room.browser.handoff(1, 'claude', 'Bitte einmal anmelden')).catch(() => {});
    if (show === 'routine') room.addRoutine(1, { text: 'Prüf, ob die App läuft, und repariere sie, wenn nicht', at: '08:00' }, 'claude');
    return new Response('ok');
  },
});
console.log(`Trio-Testserver auf http://localhost:${port}`);
