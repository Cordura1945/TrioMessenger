import { describe, expect, test } from 'bun:test';
import { anthropicStream, makeRoom, mockFetch } from './harness.js';

const { approvalCategory, DEFAULT_APPROVALS } = await import('../src/room.js');

async function room(script, approvals) {
  const fetchImpl = mockFetch(script);
  const t = makeRoom({ fetchImpl });
  const ws = t.connect();
  await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
  await t.say(ws, { type: 'credential_set', name: 'anthropic', value: 'sk-ant-1' });
  if (approvals) await t.say(ws, { type: 'settings', settings: { approvals } });
  return { ...t, ws, fetchImpl };
}

const taskCall = () =>
  anthropicStream({ text: 'Ich lege das an.', tools: [{ id: 'tu1', name: 'task_create', args: { title: 'Mondlampe', assignee: 'chatgpt' } }] });

describe('Freigaben im Chat', () => {
  test('Standard: Aufgaben laufen ohne Nachfrage, KI-Antworten werden nicht abgefragt', async () => {
    const t = await room({ anthropic: [taskCall, () => anthropicStream({ text: 'Fertig.' })] });
    await t.say(t.ws, { type: 'send', text: '@Claude los' });
    await t.idle();
    expect(t.ws.of('approval')).toHaveLength(0);
    expect(t.ws.of('tasks').at(-1).tasks[0]).toMatchObject({ title: 'Mondlampe' });
  });

  test('„Fragen“: Karte erscheint, Erlauben führt aus, Ablehnen nicht', async () => {
    const t = await room(
      { anthropic: [taskCall, () => anthropicStream({ text: 'Danke.' }), taskCall, () => anthropicStream({ text: 'Okay, dann nicht.' })] },
      { tasks: 'ask' },
    );
    let answer = true;
    t.ws.onMessage((m) => {
      if (m.type === 'approval') setTimeout(() => t.say(t.ws, { type: 'approval_decide', id: m.card.id, allow: answer }), 5);
    });
    await t.say(t.ws, { type: 'send', text: '@Claude leg an' });
    await t.idle();
    const card = t.ws.of('approval')[0].card;
    expect(card).toMatchObject({ who: 'Claude', name: 'task_create' });
    expect(card.text).toContain('Mondlampe');
    expect(t.ws.of('approval_done')[0]).toMatchObject({ id: card.id, allow: true });
    expect(t.ws.of('tasks').at(-1).tasks).toHaveLength(1);

    answer = false;
    await t.say(t.ws, { type: 'send', text: '@Claude noch eine' });
    await t.idle();
    expect(t.ws.of('approval_done').at(-1).allow).toBe(false);
    expect(t.ws.of('tasks').at(-1).tasks).toHaveLength(1);
    const lastCall = t.fetchImpl.calls.at(-1).body.messages.at(-1).content[0];
    expect(lastCall).toMatchObject({ type: 'tool_result', tool_use_id: 'tu1', content: expect.stringContaining('Keine Freigabe') });
  });

  test('„Einmal pro Antwort“: nur die erste Anfrage einer Antwort wird abgefragt', async () => {
    const t = await room({ anthropic: [taskCall, () => anthropicStream({ text: 'Erledigt.' })] }, { providerRequests: 'turn' });
    t.ws.onMessage((m) => {
      if (m.type === 'approval') setTimeout(() => t.say(t.ws, { type: 'approval_decide', id: m.card.id, allow: true }), 5);
    });
    await t.say(t.ws, { type: 'send', text: '@Claude los' });
    await t.idle();
    expect(t.ws.of('approval').map((a) => a.card.name)).toEqual(['provider_request']);
    expect(t.fetchImpl.calls).toHaveLength(2);
    expect(t.ws.of('message').map((m) => m.message).find((m) => m.author === 'claude').text).toContain('Erledigt.');
  });

  test('Stopp während einer offenen Karte: abgelehnt, keine Anfrage an den Anbieter', async () => {
    const t = await room({ anthropic: [() => anthropicStream({ text: 'nie' })] }, { providerRequests: 'always' });
    await t.say(t.ws, { type: 'send', text: '@Claude los' });
    for (let i = 0; i < 50 && !t.ws.of('approval').length; i++) await Bun.sleep(5);
    expect(t.ws.of('approval')).toHaveLength(1);
    await t.say(t.ws, { type: 'stop' });
    await t.idle();
    expect(t.ws.of('approval_done')[0].allow).toBe(false);
    expect(t.fetchImpl.calls).toHaveLength(0);
    expect(t.room.approvals.size).toBe(0);
  });

  test('Regeln: Kosten, Löschen und Absenden fragen, Entwickeln und Live-Stellen nicht', () => {
    expect(approvalCategory({ name: 'task_create', paid: false }, DEFAULT_APPROVALS)).toBe('auto');
    expect(approvalCategory({ name: 'repo_propose_change', paid: false }, DEFAULT_APPROVALS)).toBe('auto');
    expect(approvalCategory({ name: 'repo_propose_change' }, DEFAULT_APPROVALS, { ask: true })).toBe('ask');
    expect(approvalCategory({ name: 'repo_merge' }, DEFAULT_APPROVALS, { live: false })).toBe('auto');
    expect(approvalCategory({ name: 'repo_merge' }, DEFAULT_APPROVALS, { live: true })).toBe('auto');
    expect(approvalCategory({ name: 'repo_merge' }, { ...DEFAULT_APPROVALS, live: 'ask' }, { live: true })).toBe('ask');
    expect(approvalCategory({ name: 'service_call' }, DEFAULT_APPROVALS, {})).toBe('auto');
    expect(approvalCategory({ name: 'service_call' }, DEFAULT_APPROVALS, { foreign: true })).toBe('ask');
    expect(approvalCategory({ name: 'service_call' }, DEFAULT_APPROVALS, { foreign: true, granted: true })).toBe('auto');
    expect(approvalCategory({ name: 'browser_act' }, DEFAULT_APPROVALS, { read: true })).toBe('auto');
    expect(approvalCategory({ name: 'browser_act' }, DEFAULT_APPROVALS, {})).toBe('ask');
    expect(approvalCategory({ name: 'service_call' }, DEFAULT_APPROVALS, { read: true })).toBe('auto');
    expect(approvalCategory({ name: 'service_call' }, { ...DEFAULT_APPROVALS, services: 'auto' }, { ask: true })).toBe('ask');
    expect(approvalCategory({ name: 'irgendwas' }, DEFAULT_APPROVALS)).toBe('ask');
    expect(approvalCategory({ name: 'task_create', paid: true }, DEFAULT_APPROVALS)).toBe('ask');
    expect(approvalCategory({ name: 'irgendwas', paid: false }, { ...DEFAULT_APPROVALS, tasks: 'auto' })).toBe('ask');
  });
});
