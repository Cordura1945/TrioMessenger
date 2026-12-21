// Werkzeuge für das App-Labor (siehe applab.js): eine IPA im iPhone-Simulator starten, bedienen, auswerten.
import { LAB_STUB, describeView } from '../applab.js';

const MAX_LOG = 6_000;
/** Bilder kommen in doppelter Punktgröße. */
const IMAGE_SCALE = 2;

export function appTools() {
  return [
    {
      name: 'app_start',
      permission: 'external',
      description:
        'Startet eine selbst gebaute IPA (iPhone-App) im Simulator, damit du sie bedienen und beurteilen kannst. Ohne source: der neueste IPA-Anhang dieses Chats, sonst die neueste IPA aus dem Repository. Dauert meist 5 bis 8 Minuten, du wartest einfach. Danach siehst du den ersten Bildschirm. Apps aus dem App Store gehen nicht.',
      schema: {
        type: 'object',
        properties: {
          source: { type: 'string', enum: ['anhang', 'repository'] },
          name: { type: 'string', description: 'bei anhang: Dateiname, sonst weglassen' },
          repo: { type: 'string', description: 'anderes Repository als besitzer/name; leer = Repository des Projekts' },
          device: { type: 'string', enum: ['iPhone', 'iPad'] },
        },
      },
      async run(args, ctx) {
        ctx.step('startet die App im iPhone-Simulator');
        const { view, app } = await ctx.app.start(args);
        const about = app ? `${app.name} ${app.version} auf ${app.geraet} mit ${app.system}.${app.hinweise.length ? ` ${app.hinweise.join(' ')}` : ''}\n` : '';
        return `${about}${describeView(view)}${picture(ctx)}`;
      },
    },
    {
      name: 'app_act',
      permission: 'external',
      description:
        'Bedient die laufende App: tippen, doppelt, lang (ref oder x/y), schreiben (text; mit ref wird das Feld vorher angetippt, clear leert es), wischen (direction), start (Home-Bildschirm), zurueck (App wieder öffnen), neustart, drehen, warten (seconds). x/y sind Bildpunkte im zuletzt gezeigten Bild. Du bekommst danach den neuen Bildschirm, bei einem Absturz den Bericht.',
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['tippen', 'doppelt', 'lang', 'schreiben', 'wischen', 'start', 'zurueck', 'neustart', 'drehen', 'warten'] },
          ref: { type: 'integer', description: 'Nummer des Elements' },
          x: { type: 'number' },
          y: { type: 'number' },
          text: { type: 'string', description: 'bei schreiben; ein Zeilenumbruch am Ende drückt die Eingabetaste' },
          clear: { type: 'boolean' },
          direction: { type: 'string', enum: ['hoch', 'runter', 'links', 'rechts'], description: 'Richtung des Fingers; „hoch“ zeigt, was weiter unten steht' },
          seconds: { type: 'integer', description: 'so lange nach der Aktion warten, höchstens 30' },
          image: { type: 'boolean', description: 'auch das Bild zeigen' },
        },
        required: ['action'],
      },
      async run(args, ctx) {
        ctx.step({ tippen: 'tippt', doppelt: 'tippt doppelt', lang: 'drückt lange', schreiben: 'schreibt', wischen: 'wischt', start: 'geht zum Home-Bildschirm', zurueck: 'öffnet die App wieder', neustart: 'startet neu', drehen: 'dreht das Gerät', warten: 'wartet' }[args.action] + ' in der App');
        const view = await ctx.app.command(commandFor(args, ctx.app.last().view));
        return describeView(view) + (args.image ? picture(ctx) : '');
      },
    },
    {
      name: 'app_look',
      permission: 'read',
      description: 'Zeigt, was die laufende App gerade anzeigt, auf Wunsch als Bild (Aussehen, Abstände, Lesbarkeit) oder mit den Fehlermeldungen der App (logs). Mit share landet das Bild als Anhang im Chat.',
      schema: { type: 'object', properties: { image: { type: 'boolean' }, logs: { type: 'boolean' }, share: { type: 'boolean' } } },
      async run(args, ctx) {
        ctx.step('sieht sich die App an');
        const view = await ctx.app.command({ aktion: 'ansehen', sekunden: 0.2 });
        let out = describeView(view);
        if (args.logs) out += `\n\nMeldungen der App (neueste unten):\n${ctx.app.last().logs.join('\n').slice(-MAX_LOG) || '(keine)'}`;
        if (args.share) {
          await ctx.attach({ filename: 'app.jpg', mimeType: 'image/jpeg', bytes: imageBytes(ctx) });
          out += '\nDas Bild hängt an deiner Nachricht.';
        }
        return out + (args.image ? picture(ctx) : '');
      },
    },
    {
      name: 'app_stop',
      permission: 'write',
      description: 'Beendet die laufende App. Bitte immer, wenn du fertig bist, sonst läuft der Mac weiter.',
      schema: { type: 'object', properties: {} },
      run: (_args, ctx) => (ctx.app.stop() ? 'Beendet.' : 'Es lief keine App.'),
    },
  ];
}

const imageBytes = (ctx) => Uint8Array.from(atob(ctx.app.last().image || ''), (c) => c.charCodeAt(0));

function picture(ctx) {
  const { image, view } = ctx.app.last();
  if (!image) return '';
  return `\n${ctx.showImage({ name: 'app.jpg', mime: 'image/jpeg', bytes: imageBytes(ctx) })} (${view.size.width * IMAGE_SCALE}×${view.size.height * IMAGE_SCALE} Bildpunkte)`;
}

/** Angaben der KI → Befehl für den Fahrer (Koordinaten in Punkten des Geräts). */
export function commandFor({ action, ref, x, y, text = '', clear, direction, seconds }, view) {
  const size = view?.size || { width: 390, height: 844 };
  const sekunden = seconds ? Math.max(1, Math.min(30, seconds)) : undefined;
  const element = ref ? view?.elements[ref - 1] : null;
  if (ref && !element?.kind) throw new Error('Diese Nummer gibt es nicht. Sieh mit app_look nach.');
  const at = element ? { x: clamp(element.x, size.width), y: clamp(element.y, size.height) } : x !== undefined && y !== undefined ? { x: clamp(x / IMAGE_SCALE, size.width), y: clamp(y / IMAGE_SCALE, size.height) } : null;
  if (['tippen', 'doppelt', 'lang'].includes(action)) {
    if (!at) throw new Error('Wohin? Gib ref oder x und y an.');
    return { aktion: action, ...at, sekunden };
  }
  if (action === 'schreiben') return { aktion: action, text: text.slice(0, 4_000), ...at, ...(clear ? { loeschen: Math.min(400, (element?.value || '').length || 60) } : {}), sekunden };
  if (action === 'wischen') {
    const [dx, dy] = { hoch: [0, -0.32], runter: [0, 0.32], links: [-0.35, 0], rechts: [0.35, 0] }[direction] || [];
    if (dx === undefined) throw new Error('In welche Richtung? hoch, runter, links oder rechts.');
    const from = at || { x: size.width / 2, y: size.height / 2 };
    return { aktion: 'ziehen', ...from, x2: clamp(from.x + dx * size.width, size.width), y2: clamp(from.y + dy * size.height, size.height), sekunden };
  }
  return { aktion: action, sekunden };
}
const clamp = (value, max) => Math.round(Math.max(1, Math.min(max - 1, value)));

/** Fehlt der Ablauf im Repository der App, kann ihn die KI selbst einrichten. */
export const setupHint = (repo) => `Im Repository ${repo} fehlt noch der Ablauf dafür (oder Trio darf ihn nicht starten: dann connect_request, service github). Richte ihn mit repo_propose_change ein: neue Datei .github/workflows/app-labor.yml mit genau diesem Inhalt. Sie muss auf dem Haupt-Branch liegen, danach app_start noch einmal.\n\n${LAB_STUB}`;
