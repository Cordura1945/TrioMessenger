// Werkzeuge für ein GitHub-Repository: lesen und Änderungen als Pull Request vorschlagen.
// Gearbeitet wird auf dem Arbeitsstand: „dev“, wenn es den Branch gibt, sonst der Standard-Branch.
// Geschrieben wird nur in eigene Branches. In den Arbeitsstand kommt eine Änderung nur über einen
// Pull Request mit grünen Tests und Prüfung, live nur, wenn Florian es mit einer Karte erlaubt.
import { AGENTS } from '../agents.js';
import { cleanRepo } from '../projects.js';
import { searchTarball } from './repo-search.js';

const MAX_FILE_CHARS = 40_000;
const MAX_DIFF_CHARS = 30_000;
const ACTIONS_HINT = 'Dafür fehlt das Leserecht „Actions“ (mit connect_request, service github, anfordern).';
/** Abläufe und Regeln der KIs ändert keine KI ohne Karte. */
const SENSITIVE = /^(\.github\/|AGENTS\.md$)/i;
/** So lange nach einem Commit können Tests noch in der Warteschlange fehlen. */
const TESTS_APPEAR_MS = 3 * 60_000;
/** Größere Dateien nur stellenweise ändern – sonst geht verloren, was die KI nicht gelesen hat. */
const MAX_OVERWRITE_BYTES = 8_000;

/** Für alle Lese-Werkzeuge: Ohne Angabe gilt das Repository des Projekts. */
const REPO_FIELD = { type: 'string', description: 'anderes Repository als besitzer/name; leer = Repository des Projekts' };

export function githubTools() {
  return [
    {
      name: 'github_repos',
      permission: 'read',
      description: 'Listet die GitHub-Repositorys der Projektleitung (zuletzt benutzte zuerst). Nur benutzen, wenn sie nach Repositorys fragt oder eines für ein Projekt sucht.',
      schema: { type: 'object', properties: {} },
      async run(_args, ctx) {
        const repos = await client(ctx, { repo: null }).request('GET', '/user/repos?per_page=100&sort=pushed');
        step(ctx, 'sieht sich die Liste der Repositorys an');
        return repos.length ? repos.map((r) => `${r.full_name}${r.private ? ' (privat)' : ''}${r.description ? ` – ${r.description.slice(0, 120)}` : ''}`).join('\n') : 'GitHub ist verbunden, aber ohne Repositorys. Fordere mit connect_request (service github) die nötigen an.';
      },
    },
    {
      name: 'repo_files',
      description: 'Listet Dateien im Repository mit Größe (optional nur unterhalb eines Pfads, optional auf einem Branch).',
      schema: {
        type: 'object',
        properties: {
          repo: REPO_FIELD,
          path: { type: 'string', description: 'Ordner-Präfix, leer = alles' },
          ref: { type: 'string', description: 'Branch, leer = Arbeitsstand' },
        },
      },
      async run(args, ctx) {
        const gh = client(ctx, args);
        const ref = args.ref || (await gh.workBranch());
        const tree = await gh.request('GET', `/git/trees/${encodeURIComponent(ref)}?recursive=1`);
        const prefix = String(args.path || '').replace(/^\/+/, '');
        const files = (tree.tree || []).filter((e) => e.type === 'blob' && e.path.startsWith(prefix));
        step(ctx, `schaut ins Repo${prefix ? `: ${prefix}` : ''}`);
        const shown = files.slice(0, 400).map((e) => `${e.path}${e.size >= 1024 ? ` (${Math.round(e.size / 1024)} KB)` : ''}`);
        return `${files.length} Dateien auf ${ref}${files.length > shown.length ? ' (gekürzt, nimm path)' : ''}:\n${shown.join('\n')}`;
      },
    },
    {
      name: 'repo_search',
      permission: 'read',
      description: 'Sucht einen Text in allen Dateien des Repositorys (Groß-/Kleinschreibung egal) und nennt Datei und Zeile. Der schnellste Weg zur richtigen Stelle – vor repo_read benutzen.',
      schema: {
        type: 'object',
        properties: {
          repo: REPO_FIELD,
          query: { type: 'string', description: 'Gesuchter Text, z. B. ein Funktionsname (kein Regex)' },
          path: { type: 'string', description: 'Ordner-Präfix, leer = alles' },
          ref: { type: 'string', description: 'Branch, leer = Arbeitsstand' },
        },
        required: ['query'],
      },
      async run(args, ctx) {
        const query = String(args.query || '').trim();
        if (query.length < 2) return 'Fehler: Bitte mindestens 2 Zeichen suchen.';
        const gh = client(ctx, args);
        const ref = args.ref || (await gh.workBranch());
        const response = await gh.raw(`/tarball/${encodePath(ref)}`, 60_000);
        const { hits, files, more } = await searchTarball(response.body, { query, path: String(args.path || '').replace(/^\/+/, '') });
        step(ctx, `sucht im Repo: ${query.slice(0, 60)}`);
        if (!hits.length) return `Nichts gefunden für „${query}“ (${files} Dateien auf ${ref}).`;
        return `${hits.length}${more ? '+' : ''} Treffer für „${query}“ auf ${ref}:\n${hits.map((h) => `${h.path}:${h.line}: ${h.text}`).join('\n')}${more ? '\n[Mehr Treffer vorhanden – genauer suchen oder path angeben.]' : ''}`;
      },
    },
    {
      name: 'repo_read',
      description: 'Liest eine Datei aus dem Repository. Große Dateien in Abschnitten mit from_line/to_line (Zeilen aus repo_search). Bilder siehst du danach selbst.',
      schema: {
        type: 'object',
        properties: {
          repo: REPO_FIELD,
          path: { type: 'string' },
          ref: { type: 'string', description: 'Branch, leer = Arbeitsstand' },
          from_line: { type: 'integer', description: 'erste Zeile (ab 1)' },
          to_line: { type: 'integer', description: 'letzte Zeile' },
        },
        required: ['path'],
      },
      async run(args, ctx) {
        const gh = client(ctx, args);
        const path = cleanPath(args.path);
        const ref = args.ref || (await gh.workBranch());
        const file = await gh.request('GET', `/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`);
        if (Array.isArray(file)) return `Das ist ein Ordner:\n${file.map((f) => f.path).join('\n')}`;
        if (file.encoding !== 'base64') return 'Datei ist zu groß zum Lesen (über 1 MB).';
        const bytes = decodeBase64(file.content);
        const image = path.match(/\.(png|jpe?g|gif|webp)$/i);
        if (image) {
          step(ctx, `sieht sich ${path} an`);
          const mime = `image/${image[1].toLowerCase().replace('jpg', 'jpeg')}`;
          return ctx.showImage ? ctx.showImage({ name: path.split('/').pop(), mime, bytes }) : 'Das ist ein Bild.';
        }
        const text = decodeText(bytes);
        if (text === null) return 'Das ist keine Textdatei.';
        const { from, to, total, part } = lineRange(text, args.from_line, args.to_line);
        step(ctx, `liest ${path}${from > 1 || to < total ? ` (Zeilen ${from}–${to})` : ''}`);
        if (from === 1 && to === total) return part;
        return `[${path}, Zeilen ${from}–${to} von ${total}]\n${part}${to < total ? `\n[Es geht weiter: from_line=${to + 1}]` : ''}`;
      },
    },
    {
      name: 'repo_pull_requests',
      description: 'Listet offene Pull Requests.',
      schema: { type: 'object', properties: { repo: REPO_FIELD } },
      async run(args, ctx) {
        const prs = await client(ctx, args).request('GET', '/pulls?state=open&per_page=20');
        if (!prs.length) return 'Keine offenen Pull Requests.';
        return prs.map((p) => `#${p.number} ${p.title} (${p.head.ref} → ${p.base?.ref || '?'}) ${p.html_url}`).join('\n');
      },
    },
    {
      name: 'repo_pr_diff',
      description: 'Zeigt die Änderungen eines Pull Requests (für Reviews). Bei großen PRs mit path eine einzelne Datei ansehen.',
      schema: {
        type: 'object',
        properties: { repo: REPO_FIELD, number: { type: 'integer' }, path: { type: 'string', description: 'nur diese Datei' } },
        required: ['number'],
      },
      async run(args, ctx) {
        const all = await client(ctx, args).request('GET', `/pulls/${Number(args.number)}/files?per_page=100`);
        const files = args.path ? all.filter((f) => f.filename === args.path) : all;
        step(ctx, `prüft PR #${args.number}`);
        const head = `${all.length} Datei(en): ${all.map((f) => f.filename).join(', ')}\n`;
        let out = head;
        for (const f of files) {
          out += `\n=== ${f.filename} (${f.status}, +${f.additions}/-${f.deletions})\n${f.patch || '(keine Textänderung)'}\n`;
          if (out.length > MAX_DIFF_CHARS) return `${out.slice(0, MAX_DIFF_CHARS)}\n[… gekürzt – einzelne Dateien mit path ansehen]`;
        }
        return files.length ? out : 'Keine passenden Dateien geändert.';
      },
    },
    {
      name: 'ci_status',
      permission: 'read',
      description: 'Zeigt, ob Tests und Builds zu einem Pull Request oder Branch grün sind, bei Fehlern mit dem Ende des Protokolls.',
      schema: {
        type: 'object',
        properties: { repo: REPO_FIELD, number: { type: 'integer', description: 'Nummer des Pull Requests' }, branch: { type: 'string', description: 'oder ein Branch' } },
      },
      async run(args, ctx) {
        const gh = client(ctx, args);
        const sha = args.number
          ? (await gh.request('GET', `/pulls/${Number(args.number)}`)).head.sha
          : (await gh.request('GET', `/git/ref/heads/${encodePath(args.branch || (await gh.workBranch()))}`)).object.sha;
        let runs;
        try {
          runs = (await gh.request('GET', `/actions/runs?head_sha=${sha}&per_page=10`)).workflow_runs || [];
        } catch (error) {
          return `Teststand nicht lesbar (${error.message}). ${ACTIONS_HINT}`;
        }
        step(ctx, `prüft die Tests${args.number ? ` von PR #${args.number}` : ''}`);
        if (!runs.length) return 'Für diesen Stand sind (noch) keine Tests gelaufen.';
        const jobs = [];
        for (const run of runs) jobs.push(...((await gh.request('GET', `/actions/runs/${run.id}/jobs`)).jobs || []));
        const failed = jobs.filter((j) => ['failure', 'timed_out'].includes(j.conclusion));
        const lines = jobs.map((j) => `${failed.includes(j) ? '❌' : j.status !== 'completed' ? '⏳' : j.conclusion === 'success' ? '✅' : '➖'} ${j.name}: ${j.conclusion || j.status}`);
        for (const j of failed.slice(0, 2)) lines.push(`\n--- Protokoll „${j.name}“ (Ende)\n${await jobLog(gh, j.id)}`);
        return lines.join('\n');
      },
    },
    {
      name: 'repo_propose_change',
      description:
        'Ändert Dateien in deinem eigenen Arbeits-Branch und öffnet dafür einen Pull Request, falls es noch keinen gibt. Bestehende Dateien änderst du mit edits (genaue Textstelle → neuer Text), nur neue oder kleine Dateien mit content. Für Nachbesserungen denselben Branch erneut verwenden. Passt eine Stelle nicht, wird gar nichts geschrieben.',
      schema: {
        type: 'object',
        properties: {
          branch: { type: 'string', description: 'dein Name/Thema, z. B. claude/sterne-button' },
          title: { type: 'string', description: 'Titel des Pull Requests' },
          description: { type: 'string', description: 'Was und warum' },
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                edits: {
                  type: 'array',
                  description: 'Änderungen an einer bestehenden Datei',
                  items: {
                    type: 'object',
                    properties: {
                      old_text: { type: 'string', description: 'genauer bisheriger Text mit Einrückung; muss genau einmal vorkommen' },
                      new_text: { type: 'string', description: 'neuer Text' },
                    },
                    required: ['old_text', 'new_text'],
                  },
                },
                content: { type: 'string', description: 'kompletter Inhalt einer neuen Datei' },
              },
              required: ['path'],
            },
          },
        },
        required: ['branch', 'title', 'files'],
      },
      prepare({ title, files }) {
        const touched = files.map((f) => cleanPath(f.path)).filter((path) => SENSITIVE.test(path));
        return touched.length ? { ask: true, text: `Abläufe oder Regeln im Repository ändern (${touched.join(', ')}): ${title}` } : {};
      },
      run: proposeChange,
    },
    {
      name: 'repo_merge',
      permission: 'write',
      description:
        'Führt einen Pull Request zusammen, wenn die Tests grün sind und die Prüfung durch ist. Trio prüft das selbst und sagt, was noch fehlt. Geht es live, fragt Trio die Projektleitung mit einer Karte. Ruf es einfach auf, statt sie darum zu bitten.',
      schema: { type: 'object', properties: { number: { type: 'integer' } }, required: ['number'] },
      prepare: prepareMerge,
      run: merge,
    },
    {
      name: 'repo_release',
      permission: 'write',
      description: 'Öffnet den Pull Request, mit dem der Arbeitsstand (dev) live geht. Danach repo_merge. Nicht, wenn die Projektleitung vorher selbst testen will.',
      schema: { type: 'object', properties: { title: { type: 'string' }, description: { type: 'string', description: 'was sich für die Benutzer ändert' } }, required: ['title', 'description'] },
      run: release,
    },
  ];
}

/** Zwischenschritt („liest …“). Steht gesammelt an der Antwort statt einzeln im Chat. */
const step = (ctx, text) => (ctx.step || ctx.note)(text);

async function proposeChange(args, ctx) {
  const gh = client(ctx);
  const base = await gh.workBranch();
  const branch = String(args.branch || '').trim();
  if (!branch.startsWith(`${ctx.agentId}/`)) return `Fehler: Bitte einen eigenen Branch verwenden (${ctx.agentId}/…).`;

  const refPath = `/git/ref/heads/${encodePath(branch)}`;
  const existingRef = await gh.request('GET', refPath, undefined, true);
  const parent = (existingRef || (await gh.request('GET', `/git/ref/heads/${encodePath(base)}`))).object.sha;
  const commit = await gh.request('GET', `/git/commits/${parent}`);
  const tree = await gh.request('GET', `/git/trees/${commit.tree.sha}?recursive=1`);
  const known = new Map((tree.tree || []).filter((e) => e.type === 'blob').map((e) => [e.path, e]));

  // Erst alles prüfen, dann in einem einzigen Commit schreiben.
  const changes = new Map();
  const problems = [];
  for (const f of args.files) {
    const path = cleanPath(f.path);
    const old = known.get(path);
    if (changes.has(path)) problems.push(`${path}: steht doppelt in files.`);
    else if ((f.edits === undefined) === (f.content === undefined)) problems.push(`${path}: Bitte entweder edits oder content angeben.`);
    else if (f.content !== undefined) {
      if (old?.size > MAX_OVERWRITE_BYTES) problems.push(`${path}: hat ${Math.round(old.size / 1024)} KB und darf nicht komplett überschrieben werden. Nimm edits.`);
      else changes.set(path, f.content);
    } else if (!old) problems.push(`${path}: gibt es auf ${existingRef ? branch : base} nicht. Neue Dateien mit content anlegen.`);
    else {
      const blob = await gh.request('GET', `/git/blobs/${old.sha}`);
      const text = decodeText(decodeBase64(blob.content));
      if (text === null) problems.push(`${path}: ist keine Textdatei.`);
      else {
        const result = applyEdits(text, f.edits);
        if (result.problem) problems.push(`${path}: ${result.problem}`);
        else if (result.text !== text) changes.set(path, result.text);
      }
    }
  }
  if (problems.length) return `Nichts geschrieben. Bitte korrigieren:\n- ${problems.join('\n- ')}`;
  if (!changes.size) return 'Nichts geschrieben: Der Inhalt ist schon so.';

  const newTree = await gh.request('POST', '/git/trees', {
    base_tree: commit.tree.sha,
    tree: [...changes].map(([path, content]) => ({ path, mode: known.get(path)?.mode || '100644', type: 'blob', content })),
  });
  const newCommit = await gh.request('POST', '/git/commits', { message: `${args.title} (${ctx.agentName})`, tree: newTree.sha, parents: [parent] });
  if (existingRef) await gh.request('PATCH', `/git/refs/heads/${encodePath(branch)}`, { sha: newCommit.sha, force: false });
  else await gh.request('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: newCommit.sha });

  const [owner] = ctx.github.repo.split('/');
  const open = await gh.request('GET', `/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
  let pr = open[0];
  if (!pr) {
    pr = await gh.request('POST', '/pulls', {
      title: args.title,
      head: branch,
      base,
      body: `${args.description || ''}\n\n— vorgeschlagen von ${ctx.agentName} über Trio`,
    });
    ctx.note(`🔀 ${ctx.agentName} hat PR #${pr.number} nach ${base} geöffnet: ${pr.title}\n${pr.html_url}`);
  } else {
    ctx.note(`🔀 ${ctx.agentName} hat PR #${pr.number} aktualisiert\n${pr.html_url}`);
  }
  ctx.changed?.(pr.number);
  return `Pull Request #${pr.number} nach ${base}: ${pr.html_url} (${[...changes.keys()].join(', ')}). Ob die Tests grün sind, zeigt ci_status in ein paar Minuten.`;
}

/** Vor dem Zusammenführen: Ist alles erfüllt, und muss Florian zustimmen? */
async function prepareMerge({ number }, ctx) {
  const gh = client(ctx);
  const pr = await gh.request('GET', `/pulls/${number}`);
  if (pr.merged) throw new Error(`Pull Request #${number} ist schon zusammengeführt.`);
  if (pr.state !== 'open' || pr.draft) throw new Error(`Pull Request #${number} ist ${pr.draft ? 'noch ein Entwurf' : 'geschlossen'}.`);
  if (pr.mergeable === false) throw new Error(`Pull Request #${number} passt nicht mehr zu ${pr.base.ref} (Konflikt). Mach die Änderung in einem neuen Branch auf dem aktuellen Stand noch einmal.`);
  const repo = await gh.request('GET', '');
  const live = pr.base.ref === repo.default_branch;
  const here = pr.head.repo?.full_name === repo.full_name;
  const byAgent = here && Object.keys(AGENTS).some((id) => pr.head.ref.startsWith(`${id}/`));
  const release = here && live && pr.head.ref === (await gh.workBranch());

  const review = byAgent ? ctx.reviewOf(number) : 'nicht nötig';
  if (review === 'fehlt') {
    ctx.changed?.(number);
    throw new Error('Eine zweite KI muss den Pull Request erst prüfen. Das passiert automatisch nach deiner Antwort, danach bist du wieder dran. Beende jetzt deine Antwort.');
  }
  const tests = await checkRuns(gh, pr.head.sha);
  if (tests.state === 'läuft') throw new Error(`Die Tests laufen noch. Warte mit job_update (status warten, minutes 30, pull_request ${number}).`);
  if (tests.state === 'rot') throw new Error(`Die Tests sind rot: ${tests.failed.join(', ')}. Ursache mit ci_status (number ${number}) ansehen und beheben. Mit roten Tests wird nicht zusammengeführt.`);

  const notes = [tests.state === 'keine' ? 'Für diesen Stand gibt es keine Tests.' : 'Tests grün.', review === 'gescheitert' && 'Die Prüfung durch eine zweite KI hat nicht geklappt.'];
  return {
    live,
    sha: pr.head.sha,
    ask: !(byAgent || release) || review === 'gescheitert' || (live && tests.state === 'keine'),
    text: `${live ? 'Live stellen' : 'Zusammenführen'}: „${pr.title}“ (PR #${number}, ${pr.head.ref} → ${pr.base.ref}). ${notes.filter(Boolean).join(' ')}`,
    details: `${pr.html_url}\n${pr.changed_files} Datei(en), +${pr.additions}/−${pr.deletions}\n\n${pr.body || ''}`,
  };
}

async function merge({ number }, ctx) {
  const gh = client(ctx);
  const { sha, live } = ctx.plan;
  let done;
  // Manche Repositorys erlauben nur eine Art. sha: Nur genau der geprüfte Stand wird zusammengeführt.
  for (const method of ['merge', 'squash', 'rebase']) {
    try {
      done = await gh.request('PUT', `/pulls/${number}/merge`, { sha, merge_method: method });
      break;
    } catch (error) {
      if (method === 'rebase' || !/GitHub 405/.test(error.message) || !/not allowed/i.test(error.message)) throw error;
    }
  }
  if (!done.merged) throw new Error(`GitHub hat nicht zusammengeführt: ${done.message || 'unbekannter Grund'}`);
  ctx.merged?.(number);
  ctx.note(`${live ? '🚀' : '✅'} PR #${number} ist ${live ? 'live' : 'im Arbeitsstand'} (zusammengeführt von ${ctx.agentName}).`);
  return live ? 'Zusammengeführt. Sieh nach, ob die Veröffentlichung wirklich geklappt hat, bevor du „live“ meldest.' : 'Zusammengeführt.';
}

async function release({ title, description }, ctx) {
  const gh = client(ctx);
  const work = await gh.workBranch();
  const { default_branch: main } = await gh.request('GET', '');
  if (work === main) return `Dieses Repository hat keinen eigenen Arbeitsstand. Pull Requests gehen direkt nach ${main}, live geht es mit repo_merge.`;
  const { ahead_by: ahead, commits = [] } = await gh.request('GET', `/compare/${encodePath(main)}...${encodePath(work)}`);
  if (!ahead) return `Nichts zu tun: ${main} hat schon alles aus ${work}.`;
  const [owner] = ctx.github.repo.split('/');
  const open = await gh.request('GET', `/pulls?state=open&base=${encodeURIComponent(main)}&head=${encodeURIComponent(`${owner}:${work}`)}`);
  const pr = open[0] || (await gh.request('POST', '/pulls', { title, head: work, base: main, body: `${description}\n\n— ${ctx.agentName} über Trio` }));
  if (!open[0]) ctx.note(`🔀 ${ctx.agentName} hat PR #${pr.number} geöffnet, mit dem ${work} live geht: ${title}\n${pr.html_url}`);
  return `Pull Request #${pr.number} (${work} → ${main}): ${pr.html_url}. Sind die Tests grün, stellst du ihn mit repo_merge live.${commits.length ? `\nDamit geht alles live, was seit dem letzten Mal dazukam (nenn der Projektleitung, was nicht zu deinem Auftrag gehört):\n${commits.slice(-30).map((c) => `- ${c.commit.message.split('\n')[0]}`).join('\n')}` : ''}`;
}

/** Stand der Tests zu einem Commit: 'läuft' | 'grün' | 'rot' | 'keine'. Je Ablauf zählt nur der neueste Lauf. */
async function checkRuns(gh, sha) {
  let runs;
  try {
    runs = (await gh.request('GET', `/actions/runs?head_sha=${sha}&per_page=50`)).workflow_runs || [];
  } catch (error) {
    throw new Error(`Teststand nicht lesbar (${error.message}). ${ACTIONS_HINT}`);
  }
  if (!runs.length) {
    const { commit } = await gh.request('GET', `/commits/${sha}`);
    return { state: Date.now() - Date.parse(commit.committer.date) < TESTS_APPEAR_MS ? 'läuft' : 'keine' };
  }
  const newest = new Map();
  for (const run of runs) {
    const key = `${run.workflow_id} ${run.event}`;
    if (!(newest.get(key)?.run_number > run.run_number)) newest.set(key, run);
  }
  const all = [...newest.values()];
  if (all.some((r) => r.status !== 'completed')) return { state: 'läuft' };
  const failed = all.filter((r) => !['success', 'neutral', 'skipped'].includes(r.conclusion)).map((r) => r.name);
  return failed.length ? { state: 'rot', failed } : { state: 'grün' };
}

/** Neueste IPA eines Repositorys: aus einer Veröffentlichung oder einem Bau-Ergebnis, dessen Name „ipa“ enthält. */
export async function newestIpa({ github, fetchImpl }, wanted) {
  const gh = client({ github, fetchImpl }, { repo: wanted });
  const [releases, artifacts] = await Promise.all([
    gh.request('GET', '/releases?per_page=15'),
    gh.request('GET', '/actions/artifacts?per_page=50').then((r) => r.artifacts || [], () => []),
  ]);
  const found = [
    ...releases.flatMap((r) => r.assets.filter((a) => /\.ipa$/i.test(a.name)).map((a) => ({ kind: 'release', id: a.id, name: a.name, note: r.tag_name, at: a.updated_at || a.created_at }))),
    ...artifacts.filter((a) => !a.expired && /ipa/i.test(a.name)).map((a) => ({ kind: 'artifact', id: a.id, name: a.name, note: a.workflow_run?.head_branch || '', at: a.created_at })),
  ];
  return found.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] || null;
}

/** Kurzlebige Adresse einer IPA, die ohne Anmeldung funktioniert (für den Mac). */
export async function ipaLocation({ github, fetchImpl }, wanted, { kind, id }) {
  const gh = client({ github, fetchImpl }, { repo: wanted });
  return gh.location(kind === 'release' ? `/releases/assets/${id}` : `/actions/artifacts/${id}/zip`);
}

/** Startet einen Ablauf auf dem Haupt-Branch. @returns {Promise<boolean>} false: Den Ablauf gibt es dort nicht. */
export async function dispatchWorkflow({ github, fetchImpl }, wanted, workflow, inputs) {
  const gh = client({ github, fetchImpl }, { repo: wanted });
  const { default_branch: ref } = await gh.request('GET', '');
  try {
    await gh.request('POST', `/actions/workflows/${workflow}/dispatches`, { ref, inputs });
    return true;
  } catch (error) {
    if (/GitHub (404|422)/.test(error.message)) return false;
    throw error;
  }
}

/** Für den Wächter: Stand der Tests auf dem Arbeitsstand. */
export async function workBranchTests({ github, fetchImpl }) {
  const gh = client({ github, fetchImpl });
  const branch = await gh.workBranch();
  const { sha } = (await gh.request('GET', `/git/ref/heads/${encodePath(branch)}`)).object;
  return { branch, sha, ...(await checkRuns(gh, sha)) };
}

/** Für den Wecker: Laufen die Tests eines Pull Requests noch? */
export async function testsRunning({ github, fetchImpl }, number) {
  const gh = client({ github, fetchImpl });
  const pr = await gh.request('GET', `/pulls/${number}`);
  return pr.state === 'open' && (await checkRuns(gh, pr.head.sha)).state === 'läuft';
}

/** Ersetzt genaue Textstellen. Jede muss genau einmal vorkommen, sonst passiert nichts. */
export function applyEdits(source, edits) {
  const crlf = source.includes('\r\n') && !/(^|[^\r])\n/.test(source);
  let text = crlf ? source.replaceAll('\r\n', '\n') : source;
  for (const [i, edit] of edits.entries()) {
    const from = crlf ? edit.old_text.replaceAll('\r\n', '\n') : edit.old_text;
    const to = crlf ? edit.new_text.replaceAll('\r\n', '\n') : edit.new_text;
    const at = from ? text.indexOf(from) : -1;
    if (at < 0) return { problem: `Stelle ${i + 1} nicht gefunden. Lies die Datei noch einmal mit repo_read und übernimm den Text genau.` };
    if (text.indexOf(from, at + 1) >= 0) return { problem: `Stelle ${i + 1} kommt mehrfach vor. Nimm mehr Zeilen drumherum dazu.` };
    text = text.slice(0, at) + to + text.slice(at + from.length);
  }
  return { text: crlf ? text.replaceAll('\n', '\r\n') : text };
}

/** Abschnitt in ganzen Zeilen, höchstens MAX_FILE_CHARS lang. */
export function lineRange(text, fromLine, toLine) {
  const lines = text.split('\n');
  const total = lines.length;
  const from = Math.min(Math.max(1, fromLine || 1), total);
  const wanted = Math.min(Math.max(from, toLine || total), total);
  let to = from;
  let size = lines[from - 1].length;
  while (to < wanted && size + 1 + lines[to].length <= MAX_FILE_CHARS) {
    size += 1 + lines[to].length;
    to += 1;
  }
  return { from, to, total, part: lines.slice(from - 1, to).join('\n').slice(0, MAX_FILE_CHARS) };
}

/** Regeln und Arbeitsstand des Repos für die Systemanweisung. Fehler stören den Chat nicht. */
export async function loadRepoContext({ github, fetchImpl }) {
  const gh = client({ github, fetchImpl }, { timeoutMs: 6_000 });
  const branch = await gh.workBranch();
  const file = await gh.request('GET', `/contents/AGENTS.md?ref=${encodeURIComponent(branch)}`, undefined, true);
  return { branch, rules: file?.encoding === 'base64' ? decodeText(decodeBase64(file.content)) || '' : '' };
}

/** Vorhandenes Repository prüfen → richtiger Name (Groß-/Kleinschreibung). */
export async function findRepo(ctx, repo) {
  const found = await client(ctx, { repo }).request('GET', '', undefined, true);
  if (!found) throw new Error(`Das Repository ${repo} gibt es nicht oder Trio darf es nicht sehen. Zugang: connect_request (service github).`);
  return found.full_name;
}

/** Neues privates Repository im Konto der Projektleitung → besitzer/name. */
export async function createRepo(ctx, name, description) {
  if (!/^[\w.-]{1,100}$/.test(name)) throw new Error('Der Name eines Repositorys darf nur Buchstaben, Ziffern, Punkt, Binde- und Unterstrich enthalten.');
  try {
    const repo = await client(ctx, { repo: null }).request('POST', '/user/repos', { name, description: description.replace(/\s+/g, ' ').slice(0, 300), private: true, auto_init: true });
    return repo.full_name;
  } catch (error) {
    if (!/GitHub 40[34]/.test(error.message)) throw error;
    throw new Error(`Trio darf keine Repositorys anlegen (${error.message}). Die Projektleitung kann es selbst anlegen: https://github.com/new – danach mit repo verknüpfen.`);
  }
}

async function jobLog(gh, id) {
  try {
    const log = await (await gh.raw(`/actions/jobs/${id}/logs`, 30_000)).text();
    const lines = log.slice(-200_000).split('\n').map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, '').trimEnd());
    const error = lines.findLastIndex((l) => l.includes('##[error]'));
    const end = error >= 0 ? error + 1 : lines.length;
    return lines.slice(Math.max(0, end - 60), end).join('\n').slice(-6000);
  } catch (error) {
    return `(nicht lesbar: ${error.message}. ${ACTIONS_HINT})`;
  }
}

/** @param {string|null} [o.repo]  besitzer/name; ohne Angabe das Repository des Projekts, null = Konto-Ebene */
function client(ctx, { repo: wanted, timeoutMs = 30_000 } = {}) {
  if (!ctx.github?.token) throw new Error('GitHub ist nicht verbunden. Fordere den Zugang mit connect_request (service github) an.');
  const { token } = ctx.github;
  const repo = wanted === null ? null : cleanRepo(wanted) || ctx.github.repo;
  if (wanted !== null && !repo) throw new Error('Zu diesem Chat gehört kein Repository. Gib repo an (besitzer/name, siehe github_repos).');
  const root = `https://api.github.com${repo ? `/repos/${repo}` : ''}`;
  const fetchImpl = ctx.fetchImpl || fetch;
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'trio-chat',
  };

  async function fail(response) {
    const text = await response.text();
    let message = text;
    try {
      message = JSON.parse(text).message || text;
    } catch {
      // kein JSON
    }
    const access = [401, 403].includes(response.status) && !/rate limit/i.test(message) ? ' – Zugang oder Rechte fehlen, anfordern mit connect_request (service github).' : '';
    throw new Error(`GitHub ${response.status}: ${String(message).slice(0, 200)}${access}`);
  }

  async function request(method, path, body, allowNotFound = false) {
    const response = await fetchImpl(`${root}${path}`, {
      method,
      headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (allowNotFound && response.status === 404) return null;
    if (!response.ok) await fail(response);
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  }

  return {
    request,
    /** Wohin GitHub zum Herunterladen weiterleitet. */
    async location(path) {
      const response = await fetchImpl(`${root}${path}`, { headers: { ...headers, accept: 'application/octet-stream' }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      const target = response.headers.get('location');
      await response.body?.cancel();
      if (!target) throw new Error(`GitHub ${response.status}: kein Download möglich.`);
      return target;
    },
    /** Antwort ohne JSON (Archiv, Protokoll). */
    async raw(path, ms) {
      const response = await fetchImpl(`${root}${path}`, { headers, signal: AbortSignal.timeout(ms) });
      if (!response.ok) await fail(response);
      return response;
    },
    /** Arbeitsstand: dev, wenn vorhanden, sonst der Standard-Branch (gemerkt für diese Antwort). */
    async workBranch() {
      const known = (ctx.github.branches ||= {});
      known[repo] ||= (await request('GET', '/git/ref/heads/dev', undefined, true)) ? 'dev' : (await request('GET', '')).default_branch;
      return known[repo];
    },
  };
}

function cleanPath(path) {
  const clean = String(path || '').replace(/^\/+/, '');
  if (!clean || clean.split('/').includes('..')) throw new Error('Ungültiger Pfad.');
  return clean;
}

function encodePath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

function decodeBase64(b64) {
  const binary = atob(String(b64).replace(/\s/g, ''));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** Text oder null. Streng, damit eine Binärdatei nicht beschädigt zurückgeschrieben wird. */
function decodeText(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}
