// App-Icon: SVG für Browser, PNG (180 px) für den iPhone-Home-Bildschirm.
// Das PNG wird beim ersten Abruf berechnet, damit keine Binärdatei im Code liegt.

export const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180"><rect width="180" height="180" rx="40" fill="#191d27"/><circle cx="68" cy="68" r="38" fill="#ef9a74"/><circle cx="114" cy="68" r="38" fill="#a7b0ff" opacity=".9"/><circle cx="91" cy="110" r="38" fill="#5fd4b0" opacity=".9"/></svg>';

const SIZE = 180;
const CIRCLES = [
  { x: 68, y: 68, r: 38, color: [0xef, 0x9a, 0x74], alpha: 1 },
  { x: 114, y: 68, r: 38, color: [0xa7, 0xb0, 0xff], alpha: 0.9 },
  { x: 91, y: 110, r: 38, color: [0x5f, 0xd4, 0xb0], alpha: 0.9 },
];

let cached = null;

export async function iconPng() {
  if (!cached) cached = await encodePng(drawIcon());
  return cached;
}

function coverage(distance) {
  return Math.max(0, Math.min(1, 0.5 - distance));
}

function drawIcon() {
  const rgb = new Uint8Array(SIZE * SIZE * 3);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      let color = [0x19, 0x1d, 0x27];
      for (const c of CIRCLES) {
        const a = coverage(Math.hypot(px - c.x, py - c.y) - c.r) * c.alpha;
        if (a > 0) color = color.map((v, i) => v + (c.color[i] - v) * a);
      }
      const i = (y * SIZE + x) * 3;
      rgb[i] = Math.round(color[0]);
      rgb[i + 1] = Math.round(color[1]);
      rgb[i + 2] = Math.round(color[2]);
    }
  }
  return rgb;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  const typeBytes = new TextEncoder().encode(type);
  out.set(typeBytes, 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

async function encodePng(rgb) {
  const raw = new Uint8Array(SIZE * (SIZE * 3 + 1));
  for (let y = 0; y < SIZE; y++) {
    raw[y * (SIZE * 3 + 1)] = 0; // Filter: keiner
    raw.set(rgb.subarray(y * SIZE * 3, (y + 1) * SIZE * 3), y * (SIZE * 3 + 1) + 1);
  }
  const compressed = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());

  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, SIZE);
  view.setUint32(4, SIZE);
  header.set([8, 2, 0, 0, 0], 8); // 8 Bit, RGB

  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', compressed),
    chunk('IEND', new Uint8Array()),
  ];
  const png = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    png.set(p, offset);
    offset += p.length;
  }
  return png;
}
