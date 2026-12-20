// Die KI-Mitglieder der Gruppe. Name, Anbieter und Standard-Rolle stehen hier;
// Modell, Rolle und Anmeldung lassen sich in den Einstellungen der App ändern.

export const AGENTS = {
  claude: {
    id: 'claude',
    name: 'Claude',
    provider: 'anthropic',
    defaultModel: 'claude-opus-5-5',
    aliases: ['claude', 'anthropic'],
    role: 'Logik, Architektur, Programmieren und Code-Reviews. Prüft Ideen auf Machbarkeit und baut sie sauber um.',
  },
  chatgpt: {
    id: 'chatgpt',
    name: 'ChatGPT',
    provider: 'openai',
    defaultModel: 'gpt-6.3-astra',
    aliases: ['chatgpt', 'gpt', 'openai', 'codex'],
    role: 'Kreative Ideen, Vorlagen, kindgerechte Texte und verspielte Gestaltung.',
  },
  grok: {
    id: 'grok',
    name: 'Grok',
    provider: 'xai',
    defaultModel: 'grok-4.7',
    aliases: ['grok', 'xai'],
    role: 'Zweite Meinung: hinterfragt Ideen, findet Schwachstellen und bringt frische Perspektiven ein.',
  },
};

/** Reihenfolge, wenn mehrere angesprochen werden: erst Ideen, dann Gegencheck, dann Umsetzung. */
export const AGENT_ORDER = ['chatgpt', 'grok', 'claude'];

const ALL_WORDS = ['alle', 'all', 'team', 'ihr'];

/**
 * Findet @-Erwähnungen in einem Text, in der Reihenfolge des Auftretens.
 * "@alle" zählt als alle Mitglieder. Zitierte Zeilen ("> …", z. B. beim Antworten) zählen nicht.
 * @returns {string[]} Agent-IDs ohne Dopplungen
 */
export function findMentions(text) {
  const found = [];
  const pattern = /@([a-zäöüß]+)/gi;
  const own = String(text || '').split('\n').filter((line) => !line.trimStart().startsWith('>')).join('\n');
  let match;
  while ((match = pattern.exec(own))) {
    const word = match[1].toLowerCase();
    if (ALL_WORDS.includes(word)) {
      for (const id of AGENT_ORDER) if (!found.includes(id)) found.push(id);
      continue;
    }
    const agent = Object.values(AGENTS).find((a) => a.aliases.includes(word));
    if (agent && !found.includes(agent.id)) found.push(agent.id);
  }
  return found;
}
