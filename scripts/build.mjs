// scripts/build.mjs — gera dist/Validador-de-Dados-V2.html (arquivo ÚNICO, abre com duplo clique, sem servidor,
// funciona offline: Chart.js, CSS, worker e regras ficam embutidos).
// Uso: npm install && npm run build
import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const r = (...p) => resolve(root, ...p);
const read = (p) => readFileSync(r(p), 'utf8');
const bundle = async (entry) => (await build({ entryPoints: [r(entry)], bundle: true, format: 'iife', write: false, minify: true, target: 'es2022', legalComments: 'none' })).outputFiles[0].text;
// "</script" dentro de um <script> inline encerraria a tag: escapa.
const safe = (s) => s.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');

const [appJs, workerJs] = await Promise.all([bundle('js/app.js'), bundle('js/worker/validation.worker.js')]);

const rules = {};
for (const f of readdirSync(r('rules'))) if (f.endsWith('.json')) rules[f.replace(/\.json$/, '').toUpperCase()] = JSON.parse(read(`rules/${f}`));
const embedded = { comparisonTypes: JSON.parse(read('config/comparisonTypes.json')), entities: JSON.parse(read('config/entities.json')), favoriteFields: JSON.parse(read('config/favoriteFields.json')), rules };


let html = read('index.html');
html = html.replace(/<link rel="stylesheet" href="\.\/css\/styles\.css" \/>/, () => `<style>\n${read('css/styles.css')}\n</style>`);
html = html.replace(/<script type="module" src="\.\/js\/app\.js"><\/script>/, () =>
  `<script>globalThis.__EMBEDDED_CONFIG__=${safe(JSON.stringify(embedded))};globalThis.__WORKER_SOURCE__=${safe(JSON.stringify(workerJs))};</script>\n<script>${safe(appJs)}</script>`);
if (/src="https?:\/\/cdn/.test(html) || html.includes('./js/app.js')) { console.error('✕ sobrou referência externa no HTML final'); process.exit(1); }

mkdirSync(r('dist'), { recursive: true });
writeFileSync(r('dist/Validador-de-Dados-V2.html'), html);
console.log(`✓ dist/Validador-de-Dados-V2.html (${(html.length / 1048576).toFixed(2)} MB)`);
