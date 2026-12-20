import { describe, expect, test } from 'bun:test';
import { makeRoom, mockFetch, openaiStream } from './harness.js';

const { preferredModel } = await import('../src/room.js');

describe('Venice', () => {
  test('Claude über Venice: Key speichern, passendes Modell, Anfrage an api.venice.ai', async () => {
    const models = { data: [{ id: 'llama-3.3-70b' }, { id: 'claude-sonnet-5' }, { id: 'claude-opus-5' }, { id: 'claude-opus-4-6' }, { id: 'gpt-6.2' }] };
    const fetchImpl = mockFetch({
      'api.venice.ai': [() => Response.json(models), () => openaiStream({ text: 'Hallo über Venice!' })],
    });
    const t = makeRoom({ fetchImpl });
    const ws = t.connect();
    await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
    await t.say(ws, { type: 'settings', settings: { agents: { claude: { authType: 'venice' } } } });
    await t.say(ws, { type: 'credential_set', name: 'venice', value: 'venice-key-1234' });
    const payload = ws.of('settings').at(-1);
    expect(payload.settings.agents.claude).toMatchObject({ authType: 'venice', model: 'claude-opus-5' });
    expect(payload.agents.claude.authStatus).toBe('Venice-Key (…1234)');
    expect(JSON.stringify(ws.sent)).not.toContain('venice-key-1234');

    await t.say(ws, { type: 'send', text: '@Claude hallo' });
    await t.idle();
    const reply = ws.of('message').map((m) => m.message).find((m) => m.author === 'claude');
    expect(reply.text).toBe('Hallo über Venice!');
    const call = fetchImpl.calls.at(-1);
    expect(call.url).toBe('https://api.venice.ai/api/v1/chat/completions');
    expect(call.headers.authorization).toBe('Bearer venice-key-1234');
    expect(call.body.model).toBe('claude-opus-5');
  });

  test('Modellwahl je Mitglied', () => {
    const list = ['llama-3.3-70b', 'claude-sonnet-5', 'claude-opus-4-6', 'claude-opus-5', 'openai-gpt-5.4', 'openai-gpt-6.2', 'grok-4.7', 'grok-3'];
    expect(preferredModel('claude', list)).toBe('claude-opus-5');
    expect(preferredModel('chatgpt', list)).toBe('openai-gpt-6.2');
    expect(preferredModel('grok', list)).toBe('grok-4.7');
    expect(preferredModel('grok', ['llama'])).toBe('llama');
  });
});
