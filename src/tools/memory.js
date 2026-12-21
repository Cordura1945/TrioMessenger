// Gemeinsames Gedächtnis des Teams und Suche im Chatverlauf.
export const MEMORY_LIMITS = { entry: 500, count: 80 };

export function memoryTools() {
  return [
    {
      name: 'memory_add',
      description:
        'Merkt sich dauerhaft einen Satz für alle KIs. Nur was länger gilt: Vorlieben der Projektleitung (scope „person“, gilt in allen Chats) oder Entscheidungen und Stolperfallen eines Projekts (scope „projekt“, nur dort sichtbar). Keine Zugangsdaten, keine Zwischenstände, nichts Doppeltes.',
      schema: { type: 'object', properties: { text: { type: 'string', description: 'ein klarer, für sich verständlicher Satz' }, scope: { type: 'string', enum: ['person', 'projekt'] } }, required: ['text', 'scope'] },
      run(args, ctx) {
        const entry = ctx.memory.add(String(args.text || '').trim(), args.scope);
        ctx.note(`🧠 ${ctx.agentName} hat sich gemerkt: ${entry.text}`);
        return `Gemerkt als M${entry.id}.`;
      },
    },
    {
      name: 'memory_forget',
      permission: 'write',
      description: 'Löscht einen Eintrag aus dem Gedächtnis, der nicht mehr stimmt. Bei Änderungen: alten löschen, neuen anlegen.',
      schema: { type: 'object', properties: { id: { type: 'integer', description: 'Nummer ohne M' } }, required: ['id'] },
      run(args, ctx) {
        const entry = ctx.memory.remove(args.id);
        if (!entry) return `M${args.id} gibt es nicht.`;
        ctx.note(`🧠 ${ctx.agentName} hat aus dem Gedächtnis gelöscht: ${entry.text}`);
        return 'Gelöscht.';
      },
    },
    {
      name: 'chat_search',
      permission: 'read',
      description: 'Sucht im gesamten Verlauf dieses Chats, auch in Nachrichten, die du nicht mehr siehst. Alle Wörter müssen vorkommen.',
      schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      run(args, ctx) {
        const words = String(args.query || '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
        if (!words.length) return 'Fehler: Suchwort fehlt.';
        ctx.step(`sucht im Verlauf: ${words.join(' ')}`);
        const hits = ctx.searchChat(words);
        return hits.length ? `${hits.length} Treffer (neueste zuerst):\n${hits.join('\n')}` : 'Nichts gefunden.';
      },
    },
  ];
}
