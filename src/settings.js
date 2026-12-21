// Einstellungen eines Chatraums: Standardwerte, Grenzen, Prüfung und Umstellung alter Stände.
// Reine Funktionen ohne Speicher – room.js liest und schreibt nur das Ergebnis.
import { AGENTS, agentName } from './agents.js';

/** Zu lange Texte werden abgelehnt, nie still gekürzt. */
export const LIMITS = { project: 20_000, role: 4_000, style: 2_000, message: 32_000 };

/**
 * Freigabe-Politik (Einstellungen → Freigaben):
 *   providerRequests: 'never' | 'turn' | 'always'  – vor KI-Anfragen fragen?
 *   tasks / memory / github / paid: 'auto' | 'ask'  – Werkzeuge der KIs
 */
export const DEFAULT_APPROVALS = { providerRequests: 'never', tasks: 'auto', memory: 'auto', github: 'ask', paid: 'ask' };
const APPROVAL_CHOICES = { providerRequests: ['never', 'turn', 'always'], tasks: ['auto', 'ask'], memory: ['auto', 'ask'], github: ['auto', 'ask'], paid: ['auto', 'ask'] };

/** Denkstufe: wie gründlich eine KI vor der Antwort nachdenkt. 'auto' = Standard des Modells. */
export const EFFORTS = ['low', 'auto', 'high', 'xhigh'];

const DEFAULT_STYLE =
  'Einfach und kurz. Zuerst das Ergebnis, dann höchstens das Nötigste dazu. Fachbegriffe vermeiden oder in Klammern kurz erklären. Am Ende sagen, was ich als Nächstes tun soll, falls ich etwas tun muss.';

export const DEFAULT_SETTINGS = {
  userName: '',
  project:
    'Gruppenchat, in dem ein Mensch (Projektleitung) mit Claude, ChatGPT und Grok zusammenarbeitet. Läuft als Cloudflare Worker. Aktuell: Optik der Oberfläche und fehlende Werkzeuge.',
  style: DEFAULT_STYLE,
  githubRepo: 'Cordura1945/TrioMessenger',
  responders: 'claude',
  codeReview: true,
  maxTurns: 8,
  maxTokens: 16_000,
  approvals: DEFAULT_APPROVALS,
  agents: Object.fromEntries(
    Object.values(AGENTS).map((a) => [
      a.id,
      { enabled: !a.dynamicName, model: a.defaultModel, role: a.role, authType: 'apiKey', effort: 'high', canWrite: a.id === 'claude', ...(a.dynamicName ? { name: a.name } : {}) },
    ]),
  ),
};

/** Gespeicherten Stand mit den Standardwerten auffüllen. */
export function withDefaults(saved) {
  const agents = {};
  for (const id of Object.keys(AGENTS)) agents[id] = { ...DEFAULT_SETTINGS.agents[id], ...(saved?.agents?.[id] || {}) };
  return { ...DEFAULT_SETTINGS, ...saved, approvals: { ...DEFAULT_APPROVALS, ...(saved?.approvals || {}) }, agents };
}

/**
 * Änderung aus der App prüfen und übernehmen. Wirft bei zu langen Texten, dann bleibt alles beim Alten.
 * @param {(provider: string) => string[]} authTypes  erlaubte Anmeldearten je Anbieter
 */
export function applyPatch(current, patch, authTypes) {
  const next = { ...current, agents: { ...current.agents } };
  const text = (key, label, value) => {
    if (value.length > LIMITS[key]) throw tooLong(label, value, LIMITS[key]);
    return value;
  };
  if (typeof patch.userName === 'string') next.userName = patch.userName.trim().slice(0, 40);
  if (typeof patch.project === 'string') next.project = text('project', 'Die Projektbeschreibung', patch.project);
  if (typeof patch.style === 'string') next.style = text('style', 'Die Beschreibung, wie die KIs schreiben sollen,', patch.style.trim());
  if (typeof patch.githubRepo === 'string') {
    const repo = patch.githubRepo.trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
    next.githubRepo = /^[\w.-]+\/[\w.-]+$/.test(repo) || repo === '' ? repo : current.githubRepo;
  }
  if (patch.responders === 'alle' || AGENTS[patch.responders]) next.responders = patch.responders;
  if (typeof patch.codeReview === 'boolean') next.codeReview = patch.codeReview;
  if (Number.isFinite(patch.maxTurns)) next.maxTurns = Math.max(1, Math.min(20, Math.round(patch.maxTurns)));
  if (Number.isFinite(patch.maxTokens)) next.maxTokens = Math.max(MIN_TOKENS, Math.min(64_000, Math.round(patch.maxTokens)));
  if (patch.approvals && typeof patch.approvals === 'object') {
    next.approvals = { ...current.approvals };
    for (const [key, value] of Object.entries(patch.approvals)) if (APPROVAL_CHOICES[key]?.includes(value)) next.approvals[key] = value;
  }
  for (const [id, p] of Object.entries(patch.agents || {})) {
    if (!AGENTS[id] || !p) continue;
    const a = { ...current.agents[id] };
    if (typeof p.enabled === 'boolean') a.enabled = p.enabled;
    if (typeof p.model === 'string' && p.model.trim()) a.model = p.model.trim().slice(0, 100);
    if (AGENTS[id].dynamicName && typeof p.name === 'string' && p.name.trim()) a.name = p.name.trim().slice(0, 40);
    if (typeof p.canWrite === 'boolean') a.canWrite = p.canWrite;
    if (EFFORTS.includes(p.effort)) a.effort = p.effort;
    if (typeof p.role === 'string') a.role = text('role', `Die Rolle von ${agentName(id, current)}`, p.role) || AGENTS[id].role;
    if (typeof p.authType === 'string' && authTypes(AGENTS[id].provider).includes(p.authType)) a.authType = p.authType;
    next.agents[id] = a;
  }
  return next;
}

/** Nachdenken zählt bei den Anbietern zur Antwortlänge: Darunter bliebe oft kein Platz für die Antwort. */
export const MIN_TOKENS = 8_000;

/** Frühere Standardtexte: Nur wer sie nie geändert hat, bekommt die neuen. */
const OLD_DEFAULTS = {
  chatgptRole: 'Kreative Ideen, Vorlagen, kindgerechte Texte und verspielte Gestaltung.',
  project:
    'LUMI – eine iOS-App für Kinder von 2 bis 7 Jahren mit der Eule Lumi: Live-Gespräche, Gute-Nacht-Geschichten und ein Elternbereich. Kindgerecht, ruhig und datensparsam. Gebaut wird ohne Mac über GitHub Actions.',
  maxTurns: 6,
  maxTokens: 4096,
};

/**
 * Einmalige Umstellungen gespeicherter Einstellungen. Jede läuft genau einmal (Schlüssel „migration:…“).
 * Eigene Texte und Werte bleiben unberührt.
 */
export const MIGRATIONS = {
  ordnung(saved) {
    if (saved.responders === 'alle') saved.responders = DEFAULT_SETTINGS.responders;
    if (saved.agents?.chatgpt?.role === OLD_DEFAULTS.chatgptRole) saved.agents.chatgpt.role = AGENTS.chatgpt.role;
    if (saved.project === OLD_DEFAULTS.project && saved.githubRepo?.toLowerCase() === DEFAULT_SETTINGS.githubRepo.toLowerCase()) saved.project = DEFAULT_SETTINGS.project;
  },
  leistung(saved) {
    if (saved.maxTurns === OLD_DEFAULTS.maxTurns) saved.maxTurns = DEFAULT_SETTINGS.maxTurns;
    if (saved.maxTokens === OLD_DEFAULTS.maxTokens || saved.maxTokens < MIN_TOKENS) saved.maxTokens = DEFAULT_SETTINGS.maxTokens;
  },
};

export function tooLong(what, text, limit, tip = '') {
  const n = (value) => value.toLocaleString('de-DE');
  return new Error(`${what} ist zu lang (${n(text.length)} von höchstens ${n(limit)} Zeichen) und wurde nicht übernommen.${tip ? ` ${tip}` : ''}`);
}
