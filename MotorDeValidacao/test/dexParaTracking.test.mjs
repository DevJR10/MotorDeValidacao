import assert from 'node:assert';
import { runValidation } from '../js/core/validationEngine.js';

const rules = { table: 'KNVV', fieldMappings: { VKORG: { map: { '3000': 'BR10', '3700': 'BR20' } } } };

const originRecords = [
  { id: '1', fields: { KUNNR: '1', VKORG: '3000' } },
  { id: '2', fields: { KUNNR: '2', VKORG: '3700' } },
  { id: '3', fields: { KUNNR: '3', VKORG: '9999' } }, // sem regra -> vira erro, não dexpara
];
const destRecords = [
  { id: '1', fields: { KUNNR: '1', VKORG: 'BR10' } },
  { id: '2', fields: { KUNNR: '2', VKORG: 'BR20' } },
  { id: '3', fields: { KUNNR: '3', VKORG: 'XXXX' } },
];

const result = await runValidation({
  originRecords,
  destRecords,
  entityName: 'KNVV',
  rules,
  entityConfig: null,
});

assert.strictEqual(result.dexParaApplications.length, 2, 'devem existir 2 aplicações de DexPara (clientes 1 e 2)');
assert.strictEqual(result.summary.clientsWithDexPara, 2, 'card do dashboard deve contar 2 clientes com DexPara');

const byId = Object.fromEntries(result.dexParaApplications.map((d) => [d.id, d]));
assert.strictEqual(byId['1'].field, 'VKORG');
assert.strictEqual(byId['1'].origin, '3000');
assert.strictEqual(byId['1'].dest, 'BR10');
assert.strictEqual(byId['2'].dest, 'BR20');
assert.ok(!byId['3'], 'cliente 3 não teve DexPara aplicado (não achou regra para 9999) -> não deve aparecer na lista');

console.log('✅ Aplicações de DexPara rastreadas corretamente (campo, valor origem, valor destino aplicado).');
