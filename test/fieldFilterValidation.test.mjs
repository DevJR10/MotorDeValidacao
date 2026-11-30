import assert from 'node:assert';
import { runLegacy as runValidation } from './helpers.mjs';
import { describeError, serializeError } from '../js/utils/errors.js';


const originRecords = [{ id: '1', fields: { KUNNR: '1', NAME1: 'ACME', CITY: 'SAO PAULO' } }];
const destRecords = [{ id: '1', fields: { KUNNR: '1', NAME1: 'ACME LTDA', CITY: 'RIO DE JANEIRO' } }];

// Campo digitado errado ("NAMEEE1" em vez de "NAME1"): antes, isso fazia o
// registro ser processado com 0 campos comparados e marcado como "válido"
// incorretamente. Agora deve falhar com uma mensagem clara.
let threw = false;
try {
  await runValidation({
    originRecords,
    destRecords,
    entityName: 'GENERIC',
    rules: null,
    entityConfig: null,
    fieldFilter: ['NAMEEE1'],
  });
} catch (err) {
  threw = true;
  assert.strictEqual(err.code, 'FILTER_FIELD_MISSING');
  const d = describeError(serializeError(err));
  const text = `${d.title} ${d.message} ${d.cause}`;
  assert.match(text, /NAMEEE1/, 'a mensagem de erro deve citar o campo digitado errado');
  assert.match(text, /NAME1/, 'a mensagem de erro deve listar as colunas reais disponíveis (NAME1)');
  console.log('Mensagem de erro:', d.message, d.cause);
}
assert.strictEqual(threw, true, 'deveria ter lançado um erro para um campo de filtro que não existe nos dados');
console.log('✅ Filtro com campo inexistente é rejeitado com mensagem clara, em vez de gerar falso "válido".');

// Campo correto (mesmo com case diferente) continua funcionando normalmente.
const result = await runValidation({
  originRecords,
  destRecords,
  entityName: 'GENERIC',
  rules: null,
  entityConfig: null,
  fieldFilter: ['name1'],
});
assert.strictEqual(result.summary.totalFieldsAnalyzed, 1);
console.log('✅ Filtro com campo correto (case-insensitive) continua funcionando.');
