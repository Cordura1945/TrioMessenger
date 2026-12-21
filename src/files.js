// Dateiablage des Chatraums.
//
// Zwei Speicherorte, automatisch gewählt:
//   - R2 (Binding FILES vorhanden): Dateien bis 5 GB, Upload in Teilen (Multipart)
//   - SQLite des Durable Objects (ohne R2, kostenlos): Dateien bis 50 MB, in 1-MiB-Stücken.
//     Auf dem Free-Plan fasst ein Durable Object insgesamt 1 GB – deshalb gibt es usage() und remove().
// Die Metadaten liegen immer in SQLite.
//
// Hochladen in drei Schritten (siehe room.js, Route /api/files):
//   begin({ name, mime, size }) → { id, partBytes, parts }
//   putPart(id, n, bytes)       → für jeden Teil 0 … parts-1 (je partBytes, der letzte kürzer)
//   complete(id)                → fertige Metadaten
import { randomToken } from './security.js';
import { previewRequired, validPreview } from './extensions/media.js';

export const SQL_MAX_BYTES = 50 * 1024 * 1024;
export const R2_MAX_BYTES = 5 * 1024 * 1024 * 1024;
export const PART_BYTES = 10 * 1024 * 1024; // R2 verlangt mind. 5 MiB je Teil (außer dem letzten)
const CHUNK_BYTES = 1024 * 1024; // eine SQLite-Zeile darf höchstens 2 MB groß sein
const CHUNKS_PER_PART = PART_BYTES / CHUNK_BYTES;
const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;

export const FILE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS files (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
     created INTEGER NOT NULL, created_by TEXT NOT NULL, refs TEXT NOT NULL DEFAULT '{}',
     storage TEXT NOT NULL DEFAULT 'sql', status TEXT NOT NULL DEFAULT 'ready', upload TEXT NOT NULL DEFAULT '{}')`,
  `CREATE TABLE IF NOT EXISTS file_chunks (file_id TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (file_id, idx))`,
  `CREATE TABLE IF NOT EXISTS file_previews (file_id TEXT PRIMARY KEY, jpeg BLOB NOT NULL)`,
];

export function cleanFilename(name) {
  const base = String(name || 'datei').split(/[\\/]/).pop();
  const clean = base.replace(/[\u0000-\u001f\u007f"<>|*?]/g, '').trim().slice(0, 120);
  return clean || 'datei';
}

const MIME_BY_ENDING = { html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', svg: 'image/svg+xml', md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', xml: 'application/xml' };

/** Dateityp; ist er unbekannt, entscheidet die Endung. */
export function cleanMime(mime, name = '') {
  const m = String(mime || '').trim().toLowerCase();
  const known = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(m) && m !== 'application/octet-stream';
  return known ? m.slice(0, 120) : MIME_BY_ENDING[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
}

export class FileError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export class FileStore {
  /**
   * @param {object} sql     ctx.storage.sql
   * @param {object} [bucket] R2-Bucket (env.FILES) – ohne Bucket wird in SQLite gespeichert
   */
  constructor(sql, bucket) {
    this.sql = sql;
    this.bucket = bucket || null;
    for (const statement of FILE_SCHEMA) sql.exec(statement);
  }

  get maxBytes() {
    return this.bucket ? R2_MAX_BYTES : SQL_MAX_BYTES;
  }

  get info() {
    return { maxBytes: this.maxBytes, partBytes: PART_BYTES, storage: this.bucket ? 'r2' : 'sql' };
  }

  #row(id) {
    return this.sql.exec('SELECT * FROM files WHERE id = ?', String(id)).toArray()[0] || null;
  }

  #key(id) {
    return `files/${id}`;
  }

  // ------------------------------------------------------------ Hochladen in Teilen

  async begin({ name, mime, size, createdBy }) {
    size = Number(size);
    if (!Number.isFinite(size) || size < 0) throw new FileError('Ungültige Dateigröße.');
    if (size > this.maxBytes) throw new FileError(`Datei ist zu groß (max. ${formatBytes(this.maxBytes)}).`, 413);
    await this.#cleanupStale();
    const id = randomToken(16);
    const storage = this.bucket ? 'r2' : 'sql';
    const parts = Math.max(1, Math.ceil(size / PART_BYTES));
    const upload = { parts, done: [] };
    if (storage === 'r2') {
      const mpu = await this.bucket.createMultipartUpload(this.#key(id), { httpMetadata: { contentType: cleanMime(mime, name) } });
      upload.uploadId = mpu.uploadId;
    }
    this.sql.exec(
      'INSERT INTO files (id, name, mime, size, created, created_by, storage, status, upload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, cleanFilename(name), cleanMime(mime, name), size, Date.now(), createdBy, storage, 'uploading', JSON.stringify(upload),
    );
    return { id, partBytes: PART_BYTES, parts };
  }

  async putPart(id, index, bytes) {
    const row = this.#row(id);
    if (!row || row.status !== 'uploading') throw new FileError('Upload nicht gefunden.', 404);
    const upload = JSON.parse(row.upload);
    index = Number(index);
    if (!Number.isInteger(index) || index < 0 || index >= upload.parts) throw new FileError('Ungültiger Teil.');
    const expected = index === upload.parts - 1 ? row.size - index * PART_BYTES : PART_BYTES;
    if (bytes.length !== expected) throw new FileError(`Teil ${index + 1} hat die falsche Größe.`);

    if (row.storage === 'r2') {
      const mpu = this.bucket.resumeMultipartUpload(this.#key(id), upload.uploadId);
      const part = await mpu.uploadPart(index + 1, bytes);
      upload.done[index] = part.etag;
    } else {
      this.sql.exec('DELETE FROM file_chunks WHERE file_id = ? AND idx >= ? AND idx < ?', id, index * CHUNKS_PER_PART, (index + 1) * CHUNKS_PER_PART);
      for (let k = 0; k * CHUNK_BYTES < bytes.length || k === 0; k++) {
        this.sql.exec('INSERT INTO file_chunks (file_id, idx, data) VALUES (?, ?, ?)', id, index * CHUNKS_PER_PART + k, bytes.slice(k * CHUNK_BYTES, (k + 1) * CHUNK_BYTES));
        if ((k + 1) * CHUNK_BYTES >= bytes.length) break;
      }
      upload.done[index] = true;
    }
    // Neu lesen, falls ein anderer Teil gleichzeitig fertig wurde.
    const fresh = JSON.parse(this.#row(id).upload);
    fresh.done[index] = upload.done[index];
    this.sql.exec('UPDATE files SET upload = ? WHERE id = ?', JSON.stringify(fresh), id);
    return { ok: true };
  }

  // Nur während des Uploads. Nach complete ist die Vorschau unveränderlich.
  putPreview(id, bytes) {
    const row = this.#row(id);
    if (!row || row.status !== 'uploading' || row.created_by !== 'mensch' || !previewRequired(row))
      throw new FileError('Keine Vorschau für diesen Upload möglich.');
    if (!validPreview(bytes)) throw new FileError('Die Vorschau muss ein JPEG bis 800 KiB sein.');
    this.sql.exec('INSERT OR REPLACE INTO file_previews (file_id, jpeg) VALUES (?, ?)', id, bytes);
    return { ok: true };
  }

  preview(id) {
    const row = this.sql.exec('SELECT jpeg FROM file_previews WHERE file_id = ?', id).toArray()[0];
    return row ? new Uint8Array(row.jpeg) : null;
  }

  async complete(id) {
    const row = this.#row(id);
    if (!row || row.status !== 'uploading') throw new FileError('Upload nicht gefunden.', 404);
    const upload = JSON.parse(row.upload);
    for (let i = 0; i < upload.parts; i++) if (!upload.done[i]) throw new FileError(`Teil ${i + 1} fehlt noch.`);
    if (row.storage === 'r2') {
      const mpu = this.bucket.resumeMultipartUpload(this.#key(id), upload.uploadId);
      await mpu.complete(upload.done.map((etag, i) => ({ partNumber: i + 1, etag })));
    }
    this.sql.exec("UPDATE files SET status = 'ready', upload = '{}' WHERE id = ?", id);
    return this.meta(id);
  }

  async abort(id) {
    const row = this.#row(id);
    if (!row) return;
    if (row.storage === 'r2') {
      const upload = JSON.parse(row.upload || '{}');
      try {
        if (row.status === 'uploading' && upload.uploadId) await this.bucket.resumeMultipartUpload(this.#key(id), upload.uploadId).abort();
        else await this.bucket.delete(this.#key(id));
      } catch {
        // schon weg
      }
    }
    this.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', id);
    this.sql.exec('DELETE FROM file_previews WHERE file_id = ?', id);
    this.sql.exec('DELETE FROM files WHERE id = ?', id);
  }

  /** Bricht einen laufenden Upload ab (fertige Dateien bleiben). */
  async cancel(id) {
    const row = this.#row(id);
    if (row?.status === 'uploading') await this.abort(id);
  }

  async #cleanupStale() {
    const old = this.sql.exec("SELECT id FROM files WHERE status = 'uploading' AND created < ?", Date.now() - STALE_UPLOAD_MS).toArray();
    for (const { id } of old) await this.abort(id);
  }

  // ------------------------------------------------------------ Ganze Dateien (z. B. von den KIs erzeugt)

  async save({ name, mime, bytes, createdBy }) {
    const { id } = await this.begin({ name, mime, size: bytes.length, createdBy });
    for (let i = 0; i * PART_BYTES < bytes.length || i === 0; i++) {
      await this.putPart(id, i, bytes.subarray(i * PART_BYTES, (i + 1) * PART_BYTES));
      if ((i + 1) * PART_BYTES >= bytes.length) break;
    }
    return this.complete(id);
  }

  // ------------------------------------------------------------ Lesen

  /** Metadaten einer fertigen Datei oder null. */
  meta(id) {
    const row = this.sql.exec("SELECT id, name, mime, size, created_by AS createdBy FROM files WHERE id = ? AND status = 'ready'", String(id)).toArray()[0];
    return row || null;
  }

  /**
   * Öffnet eine Datei zum Ausliefern, optional nur einen Bereich (für Videos).
   * @returns {Promise<{ body, size, start, end }|null>}
   */
  async open(id, range) {
    const row = this.#row(id);
    if (!row || row.status !== 'ready') return null;
    const start = range ? Math.min(range.start, Math.max(0, row.size - 1)) : 0;
    const end = range ? Math.min(range.end ?? row.size - 1, row.size - 1) : row.size - 1;
    if (row.storage === 'r2') {
      const object = await this.bucket.get(this.#key(id), range ? { range: { offset: start, length: end - start + 1 } } : undefined);
      if (!object) return null;
      return { body: object.body, size: row.size, start, end };
    }
    const length = end - start + 1;
    const body = length > 4 * CHUNK_BYTES ? this.#sqlStream(id, start, end) : this.#sqlRange(id, start, end);
    return { body, size: row.size, start, end };
  }

  /** Liest Stück für Stück, damit große Dateien nicht ganz in den Arbeitsspeicher müssen. */
  #sqlStream(id, start, end) {
    let position = start;
    return new ReadableStream({
      pull: (controller) => {
        if (position > end) return controller.close();
        const stop = Math.min(end, (Math.floor(position / CHUNK_BYTES) + 1) * CHUNK_BYTES - 1);
        controller.enqueue(this.#sqlRange(id, position, stop));
        position = stop + 1;
      },
    });
  }

  #sqlRange(id, start, end) {
    if (end < start) return new Uint8Array();
    const first = Math.floor(start / CHUNK_BYTES);
    const last = Math.floor(end / CHUNK_BYTES);
    const rows = this.sql.exec('SELECT idx, data FROM file_chunks WHERE file_id = ? AND idx >= ? AND idx <= ? ORDER BY idx', id, first, last).toArray();
    const out = new Uint8Array(end - start + 1);
    let offset = 0;
    for (const r of rows) {
      const chunk = new Uint8Array(r.data);
      const chunkStart = r.idx * CHUNK_BYTES;
      const from = Math.max(0, start - chunkStart);
      const to = Math.min(chunk.length, end - chunkStart + 1);
      out.set(chunk.subarray(from, to), offset);
      offset += to - from;
    }
    return out;
  }

  /** Ganze Datei als Bytes (nur für kleinere Dateien sinnvoll, z. B. für die KIs). */
  async bytes(id) {
    const opened = await this.open(id);
    if (!opened) throw new FileError('Datei nicht gefunden.', 404);
    if (opened.body instanceof Uint8Array) return opened.body;
    return new Uint8Array(await new Response(opened.body).arrayBuffer());
  }

  /** Belegter Speicher (nur fertige Dateien). */
  usage() {
    const row = this.sql.exec("SELECT COUNT(*) AS count, COALESCE(SUM(size + coalesce(length(jpeg), 0)), 0) AS bytes FROM files LEFT JOIN file_previews ON files.id = file_previews.file_id WHERE status = 'ready'").toArray()[0];
    return { count: row.count, bytes: row.bytes, storage: this.bucket ? 'r2' : 'sql' };
  }

  /** Die größten bzw. ältesten Dateien zum Aufräumen. */
  list(limit = 50) {
    return this.sql
      .exec("SELECT id, name, mime, size, created, created_by AS createdBy FROM files WHERE status = 'ready' ORDER BY created DESC LIMIT ?", limit)
      .toArray();
  }

  /** Löscht eine fertige Datei endgültig. */
  async remove(id) {
    if (!this.meta(id)) return false;
    await this.abort(id);
    return true;
  }

  /** Merkt sich anbieterspezifische Verweise (z. B. Upload-IDs), damit Dateien nur einmal hochgeladen werden. */
  refs(id) {
    const read = () => {
      try {
        return JSON.parse(this.sql.exec('SELECT refs FROM files WHERE id = ?', id).toArray()[0]?.refs || '{}');
      } catch {
        return {};
      }
    };
    return {
      get: (provider) => read()[provider] || null,
      set: (provider, value) => {
        const refs = { ...read(), [provider]: value };
        this.sql.exec('UPDATE files SET refs = ? WHERE id = ?', JSON.stringify(refs), id);
      },
    };
  }

  /** Teil für eine KI-Nachricht (siehe ai/client.js). */
  part(meta) {
    return {
      type: 'file',
      id: meta.id,
      name: meta.name,
      mimeType: meta.mime,
      size: meta.size,
      bytes: () => this.bytes(meta.id),
      stream: async () => (await this.open(meta.id))?.body,
      refs: this.refs(meta.id),
    };
  }
}

export function formatBytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(n >= 10 * 1024 ** 3 ? 0 : 1)} GB`.replace('.', ',');
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(n >= 10 * 1024 ** 2 ? 0 : 1)} MB`.replace('.', ',');
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}
