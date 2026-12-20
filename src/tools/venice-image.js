// Bilder erzeugen über Venice (/image/generate). Nur für Mitglieder, die über einen Venice-Key laufen.
// Kostet Venice-Guthaben → Freigabe-Kategorie „kostenpflichtig“.
export function veniceImageTools() {
  return [
    {
      name: 'bild_erzeugen',
      permission: 'paid',
      description:
        'Erzeugt ein Bild über Venice und hängt es an deine Nachricht an. Beschreibe Motiv, Stil, Farben und Bildaufbau auf Englisch möglichst genau. Familienfreundlich (Safe Mode ist an).',
      schema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Bildbeschreibung, am besten auf Englisch' },
        },
        required: ['prompt'],
      },
      async run(args, ctx) {
        const prompt = String(args.prompt || '').trim();
        if (!prompt) return 'Fehler: Bildbeschreibung fehlt.';
        const image = await ctx.client.generateImage({ prompt, signal: ctx.signal });
        const ref = await ctx.attach(image);
        ctx.note(`🎨 ${ctx.agentName} hat ein Bild erzeugt (${image.model}).`);
        return `Bild erzeugt und an deine Nachricht angehängt (${ref.name}).`;
      },
    },
  ];
}
