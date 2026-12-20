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
  venice: {
    id: 'venice',
    name: 'Venice',
    provider: 'venice',
    defaultModel: '',
    aliases: ['venice'],
    dynamicName: true, // Name im Chat = gewähltes Modell (z. B. „GLM 5.1“)
    role: 'Zusätzliche Stimme über Venice mit frei wählbarem Modell. Bringt eine weitere, unabhängige Sicht ein.',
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
export const AGENT_ORDER = ['chatgpt', 'grok', 'venice', 'claude'];

/** Anzeigename im Chat (Venice heißt wie das gewählte Modell). */
export function agentName(id, settings) {
  return settings?.agents?.[id]?.name || AGENTS[id]?.name || id;
}

/** Zusätzliche @-Namen aus den Einstellungen, z. B. { venice: ['glm'] } bei „GLM 5.1“. */
export function mentionAliases(settings) {
  const out = {};
  for (const a of Object.values(AGENTS)) {
    if (!a.dynamicName) continue;
    const word = String(settings?.agents?.[a.id]?.name || '').toLowerCase().match(/[a-zäöüß]+/)?.[0];
    if (word && word.length >= 2) out[a.id] = [word];
  }
  return out;
}

const ALL_WORDS = ['alle', 'all', 'team', 'ihr'];

/**
 * Findet @-Erwähnungen in einem Text, in der Reihenfolge des Auftretens.
 * "@alle" zählt als alle Mitglieder. Zitierte Zeilen ("> …", z. B. beim Antworten) zählen nicht.
 * @returns {string[]} Agent-IDs ohne Dopplungen
 */
export function findMentions(text, extraAliases = {}) {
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
    const agent = Object.values(AGENTS).find((a) => a.aliases.includes(word) || extraAliases[a.id]?.includes(word));
    if (agent && !found.includes(agent.id)) found.push(agent.id);
  }
  return found;
}
