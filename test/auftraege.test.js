// Aufträge: von Anfang bis Ende ohne Zutun, und wann sie trotzdem anhalten.
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { openaiStream, team } from './harness.js';
import { JOB, afterTurns, newJob, resumed } from '../src/jobs.js';
import { cleanRoutine, describeRoutine, nextTime } from '../src/routines.js';
import { MIGRATIONS } from '../src/settings.js';

const json = (o, status = 200) => Response.json(o, { status });
const call = (name, args, id = name) => openaiStream({ tools: [{ id, name, args }] });
const say = (text) => openaiStream({ text });
const results = (body) => body.messages.filter((m) => m.role === 'tool').map((m) => m.content);
const MINUTE = 60_000;
afterEach(() => setSystemTime());

/** Kleines GitHub mit Arbeitsstand dev, Pull Requests und Tests. */
function hub({ tests = 'success', branch = 'dev' } = {}) {
  const h = { tests, prs: [], merged: [], commits: 0, files: { 'a.js': 'alt' } };
  h.pr = (over) => ({ number: h.prs.length + 7, title: 'Neu', state: 'open', mergeable: true, html_url: 'https://pr/7', body: 'Warum', changed_files: 1, additions: 1, deletions: 1, head: { ref: 'claude/x', sha: `sha${h.commits}`, repo: { full_name: 'Cordura1945/TrioMessenger' } }, base: { ref: branch }, ...over });
  h.fetch = ({ url, init, body }) => {
    const path = url.replace('https://api.github.com/repos/Cordura1945/TrioMessenger', '');
    const method = init.method || 'GET';
    if (method === 'PUT' && path.endsWith('/merge')) {
      const pr = h.prs.find((p) => path === `/pulls/${p.number}/merge`);
      if (body.sha !== pr.head.sha) return json({ message: 'Head branch was modified' }, 409);
      h.merged.push(pr.number);
      pr.merged = true;
      pr.state = 'closed';
      return json({ merged: true });
    }
    if (method === 'POST' && path === '/pulls') {
      h.prs.push(h.pr({ title: body.title, head: { ref: body.head, sha: `sha${h.commits}`, repo: { full_name: 'Cordura1945/TrioMessenger' } }, base: { ref: body.base } }));
      return json(h.prs.at(-1));
    }
    if (method === 'POST' && path === '/git/commits') h.commits += 1;
    if (method !== 'GET') return json({ sha: 's' });
    if (path === '') return json({ full_name: 'Cordura1945/TrioMessenger', default_branch: 'main' });
    if (path === '/git/ref/heads/dev') return branch === 'dev' ? json({ object: { sha: 'd' } }) : json({}, 404);
    if (path === '/git/ref/heads/main') return json({ object: { sha: 'm' } });
    if (path.startsWith('/git/commits/')) return json({ tree: { sha: 't' } });
    if (path.startsWith('/git/trees/')) return json({ tree: Object.keys(h.files).map((p) => ({ path: p, type: 'blob', sha: p, size: 3, mode: '100644' })) });
    if (path.startsWith('/git/blobs/')) return json({ content: btoa('alt') });
    if (path.startsWith('/compare/')) return json({ ahead_by: 2 });
    if (path.startsWith('/pulls?')) return json(h.prs.filter((p) => p.state === 'open' && path.includes(encodeURIComponent(`:${p.head.ref}`))));
    const pr = path.match(/^\/pulls\/(\d+)$/);
    if (pr) return json(h.prs.find((p) => p.number === Number(pr[1])) || {}, 200);
    if (path.startsWith('/actions/runs?')) {
      const old = { id: 1, workflow_id: 1, event: 'push', run_number: 1, name: 'Tests', status: 'completed', conclusion: 'failure' };
      return json({ workflow_runs: h.tests === 'none' ? [] : [h.tests === 'running' ? { ...old, run_number: 2, status: 'in_progress', conclusion: null } : { ...old, run_number: 2, conclusion: h.tests }, old] });
    }
    if (path.startsWith('/commits/')) return json({ commit: { committer: { date: new Date(Date.now() - (h.age ?? 0)).toISOString() } } });
    return json({ message: 'Not Found' }, 404);
  };
  return h;
}
const change = (files = [{ path: 'a.js', edits: [{ old_text: 'alt', new_text: 'neu' }] }]) => call('repo_propose_change', { branch: 'claude/x', title: 'Neu', files });

/** script: { Name: [Antworten …] }; danach antwortet jede KI mit [PASS]. */
async function room(script, h = hub(), settings = {}, allow) {
  const t = await team((name) => (script[name]?.shift() || (() => say('[PASS]')))(), { github: h.fetch, settings });
  if (allow !== undefined) t.ws.onMessage((m) => m.type === 'approval' && setTimeout(() => t.say(t.ws, { type: 'approval_decide', id: m.card.id, allow }), 1));
  const later = async (ms) => {
    setSystemTime(new Date(Date.now() + ms));
    await t.room.alarm();
    await t.idle();
  };
  return { ...t, h, later, cards: () => t.ws.of('approval').map((m) => m.card), job: () => t.room.job(1), last: () => results(t.seen.at(-1).body).at(-1) };
}

describe('Von Anfang bis Ende', () => {
  test('ein Satz von Florian: bauen, prüfen lassen, Tests abwarten, zusammenführen, melden', async () => {
    const h = hub({ tests: 'running' });
    const t = await room(
      {
        Claude: [
          () => call('job_start', { goal: 'a.js ist neu' }),
          () => change(),
          () => say('Umgesetzt.'),
          // Nacharbeit nach der Prüfung
          () => call('repo_merge', { number: 7 }),
          () => call('job_update', { status: 'warten', note: 'Tests laufen', minutes: 60, pull_request: 7 }),
          () => say('[PASS]'),
          // geweckt
          () => call('repo_merge', { number: 7 }),
          () => call('job_update', { status: 'fertig', note: 'a.js ist neu und im Arbeitsstand' }),
          () => say('Fertig: a.js ist neu, Tests grün.'),
        ],
        ChatGPT: [() => say('Geprüft, keine Fehler gefunden.')],
      },
      h,
    );
    await t.ask('@Claude mach a.js neu');
    expect(h.merged).toEqual([]);
    expect(results(t.seen.at(-1).body)[0]).toContain('Die Tests laufen noch');
    expect(t.job()).toMatchObject({ state: 'wartet', pr: 7 });
    expect(t.room.ctx.storage.alarm).toBeLessThanOrEqual(Date.now() + JOB.pollMs);

    // Solange die Tests laufen, sieht nur Trio nach – keine KI wird dafür bezahlt.
    const asked = t.seen.length;
    await t.later(3 * MINUTE);
    expect(t.seen).toHaveLength(asked);
    h.tests = 'success';
    await t.later(3 * MINUTE);

    expect(h.merged).toEqual([7]);
    expect(t.cards()).toEqual([]);
    expect(t.job()).toBe(null);
    expect(t.chat().filter((m) => m.author === 'mensch')).toHaveLength(1);
    expect(t.chat().at(-1).text).toBe('Fertig: a.js ist neu, Tests grün.');
    expect(t.events().find((e) => e.startsWith('🏁'))).toContain('a.js ist neu und im Arbeitsstand');
  });

  test('auch ohne job_start: Wer einen Pull Request öffnet, bringt ihn zu Ende', async () => {
    const t = await room({ Claude: [() => change(), () => say('PR steht.'), () => say('Nichts zu ändern.'), () => call('repo_merge', { number: 7 }), () => call('job_update', { status: 'fertig', note: 'drin' }), () => say('Fertig.')], ChatGPT: [() => say('ok')] });
    await t.ask('@Claude mach a.js neu');
    expect(t.h.merged).toEqual([7]);
    expect(t.events()).toContain('🎯 Auftrag: @Claude mach a.js neu');
  });

  test('nach einem Neustart des Servers geht es weiter', async () => {
    const t = await room({ Claude: [() => call('job_update', { status: 'fertig', note: 'ok' }), () => say('Fertig.')] });
    t.room.saveJob(1, newJob({ goal: 'Ziel', agentId: 'claude' }));
    const fresh = new t.room.constructor(t.room.ctx, {});
    fresh.fetchImpl = t.fetchImpl;
    await fresh.alarm(); // noch zu früh
    expect(t.seen).toHaveLength(0);
    setSystemTime(new Date(Date.now() + JOB.watchMs + 1));
    await fresh.alarm();
    for (let i = 0; i < 200 && fresh.running; i++) await Bun.sleep(5);
    expect(t.seen[0].prompt).toContain('noch nicht abgeschlossen');
    expect(t.seen[0].body.messages[0].content).toContain('Laufender Auftrag dieses Chats: Ziel');
    expect(fresh.job(1)).toBe(null);
  });

  test('Gruß und Frage sind kein Auftrag', async () => {
    const t = await room({ Claude: [() => say('Hallo!')] });
    await t.ask('Hallo');
    expect(t.job()).toBe(null);
    expect(t.seen).toHaveLength(1);
  });
});

describe('Zusammenführen', () => {
  const merge = async (h, { pr = {}, allow, settings, script } = {}) => {
    h.prs.push(h.pr(pr));
    const t = await room({ Claude: script || [() => call('repo_merge', { number: 7 }), () => say('Ende.'), () => call('job_update', { status: 'fertig', note: '-' })], ChatGPT: [() => say('ok')] }, h, settings, allow);
    t.room.setKey('review:Cordura1945/TrioMessenger#7', 'geprüft');
    return t;
  };

  test('rote Tests: nie, auch nicht mit Karte', async () => {
    const t = await merge(hub({ tests: 'failure' }), { pr: { base: { ref: 'main' } }, allow: true });
    await t.ask('los');
    expect(results(t.seen[1].body)[0]).toContain('Die Tests sind rot: Tests');
    expect(t.cards()).toEqual([]);
    expect(t.h.merged).toEqual([]);
  });

  test('auf Wunsch live nur mit Karte, und nur genau der geprüfte Stand', async () => {
    const ask = { approvals: { live: 'ask' } };
    const yes = await merge(hub(), { pr: { base: { ref: 'main' } }, allow: true, settings: ask });
    await yes.ask('los');
    expect(yes.cards()[0].text).toContain('Live stellen: „Neu“ (PR #7, claude/x → main). Tests grün.');
    expect(yes.h.merged).toEqual([7]);
    const no = await merge(hub(), { pr: { base: { ref: 'main' } }, allow: false, settings: ask });
    await no.ask('los');
    expect(no.h.merged).toEqual([]);

    const h = hub();
    const moved = await merge(h, { pr: { base: { ref: 'main' } }, settings: ask });
    moved.ws.onMessage((m) => {
      if (m.type !== 'approval') return;
      h.prs[0].head.sha = 'untergeschoben';
      setTimeout(() => moved.say(moved.ws, { type: 'approval_decide', id: m.card.id, allow: true }), 1);
    });
    await moved.ask('los');
    expect(h.merged).toEqual([]);
    expect(results(moved.seen[1].body)[0]).toContain('Head branch was modified');
  });

  test('live ohne Karte: mit grünen Tests ja, ganz ohne Tests fragt es', async () => {
    const t = await merge(hub(), { pr: { base: { ref: 'main' } }, settings: {} });
    await t.ask('los');
    expect(t.cards()).toEqual([]);
    expect(t.h.merged).toEqual([7]);
    const untested = await merge(Object.assign(hub({ tests: 'none' }), { age: 10 * MINUTE }), { pr: { base: { ref: 'main' } }, allow: false });
    await untested.ask('los');
    expect(untested.cards()[0].text).toContain('gibt es keine Tests');
    expect(untested.h.merged).toEqual([]);
  });

  test('ungeprüft: erst sieht eine zweite KI drüber, dann geht es weiter', async () => {
    const t = await merge(hub(), { script: [() => call('repo_merge', { number: 7 }), () => say('Warte auf die Prüfung.'), () => call('repo_merge', { number: 7 }), () => call('job_update', { status: 'fertig', note: '-' }), () => say('Drin.')] });
    t.room.setKey('review:Cordura1945/TrioMessenger#7', null);
    await t.ask('los');
    expect(results(t.seen[1].body)[0]).toContain('Eine zweite KI muss');
    expect(t.seen.find((s) => s.name === 'ChatGPT').prompt).toContain('Prüf Pull Request #7');
    expect(t.h.merged).toEqual([7]);
  });

  test('fremder Branch, Entwurf, Konflikt, frisch ohne Tests', async () => {
    const foreign = await merge(hub(), { pr: { head: { ref: 'florian/x', sha: 's', repo: { full_name: 'Cordura1945/TrioMessenger' } } }, allow: false });
    await foreign.ask('los');
    expect(foreign.cards()).toHaveLength(1);
    for (const [pr, text, h] of [
      [{ draft: true }, 'Entwurf', hub()],
      [{ mergeable: false }, 'Konflikt', hub()],
      [{}, 'Tests laufen noch', hub({ tests: 'none' })],
    ]) {
      const t = await merge(h, { pr });
      await t.ask('los');
      expect(results(t.seen[1].body)[0]).toContain(text);
      expect(h.merged).toEqual([]);
    }
    const old = await merge(Object.assign(hub({ tests: 'none' }), { age: 10 * MINUTE }));
    await old.ask('los');
    expect(old.h.merged).toEqual([7]);
  });

  test('dev geht mit repo_release live', async () => {
    const h = hub();
    const t = await room({ Claude: [() => call('repo_release', { title: 'Neue Version', description: 'Schöner' }), () => call('repo_merge', { number: 7 }), () => say('Live.')] }, h);
    await t.ask('veröffentlichen');
    expect(h.prs[0]).toMatchObject({ title: 'Neue Version', head: { ref: 'dev' }, base: { ref: 'main' } });
    expect(t.cards()).toEqual([]);
    expect(h.merged).toEqual([7]);
  });

  test('Abläufe und Regeln im Repository ändert keine KI ohne Karte', async () => {
    const files = (path) => [{ path, content: 'x' }];
    for (const [path, cards] of [['.github/workflows/test.yml', 1], ['AGENTS.md', 1], ['/AGENTS.md', 1], ['src/b.js', 0]]) {
      const t = await room({ Claude: [() => change(files(path)), () => say('ok')] }, hub(), { codeReview: false }, false);
      await t.ask('@Claude los');
      expect([path, t.cards().length]).toEqual([path, cards]);
      expect(t.h.commits).toBe(cards ? 0 : 1);
    }
  });

  test('nur wer Code ändern darf, kann zusammenführen; ausgeschaltet niemand', async () => {
    const names = (t, name) => t.seen.find((s) => s.name === name).body.tools.map((x) => x.function.name);
    const t = await room({});
    await t.ask('@alle hallo');
    expect(names(t, 'Claude')).toEqual(expect.arrayContaining(['repo_merge', 'repo_release', 'job_start']));
    for (const tool of ['repo_merge', 'repo_release', 'repo_propose_change', 'job_start']) expect(names(t, 'Grok')).not.toContain(tool);
    const off = await room({}, hub(), { autonomy: false });
    await off.ask('@Claude hallo');
    for (const tool of ['repo_merge', 'repo_release', 'job_start', 'job_update']) expect(names(off, 'Claude')).not.toContain(tool);
    expect(off.seen[0].body.messages[0].content).toContain('prüft und merged');
  });
});

describe('Bremsen', () => {
  const start = () => call('job_start', { goal: 'Ziel' });
  const step = () => call('job_update', { status: 'weiter', note: 'Schritt' });

  test('kein Fortschritt: hält nach zwei leeren Zügen an, die nächste Nachricht setzt fort', async () => {
    const t = await room({ Claude: [start, () => say('Gleich.'), () => say('Moment.')] });
    await t.ask('los');
    expect(t.job().state).toBe('pause');
    expect(t.events().at(-1)).toContain('Es ging nicht mehr voran');
    await t.ask('weiter');
    expect(t.seen.length).toBeGreaterThan(4);
  });

  test('Grenze der Antworten und des Geldes', async () => {
    const endless = Array.from({ length: 60 }, (_, i) => (i ? (i % 2 ? step : () => say('Weiter.')) : start));
    const t = await room({ Claude: [...endless] }, hub(), { jobTurns: 5 });
    await t.ask('los');
    expect(t.job()).toMatchObject({ state: 'pause', turns: 5 });
    expect(t.events().at(-1)).toContain('Die Grenze von 5 Antworten');
    const rich = await room({ Claude: [...endless] }, hub(), { jobBudget: 0.5 });
    rich.room.recordUsage = () => 0.3;
    await rich.ask('los');
    expect(rich.job().state).toBe('pause');
    expect(rich.events().at(-1)).toContain('Die Grenze von 0,5 $');
  });

  test('Frage an Florian hält an, seine Antwort setzt fort', async () => {
    const t = await room({ Claude: [start, () => call('job_update', { status: 'frage', note: 'Farbe?' }), () => say('Blau oder Rot? Ich rate zu Blau.'), () => call('job_update', { status: 'fertig', note: 'blau' }), () => say('Ist blau.')] });
    await t.ask('los');
    expect(t.job().state).toBe('frage');
    await t.later(60 * MINUTE); // drängelt nicht
    expect(t.chat().at(-1).text).toContain('Blau oder Rot?');
    await t.ask('Blau');
    expect(t.job()).toBe(null);
  });

  test('neues Ziel während des Wartens: sofort weiter', async () => {
    const t = await room({ Claude: [start, () => call('job_update', { status: 'warten', note: '-', minutes: 60 }), () => say('[PASS]'), () => call('job_start', { goal: 'Neues Ziel' }), () => call('job_update', { status: 'fertig', note: 'ok' }), () => say('Fertig.')] });
    await t.ask('los');
    await t.ask('Mach lieber das hier');
    expect(t.events()).toContain('🎯 Auftrag geändert: Neues Ziel');
    expect(t.job()).toBe(null);
  });

  test('Beenden wirkt auch, während der Auftrag nur wartet', async () => {
    const t = await room({ Claude: [start, () => call('job_update', { status: 'warten', note: '-', minutes: 5 }), () => say('[PASS]')] });
    await t.ask('los');
    expect(t.job().state).toBe('wartet');
    await t.say(t.ws, { type: 'stop', chatId: 1 });
    const n = t.seen.length;
    await t.later(10 * MINUTE);
    expect(t.job()).toBe(null);
    expect(t.seen).toHaveLength(n);
    expect(t.events().at(-1)).toBe('⏹ Auftrag beendet.');
  });

  test('Störung beim Anbieter: später noch einmal, irgendwann anhalten', () => {
    let job = newJob({ goal: 'x', agentId: 'claude' });
    for (const minutes of JOB.retryMinutes) {
      ({ job } = afterTurns(job, [{ failed: true }]));
      expect(job.state).toBe('wartet');
      expect(Math.round((job.wakeAt - Date.now()) / MINUTE)).toBe(minutes);
      job = { ...job, state: 'läuft' };
    }
    const end = afterTurns(job, [{ failed: true }]);
    expect(end.job.state).toBe('pause');
    expect(end.stopped).toBeTruthy();
    expect(resumed(end.job)).toMatchObject({ state: 'läuft', fails: 0, turns: 0 });
    expect(resumed({ ...job, state: 'wartet' }).state).toBe('wartet');
  });

  test('Umstellung: Pull Requests ohne Karte, eigene Werte bleiben', () => {
    const saved = { approvals: { github: 'ask', tasks: 'ask' } };
    MIGRATIONS.selbststaendig(saved);
    expect(saved.approvals).toEqual({ github: 'auto', tasks: 'ask' });
    const next = { jobTurns: 40, approvals: { live: 'ask', services: 'ask', paid: 'ask' } };
    MIGRATIONS.volleRechte(next);
    expect(next).toEqual({ jobTurns: 80, approvals: { live: 'auto', services: 'auto', paid: 'ask' } });
  });
});

describe('Routinen', () => {
  const berlin = (ts) => new Date(ts).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'short', timeStyle: 'short' });

  test('Termine in deutscher Zeit, auch über die Zeitumstellung', () => {
    const at = (iso, r) => berlin(nextTime(r, Date.parse(iso)));
    expect(at('2026-12-21T05:00:00Z', { at: '08:00' })).toBe('21.12.26, 08:00');
    expect(at('2026-12-21T07:00:00Z', { at: '08:00' })).toBe('22.12.26, 08:00');
    expect(at('2026-12-21T23:30:00Z', { at: '00:15' })).toBe('23.12.26, 00:15');
    expect(at('2026-12-23T12:00:00Z', { at: '08:00', days: [1] })).toBe('28.12.26, 08:00');
    expect(at('2026-12-23T12:00:00Z', { at: '08:00', days: [7] })).toBe('27.12.26, 08:00');
    expect(at('2027-03-27T12:00:00Z', { at: '08:00' })).toBe('28.03.27, 08:00');
    expect(at('2027-10-30T12:00:00Z', { at: '08:00' })).toBe('31.10.27, 08:00');
    expect(describeRoutine({ at: '08:00', days: [1, 5] })).toBe('Mo, Fr um 08:00 Uhr');
    for (const bad of [{ text: 'x' }, { text: 'x', every_minutes: 5 }, { text: 'x', at: '8 Uhr' }, { at: '08:00' }, { text: 'x', at: '08:00', every_minutes: 60 }]) expect(() => cleanRoutine(bad)).toThrow();
  });

  test('anlegen, zur Zeit von selbst arbeiten, wieder beenden', async () => {
    const t = await room({ Claude: [() => call('routine_set', { text: 'Prüf, ob die App läuft', every_minutes: 60 }), () => say('Mache ich.'), () => call('job_update', { status: 'fertig', note: 'läuft' }), () => say('Alles gut.'), () => call('routine_remove', { id: 1 }), () => say('Beendet.')] });
    await t.ask('Prüf stündlich, ob die App läuft');
    expect(t.room.ctx.storage.alarm).toBeLessThanOrEqual(Date.now() + 60 * MINUTE);
    await t.later(30 * MINUTE);
    expect(t.chat().at(-1).text).toBe('Mache ich.');
    await t.later(31 * MINUTE);
    expect(t.chat().at(-1).text).toBe('Alles gut.');
    expect(t.events()).toContain('⏰ Routine R1 beginnt.');
    expect(t.room.listRoutines()[0].nextAt).toBeGreaterThan(Date.now() + 50 * MINUTE);
    await t.ask('Lass das wieder');
    expect(t.room.listRoutines()).toEqual([]);
  });

  test('Wächter: grün kostet nichts, rot weckt einmal je Stand', async () => {
    const h = hub();
    const t = await room({}, h);
    t.room.addRoutine(1, { watch_tests: true }, 'claude');
    await t.later(21 * MINUTE);
    expect(t.seen).toHaveLength(0);
    h.tests = 'failure';
    await t.later(21 * MINUTE);
    expect(t.events()).toContain('🎯 Auftrag: Die Tests auf dev sind rot (Tests). Finde die Ursache und behebe sie.');
    const n = t.seen.length;
    expect(n).toBeGreaterThan(0);
    await t.later(21 * MINUTE);
    expect(t.seen).toHaveLength(n);
  });

  test('Tagesgrenze und laufender Auftrag gehen vor', async () => {
    const t = await room({}, hub(), { dayBudget: 0 });
    t.room.addRoutine(1, { text: 'x', every_minutes: 60 }, 'claude');
    await t.later(61 * MINUTE);
    expect(t.seen).toHaveLength(0);
    expect(t.events().at(-1)).toContain('Routine ausgelassen');
    const busy = await room({});
    busy.room.addRoutine(1, { text: 'x', every_minutes: 60 }, 'claude');
    busy.room.saveJob(1, { ...newJob({ goal: 'Wichtig', agentId: 'claude' }), state: 'wartet', wakeAt: Date.now() + 999 * MINUTE });
    await busy.later(61 * MINUTE);
    expect(busy.job().goal).toBe('Wichtig');
    expect(busy.room.listRoutines()[0].nextAt).toBeLessThan(Date.now() + 11 * MINUTE);
  });

  test('„Fertig“ gilt erst, wenn die eigenen Aufgaben des Auftrags erledigt sind', async () => {
    const done = (id) => () => call('job_update', { status: 'fertig', note: 'ok' }, id);
    const t = await room({ Claude: [() => call('job_start', { goal: 'Ziel' }), () => call('task_create', { title: 'Teil eins', assignee: 'claude' }), done('a'), () => call('task_update', { id: 1, status: 'erledigt' }), done('b'), () => say('Fertig.')] });
    await t.ask('los');
    const all = results(t.seen.at(-1).body);
    expect(all[2]).toContain('Noch nicht fertig, auf dem Board steht aus diesem Auftrag noch: #1 Teil eins');
    expect(all[4]).toContain('abgeschlossen');
    expect(t.job()).toBe(null);
  });
});
