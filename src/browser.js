// Das gemeinsame Browserfenster: ein echter Chrome bei Cloudflare (Browser Run), ein Tab je Chat.
// Die KIs bedienen ihn mit den Werkzeugen aus tools/browser.js, Florian sieht live zu und kann übernehmen.
// Gesprochen wird direkt das Chrome DevTools Protocol über die Bindung BROWSER, ohne Zusatzpaket.
//
// Ein Tab gehört immer genau einem: 'ki' oder 'mensch'. Solange Florian steuert, sehen und tun die KIs nichts.
import { cleanUrl } from './tools/web.js';

export const BROWSER = {
  /** So lange ohne Bedienung, dann schließt Trio den Tab (Cloudflare rechnet nach Zeit ab). */
  idleMs: 3 * 60_000,
  /** Florian hat übernommen und tut nichts mehr: Die KIs dürfen wieder. */
  humanMs: 2 * 60_000,
  /** So lange wartet eine KI, die Florian um Hilfe gebeten hat. */
  handoffMs: 15 * 60_000,
  frameMs: 300,
  textChars: 9_000,
};
const VIEWS = { handy: { width: 390, height: 720, deviceScaleFactor: 2, mobile: true }, desktop: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false } };
const KEYS = { Enter: [13, '\r'], Tab: [9], Escape: [27], Backspace: [8], ArrowUp: [38], ArrowDown: [40], ArrowLeft: [37], ArrowRight: [39], PageDown: [34], PageUp: [33] };
export const KEY_NAMES = Object.keys(KEYS);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Schlanker CDP-Client über einen WebSocket. */
class Cdp {
  constructor(socket, { onEvent, onClose }) {
    this.socket = socket;
    this.waiting = new Map();
    this.nextId = 1;
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
      const call = this.waiting.get(message.id);
      if (!call) return message.method && onEvent(message);
      this.waiting.delete(message.id);
      if (message.error) call.reject(new Error(message.error.message));
      else call.resolve(message.result);
    });
    const end = () => {
      for (const { reject } of this.waiting.values()) reject(new Error('Der Browser wurde geschlossen. Öffne die Seite neu mit browser_open.'));
      this.waiting.clear();
      onClose();
    };
    socket.addEventListener('close', end);
    socket.addEventListener('error', end);
  }

  send(method, params = {}, sessionId, ms = 30_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error('Der Browser antwortet nicht.'));
      }, ms);
      const done = (fn) => (value) => {
        clearTimeout(timer);
        fn(value);
      };
      this.waiting.set(id, { resolve: done(resolve), reject: done(reject) });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

export class SharedBrowser {
  /**
   * @param {object} o
   * @param {object|undefined} o.binding   env.BROWSER
   * @param {{ get(), set(id) }} o.session  letzte Sitzung bei Cloudflare, um sie nach einem Neustart zu schließen
   * @param {() => void} o.changed          Zustand hat sich geändert (siehe list())
   * @param {(chatId: number, jpeg: string) => void} o.frame  neues Live-Bild (Base64)
   */
  constructor({ binding, session, changed, frame }) {
    Object.assign(this, { binding, session, changed, frame });
    this.tabs = new Map();
  }

  get available() {
    return Boolean(this.binding);
  }

  /** Für die App. Enthält nie Eingaben. */
  list() {
    return [...this.tabs.values()].filter((t) => t.ready).map((t) => ({ chatId: t.chatId, url: t.url, title: t.title, by: t.by, agentId: t.agentId, view: t.view, width: VIEWS[t.view].width, height: VIEWS[t.view].height, loading: t.loading, handoff: t.handoff ? { reason: t.handoff.reason, agentId: t.handoff.agentId } : null, dialog: t.dialog || null }));
  }

  state(chatId) {
    return this.list().find((t) => t.chatId === chatId) || null;
  }

  // ---------------------------------------------------------------- Verbindung

  #connect() {
    this.connecting ||= this.#launch().catch((error) => {
      this.connecting = null;
      const text = String(error.message || error);
      if (/limit|quota|exceed|429|too many/i.test(text)) throw new Error('Die Browser-Zeit bei Cloudflare ist gerade aufgebraucht (kostenloser Tarif: 10 Minuten am Tag). Später noch einmal oder ohne Browser weiter.');
      throw new Error(`Der Browser startet nicht (${text.slice(0, 200)}).`);
    });
    return this.connecting;
  }

  async #launch() {
    if (!this.binding) throw new Error('Auf diesem Server ist kein Browser eingerichtet');
    // Nach einem Neustart läuft die alte Sitzung sonst noch minutenlang weiter.
    const old = this.session.get();
    if (old) await Promise.resolve(this.binding.closeSession(old)).catch(() => {});
    const { sessionId, webSocket } = await this.binding.launch({ keepAlive: BROWSER.handoffMs });
    this.session.set(sessionId);
    const response = await webSocket.fetch('https://browser-binding.invalid', { headers: { Upgrade: 'websocket' } });
    if (!response.webSocket) throw new Error('keine Verbindung');
    response.webSocket.accept();
    const cdp = new Cdp(response.webSocket, { onEvent: (event) => this.#onEvent(event), onClose: () => this.#closed(cdp) });
    this.cdp = cdp;
    return cdp;
  }

  #closed(cdp) {
    if (this.cdp !== cdp) return;
    for (const tab of this.tabs.values()) this.#forget(tab);
    this.cdp = null;
    this.connecting = null;
    this.session.set(null);
    this.changed();
  }

  #forget(tab) {
    clearTimeout(tab.idle);
    clearTimeout(tab.human);
    tab.by = 'ki';
    tab.handoff?.done('closed');
    for (const go of tab.released.splice(0)) go();
    this.tabs.delete(tab.chatId);
  }

  async #tab(chatId, view) {
    const existing = this.tabs.get(chatId);
    if (existing) {
      await existing.opening;
      return existing;
    }
    const tab = { chatId, view: view || 'handy', url: '', title: '', by: 'ki', agentId: null, loading: false, links: new Set(), notes: [], released: [], lock: Promise.resolve() };
    this.tabs.set(chatId, tab);
    tab.opening = this.#create(tab);
    try {
      await tab.opening;
    } catch (error) {
      this.tabs.delete(chatId);
      throw error;
    }
    return tab;
  }

  async #create(tab) {
    const cdp = await this.#connect();
    // Eigener Bereich je Chat: Anmeldungen und Cookies des einen Chats sieht der andere nicht.
    const { browserContextId } = await cdp.send('Target.createBrowserContext');
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    Object.assign(tab, { contextId: browserContextId, targetId, sessionId });
    const run = (method, params) => cdp.send(method, params, sessionId);
    await Promise.all([run('Page.enable'), run('Emulation.setDeviceMetricsOverride', VIEWS[tab.view]), run('Page.addScriptToEvaluateOnNewDocument', { source: `(${stayInTab})()` })]);
    // Nicht jeder Browser kennt beides, und es geht auch ohne.
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId }).catch(() => {});
    await run('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
    tab.ready = true;
    this.#touch(tab);
    if (tab.watched) await this.#cast(tab, true);
  }

  async close(chatId) {
    const tab = this.tabs.get(chatId);
    if (!tab) return;
    this.#forget(tab);
    this.changed();
    const cdp = this.cdp;
    if (tab.contextId) await cdp?.send('Target.disposeBrowserContext', { browserContextId: tab.contextId }).catch(() => {});
    if (this.tabs.size || !cdp || this.cdp !== cdp) return;
    const id = this.session.get();
    this.#closed(cdp);
    await cdp.send('Browser.close').catch(() => {});
    if (id) await Promise.resolve(this.binding.closeSession(id)).catch(() => {});
  }

  /** Uhr neu aufziehen: Nach einer Weile ohne Bedienung schließt sich der Tab. */
  #touch(tab) {
    clearTimeout(tab.idle);
    tab.idle = setTimeout(() => (tab.handoff ? this.#touch(tab) : this.close(tab.chatId)), BROWSER.idleMs);
  }

  #onEvent({ method, params, sessionId }) {
    const tab = [...this.tabs.values()].find((t) => t.sessionId === sessionId);
    if (!tab) return;
    if (method === 'Page.screencastFrame') {
      // Der Strom kommt nur unscharf. Er sagt, dass sich etwas geändert hat; das Bild dazu wird eigens gemacht.
      this.#sharpFrame(tab).finally(() => this.cdp?.send('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId).catch(() => {}));
    } else if (method === 'Page.frameNavigated' && !params.frame.parentId) {
      tab.url = params.frame.url + (params.frame.urlFragment || '');
      tab.title = '';
      this.changed();
    } else if (method === 'Page.navigatedWithinDocument' && params.frameId === tab.targetId) {
      tab.url = params.url;
      this.changed();
    } else if ((method === 'Page.frameStartedLoading' || method === 'Page.frameStoppedLoading') && params.frameId === tab.targetId) {
      tab.loading = method === 'Page.frameStartedLoading';
      this.changed();
    } else if (method === 'Page.javascriptDialogOpening') this.#onDialog(tab, params);
  }

  /** Schickt ein scharfes Bild, höchstens alle frameMs, und danach noch eines, falls sich dabei wieder etwas geändert hat. */
  async #sharpFrame(tab) {
    if (tab.drawing) {
      tab.redraw = true;
      return;
    }
    tab.drawing = true;
    try {
      do {
        tab.redraw = false;
        await sleep(BROWSER.frameMs);
        if (!tab.watched || tab.dialog) return;
        const { data } = await this.#send(tab, 'Page.captureScreenshot', { format: 'jpeg', quality: 55, optimizeForSpeed: true });
        if (tab.watched && data !== tab.last) this.frame(tab.chatId, data);
        tab.last = data;
      } while (tab.redraw);
    } catch {
      // Seite wechselt gerade; das nächste Signal kommt bestimmt
    } finally {
      tab.drawing = false;
    }
  }

  /** Fragen der Seite („Wirklich löschen?“). Steuert Florian, entscheidet er; sonst nur, was er schon erlaubt hat. */
  #onDialog(tab, { type, message }) {
    const answer = (accept) => {
      tab.dialog = null;
      tab.answer = null;
      this.changed();
      return this.cdp?.send('Page.handleJavaScriptDialog', { accept }, tab.sessionId).catch(() => {});
    };
    if (tab.by === 'mensch' && type !== 'beforeunload') {
      tab.dialog = { type, message: message.slice(0, 500) };
      tab.answer = answer;
      return this.changed();
    }
    const accept = type === 'alert' || type === 'beforeunload' || (type === 'confirm' && tab.approved === true);
    if (type !== 'beforeunload') tab.notes.push(`Die Seite ${type === 'alert' ? 'meldet' : 'fragte'}: „${message.slice(0, 300)}“${type === 'alert' ? '' : accept ? ' (bestätigt)' : ' (abgelehnt; browser_handoff, wenn Florian das entscheiden soll)'}`);
    return answer(accept);
  }

  // ---------------------------------------------------------------- Für die KIs

  /** Führt etwas im Tab aus: nacheinander, und nur, wenn Florian nicht gerade steuert. */
  async #asAgent(chatId, agentId, signal, work, view) {
    const tab = await this.#tab(chatId, view);
    const mine = tab.lock.then(async () => {
      while (tab.by === 'mensch') await new Promise((go) => { tab.released.push(go); signal?.addEventListener('abort', go, { once: true }); if (signal?.aborted) go(); }).then(() => signal?.throwIfAborted());
      if (this.tabs.get(chatId) !== tab) throw new Error('Der Browser wurde geschlossen. Öffne die Seite neu mit browser_open.');
      signal?.throwIfAborted();
      if (tab.agentId !== agentId) {
        tab.agentId = agentId;
        this.changed();
      }
      this.#touch(tab);
      return work(tab);
    });
    tab.lock = mine.catch(() => {});
    return mine;
  }

  #existing(chatId) {
    if (!this.tabs.has(chatId)) throw new Error('Im Browser ist nichts offen. Zuerst browser_open.');
  }

  open(chatId, agentId, url, { view, signal } = {}) {
    return this.#asAgent(chatId, agentId, signal, async (tab) => {
      if (view && view !== tab.view) await this.#resize(tab, view);
      await this.#go(tab, url);
      return this.#look(tab);
    }, view);
  }

  read(chatId, agentId, { part = 1, signal } = {}) {
    this.#existing(chatId);
    return this.#asAgent(chatId, agentId, signal, (tab) => this.#look(tab, part));
  }

  /** Was ist das für ein Element, und was passiert bei einem Klick? → siehe describe() unten */
  describe(chatId, agentId, target, signal) {
    this.#existing(chatId);
    return this.#asAgent(chatId, agentId, signal, (tab) => this.#eval(tab, describe, target));
  }

  /**
   * @param {{ action: string, ref?: number, x?: number, y?: number, text?: string, submit?: boolean, key?: string }} step
   * @param {string} [o.expect]     Beschriftung, für die die Erlaubnis gilt
   * @param {boolean} [o.approved]  Florian hat zugestimmt: Rückfragen der Seite dazu bestätigen
   */
  act(chatId, agentId, step, { expect, approved = false, signal } = {}) {
    this.#existing(chatId);
    return this.#asAgent(chatId, agentId, signal, async (tab) => {
      const { action, text = '' } = step;
      tab.approved = approved;
      try {
        if (action === 'back') await this.#back(tab);
        else if (action === 'scroll') await this.#eval(tab, (down) => { scrollBy(0, innerHeight * (down ? 0.85 : -0.85)); }, text !== 'hoch');
        else if (action === 'press') await this.#key(tab, step.key || 'Enter');
        else {
          const target = await this.#eval(tab, describe, step);
          if (target.missing) throw new Error('Das Element gibt es nicht mehr. Sieh mit browser_look nach.');
          if (expect !== undefined && target.label !== expect) throw new Error('Die Seite hat sich inzwischen geändert. Sieh mit browser_look nach.');
          if (action === 'click') await this.#click(tab, target.x, target.y);
          else if (action === 'select') {
            const options = await this.#eval(tab, choose, { ref: step.ref, text });
            if (options) throw new Error(`Diese Auswahl gibt es nicht. Möglich: ${options}`);
          } else if (action === 'type') {
            if (!target.editable) throw new Error('Das ist kein Textfeld.');
            await this.#eval(tab, focus, step.ref);
            if (text) await this.#send(tab, 'Input.insertText', { text });
            else await this.#key(tab, 'Backspace');
            if (step.submit) await this.#key(tab, 'Enter');
          }
        }
        await this.#settle(tab);
        return await this.#look(tab);
      } finally {
        tab.approved = false;
      }
    });
  }

  /** Bild der Seite als JPEG, in Seitenpunkten (Koordinaten passen zu act mit x/y). */
  picture(chatId, agentId, signal) {
    this.#existing(chatId);
    return this.#asAgent(chatId, agentId, signal, async (tab) => {
      const { width, height, deviceScaleFactor } = VIEWS[tab.view];
      const top = await this.#eval(tab, () => ({ x: scrollX, y: scrollY }));
      const { data } = await this.#send(tab, 'Page.captureScreenshot', { format: 'jpeg', quality: 70, clip: { x: top.x, y: top.y, width, height, scale: 1 / deviceScaleFactor } });
      return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    });
  }

  /** Bittet Florian um etwas, das nur er kann. @returns {Promise<'done'|'refused'|'later'|'closed'>} */
  async handoff(chatId, agentId, reason, signal) {
    const tab = this.tabs.get(chatId);
    this.#existing(chatId);
    if (tab.handoff) throw new Error('Florian ist schon um Hilfe gebeten worden.');
    const answer = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('later'), BROWSER.handoffMs);
      tab.handoff = { reason, agentId, done: (value) => { clearTimeout(timer); resolve(value); } };
      signal?.addEventListener('abort', () => tab.handoff?.done('stopped'), { once: true });
      this.changed();
    });
    tab.handoff = null;
    if (this.tabs.get(chatId) === tab) this.release(chatId);
    this.changed();
    signal?.throwIfAborted();
    return answer;
  }

  // ---------------------------------------------------------------- Für Florian

  /** Öffnet das Fenster, falls nötig. */
  async show(chatId) {
    await this.#tab(chatId);
    this.changed();
  }

  async watch(chatId, on) {
    const tab = this.tabs.get(chatId);
    if (!tab || Boolean(tab.watched) === on) return;
    tab.watched = on;
    tab.last = null;
    if (tab.ready) await this.#cast(tab, on);
  }

  #cast(tab, on) {
    return on
      ? this.#send(tab, 'Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 64, maxHeight: 64 })
      : this.#send(tab, 'Page.stopScreencast').catch(() => {});
  }

  /** Eine Eingabe von Florian. Damit übernimmt er automatisch. Der Inhalt wird nirgends gespeichert. */
  async input(chatId, { kind, x, y, dy, text, key, view }) {
    const tab = await this.#tab(chatId);
    if (kind === 'refuse') return tab.handoff?.done('refused');
    if (kind === 'release') return tab.handoff ? tab.handoff.done('done') : this.release(chatId);
    if (tab.by !== 'mensch') {
      tab.by = 'mensch';
      this.changed();
    }
    this.#touch(tab);
    clearTimeout(tab.human);
    // Eine Bitte um Hilfe endet nur mit „Fertig“, alles andere nach einer Weile von selbst.
    if (!tab.handoff) tab.human = setTimeout(() => this.release(chatId), BROWSER.humanMs);
    const { width, height } = VIEWS[tab.view];
    const at = { x: Math.max(0, Math.min(width, Number(x) || 0)), y: Math.max(0, Math.min(height, Number(y) || 0)) };
    if (kind === 'dialog') await tab.answer?.(text === 'ja');
    else if (kind === 'tap') await this.#click(tab, at.x, at.y);
    else if (kind === 'scroll') await this.#send(tab, 'Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: 0, deltaY: Math.max(-3000, Math.min(3000, Number(dy) || 0)) });
    else if (kind === 'text' && typeof text === 'string') await this.#send(tab, 'Input.insertText', { text: text.slice(0, 5_000) });
    else if (kind === 'key' && KEYS[key]) await this.#key(tab, key);
    else if (kind === 'back') await this.#back(tab);
    else if (kind === 'view' && VIEWS[view]) await this.#resize(tab, view);
    else if (kind === 'open') await this.#go(tab, addressFrom(text));
    // Für die App: Passwortfelder verdeckt eintippen lassen.
    if (kind === 'tap') {
      await sleep(150);
      const field = await this.#eval(tab, () => { const e = document.activeElement; return e?.type === 'password' ? 'passwort' : e?.matches?.('input,textarea,select,[contenteditable=""],[contenteditable=true]') ? 'text' : ''; }).catch(() => '');
      return { field };
    }
    return undefined;
  }

  /** Die KIs dürfen wieder. */
  release(chatId) {
    const tab = this.tabs.get(chatId);
    if (!tab || tab.by !== 'mensch') return;
    clearTimeout(tab.human);
    tab.by = 'ki';
    for (const go of tab.released.splice(0)) go();
    this.changed();
  }

  // ---------------------------------------------------------------- Bedienung

  #send(tab, method, params, ms) {
    if (!this.cdp) return Promise.reject(new Error('Der Browser wurde geschlossen.'));
    return this.cdp.send(method, params, tab.sessionId, ms);
  }

  async #go(tab, url) {
    tab.loading = true;
    const { errorText } = await this.#send(tab, 'Page.navigate', { url }, 45_000);
    if (errorText && errorText !== 'net::ERR_ABORTED') {
      tab.loading = false;
      throw new Error(`Die Seite lässt sich nicht öffnen (${errorText}).`);
    }
    await this.#settle(tab);
  }

  async #back(tab) {
    const { currentIndex, entries } = await this.#send(tab, 'Page.getNavigationHistory');
    if (currentIndex > 1) await this.#send(tab, 'Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id });
    await this.#settle(tab);
  }

  async #resize(tab, view) {
    tab.view = view;
    await this.#send(tab, 'Emulation.setDeviceMetricsOverride', VIEWS[view]);
    if (tab.watched) {
      await this.#cast(tab, false);
      await this.#cast(tab, true);
    }
    this.changed();
  }

  async #click(tab, x, y) {
    const mouse = (type, more) => this.#send(tab, 'Input.dispatchMouseEvent', { type, x, y, ...more });
    await mouse('mouseMoved');
    await mouse('mousePressed', { button: 'left', clickCount: 1 });
    // Öffnet der Klick eine Rückfrage, antwortet Chrome erst nach ihrer Beantwortung.
    await Promise.race([mouse('mouseReleased', { button: 'left', clickCount: 1 }), sleep(1500)]);
  }

  async #key(tab, key) {
    const [windowsVirtualKeyCode, text] = KEYS[key] || [];
    if (!windowsVirtualKeyCode) throw new Error(`Diese Taste gibt es nicht. Möglich: ${KEY_NAMES.join(', ')}`);
    const event = { key, code: key, windowsVirtualKeyCode };
    await Promise.race([this.#send(tab, 'Input.dispatchKeyEvent', { type: 'keyDown', ...event, ...(text ? { text } : {}) }), sleep(1500)]);
    await Promise.race([this.#send(tab, 'Input.dispatchKeyEvent', { type: 'keyUp', ...event }), sleep(1500)]);
  }

  /** Wartet, bis die Seite nach einer Aktion zur Ruhe kommt, höchstens etwa 10 Sekunden. */
  async #settle(tab) {
    await sleep(350);
    for (let i = 0; i < 40 && tab.loading; i++) await sleep(250);
    await sleep(150);
  }

  /** Führt eine Funktion in einer abgeschotteten Umgebung aus: Die Seite kann sie weder sehen noch verändern. */
  async #eval(tab, fn, arg) {
    const { executionContextId } = await this.#send(tab, 'Page.createIsolatedWorld', { frameId: tab.targetId, worldName: 'trio' });
    const { result, exceptionDetails } = await this.#send(tab, 'Runtime.evaluate', { expression: `(${fn})(${JSON.stringify(arg ?? null)})`, contextId: executionContextId, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(`Die Seite ließ sich nicht lesen (${exceptionDetails.exception?.description?.split('\n')[0] || exceptionDetails.text}).`);
    return result.value;
  }

  async #look(tab, part = 1) {
    const page = await this.#eval(tab, readPage);
    tab.title = page.title;
    this.changed();
    for (const link of page.links) {
      const clean = cleanUrl(link);
      if (clean && tab.links.size < 5_000) tab.links.add(clean);
    }
    const parts = Math.max(1, Math.ceil(page.text.length / BROWSER.textChars));
    const n = Math.min(parts, Math.max(1, part));
    return { url: tab.url, title: page.title, text: page.text.slice((n - 1) * BROWSER.textChars, n * BROWSER.textChars), part: n, parts, notes: tab.notes.splice(0) };
  }

  /** Stand diese Adresse schon als Link auf einer besuchten Seite dieses Tabs? */
  knows(chatId, url) {
    return this.tabs.get(chatId)?.links.has(url) || false;
  }
}

/** Was Florian in die Adresszeile tippt: Adresse oder Suche. */
export function addressFrom(text) {
  const value = String(text || '').trim();
  const direct = cleanUrl(/^https?:\/\//i.test(value) ? value.replace(/^http:/i, 'https:') : `https://${value}`);
  if (direct && !/\s/.test(value)) return direct;
  if (!value) throw new Error('Die Adresse fehlt.');
  return searchUrl(value);
}
export const searchUrl = (words) => `https://duckduckgo.com/html/?q=${encodeURIComponent(words.slice(0, 300))}`;

// ------------------------------------------------------------------ Läuft in der Seite
// Diese Funktionen werden als Text in den Browser geschickt und dürfen nichts von außen benutzen.

/** Alles bleibt in einem Tab. */
function stayInTab() {
  window.open = (url) => {
    if (url) location.href = url;
    return null;
  };
  addEventListener('click', (e) => {
    const link = e.composedPath().find((n) => n.tagName === 'A' || n.tagName === 'FORM');
    if (link?.target) link.target = '_self';
  }, true);
}

/** Text der Seite, bedienbare Elemente darin als [Nummer Art: Beschriftung]. */
function readPage() {
  const trio = (globalThis.trio ||= { next: 1, refs: new Map(), numbers: new WeakMap() });
  const links = [];
  let text = '';
  const clean = (value, max = 120) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const newline = () => { if (text && !text.endsWith('\n')) text += '\n'; };
  const TAKES = 'a[href],button,input,select,textarea,summary,[contenteditable=""],[contenteditable=true],[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=option],[role=combobox],[role=textbox],[onclick]';
  const label = (el) => clean(el.getAttribute('aria-label') || [...(el.labels?.[0]?.childNodes || [])].filter((n) => !n.contains(el)).map((n) => n.textContent).join(' ').trim() || (el.matches('input[type=submit],input[type=button],input[type=reset]') ? el.value : '') || (el.matches('input,select,textarea') ? '' : el.innerText) || el.placeholder || el.title || el.querySelector?.('img[alt]')?.alt || el.name);
  function mark(el) {
    const box = el.getBoundingClientRect();
    if (!box.width || !box.height) return;
    let n = trio.numbers.get(el);
    if (!n) {
      n = trio.next++;
      trio.numbers.set(el, n);
      trio.refs.set(n, el);
    }
    const name = label(el);
    const role = el.getAttribute('role');
    let say;
    if (el.matches('a[href]')) {
      if (/^https:/.test(el.href)) links.push(el.href);
      say = `Link: ${name || clean(el.getAttribute('href'), 60)}`;
    } else if (el.matches('input[type=password]')) say = `Passwortfeld: ${name}${el.value ? ' (ausgefüllt)' : ''}`;
    else if (el.matches('input[type=checkbox],input[type=radio],[role=checkbox],[role=radio],[role=switch]')) say = `${el.checked || el.getAttribute('aria-checked') === 'true' ? '☑' : '☐'} ${name}`;
    else if (el.matches('select')) say = `Auswahl ${name}: ${clean(el.selectedOptions[0]?.text)} (von: ${clean([...el.options].map((o) => o.text).join(' | '), 300)})`;
    else if (el.matches('input[type=submit],input[type=button],input[type=reset],input[type=image],button,summary') || (role && !['textbox', 'combobox', 'link'].includes(role)) || (!el.matches('input,textarea') && !el.isContentEditable && role !== 'textbox' && role !== 'combobox')) say = `${role === 'link' ? 'Link' : 'Knopf'}: ${name || '(ohne Text)'}`;
    else if (el.type === 'file') say = `Datei auswählen: ${name}`;
    else say = `Feld ${name}: ${el.value ? `„${clean(el.value, 200)}“` : el.isContentEditable && el.innerText.trim() ? `„${clean(el.innerText, 200)}“` : '(leer)'}`;
    text += ` [${n} ${say}${el.disabled ? ', gesperrt' : ''}] `;
  }
  function walk(node) {
    if (text.length > 120_000) return;
    if (node.nodeType === 3) {
      const value = node.nodeValue.replace(/\s+/g, ' ');
      if (value.trim()) text += value;
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.nodeType === 1) {
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|HEAD)$/i.test(node.tagName) || node.getAttribute('aria-hidden') === 'true') return;
      const style = getComputedStyle(node);
      if (style.display === 'none') return;
      if (node.matches(TAKES) && node.type !== 'hidden') {
        if (style.visibility !== 'hidden') mark(node);
        return;
      }
      if (style.visibility === 'hidden' && !node.children.length) return;
      if (node.tagName === 'IFRAME') {
        const box = node.getBoundingClientRect();
        if (box.width > 40 && box.height > 40) text += ` (eingebetteter Bereich${node.title ? ` „${clean(node.title, 60)}“` : ''}: nur mit browser_look als Bild sichtbar) `;
        return;
      }
      if (node.tagName === 'IMG') {
        if (node.alt) text += ` (Bild: ${clean(node.alt, 80)}) `;
        return;
      }
      const block = !/^(inline|contents)/.test(style.display);
      if (block) newline();
      if (/^H[1-6]$/.test(node.tagName)) text += '#'.repeat(Number(node.tagName[1])) + ' ';
      if (node.tagName === 'LI') text += '- ';
      for (const child of (node.shadowRoot || node).childNodes) walk(child);
      if (node.tagName === 'TD' || node.tagName === 'TH') text += ' | ';
      if (block) newline();
      return;
    }
    for (const child of node.childNodes) walk(child);
  }
  if (document.body) walk(document.body);
  return { title: document.title.slice(0, 200), text: text.replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim(), links };
}

/** Ein Element nach Nummer oder Punkt: Beschriftung, Mitte, und was ein Klick oder Absenden auslöst. */
function describe({ ref, x, y, action }) {
  let el = null;
  if (ref) el = globalThis.trio?.refs.get(ref);
  else if (action === 'press') el = document.activeElement;
  else el = document.elementFromPoint(x, y);
  if (!el?.isConnected) return { missing: true };
  if (ref) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const box = el.getBoundingClientRect();
  const acting = el.closest('a[href],button,input,select,textarea,summary,[role],[onclick]') || el;
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const name = (e) => clean(e?.getAttribute('aria-label') || (e?.matches('input[type=submit],input[type=button]') ? e.value : '') || e?.innerText || e?.title);
  const form = acting.form || acting.closest('form');
  const submits = form && (acting.matches('button:not([type]),button[type=submit],input[type=submit],input[type=image]') || !acting.matches('button,a[href],select,input[type=checkbox],input[type=radio],input[type=button]'));
  const fields = form ? [...form.elements] : [];
  const button = form?.querySelector('button:not([type]),button[type=submit],input[type=submit]');
  const card = (e) => /^cc-/.test(e.autocomplete) || /card.?number|kartennummer|cvc|cvv|iban/i.test(`${e.name} ${e.id} ${e.placeholder}`);
  return {
    label: name(acting) || clean(acting.placeholder || acting.name),
    link: acting.matches('a[href]'),
    frame: el.tagName === 'IFRAME' ? clean(el.src || el.title) : '',
    editable: el.matches('input:not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=file]),textarea') || el.isContentEditable,
    secret: el.type === 'password' || card(el),
    submits: Boolean(submits),
    submitLabel: name(button),
    search: Boolean(form && !form.querySelector('textarea,input[type=password],input[type=email],input[type=tel]') && (form.getAttribute('role') === 'search' || form.querySelector('input[type=search],[role=searchbox]') || form.getAttribute('method')?.toLowerCase() === 'get' || fields.some((e) => /^(q|query|search|suche)$/i.test(e.name)))),
    filled: fields.some((e) => e.matches('textarea,input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button])') && e.value),
    payment: fields.some(card),
    x: ref ? box.left + box.width / 2 : x,
    y: ref ? box.top + box.height / 2 : y,
  };
}

function focus(ref) {
  const el = globalThis.trio.refs.get(ref);
  el.focus();
  if (el.select) el.select();
  else getSelection().selectAllChildren(el);
}

/** Wählt eine Option. Gibt es sie nicht, kommen die möglichen zurück. */
function choose({ ref, text }) {
  const el = globalThis.trio.refs.get(ref);
  const wanted = text.trim().toLowerCase();
  const options = [...(el.options || [])];
  const hit = options.find((o) => o.text.trim().toLowerCase() === wanted) || options.find((o) => wanted && o.text.toLowerCase().includes(wanted));
  if (!hit) return options.map((o) => o.text.trim()).join(' | ') || 'keine (das ist keine Auswahlliste)';
  el.value = hit.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return '';
}
