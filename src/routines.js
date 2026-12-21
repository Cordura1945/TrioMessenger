// Routinen: Arbeit, die Trio von selbst beginnt. Entweder ein Auftrag nach Zeitplan oder ein Wächter,
// der die Tests des Projekts beobachtet und erst bei Rot eine KI weckt (Nachsehen kostet nichts).
export const ROUTINE = { count: 10, minMinutes: 60, text: 1_000, watchMinutes: 20, retryMinutes: 10 };

const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
/** Uhrzeit in Berlin als wäre sie UTC. */
function berlin(ts) {
  const p = Object.fromEntries(parts.formatToParts(ts).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

/** Nächster Termin nach `now`. days: 1 = Montag … 7 = Sonntag, leer = jeden Tag. */
export function nextTime({ every, at, days = [] }, now = Date.now()) {
  if (every) return now + every * 60_000;
  const [hour, minute] = at.split(':').map(Number);
  const today = new Date(berlin(now));
  for (let i = 0; i < 9; i++) {
    const local = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i, hour, minute);
    if (days.length && !days.includes(new Date(local).getUTCDay() || 7)) continue;
    // Zweimal annähern, damit es auch am Tag der Zeitumstellung stimmt.
    let ts = local - (berlin(local) - local);
    ts = local - (berlin(ts) - ts);
    if (ts > now) return ts;
  }
  throw new Error('Kein passender Termin.');
}

/** Angaben einer KI prüfen → Routine ohne Nummer. */
export function cleanRoutine({ text = '', every_minutes: every, at, weekdays = [], watch_tests: watch }) {
  if (watch) return { kind: 'tests', text: 'Tests des Projekts beobachten', every: ROUTINE.watchMinutes };
  const goal = text.trim();
  if (!goal || goal.length > ROUTINE.text) throw new Error(`Es fehlt, was getan werden soll (höchstens ${ROUTINE.text} Zeichen).`);
  if (Boolean(every) === Boolean(at)) throw new Error('Gib entweder every_minutes oder at an.');
  if (every && every < ROUTINE.minMinutes) throw new Error(`Höchstens alle ${ROUTINE.minMinutes} Minuten.`);
  if (at && !/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new Error('Die Uhrzeit braucht die Form 08:30.');
  const days = [...new Set(weekdays)].filter((d) => d >= 1 && d <= 7).sort();
  return { kind: 'auftrag', text: goal, ...(every ? { every } : { at, days }) };
}

const DAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
export function describeRoutine(r) {
  if (r.kind === 'tests') return 'laufend, meldet sich nur bei roten Tests';
  if (r.at) return `${r.days?.length ? r.days.map((d) => DAYS[d - 1]).join(', ') : 'täglich'} um ${r.at} Uhr`;
  return r.every % 60 ? `alle ${r.every} Minuten` : r.every === 60 ? 'jede Stunde' : `alle ${r.every / 60} Stunden`;
}

export function routineTools() {
  return [
    {
      name: 'routine_set',
      permission: 'write',
      description: 'Legt etwas an, das Trio künftig von selbst beginnt: einen Auftrag nach Zeitplan (text mit every_minutes oder at) oder den Wächter für die Tests des Projekts (watch_tests), der eine KI weckt, sobald sie rot werden. Nur, wenn die Projektleitung etwas Wiederkehrendes will oder es klar zum Auftrag gehört.',
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'vollständiger Auftrag, ohne den Chat verständlich' },
          every_minutes: { type: 'integer', description: `mindestens ${ROUTINE.minMinutes}` },
          at: { type: 'string', description: 'Uhrzeit in Deutschland, z. B. 08:30' },
          weekdays: { type: 'array', items: { type: 'integer' }, description: 'nur mit at: 1 = Montag … 7 = Sonntag, leer = täglich' },
          watch_tests: { type: 'boolean' },
        },
      },
      run: (args, ctx) => ctx.routines.add(args),
    },
    {
      name: 'routine_remove',
      permission: 'write',
      description: 'Beendet eine Routine dieses Chats.',
      schema: { type: 'object', properties: { id: { type: 'integer', description: 'Nummer ohne R' } }, required: ['id'] },
      run: (args, ctx) => ctx.routines.remove(args.id),
    },
  ];
}
