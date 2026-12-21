// Zugänge zu Diensten per Karte im Chat: Anmeldung, Weiterarbeiten, Rechte, Geheimhaltung.
import { describe, expect, setSystemTime, test } from 'bun:test';
import { openaiStream, team } from './harness.js';
import { newJob } from '../src/jobs.js';
import { riskOf } from '../src/tools/services.js';

const ORIGIN = 'https://trio.example.com';
const json = (o, status = 200, headers = {}) => Response.json(o, { status, headers });
const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const call = (name, args, id = name) => openaiStream({ tools: [{ id, name, args }] });
const say = (text) => openaiStream({ text });
const results = (body) => body.messages.filter((m) => m.role === 'tool').map((m) => m.content);

/** Nachbau von Cloudflares MCP-Server samt Anmeldung. */
function cloudflare({ cimd = false, pkce = true, expiresIn = 3600 } = {}) {
  const s = { valid: null, n: 0, calls: [], registered: 0, tokenRequests: [], refreshError: null };
  const issue = () => {
    s.valid = `geheim-${++s.n}`;
    return json({ access_token: s.valid, refresh_token: `erneuern-${s.n}`, expires_in: expiresIn });
  };
  s.mcp = ({ url, init, body }) => {
    const { pathname } = new URL(url);
    if (pathname === '/.well-known/oauth-protected-resource/mcp') return json({ resource: 'https://mcp.cloudflare.com/mcp', authorization_servers: ['https://mcp.cloudflare.com'], scopes_supported: ['workers:read', 'workers:write'] });
    if (pathname === '/.well-known/oauth-authorization-server') {
      return json({ authorization_endpoint: 'https://mcp.cloudflare.com/authorize', token_endpoint: 'https://mcp.cloudflare.com/token', registration_endpoint: 'https://mcp.cloudflare.com/register', ...(pkce ? { code_challenge_methods_supported: ['S256'] } : {}), client_id_metadata_document_supported: cimd });
    }
    if (pathname === '/register') {
      s.registered += 1;
      s.registration = body;
      return json({ client_id: 'trio-1' }, 201);
    }
    if (pathname === '/token') {
      const f = Object.fromEntries(new URLSearchParams(init.body));
      s.tokenRequests.push(f);
      if (f.grant_type === 'refresh_token' && s.refreshError) return json({ error: s.refreshError }, 400);
      return issue();
    }
    if (init.headers.authorization !== `Bearer ${s.valid}`) return json({}, 401, { 'www-authenticate': 'Bearer resource_metadata="https://mcp.cloudflare.com/.well-known/oauth-protected-resource/mcp"' });
    if (body.method === 'initialize') return json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } }, 200, { 'mcp-session-id': 'sitzung' });
    if (init.headers['mcp-protocol-version'] !== '2025-06-18' || init.headers['mcp-session-id'] !== 'sitzung') return json({ error: 'Sitzung' }, 400);
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const answer = (result) => new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    if (body.method === 'tools/list') return answer({ tools: [{ name: 'execute', description: 'Führt Code aus', inputSchema: { type: 'object', properties: { code: { type: 'string' } } } }, { name: 'docs', description: 'Doku' }] });
    s.calls.push(body.params);
    return answer({ content: [{ type: 'text', text: `Worker trio läuft (${s.calls.length})` }] });
  };
  return s;
}

/** Raum mit bekannter Adresse; accept(card) spielt Florian im Browser nach. */
async function setup(reply, cf = cloudflare(), options = {}) {
  const t = await team((name, body, n) => reply(n, body, name), { ...options, others: { 'mcp.cloudflare.com': cf.mcp, ...options.others } });
  t.room.setKey('origin', ORIGIN);
  const open = (path) => t.room.fetch(new Request(new URL(path, ORIGIN)));
  const accept = async (card) => {
    const start = await open(card.url);
    if (start.status !== 302) return { start };
    const target = new URL(start.headers.get('location'));
    const done = await open(`/connect/callback?code=c&state=${target.searchParams.get('state')}`);
    return { start, target, done };
  };
  /** Nimmt jede Zugangskarte an, sobald sie erscheint. */
  const auto = (fn = accept) => {
    const seen = new Set();
    t.ws.onMessage((m) => {
      for (const card of m.connects || []) if (!seen.has(card.id)) seen.add(card.id) && setTimeout(async () => (auto.last = await fn(card)), 1);
    });
    return auto;
  };
  const allow = (answer = true) => t.ws.onMessage((m) => m.type === 'approval' && setTimeout(() => t.say(t.ws, { type: 'approval_decide', id: m.card.id, allow: answer }), 1));
  return { ...t, cf, open, accept, auto, allow };
}

describe('Zugang per Karte', () => {
  test('annehmen, bestätigen, die KI arbeitet in derselben Antwort weiter; Ändern fragt einmal, Löschen immer', async () => {
    const execute = (code, id) => call('service_call', { service: 'cloudflare', tool: 'execute', args: { code } }, id);
    const steps = [
      () => call('connect_request', { service: 'cloudflare', reason: 'Protokolle ansehen' }),
      () => call('service_tools', { service: 'cloudflare' }),
      () => execute('cloudflare.request({ method: "GET", path: "/workers" })', 'a'),
      () => execute('cloudflare.request({ method: "PUT", path: "/workers", body: {} })', 'b'),
      () => execute('cloudflare.request({ method: "PATCH", path: "/workers", body: {} })', 'c'),
      () => execute('cloudflare.request({ method: "DELETE", path: "/workers/x" })', 'd'),
      () => say('Alles erledigt.'),
    ];
    const t = await setup((n) => steps[n - 1](), undefined, { settings: { approvals: { services: 'ask' } } });
    const auto = t.auto();
    t.allow();
    await t.ask('Schau nach, warum der Worker spinnt');
    const card = t.ws.of('connections').find((m) => m.connects.length).connects[0];
    expect(card).toMatchObject({ who: 'Claude', label: 'Cloudflare', reason: 'Protokolle ansehen', known: true, host: 'mcp.cloudflare.com' });
    // Anmeldung nach Vorschrift: PKCE, Ziel-Dienst, Rechte
    const { target, done } = auto.last;
    const p = Object.fromEntries(target.searchParams);
    expect(p).toMatchObject({ response_type: 'code', client_id: 'trio-1', redirect_uri: `${ORIGIN}/connect/callback`, code_challenge_method: 'S256', resource: 'https://mcp.cloudflare.com/mcp', scope: 'workers:read workers:write' });
    const [exchange] = t.cf.tokenRequests;
    expect(exchange).toMatchObject({ grant_type: 'authorization_code', code: 'c', client_id: 'trio-1', resource: 'https://mcp.cloudflare.com/mcp' });
    expect(b64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(exchange.code_verifier))))).toBe(p.code_challenge);
    expect(await done.text()).toContain('Cloudflare ist verbunden');
    // Vorher unsichtbar, danach sofort da
    const tools = t.seen.map((s) => s.body.tools.map((x) => x.function.name));
    expect(tools[0]).not.toContain('service_call');
    expect(tools[1]).toContain('service_call');
    expect(t.chat().at(-1).text).toBe('Alles erledigt.');
    expect(t.cf.calls).toHaveLength(4);
    const cards = t.ws.of('approval').map((m) => m.card.text);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toContain('etwas ändern (execute)');
    expect(cards[1]).toContain('löschen');
    expect(results(t.seen.at(-1).body)[2]).toContain('Worker trio läuft (1)');
  });

  test('volle Rechte: Ändern ohne Karte, aber nach dem Lesen fremder Webseiten fragt es einmal', async () => {
    const put = (id) => call('service_call', { service: 'cloudflare', tool: 'execute', args: { code: 'cloudflare.request({ method: "PUT", path: "/x" })' } }, id);
    for (const [foreign, cards] of [[false, 0], [true, 1]]) {
      const steps = [() => call('connect_request', { service: 'cloudflare', reason: 'x' }), () => put('a'), () => put('b'), () => say('ok'), () => call('job_update', { status: 'fertig', note: '-' }), () => say('Fertig.')];
      const t = await setup((n) => steps[n - 1]?.() || say('[PASS]'));
      t.auto();
      t.allow();
      t.room.saveJob(1, newJob({ goal: 'x', agentId: 'claude', foreign }));
      await t.ask('los');
      expect(t.ws.of('approval')).toHaveLength(cards);
      expect(t.cf.calls).toHaveLength(2);
    }
  });

  test('der Schlüssel taucht nirgends auf: nicht bei den KIs, nicht in der App', async () => {
    const steps = [() => call('connect_request', { service: 'cloudflare', reason: 'x' }), () => call('service_call', { service: 'cloudflare', tool: 'docs', args: {} }), () => say('ok')];
    const t = await setup((n) => steps[n - 1]());
    t.auto();
    await t.ask('los');
    const everything = JSON.stringify([t.ws.sent, t.seen, t.chat(), t.events()]);
    for (const secret of ['geheim-1', 'erneuern-1', t.cf.tokenRequests[0].code_verifier]) expect(everything).not.toContain(secret);
    // Auch die Anfrage-Nummer sehen nur die angemeldeten Geräte, nicht die KIs.
    const { id } = t.ws.of('connections').find((m) => m.connects.length).connects[0];
    expect(JSON.stringify(t.seen)).not.toContain(id);
  });

  test('eine Anfrage gilt nur einmal, und ohne gültige Nummer geht nichts', async () => {
    const t = await setup(() => say('ok'));
    await t.say(t.ws, { type: 'connect_start', service: 'cloudflare' });
    const card = t.ws.of('connections').at(-1).connects[0];
    const { start, done } = await t.accept(card);
    expect(start.status).toBe(302);
    expect(done.status).toBe(200);
    expect((await t.open(card.url)).status).toBe(400);
    expect((await t.open('/connect/callback?code=c&state=falsch')).status).toBe(400);
    expect((await t.open('/connect/callback?code=c')).status).toBe(400);
    expect(t.ws.of('connections').at(-1)).toMatchObject({ connects: [], connections: [{ id: 'cloudflare', label: 'Cloudflare' }] });
    await t.say(t.ws, { type: 'connection_remove', id: 'cloudflare' });
    expect(t.room.connections.list()).toEqual([]);
  });

  test('abgelehnt: Die KI erfährt es und fragt nicht weiter', async () => {
    const steps = [() => call('connect_request', { service: 'gitlab', reason: 'x' }), () => say('Dann ohne.')];
    const t = await setup((n) => steps[n - 1]());
    t.auto((card) => t.say(t.ws, { type: 'connect_refuse', id: card.id }));
    await t.ask('los');
    expect(results(t.seen.at(-1).body)[0]).toContain('hat abgelehnt');
    expect(t.room.connections.pending()).toEqual([]);
  });

  test('später angenommen, auch nach einem Neustart: Die KI macht von selbst weiter', async () => {
    const t = await setup(() => say('Weiter geht’s.'));
    t.room.connections.begin({ service: 'cloudflare', reason: 'x', chatId: 1, agentId: 'claude' });
    await t.accept(t.room.connections.pending()[0]);
    await t.idle();
    expect(t.seen[0].prompt).toContain('hat den Zugang zu Cloudflare erteilt');
    expect(t.chat().at(-1).text).toBe('Weiter geht’s.');
  });

  test('fremde Server sind erkennbar, interne Adressen verboten', async () => {
    const t = await setup(() => say('ok'));
    await t.say(t.ws, { type: 'connect_start', service: 'https://mcp.irgendwo.com/mcp' });
    expect(t.room.connections.pending()[0]).toMatchObject({ known: false, host: 'mcp.irgendwo.com' });
    for (const bad of ['http://mcp.irgendwo.com', 'https://localhost/mcp', 'https://10.0.0.1/mcp', 'quatsch']) {
      await t.say(t.ws, { type: 'connect_start', service: bad });
      expect(t.ws.of('error').at(-1).text).toContain('kennt Trio nicht');
    }
  });
});

describe('Zugang halten', () => {
  const connected = async (cf) => {
    const t = await setup(() => say('ok'), cf);
    await t.say(t.ws, { type: 'connect_start', service: 'cloudflare' });
    await t.accept(t.room.connections.pending()[0]);
    return t;
  };

  test('läuft er ab, erneuert Trio ihn einmal, auch bei gleichzeitigen Anfragen', async () => {
    const t = await connected(cloudflare({ expiresIn: 30 }));
    await Promise.all([t.room.connections.token('cloudflare'), t.room.connections.token('cloudflare')]);
    expect(t.cf.tokenRequests.filter((r) => r.grant_type === 'refresh_token')).toEqual([expect.objectContaining({ refresh_token: 'erneuern-1', resource: 'https://mcp.cloudflare.com/mcp' })]);
  });

  test('vom Dienst abgewiesen: einmal erneuern und wiederholen, sonst neu fragen', async () => {
    const t = await connected(cloudflare());
    t.cf.valid = 'anders';
    expect((await t.room.connections.call('cloudflare', 'docs', {})).text).toContain('Worker trio');
    t.cf.valid = 'anders';
    t.cf.refreshError = 'invalid_grant';
    await expect(t.room.connections.call('cloudflare', 'docs', {})).rejects.toThrow('nicht verbunden');
    expect(t.room.connections.list()).toEqual([]);
    expect(t.events().at(-1)).toContain('abgelaufen');
  });

  test('eine Störung beim Erneuern trennt nicht', async () => {
    const t = await connected(cloudflare({ expiresIn: 30 }));
    t.cf.refreshError = 'temporarily_unavailable';
    await expect(t.room.connections.token('cloudflare')).rejects.toThrow('Anmeldung fehlgeschlagen');
    expect(t.room.connections.has('cloudflare')).toBe(true);
  });

  test('Trio meldet sich bei einem Dienst nur einmal an; mit eigener Beschreibung gar nicht', async () => {
    const t = await connected(cloudflare());
    await t.say(t.ws, { type: 'connection_remove', id: 'cloudflare' });
    await t.say(t.ws, { type: 'connect_start', service: 'cloudflare' });
    await t.accept(t.room.connections.pending()[0]);
    expect(t.cf.registered).toBe(1);
    const c = await connected(cloudflare({ cimd: true }));
    expect(c.cf.registered).toBe(0);
    const document = await (await c.open('/connect/client.json')).json();
    expect(c.cf.tokenRequests[0].client_id).toBe(document.client_id);
    expect(document).toMatchObject({ client_id: `${ORIGIN}/connect/client.json`, client_name: 'Trio', redirect_uris: [`${ORIGIN}/connect/callback`] });
  });

  test('ohne sichere Anmeldung (PKCE) macht Trio nicht mit', async () => {
    const t = await setup(() => say('ok'), cloudflare({ pkce: false }));
    await t.say(t.ws, { type: 'connect_start', service: 'cloudflare' });
    const { start } = await t.accept(t.room.connections.pending()[0]);
    expect(start.status).toBe(400);
    expect(await start.text()).toContain('PKCE');
  });
});

describe('GitHub verbinden', () => {
  const github = ({ url, init }) => {
    const { host, pathname } = new URL(url);
    if (host === 'github.com' && pathname === '/login/oauth/access_token') return json({ access_token: 'ghu_geheim', refresh_token: 'ghr_1', expires_in: 28800 });
    if (pathname === '/app-manifests/code1/conversions') return json({ client_id: 'Iv1', client_secret: 'app-geheim', slug: 'trio-abc', pem: 'PRIVAT' }, 201);
    if (init.headers.authorization !== 'Bearer ghu_geheim') return json({ message: 'Bad credentials' }, 401);
    if (pathname === '/user') return json({ login: 'flo' });
    if (pathname === '/user/repos') return json([{ full_name: 'flo/mond' }]);
    return json({ message: 'Not Found' }, 404);
  };

  test('App anlegen, Repositorys wählen, bestätigen – danach sind die Werkzeuge sofort da', async () => {
    const steps = [() => call('connect_request', { service: 'github', reason: 'Repo suchen' }), () => call('github_repos', {}), () => say('Du hast flo/mond.')];
    const t = await setup((n) => steps[n - 1](), undefined, { others: { github } });
    let page;
    t.auto(async (card) => {
      const state = new URL(card.url).searchParams.get('s');
      const start = await t.open(card.url);
      page = { csp: start.headers.get('content-security-policy'), html: await start.text() };
      const created = await t.open(`/connect/github/created?code=code1&state=${state}`);
      expect(created.headers.get('location')).toBe('https://github.com/apps/trio-abc/installations/new');
      const installed = await t.open('/connect/github/installed?installation_id=1&setup_action=install');
      const authorize = new URL(installed.headers.get('location'));
      expect(authorize.href).toStartWith('https://github.com/login/oauth/authorize?client_id=Iv1');
      expect((await t.open(`/connect/callback?code=c&state=${authorize.searchParams.get('state')}`)).status).toBe(200);
    });
    await t.ask('Welche Repos habe ich?');
    expect(page.csp).toContain('form-action https://github.com');
    const manifest = JSON.parse(page.html.match(/name="manifest" value="([^"]+)"/)[1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)));
    expect(manifest).toMatchObject({ public: false, redirect_url: `${ORIGIN}/connect/github/created`, callback_urls: [`${ORIGIN}/connect/callback`], default_permissions: { contents: 'write', pull_requests: 'write', actions: 'write' } });
    expect(manifest.default_permissions).not.toHaveProperty('administration');
    expect(t.seen[0].body.tools.map((x) => x.function.name)).not.toContain('github_repos');
    expect(results(t.seen.at(-1).body)[1]).toContain('flo/mond');
    expect(t.room.connections.list()).toMatchObject([{ id: 'github', account: 'flo' }]);
    const stored = JSON.stringify(t.room.sql.exec('SELECT value FROM credentials').toArray());
    expect(stored).not.toContain('PRIVAT');
    expect(JSON.stringify([t.ws.sent, t.seen])).not.toMatch(/ghu_geheim|app-geheim|ghr_1/);
  });

  test('schon verbunden, aber es fehlt ein Repository: direkt zur Auswahl', async () => {
    const t = await setup(() => say('ok'), undefined, { others: { github } });
    t.room.connections.store.set('github:app', { id: 'Iv1', secret: 's', slug: 'trio-abc', origin: ORIGIN, installed: true });
    await t.say(t.ws, { type: 'connect_start', service: 'github' });
    const [card] = t.room.connections.pending();
    expect((await t.open(card.url)).headers.get('location')).toContain('/login/oauth/authorize');
    t.room.connections.store.set('connection:github', { id: 'github', label: 'GitHub', tokens: { access: 'ghu_geheim' } });
    expect((await t.open(card.url)).headers.get('location')).toContain('/installations/new');
  });
});

test('Wie riskant ist ein Aufruf? Im Zweifel fragen', () => {
  const execute = { name: 'execute' };
  const risk = (code, tool = execute) => riskOf(tool, { code }, true);
  expect(risk('return await cloudflare.request({ method: "GET", path: `/accounts/${accountId}/workers/scripts` })')).toBe('read');
  expect(risk('cloudflare.request({ method: "POST", path: "/x" })')).toBe('write');
  expect(risk('cloudflare.request({ ["meth" + "od"]: "PO" + "ST" })')).toBe('write');
  expect(risk('const m = "\\x44ELETE"')).toBe('write');
  expect(risk('cloudflare.request({ method: "DELETE" })')).toBe('delete');
  expect(riskOf({ name: 'list_issues' }, {}, true)).toBe('read');
  expect(riskOf({ name: 'list_issues', readOnly: true }, {}, false)).toBe('write'); // fremder Server
  expect(riskOf({ name: 'save_merge_request' }, {}, true)).toBe('write');
  expect(riskOf({ name: 'delete_branch', readOnly: true }, {}, true)).toBe('delete');
  expect(riskOf({ name: 'execute_sql' }, { query: 'DROP TABLE x' }, true)).toBe('delete');
});
