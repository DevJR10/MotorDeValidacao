import assert from 'node:assert';
import { runLegacy as runValidation } from './helpers.mjs';
import { describeError, serializeError } from '../js/utils/errors.js';

// Reproduz o relato do KNB5: a chave composta configurada usa um campo
// (ex.: "MABER") que não existe nos arquivos importados. Antes, isso fazia
// TUDO virar "sem correspondência" silenciosamente. Agora deve falhar com
// uma mensagem clara.
const originRecords = [{ id: '1', fields: { KUNNR: '1', BUKRS: '1000', MAHNA: 'X' } }];
const destRecords = [{ id: '1', fields: { KUNNR: '1', BUKRS: '1000', MAHNA: 'X' } }];

let threw = false;
try {
  await runValidation({
    originRecords,
    destRecords,
    entityName: 'KNB5',
    rules: null,
    entityConfig: { primaryKey: ['KUNNR', 'BUKRS', 'MABER'] }, // MABER não existe nos dados
  });
} catch (err) {
  threw = true;
  assert.strictEqual(err.code, 'KEY_COLUMN_MISSING');
  const d = describeError(serializeError(err));
  const text = `${d.title} ${d.message} ${d.cause}`;
  assert.match(text, /MABER/, 'a mensagem deve citar o campo da chave que não foi encontrado');
  assert.match(text, /BUKRS/, 'a mensagem deve listar as colunas reais disponíveis (BUKRS existe)');
  console.log('Mensagem de erro:', d.title, '|', d.message);
}
assert.strictEqual(threw, true, 'deveria ter lançado um erro quando a chave composta usa um campo inexistente nos dados');
console.log('✅ Chave composta com campo inexistente é rejeitada com mensagem clara (em vez de "tudo sem correspondência" silencioso).');

// Controle: com a chave composta correta (campos que realmente existem), a
// validação funciona normalmente.
const result = await runValidation({
  originRecords,
  destRecords,
  entityName: 'KNB5',
  rules: null,
  entityConfig: { primaryKey: ['KUNNR', 'BUKRS'] },
});
assert.strictEqual(result.summary.comparedPairs, 1);
assert.strictEqual(result.summary.clientsValid, 1);
console.log('✅ Com a chave composta correta, a comparação funciona normalmente.');
