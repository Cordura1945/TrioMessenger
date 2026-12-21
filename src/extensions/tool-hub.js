// Issue #5. One instance per Room and stable project / credential configuration.
// Only the authenticated Room may call decide(). Never expose it as an AI tool.
import { AGENT_ORDER } from '../agents.js';
import { randomToken } from '../security.js';

const defaults = new Map([
  ['task_create', 'write'],
  ['task_update', 'write'],
  ['repo_files', 'read'],
  ['repo_read', 'read'],
  ['repo_pull_requests', 'read'],
  ['repo_pr_diff', 'read'],
  ['repo_propose_change', 'write'],
  ['memory_add', 'write'],
  ['memory_forget', 'write'],
  ['chat_search', 'read'],
  ['web_read', 'read'],
  ['github_repos', 'read'],
  ['project_set', 'write'],
  ['ci_status', 'read'],
  ['repo_search', 'read'],
  ['file_open', 'read'],
]);
const permissions = new Set(['read', 'write', 'paid', 'external']);
const labels = {
  read: 'Lesen',
  write: 'Schreibzugriff',
  external: 'Externer Zugriff',
  paid: 'Kostenpflichtiger Aufruf',
};
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Schreibende Werkzeuge, die ein festes Repository brauchen (policy.githubRepo). */
const repoWrites = ['repo_propose_change', 'repo_merge', 'repo_release'];
const fail = (message) => {
  throw new Error(message);
};

// Only accept plain JSON arguments. Snapshot and sort them so an approval cannot
// be reused after editing a nested value, or depend on object key order.
function canonical(value, depth = 0) {
  if (depth > 24) fail('Zu tief verschachtelt.');
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (Array.isArray(value)) return Array.from(value, (item) => canonical(item, depth + 1));
  if (!object(value) || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) fail('Kein JSON.');
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) fail('Reserviertes Feld.');
        return [key, canonical(value[key], depth + 1)];
      }),
  );
}

// Structural subset used by Trio tools. Tool handlers remain responsible for
// domain validation, e.g. path checks, protected branches and file limits.
function valid(schema, value) {
  if (schema.enum && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case 'object': {
      const fields = schema.properties || {};
      return (
        object(value) &&
        (schema.required || []).every((k) => Object.hasOwn(value, k)) &&
        Object.keys(value).every((k) =>
          Object.hasOwn(fields, k) ? valid(fields[k], value[k]) : schema.additionalProperties === true,
        )
      );
    }
    case 'array':
      return Array.isArray(value) && value.every((item) => valid(schema.items, item));
    case 'integer':
      return Number.isSafeInteger(value);
    case 'number':
      return Number.isFinite(value);
    case 'boolean':
    case 'string':
      return typeof value === schema.type;
    case 'null':
      return value === null;
    default:
      return false;
  }
}

function describe(name, args) {
  switch (name) {
    case 'task_create':
      return 'Aufgabe anlegen für ' + args.assignee + ' · ' + args.title;
    case 'task_update':
      return 'Aufgabe #' + args.id + ' ändern';
    case 'repo_propose_change':
      return 'Pull Request „' + args.title + '“ · ' + args.branch + ' · ' + args.files.map((f) => f.path).join(', ');
    case 'repo_release':
      return 'Pull Request zum Veröffentlichen öffnen: ' + args.title;
    case 'job_start':
      return 'Auftrag beginnen: ' + args.goal;
    case 'app_start':
      return 'App im Simulator starten (Mac bei GitHub)';
    case 'file_create':
      return 'Datei schicken: ' + args.name;
    case 'routine_set':
      return 'Routine anlegen: ' + (args.text || 'Tests beobachten');
    case 'connect_request':
      return 'Zugang anfragen: ' + args.service;
    case 'project_set':
      return 'Projekt „' + args.name + '“ · ' + (args.repo ? 'Repository ' + args.repo : args.new_repo ? 'neues privates Repository ' + args.new_repo : 'ohne Repository');
    case 'memory_add':
      return 'Merken: ' + args.text;
    case 'memory_forget':
      return 'Aus dem Gedächtnis löschen: M' + args.id;
    default:
      return name;
  }
}

/**
 * policy defaults to all registered tools for Trio's three agents. Optional
 * policy.agents is a closed map, e.g. {chatgpt:['repo_read','task_create']}.
 * policy.githubRepo pins the target of repo_propose_change. costEstimate(args)
 * returns a non-negative number in policy.currency or null for unknown cost.
 *
 * const verdict = hub.check(ctx.agentId, call);
 * if (verdict.deny) throw new Error(verdict.deny);
 * if (verdict.approval) {
 *   // Show text, cost, currency, target and details as plain text in the Room.
 *   // After an authenticated human decision, never from call.args:
 *   hub.decide(verdict.approval.id, allowed);
 * }
 * return hub.run(call, ctx); // rechecks policy and consumes a matching grant
 */
export function createToolHub({ tools, policy = {}, ttlMs = 120000, maxPending = 32 }) {
  if (
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < 1 ||
    ttlMs > 3600000 ||
    !Number.isSafeInteger(maxPending) ||
    maxPending < 1 ||
    maxPending > 256
  )
    fail('Ungültige Freigabegrenzen.');
  const registry = new Map();
  const pending = new Map();
  for (const t of tools) {
    const { name, description, schema, run, prepare, costEstimate } = t;
    if (
      !/^[a-zA-Z0-9_-]{1,64}$/.test(name) ||
      typeof name !== 'string' ||
      registry.has(name) ||
      typeof run !== 'function' ||
      (prepare !== undefined && typeof prepare !== 'function') ||
      schema?.type !== 'object' ||
      (costEstimate !== undefined && typeof costEstimate !== 'function')
    )
      fail('Ungültiges oder doppeltes Werkzeug.');
    // Existing writes cannot be downgraded by stale metadata.
    const permission = defaults.get(name) === 'write' ? 'write' : (t.permission ?? defaults.get(name));
    if (!permissions.has(permission) || (t.permission !== undefined && !permissions.has(t.permission)))
      fail('Berechtigung fehlt für ' + name);
    registry.set(name, {
      name,
      description,
      schema: structuredClone(schema),
      run,
      prepare,
      permission,
      costEstimate,
      paid: permission === 'paid' || t.permission === 'paid' || !!costEstimate,
    });
  }

  function visible(agent, tool) {
    if (!tool || !AGENT_ORDER.includes(agent)) return false;
    if (repoWrites.includes(tool.name) && !policy.githubRepo) return false;
    if (policy.agents !== undefined) {
      if (!policy.agents || !Object.hasOwn(policy.agents, agent)) return false;
      const allowed = policy.agents[agent];
      if (!Array.isArray(allowed) || !allowed.includes(tool.name)) return false;
    }
    return true;
  }
  function list(agent) {
    return [...registry.values()]
      .filter((t) => visible(agent, t))
      .map(({ name, description, schema }) => ({ name, description, schema: structuredClone(schema) }));
  }

  function inspect(agent, call) {
    const tool = registry.get(call?.name);
    if (!visible(agent, tool)) return { deny: 'Werkzeug nicht verfügbar.' };
    try {
      const args = canonical(call.args === undefined ? {} : call.args);
      const encoded = JSON.stringify(args);
      if (encoded.length > 256000 || !valid(tool.schema, args)) return { deny: 'Ungültige Werkzeugargumente.' };
      if (
        tool.name === 'repo_propose_change' &&
        (!/^[A-Za-z0-9._/-]+$/.test(args.branch) ||
          !args.branch.startsWith(agent + '/') ||
          args.branch.endsWith('/') ||
          !args.files.length ||
          args.files.length > 20)
      ) {
        return { deny: 'Eigenen Arbeitsbranch (' + agent + '/…) und 1 bis 20 Dateien angeben.' };
      }
      if (tool.permission === 'read' && !tool.paid) return { allow: true, tool, args };
      if (typeof call.id !== 'string' || !call.id.trim() || call.id.length > 256) return { deny: 'Aufruf-ID fehlt.' };
      const cost = tool.costEstimate ? (tool.costEstimate(structuredClone(args)) ?? null) : tool.paid ? null : 0;
      if (cost !== null && (!Number.isFinite(cost) || cost < 0)) return { deny: 'Ungültige Kostenschätzung.' };
      const currency = policy.currency ?? 'USD';
      if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return { deny: 'Ungültige Währung.' };
      const target = tool.name.startsWith('repo_') ? policy.githubRepo : policy.scope;
      if (target != null && typeof target !== 'string') return { deny: 'Ungültiges Ziel.' };
      const key = JSON.stringify([agent, call.id]);
      const fingerprint = JSON.stringify([tool.name, args, cost, currency, target]);
      return { key, fingerprint, tool, args, cost, currency, target };
    } catch {
      return { deny: 'Werkzeugprüfung fehlgeschlagen.' };
    }
  }
  function prune() {
    const now = Date.now();
    for (const [key, p] of pending) if (p.card.expiresAt <= now) pending.delete(key);
  }
  function check(agent, call) {
    prune();
    const v = inspect(agent, call);
    if (v.deny) return { deny: v.deny };
    if (v.allow) return { allow: true };
    const old = pending.get(v.key);
    if (old) {
      if (old.fingerprint !== v.fingerprint) return { deny: 'Aufruf wurde geändert. Neue Aufruf-ID erforderlich.' };
      return old.granted ? { allow: true } : { approval: structuredClone(old.card) };
    }
    if (pending.size >= maxPending) return { deny: 'Zu viele offene Freigaben.' };
    const { tool, args, cost, currency, target } = v;
    const card = {
      id: randomToken(16),
      agentId: agent,
      callId: call.id,
      name: tool.name,
      permission: tool.permission,
      text:
        labels[tool.permission] +
        (tool.paid && tool.permission !== 'paid' ? ' · mögliche Kosten' : '') +
        ' · ' +
        describe(tool.name, args).slice(0, 240),
      target: target || null,
      details: args,
      cost,
      currency,
      paid: tool.paid,
      expiresAt: Date.now() + ttlMs,
    };
    pending.set(v.key, { card, fingerprint: v.fingerprint, granted: false });
    return { approval: structuredClone(card) };
  }

  /**
   * Optionaler Schritt vor der Karte (Feld prepare eines Werkzeugs): prüft Voraussetzungen und beschreibt
   * die Folgen → { ask?, read?, text?, details?, … }. Wirft er, wird gar nicht erst gefragt.
   */
  async function prepare(agent, call, ctx) {
    const v = inspect(agent, call);
    return (!v.deny && (await v.tool.prepare?.(v.args, ctx))) || {};
  }

  // First explicit decision wins. Cancelling a turn also invalidates unused grants.
  function decide(id, allow) {
    prune();
    for (const [key, entry] of pending) {
      if (entry.card.id !== id || entry.granted) continue;
      if (allow === true) entry.granted = true;
      else pending.delete(key);
      return true;
    }
    return false;
  }
  function cancel(agent) {
    for (const [key, p] of pending) if (agent === undefined || agent === p.card.agentId) pending.delete(key);
  }
  async function run(call, ctx) {
    prune();
    const agent = ctx?.agentId;
    const v = inspect(agent, call);
    if (v.deny) fail(v.deny);
    if (!v.allow) {
      const grant = pending.get(v.key);
      if (!grant?.granted || grant.fingerprint !== v.fingerprint) fail('Keine passende Freigabe.');
      // Consume before the first await, including on failure or cancellation.
      pending.delete(v.key);
      if (repoWrites.includes(v.tool.name) && ctx.github?.repo !== v.target) fail('Repository geändert.');
    }
    ctx.signal?.throwIfAborted();
    return String(await v.tool.run(v.args, ctx));
  }
  return { list, prepare, check, run, decide, cancel };
}
