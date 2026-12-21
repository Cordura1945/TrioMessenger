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
    role: 'Ideen, Texte und Gestaltung der Oberfläche. Prüft Pläne und Pull Requests aus Sicht der Nutzer.',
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
  // Weitere Venice-Plätze: gleicher Venice-Key, je ein eigenes Modell (z. B. DeepSeek, Qwen, Llama)
  ...Object.fromEntries(
    [2, 3, 4].map((n) => [
      `venice${n}`,
      {
        id: `venice${n}`,
        name: `Venice ${n}`,
        provider: 'venice',
        defaultModel: '',
        aliases: [],
        dynamicName: true,
        slot: n,
        role: 'Weitere Stimme über Venice mit eigenem Modell. Bringt eine unabhängige Sicht ein.',
      },
    ]),
  ),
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
export const AGENT_ORDER = ['chatgpt', 'grok', 'venice', 'venice2', 'venice3', 'venice4', 'claude'];
export const VENICE_SLOTS = ['venice', 'venice2', 'venice3', 'venice4'];

/** Anzeigename im Chat (Venice heißt wie das gewählte Modell). */
export function agentName(id, settings) {
  return settings?.agents?.[id]?.name || AGENTS[id]?.name || id;
}

/**
 * Wer leitet: das in den Einstellungen gewählte Mitglied, sonst Claude, sonst das nächste aktive.
 * @param {string[]} members  aktive Mitglieder des Chats
 */
export function leadAgent(members, settings) {
  return [settings?.responders, 'claude', 'chatgpt', ...VENICE_SLOTS, 'grok'].find((id) => members.includes(id)) || null;
}

const ALL_WORDS = ['alle', 'all', 'team', 'ihr'];

/**
 * @-Namen der Venice-Plätze aus dem Modellnamen, eindeutig:
 * „DeepSeek V3.2“ → @DeepSeek; „Claude Opus 4.5“ → @ClaudeOpus (weil @Claude schon vergeben ist).
 * @returns {Record<string, { word: string, label: string }>}
 */
export function dynamicMentions(settings) {
  const taken = new Set(ALL_WORDS);
  for (const a of Object.values(AGENTS)) for (const alias of a.aliases) taken.add(alias);
  const out = {};
  for (const id of AGENT_ORDER) {
    const a = AGENTS[id];
    if (!a.dynamicName) continue;
    const words = [...String(settings?.agents?.[id]?.name || a.name).matchAll(/[A-Za-zÄÖÜäöüß]+/g)].map((m) => m[0]);
    const candidates = [words[0], words.slice(0, 2).join(''), words.join(''), `${words[0] || 'Venice'}${'X'.repeat(a.slot || 1)}`];
    const own = new Set(a.aliases);
    const label = candidates.find((c) => c && c.length >= 2 && (own.has(c.toLowerCase()) || !taken.has(c.toLowerCase())));
    if (!label) continue;
    taken.add(label.toLowerCase());
    out[id] = { word: label.toLowerCase(), label };
  }
  return out;
}

/** Zusätzliche @-Namen aus den Einstellungen, z. B. { venice: ['glm'] } bei „GLM 5.1“. */
export function mentionAliases(settings) {
  return Object.fromEntries(Object.entries(dynamicMentions(settings)).map(([id, m]) => [id, [m.word]]));
}

/** So spricht man ein Mitglied mit @ an (ohne @). */
export function mentionLabel(id, settings) {
  return dynamicMentions(settings)[id]?.label || AGENTS[id]?.name || id;
}

/**
 * Findet @-Erwähnungen in einem Text, in der Reihenfolge des Auftretens.
 * "@alle" zählt als alle Mitglieder (mit all: false gar nicht). Zitierte Zeilen ("> …", z. B. beim Antworten) zählen nicht.
 * @returns {string[]} Agent-IDs ohne Dopplungen
 */
export function findMentions(text, extraAliases = {}, { all = true } = {}) {
  const found = [];
  const pattern = /@([a-zäöüß]+)/gi;
  const own = String(text || '').split('\n').filter((line) => !line.trimStart().startsWith('>')).join('\n');
  let match;
  while ((match = pattern.exec(own))) {
    const word = match[1].toLowerCase();
    if (ALL_WORDS.includes(word)) {
      if (all) for (const id of AGENT_ORDER) if (!found.includes(id)) found.push(id);
      continue;
    }
    const agent = Object.values(AGENTS).find((a) => a.aliases.includes(word) || extraAliases[a.id]?.includes(word));
    if (agent && !found.includes(agent.id)) found.push(agent.id);
  }
  return found;
}
