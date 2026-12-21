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

/** Vorübergehende Störungen: kurz warten und noch einmal versuchen. (Wartezeit für Tests änderbar.) */
export const RETRY = { baseMs: 1500, maxMs: 20_000 };
const TEMPORARY = [408, 429, 500, 502, 503, 504, 529];

/**
 * Sendet eine Anfrage; wirft ApiError bei HTTP-Fehlern. Gibt die Response zurück.
 * @param {number} [o.retries]  so oft bei vorübergehenden Fehlern wiederholen. Nur für Anfragen, die nichts verändern
 *                              und bei einem Fehler nichts kosten (KI-Antworten), nicht für Bilder oder GitHub.
 */
export async function request(provider, fetchImpl, url, { retries = 0, ...options } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send(provider, fetchImpl, url, options);
    } catch (error) {
      const temporary = error instanceof ApiError ? TEMPORARY.includes(error.status) : error instanceof TypeError;
      if (!temporary || attempt >= retries || options.signal?.aborted) throw error;
      await pause(Math.min(RETRY.maxMs, error.retryAfterMs ?? RETRY.baseMs * 3 ** attempt), options.signal);
    }
  }
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

async function send(provider, fetchImpl, url, { method = 'POST', headers = {}, body, signal, timeoutMs = 300_000 } = {}) {
  const response = await fetchImpl(url, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: combinedSignal(signal, timeoutMs),
  });
  if (!response.ok) {
    const error = new ApiError(provider, response.status, await response.text());
    const seconds = Number(response.headers.get('retry-after'));
    if (seconds > 0) error.retryAfterMs = seconds * 1000;
    throw error;
  }
  return response;
}

/** Was ein Fehler für Florian bedeutet und was er tun kann. Die technische Meldung steht dahinter. */
export function explainError(error) {
  if (!(error instanceof ApiError)) return error.name === 'TimeoutError' ? `Die Antwort hat zu lange gedauert. Schreib einfach noch einmal. (${error.message})` : error.message;
  const { status, provider, message } = error;
  let hint = '';
  if (/context|too long|too many tokens|maximum.*tokens/i.test(message) && [400, 413].includes(status)) hint = 'Der Verlauf oder die Dateien sind zu groß für dieses Modell. Fang einen neuen Chat an oder nimm ein anderes Modell.';
  else if (status === 401) hint = `${provider} lehnt den Zugang ab. Prüf den Schlüssel in den Einstellungen.`;
  else if (status === 402 || /insufficient.*(balance|quota|credit)/i.test(message)) hint = `Das Guthaben bei ${provider} ist aufgebraucht. Lade es beim Anbieter auf.`;
  else if (status === 404) hint = `Dieses Modell gibt es bei ${provider} nicht (mehr). Wähl in den Einstellungen ein anderes.`;
  else if (status === 429) hint = `${provider} ist gerade am Limit. Warte kurz und schreib noch einmal.`;
  else if (status >= 500) hint = `${provider} hat gerade eine Störung. Warte kurz und schreib noch einmal.`;
  return hint ? `${hint} (${message})` : message;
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
