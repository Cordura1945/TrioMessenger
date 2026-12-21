import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyEdits, githubTools, lineRange } from '../src/tools/github.js';

const tool = (name) => githubTools().find((t) => t.name === name);
const b64 = (text) => Buffer.from(text).toString('base64');
const FILES = { 'src/app.js': 'eins\nzwei\ndrei\nzwei plus\n', 'run.sh': '#!/bin/sh\n', 'gross.js': 'x\n'.repeat(6000) };

/** Kleines GitHub im Speicher mit Branch dev. */
function fakeGithub({ branches = { dev: 'c-dev' }, extra } = {}) {
  const writes = [];
  const notes = [];
  const fetchImpl = async (url, init) => {
    const path = String(url).replace('https://api.github.com/repos/a/b', '');
    const custom = extra?.(path);
    if (custom) return custom;
    if (init.method && init.method !== 'GET') {
      const body = JSON.parse(init.body);
      writes.push({ method: init.method, path, body });
      return Response.json(path === '/pulls' ? { number: 7, title: body.title, html_url: 'https://pr/7' } : { sha: `neu-${writes.length}` });
    }
    const ref = path.match(/^\/git\/ref\/heads\/(.+)$/)?.[1];
    if (ref) return branches[ref] ? Response.json({ object: { sha: branches[ref] } }) : Response.json({ message: 'Not Found' }, { status: 404 });
    if (path.startsWith('/git/commits/')) return Response.json({ tree: { sha: 't1' } });
    if (path.startsWith('/git/trees/')) return Response.json({ tree: Object.entries(FILES).map(([p, c]) => ({ path: p, type: 'blob', sha: p, size: c.length, mode: p.endsWith('.sh') ? '100755' : '100644' })) });
    if (path.startsWith('/git/blobs/')) return Response.json({ content: b64(FILES[path.slice(11)]) });
    if (path.startsWith('/pulls?')) return Response.json([]);
    return Response.json({ message: `kein Mock: ${path}` }, { status: 500 });
  };
  const ctx = { agentId: 'claude', agentName: 'Claude', github: { repo: 'a/b', token: 't' }, fetchImpl, note: (n) => notes.push(n) };
  return { ctx, writes, notes };
}

describe('Änderungen vorschlagen', () => {
  const change = (files, branch = 'claude/x') => ({ branch, title: 'Titel', files });

  test('Textstellen ändern: ein Commit, Dateirechte bleiben, Pull Request nach dev', async () => {
    const { ctx, writes } = fakeGithub();
    const out = await tool('repo_propose_change').run(change([
      { path: 'src/app.js', edits: [{ old_text: 'drei', new_text: 'DREI' }] },
      { path: 'run.sh', edits: [{ old_text: '/bin/sh', new_text: '/bin/bash' }] },
      { path: 'neu.js', content: 'neu' },
    ]), ctx);
    expect(out).toContain('#7 nach dev');
    expect(writes.map((w) => `${w.method} ${w.path}`)).toEqual(['POST /git/trees', 'POST /git/commits', 'POST /git/refs', 'POST /pulls']);
    expect(writes[0].body.tree).toEqual([
      { path: 'src/app.js', mode: '100644', type: 'blob', content: 'eins\nzwei\nDREI\nzwei plus\n' },
      { path: 'run.sh', mode: '100755', type: 'blob', content: '#!/bin/bash\n' },
      { path: 'neu.js', mode: '100644', type: 'blob', content: 'neu' },
    ]);
    expect(writes[1].body.parents).toEqual(['c-dev']);
    expect(writes[3].body).toMatchObject({ base: 'dev', head: 'claude/x' });
  });

  test('Nachbesserung baut auf dem eigenen Branch auf, ohne Force', async () => {
    const { ctx, writes } = fakeGithub({ branches: { dev: 'c-dev', 'claude/x': 'c-x' } });
    await tool('repo_propose_change').run(change([{ path: 'src/app.js', edits: [{ old_text: 'eins', new_text: '1' }] }]), ctx);
    expect(writes[1].body.parents).toEqual(['c-x']);
    expect(writes[2]).toMatchObject({ method: 'PATCH', path: '/git/refs/heads/claude/x', body: { force: false } });
  });

  test('passt eine Stelle nicht, wird gar nichts geschrieben', async () => {
    const { ctx, writes } = fakeGithub();
    const out = await tool('repo_propose_change').run(change([
      { path: 'neu.js', content: 'neu' },
      { path: 'src/app.js', edits: [{ old_text: 'zwei', new_text: '2' }] },
      { path: 'gross.js', content: 'kurz' },
      { path: 'fehlt.js', edits: [{ old_text: 'a', new_text: 'b' }] },
      { path: 'leer.js' },
    ]), ctx);
    for (const part of ['Nichts geschrieben', 'mehrfach', 'nicht komplett überschrieben', 'gibt es auf dev nicht', 'entweder edits oder content']) expect(out).toContain(part);
    expect(await tool('repo_propose_change').run(change([{ path: 'neu.js', content: 'x' }], 'grok/x'), ctx)).toContain('eigenen Branch');
    expect(writes).toHaveLength(0);
  });

  test('applyEdits: Windows-Zeilenenden bleiben, $-Zeichen sind normaler Text', () => {
    expect(applyEdits('a\r\nb\r\n', [{ old_text: 'a\nb', new_text: "$&\nc" }]).text).toBe('$&\r\nc\r\n');
    expect(applyEdits('a', [{ old_text: '', new_text: 'b' }]).problem).toContain('nicht gefunden');
  });
});

describe('Lesen und Suchen', () => {
  test('große Dateien kommen in Abschnitten mit ganzen Zeilen', () => {
    const text = Array.from({ length: 9000 }, (_, i) => `Zeile ${i + 1}`).join('\n');
    const first = lineRange(text);
    expect(first.part.length).toBeLessThanOrEqual(40_000);
    const next = lineRange(text, first.to + 1);
    expect(next.part.startsWith(`Zeile ${first.to + 1}\n`)).toBe(true);
    expect(lineRange(text, 5, 6)).toMatchObject({ from: 5, to: 6, total: 9000, part: 'Zeile 5\nZeile 6' });
    expect(lineRange('kurz')).toEqual({ from: 1, to: 1, total: 1, part: 'kurz' });
  });

  test('repo_search findet Datei und Zeile im Archiv, auch bei langen Pfaden, und überspringt Binärdateien', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trio-'));
    const deep = `repo-abc/${'sehr-langer-ordner/'.repeat(8)}`;
    mkdirSync(join(dir, deep), { recursive: true });
    writeFileSync(join(dir, deep, 'tief.js'), 'const a = 1;\nfunction Sternen() {}\n');
    writeFileSync(join(dir, 'repo-abc/bild.png'), 'sternen');
    writeFileSync(join(dir, 'repo-abc/daten'), Buffer.from([0, 1, 2, ...Buffer.from('sternen')]));
    writeFileSync(join(dir, 'repo-abc/lies.md'), 'Der STERNEN-Knopf\n');
    const tar = Bun.spawnSync(['tar', '--format=pax', '-czf', '-', '-C', dir, 'repo-abc']).stdout;
    const { ctx } = fakeGithub({ extra: (path) => (path === '/tarball/dev' ? new Response(tar) : null) });
    const out = await tool('repo_search').run({ query: 'sternen' }, ctx);
    expect(out).toContain('2 Treffer');
    expect(out).toContain('tief.js:2: function Sternen() {}');
    expect(out).toContain('lies.md:1: Der STERNEN-Knopf');
    expect(await tool('repo_search').run({ query: 'sternen', path: 'lies' }, ctx)).toContain('1 Treffer');
  });

  test('ci_status zeigt rote Tests mit Protokoll, auch ohne Leserecht verständlich', async () => {
    const extra = (log) => (path) => {
      if (path === '/pulls/3') return Response.json({ head: { sha: 'abc' } });
      if (path.startsWith('/actions/runs?head_sha=abc')) return Response.json({ workflow_runs: [{ id: 1 }] });
      if (path === '/actions/runs/1/jobs') return Response.json({ jobs: [{ id: 5, name: 'Tests', status: 'completed', conclusion: 'failure' }, { id: 6, name: 'Build', status: 'completed', conclusion: 'success' }] });
      return path === '/actions/jobs/5/logs' ? log() : null;
    };
    const ok = fakeGithub({ extra: extra(() => new Response('2026-12-21T01:00:00.1Z expect(1).toBe(2)\n2026-12-21T01:00:01.1Z ##[error]Process completed\n2026-12-21T01:00:02.1Z Aufräumen')) });
    const out = await tool('ci_status').run({ number: 3 }, ok.ctx);
    expect(out).toContain('❌ Tests: failure');
    expect(out).toContain('✅ Build');
    expect(out).toContain('\nexpect(1).toBe(2)\n##[error]');
    expect(out).not.toContain('Aufräumen');
    const denied = fakeGithub({ extra: extra(() => Response.json({ message: 'Resource not accessible' }, { status: 403 })) });
    expect(await tool('ci_status').run({ number: 3 }, denied.ctx)).toContain('Leserecht „Actions“');
  });
});
