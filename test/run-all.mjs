// Roda todos os testes (*.test.mjs) em processos separados e resume o resultado.
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const dir = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort();
let fail = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, [join(dir, f)], { encoding: 'utf8' });
  const ok = r.status === 0;
  if (!ok) { fail++; console.log(`✗ ${f}\n${(r.stderr || r.stdout).split('\n').filter((l) => l.trim() && !/Warning|trace-warnings/.test(l)).slice(0, 6).join('\n')}`); }
  else console.log(`✓ ${f}`);
}
console.log(`\n${files.length - fail}/${files.length} arquivos de teste passaram`);
process.exit(fail ? 1 : 0);
