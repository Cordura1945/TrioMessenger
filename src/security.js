// Passwortschutz für die App: PBKDF2-Hash des Passworts, zufällige Sitzungs-Tokens.

const ITERATIONS = 100_000; // Obergrenze von PBKDF2 in Cloudflare Workers
const encoder = new TextEncoder();

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex) {
  return Uint8Array.from(hex.match(/../g) || [], (h) => parseInt(h, 16));
}

export function randomToken(bytes = 32) {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

async function derive(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(password, salt, ITERATIONS);
  return JSON.stringify({ salt: toHex(salt), hash: toHex(hash), iterations: ITERATIONS });
}

export async function verifyPassword(password, stored) {
  let record;
  try {
    record = JSON.parse(stored);
  } catch {
    return false;
  }
  const hash = await derive(password, fromHex(record.salt), record.iterations);
  return equalBytes(hash, fromHex(record.hash));
}

/** Vergleich in konstanter Zeit (über SHA-256, damit die Längen gleich sind). */
export async function equalStrings(a, b) {
  const [x, y] = await Promise.all([sha256Hex(String(a)), sha256Hex(String(b))]);
  return equalBytes(fromHex(x), fromHex(y));
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
