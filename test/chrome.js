// Echtes Chromium als Ersatz für Cloudflares Browser Run (Tests und lokale Vorschau).
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const CHROME = [process.env.TRIO_CHROME, '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome'].find((p) => p && existsSync(p));

/** Zertifikat nur für den Test. */
export function selfSigned(host) {
  const dir = mkdtempSync(join(tmpdir(), 'trio-zertifikat-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${host}`, '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
    return { key: readFileSync(join(dir, 'k.pem'), 'utf8'), cert: readFileSync(join(dir, 'c.pem'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** @param {number} o.mapTo  Port der Test-Website, auf die alle Adressen zeigen */
export async function startChrome({ mapTo }) {
  const dir = mkdtempSync(join(tmpdir(), 'trio-chrome-'));
  const args = ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', '--ignore-certificate-errors', '--no-proxy-server', `--host-resolver-rules=MAP * 127.0.0.1:${mapTo}`, `--user-data-dir=${dir}`, 'about:blank'];
  const chrome = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const endpoint = await new Promise((resolve, reject) => {
    let log = '';
    chrome.stderr.on('data', (d) => {
      log += d;
      const hit = log.match(/DevTools listening on (ws:\S+)/);
      if (hit) resolve(hit[1]);
    });
    setTimeout(() => reject(new Error(`Chromium startet nicht: ${log.slice(-500)}`)), 15_000);
  });
  return {
    stop() {
      chrome.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    },
    /** Bindung wie env.BROWSER. Browser.close beendet nur diese Verbindung, nicht das Chromium. */
    binding() {
      const b = { launched: 0, closed: [], sockets: [] };
      b.launch = async (options) => {
        b.launched += 1;
        b.options = options;
        return {
          sessionId: `s${b.launched}`,
          webSocket: {
            async fetch(_url, { headers }) {
              if (headers.Upgrade !== 'websocket') return {};
              const ws = new WebSocket(endpoint);
              await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
              b.sockets.push(ws);
              return { webSocket: { accept() {}, send: (d) => (d.includes('"Browser.close"') ? ws.close() : ws.send(d)), addEventListener: (...a) => ws.addEventListener(...a) } };
            },
          },
        };
      };
      b.closeSession = async (id) => {
        b.closed.push(id);
        return 'closed';
      };
      return b;
    },
  };
}
