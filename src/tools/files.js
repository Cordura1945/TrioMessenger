// Anhänge aus dem Chat öffnen, auch ältere. Bilder gehen danach als Bild an das Modell.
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
  ];
}
