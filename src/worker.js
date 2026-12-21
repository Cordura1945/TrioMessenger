// Einstieg des Workers: liefert die App aus und leitet den Chat an den Chatraum weiter.
import { fontWoff, ICON_SIZES, iconPng } from './icon.js';
import { previewPage } from './preview.js';
import { UI_HTML } from './ui.generated.js';

export { Room } from './room.js';

const MANIFEST = JSON.stringify({
  name: 'Trio',
  short_name: 'Trio',
  description: 'Gruppenchat mit Claude, ChatGPT und Grok',
  start_url: '/',
  display: 'standalone',
  background_color: '#0d1330',
  theme_color: '#0d1330',
  icons: ICON_SIZES.map((s) => ({ src: `/icon-${s}.png`, sizes: `${s}x${s}`, type: 'image/png' })),
});

function securityHeaders(host) {
  return {
    'content-security-policy': [
      "default-src 'self'",
      "script-src 'unsafe-inline'",
      "style-src 'unsafe-inline'",
      `connect-src 'self' wss://${host}`,
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      "frame-src 'self'",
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

    if (url.pathname.startsWith('/api/files')) {
      const origin = request.headers.get('origin');
      if (origin && new URL(origin).host !== url.host) return new Response('Nicht erlaubt', { status: 403 });
      return env.ROOM.get(env.ROOM.idFromName('main')).fetch(request);
    }

    // Der Mac bei GitHub, auf dem eine App im Simulator läuft (src/applab.js). Er weist sich dort aus.
    if (url.pathname.startsWith('/labor/')) {
      if (Number(request.headers.get('content-length') || 0) > 8_000_000) return new Response('Zu groß', { status: 413 });
      return env.ROOM.get(env.ROOM.idFromName('main')).fetch(request);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Nicht erlaubt', { status: 405 });

    // Anmeldung bei verbundenen Diensten (src/connections.js). Geschützt durch die zufällige Anfrage-Nummer.
    if (url.pathname.startsWith('/connect/')) return env.ROOM.get(env.ROOM.idFromName('main')).fetch(request);

    if (/^\/vorschau\/[^/]+\/$/.test(url.pathname)) return previewPage();
    if (url.pathname.startsWith('/files/') || url.pathname.startsWith('/vorschau/')) return env.ROOM.get(env.ROOM.idFromName('main')).fetch(request);

    switch (url.pathname) {
      case '/':
        return new Response(UI_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', ...securityHeaders(url.host) } });
      case '/manifest.webmanifest':
        return new Response(MANIFEST, { headers: { 'content-type': 'application/manifest+json' } });
      case '/font/bitter.woff': {
        const font = fontWoff();
        if (!font) return new Response('Nicht gefunden', { status: 404 });
        return new Response(font, { headers: { 'content-type': 'font/woff', 'cache-control': 'public, max-age=31536000, immutable' } });
      }
      case '/health':
        return env.ROOM.get(env.ROOM.idFromName('main')).fetch(new Request(new URL('/health', url)));
      default: {
        const icon = url.pathname.match(/^\/icon-(\d+)\.png$/);
        const png = icon && iconPng(Number(icon[1]));
        if (png) return new Response(png, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' } });
        return new Response('Nicht gefunden', { status: 404 });
      }
    }
  },
};
