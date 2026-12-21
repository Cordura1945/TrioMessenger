import { expect, test } from 'bun:test';
import { makeRoom, mockFetch, anthropicStream, openaiStream, responsesStream, memoryBucket } from './harness.js';
import { readFileSync } from 'node:fs';
import { MAX_PREVIEW_BYTES, prepareMedia, previewRequired, validPreview } from '../src/extensions/media.js';

const png = new Uint8Array(readFileSync(new URL('../src/assets/icon-180.png', import.meta.url)));
const photo = { id: 'hidden-photo', name: 'Foto.png', mime: 'image/png', size: png.length };
const clip = { id: 'hidden-video', name: 'Film.mov', mime: 'video/quicktime', size: 125_000_000 };
// 16 × 16 Pixel großes JPEG als Testbild.
const jpeg = Uint8Array.from(atob('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMQD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAFF/f//Z'), (c) => c.charCodeAt(0));
const store = {
  part: (f) => ({ type: 'file', name: f.name, bytes: async () => png, size: f.size, mimeType: f.mime }),
  preview: () => jpeg,
};

test('Große Bilder, iPhone-Formate und Videos brauchen eine eigene Vorschau', () => {
  expect(previewRequired(photo)).toBe(false);
  expect(previewRequired({ ...photo, size: 4_500_001 })).toBe(true);
  expect(previewRequired({ ...photo, mime: 'image/heic' })).toBe(true);
  expect(previewRequired({ ...clip, mime: 'application/octet-stream' })).toBe(true);
  expect(validPreview(png)).toBe(false);
  expect(validPreview(new Uint8Array(MAX_PREVIEW_BYTES + 1))).toBe(false);
});

test('Foto und Zeitbilder bleiben geordnet, Originalvideo wird nicht geöffnet', async () => {
  const { parts, notes } = prepareMedia([photo, clip], store, true);
  expect(parts.map((p) => p.mimeType)).toEqual(['image/png', 'image/jpeg']);
  expect(await parts[0].bytes()).toEqual(png);
  expect(await parts[1].bytes()).toEqual(jpeg);
  expect(notes[1]).toContain('Bild 2');
  expect(notes[1]).toContain('Kein Ton');
  expect(JSON.stringify(notes)).not.toContain('hidden-');
});

test('Keine Scheinanalyse bei reinem Textmodell, fehlender Vorschau oder Bildlimit', () => {
  const blind = prepareMedia([photo, clip], store, false);
  expect(blind.parts).toHaveLength(0);
  expect(blind.notes.join(' ')).toContain('nicht sichtbar');
  expect(prepareMedia([clip], { preview: () => null }, true).parts).toEqual([]);
  const big = Array(4).fill({ ...photo, size: 4_000_000 });
  expect(prepareMedia(big, store, true).pictures).toBe(3);
});

async function upload(store, name, mime, bytes, preview) {
  const { id } = await store.begin({ name, mime, size: bytes.length, createdBy: 'mensch' });
  await store.putPart(id, 0, bytes);
  if (preview) store.putPreview(id, preview);
  return store.complete(id);
}

test('Privater Vorschau-Upload ist begrenzt, benötigt die Sitzung und endet mit dem Original', async () => {
  const t = makeRoom();
  const ws = t.connect();
  await t.say(ws, { type: 'setup', password: 'passwort-test' });
  const token = ws.of('session')[0].token;
  const { id } = await t.room.files.begin({ name: 'video.mp4', mime: 'video/mp4', size: 3, createdBy: 'mensch' });
  const put = (body, auth = true) => t.room.fetch(new Request('https://chat.test/api/files/' + id + '/preview', {
    method: 'PUT', body, headers: auth ? { authorization: 'Bearer ' + token } : {},
  }));
  expect((await put(jpeg, false)).status).toBe(401);
  expect((await put(new Uint8Array(MAX_PREVIEW_BYTES + 1))).status).toBe(413);
  expect((await put(png)).status).toBe(400);
  expect((await put(jpeg)).status).toBe(200);
  const original = Uint8Array.of(1, 2, 3);
  await t.room.files.putPart(id, 0, original);
  await t.room.files.complete(id);
  expect((await put(jpeg)).status).toBe(400);
  expect(await t.room.files.bytes(id)).toEqual(original);
  expect(t.room.files.usage().bytes).toBe(jpeg.length + 3);
  await t.room.files.remove(id);
  expect(t.room.files.preview(id)).toBeNull();
});

test('Claude, ChatGPT und Grok erhalten das Foto und ein JPEG für das Video statt der Originalbytes', async () => {
  const fetchImpl = mockFetch({
    anthropic: () => anthropicStream({ text: 'OK' }),
    openai: () => responsesStream({ text: 'OK' }),
    xai: () => responsesStream({ text: 'OK' }),
  });
  const { room } = makeRoom({ fetchImpl, env: { ANTHROPIC_API_KEY: 'test', OPENAI_API_KEY: 'test', XAI_API_KEY: 'test', FILES: memoryBucket() } });
  const pic = await upload(room.files, 'Foto.png', photo.mime, png);
  const video = await upload(room.files, clip.name, clip.mime, Uint8Array.of(1, 2, 3), jpeg);
  const original = room.addMessage('mensch', 'Beschreibe beides.', 'chat', [pic, video]);
  for (const id of ['claude', 'chatgpt', 'grok']) await room.runAgent({ id, why: 'user' });
  expect(fetchImpl.calls).toHaveLength(3);
  for (const { body } of fetchImpl.calls) {
    const content = (body.messages || body.input)[0].content;
    expect(content.map((x) => x.type)).toEqual(body.messages ? ['image', 'image', 'text'] : ['input_image', 'input_image', 'input_text']);
    expect(content[2].text).toContain('Kein Ton');
    expect(content[2].text).not.toContain(video.id);
    expect(content[1].source?.data || content[1].image_url.split(',')[1]).toBe(Buffer.from(jpeg).toString('base64'));
  }
  // Keine erneute Übertragung ohne Bezug, kein chatübergreifender Zugriff.
  expect(room.newFilesFor('claude', room.recentMessages(80))).toEqual([]);
  const other = room.createChat({ name: 'Privat', members: ['claude'] });
  await room.handle(null, { type: 'send', text: 'Nachfrage', chatId: other.id, replyTo: original.id });
  expect(room.recentMessages(1, other.id)[0].files).toEqual([]);
  await room.handle(null, { type: 'send', text: '@Claude noch einmal', chatId: 1, replyTo: original.id });
  expect(room.recentMessages(1, 1)[0].files.map((f) => f.id)).toEqual([pic.id, video.id]);
});

for (const agent of ['claude', 'chatgpt', 'grok', 'venice']) {
  test(agent + ' über Venice: Bilderkennung für ausgewähltes Modell, danach Wechsel auf Text', async () => {
    const fetchImpl = mockFetch({
      'api.venice.ai': ({ url }) => url.endsWith('/models')
        ? Response.json({ data: ['foto', 'text'].map((id) => ({ id, model_spec: { capabilities: { supportsVision: id === 'foto' } } })) })
        : openaiStream({ text: 'OK' }),
    });
    const { room } = makeRoom({ fetchImpl, env: { VENICE_API_KEY: 'venice-test' } });
    const pic = await upload(room.files, 'Bild.heic', 'image/heic', Uint8Array.of(4, 5, 6), jpeg);
    const approvals = [];
    room.requestApproval = async (card) => { approvals.push(card); return { id: card.id, allow: true }; };
    for (const model of ['foto', 'text']) {
      room.saveSettings({ approvals: { providerRequests: 'always' }, agents: { [agent]: { enabled: true, authType: agent === 'venice' ? 'apiKey' : 'venice', model } } });
      room.addMessage('mensch', 'Siehst du das?', 'chat', [pic]);
      await room.runAgent({ id: agent, why: 'user' });
      const call = fetchImpl.calls.at(-1);
      expect(call.url).toBe('https://api.venice.ai/api/v1/chat/completions');
      expect(call.body.model).toBe(model);
      const user = call.body.messages.at(-1).content;
      if (model === 'foto') expect(user[0].image_url.url).toBe('data:image/jpeg;base64,' + Buffer.from(jpeg).toString('base64'));
      else {
        expect(typeof user).toBe('string');
        expect(user).toContain('nicht sichtbar');
      }
    }
    expect(approvals).toHaveLength(2);
    expect(fetchImpl.calls.filter((c) => c.url.endsWith('/models'))).toHaveLength(1);
  });
}
