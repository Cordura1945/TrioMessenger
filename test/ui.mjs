// Klickt die Oberfläche auf Handygröße durch und macht Screenshots.
// Aufruf: node test/ui.mjs <url> <ausgabe-ordner>
import { chromium } from 'playwright';

const [, , url = 'http://localhost:8787/', out = '/tmp'] = process.argv;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(url);
await page.waitForSelector('#login:not([hidden])');
await page.screenshot({ path: `${out}/1_einrichten.png` });

await page.fill('#password', 'sterne-und-mond');
await page.click('#loginBtn');
await page.waitForSelector('#settingsSheet:not([hidden])');
await page.screenshot({ path: `${out}/2_einstellungen_leer.png` });

for (const [name, value] of [['anthropic', 'sk-ant-test-1111'], ['openai', 'sk-test-2222'], ['xai', 'xai-test-3333']]) {
  await page.fill(`[data-cred-input="${name}"]`, value);
  await page.click(`[data-cred-save="${name}"]`);
  await page.waitForFunction((n) => document.querySelector(`[data-cred-save="${n}"]`)?.closest('.card')?.textContent.includes('gespeichert'), name);
}
await page.fill('[data-key="userName"]', 'Florian');
await page.locator('[data-key="userName"]').blur();
await page.waitForTimeout(300);
await page.screenshot({ path: `${out}/3_einstellungen_keys.png`, fullPage: false });
await page.click('#settingsSheet [data-close]');

await page.click('.chip >> text=@Claude');
await page.type('#input', 'bau einen Sternen-Button für den Nachthimmel');
await page.waitForTimeout(150);
await page.keyboard.press('Enter');
await page.waitForTimeout(1500);
await page.screenshot({ path: `${out}/4_claude_tippt.png` });
await page.waitForFunction(() => document.querySelectorAll('.row.ai:not(.draft)').length >= 3, null, { timeout: 30000 });
await page.waitForSelector('#stopBtn[hidden]', { state: 'attached', timeout: 30000 });
await page.waitForTimeout(300);
await page.screenshot({ path: `${out}/5_gruppenchat.png` });
await page.evaluate(() => { document.getElementById('list').scrollTop = 0; });
await page.waitForTimeout(200);
await page.screenshot({ path: `${out}/5b_gruppenchat_oben.png` });

await page.click('#openTasks');
await page.waitForTimeout(300);
await page.screenshot({ path: `${out}/6_aufgaben.png` });
await page.click('.status-btn');
await page.waitForTimeout(300);
await page.click('#tasksSheet [data-close]');

const counts = await page.evaluate(() => ({
  ai: [...document.querySelectorAll('.row.ai .name')].map((e) => e.textContent),
  events: [...document.querySelectorAll('.event')].map((e) => e.textContent),
  badge: document.getElementById('taskBadge').textContent,
}));
console.log(JSON.stringify(counts, null, 1));

// Neu laden: Sitzung bleibt, Verlauf ist da
await page.reload();
await page.waitForSelector('#chat:not([hidden])');
const after = await page.evaluate(() => document.querySelectorAll('.row').length);
console.log('Zeilen nach Neuladen:', after);
console.log('Fehler:', errors.length ? errors : 'keine');
await browser.close();
