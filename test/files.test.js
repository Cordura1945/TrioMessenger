import { describe, expect, test } from 'bun:test';
import { anthropicFileStream, anthropicStream, makeRoom, memoryBucket, mockFetch } from './harness.js';

const { parseRange } = await import('../src/room.js');

async function setup({ env = {}, script = {} } = {}) {
  const fetchImpl = mockFetch(script);
  const t = makeRoom({ env, fetchImpl });
  const ws = t.connect();
  await t.say(ws, { type: 'setup', password: 'sterne-und-mond' });
  const token = ws.of('session')[0].token;
  await t.say(ws, { type: 'credential_set', name: 'anthropic', value: 'sk-ant-1' });
  const api = (path, init = {}, auth = true) =>
    t.room.fetch(new Request(`https://trio.test${path}`, { ...init, headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}), ...(init.headers || {}) } }));
  return { ...t, ws, token, api, fetchImpl };
}

async function upload(api, { name, mime, bytes }) {
  const begin = await (await api('/api/files', { method: 'POST', body: JSON.stringify({ name, mime, size: bytes.length }) })).json();
  for (let i = 0; i < begin.parts; i++) {
    const r = await api(`/api/files/${begin.id}/parts/${i}`, { method: 'PUT', body: bytes.slice(i * begin.partBytes, (i + 1) * begin.partBytes) });
    expect(r.status).toBe(200);
  }
  return { begin, meta: await (await api(`/api/files/${begin.id}/complete`, { method: 'POST' })).json() };
}

const pattern = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) % 251);

describe('Dateien', () => {
  test('Hochladen in Teilen (ohne R2), Abrufen mit Range, Anmeldung und Größenlimit', async () => {
    const t = await setup();
    const bytes = pattern(2_500_000);
    const { meta } = await upload(t.api, { name: 'skizze.bin', mime: 'application/octet-stream', bytes });
    expect(meta).toMatchObject({ name: 'skizze.bin', size: bytes.length, createdBy: 'mensch' });

    const full = await t.api(`/files/${meta.id}/skizze.bin`, {}, false);
    expect(full.status).toBe(200);
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(bytes);
    expect(full.headers.get('content-security-policy')).toContain('sandbox');

    const part = await t.api(`/files/${meta.id}/x`, { headers: { range: 'bytes=1048570-1048590' } }, false);
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 1048570-1048590/${bytes.length}`);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.slice(1048570, 1048591));

    expect((await t.api('/api/files', { method: 'POST', body: '{}' }, false)).status).toBe(401);
    const tooBig = await t.api('/api/files', { method: 'POST', body: JSON.stringify({ name: 'film.mov', size: 60 * 1024 * 1024 }) });
    expect(tooBig.status).toBe(413);
    expect((await tooBig.json()).error).toContain('50 MB');
    expect((await t.api('/files/gibtesnicht/x', {}, false)).status).toBe(404);

    // Speicheranzeige und Löschen
    await t.say(t.ws, { type: 'files_list' });
    expect(t.ws.of('files').at(-1).usage).toEqual({ count: 1, bytes: bytes.length, storage: 'sql' });
    await t.say(t.ws, { type: 'file_delete', id: meta.id });
    expect(t.ws.of('file_deleted').at(-1).id).toBe(meta.id);
    expect((await t.api(`/files/${meta.id}/x`, {}, false)).status).toBe(404);
  });

  test('mit R2: große Datei in zwei Teilen', async () => {
    const bucket = memoryBucket();
    const t = await setup({ env: { FILES: bucket } });
    const bytes = pattern(12 * 1024 * 1024 + 5);
    const { begin, meta } = await upload(t.api, { name: 'video.mp4', mime: 'video/mp4', bytes });
    expect(begin.parts).toBe(2);
    expect(bucket.objects.get(`files/${meta.id}`).length).toBe(bytes.length);
    const res = await t.api(`/files/${meta.id}/video.mp4`, { headers: { range: 'bytes=-10' } }, false);
    expect(res.status).toBe(206);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes.slice(-10));
  });

  test('Bild an Claude, Claude erzeugt eine Datei, Container wird weiterverwendet', async () => {
    const t = await setup({
      script: {
        anthropic: [
          () => anthropicFileStream({ text: 'Hier ist die Tabelle.', fileId: 'file_out' }),
          () => Response.json({ id: 'file_out', filename: 'sterne.xlsx', mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
          () => new Response(new Uint8Array([1, 2, 3])),
          () => anthropicStream({ text: 'Erledigt.' }),
        ],
      },
    });
    const png = pattern(2000);
    const { meta } = await upload(t.api, { name: 'eule.png', mime: 'image/png', bytes: png });
    await t.say(t.ws, { type: 'send', text: '@Claude mach eine Tabelle dazu', files: [meta.id, 'fremde-id'] });
    await t.idle();

    const userMsg = t.ws.of('message').map((m) => m.message).find((m) => m.author === 'mensch');
    expect(userMsg.files).toEqual([{ id: meta.id, name: 'eule.png', mime: 'image/png', size: 2000 }]);

    const first = t.fetchImpl.calls[0].body;
    const blocks = first.messages[0].content;
    expect(blocks[0]).toMatchObject({ type: 'image', source: { type: 'base64', media_type: 'image/png' } });
    expect(blocks.at(-1).text).toContain('[Anhang: eule.png, 2 KB]');
    expect(first.system).toContain('Word-, Excel-, PowerPoint- und PDF-Dateien');

    const reply = t.ws.of('message').map((m) => m.message).find((m) => m.author === 'claude');
    expect(reply.text).toBe('Hier ist die Tabelle.');
    expect(reply.files).toHaveLength(1);
    expect(reply.files[0]).toMatchObject({ name: 'sterne.xlsx', size: 3 });
    const file = await t.api(`/files/${reply.files[0].id}/sterne.xlsx`, {}, false);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(t.ws.of('activity').some((a) => a.agent === 'claude' && a.text === 'führt Code aus')).toBe(true);

    // Nächste Runde: gleicher Container, das Bild wird nicht erneut geschickt
    await t.say(t.ws, { type: 'send', text: '@Claude danke' });
    await t.idle();
    const second = t.fetchImpl.calls.at(-1).body;
    expect(second.container.id).toBe('cont_1');
    expect(typeof second.messages[0].content).toBe('string');
  });

  test('andere Dateien gehen in Claudes Sandbox (einmal hochgeladen)', async () => {
    const t = await setup({
      script: {
        anthropic: [() => Response.json({ id: 'file_up' }), () => anthropicStream({ text: 'Gelesen.' })],
      },
    });
    const { meta } = await upload(t.api, { name: 'notizen.txt', mime: 'text/plain', bytes: new TextEncoder().encode('Mond, Sterne, Laterne') });
    await t.say(t.ws, { type: 'send', text: '@Claude lies das', files: [meta.id] });
    await t.idle();
    expect(t.fetchImpl.calls[0].url).toBe('https://api.anthropic.com/v1/files');
    expect(t.fetchImpl.calls[1].body.messages[0].content[0]).toEqual({ type: 'container_upload', file_id: 'file_up' });
  });

  test('Range-Header', () => {
    expect(parseRange(null, 100)).toBe(null);
    expect(parseRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=-5', 100)).toEqual({ start: 95, end: 99 });
    expect(parseRange('bytes=100-', 100)).toBe('invalid');
  });
});
