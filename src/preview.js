// Vorschau von HTML aus dem Chat. Die Oberfläche lädt /vorschau/{datei}/ in einen Rahmen und schickt den Inhalt
// per postMessage hinein. So läuft er abgeschottet (CSP sandbox, eigene Herkunft): kein Zugriff auf Chat,
// Anmeldung oder Speicher von Trio. Weitere Dateien derselben Nachricht (style.css, app.js) liegen unter
// /vorschau/{datei}/{name}, siehe serveFile in room.js.

/** Läuft im Rahmen, bevor die Seite hineingeschrieben wird. */
function start() {
  // Ohne eigene Herkunft wirft der Browser bei localStorage einen Fehler, viele kleine Seiten brauchen es aber.
  // Ersatz im Arbeitsspeicher: gilt, solange die Vorschau offen ist.
  const memory = () => {
    const items = new Map();
    const api = {
      getItem: (key) => (items.has(String(key)) ? items.get(String(key)) : null),
      setItem: (key, value) => void items.set(String(key), String(value)),
      removeItem: (key) => void items.delete(String(key)),
      clear: () => items.clear(),
      key: (i) => [...items.keys()][i] ?? null,
    };
    return new Proxy(api, {
      get: (_, key) => (key === 'length' ? items.size : (api[key] ?? items.get(key))),
      set: (_, key, value) => (api.setItem(key, value), true),
      deleteProperty: (_, key) => (items.delete(key), true),
    });
  };
  for (const name of ['localStorage', 'sessionStorage']) Object.defineProperty(window, name, { value: memory(), configurable: true });
  addEventListener('message', ({ source, data }) => {
    if (source !== parent || typeof data?.vorschau !== 'string') return;
    document.open();
    // Fremde Seiten gehören nicht in den Rahmen, sondern in den Browser.
    addEventListener('click', ({ target }) => {
      const link = target.closest?.('a[href]');
      if (link && /^https?:/.test(link.protocol) && link.origin !== location.origin) link.target = '_blank';
    }, true);
    document.write(data.vorschau);
    document.close();
  });
  parent.postMessage('vorschau-bereit', '*');
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>Vorschau</title><script>(${start})()</script>`;

export function previewPage() {
  return new Response(PAGE, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "sandbox allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock; frame-ancestors 'self'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    },
  });
}
