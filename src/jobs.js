// Aufträge: Arbeit, die von Anfang bis Ende durchläuft, auch über viele Antworten, Wartezeiten und
// Neustarts des Servers hinweg. Je Chat höchstens einer. Gespeichert und geweckt wird in room.js.
//
//   läuft    die KIs arbeiten; ist die Warteliste leer, bekommt der Besitzer den nächsten Zug
//   wartet   bis wakeAt, z. B. auf Tests (pr: Trio sieht selbst nach, ohne eine KI zu bezahlen)
//   frage    nur Florian kann weiterhelfen; seine nächste Nachricht setzt fort
//   pause    Grenze erreicht oder Störung; seine nächste Nachricht setzt fort
export const JOB = {
  goal: 1_000,
  note: 500,
  maxWaitMinutes: 240,
  /** So oft in Folge darf ein Zug nichts tun, bevor der Auftrag anhält. */
  idle: 2,
  /** Nach Störungen beim Anbieter später noch einmal, dann anhalten. */
  retryMinutes: [2, 10, 30],
  /** Läuft ein Auftrag, sieht der Wecker so oft nach, ob er nach einem Neustart fortgesetzt werden muss. */
  watchMs: 3 * 60_000,
  /** So oft sieht Trio beim Warten auf Tests nach. */
  pollMs: 2 * 60_000,
};

export function newJob({ goal, agentId, foreign = false }) {
  return { goal: String(goal).trim().slice(0, JOB.goal), agentId, state: 'läuft', note: '', since: Date.now(), wakeAt: Date.now() + JOB.watchMs, turns: 0, cost: 0, spent: 0, steps: 0, idle: 0, fails: 0, grants: [], foreign };
}

/** Florian hat geschrieben: Ein angehaltener Auftrag läuft weiter, mit frischen Grenzen. */
export function resumed(job) {
  if (!['frage', 'pause'].includes(job.state)) return job;
  return { ...job, state: 'läuft', wakeAt: Date.now() + JOB.watchMs, turns: 0, cost: 0, idle: 0, fails: 0 };
}

/**
 * Stand nach einer Runde von Zügen.
 * @param {Array<{ worked?: boolean, failed?: boolean }>} results
 * @param {boolean} own  Zug für den Auftrag selbst (nicht Prüfung, Rückfrage, Antwort an Florian)
 * @returns {{ job: object, stopped?: string }}  stopped: Grund, warum der Auftrag anhält
 */
export function afterTurns(job, results, own = true) {
  const next = { ...job, turns: job.turns + results.length, steps: job.steps + results.length };
  if (next.state !== 'läuft') return { job: next };
  if (results.every((r) => r.failed)) {
    const minutes = JOB.retryMinutes[next.fails];
    next.fails += 1;
    if (!minutes) return { job: { ...next, state: 'pause' }, stopped: 'Es klappt gerade nicht (siehe Meldung oben).' };
    return { job: { ...next, state: 'wartet', note: 'Störung, gleich noch ein Versuch', wakeAt: Date.now() + minutes * 60_000 } };
  }
  next.fails = 0;
  next.idle = results.some((r) => r.worked) ? 0 : next.idle + (own ? 1 : 0);
  if (next.idle >= JOB.idle) return { job: { ...next, state: 'pause' }, stopped: 'Es ging nicht mehr voran.' };
  return { job: next };
}

export function jobTools() {
  return [
    {
      name: 'job_start',
      permission: 'write',
      description:
        'Beginnt einen Auftrag, der bis zum Ende durchläuft: Nach jeder Antwort bist du automatisch wieder dran, bis du ihn mit job_update abschließt. Für alles, was mehr als eine Antwort braucht (bauen, reparieren, einrichten, veröffentlichen). Nicht für Fragen und Gespräche.',
      schema: { type: 'object', properties: { goal: { type: 'string', description: 'Was am Ende fertig sein muss und woran man es erkennt' } }, required: ['goal'] },
      run(args, ctx) {
        if (!args.goal.trim()) return 'Fehler: Das Ziel fehlt.';
        ctx.job.start(args.goal);
        return 'Der Auftrag läuft. Mach jetzt den ersten Schritt.';
      },
    },
    {
      name: 'job_update',
      permission: 'write',
      description:
        'Ändert den Stand des laufenden Auftrags. „weiter“: Notiz, was erledigt ist und was als Nächstes kommt. „warten“: später automatisch fortsetzen, mit minutes, bei Tests zusätzlich pull_request (dann geht es weiter, sobald sie durch sind). „frage“: nur wenn allein die Projektleitung entscheiden kann. „fertig“: alles ist erledigt und geprüft.',
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['weiter', 'warten', 'frage', 'fertig'] },
          note: { type: 'string', description: 'ein Satz: Stand und nächster Schritt' },
          minutes: { type: 'integer', description: `nur bei warten, 1 bis ${JOB.maxWaitMinutes}` },
          pull_request: { type: 'integer', description: 'nur bei warten: Nummer, auf deren Tests gewartet wird' },
        },
        required: ['status', 'note'],
      },
      run: (args, ctx) => ctx.job.update(args),
    },
  ];
}
