// Spielt den Mac bei GitHub nach: Ausweis (OIDC), Anmeldung und Fahrer (siehe labor/).
const enc = (value) => btoa(String.fromCharCode(...(value instanceof Uint8Array ? value : new TextEncoder().encode(JSON.stringify(value))))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

/** Schlüssel wie bei GitHub. issue(claims) stellt einen Ausweis aus, jwks() ist die öffentliche Liste. */
export async function fakeOidc() {
  const algorithm = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  const { publicKey, privateKey } = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1' };
  return {
    jwks: () => Response.json({ keys: [jwk] }),
    async issue(claims, head = { alg: 'RS256', kid: 'k1' }) {
      const now = Math.floor(Date.now() / 1000);
      const text = `${enc(head)}.${enc({ iss: 'https://token.actions.githubusercontent.com', nbf: now - 5, exp: now + 300, event_name: 'workflow_dispatch', ...claims })}`;
      return `${text}.${enc(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(text))))}`;
    },
  };
}

export class FakeMac {
  constructor(room, origin) {
    Object.assign(this, { room, origin, token: null, commands: [] });
  }

  async post(path, body = {}, token = this.token) {
    const response = await this.room.fetch(new Request(`${this.origin}/labor/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }));
    return { status: response.status, ...(await response.json()) };
  }

  async login(auftrag, ausweis) {
    const answer = await this.post('anmelden', { auftrag, ausweis }, null);
    if (answer.schein) this.token = answer.schein;
    return answer;
  }

  /** Arbeitet Befehle ab, bis Trio „ende“ sagt. screen(befehl) → { elemente, … } */
  async drive(screen) {
    let report = { nr: 0, zustand: 'vorne', breite: 402, hoehe: 874, bild: btoa('bild0'), ...(await screen(null)) };
    for (;;) {
      const command = await this.post('schritt', report);
      if (command.status !== 200 || command.aktion === 'ende') return command;
      report = {};
      if (command.aktion === 'warte') continue;
      this.commands.push(command);
      report = { nr: command.nr, zustand: 'vorne', breite: 402, hoehe: 874, bild: btoa(`bild${command.nr}`), ...(await screen(command)) };
    }
  }
}
