// Baut src/ui.generated.js (App-Oberfläche), src/assets.generated.js (Icons) und danach dist/worker.js (ein einziges Modul).
// Aufruf: node build.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));

const html = readFileSync(join(root, 'src/ui/index.html'), 'utf8');
writeFileSync(
  join(root, 'src/ui.generated.js'),
  `// Automatisch erzeugt von build.mjs – nicht von Hand ändern.\n` +
    `export const UI_HTML = ${JSON.stringify(html)};\n`,
);

const assets = {};
for (const name of readdirSync(join(root, 'src/assets')).sort()) {
  assets[name] = readFileSync(join(root, 'src/assets', name)).toString('base64');
}
writeFileSync(
  join(root, 'src/assets.generated.js'),
  `// Automatisch erzeugt von build.mjs aus src/assets/ – nicht von Hand ändern.\n` +
    `export const ASSETS = ${JSON.stringify(assets)};\n`,
);

mkdirSync(join(root, 'dist'), { recursive: true });
execFileSync(
  'bun',
  ['build', 'src/worker.js', '--target=browser', '--format=esm', '--minify-syntax', '--minify-whitespace', '--external', 'cloudflare:workers', '--outfile', 'dist/worker.js'],
  { cwd: root, stdio: 'inherit' },
);
console.log('dist/worker.js gebaut');
