// Klickt die Oberfläche auf Handygröße durch und macht Screenshots (dunkel und hell).
// Aufruf: node test/ui.mjs <url> <ausgabe-ordner>
import { chromium } from '/opt/npm-tools/node_modules/playwright/index.mjs';

const [, , url = 'http://localhost:8787/', out = '/tmp'] = process.argv;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, colorScheme: 'dark' });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
// Die kleine HTML-Vorschau blockiert Skripte und fremde Server mit Absicht.
const wanted = /Blocked script execution in '[^']*\?klein'|fremd\.example\.org.*Content Security Policy/s;
page.on('console', (m) => { if (m.type() === 'error' && !wanted.test(m.text())) errors.push(m.text()); });
const idle = () => page.waitForFunction(() => document.getElementById('sendBtn').dataset.mode === 'send' && !document.querySelector('.cursor, .bubble.typing'), null, { timeout: 30000 });

await page.goto(url);
await page.waitForSelector('#loginForm:not([hidden])');
await page.screenshot({ path: `${out}/1_einrichten.png` });

await page.fill('#password', 'sterne-und-mond');
await page.click('#loginBtn');
await page.waitForSelector('#settingsSheet:not([hidden])');
for (const [name, value] of [['anthropic', 'sk-ant-test-1111'], ['openai', 'sk-test-2222'], ['xai', 'xai-test-3333']]) {
  await page.fill(`[data-cred-input="${name}"]`, value);
  await page.click(`[data-cred-save="${name}"]`);
  await page.waitForFunction((n) => document.querySelector(`[data-cred-save="${n}"]`)?.closest('.card')?.querySelector('.pill.ok'), name);
}
const tab = (key) => page.click(`[data-settings-tab="${key}"]`);
await tab('projekt');
await page.fill('[data-key="userName"]', 'Florian');
await page.locator('[data-key="userName"]').blur();
await page.waitForTimeout(300);
await page.fill('#memoryText', 'Florian testet nur am iPhone');
await page.click('#memoryAdd');
await page.waitForSelector('.mem');
await page.screenshot({ path: `${out}/2a_projekt.png` });
await tab('team');
// Venice als viertes Mitglied: Key, einschalten, Modell aus der Liste → Name im Chat
await page.fill('[data-cred-input="venice"]', 'venice-test-4444');
await page.click('[data-cred-save="venice"]');
await page.waitForFunction(() => document.querySelector('[data-cred-save="venice"]')?.closest('.card')?.querySelector('.pill.ok'));
await page.check('[data-agent="venice"][data-field="enabled"]');
await page.waitForSelector('select[data-agent="venice"][data-field="model"]', { timeout: 10000 });
await page.selectOption('select[data-agent="venice"][data-field="model"]', 'qwen3-235b');
await page.waitForFunction(() => document.getElementById('subtitle').textContent.includes('Qwen 3 235B'));
// Zweites Venice-Modell in denselben Chat
await page.click('[data-add-venice]');
await page.waitForSelector('select[data-agent="venice2"][data-field="model"]', { timeout: 10000 });
await page.waitForFunction(() => document.querySelectorAll('#chips .chip').length === 6);
await page.locator('select[data-agent="venice2"][data-field="model"]').scrollIntoViewIfNeeded();
await page.screenshot({ path: `${out}/2b_venice.png` });
console.log('Venice-Plätze:', await page.evaluate(() => [...document.querySelectorAll('#chips .chip')].map((c) => c.textContent).join(' ')));
await page.click('[data-remove-venice="venice2"]');
await page.waitForFunction(() => document.querySelectorAll('#chips .chip').length === 5);

// Rechte und Vorschau „Was sieht die KI?“
if (!(await page.isChecked('[data-agent="claude"][data-field="canWrite"]')) || (await page.isChecked('[data-agent="grok"][data-field="canWrite"]'))) throw new Error('Schreibrechte falsch vorbelegt');
await page.fill('[data-agent="grok"][data-field="role"]', 'x'.repeat(4001));
if (!(await page.locator('[data-agent="grok"][data-field="role"] + [data-count]').textContent()).includes('zu lang')) throw new Error('Kein Hinweis bei zu langer Rolle');
await page.fill('[data-agent="grok"][data-field="role"]', 'Zweite Meinung: findet Schwachstellen.');
await page.locator('[data-agent="grok"][data-field="role"]').blur();
await page.waitForTimeout(300);
await page.locator('[data-preview="claude"]').scrollIntoViewIfNeeded();
await page.screenshot({ path: `${out}/2c_rechte.png` });
await page.click('[data-preview="claude"]');
await page.waitForSelector('#contextSheet:not([hidden])');
await page.waitForTimeout(500);
await page.screenshot({ path: `${out}/2d_vorschau.png` });
await page.click('#contextSheet [data-close]');

// Freigabe-Politik: Aufgaben sollen hier einmal nachfragen
await tab('ablauf');
await page.click('[data-agent-more="freigaben"] summary');
await page.selectOption('[data-approval="tasks"]', 'ask');
await page.waitForTimeout(300);
await page.locator('[data-approval="tasks"]').scrollIntoViewIfNeeded();
await page.screenshot({ path: `${out}/2_einstellungen.png` });
await page.click('#settingsSheet [data-close]');
await page.screenshot({ path: `${out}/3_leer.png` });

// @-Leiste und @-Vorschläge
await page.click('#chips >> text=@Grok');
const afterChip = await page.inputValue('#input');
if (afterChip !== '@Grok ') throw new Error('@-Leiste: ' + afterChip);
await page.fill('#input', '');
await page.click('#input');
await page.keyboard.type('@Cl');
await page.waitForSelector('#mentionBox:not([hidden])');
await page.screenshot({ path: `${out}/4_vorschlaege.png` });
await page.keyboard.press('Enter');
await page.keyboard.type('bau einen Sternen-Button für den Nachthimmel');
await page.keyboard.press('Enter');
await page.waitForSelector('#approvals .approval', { timeout: 15000 });
await page.screenshot({ path: `${out}/5_freigabe.png` });
await page.click('#approvals [data-allow="1"]');
await page.waitForTimeout(900);
await page.screenshot({ path: `${out}/5_claude_schreibt.png` });
await idle();
await page.waitForTimeout(300);
await page.screenshot({ path: `${out}/6_gruppenchat.png` });

// Gedrückt halten → Antworten
const bubble = page.locator('.row.ai[data-id] .bubble').nth(1);
const box = await bubble.boundingBox();
await page.mouse.move(box.x + 40, box.y + 20);
await page.mouse.down();
await page.waitForTimeout(650);
await page.mouse.up();
await page.waitForSelector('#actionSheet:not([hidden])');
await page.screenshot({ path: `${out}/7_gedrueckt.png` });
await page.click('[data-action="reply"]');
await page.waitForSelector('#replyBar:not([hidden])');
await page.keyboard.type('Bitte mit Mond, aber ohne Glitzer.');
await page.screenshot({ path: `${out}/8_antworten.png` });
await page.keyboard.press('Enter');
await page.waitForTimeout(600);
await idle();
await page.waitForTimeout(300);
await page.screenshot({ path: `${out}/9_nach_antwort.png` });

// Anhänge: Bild und Textdatei hochladen und an Claude schicken
const { readFileSync } = await import('node:fs');
await page.setInputFiles('#filePicker', [
  { name: 'eule.png', mimeType: 'image/png', buffer: readFileSync(new URL('../src/assets/icon-512.png', import.meta.url)) },
  { name: 'notizen.txt', mimeType: 'text/plain', buffer: Buffer.from('Mond, Sterne, Laterne') },
]);
await page.waitForFunction(() => document.querySelectorAll('#pending .pend').length === 2 && !document.querySelector('#pending .pbar'), null, { timeout: 15000 });
await page.click('#input');
await page.keyboard.type('@Claude schau dir die Eule an');
await page.screenshot({ path: `${out}/9b_anhang_bereit.png` });
await page.keyboard.press('Enter');
await page.waitForTimeout(600);
await idle();
await page.waitForTimeout(500);
await page.screenshot({ path: `${out}/9c_anhang_gesendet.png` });

await page.emulateMedia({ colorScheme: 'light' });
await page.waitForTimeout(200);
await page.screenshot({ path: `${out}/10_hell.png` });
await page.emulateMedia({ colorScheme: 'dark' });

await page.click('#openTasks');
await page.waitForTimeout(300);
await page.screenshot({ path: `${out}/11_aufgaben.png` });
await page.click('#tasksSheet [data-close]');

// Mehrere Chats: + → nur Grok, schreiben, zurück, Claude rauswerfen
await page.click('#tabs [data-chat-new]');
await page.waitForSelector('#chatSheet:not([hidden])');
await page.fill('#chatName', 'Grok solo');
for (const id of ['chatgpt', 'venice', 'claude']) await page.uncheck(`#chatMembers [data-member="${id}"]`);
await page.screenshot({ path: `${out}/12_neuer_chat.png` });
if ((await page.inputValue('#chatProject')) !== '') throw new Error('Neuer Chat ist nicht frei');
await page.click('#chatSave');
await page.waitForFunction(() => document.querySelector('#tabs .tab.active')?.textContent.includes('Grok solo'));
const soloChips = await page.evaluate(() => [...document.querySelectorAll('#chips .chip')].map((c) => c.textContent));
await page.fill('#input', 'Nur du und ich?');
await page.keyboard.press('Enter');
await idle();
await page.screenshot({ path: `${out}/13_grok_chat.png` });
await page.click('#tabs .tab:first-child');
await page.waitForFunction(() => document.getElementById('chatName2').textContent === 'Trio');
await page.click('#chatTitle');
await page.waitForSelector('#chatSheet:not([hidden])');
await page.uncheck('#chatMembers [data-member="claude"]');
await page.click('#chatSave');
await page.waitForFunction(() => [...document.querySelectorAll('.event')].some((e) => e.textContent.includes('Claude ist nicht mehr')));
await page.screenshot({ path: `${out}/14_rausgeworfen.png` });
console.log('Grok-Chat @-Leiste:', soloChips.join(' '));

// Freien Chat mit einem neuen Projekt verbinden, in den Einstellungen ansehen
await page.click('#chatTitle');
await page.waitForSelector('#chatSheet:not([hidden])');
await page.selectOption('#chatProject', 'neu');
await page.fill('#newProjectName', 'Mondkarte');
await page.fill('#newProjectText', 'Eine Mondkarte für Kinder');
await page.fill('#newProjectRepo', 'florian/mond');
await page.waitForTimeout(300);
await page.locator('#chatProject').scrollIntoViewIfNeeded();
await page.screenshot({ path: `${out}/15_projekt_waehlen.png` });
await page.click('#chatSave');
await page.waitForFunction(() => document.getElementById('subtitle').textContent.includes('📁 Mondkarte'));
await page.click('#openSettings');
await tab('projekt');
await page.click('[data-agent-more="projekt-1"] summary');
await page.locator('[data-agent-more="projekt-1"]').scrollIntoViewIfNeeded();
await page.waitForTimeout(400);
await page.screenshot({ path: `${out}/16_projekte.png` });
await page.click('#settingsSheet [data-close]');

// Zugangskarten und Auftrag (der Testserver stellt sie auf dem Nachbar-Port her)
const showNow = (what) => fetch(url.replace(/:(\d+)\//, (_, port) => `:${Number(port) + 1}/?zeig=${what}`));
await showNow('auftrag');
await showNow('zugang');
await page.waitForSelector('#approvals [data-accept]');
await page.waitForSelector('#jobBar:not([hidden])');
await page.screenshot({ path: `${out}/17_zugang.png` });
const href = await page.getAttribute('#approvals [data-accept]', 'href');
if (!/\/connect\/start\?s=[0-9a-f]{48}$/.test(href)) throw new Error('Link der Karte: ' + href);
// In der iPhone-App: Anmeldefenster statt neuer Seite, Schließen stört nichts
await page.evaluate(() => { window.posted = []; window.TRIO_NATIVE = { features: ['oauth'], post: (m) => window.posted.push(m) }; });
await page.click('#approvals [data-accept]');
const posted = await page.evaluate(() => window.posted.find((m) => m.type === 'oauth'));
if (posted?.url !== `${href}&app=1`) throw new Error('App-Fenster: ' + JSON.stringify(posted));
await page.evaluate(() => { window.dispatchEvent(new CustomEvent('trio:oauth', { detail: { error: 'Anmeldung abgebrochen.' } })); delete window.TRIO_NATIVE; });
if (!(await page.locator('#approvals [data-accept]').count())) throw new Error('Karte nach Schließen des Fensters weg');
await page.click('#approvals [data-refuse]');
await page.waitForFunction(() => !document.querySelector('#approvals .approval'));
await showNow('fremd');
await showNow('verbunden');
await page.click('#openSettings');
await tab('projekt');
await page.locator('#connectService').scrollIntoViewIfNeeded();
await page.waitForTimeout(300);
await page.screenshot({ path: `${out}/18_verbindungen.png` });
await page.selectOption('#connectService', 'github');
await page.click('#connectAdd');
await page.waitForFunction(() => document.querySelectorAll('#settingsBody [data-accept]').length === 2);
const start = await (await fetch(await page.locator('#settingsBody [data-accept]').nth(1).getAttribute('href'))).text();
await tab('ablauf');
await page.waitForTimeout(200);
await page.screenshot({ path: `${out}/19_ablauf.png` });
await page.locator('[data-approval="live"]').scrollIntoViewIfNeeded();
await page.screenshot({ path: `${out}/20_freigaben.png` });
await page.click('#settingsSheet [data-close]');
page.once('dialog', (d) => d.accept());
await page.click('#jobStop');
await page.waitForSelector('#jobBar', { state: 'hidden' });
// Gemeinsames Browserfenster mit echtem Chromium dahinter
await page.click('#quickBtn');
if (await page.locator('[data-browser]').count()) {
  await page.click('[data-browser]');
  await page.waitForFunction(() => document.getElementById('browserState').textContent.startsWith('Bereit'));
  await page.screenshot({ path: `${out}/22_browser_leer.png` });
  await page.click('#browserSheet [data-close]');
  await showNow('hilfe');
  await page.waitForSelector('[data-handoff]', { timeout: 15000 });
  await page.screenshot({ path: `${out}/23_browser_karte.png` });
  await page.click('[data-handoff]');
  await page.waitForSelector('#browserView:not([hidden])');
  await page.waitForTimeout(600);
  const tapAt = async (x, y) => { const b = await page.locator('#browserView').boundingBox(); const k = b.width / 390; await page.mouse.click(b.x + x * k, b.y + y * k); };
  await tapAt(190, 240); // E-Mail
  await page.waitForFunction(() => document.getElementById('browserText').placeholder === 'Hier schreiben');
  await page.fill('#browserText', 'Florian');
  await page.click('#browserType');
  await tapAt(190, 298); // Passwort
  await page.waitForFunction(() => document.getElementById('browserText').type === 'password');
  await page.fill('#browserText', 'geheim');
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${out}/24_browser_steuern.png` });
  await page.click('#browserType');
  await tapAt(190, 356); // Anmelden
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${out}/25_browser_angemeldet.png` });
  await page.click('#browserRelease');
  await page.waitForFunction(() => document.getElementById('browserRelease').hidden);
  await page.click('#browserSheet [data-close]');
  await page.waitForSelector('#browserBar:not([hidden])');
  await page.screenshot({ path: `${out}/26_browser_leiste.png` });
}
// HTML im Chat: kleine Vorschau ohne Skripte, große zum Ausprobieren, Code, Desktop-Breite
for (const host of ['https://example.com/**', 'https://fremd.example.org/**']) await page.context().route(host, (route) => route.fulfill({ contentType: 'text/html', body: 'ok' }));
const loads = [];
page.on('request', (r) => { if (/\/files\/|\/vorschau\/|fremd\.example/.test(r.url())) loads.push(r.url().replace(/^https?:\/\/[^/]+/, '')); });
const failed = [];
page.on('requestfailed', (r) => failed.push([r.url(), r.failure()?.errorText]));
await showNow('html');
await page.waitForSelector('.htmlcard');
await page.waitForTimeout(600);
await page.screenshot({ path: `${out}/28_html_karte.png` });
const small = loads.filter((u) => u.includes('klein')).length;
if (small !== 1) throw new Error('Kleine Vorschau geladen: ' + small);
if (loads.some((u) => u.includes('app.js')) || !failed.some(([u, why]) => u.includes('bild.png') && why === 'csp')) throw new Error('Kleine Vorschau lädt zu viel: ' + JSON.stringify([loads, failed]));
if (!loads.some((u) => u.includes('style.css'))) throw new Error('style.css fehlt in der kleinen Vorschau');
// Neue Nachrichten laden die Vorschau nicht noch einmal
await page.fill('#input', '@Grok schön?');
await page.keyboard.press('Enter');
await page.waitForTimeout(300);
await idle();
if (loads.filter((u) => u.includes('klein')).length !== 1) throw new Error('Vorschau lädt bei jeder Änderung neu');
await page.click('.htmlcard');
const frame = await page.waitForSelector('#previewStage iframe').then((f) => f.contentFrame());
await frame.waitForSelector('body[data-bereit]');
await frame.click('button');
await frame.click('button');
const inside = await frame.evaluate(() => ({ text: document.querySelector('#n').textContent, access: document.body.dataset.zugriff, mode: document.title, padding: getComputedStyle(document.body).paddingTop }));
if (inside.text !== '2 Sterne' || inside.access !== 'nein' || inside.mode !== 'CSS1Compat' || inside.padding !== '22px') throw new Error('Vorschau: ' + JSON.stringify(inside));
await page.screenshot({ path: `${out}/29_html_vorschau.png` });
const [popup] = await Promise.all([page.waitForEvent('popup'), frame.click('a')]);
await popup.waitForURL('https://example.com/');
if (!(await frame.evaluate(() => document.querySelector('#n')))) throw new Error('Link: ' + popup.url());
await popup.close();
await page.click('#previewWide');
await page.waitForTimeout(200);
if ((await frame.evaluate(() => innerWidth)) !== 1100) throw new Error('Desktop-Breite fehlt');
await page.screenshot({ path: `${out}/30_html_desktop.png` });
await page.click('[data-pv="code"]');
if (!(await page.locator('#previewStage pre').textContent()).startsWith('<!doctype html>')) throw new Error('Code fehlt');
await page.screenshot({ path: `${out}/31_html_code.png` });
await page.click('#previewSheet [data-close]');
if (await page.locator('#previewStage iframe').count()) throw new Error('Vorschau läuft nach dem Schließen weiter');
await page.click('[data-preview-code]');
const code = await page.waitForSelector('#previewStage iframe').then((f) => f.contentFrame());
await code.waitForFunction(() => document.querySelector('h1')?.textContent === 'Nur Code läuft');
await page.click('#previewSheet [data-close]');

// iPhone-Simulator: Start, Vorbereitung, Bild, selbst tippen und schreiben, zurückgeben, beenden
await page.evaluate(() => { const set = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src').set; Object.defineProperty(document.getElementById('appView'), 'src', { set(v) { set.call(this, v.replace('image/jpeg', 'image/svg+xml')); } }); });
await page.click('#quickBtn');
await page.click('[data-app]');
await page.screenshot({ path: `${out}/32_app_start.png` });
if ((await page.locator('#appSource option').textContent()) !== 'Neueste aus florian/mond') throw new Error('Auswahl der App fehlt');
await showNow('app');
await page.waitForFunction(() => document.getElementById('appEmpty').textContent.startsWith('startet die App'));
await page.waitForSelector('#appView:not([hidden])');
await page.waitForTimeout(300);
await page.screenshot({ path: `${out}/33_app_laeuft.png` });
const before = await page.getAttribute('#appView', 'src');
const shot = await page.locator('#appView').boundingBox();
await page.mouse.click(shot.x + shot.width / 2, shot.y + shot.height * 0.47);
await page.waitForFunction((old) => document.getElementById('appView').getAttribute('src') !== old, before);
await page.waitForFunction(() => document.getElementById('appState').textContent.startsWith('Du steuerst'));
await page.fill('#appText', 'Lumi');
await page.click('#appType');
await page.waitForTimeout(400);
await page.screenshot({ path: `${out}/34_app_steuern.png` });
await page.click('#appRelease');
await page.waitForFunction(() => document.getElementById('appRelease').hidden);
await page.click('#appSheet [data-close]');
await page.waitForSelector('#appBar:not([hidden])');
await page.screenshot({ path: `${out}/35_app_leiste.png` });
await page.click('#appBar');
page.once('dialog', (d) => d.accept());
await page.click('#appStop');
await page.waitForSelector('#appStart:not([hidden])');
await page.click('#appSheet [data-close]');

await showNow('routine');
await page.click('#openSettings');
await tab('ablauf');
await page.locator('#rightsLevel').scrollIntoViewIfNeeded();
await page.waitForTimeout(300);
await page.screenshot({ path: `${out}/27_rechte.png` });
await page.click('#settingsSheet [data-close]');
const side = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
await side.setContent(start);
await side.screenshot({ path: `${out}/21_github_seite.png` });
await side.close();

const info = await page.evaluate(() => ({
  tabs: [...document.querySelectorAll('#tabs .tab')].map((t) => t.textContent),
  ai: [...document.querySelectorAll('.row.ai .name')].map((e) => e.textContent),
  quotes: document.querySelectorAll('.bubble .quote').length,
  images: document.querySelectorAll('.bubble img.media').length,
  cards: [...document.querySelectorAll('.bubble .filecard b')].map((b) => b.textContent),
  events: [...document.querySelectorAll('.event')].map((e) => e.textContent),
  subtitle: document.getElementById('subtitle').textContent,
  chips: [...document.querySelectorAll('#chips .chip')].map((c) => c.textContent),
}));
console.log(JSON.stringify(info, null, 1));
await page.reload();
await page.waitForSelector('#chat:not([hidden])');
console.log('Zeilen nach Neuladen:', await page.evaluate(() => document.querySelectorAll('.row').length));
console.log('Fehler:', errors.length ? errors : 'keine');
await browser.close();
