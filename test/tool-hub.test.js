import { expect, test } from 'bun:test';
import { createToolHub } from '../src/extensions/tool-hub.js';
import { createGuardedClient } from '../src/extensions/provider-approval.js';
import { taskTools } from '../src/tools/tasks.js';
import { githubTools } from '../src/tools/github.js';
import { createDefaultRegistry } from '../src/ai/registry.js';
import { mockFetch, responsesStream, anthropicStream } from './harness.js';

const tools = [...taskTools(), ...githubTools()];
const policy = { githubRepo: 'example/project' };
const call = { id: 'a', name: 'task_create', args: { title: 'Test', assignee: 'grok' } };
const agentId = 'chatgpt';
function context() {
  const created = [];
  return {
    agentId,
    created,
    tasks: {
      create(t) {
        created.push(t);
        return { id: 1 };
      },
    },
    note() {},
    handoff() {},
    displayName: (id) => id,
  };
}
const extra = (run, permission = 'paid') => ({
  name: 'extra',
  description: 'Test',
  schema: { type: 'object', properties: {} },
  run,
  permission,
});
const charge = { id: 'op', name: 'extra', args: {} };

test('list exposes metadata only and restricts execution even if a model guesses a tool name', async () => {
  const hub = createToolHub({
    tools,
    policy: { ...policy, agents: { chatgpt: ['repo_read'], grok: ['task_create'] } },
  });
  expect(hub.list('claude')).toEqual([]);
  expect(hub.list('other')).toEqual([]);
  expect(hub.list(agentId).map((t) => Object.keys(t).sort())).toEqual([['description', 'name', 'schema']]);
  expect(hub.list('grok')[0].name).toBe('task_create');
  expect(hub.check(agentId, call).deny).toBeTruthy();
  await expect(hub.run(call, context())).rejects.toThrow();
  expect(hub.check(agentId, { name: 'constructor' }).deny).toBeTruthy();
});
test('read-only GitHub tools still work with the existing context', async () => {
  const hub = createToolHub({ tools, policy });
  const read = { name: 'repo_read', args: { path: 'index.js' } };
  const fetchImpl = mockFetch({ github: () => Response.json({ encoding: 'base64', content: btoa('hello') }) });
  expect(hub.check(agentId, read)).toEqual({ allow: true });
  expect(
    await hub.run(read, { agentId, github: { repo: policy.githubRepo, token: 'fake' }, fetchImpl, note() {} }),
  ).toBe('hello');
});
test('classify every existing write, no new tools default to read', () => {
  const hub = createToolHub({ tools, policy });
  expect(
    hub.check(agentId, { id: 't', name: 'task_update', args: { id: 1, status: 'erledigt' } }).approval.permission,
  ).toBe('write');
  expect(hub.check(agentId, call).approval.permission).toBe('write');
  expect(() => createToolHub({ tools: [...tools, tools[0]] })).toThrow();
  expect(() => createToolHub({ tools: [{ ...extra(() => {}), permission: undefined }] })).toThrow();
  expect(
    createToolHub({ tools })
      .list(agentId)
      .some((t) => t.name === 'repo_propose_change'),
  ).toBe(false);
});
test('only explicit approval, no retry after rejection with an old card or forged flag', async () => {
  const hub = createToolHub({ tools, policy });
  const ctx = context();
  const { approval } = hub.check(agentId, call);
  expect(hub.check(agentId, call).approval.id).toBe(approval.id);
  await expect(hub.run({ ...call, approved: true }, { ...ctx, approved: true })).rejects.toThrow();
  expect(hub.decide(approval.id, 'true')).toBe(true);
  expect(hub.decide(approval.id, true)).toBe(false);
  await expect(hub.run(call, ctx)).rejects.toThrow();
  const fresh = hub.check(agentId, call).approval;
  expect(fresh.id).not.toBe(approval.id);
  hub.decide(fresh.id, false);
  await expect(hub.run(call, ctx)).rejects.toThrow();
  expect(ctx.created).toHaveLength(0);
});
test('matching grant consumed once before concurrent execution', async () => {
  const hub = createToolHub({ tools, policy });
  const ctx = context();
  const { approval } = hub.check(agentId, call);
  approval.details.title = 'mutated';
  expect(hub.decide(approval.id, true)).toBe(true);
  expect(hub.decide(approval.id, true)).toBe(false);
  expect(hub.check(agentId, call)).toEqual({ allow: true });
  await expect(hub.run(call, { ...ctx, agentId: 'grok' })).rejects.toThrow();
  await expect(hub.run({ ...call, id: 'b' }, ctx)).rejects.toThrow();
  const attempts = await Promise.allSettled([hub.run(call, ctx), hub.run(call, ctx)]);
  expect(attempts.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect(ctx.created.map((t) => t.title)).toEqual(['Test']);
});
test('GitHub approval binds repository, branch and nested contents', async () => {
  const hub = createToolHub({ tools, policy });
  const proposal = {
    name: 'repo_propose_change',
    id: 'change',
    args: { branch: 'chatgpt/x', title: 'Fix', files: [{ path: 'app.js', content: 'A' }] },
  };
  const { approval } = hub.check(agentId, proposal);
  expect(approval.target).toBe(policy.githubRepo);
  hub.decide(approval.id, true);
  const ctx = { agentId, github: { repo: policy.githubRepo }, fetchImpl: mockFetch({}) };
  proposal.args.files[0].content = 'B';
  expect(hub.check(agentId, proposal).deny).toBeTruthy();
  await expect(hub.run(proposal, ctx)).rejects.toThrow();
  proposal.args.files[0].content = 'A';
  ctx.github.repo = 'example/changed';
  await expect(hub.run(proposal, ctx)).rejects.toThrow();
  expect(ctx.fetchImpl.calls).toHaveLength(0);
});
test('schema and metadata cannot be weakened through the public description', () => {
  const hub = createToolHub({ tools, policy });
  hub.list(agentId)[0].schema.required = [];
  for (const args of [
    {},
    { title: 'a', assignee: 'invented' },
    { ...call.args, approve: true },
    { ...call.args, title: NaN },
  ]) {
    expect(hub.check(agentId, { ...call, args }).deny).toBeTruthy();
  }
  expect(hub.check(agentId, { ...call, id: '' }).deny).toBeTruthy();
});
test('unknown, zero and changed prices require a fresh human decision', async () => {
  let price = null;
  const tool = { ...extra(() => 42, 'read'), costEstimate: () => price };
  const hub = createToolHub({ tools: [tool], policy: { currency: 'EUR' } });
  const { approval } = hub.check(agentId, charge);
  expect(approval).toMatchObject({ cost: null, paid: true, currency: 'EUR' });
  hub.decide(approval.id, true);
  price = 0.25;
  await expect(hub.run(charge, { agentId })).rejects.toThrow();
  hub.cancel();
  const next = hub.check(agentId, charge).approval;
  expect(next.cost).toBe(0.25);
  hub.decide(next.id, true);
  expect(await hub.run(charge, { agentId })).toBe('42');
  price = 0;
  expect(hub.check(agentId, charge).approval.paid).toBe(true);
  price = -1;
  expect(hub.check(agentId, charge).deny).toBeTruthy();
});
test('external tools require approval, and cancelled, expired or failed grants cannot be reused', async () => {
  let executions = 0;
  const hub = createToolHub({
    tools: [
      extra(() => {
        executions++;
        throw new Error('failed');
      }, 'external'),
    ],
    ttlMs: 100,
    maxPending: 1,
  });
  const id = () => hub.check(agentId, charge).approval.id;
  const expired = id();
  expect(hub.check('grok', charge).deny).toBeTruthy();
  await Bun.sleep(125);
  expect(hub.decide(expired, true)).toBe(false);
  hub.decide(id(), true);
  hub.cancel(agentId);
  await expect(hub.run(charge, { agentId })).rejects.toThrow();
  hub.decide(id(), true);
  await expect(hub.run(charge, { agentId, signal: AbortSignal.abort() })).rejects.toThrow();
  expect(executions).toBe(0);
  hub.decide(id(), true);
  await expect(hub.run(charge, { agentId })).rejects.toThrow('failed');
  await expect(hub.run(charge, { agentId })).rejects.toThrow();
  expect(executions).toBe(1);
});

const providerOptions = { agentId, authType: 'apiKey', model: 'test', credentials: { get: async () => 'fake-key' } };
const request = { system: 'sys', messages: [{ role: 'user', content: 'private message' }] };
test('no silent change of authentication method', () => {
  expect(() =>
    createGuardedClient(createDefaultRegistry(), {
      ...providerOptions,
      // 'chatgpt' gibt es inzwischen (Abo-Anmeldung) – geprüft wird eine nicht registrierte Art.
      authType: 'browser-cookie',
      requestApproval: async () => true,
    }),
  ).toThrow('Kein API-Wechsel');
});
for (const [agentId, provider] of [
  ['chatgpt', 'openai'],
  ['grok', 'xai'],
  ['claude', 'anthropic'],
]) {
  test(
    agentId + ' provider calls and native tools blocked before network on mismatch, then explicitly approved',
    async () => {
      const fetchImpl = mockFetch({
        [provider]: () =>
          provider === 'anthropic' ? anthropicStream({ text: 'ok' }) : responsesStream({ text: 'ok' }),
      });
      const cards = [];
      const { client } = createGuardedClient(createDefaultRegistry(), {
        ...providerOptions,
        agentId,
        fetchImpl,
        requestApproval: async (c) => {
          cards.push(c);
          return { id: cards.length === 1 ? 'wrong' : c.id, allow: true };
        },
      });
      await expect(client.sendMessage(request)).rejects.toThrow();
      expect(fetchImpl.calls).toHaveLength(0);
      expect((await client.sendMessage(request)).text).toBe('ok');
      expect(cards[0].id).not.toBe(cards[1].id);
      expect(cards[0].details.tools.length).toBeGreaterThan(0);
      expect(JSON.stringify(cards)).not.toContain('fake-key');
      expect(JSON.stringify(cards)).not.toContain('private message');
      expect(fetchImpl.calls).toHaveLength(1);
    },
  );
}
test('stop aborts pending provider approval without a network request', async () => {
  const controller = new AbortController();
  const fetchImpl = mockFetch({});
  const { client } = createGuardedClient(createDefaultRegistry(), {
    ...providerOptions,
    fetchImpl,
    requestApproval: () => {
      controller.abort();
      return new Promise(() => {});
    },
  });
  await expect(client.sendMessage({ ...request, signal: controller.signal })).rejects.toThrow();
  expect(fetchImpl.calls).toHaveLength(0);
});

test('never request an approval for a protected branch or silently truncated change set', () => {
  const hub = createToolHub({ tools, policy });
  const file = { path: 'a', content: 'b' };
  for (const [branch, files] of [
    ['main', [file]],
    ['dev', [file]],
    ['my/branch', Array(21).fill(file)],
  ]) {
    expect(
      hub.check(agentId, { name: 'repo_propose_change', id: 'a', args: { title: 'test', branch, files } }).deny,
    ).toBeTruthy();
  }
});
test('revoking an agent policy between approval and run prevents execution', async () => {
  const policy = { agents: { chatgpt: ['task_create'] } };
  const hub = createToolHub({ tools, policy });
  hub.decide(hub.check(agentId, call).approval.id, true);
  policy.agents.chatgpt = [];
  await expect(hub.run(call, context())).rejects.toThrow();
});
test('provider rejection returns no network traffic and model lookup is free of prompts', async () => {
  const fetchImpl = mockFetch({ openai: () => Response.json({ data: [{ id: 'm' }] }) });
  let prompts = 0;
  const { client } = createGuardedClient(createDefaultRegistry(), {
    ...providerOptions,
    fetchImpl,
    requestApproval: async ({ id }) => {
      prompts++;
      return { id, allow: false };
    },
  });
  expect(await client.getModels()).toEqual(['m']);
  expect(prompts).toBe(0);
  await expect(client.sendMessage(request)).rejects.toThrow('Keine Freigabe');
  expect(prompts).toBe(1);
  expect(fetchImpl.calls).toHaveLength(1);
});
