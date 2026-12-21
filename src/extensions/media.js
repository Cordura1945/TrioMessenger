// Aus den Originalen bleiben abspielbare Chat-Anhänge. Die KI erhält für
// Videos ein eigenes JPEG mit Zeitmarken, niemals einen öffentlichen Dateilink.
import { isImage } from '../ai/client.js';

export const MAX_PREVIEW_BYTES = 800 * 1024;
const MAX_IMAGE_BYTES = 4_500_000;
const MAX_TURN_IMAGE_BYTES = 12_000_000;

export function mediaKind(f) {
  if (f.mime.startsWith('video/') || /\.(mov|mp4|m4v|webm|avi|mkv)$/i.test(f.name)) return 'video';
  if (f.mime.startsWith('image/') || /\.(heif|heic|avif|jpe?g|png|gif|webp|bmp|tiff?)$/i.test(f.name)) return 'image';
  return null;
}

export function previewRequired(f) {
  const kind = mediaKind(f);
  return kind === 'video' || (kind === 'image' && (!isImage(f.mime) || f.size > MAX_IMAGE_BYTES));
}

// Ungültige oder übergroße Vorschauen nicht speichern. Kein Base64 in der
// Nachrichtenhistorie, in der Dateiliste oder in den öffentlichen Metadaten.
export function validPreview(bytes) {
  if (bytes.length > MAX_PREVIEW_BYTES || bytes[0] !== 255 || bytes[1] !== 216 ||
      bytes.at(-2) !== 255 || bytes.at(-1) !== 217) return false;
  // Canvas liefert Baseline- oder Progressive-JPEG. Breite und Höhe aus
  // dem Frame-Header lesen, ohne die Pixel im Worker zu dekodieren.
  const word = (i) => bytes[i] * 256 + bytes[i + 1];
  for (let i = 2; i + 10 < bytes.length && bytes[i] === 255;) {
    const marker = bytes[i + 1], length = word(i + 2);
    if (length < 2 || i + 2 + length > bytes.length || marker === 218) return false;
    if (marker === 192 || marker === 194) {
      const height = word(i + 5), width = word(i + 7);
      return length >= 11 && height > 0 && width > 0 && height <= 2000 && width <= 2000;
    }
    i += 2 + length;
  }
  return false;
}

export function prepareMedia(items, files, vision) {
  const parts = [];
  const notes = [];
  let size = 0;
  let pictures = 0;
  for (const f of items) {
    const kind = mediaKind(f);
    if (!kind) {
      parts.push(files.part(f));
      continue;
    }
    const label = JSON.stringify(f.name);
    if (!vision) {
      notes.push(label + ' ist nicht sichtbar. Für dieses Modell ist keine Bilderkennung bestätigt.');
      continue;
    }
    const needsPreview = previewRequired(f);
    const preview = needsPreview ? files.preview(f.id) : null;
    if (needsPreview && !preview) {
      notes.push(label + ' ist nicht sichtbar. Keine lesbare Vorschau. Bitte als JPEG bzw. abspielbares Video neu anhängen.');
      continue;
    }
    const image = preview
      ? { type: 'file', name: f.name + '.jpg', mimeType: 'image/jpeg', size: preview.length, bytes: async () => preview }
      : files.part(f.mime === 'image/jpg' ? { ...f, mime: 'image/jpeg' } : f);
    if (size + image.size > MAX_TURN_IMAGE_BYTES) {
      notes.push(label + ' ist wegen des Bildlimits nicht sichtbar. Bitte einzeln senden.');
      continue;
    }
    size += image.size;
    pictures++;
    parts.push(image);
    notes.push('Bild ' + pictures + ' = ' + label + (kind === 'video'
      ? ' (Stichproben des Videos, zeilenweise von links oben nach rechts unten, Zeit in Sekunden). Kein Ton. Nur sichtbare Momente beschreiben, keine Aussagen über Lücken.'
      : ' (Foto oder Grafik).'));
  }
  return { parts, notes, pictures };
}
