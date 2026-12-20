// Dateiablage im Chatraum (SQLite des Durable Objects).
// Große Dateien werden in Stücken gespeichert, weil eine Zeile höchstens 2 MB groß sein darf.
import { randomToken } from './security.js';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const CHUNK_BYTES = 1_000_000;

export const FILE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, created INTEGER NOT NULL, created_by TEXT NOT NULL, refs TEXT NOT NULL DEFAULT '{}')`,
  `CREATE TABLE IF NOT EXISTS file_chunks (file_id TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (file_id, idx))`,
];

export function cleanFilename(name) {
  const base = String(name || 'datei').split(/[\\/]/).pop();
  const clean = base.replace(/[\u0000-\u001f\u007f"<>|*?]/g, '').trim().slice(0, 120);
  return clean || 'datei';
}

export class FileStore {
  constructor(sql) {
    this.sql = sql;
    for (const statement of FILE_SCHEMA) sql.exec(statement);
  }

  /** @returns {{ id, name, mime, size }} */
  save({ name, mime, bytes, createdBy }) {
    if (bytes.length > MAX_FILE_BYTES) throw new Error(`Datei ist zu groß (max. ${MAX_FILE_BYTES / 1024 / 1024} MB).`);
    const id = randomToken(16);
    const meta = { id, name: cleanFilename(name), mime: String(mime || 'application/octet-stream').slice(0, 120), size: bytes.length };
    this.sql.exec('INSERT INTO files (id, name, mime, size, created, created_by) VALUES (?, ?, ?, ?, ?, ?)', id, meta.name, meta.mime, meta.size, Date.now(), createdBy);
    for (let i = 0, idx = 0; i < bytes.length || idx === 0; i += CHUNK_BYTES, idx++) {
      this.sql.exec('INSERT INTO file_chunks (file_id, idx, data) VALUES (?, ?, ?)', id, idx, bytes.slice(i, i + CHUNK_BYTES));
      if (i + CHUNK_BYTES >= bytes.length) break;
    }
    return meta;
  }

  meta(id) {
    const row = this.sql.exec('SELECT id, name, mime, size FROM files WHERE id = ?', String(id)).toArray()[0];
    return row || null;
  }

  bytes(id) {
    const rows = this.sql.exec('SELECT data FROM file_chunks WHERE file_id = ? ORDER BY idx', String(id)).toArray();
    const parts = rows.map((r) => new Uint8Array(r.data));
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.length;
    }
    return out;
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
      name: meta.name,
      mimeType: meta.mime,
      size: meta.size,
      bytes: async () => this.bytes(meta.id),
      refs: this.refs(meta.id),
    };
  }
}
