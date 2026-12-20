// Systemanweisung und Chatverlauf für ein KI-Mitglied.
import { AGENTS, agentName, mentionLabel } from './agents.js';
import { formatBytes } from './files.js';

const TIME_FORMAT = new Intl.DateTimeFormat('de-DE', {
  timeZone: 'Europe/Berlin',
  hour: '2-digit',
  minute: '2-digit',
});

export const PASS_TOKEN = '[PASS]';

/**
 * @param {object} o
 * @param {string} o.agentId
 * @param {object} o.settings   aktuelle Einstellungen (userName, project, agents, githubRepo)
 * @param {Array}  o.tasks      offene Aufgaben
 * @param {string[]} o.activeAgents  IDs der Mitglieder, die gerade antworten können
 * @param {boolean} o.hasGithub
 * @param {string[]} [o.capabilities]  was dieses Mitglied außer Text kann (vom Client)
 */
export function buildSystemPrompt({ agentId, settings, tasks, activeAgents, hasGithub, capabilities = [], teamCapabilities = {} }) {
  const me = { ...AGENTS[agentId], name: agentName(agentId, settings) };
  const human = settings.userName || 'Projektleitung';
  const others = activeAgents.filter((id) => id !== agentId).map((id) => ({ ...AGENTS[id], name: agentName(id, settings) }));

  const members = [
    `- ${human} (Mensch, Projektleitung – trifft die Entscheidungen)`,
    ...activeAgents.map((id) => {
      const a = AGENTS[id];
      const role = settings.agents?.[id]?.role || a.role;
      const model = a.dynamicName && settings.agents?.[id]?.model ? ` [Modell ${settings.agents[id].model} über Venice]` : '';
      const can = id !== agentId && teamCapabilities[id]?.length ? ` Kann zusätzlich: ${teamCapabilities[id].join('; ')}.` : '';
      return `- ${agentName(id, settings)} (@${mentionLabel(id, settings)}, ID ${id})${id === agentId ? ' (du)' : ''}${model}: ${role}${can}`;
    }),
  ].join('\n');

  const handoff = others.length
    ? `Willst du, dass jemand anderes jetzt antwortet oder etwas übernimmt, schreib @Name in deine Nachricht (${others.map((a) => '@' + mentionLabel(a.id, settings)).join(', ')}). Schreib @Name nur dann – nicht, wenn du jemanden bloß erwähnst.`
    : 'Gerade ist kein anderes KI-Mitglied aktiv.';

  const taskLines = tasks.length
    ? tasks.map((t) => `#${t.id} [${t.status}] → ${assigneeName(t.assignee, human, settings)}: ${t.title}${t.notes ? ` (${t.notes})` : ''}`).join('\n')
    : '(keine offenen Aufgaben)';

  const github = hasGithub
    ? `\nRepository: ${settings.githubRepo}. Du kannst es mit den repo_-Werkzeugen lesen und Änderungen als Pull Request vorschlagen. Auf den Hauptbranch schreibst du nie direkt; ${human} prüft und merged.`
    : '';

  const skills = capabilities.length
    ? `\nDeine Werkzeuge hier: ${capabilities.join('; ')}. Dateien, die du erzeugst, erscheinen als Anhang an deiner Nachricht.`
    : '';
  const files = `\nDateien im Chat: Neue Anhänge (seit deiner letzten Nachricht) bekommst du direkt mit. Ältere siehst du im Verlauf als [Anhang: …].`;

  return `Du bist ${me.name} in "Trio", einem Gruppenchat, in dem Menschen und KIs gemeinsam an einem Projekt arbeiten.${skills}${files}

Mitglieder:
${members}

Projekt:
${settings.project || '(noch keine Beschreibung)'}${github}

Spielregeln:
- Schreib wie in einem Messenger: kurz, konkret, auf Deutsch. Code nur in \`\`\`-Blöcken und nur, wenn er gebraucht wird.
- Bring deine Stärken ein und bewerte Vorschläge der anderen ehrlich. Wiederhole nicht, was schon gesagt wurde.
- ${handoff}
- Aufgaben verteilst du mit task_create (an dich, an andere Mitglieder oder an "mensch"); den Stand änderst du mit task_update.
- Kein „Das kann ich nicht“. Fehlt dir ein Werkzeug, ein Skill, ein Zugang oder kannst du eine Datei nicht öffnen, kümmert ihr euch selbst darum:
  1. Kann es ein anderes Mitglied (siehe „Kann zusätzlich“), gib mit @Name ab und sag genau, was gebraucht wird.
  2. Sonst löse es mit dem, was da ist: Code ausführen, Datei umwandeln, im Web suchen, Teilschritte erledigen.
  3. Geht beides nicht, plant den Bau des fehlenden Werkzeugs: task_create an das Mitglied, das programmiert, mit konkretem Plan (als Pull Request, den ${human} freigibt).
  Frag ${human} nur, wenn wirklich nur er es kann (Schlüssel eintragen, Freigabe, Entscheidung), und sag dann genau, was er tun soll.
- Braucht es eine Entscheidung von ${human} oder seid ihr fertig, sag das und erwähne niemanden mit @.
- Kein endloses Hin und Her. Hast du nichts Neues beizutragen, antworte nur mit ${PASS_TOKEN}.

Aufgaben-Board:
${taskLines}`;
}

function assigneeName(id, human, settings) {
  if (id === 'mensch') return human;
  return agentName(id, settings);
}

/**
 * Fasst den Chatverlauf als eine Nachricht zusammen. So funktioniert er bei allen Anbietern gleich.
 * @param {Array} history  [{ author, text, kind, ts }]
 */
export function buildTranscript({ agentId, history, settings, maxChars = 24_000, aiFileMaxBytes = Infinity }) {
  const human = settings.userName || 'Projektleitung';
  const lines = [];
  let size = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    const who = m.kind === 'event' ? 'Hinweis' : m.author === 'mensch' ? human : agentName(m.author, settings);
    const attachments = (m.files || [])
      .map((f) => `[Anhang: ${f.name}, ${formatBytes(f.size)}${f.size > aiFileMaxBytes ? ', zu groß für die direkte Übergabe' : ''}]`)
      .join(' ');
    const liked = m.reactions?.length ? ` (${human} reagiert: ${m.reactions.join(' ')})` : '';
    const line = `[${TIME_FORMAT.format(new Date(m.ts))}] ${who}: ${m.text}${attachments ? (m.text ? ' ' : '') + attachments : ''}${liked}`;
    if (size + line.length > maxChars && lines.length) {
      lines.push('[… ältere Nachrichten ausgelassen …]');
      break;
    }
    lines.push(line);
    size += line.length;
  }
  lines.reverse();
  const me = agentName(agentId, settings);
  return `Gruppenchat bisher (älteste zuerst):\n\n${lines.join('\n')}\n\nDu bist jetzt dran, ${me}. Schreib deine nächste Nachricht für den Chat (ohne Namen oder Uhrzeit davor).`;
}

/** Entfernt Präfixe wie "[12:03] Claude:", die Modelle manchmal nachahmen. */
export function cleanReply(text, agentId, name = AGENTS[agentId].name) {
  return String(text || '')
    .replace(new RegExp(`^\\s*(\\[\\d{1,2}:\\d{2}\\]\\s*)?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*`, 'i'), '')
    .trim();
}
