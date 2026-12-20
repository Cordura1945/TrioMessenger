// Einstieg des Workers: liefert die App aus und leitet den Chat an den Chatraum weiter.
import { ICON_SVG, iconPng } from './icon.js';
import { UI_HTML } from './ui.generated.js';

export { Room } from './room.js';

const MANIFEST = JSON.stringify({
  name: 'Trio',
  short_name: 'Trio',
  description: 'Gruppenchat mit Claude, ChatGPT und Grok',
  start_url: '/',
  display: 'standalone',
  background_color: '#11141b',
  theme_color: '#11141b',
  icons: [
    { src: '/icon-180.png', sizes: '180x180', type: 'image/png' },
    { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' },
  ],
});

function securityHeaders(host) {
  return {
    'content-security-policy': [
      "default-src 'self'",
      "script-src 'unsafe-inline'",
      "style-src 'unsafe-inline'",
      `connect-src 'self' wss://${host}`,
      "img-src 'self' data:",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      if (request.headers.get('upgrade') !== 'websocket') return new Response('Erwarte WebSocket', { status: 426 });
      // Nur die eigene Seite darf sich verbinden.
      const origin = request.headers.get('origin');
      if (origin && new URL(origin).host !== url.host) return new Response('Nicht erlaubt', { status: 403 });
      const room = env.ROOM.get(env.ROOM.idFromName('main'));
      return room.fetch(request);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Nicht erlaubt', { status: 405 });

    switch (url.pathname) {
      case '/':
        return new Response(UI_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', ...securityHeaders(url.host) } });
      case '/manifest.webmanifest':
        return new Response(MANIFEST, { headers: { 'content-type': 'application/manifest+json' } });
      case '/icon.svg':
        return new Response(ICON_SVG, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' } });
      case '/health':
        return env.ROOM.get(env.ROOM.idFromName('main')).fetch(new Request(new URL('/health', url)));
      case '/icon-180.png':
        return new Response(await iconPng(), { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' } });
      default:
        return new Response('Nicht gefunden', { status: 404 });
    }
  },
};
