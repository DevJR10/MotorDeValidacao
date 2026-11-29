import assert from 'node:assert';
import { runValidation } from '../js/core/validationEngine.js';
import { createManualValidationStore, applyManualValidation } from '../js/dashboard/manualValidation.js';

const originRecords = [
  { id: '1', fields: { KUNNR: '1', NAME1: 'ACME' } },
  { id: '2', fields: { KUNNR: '2', NAME1: 'BETA' } },
  { id: '3', fields: { KUNNR: '3', NAME1: 'GAMA' } },
];
const destRecords = [
  { id: '1', fields: { KUNNR: '1', NAME1: 'ACME LTDA' } }, // erro
  { id: '2', fields: { KUNNR: '2', NAME1: 'BETA CORP' } }, // erro
  { id: '3', fields: { KUNNR: '3', NAME1: 'GAMA' } }, // ok
];

const result = await runValidation({
  originRecords,
  destRecords,
  entityName: 'GENERIC',
  rules: null,
  entityConfig: null,
});

assert.strictEqual(result.summary.clientsWithError, 2);
assert.strictEqual(result.summary.clientsValid, 1);

const divClient1 = result.divergences.find((d) => d.id === '1');
const store = createManualValidationStore();
assert.strictEqual(store.isValidated(divClient1.divKey), false);

store.validate(divClient1.divKey); // usuário revisa a divergência do cliente 1 e decide que está tudo certo
const effective = applyManualValidation(result, store.all());

assert.strictEqual(effective.summary.clientsWithError, 1, 'cliente 1 saiu da contagem de erro');
assert.strictEqual(effective.summary.clientsValid, 2, 'cliente 1 entrou na contagem de válidos');
assert.strictEqual(effective.manuallyValidatedCount, 1);

const divergenceForClient1 = effective.divergences.find((d) => d.id === '1');
assert.strictEqual(divergenceForClient1.manuallyValidated, true, 'a divergência do cliente 1 continua visível, mas marcada como resolvida manualmente');

const divergenceForClient2 = effective.divergences.find((d) => d.id === '2');
assert.strictEqual(divergenceForClient2.manuallyValidated, undefined, 'cliente 2 não foi validado manualmente, continua normal');

// O gráfico de campos críticos não deve mais contar o cliente 1 validado manualmente.
const nameField = effective.topCriticalFields.find((f) => f.field === 'NAME1');
assert.strictEqual(nameField.affectedRecords, 1, 'só o cliente 2 (não validado) deve continuar contando no campo crítico NAME1');

// Desfazer a validação manual volta tudo ao estado original.
store.unvalidate(divClient1.divKey);
const reverted = applyManualValidation(result, store.all());
assert.strictEqual(reverted.summary.clientsWithError, 2);
assert.strictEqual(reverted.manuallyValidatedCount, 0);

console.log('✅ Validação manual de divergência específica: aplica, reflete nos números/gráfico, e pode ser desfeita corretamente.');

// ---------------------------------------------------------------------------
// "Desfazer todas as validações manuais de uma vez" — store.clear()
// ---------------------------------------------------------------------------
{
  const store2 = createManualValidationStore();
  result.divergences.forEach((d) => store2.validate(d.divKey));
  assert.strictEqual(store2.count(), 2, 'só existem 2 divergências no cenário (clientes 1 e 2)');

  const effectiveAllValidated = applyManualValidation(result, store2.all());
  assert.strictEqual(effectiveAllValidated.manuallyValidatedCount, 2);

  store2.clear();
  assert.strictEqual(store2.count(), 0, 'clear() deve desfazer todas de uma vez, não uma por uma');
  const effectiveAfterClear = applyManualValidation(result, store2.all());
  assert.strictEqual(effectiveAfterClear.summary.clientsWithError, 2, 'depois do clear(), volta ao estado original (2 clientes com erro)');
  assert.strictEqual(effectiveAfterClear.manuallyValidatedCount, 0);

  console.log('✅ "Desfazer todas as validações manuais" (clear) funciona de uma vez só, sem precisar desfazer uma por uma.');
}

// ---------------------------------------------------------------------------
// REGRESSÃO DO BUG RELATADO: um cliente com divergência em DOIS campos
// diferentes (ex.: VKORG e NAME1). Validar só a divergência de VKORG NÃO
// pode resolver a de NAME1 também — antes, a validação era por cliente
// inteiro e "vazava" pros outros campos do mesmo cliente.
// ---------------------------------------------------------------------------
{
  const o2 = [{ id: '9', fields: { KUNNR: '9', VKORG: '3000', NAME1: 'ACME' } }];
  const d2 = [{ id: '9', fields: { KUNNR: '9', VKORG: '9999', NAME1: 'ACME LTDA' } }]; // os DOIS campos batem errado

  const r2 = await runValidation({ originRecords: o2, destRecords: d2, entityName: 'GENERIC', rules: null, entityConfig: null });
  assert.strictEqual(r2.divergences.length, 2, 'o cliente 9 deve ter 2 divergências: VKORG e NAME1');

  const divVkorg = r2.divergences.find((d) => d.field === 'VKORG');
  const divName1 = r2.divergences.find((d) => d.field === 'NAME1');
  assert.notStrictEqual(divVkorg.divKey, divName1.divKey, 'as duas divergências do mesmo cliente precisam ter chaves diferentes');

  const store3 = createManualValidationStore();
  store3.validate(divVkorg.divKey); // valida SÓ o VKORG

  const eff3 = applyManualValidation(r2, store3.all());

  // A divergência de VKORG deve estar resolvida...
  const vkorgAfter = eff3.divergences.find((d) => d.field === 'VKORG');
  assert.strictEqual(vkorgAfter.manuallyValidated, true, 'VKORG deveria estar resolvido (foi o que validamos)');

  // ...mas a de NAME1 tem que CONTINUAR ativa, sem vazamento.
  const name1After = eff3.divergences.find((d) => d.field === 'NAME1');
  assert.strictEqual(name1After.manuallyValidated, undefined, 'NAME1 NÃO deveria ter sido resolvido — não fazia parte do que foi validado');

  // Como o cliente ainda tem 1 divergência ativa (NAME1), ele TEM que continuar "com erro", não virar válido.
  assert.strictEqual(eff3.summary.clientsWithError, 1, 'cliente 9 ainda tem NAME1 pendente -> continua "com divergência"');
  assert.strictEqual(eff3.summary.clientsValid, 0);
  assert.strictEqual(eff3.manuallyValidatedCount, 0, 'nenhum cliente foi TOTALMENTE resolvido ainda (só 1 dos 2 campos)');

  console.log('✅ Validar um campo específico NÃO resolve outros campos do mesmo cliente — bug corrigido.');

  // Validando o segundo campo também, aí sim o cliente deveria ficar 100% válido.
  store3.validate(divName1.divKey);
  const eff4 = applyManualValidation(r2, store3.all());
  assert.strictEqual(eff4.summary.clientsWithError, 0);
  assert.strictEqual(eff4.summary.clientsValid, 1);
  assert.strictEqual(eff4.manuallyValidatedCount, 1, 'agora sim, com os 2 campos resolvidos, o cliente conta como validado manualmente');
  console.log('✅ Cliente só vira "válido" quando TODAS as divergências dele (todos os campos) foram resolvidas.');
}
