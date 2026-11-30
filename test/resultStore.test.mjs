import assert from 'node:assert';
import { runValidation } from '../js/core/validationEngine.js';

const mk = (n, f) => Array.from({ length: n }, (_, i) => ({ id: String(i + 1), fields: f(i) }));
// 10 clientes: NAME1 diferente em 1..4, CITY vazia no destino em 3..6, CEP via DexPara em todos
const origin = mk(10, (i) => ({ KUNNR: String(i + 1), NAME1: `N${i}`, CITY: 'SP', CEP: '01-000' }));
const dest = mk(10, (i) => ({ KUNNR: String(i + 1), NAME1: i < 4 ? `X${i}` : `N${i}`, CITY: i >= 2 && i < 6 ? '' : 'SP', CEP: '01000' }));
const rules = { table: 'T', fieldMappings: { CEP: { map: { '01-000': '01000' } } } };
const store = await runValidation({ originRecords: origin, destRecords: dest, entityName: 'T', rules, fieldFilter: null });

let s = store.getSummary();
assert.strictEqual(s.summary.clientsWithError, 6);              // 0..5
assert.strictEqual(s.summary.clientsValid, 4);
const all = await store.queryDivergences({ pageSize: 100 });
assert.strictEqual(all.total, 8);                                 // 4 NAME1 + 4 CITY
console.log('✅ Resumo e total de divergências consistentes.');

// Filtros: campo, tipo (vazio x valor), busca
assert.strictEqual((await store.queryDivergences({ field: 'CITY' })).filtered, 4);
assert.strictEqual((await store.queryDivergences({ type: 'empty' })).filtered, 4);
assert.strictEqual((await store.queryDivergences({ type: 'valueDiff' })).filtered, 4);
assert.strictEqual((await store.queryDivergences({ search: 'X1' })).filtered, 1);
console.log('✅ Filtros por campo, tipo e busca.');

// Paginação
const p1 = await store.queryDivergences({ pageSize: 3, page: 1 });
const p3 = await store.queryDivergences({ pageSize: 3, page: 3 });
assert.strictEqual(p1.pages, 3); assert.strictEqual(p1.rows.length, 3); assert.strictEqual(p3.rows.length, 2);
console.log('✅ Paginação.');

// Validação manual de UMA divergência: só aquele campo, não os outros do mesmo cliente
const one = all.rows.find((r) => r.id === '3' && r.field === 'NAME1');
assert.strictEqual(store.toggleManual(one.cell), true);
s = store.getSummary();
assert.strictEqual(s.summary.manuallyValidatedFields, 1);
assert.strictEqual((await store.queryDivergences({ state: 'pending' })).filtered, 7);
assert.strictEqual((await store.queryDivergences({ state: 'resolved' })).filtered, 1);
assert.strictEqual(s.summary.clientsWithError, 6, 'cliente 3 ainda tem CITY pendente');
assert.strictEqual(store.toggleManual(one.cell), false);          // desfaz
assert.strictEqual(store.getSummary().summary.manuallyValidatedFields, 0);
console.log('✅ Validar/desfazer um campo não afeta os outros campos do mesmo cliente.');

// Bulk: usa o filtro do MOMENTO do clique
let changed = await store.setManualBulk({ field: 'CITY', type: 'all', search: '' }, true);
assert.strictEqual(changed, 4);
assert.strictEqual((await store.queryDivergences({ field: 'NAME1', state: 'pending' })).filtered, 4, 'NAME1 não foi tocado');
s = store.getSummary();
assert.strictEqual(s.summary.clientsWithError, 4);               // 4..5 só tinham CITY => viram ok; 0,1,2,3 têm NAME1
changed = await store.setManualBulk(null, true);
assert.strictEqual(changed, 4);
assert.strictEqual(store.getSummary().summary.clientsWithError, 0);
await store.setManualBulk(null, false);
assert.strictEqual(store.getSummary().summary.clientsWithError, 6);
console.log('✅ Validação em massa (filtrada / todas) e desfazer tudo.');

// Validados: origem de cada validação + contagem coerente
const v = await store.queryValidated({ source: 'dexpara', pageSize: 100 });
assert.strictEqual(v.filtered, 10);
assert.ok(v.rows.every((r) => r.source === 'dexpara'));
const vAll = await store.queryValidated({ pageSize: 1000 });
assert.strictEqual(vAll.filtered, 10 * 4 - 8);                   // 10 clientes × 4 campos − 8 divergências
console.log('✅ Campos validados por origem (igual / DexPara / valor fixo / manual).');

// Histórico
const h = store.buildHistoryEntry();
assert.strictEqual(h.summary.clientsWithError, 6);
assert.ok(h.fieldsToFix.some((f) => f.field === 'NAME1' && f.example?.id));
assert.ok(h.fieldsValidated.length >= 4);
assert.doesNotThrow(() => JSON.stringify(h));
console.log('✅ Entrada de histórico serializável, com campos a corrigir e validados.');
