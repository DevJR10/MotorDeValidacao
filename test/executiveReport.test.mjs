import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
if (spawnSync('python3', ['-c', 'import openpyxl']).status !== 0) { console.log('⏭  executiveReport: python3/openpyxl ausente — teste ignorado'); process.exit(0); }
import { runValidation } from '../js/core/validationEngine.js';
import { buildExecutiveReport } from '../js/exporters/executiveReport.js';

const rec = (id, f) => ({ id, fields: { KUNNR: id, ...f } });
// Lê o .xlsx gerado com um leitor independente (openpyxl) — não usa o nosso próprio leitor.
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const PY = `
import sys, json, openpyxl
wb = openpyxl.load_workbook(sys.argv[1], data_only=True)
out = {}
for ws in wb.worksheets:
    out[ws.title] = [["" if c is None else c for c in r] for r in ws.iter_rows(values_only=True)]
print(json.dumps(out))
`;
async function loadBook(blob) {
  const f = join(mkdtempSync(join(tmpdir(), 'exec-')), 'r.xlsx');
  writeFileSync(f, Buffer.from(await blob.arrayBuffer()));
  return JSON.parse(execFileSync('python3', ['-c', PY, f], { maxBuffer: 1 << 28 }).toString());
}
const books = new WeakMap();
async function sheetRows(blob, sheet) {
  if (!books.has(blob)) books.set(blob, await loadBook(blob));
  const b = books.get(blob);
  return typeof sheet === 'number' ? Object.values(b)[sheet] : b[sheet];
}
// valor de um card do dashboard: linha seguinte à do rótulo, mesma coluna
function card(rows, label) {
  for (let i = 0; i < rows.length; i++) {
    const j = rows[i].findIndex((x) => String(x).toUpperCase() === label.toUpperCase());
    if (j >= 0) return rows[i + 1][j];
  }
  throw new Error('card não encontrado: ' + label);
}
const num = (x) => Number(String(x).replace(',', '.'));

// ───────── Cenário 1: sem divergências
{
  const o = [rec('1', { A: 'x', B: '1' }), rec('2', { A: 'y', B: '2' })];
  const store = await runValidation({ originRecords: o, destRecords: structuredClone(o), entityName: 'T', rules: null });
  const blob = await buildExecutiveReport(store);
  const dash = await sheetRows(blob, 0);
  assert.strictEqual(num(card(dash, 'TAXA DE SUCESSO')), 100);
  const div = await sheetRows(blob, 'Divergências');
  assert.ok(div.slice(1).every((r) => /Nenhuma divergência/.test(String(r[0]))), 'aba de divergências só com aviso');
  console.log('✅ Sem divergências: 100% e aba de divergências com aviso.');
}

// ───────── Cenário 2: mistura (DexPara, valor fixo, sem correspondência, IDs duplicados, validação manual)
const origin = [
  rec('1', { NAME: 'A', CEP: '01-000', KTOKD: 'ZCON' }), rec('2', { NAME: 'B', CEP: '01-000', KTOKD: 'ZCON' }), rec('3', { NAME: 'C', CEP: '01-000', KTOKD: 'ZCON' }),
  rec('4', { NAME: 'D', CEP: '02-000', KTOKD: 'ZCON' }), rec('5', { NAME: 'E', CEP: '01-000', KTOKD: 'ZCON' }),
  rec('DUP', { NAME: 'X', CEP: '01-000', KTOKD: 'ZCON' }), rec('DUP', { NAME: 'Y', CEP: '01-000', KTOKD: 'ZCON' }), // ID duplicado
  rec('SO-ORIGEM', { NAME: 'Z', CEP: '01-000', KTOKD: 'ZCON' }),
];
const dest = [
  rec('1', { NAME: 'A', CEP: '01000', KTOKD: 'ZCON' }),          // ok via DexPara
  rec('2', { NAME: 'B2', CEP: '01000', KTOKD: 'ZCON' }),         // NAME diverge
  rec('3', { NAME: 'C', CEP: '99999', KTOKD: 'ERRO' }),          // CEP + KTOKD divergem
  rec('4', { NAME: 'D', CEP: '02000', KTOKD: 'ZCON' }),          // regra (02-000 → 02000) ok
  rec('5', { NAME: 'E', CEP: '01000', KTOKD: 'ERRO' }),          // KTOKD diverge
  rec('DUP', { NAME: 'X', CEP: '01000', KTOKD: 'ZCON' }), rec('DUP', { NAME: 'Y', CEP: '01000', KTOKD: 'ZCON' }),
  rec('SO-DESTINO', { NAME: 'W', CEP: '01000', KTOKD: 'ZCON' }),
];
const rules = { table: 'T', fieldMappings: { CEP: { map: { '01-000': '01000', '02-000': '02000', '03-000': '03000' } } } };
const store = await runValidation({ originRecords: origin, destRecords: dest, entityName: 'T', rules, fixedValueRules: { KTOKD: ['ZCON'] }, fieldFilter: null, entityConfig: { primaryKey: [] }, comparisonLabel: 'ECC → S/4', sourceInfo: { origin: { type: 'csv', name: 'o.csv' }, dest: { type: 'excel', name: 'd.xlsx' } } });
let sm = store.getSummary().summary;
assert.strictEqual(sm.clientsOnlyOrigin, 1); assert.strictEqual(sm.clientsOnlyDest, 1);
assert.strictEqual(sm.originRecordCount, 8); assert.strictEqual(sm.uniqueOriginIds, 7, 'linhas ≠ IDs únicos');
assert.strictEqual(sm.clientsCompared, 6);                        // 1..5 + DUP
assert.strictEqual(sm.divergencesOriginal, 4);                    // NAME(2) + CEP(3) + KTOKD(3,5) = 4
assert.strictEqual(sm.clientsWithError, 3);                       // 2, 3, 5
assert.strictEqual(sm.clientSuccessRate, 50);                     // 3 de 6
assert.strictEqual(sm.clientSuccessRateOriginal, 50);
console.log('✅ Cobertura: só origem/só destino, IDs únicos × linhas, taxas por cliente.');

// Efetividade (clientes únicos): DexPara = clientes com ≥1 conversão aprovada; fixa = clientes com ≥1 KTOKD ok
assert.strictEqual(sm.clientsWithDexPara, 5);                      // 1,2,4,5,DUP (cliente 3: CEP errado)
assert.strictEqual(sm.clientsWithFixed, 4);                        // 1,2,4,DUP
const rr = Object.fromEntries(store.getRuleReport().map((r) => [r.id, r]));
const r01 = rr['DEXPARA-CEP-01-000'];
assert.strictEqual(r01.applications, 8 - 1 /*SO-ORIGEM sem par*/ - 1 /*cliente 4 usa 02-000*/ + 0 - 0, 'aplicações = pares com CEP origem 01-000');
assert.strictEqual(r01.appsBad, 1); assert.strictEqual(r01.clientsBad, 1);
assert.strictEqual(r01.clients, 5, 'DUP (2 linhas) conta 1 cliente');
assert.strictEqual(rr['DEXPARA-CEP-03-000'].status, 'Configurada, sem aplicações');
assert.strictEqual(rr['DEXPARA-CEP-03-000'].clientsBad, 0, 'regra não aplicável não é reprovada');
assert.strictEqual(rr['FIXA-KTOKD'].appsBad, 2);
console.log('✅ Regras: aplicações × clientes únicos, não aplicável ≠ reprovada, DexPara e regra fixa.');

// Validação manual: individual, filtro e global
const all = (await store.queryDivergences({ pageSize: 100 })).rows;
const one = all.find((r) => r.id === '2' && r.field === 'NAME');
store.toggleManual(one.cell);
sm = store.getSummary().summary;
assert.strictEqual(sm.divergencesPending, 3); assert.strictEqual(sm.divergencesManual, 1);
assert.strictEqual(sm.clientsWithError, 2); assert.strictEqual(sm.clientSuccessRate, 66.7);
assert.strictEqual(sm.clientSuccessRateOriginal, 50, 'taxa original preservada');
await store.setManualBulk({ field: 'KTOKD', type: 'all', search: '' }, true);
sm = store.getSummary().summary;
assert.strictEqual(sm.clientsWithError, 1, 'cliente 3 ainda tem CEP pendente');
const logTypes = [...store.manualLog.values()].map((x) => x.type).sort();
assert.deepStrictEqual(logTypes, ['filtro', 'filtro', 'individual']);
console.log('✅ Validação manual individual/filtro: indicadores e taxa original preservados.');

// Consistência dashboard × Excel
let blob = await buildExecutiveReport(store);
sm = store.getSummary().summary;
const dash = await sheetRows(blob, 'Dashboard Executivo');
const expect = { 'CLIENTES VÁLIDOS': sm.clientsValid, 'CLIENTES COM DIVERGÊNCIA': sm.clientsWithError, 'CAMPOS COM DIVERGÊNCIA': sm.fieldsWithErrorsCount, 'CLIENTES APROVADOS VIA DEXPARA': sm.clientsWithDexPara, 'CLIENTES APROVADOS VIA REGRAS FIXAS': sm.clientsWithFixed, 'TAXA DE SUCESSO': sm.clientSuccessRate };
for (const [label, v] of Object.entries(expect)) assert.strictEqual(num(card(dash, label)), v, `dashboard Excel: ${label}`);
const flat = dash.flat().map(String).join(' | ');
assert.ok(flat.includes(`Divergências encontradas: ${sm.divergencesOriginal.toLocaleString('pt-BR')}`), 'divergências originais no rodapé');
assert.ok(flat.includes(`aceitas manualmente: ${sm.divergencesManual.toLocaleString('pt-BR')}`), 'aceitas manualmente no rodapé');
assert.ok(flat.includes(`${sm.clientsOnlyOrigin.toLocaleString('pt-BR')} só na origem`), 'só na origem');
const count = async (sheet) => (await sheetRows(blob, sheet)).slice(1).filter((r) => r[0] !== '' && !/^Nenhum/.test(String(r[0]))).length;
assert.strictEqual(await count('Divergências'), sm.divergencesOriginal, 'divergências originais mantidas (inclusive aceitas)');
assert.strictEqual(await count('Validações Manuais'), sm.divergencesManual);
assert.strictEqual(await count('Clientes Válidos'), sm.clientsValid);
assert.strictEqual(await count('Sem Correspondência'), sm.clientsUnmatched);
const byField = await sheetRows(blob, 'Análise por Campo');
assert.strictEqual(byField.length - 1, store.getSummary().fieldsAnalyzed.length, 'inclui todos os campos, até os sem divergência');
const sumPend = byField.slice(1).reduce((a, r) => a + Number(r[5]), 0);
assert.strictEqual(sumPend, sm.divergencesPending, 'soma por campo = pendentes do dashboard');
const cfg = await sheetRows(blob, 'Configuração da Validação');
assert.ok(cfg.some((r) => /o\.csv/.test(String(r[1]))) && cfg.some((r) => /d\.xlsx/.test(String(r[1]))), 'arquivos na configuração');
console.log('✅ Excel × dashboard: indicadores e contagens de abas idênticos ao resumo.');

// Global + desfazer
await store.setManualBulk(null, true);
assert.strictEqual(store.getSummary().summary.clientSuccessRate, 100);
assert.ok([...store.manualLog.values()].some((x) => x.type === 'global'));
await store.setManualBulk(null, false);
assert.strictEqual(store.getSummary().summary.divergencesManual, 0);
assert.strictEqual(store.getSummary().summary.clientSuccessRate, 50);
console.log('✅ Validação global e desfazer tudo.');

// Escopo do filtro nas ações em massa
const q = await store.queryDivergences({ field: 'KTOKD', state: 'all' });
assert.strictEqual(q.stats.pendingScope.divergences, 2); assert.strictEqual(q.stats.pendingScope.clients, 2);
assert.strictEqual(q.stats.pendingAll.divergences, 4);
console.log('✅ Contagem de divergências/clientes do escopo filtrado e global.');

// ───────── Cenário 3: nenhuma comparação → N/A (nunca 0%/100% inventado)
{
  const s = await runValidation({ originRecords: [rec('1', { A: 'x' })], destRecords: [rec('2', { A: 'x' })], entityName: 'T', rules: null });
  const m = s.getSummary().summary;
  assert.strictEqual(m.clientSuccessRate, null); assert.strictEqual(m.successRate, null);
  const dash2 = await sheetRows(await buildExecutiveReport(s), 0);
  assert.strictEqual(card(dash2, 'TAXA DE SUCESSO'), 'N/A');
  console.log('✅ Sem comparações: indicador "N/A".');
}
