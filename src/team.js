// Wer ist wann dran, und warum? Reine Ablauflogik des Teams, ohne Speicher und Netz.
//
// Ein Zug (turn) ist { id, why, from?, pr? }. „why“ sagt der KI, was von ihr erwartet wird:
//   user      Florian hat sie angesprochen
//   opinion   mehrere gefragt: unabhängige Meinung, gleichzeitig mit den anderen
//   conclude  Leitung fasst die Meinungen zusammen
//   delegated die Leitung hat etwas abgegeben
//   return    die Ergebnisse sind da, die Leitung schließt ab
//   asked     ein Mitglied braucht etwas von der Leitung
//   review    eine zweite KI prüft einen Pull Request
//   fix       wer den Code schrieb, arbeitet die Prüfung ein und berichtet
//   job       ein Auftrag ist noch nicht fertig, der nächste Schritt ist dran (siehe jobs.js)
//   connected Florian hat einen Zugang erteilt, auf den die KI gewartet hat
import { AGENT_ORDER } from './agents.js';

/** Züge, die gleichzeitig laufen dürfen: Sie hängen nicht voneinander ab. */
const PARALLEL = ['opinion', 'delegated'];

/** Erste Züge nach einer Nachricht von Florian. */
export function openingTurns(targets, lead) {
  if (targets.length < 2) return targets.map((id) => ({ id, why: 'user' }));
  const concludes = targets.includes(lead);
  const others = targets.filter((id) => !concludes || id !== lead);
  const turns = others.map((id) => ({ id, why: 'opinion', from: concludes ? lead : undefined }));
  return concludes ? [...turns, { id: lead, why: 'conclude' }] : turns;
}

/** Nimmt die nächsten Züge vom Anfang der Liste: alle, die gleichzeitig laufen können, sonst einen. */
export function takeBatch(queue, max = Infinity) {
  if (!queue.length) return [];
  let n = 1;
  if (PARALLEL.includes(queue[0].why)) while (n < queue.length && queue[n].why === queue[0].why) n += 1;
  return queue.splice(0, Math.min(n, Math.max(1, max)));
}

/**
 * Züge, die aus einer Antwort folgen, direkt in die Liste einsortieren.
 * @param {object[]} queue     noch offene Züge (wird verändert)
 * @param {object} turn        der gerade beendete Zug
 * @param {object} o
 * @param {string[]} o.wanted  Mitglieder, die in der Antwort gerufen wurden (@Name oder Aufgabe)
 * @param {string[]} o.members aktive Mitglieder
 * @param {string} o.lead      wer leitet
 * @param {number} [o.pr]      Pull Request, der in diesem Zug entstand oder geändert wurde
 * @param {string} [o.reviewer] wer ihn prüfen soll (null = keine Prüfung)
 */
export function followUps(queue, turn, { wanted, members, lead, pr, reviewer }) {
  const called = wanted.filter((id) => members.includes(id) && id !== turn.id);
  if (pr && reviewer) {
    put(queue, { id: reviewer, why: 'review', from: turn.id, pr });
    put(queue, { id: turn.id, why: 'fix', from: reviewer, pr });
  }
  if (turn.id === lead) {
    const helpers = called.filter((id) => !(pr && id === reviewer));
    if (!helpers.length) return;
    queue.unshift(...helpers.map((id) => ({ id, why: 'delegated', from: lead })));
    // Die Leitung schließt am Ende immer selbst ab, statt dass Ergebnisse lose im Raum stehen.
    if (!queue.some((t) => t.id === lead)) queue.push({ id: lead, why: 'return' });
  } else if (called.length && !queue.some((t) => t.id === lead)) {
    // Nur die Leitung verteilt Arbeit. Wer sonst jemanden ruft, landet bei der Leitung.
    if (lead && lead !== turn.id) queue.push({ id: lead, why: 'asked', from: turn.id });
  }
}

function put(queue, turn) {
  if (!queue.some((t) => t.id === turn.id && t.why === turn.why)) queue.push(turn);
}

/** Wer prüft den Code von `author`? Bevorzugt jemand, der selbst nicht schreibt. */
export function pickReviewer(author, members, settings) {
  const others = AGENT_ORDER.filter((id) => id !== author && members.includes(id));
  return others.find((id) => !settings.agents[id].canWrite) || others[0] || null;
}
