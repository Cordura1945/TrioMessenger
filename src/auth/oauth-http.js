// Formular-POST für OAuth-Endpunkte (Token, Gerätecode, Widerruf).

/** @returns {Promise<{ ok: boolean, status: number, data: object }>} */
export async function postForm(fetchImpl, url, fields) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(fields).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: 'invalid_response', error_description: text.slice(0, 200) };
  }
  return { ok: response.ok, status: response.status, data };
}
