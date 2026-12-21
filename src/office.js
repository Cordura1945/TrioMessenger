// Text aus Word, Excel und PowerPoint lesen – ohne Anbieter und ohne Kosten.
// Die Dateien sind ZIP-Archive mit XML. Gelesen wird nur der Text, keine Bilder und Formeln.
const OFFICE = /\.(docx|xlsx|pptx)$/i;
const MAX_ENTRY = 40_000_000;
export const isOffice = (name) => OFFICE.test(name || '');

export async function readOffice(bytes, name) {
  const zip = openZip(bytes);
  const kind = name.match(OFFICE)[1].toLowerCase();
  if (kind === 'docx') return paragraphs(await zip.text('word/document.xml'), 'w');
  if (kind === 'pptx') {
    const out = [];
    for (const path of numbered(zip.names, /^ppt\/slides\/slide(\d+)\.xml$/)) out.push(`--- Folie ${out.length + 1} ---\n${paragraphs(await zip.text(path), 'a')}`);
    return out.join('\n\n');
  }
  return sheets(zip);
}

async function sheets(zip) {
  const shared = zip.names.includes('xl/sharedStrings.xml') ? blocks(await zip.text('xl/sharedStrings.xml'), 'si').map((si) => texts(si, 't')) : [];
  const titles = [...(await zip.text('xl/workbook.xml')).matchAll(/<sheet\b[^>]*?name="([^"]*)"/g)].map((m) => decode(m[1]));
  const out = [];
  for (const path of numbered(zip.names, /^xl\/worksheets\/sheet(\d+)\.xml$/)) {
    const rows = blocks(await zip.text(path), 'row').map((row) => {
      const cells = [];
      for (const [, attributes, inner = ''] of row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const type = attributes.match(/\bt="(\w+)"/)?.[1];
        const raw = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? '';
        const value = type === 's' ? shared[Number(raw)] || '' : type === 'inlineStr' ? texts(inner, 't') : decode(raw);
        const column = columnIndex(attributes.match(/\br="([A-Z]+)/)?.[1]);
        cells[column ?? cells.length] = value.replace(/[\t\n]+/g, ' ');
      }
      return Array.from(cells, (c) => c ?? '').join('\t');
    });
    out.push(`--- Tabelle ${titles[out.length] || out.length + 1} ---\n${rows.join('\n')}`);
  }
  return out.join('\n\n');
}

function paragraphs(xml, ns) {
  return blocks(xml, `${ns}:p`)
    .map((p) => decode([...p.matchAll(new RegExp(`<${ns}:t\\b[^>]*>([^<]*)<|<${ns}:(tab|br)\\b`, 'g'))].map((m) => m[1] ?? (m[2] === 'tab' ? '\t' : '\n')).join('')))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
const blocks = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?(?<!/)>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1]);
const texts = (xml, tag) => decode([...xml.matchAll(new RegExp(`<${tag}\\b[^>]*>([^<]*)</${tag}>`, 'g'))].map((m) => m[1]).join(''));
const decode = (s) => s.replace(/&#(x?)([0-9a-f]+);/gi, (_, x, n) => String.fromCodePoint(parseInt(n, x ? 16 : 10))).replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
const numbered = (names, pattern) => names.filter((n) => pattern.test(n)).sort((a, b) => a.match(pattern)[1] - b.match(pattern)[1]);
const columnIndex = (letters) => (letters ? [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1 : null);

/** Kleiner ZIP-Leser: Inhaltsverzeichnis am Ende, Einträge gespeichert (0) oder komprimiert (8). */
function openZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('Die Datei ist beschädigt oder kein Office-Dokument.');
  const entries = new Map();
  let at = view.getUint32(end + 16, true);
  for (let i = view.getUint16(end + 10, true); i > 0; i--) {
    if (view.getUint32(at, true) !== 0x02014b50) break;
    const nameLength = view.getUint16(at + 28, true);
    entries.set(new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength)), {
      method: view.getUint16(at + 10, true),
      packed: view.getUint32(at + 20, true),
      size: view.getUint32(at + 24, true),
      start: view.getUint32(at + 42, true),
    });
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return {
    names: [...entries.keys()],
    async text(name) {
      const e = entries.get(name);
      if (!e) throw new Error('Die Datei ist kein lesbares Office-Dokument.');
      if (e.size > MAX_ENTRY) throw new Error('Das Dokument ist zu groß.');
      const from = e.start + 30 + view.getUint16(e.start + 26, true) + view.getUint16(e.start + 28, true);
      const data = bytes.subarray(from, from + e.packed);
      if (e.method === 0) return new TextDecoder().decode(data);
      return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
    },
  };
}
