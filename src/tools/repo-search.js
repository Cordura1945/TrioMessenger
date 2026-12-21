// Volltextsuche im Repository, auf jedem Branch: Trio lädt das Repo einmal als tar.gz und
// durchsucht es im Vorbeifließen. (GitHubs eigene Codesuche kennt nur den Standard-Branch.)

const SKIP = /\.(png|jpe?g|gif|webp|heic|ico|icns|pdf|zip|gz|ipa|mp3|m4a|wav|mp4|mov|m4v|webm|ttf|otf|woff2?|lock|map)$/i;
const MAX_FILE = 1_500_000;
const MAX_TOTAL = 250_000_000;
const decoder = new TextDecoder();

/**
 * @param {ReadableStream} stream  tar.gz von GitHub (oberster Ordner wird entfernt)
 * @returns {Promise<{ hits: {path, line, text}[], files: number, more: boolean }>}
 */
export async function searchTarball(stream, { query, path = '', maxHits = 60 }) {
  const needle = query.toLowerCase();
  const tar = new ByteReader(stream.pipeThrough(new DecompressionStream('gzip')).getReader());
  const hits = [];
  let files = 0;
  let longName = null;
  try {
    while (tar.total < MAX_TOTAL) {
      const header = await tar.read(512);
      if (!header || header[0] === 0) break;
      const size = parseInt(text(header, 124, 12), 8) || 0;
      const type = String.fromCharCode(header[156] || 48);
      const padded = Math.ceil(size / 512) * 512;
      if (type === 'x' || type === 'L') {
        const data = decoder.decode((await tar.read(padded))?.subarray(0, size));
        longName = type === 'L' ? data.replace(/\0.*$/s, '') : data.match(/\d+ path=([^\n]*)\n/)?.[1] || longName;
        continue;
      }
      const prefix = text(header, 345, 155);
      const full = longName || (prefix ? `${prefix}/` : '') + text(header, 0, 100);
      longName = null;
      const name = full.replace(/^[^/]*\//, '');
      if (type !== '0' || !name.startsWith(path) || SKIP.test(name) || size > MAX_FILE) {
        await tar.skip(padded);
        continue;
      }
      const data = (await tar.read(padded))?.subarray(0, size);
      if (!data) break;
      if (data.subarray(0, 4000).includes(0)) continue; // Binärdatei
      files += 1;
      const lines = decoder.decode(data).split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].toLowerCase().includes(needle)) continue;
        if (hits.length >= maxHits) return { hits, files, more: true };
        hits.push({ path: name, line: i + 1, text: excerpt(lines[i], needle) });
      }
    }
    return { hits, files, more: tar.total >= MAX_TOTAL };
  } finally {
    await tar.close();
  }
}

function text(bytes, start, length) {
  return decoder.decode(bytes.subarray(start, start + length)).replace(/\0.*$/s, '').trim();
}

/** Lange Zeilen (z. B. eingebettetes HTML) um die Fundstelle herum kürzen. */
function excerpt(line, needle) {
  const at = line.toLowerCase().indexOf(needle);
  const from = Math.max(0, at - 80);
  return `${from ? '…' : ''}${line.slice(from, from + 220).trim()}${line.length > from + 220 ? '…' : ''}`;
}

class ByteReader {
  constructor(reader) {
    this.reader = reader;
    this.chunks = [];
    this.size = 0;
    this.total = 0;
  }

  async #fill(n) {
    while (this.size < n) {
      const { done, value } = await this.reader.read();
      if (done) return false;
      this.chunks.push(value);
      this.size += value.length;
      this.total += value.length;
    }
    return true;
  }

  #take(n, out) {
    let offset = 0;
    while (offset < n) {
      const head = this.chunks[0];
      const part = Math.min(head.length, n - offset);
      out?.set(head.subarray(0, part), offset);
      if (part === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(part);
      offset += part;
    }
    this.size -= n;
  }

  async read(n) {
    if (!(await this.#fill(n))) return null;
    const out = new Uint8Array(n);
    this.#take(n, out);
    return out;
  }

  /** Überspringen, ohne den Inhalt zu sammeln (große Videos im Repo). */
  async skip(n) {
    while (n > 0) {
      if (!this.size && !(await this.#fill(1))) return;
      const part = Math.min(n, this.size);
      this.#take(part, null);
      n -= part;
    }
  }

  async close() {
    try {
      await this.reader.cancel();
    } catch {
      // schon zu Ende
    }
  }
}
