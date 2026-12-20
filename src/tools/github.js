// Werkzeuge für ein GitHub-Repository: lesen und Änderungen als Pull Request vorschlagen.
// Auf den Standard-Branch wird nie direkt geschrieben.

const MAX_FILE_CHARS = 40_000;
const MAX_DIFF_CHARS = 30_000;

export function githubTools() {
  return [
    {
      name: 'repo_files',
      description: 'Listet Dateien im Repository (optional nur unterhalb eines Pfads, optional auf einem Branch).',
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Ordner-Präfix, leer = alles' },
          ref: { type: 'string', description: 'Branch, leer = Standard-Branch' },
        },
      },
      async run(args, ctx) {
        const gh = client(ctx);
        const ref = args.ref || (await gh.defaultBranch());
        const tree = await gh.request('GET', `/git/trees/${encodeURIComponent(ref)}?recursive=1`);
        const prefix = String(args.path || '').replace(/^\/+/, '');
        const files = (tree.tree || [])
          .filter((e) => e.type === 'blob' && e.path.startsWith(prefix))
          .map((e) => e.path);
        ctx.note(`🔎 ${ctx.agentName} schaut ins Repo${prefix ? `: ${prefix}` : ''}`);
        const shown = files.slice(0, 400);
        return `${files.length} Dateien auf ${ref}${files.length > shown.length ? ' (gekürzt)' : ''}:\n${shown.join('\n')}`;
      },
    },
    {
      name: 'repo_read',
      description: 'Liest eine Textdatei aus dem Repository.',
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          ref: { type: 'string', description: 'Branch, leer = Standard-Branch' },
        },
        required: ['path'],
      },
      async run(args, ctx) {
        const gh = client(ctx);
        const path = cleanPath(args.path);
        const query = args.ref ? `?ref=${encodeURIComponent(args.ref)}` : '';
        const file = await gh.request('GET', `/contents/${encodePath(path)}${query}`);
        if (Array.isArray(file)) return `Das ist ein Ordner:\n${file.map((f) => f.path).join('\n')}`;
        if (file.encoding !== 'base64') return 'Datei kann nicht gelesen werden.';
        ctx.note(`📄 ${ctx.agentName} liest ${path}`);
        const text = decodeBase64(file.content);
        return text.length > MAX_FILE_CHARS ? `${text.slice(0, MAX_FILE_CHARS)}\n[… gekürzt]` : text;
      },
    },
    {
      name: 'repo_pull_requests',
      description: 'Listet offene Pull Requests.',
      schema: { type: 'object', properties: {} },
      async run(_args, ctx) {
        const prs = await client(ctx).request('GET', '/pulls?state=open&per_page=20');
        if (!prs.length) return 'Keine offenen Pull Requests.';
        return prs.map((p) => `#${p.number} ${p.title} (Branch ${p.head.ref}) ${p.html_url}`).join('\n');
      },
    },
    {
      name: 'repo_pr_diff',
      description: 'Zeigt die Änderungen eines Pull Requests (für Reviews).',
      schema: { type: 'object', properties: { number: { type: 'integer' } }, required: ['number'] },
      async run(args, ctx) {
        const files = await client(ctx).request('GET', `/pulls/${Number(args.number)}/files?per_page=100`);
        ctx.note(`🧐 ${ctx.agentName} prüft PR #${args.number}`);
        let out = '';
        for (const f of files) {
          out += `\n=== ${f.filename} (${f.status}, +${f.additions}/-${f.deletions})\n${f.patch || '(keine Textänderung)'}\n`;
          if (out.length > MAX_DIFF_CHARS) return `${out.slice(0, MAX_DIFF_CHARS)}\n[… gekürzt]`;
        }
        return out || 'Keine Dateien geändert.';
      },
    },
    {
      name: 'repo_propose_change',
      description:
        'Schreibt komplette Dateiinhalte in einen Arbeits-Branch (wird bei Bedarf vom Standard-Branch angelegt) und öffnet dafür einen Pull Request, falls es noch keinen gibt. Für Nachbesserungen denselben Branch erneut verwenden.',
      schema: {
        type: 'object',
        properties: {
          branch: { type: 'string', description: 'z. B. claude/sterne-button' },
          title: { type: 'string', description: 'Titel des Pull Requests' },
          description: { type: 'string', description: 'Was und warum' },
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: { path: { type: 'string' }, content: { type: 'string', description: 'kompletter neuer Inhalt' } },
              required: ['path', 'content'],
            },
          },
        },
        required: ['branch', 'title', 'files'],
      },
      async run(args, ctx) {
        const gh = client(ctx);
        const base = await gh.defaultBranch();
        const branch = String(args.branch || '').trim().replace(/[^A-Za-z0-9._/-]/g, '-').replace(/^\/+|\/+$/g, '');
        if (!branch || branch === base) return `Fehler: Bitte einen eigenen Branch-Namen verwenden (nicht ${base}).`;
        const files = Array.isArray(args.files) ? args.files.slice(0, 20) : [];
        if (!files.length) return 'Fehler: Keine Dateien angegeben.';

        await gh.ensureBranch(branch, base);
        for (const f of files) {
          const path = cleanPath(f.path);
          const existing = await gh.request('GET', `/contents/${encodePath(path)}?ref=${encodeURIComponent(branch)}`, undefined, true);
          await gh.request('PUT', `/contents/${encodePath(path)}`, {
            message: `${args.title} (${ctx.agentName})`,
            content: encodeBase64(String(f.content ?? '')),
            branch,
            ...(existing?.sha ? { sha: existing.sha } : {}),
          });
        }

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
          ctx.note(`🔀 ${ctx.agentName} hat PR #${pr.number} geöffnet: ${pr.title}\n${pr.html_url}`);
        } else {
          ctx.note(`🔀 ${ctx.agentName} hat PR #${pr.number} aktualisiert\n${pr.html_url}`);
        }
        return `Pull Request #${pr.number}: ${pr.html_url} (${files.length} Datei(en) auf ${branch}).`;
      },
    },
  ];
}

function client(ctx) {
  if (!ctx.github?.token || !ctx.github?.repo) throw new Error('GitHub ist nicht eingerichtet.');
  const { token, repo } = ctx.github;
  const fetchImpl = ctx.fetchImpl || fetch;
  let defaultBranchCache;

  async function request(method, path, body, allowNotFound = false) {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'trio-chat',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (allowNotFound && response.status === 404) return null;
    const text = await response.text();
    if (!response.ok) {
      let message = text;
      try {
        message = JSON.parse(text).message || text;
      } catch {
        // kein JSON
      }
      throw new Error(`GitHub ${response.status}: ${String(message).slice(0, 200)}`);
    }
    return text ? JSON.parse(text) : {};
  }

  return {
    request,
    async defaultBranch() {
      if (!defaultBranchCache) defaultBranchCache = (await request('GET', '')).default_branch;
      return defaultBranchCache;
    },
    async ensureBranch(branch, base) {
      const exists = await request('GET', `/git/ref/heads/${encodePath(branch)}`, undefined, true);
      if (exists) return;
      const head = await request('GET', `/git/ref/heads/${encodePath(base)}`);
      await request('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: head.object.sha });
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
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function encodeBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
