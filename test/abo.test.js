import { describe, expect, test } from 'bun:test';
import { makeRoom, mockFetch, responsesStream } from './harness.js';
import { OpenAIResponsesClient } from '../src/ai/openai-responses.js';
import { CredentialStore } from '../src/auth/credentials.js';
import { ChatGPTPlanAuthProvider, base64url, verifyOpenAIIdToken } from '../src/auth/openai-oauth.js';

function memoryStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  return new CredentialStore({ read: (n) => data.get(n) || null, write: (n, v) => data.set(n, v), remove: (n) => data.delete(n) }, {});
}
const form = (body) => Object.fromEntries(new URLSearchParams(body));

async function loggedIn(script) {
  const fetchImpl = mockFetch(script);
  const t = makeRoom({ fetchImpl });
  const ws = t.connect();
  await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
  return { ...t, ws, fetchImpl };
}

describe('ChatGPT-Abo (Sign in with ChatGPT)', () => {
  test('Anmeldung: Adresse, Code-Tausch, Modellwahl, erste Antwort im Abo-Modus', async () => {
    const t = await loggedIn({
      openai: [
        () => Response.json({ access_token: 'at1', refresh_token: 'rt1', id_token: 'h.p.s', expires_in: 3600, scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct' }),
        () => Response.json({ models: [{ slug: 'gpt-6.2-sol', visibility: 'list' }, { slug: 'intern', visibility: 'hide' }] }),
        () => responsesStream({ text: 'Hallo aus dem Abo!' }),
      ],
    });
    t.room.verifyIdToken = async (token, { clientId, nonce }) => {
      expect(clientId).toBe('oaiapp_123');
      expect(nonce).toBeTruthy();
      return { sub: 'user-1', email: 'florian@example.com' };
    };

    await t.say(t.ws, { type: 'chatgpt_login_start' });
    const start = t.ws.of('chatgpt_login').at(-1);
    expect(start.step).toBe('open');
    const url = new URL(start.url);
    expect(url.origin + url.pathname).toBe('https://auth.openai.com/api/accounts/authorize');
    const q = Object.fromEntries(url.searchParams);
    expect(q).toMatchObject({
      client_id: 'dynamic_agent_client', agent_name_hint: 'Trio', response_type: 'code', code_challenge_method: 'S256',
      redirect_uri: 'http://127.0.0.1:1455/auth/callback', resource: 'https://api.openai.com/v1',
      scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    });
    expect(q.ext_agent_host_id).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);

    // falscher state wird abgelehnt
    await t.say(t.ws, { type: 'chatgpt_login_finish', url: `http://127.0.0.1:1455/auth/callback?code=x&state=falsch` });
    expect(t.ws.of('chatgpt_login').at(-1)).toMatchObject({ step: 'error' });
    expect(t.fetchImpl.calls).toHaveLength(0);

    await t.say(t.ws, { type: 'chatgpt_login_finish', url: `http://127.0.0.1:1455/auth/callback?code=abc&state=${q.state}&client_id=oaiapp_123&scope=openid` });
    expect(t.ws.of('chatgpt_login').at(-1)).toEqual({ type: 'chatgpt_login', step: 'done', email: 'florian@example.com' });
    const exchange = t.fetchImpl.calls[0];
    expect(exchange.url).toBe('https://auth.openai.com/api/accounts/oauth/token');
    expect(form(exchange.body)).toMatchObject({ grant_type: 'authorization_code', client_id: 'oaiapp_123', code: 'abc', redirect_uri: 'http://127.0.0.1:1455/auth/callback', resource: 'https://api.openai.com/v1' });
    expect(form(exchange.body).code_verifier.length).toBeGreaterThan(40);

    const settings = t.ws.of('settings').at(-1);
    expect(settings.settings.agents.chatgpt).toMatchObject({ authType: 'chatgpt', model: 'gpt-6.2-sol' });
    expect(settings.agents.chatgpt.authStatus).toBe('ChatGPT-Abo (florian@example.com)');
    expect(JSON.stringify(t.ws.sent)).not.toContain('rt1');

    await t.say(t.ws, { type: 'send', text: '@ChatGPT hallo' });
    await t.idle();
    const reply = t.ws.of('message').map((m) => m.message).find((m) => m.author === 'chatgpt');
    expect(reply.text).toBe('Hallo aus dem Abo!');
    const call = t.fetchImpl.calls.at(-1);
    expect(call.headers.authorization).toBe('Bearer at1');
    expect(call.body).toMatchObject({ store: false, stream: true, model: 'gpt-6.2-sol' });
    expect(call.body.max_output_tokens).toBeUndefined();
    expect(call.body.previous_response_id).toBeUndefined();
    expect(call.body.tools.filter((x) => x.type !== 'function').map((x) => x.type)).toEqual(['web_search']);
  });

  test('Erneuerung: nur eine gleichzeitig, rotiertes Refresh-Token wird gespeichert', async () => {
    const store = memoryStore({ 'openai:chatgpt': JSON.stringify({ clientId: 'oaiapp_1', accessToken: 'alt', refreshToken: 'r-alt', expiresAt: Date.now() + 10_000 }) });
    const fetchImpl = mockFetch({ openai: [() => Response.json({ access_token: 'neu', refresh_token: 'r-neu', expires_in: 3600 })] });
    const auth = new ChatGPTPlanAuthProvider({ credentials: store, fetchImpl });
    const [a, b] = await Promise.all([auth.getRequestAuth(), auth.getRequestAuth()]);
    expect(a.headers.authorization).toBe('Bearer neu');
    expect(b.headers.authorization).toBe('Bearer neu');
    expect(fetchImpl.calls).toHaveLength(1);
    expect(form(fetchImpl.calls[0].body)).toEqual({ grant_type: 'refresh_token', client_id: 'oaiapp_1', refresh_token: 'r-alt', resource: 'https://api.openai.com/v1' });
    expect(JSON.parse(await store.get('openai:chatgpt')).refreshToken).toBe('r-neu');
  });

  test('Abo-Modus: Werkzeug-Runde schickt den ganzen Verlauf samt verschlüsseltem Denken', async () => {
    const first = () => {
      const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
      const output = [
        { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'GEHEIM' },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'task_create', arguments: '{"title":"Mond"}', status: 'completed' },
      ];
      return new Response(ev({ type: 'response.completed', response: { id: 'r1', status: 'completed', output, usage: {} } }), { headers: { 'content-type': 'text/event-stream' } });
    };
    const fetchImpl = mockFetch({ openai: [first, () => responsesStream({ text: 'Angelegt.' })] });
    const auth = { getRequestAuth: async () => ({ headers: { authorization: 'Bearer t' } }) };
    const client = new OpenAIResponsesClient({ provider: 'ChatGPT', baseUrl: 'https://api.openai.com/v1', model: 'm', auth, fetchImpl, plan: true });
    let res;
    for await (const e of client.streamMessage({ system: 's', messages: [{ role: 'user', content: 'los' }] })) if (e.type === 'done') res = e.response;
    expect(res.toolCalls).toEqual([{ id: 'call_1', name: 'task_create', args: { title: 'Mond' } }]);
    for await (const e of client.streamMessage({
      system: 's',
      messages: [{ role: 'user', content: 'los' }, { role: 'assistant', content: '', toolCalls: res.toolCalls, raw: res.raw }, { role: 'tool', toolCallId: 'call_1', name: 'task_create', content: 'ok' }],
    })) if (e.type === 'done') res = e.response;
    const input = fetchImpl.calls[1].body.input;
    expect(input.map((i) => i.type || i.role)).toEqual(['user', 'reasoning', 'function_call', 'function_call_output']);
    expect(input[1].encrypted_content).toBe('GEHEIM');
    expect(fetchImpl.calls[1].body.previous_response_id).toBeUndefined();
    expect(fetchImpl.calls[1].body.include).toEqual(['reasoning.encrypted_content']);
  });

  test('ID-Token: echte RS256-Prüfung über JWKS, falsche nonce wird abgelehnt', async () => {
    const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
    const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1' };
    const enc = (o) => base64url(new TextEncoder().encode(JSON.stringify(o)));
    const head = enc({ alg: 'RS256', kid: 'k1' });
    const body = enc({ iss: 'https://auth.openai.com', aud: 'oaiapp_9', sub: 'u1', email: 'a@b.de', nonce: 'n1', exp: Math.floor(Date.now() / 1000) + 600 });
    const sig = base64url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${head}.${body}`))));
    const fetchImpl = mockFetch({ openai: [() => Response.json({ jwks_uri: 'https://auth.openai.com/jwks' }), () => Response.json({ keys: [jwk] })] });
    const claims = await verifyOpenAIIdToken(`${head}.${body}.${sig}`, { clientId: 'oaiapp_9', nonce: 'n1', fetchImpl });
    expect(claims).toMatchObject({ sub: 'u1', email: 'a@b.de' });
    await expect(verifyOpenAIIdToken(`${head}.${body}.${sig}`, { clientId: 'oaiapp_9', nonce: 'anders', fetchImpl })).rejects.toThrow('nonce');
    await expect(verifyOpenAIIdToken(`${head}.${body}.${sig.slice(0, -4)}AAAA`, { clientId: 'oaiapp_9', nonce: 'n1', fetchImpl })).rejects.toThrow('Signatur');
  });
});

describe('Grok-Abo (Gerätecode)', () => {
  test('Code anzeigen, warten, bestätigt → Abo aktiv; api.x.ai lehnt ab → Ausweichadresse', async () => {
    const t = await loggedIn({
      xai: [
        () => Response.json({ device_code: 'dc1', user_code: 'ABCD-1234', verification_uri: 'https://accounts.x.ai/device', verification_uri_complete: 'https://accounts.x.ai/device?code=ABCD-1234', expires_in: 900, interval: 5 }),
        () => Response.json({ error: 'authorization_pending' }, { status: 400 }),
        () => Response.json({ access_token: 'gtok', refresh_token: 'grt', expires_in: 21600 }),
        () => Response.json({ data: [{ id: 'grok-4.7' }] }),
        () => new Response(JSON.stringify({ error: { message: 'subscription token not accepted' } }), { status: 401 }),
      ],
      'cli-chat-proxy.grok.com': [() => responsesStream({ text: 'Grok über das Abo.' })],
    });
    await t.say(t.ws, { type: 'grok_login_start' });
    expect(t.ws.of('grok_login').at(-1)).toMatchObject({ step: 'code', userCode: 'ABCD-1234', verificationUriComplete: 'https://accounts.x.ai/device?code=ABCD-1234' });
    expect(form(t.fetchImpl.calls[0].body)).toMatchObject({ client_id: 'b1a00492-073a-47ea-816f-4c329264a828' });

    await t.say(t.ws, { type: 'grok_login_poll' });
    expect(t.ws.of('grok_login').at(-1).step).toBe('pending');
    // zu früh erneut gefragt → kein weiterer Aufruf bei xAI
    await t.say(t.ws, { type: 'grok_login_poll' });
    expect(t.fetchImpl.calls).toHaveLength(2);
    t.room.setKey('login:grok', { ...t.room.getKey('login:grok'), lastPoll: 0 });
    // Der Server-Wecker fragt selbst nach – auch ohne offene App.
    expect(t.room.ctx.storage.alarm).toBeGreaterThan(Date.now());
    await t.room.alarm();
    expect(t.ws.of('grok_login').at(-1).step).toBe('done');
    expect(form(t.fetchImpl.calls[2].body).grant_type).toBe('urn:ietf:params:oauth:grant-type:device_code');
    const settings = t.ws.of('settings').at(-1);
    expect(settings.settings.agents.grok.authType).toBe('session');
    expect(settings.agents.grok.ready).toBe(true);

    await t.say(t.ws, { type: 'send', text: '@Grok hallo' });
    await t.idle();
    const reply = t.ws.of('message').map((m) => m.message).find((m) => m.author === 'grok');
    expect(reply.text).toBe('Grok über das Abo.');
    expect(t.fetchImpl.calls.at(-1).url).toBe('https://cli-chat-proxy.grok.com/v1/responses');
    expect(t.fetchImpl.calls.at(-1).headers.authorization).toBe('Bearer gtok');
    expect(JSON.parse(await t.room.credentials.get('xai:session')).baseUrl).toBe('https://cli-chat-proxy.grok.com/v1');
  });
});

describe('Abo-Modus: response.completed ohne output', () => {
  const ev = (o) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
  const sse = (events) => new Response(events.map(ev).join(''), { headers: { 'content-type': 'text/event-stream' } });
  const auth = { getRequestAuth: async () => ({ headers: { authorization: 'Bearer t' } }) };

  test('Text und Werkzeugaufrufe kommen aus output_item.done', async () => {
    const fetchImpl = mockFetch({
      openai: [() => sse([
        { type: 'response.output_text.delta', delta: 'Hi' },
        { type: 'response.output_text.delta', delta: ' Florian!' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hi Florian!' }] } },
        { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc1', call_id: 'c1', name: 'task_create', arguments: '{"title":"x"}' } },
        { type: 'response.completed', response: { id: 'r', status: 'completed', output: [], usage: { input_tokens: 3, output_tokens: 4 } } },
      ])],
    });
    const client = new OpenAIResponsesClient({ provider: 'ChatGPT', baseUrl: 'https://api.openai.com/v1', model: 'm', auth, fetchImpl, plan: true });
    let res;
    for await (const e of client.streamMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }] })) if (e.type === 'done') res = e.response;
    expect(res.text).toBe('Hi Florian!');
    expect(res.toolCalls).toEqual([{ id: 'c1', name: 'task_create', args: { title: 'x' } }]);
    expect(res.raw.output.map((i) => i.type)).toEqual(['message', 'function_call']);
  });

  test('nur gestreamter Text: Antwort geht nicht verloren', async () => {
    const fetchImpl = mockFetch({
      openai: [() => sse([{ type: 'response.output_text.delta', delta: 'Hi' }, { type: 'response.completed', response: { id: 'r', status: 'completed' } }])],
    });
    const client = new OpenAIResponsesClient({ provider: 'ChatGPT', baseUrl: 'https://api.openai.com/v1', model: 'm', auth, fetchImpl, plan: true });
    let res;
    for await (const e of client.streamMessage({ system: 's', messages: [{ role: 'user', content: 'hi' }] })) if (e.type === 'done') res = e.response;
    expect(res.text).toBe('Hi');
  });
});
