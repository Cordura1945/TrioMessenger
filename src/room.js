// Der Chatraum (Durable Object): Verlauf, Aufgaben, Einstellungen, Zugangsdaten
// und die Abstimmung, wer als Nächstes antwortet.
//
// Die KIs werden ausschließlich über ClientRegistry → AIClient angesprochen.
// Zugangsdaten liegen zentral im CredentialStore; dieser Code liest keine Keys.
import { DurableObject } from 'cloudflare:workers';
import { AGENT_ORDER, AGENTS, findMentions } from './agents.js';
import { PROVIDER_INFO, createDefaultRegistry } from './ai/registry.js';
import { CREDENTIAL_NAMES, CredentialStore } from './auth/credentials.js';
import { PASS_TOKEN, buildSystemPrompt, buildTranscript, cleanReply } from './prompt.js';
import { equalStrings, hashPassword, randomToken, sha256Hex, verifyPassword } from './security.js';
import { githubTools } from './tools/github.js';
import { taskTools } from './tools/tasks.js';

const HISTORY_FOR_CLIENTS = 300;
const HISTORY_FOR_AGENTS = 80;
const MAX_TOOL_ROUNDS = 8;
const SESSION_DAYS = 90;
const DRAFT_INTERVAL_MS = 120;

export const DEFAULT_SETTINGS = {
  userName: '',
  project:
    'LUMI – eine iOS-App für Kinder von 2 bis 7 Jahren mit der Eule Lumi: Live-Gespräche, Gute-Nacht-Geschichten und ein Elternbereich. Kindgerecht, ruhig und datensparsam. Gebaut wird ohne Mac über GitHub Actions.',
  githubRepo: 'Cordura1945/lumi-ios',
  responders: 'alle',
  maxTurns: 6,
  maxTokens: 4096,
  agents: Object.fromEntries(
    Object.values(AGENTS).map((a) => [a.id, { enabled: true, model: a.defaultModel, role: a.role, authType: 'apiKey' }]),
  ),
};

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, author TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'chat', text TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, assignee TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'offen', notes TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS credentials (name TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, created INTEGER NOT NULL, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS usage (agent TEXT NOT NULL, day TEXT NOT NULL, input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, replies INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (agent, day))`,
];

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    for (const statement of SCHEMA) this.sql.exec(statement);

    this.credentials = new CredentialStore(
      {
        read: (name) => this.sql.exec('SELECT value FROM credentials WHERE name = ?', name).toArray()[0]?.value || null,
        write: (name, value) =>
          this.sql.exec(
            'INSERT INTO credentials (name, value, updated) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated = excluded.updated',
            name,
            value,
            Date.now(),
          ),
        remove: (name) => this.sql.exec('DELETE FROM credentials WHERE name = ?', name),
      },
      env,
    );
    this.registry = createDefaultRegistry({ chatgptOAuth: env.TRIO_CHATGPT_OAUTH === '1' });
    this.fetchImpl = undefined; // für Tests austauschbar

    this.queue = [];
    this.running = false;
    this.abort = null;
    this.stopRequested = false;
    this.turns = 0;
    this.typing = null;
    this.loginFailures = [];

    if (typeof WebSocketRequestResponsePair !== 'undefined') {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
  }

  // ---------------------------------------------------------------- Verbindung

  async fetch(request) {
    if (new URL(request.url).pathname === '/health') {
      return Response.json({ ok: true, setup: !this.env.APP_PASSWORD && !this.passwordRecord() });
    }
    if (request.headers.get('upgrade') !== 'websocket') return new Response('Erwarte WebSocket', { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ auth: false });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 100_000) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const authed = ws.deserializeAttachment()?.auth === true;
    try {
      if (!authed) return await this.handleAuth(ws, msg);
      await this.handle(ws, msg);
    } catch (error) {
      this.send(ws, { type: 'error', text: error.message || String(error) });
    }
  }

  async webSocketClose(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {
      // bereits geschlossen
    }
  }

  async webSocketError() {}

  // ---------------------------------------------------------------- Anmeldung

  passwordRecord() {
    return this.sql.exec("SELECT value FROM settings WHERE key = 'password'").toArray()[0]?.value || null;
  }

  async handleAuth(ws, msg) {
    const envPassword = this.env.APP_PASSWORD;
    const stored = this.passwordRecord();
    const needsSetup = !envPassword && !stored;

    if (msg.type === 'hello') {
      if (!needsSetup && msg.token && (await this.validSession(msg.token))) return this.admit(ws);
      return this.send(ws, { type: 'auth_required', setup: needsSetup });
    }

    if (msg.type === 'setup') {
      if (!needsSetup) return this.send(ws, { type: 'auth_required', setup: false, error: 'Es gibt schon ein Passwort.' });
      const password = String(msg.password || '');
      if (password.length < 8) return this.send(ws, { type: 'auth_required', setup: true, error: 'Mindestens 8 Zeichen.' });
      this.sql.exec("INSERT INTO settings (key, value) VALUES ('password', ?)", await hashPassword(password));
      return this.admit(ws, await this.newSession());
    }

    if (msg.type === 'login') {
      const now = Date.now();
      this.loginFailures = this.loginFailures.filter((t) => now - t < 5 * 60_000);
      if (this.loginFailures.length >= 5) {
        return this.send(ws, { type: 'auth_required', setup: false, error: 'Zu viele Versuche. Bitte in ein paar Minuten noch einmal.' });
      }
      const password = String(msg.password || '');
      const ok = envPassword ? await equalStrings(password, envPassword) : stored ? await verifyPassword(password, stored) : false;
      if (!ok) {
        this.loginFailures.push(now);
        await new Promise((r) => setTimeout(r, 600));
        return this.send(ws, { type: 'auth_required', setup: needsSetup, error: 'Passwort stimmt nicht.' });
      }
      return this.admit(ws, await this.newSession());
    }

    this.send(ws, { type: 'auth_required', setup: needsSetup });
  }

  async newSession() {
    const token = randomToken();
    const now = Date.now();
    this.sql.exec('DELETE FROM sessions WHERE expires < ?', now);
    this.sql.exec('INSERT INTO sessions (token_hash, created, expires) VALUES (?, ?, ?)', await sha256Hex(token), now, now + SESSION_DAYS * 86_400_000);
    return token;
  }

  async validSession(token) {
    const row = this.sql.exec('SELECT expires FROM sessions WHERE token_hash = ?', await sha256Hex(String(token))).toArray()[0];
    return Boolean(row && row.expires > Date.now());
  }

  async admit(ws, token) {
    ws.serializeAttachment({ auth: true });
    if (token) this.send(ws, { type: 'session', token });
    this.send(ws, {
      type: 'init',
      messages: this.recentMessages(HISTORY_FOR_CLIENTS),
      tasks: this.listTasks(),
      ...(await this.settingsPayload()),
      busy: this.running,
      typing: this.typing,
    });
  }

  // ---------------------------------------------------------------- Befehle der App

  async handle(ws, msg) {
    switch (msg.type) {
      case 'send':
        return this.onUserMessage(String(msg.text || '').trim().slice(0, 8000));
      case 'stop':
        return this.stop();
      case 'task_create': {
        const title = String(msg.title || '').trim().slice(0, 200);
        if (!title) return;
        const task = this.createTask({ title, assignee: validAssignee(msg.assignee), notes: '', createdBy: 'mensch' });
        this.addEvent(`📋 Neue Aufgabe #${task.id} → ${this.displayName(task.assignee)}: ${title}`);
        return this.broadcastTasks();
      }
      case 'task_update': {
        const changes = {};
        if (['offen', 'in_arbeit', 'erledigt'].includes(msg.status)) changes.status = msg.status;
        if (msg.assignee) changes.assignee = validAssignee(msg.assignee);
        this.updateTask(Number(msg.id), changes);
        return this.broadcastTasks();
      }
      case 'task_delete':
        this.sql.exec('DELETE FROM tasks WHERE id = ?', Number(msg.id));
        return this.broadcastTasks();
      case 'settings':
        this.saveSettings(msg.settings || {});
        return this.broadcast({ type: 'settings', ...(await this.settingsPayload()) });
      case 'credential_set':
        if (!CREDENTIAL_NAMES.includes(msg.name)) return;
        await this.credentials.set(msg.name, msg.value);
        return this.broadcast({ type: 'settings', ...(await this.settingsPayload()) });
      case 'credential_delete':
        if (!CREDENTIAL_NAMES.includes(msg.name)) return;
        await this.credentials.delete(msg.name);
        return this.broadcast({ type: 'settings', ...(await this.settingsPayload()) });
      case 'models':
        return this.sendModels(ws, msg.agent);
      case 'clear_chat':
        if (this.running) return this.send(ws, { type: 'error', text: 'Erst stoppen, dann leeren.' });
        this.sql.exec('DELETE FROM messages');
        return this.broadcast({ type: 'cleared' });
      case 'logout':
        ws.serializeAttachment({ auth: false });
        if (msg.token) this.sql.exec('DELETE FROM sessions WHERE token_hash = ?', await sha256Hex(String(msg.token)));
        return this.send(ws, { type: 'auth_required', setup: false });
      default:
        return undefined;
    }
  }

  async sendModels(ws, agentId) {
    const agent = AGENTS[agentId];
    if (!agent) return;
    try {
      const { client } = this.clientFor(agentId);
      const models = await client.getModels();
      this.send(ws, { type: 'models', agent: agentId, models });
    } catch (error) {
      this.send(ws, { type: 'models', agent: agentId, models: [], error: error.message });
    }
  }

  // ---------------------------------------------------------------- Ablauf im Chat

  onUserMessage(text) {
    if (!text) return;
    this.addMessage('mensch', text);
    const settings = this.settings();
    const enabled = AGENT_ORDER.filter((id) => settings.agents[id]?.enabled);
    let targets = findMentions(text).filter((id) => enabled.includes(id));
    if (!targets.length) {
      targets = settings.responders === 'alle' ? enabled : enabled.filter((id) => id === settings.responders);
    }
    for (const id of targets) if (!this.queue.includes(id)) this.queue.push(id);
    this.turns = 0;
    if (!this.running) {
      const run = this.runQueue().catch((error) => console.error('Ablauf abgebrochen', error));
      if (typeof this.ctx.waitUntil === 'function') this.ctx.waitUntil(run);
    }
    return undefined;
  }

  async runQueue() {
    if (this.running) return;
    this.running = true;
    this.stopRequested = false;
    this.broadcast({ type: 'busy', busy: true });
    try {
      while (this.queue.length && !this.stopRequested) {
        const settings = this.settings();
        if (this.turns >= settings.maxTurns) {
          this.addEvent(`⏸ ${settings.maxTurns} KI-Antworten am Stück – jetzt bist du wieder dran.`);
          break;
        }
        const agentId = this.queue.shift();
        if (!settings.agents[agentId]?.enabled) continue;
        this.turns += 1;
        const handoffs = await this.runAgent(agentId);
        for (const id of handoffs) {
          if (id !== agentId && settings.agents[id]?.enabled && !this.queue.includes(id)) this.queue.push(id);
        }
      }
    } finally {
      this.queue = [];
      this.running = false;
      this.abort = null;
      this.setTyping(null);
      this.broadcast({ type: 'busy', busy: false });
    }
  }

  stop() {
    if (!this.running) return;
    this.stopRequested = true;
    this.queue = [];
    this.abort?.abort();
    this.addEvent('⏹ Gestoppt.');
  }

  clientFor(agentId) {
    const config = this.settings().agents[agentId];
    return this.registry.create({
      provider: AGENTS[agentId].provider,
      authType: config.authType,
      model: config.model,
      credentials: this.credentials,
      fetchImpl: this.fetchImpl,
    });
  }

  /** Lässt ein KI-Mitglied antworten. Gibt zurück, wer danach dran sein soll. */
  async runAgent(agentId) {
    const agent = AGENTS[agentId];
    const settings = this.settings();
    const handoffs = new Set();
    const { auth, client } = this.clientFor(agentId);

    if (!(await auth.isConfigured())) {
      const note = `🔑 ${agent.name} hat noch keinen Zugang. Trag ihn unter Einstellungen → ${agent.name} ein.`;
      if (this.recentMessages(1)[0]?.text !== note) this.addEvent(note);
      return handoffs;
    }

    const github = await this.githubConfig();
    const tools = [...taskTools(), ...(github ? githubTools() : [])];
    const toolContext = {
      agentId,
      agentName: agent.name,
      github,
      fetchImpl: this.fetchImpl,
      tasks: { create: (t) => this.createTask(t), update: (id, c) => this.updateTask(id, c) },
      handoff: (id) => {
        if (AGENTS[id]) handoffs.add(id);
      },
      note: (text) => this.addEvent(text),
      displayName: (id) => this.displayName(id),
    };

    const activeAgents = AGENT_ORDER.filter((id) => settings.agents[id]?.enabled);
    const system = buildSystemPrompt({ agentId, settings: this.promptSettings(settings), tasks: this.listTasks(true), activeAgents, hasGithub: Boolean(github) });
    const messages = [
      { role: 'user', content: buildTranscript({ agentId, history: this.recentMessages(HISTORY_FOR_AGENTS), settings: this.promptSettings(settings) }) },
    ];

    this.abort = new AbortController();
    this.setTyping(agentId);
    const segments = [];
    let lastDraft = 0;

    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS && !this.stopRequested; round++) {
        let response = null;
        let current = '';
        for await (const event of client.streamMessage({ system, messages, tools, maxTokens: settings.maxTokens, signal: this.abort.signal })) {
          if (event.type === 'text') {
            current += event.delta;
            const now = Date.now();
            if (now - lastDraft > DRAFT_INTERVAL_MS) {
              lastDraft = now;
              this.broadcast({ type: 'draft', agent: agentId, text: cleanReply([...segments, current].join('\n\n'), agentId) });
            }
          } else if (event.type === 'done') {
            response = event.response;
          }
        }
        if (!response) break;
        this.recordUsage(agentId, response.usage);
        if (response.text) segments.push(response.text);
        if (!response.toolCalls.length) break;

        messages.push({ role: 'assistant', content: response.text, toolCalls: response.toolCalls });
        for (const call of response.toolCalls) {
          const tool = tools.find((t) => t.name === call.name);
          let result;
          try {
            result = tool ? await tool.run(call.args || {}, toolContext) : `Unbekanntes Werkzeug: ${call.name}`;
          } catch (error) {
            result = `Fehler: ${error.message}`;
          }
          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: String(result).slice(0, 50_000) });
        }
        if (round === MAX_TOOL_ROUNDS - 1) segments.push('(Ich habe die Werkzeug-Grenze für diese Runde erreicht.)');
      }
    } catch (error) {
      this.broadcast({ type: 'draft', agent: agentId, text: '' });
      if (this.stopRequested || error.name === 'AbortError') return new Set();
      this.addEvent(`⚠️ ${error.message}`, 'error');
      return new Set();
    }

    const text = cleanReply(segments.join('\n\n'), agentId);
    this.broadcast({ type: 'draft', agent: agentId, text: '' });
    if (!text || text.replace(PASS_TOKEN, '').trim() === '') return handoffs;

    this.addMessage(agentId, text.replace(PASS_TOKEN, '').trim());
    for (const id of findMentions(text)) handoffs.add(id);
    handoffs.delete(agentId);
    return handoffs;
  }

  setTyping(agentId) {
    this.typing = agentId;
    this.broadcast({ type: 'typing', agent: agentId });
  }

  // ---------------------------------------------------------------- Daten

  addMessage(author, text, kind = 'chat') {
    const ts = Date.now();
    const row = this.sql.exec('INSERT INTO messages (ts, author, kind, text) VALUES (?, ?, ?, ?) RETURNING id', ts, author, kind, text).toArray()[0];
    const message = { id: row.id, ts, author, kind, text };
    this.broadcast({ type: 'message', message });
    return message;
  }

  addEvent(text, kind = 'event') {
    return this.addMessage('system', text, kind === 'error' ? 'error' : 'event');
  }

  recentMessages(limit) {
    return this.sql.exec('SELECT id, ts, author, kind, text FROM messages ORDER BY id DESC LIMIT ?', limit).toArray().reverse();
  }

  listTasks(openOnly = false) {
    const where = openOnly ? "WHERE status != 'erledigt'" : '';
    return this.sql.exec(`SELECT id, title, assignee, status, notes, created_by AS createdBy, updated FROM tasks ${where} ORDER BY id`).toArray();
  }

  createTask({ title, assignee, notes, createdBy }) {
    const now = Date.now();
    const row = this.sql
      .exec('INSERT INTO tasks (title, assignee, status, notes, created_by, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id', title, assignee, 'offen', notes || '', createdBy, now, now)
      .toArray()[0];
    this.broadcastTasks();
    return { id: row.id, title, assignee, status: 'offen', notes };
  }

  updateTask(id, changes) {
    const task = this.sql.exec('SELECT id, title, assignee, status, notes FROM tasks WHERE id = ?', id).toArray()[0];
    if (!task) return null;
    const next = { ...task, ...changes };
    this.sql.exec('UPDATE tasks SET assignee = ?, status = ?, notes = ?, updated = ? WHERE id = ?', next.assignee, next.status, next.notes, Date.now(), id);
    this.broadcastTasks();
    return next;
  }

  broadcastTasks() {
    this.broadcast({ type: 'tasks', tasks: this.listTasks() });
  }

  recordUsage(agentId, usage = {}) {
    const day = new Date().toISOString().slice(0, 10);
    this.sql.exec(
      'INSERT INTO usage (agent, day, input, output, replies) VALUES (?, ?, ?, ?, 1) ON CONFLICT(agent, day) DO UPDATE SET input = input + excluded.input, output = output + excluded.output, replies = replies + 1',
      agentId,
      day,
      usage.input || 0,
      usage.output || 0,
    );
  }

  usageSummary() {
    const since = new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    const rows = this.sql.exec('SELECT agent, day, input, output, replies FROM usage WHERE day >= ?', since).toArray();
    const out = {};
    for (const id of Object.keys(AGENTS)) out[id] = { today: { input: 0, output: 0 }, month: { input: 0, output: 0 } };
    for (const r of rows) {
      if (!out[r.agent]) continue;
      out[r.agent].month.input += r.input;
      out[r.agent].month.output += r.output;
      if (r.day === today) {
        out[r.agent].today.input += r.input;
        out[r.agent].today.output += r.output;
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- Einstellungen

  settings() {
    const raw = this.sql.exec("SELECT value FROM settings WHERE key = 'main'").toArray()[0]?.value;
    let saved = {};
    try {
      saved = raw ? JSON.parse(raw) : {};
    } catch {
      saved = {};
    }
    const agents = {};
    for (const id of Object.keys(AGENTS)) agents[id] = { ...DEFAULT_SETTINGS.agents[id], ...(saved.agents?.[id] || {}) };
    return { ...DEFAULT_SETTINGS, ...saved, agents };
  }

  promptSettings(settings) {
    return { ...settings, userName: settings.userName || 'Projektleitung' };
  }

  saveSettings(patch) {
    const current = this.settings();
    const next = { ...current };
    if (typeof patch.userName === 'string') next.userName = patch.userName.trim().slice(0, 40);
    if (typeof patch.project === 'string') next.project = patch.project.slice(0, 4000);
    if (typeof patch.githubRepo === 'string') {
      const repo = patch.githubRepo.trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
      next.githubRepo = /^[\w.-]+\/[\w.-]+$/.test(repo) || repo === '' ? repo : current.githubRepo;
    }
    if (patch.responders === 'alle' || AGENTS[patch.responders]) next.responders = patch.responders;
    if (Number.isFinite(patch.maxTurns)) next.maxTurns = Math.max(1, Math.min(20, Math.round(patch.maxTurns)));
    if (Number.isFinite(patch.maxTokens)) next.maxTokens = Math.max(256, Math.min(32_000, Math.round(patch.maxTokens)));
    if (patch.agents && typeof patch.agents === 'object') {
      for (const [id, p] of Object.entries(patch.agents)) {
        if (!AGENTS[id] || !p) continue;
        const a = { ...current.agents[id] };
        if (typeof p.enabled === 'boolean') a.enabled = p.enabled;
        if (typeof p.model === 'string' && p.model.trim()) a.model = p.model.trim().slice(0, 100);
        if (typeof p.role === 'string') a.role = p.role.slice(0, 600) || AGENTS[id].role;
        if (typeof p.authType === 'string' && this.registry.authTypes(AGENTS[id].provider).includes(p.authType)) a.authType = p.authType;
        next.agents[id] = a;
      }
    }
    this.sql.exec("INSERT INTO settings (key, value) VALUES ('main', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(next));
  }

  async githubConfig() {
    const repo = this.settings().githubRepo;
    const token = await this.credentials.get('github');
    return repo && token ? { repo, token } : null;
  }

  async settingsPayload() {
    const settings = this.settings();
    const agents = {};
    for (const a of Object.values(AGENTS)) {
      const { auth } = this.clientFor(a.id);
      agents[a.id] = {
        id: a.id,
        name: a.name,
        provider: a.provider,
        providerLabel: PROVIDER_INFO[a.provider].label,
        keyHint: PROVIDER_INFO[a.provider].keyHint,
        keyUrl: PROVIDER_INFO[a.provider].keyUrl,
        authTypes: this.registry.authTypes(a.provider),
        defaultRole: a.role,
        ready: settings.agents[a.id].enabled && (await auth.isConfigured()),
        authStatus: await auth.describe(),
      };
    }
    return {
      settings,
      agents,
      order: AGENT_ORDER,
      credentials: await this.credentials.describeAll(),
      usage: this.usageSummary(),
      passwordFromSecret: Boolean(this.env.APP_PASSWORD),
    };
  }

  displayName(id) {
    if (id === 'mensch') return this.settings().userName || 'dich';
    return AGENTS[id]?.name || id;
  }

  // ---------------------------------------------------------------- Senden

  send(ws, data) {
    try {
      ws.send(JSON.stringify(data));
    } catch {
      // Verbindung weg
    }
  }

  broadcast(data) {
    const payload = JSON.stringify(data);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.deserializeAttachment()?.auth !== true) continue;
      try {
        ws.send(payload);
      } catch {
        // Verbindung weg
      }
    }
  }
}

function validAssignee(value) {
  return value === 'mensch' || AGENTS[value] ? value : 'mensch';
}
