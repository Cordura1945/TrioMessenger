import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { MAX_PREVIEW_BYTES, prepareMedia, previewRequired, validPreview } from '../src/extensions/media.js';

const png = new Uint8Array(readFileSync(new URL('../src/assets/icon-180.png', import.meta.url)));
const photo = { id: 'hidden-photo', name: 'Foto.png', mime: 'image/png', size: png.length };
const clip = { id: 'hidden-video', name: 'Film.mov', mime: 'video/quicktime', size: 125_000_000 };
const jpeg = Uint8Array.of(255, 216, 255, 224, 0, 2, 255, 217);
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
