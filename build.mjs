// Baut src/ui.generated.js (App-Oberfläche) und danach dist/worker.js (ein einziges Modul).
// Aufruf: node build.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));

const html = readFileSync(join(root, 'src/ui/index.html'), 'utf8');
writeFileSync(
  join(root, 'src/ui.generated.js'),
  `// Automatisch erzeugt von build.mjs – nicht von Hand ändern.\n` +
    `export const UI_HTML = ${JSON.stringify(html)};\n`,
);

mkdirSync(join(root, 'dist'), { recursive: true });
execFileSync(
  'bun',
  ['build', 'src/worker.js', '--target=browser', '--format=esm', '--minify-syntax', '--minify-whitespace', '--external', 'cloudflare:workers', '--outfile', 'dist/worker.js'],
  { cwd: root, stdio: 'inherit' },
);
console.log('dist/worker.js gebaut');
