// Schlanker HTTP-Client für alle KI-Anbieter: JSON-Anfragen und Server-Sent Events.
// Bewusst ohne Anbieter-SDKs, damit Endpunkte und Anmeldung frei anpassbar bleiben.

export class ApiError extends Error {
  constructor(provider, status, body) {
    super(`${provider}: HTTP ${status} – ${summarize(body)}`);
    this.name = 'ApiError';
    this.provider = provider;
    this.status = status;
  }
}

function summarize(body) {
  try {
    const data = JSON.parse(body);
    const message = data?.error?.message || data?.message || data?.error;
    if (typeof message === 'string') return message.slice(0, 300);
  } catch {
    // kein JSON
  }
  return String(body || '').slice(0, 300);
}

function combinedSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Sendet eine Anfrage; wirft ApiError bei HTTP-Fehlern. Gibt die Response zurück. */
export async function request(provider, fetchImpl, url, { method = 'POST', headers = {}, body, signal, timeoutMs = 300_000 } = {}) {
  const response = await fetchImpl(url, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: combinedSignal(signal, timeoutMs),
  });
  if (!response.ok) throw new ApiError(provider, response.status, await response.text());
  return response;
}

export async function requestJson(provider, fetchImpl, url, options) {
  const response = await request(provider, fetchImpl, url, options);
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(provider, response.status, 'Antwort ist kein JSON');
  }
}

/**
 * Liest Server-Sent Events aus einer Response.
 * @returns {AsyncGenerator<{ event: string, data: string }>}
 */
export async function* readServerSentEvents(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const parsed = parseBlock(block);
        if (parsed) yield parsed;
      }
    }
    buffer += decoder.decode();
    const rest = parseBlock(buffer.replace(/\r\n/g, '\n'));
    if (rest) yield rest;
  } finally {
    reader.releaseLock();
  }
}

function parseBlock(block) {
  let event = 'message';
  const data = [];
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  return data.length ? { event, data: data.join('\n') } : null;
}

export function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return {};
  }
}
