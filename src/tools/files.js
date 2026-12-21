// Anhänge aus dem Chat öffnen, auch ältere (Bilder gehen danach als Bild an das Modell), und eigene Dateien schicken.
const MAX_CHARS = 200_000;
const ENDINGS = /\.(html?|css|m?js|json|svg|md|txt|csv|xml|py|swift|ts|sh|ya?ml)$/i;

export function fileTools() {
  return [
    {
      name: 'file_open',
      permission: 'read',
      description:
        'Öffnet einen Anhang aus diesem Chat, auch einen älteren ([Anhang: Name, Größe] im Verlauf). Bilder und Video-Standbilder siehst du danach selbst, Textdateien bekommst du als Text.',
      schema: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Dateiname wie im Verlauf' } },
        required: ['name'],
      },
      run: (args, ctx) => ctx.openFile(String(args.name || '').trim()),
    },
    {
      name: 'file_create',
      permission: 'write',
      description:
        'Schickt eine Textdatei als Anhang deiner Nachricht. Für alles, was als Datei gebraucht wird, vor allem HTML: Webseiten, kleine Spiele, Rechner und Entwürfe haben im Chat eine Vorschau zum Ausprobieren. HTML am besten vollständig in einer Datei und passend für Handybreite; gehören mehrere Dateien zusammen, schick alle in derselben Nachricht. Derselbe Name noch einmal ersetzt die Datei.',
      schema: {
        type: 'object',
        properties: { name: { type: 'string', description: 'z. B. mondkarte.html' }, content: { type: 'string', description: 'vollständiger Inhalt' } },
        required: ['name', 'content'],
      },
      async run(args, ctx) {
        const name = args.name.trim();
        if (!ENDINGS.test(name) || /[/\\]/.test(name)) return 'Fehler: Bitte ein einfacher Dateiname mit Endung, z. B. seite.html, style.css, notizen.md.';
        if (!args.content.trim() || args.content.length > MAX_CHARS) return `Fehler: Der Inhalt braucht 1 bis ${MAX_CHARS.toLocaleString('de-DE')} Zeichen.`;
        ctx.step(`schreibt ${name}`);
        const file = await ctx.attach({ filename: name, mimeType: '', bytes: new TextEncoder().encode(args.content) }, { replace: true });
        return `${file.name} hängt an deiner Nachricht. Schreib den Inhalt nicht noch einmal in den Text.`;
      },
    },
  ];
}
