// Freie Chats, Projekte pro Chat, GitHub mit und ohne Repository.
import { describe, expect, test } from 'bun:test';
import { anthropicStream, makeRoom, mockFetch, openaiStream } from './harness.js';
import { cleanRepo } from '../src/projects.js';

const API = 'https://api.github.com';
const json = (o, status = 200) => Response.json(o, { status });

/** Kleines GitHub: Konto mit zwei Repos. canCreate: darf der Token neue anlegen? */
function github({ canCreate = true } = {}) {
  return ({ url, init, body }) => {
    const path = url.replace(API, '');
    if (path.startsWith('/user/repos?')) return json([{ full_name: 'flo/mond', private: true, description: 'Mondkarte' }, { full_name: 'flo/sterne' }]);
    if (path === '/user/repos') return canCreate ? json({ full_name: `flo/${body.name}` }) : json({ message: 'Resource not accessible' }, 403);
    if (path === '/repos/flo/mond' || path === '/repos/FLO/Mond') return json({ full_name: 'flo/mond', default_branch: 'main' });
    if (path === '/repos/flo/neu') return json({ full_name: 'flo/neu', default_branch: 'main' });
    if (path.startsWith('/repos/flo/mond/contents/AGENTS.md')) return json({ encoding: 'base64', content: btoa('Mondregel') });
    if (path.startsWith('/repos/flo/mond/contents/a.txt')) return json({ encoding: 'base64', content: btoa('Krater') });
    return json({ message: 'Not Found' }, 404);
  };
}

/** Alle KIs über Venice; reply(n, body) liefert die n-te Antwort. */
async function room({ reply = () => openaiStream({ text: 'ok' }), hub, approve = true, settings = {} } = {}) {
  const bodies = [];
  const fetchImpl = mockFetch({
    github: hub,
    'api.venice.ai': (r) => (r.url.endsWith('/models') ? json({ data: [{ id: 'm1', model_spec: { capabilities: { supportsFunctionCalling: true } } }] }) : reply(bodies.push(r.body), r.body)),
  });
  const t = makeRoom({ fetchImpl });
  const ws = t.connect();
  await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
  await t.say(ws, { type: 'credential_set', name: 'venice', value: 'vk' });
  if (hub) await t.say(ws, { type: 'credential_set', name: 'github', value: 'geheim-token' });
  const via = { authType: 'venice', model: 'm1' };
  await t.say(ws, { type: 'settings', settings: { ...settings, agents: { claude: via, chatgpt: via, grok: via } } });
  ws.onMessage((m) => {
    if (m.type === 'approval') setTimeout(() => t.say(ws, { type: 'approval_decide', id: m.card.id, allow: approve }), 1);
  });
  const ask = async (text, chatId = 1) => {
    await t.say(ws, { type: 'send', text, chatId });
    await t.idle();
  };
  const system = () => bodies.at(-1).messages[0].content;
  const tools = (body = bodies.at(-1)) => body.tools.map((x) => x.function.name);
  const results = () => bodies.at(-1).messages.filter((m) => m.role === 'tool').map((m) => m.content);
  return { ...t, ws, ask, bodies, system, tools, results, fetchImpl };
}
const call = (name, args, id = name) => () => openaiStream({ tools: [{ id, name, args }] });

describe('Freier Chat', () => {
  test('startet neutral: kein Projekt, kein Repo, keine alten Themen – auch neben einem Projekt-Chat', async () => {
    const t = await room({ hub: github() });
    await t.say(t.ws, { type: 'chat_update', chatId: 1, project: { name: 'Mond', description: 'Eine Mondkarte bauen', repo: 'flo/mond' } });
    await t.say(t.ws, { type: 'memory_add', text: 'Krater sind rund', projectId: 1 });
    await t.say(t.ws, { type: 'memory_add', text: 'Florian mag kurze Antworten' });
    await t.say(t.ws, { type: 'chat_create', name: 'Neu', members: ['claude'] });
    await t.ask('Hallo', 2);
    for (const word of ['Mondkarte', 'flo/mond', 'Mondregel', 'Krater', 'TrioMessenger', 'LUMI', 'schreibt Code']) expect(t.system()).not.toContain(word);
    expect(t.system()).toContain('Freier Chat');
    expect(t.system()).toContain('Florian mag kurze Antworten');
    expect(t.tools()).not.toContain('repo_propose_change');

    await t.ask('Hallo', 1);
    for (const word of ['Projekt „Mond“', 'Mondkarte', 'Repository: flo/mond', 'Mondregel', 'Krater sind rund']) expect(t.system()).toContain(word);
    expect(t.tools()).toContain('repo_propose_change');
  });

  test('ohne GitHub gibt es keine Repo-Werkzeuge, alles andere geht', async () => {
    const t = await room();
    await t.ask('Hallo');
    expect(t.tools().filter((n) => n.startsWith('repo_') || n === 'github_repos')).toEqual([]);
    expect(t.tools()).toContain('project_set');
    expect(t.system()).not.toContain('GitHub ist verbunden');
  });

  test('GitHub ohne Repo: Repos auflisten und eines lesen, aber nirgends schreiben', async () => {
    const steps = [call('github_repos', {}), call('repo_read', { repo: 'flo/mond', path: 'a.txt' }), call('repo_read', { path: 'a.txt' }, 'ohne'), call('repo_propose_change', { branch: 'claude/x', title: 'x', files: [{ path: 'a', content: 'b' }] }), () => openaiStream({ text: 'Fertig' })];
    const t = await room({ hub: github(), reply: (n) => steps[n - 1]() });
    await t.ask('Welche Repos habe ich?');
    const [list, read, none, write] = t.results();
    expect(list).toBe('flo/mond (privat) – Mondkarte\nflo/sterne');
    expect(read).toBe('Krater');
    expect(none).toContain('gehört kein Repository');
    expect(write).toContain('nicht verfügbar');
    expect(t.fetchImpl.calls.filter((c) => c.provider === 'github' && c.method !== 'GET')).toHaveLength(0);
  });

  test('Projektwissen lässt sich im freien Chat nicht merken, Persönliches schon', async () => {
    const steps = [call('memory_add', { text: 'Wir nehmen Blau', scope: 'projekt' }, 'a'), call('memory_add', { text: 'Mag Blau', scope: 'person' }, 'b'), () => openaiStream({ text: 'ok' })];
    const t = await room({ reply: (n) => steps[n - 1]() });
    await t.ask('merk dir was');
    expect(t.results()[0]).toContain('kein Projekt');
    expect(t.room.listMemory().map((m) => [m.text, m.projectId])).toEqual([['Mag Blau', null]]);
  });
});

describe('Projekt mitten im Chat starten', () => {
  const start = (extra) => [call('project_set', { name: 'Mondkarte', description: 'Karte für Kinder', ...extra }), () => openaiStream({ text: 'Los geht’s.' })];

  test('ohne Repo, nach Freigabe; der Verlauf bleibt', async () => {
    const steps = [() => openaiStream({ text: 'Klingt gut.' }), ...start({})];
    const t = await room({ settings: { approvals: { github: 'ask' } }, reply: (n) => steps[n - 1]() });
    await t.ask('Ich will eine Mondkarte');
    await t.ask('Mach daraus ein Projekt');
    expect(t.ws.of('approval')[0].card).toMatchObject({ name: 'project_set', details: 'Karte für Kinder' });
    expect(t.ws.of('approval')[0].card.text).toContain('Projekt „Mondkarte“ · ohne Repository');
    expect(t.room.projectOf(1)).toMatchObject({ name: 'Mondkarte', repo: '' });
    expect(t.room.recentMessages(20, 1).some((m) => m.text === 'Ich will eine Mondkarte')).toBe(true);
  });

  test('mit vorhandenem Repo: Schreiben geht noch in derselben Antwort', async () => {
    const t = await room({ hub: github(), reply: (n) => start({ repo: 'FLO/Mond' })[n - 1]() });
    await t.ask('Projekt mit meinem Mond-Repo');
    expect(t.room.projectOf(1).repo).toBe('flo/mond');
    expect(t.tools(t.bodies[0])).not.toContain('repo_propose_change');
    expect(t.tools(t.bodies[1])).toContain('repo_propose_change');
  });

  test('neues Repo wird privat angelegt; fehlt das Recht, entsteht nichts Halbes', async () => {
    const t = await room({ hub: github(), reply: (n) => start({ new_repo: 'neu' })[n - 1]() });
    await t.ask('los');
    expect(t.fetchImpl.calls.find((c) => c.method === 'POST' && c.provider === 'github').body).toMatchObject({ name: 'neu', private: true, auto_init: true });
    expect(t.room.projectOf(1).repo).toBe('flo/neu');

    const no = await room({ hub: github({ canCreate: false }), reply: (n) => start({ new_repo: 'neu' })[n - 1]() });
    await no.ask('los');
    expect(no.results()[0]).toContain('https://github.com/new');
    expect(no.room.projects.list()).toEqual([]);
  });

  test('abgelehnt oder unbekanntes Repo: Der Chat bleibt frei', async () => {
    const denied = await room({ approve: false, settings: { approvals: { github: 'ask' } }, reply: (n) => start({})[n - 1]() });
    await denied.ask('los');
    expect(denied.room.projectOf(1)).toBe(null);
    const unknown = await room({ hub: github(), reply: (n) => start({ repo: 'flo/gibtsnicht' })[n - 1]() });
    await unknown.ask('los');
    expect(unknown.results()[0]).toContain('gibt es nicht');
    expect(unknown.room.projects.list()).toEqual([]);
  });

  test('nur die Leitung kann Projekte anlegen', async () => {
    const t = await room();
    await t.ask('@Grok hallo');
    expect(t.tools()).not.toContain('project_set');
  });
});

describe('Projekte in der App', () => {
  test('anlegen, wechseln, lösen, löschen; mehrere Chats teilen ein Projekt', async () => {
    const t = await room();
    await t.say(t.ws, { type: 'project_create', project: { name: 'Mond', repo: 'https://github.com/flo/mond.git' } });
    await t.say(t.ws, { type: 'chat_create', name: 'A', members: ['claude'], projectId: 1 });
    await t.say(t.ws, { type: 'chat_update', chatId: 1, projectId: 1 });
    expect(t.ws.of('chats').at(-1).chats.map((c) => c.projectId)).toEqual([1, 1]);
    expect(t.ws.of('projects').at(-1).projects[0]).toMatchObject({ name: 'Mond', repo: 'flo/mond' });
    await t.say(t.ws, { type: 'chat_update', chatId: 1, name: 'Umbenannt' });
    expect(t.room.projectOf(1)?.name).toBe('Mond');
    await t.say(t.ws, { type: 'chat_update', chatId: 1, projectId: null });
    expect(t.room.projectOf(1)).toBe(null);
    await t.say(t.ws, { type: 'memory_add', text: 'x', projectId: 1 });
    await t.say(t.ws, { type: 'project_delete', id: 1 });
    expect(t.room.projectOf(2)).toBe(null);
    expect(t.room.listMemory()).toEqual([]);
    expect(t.room.chat(2).name).toBe('A');
  });

  test('ungültiges Repo wird erklärt, kein halber Chat entsteht', async () => {
    const t = await room();
    await t.say(t.ws, { type: 'chat_create', name: 'X', members: ['claude'], project: { name: 'P', repo: 'nur-name' } });
    expect(t.ws.of('error').at(-1).text).toContain('besitzer/name');
    expect(t.room.listChats()).toHaveLength(1);
    expect(cleanRepo('github.com/a/b/')).toBe('a/b');
    for (const bad of ['a/b/c', '../x', 'a/..', 'a/b?c', 'a b/c']) expect(() => cleanRepo(bad)).toThrow('kein Repository');
  });

  test('Umstellung: Chats mit Verlauf behalten das alte Projekt, leere und neue sind frei', async () => {
    const t = makeRoom({ fetchImpl: mockFetch({ anthropic: () => anthropicStream({ text: 'ok' }) }) });
    const ws = t.connect();
    await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
    await t.say(ws, { type: 'chat_create', name: 'Leer', members: ['claude'] });
    t.room.addMessage('mensch', 'alt', 'chat', [], 1);
    t.room.setKey('main', { ...t.room.settings(), project: 'Mein Text', githubRepo: 'flo/mond' });
    t.room.setKey('migration:projekte', null);
    const again = new t.room.constructor(t.room.ctx, {});
    expect(again.projectOf(1)).toMatchObject({ name: 'mond', description: 'Mein Text', repo: 'flo/mond' });
    expect(again.projectOf(2)).toBe(null);
    expect(again.getKey('main').githubRepo).toBeUndefined();
    expect(new t.room.constructor(t.room.ctx, {}).projects.list()).toHaveLength(1);
  });
});
