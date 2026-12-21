// Lokaler Testserver: echte Oberfläche + echter Chatraum, nur die KI-Antworten sind simuliert.
// Aufruf: bun test/serve.js [port]
import { iconPng, fontWoff } from '../src/icon.js';
import { UI_HTML } from '../src/ui.generated.js';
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

const { room, connect } = makeRoom({ fetchImpl });
const sockets = new Map();

Bun.serve({
  port,
  fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === '/ws') return server.upgrade(req) ? undefined : new Response('kein WS', { status: 400 });
    if (url.pathname.startsWith('/api/files') || url.pathname.startsWith('/files/')) return room.fetch(req);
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
console.log(`Trio-Testserver auf http://localhost:${port}`);
