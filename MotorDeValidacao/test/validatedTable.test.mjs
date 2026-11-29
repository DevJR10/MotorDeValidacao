import assert from 'node:assert';
import { runValidation } from '../js/core/validationEngine.js';
import { createManualValidationStore, applyManualValidation } from '../js/dashboard/manualValidation.js';
import { buildValidatedRows } from '../js/dashboard/validatedTable.js';

const rules = { fieldMappings: { VKORG: { map: { '3000': 'BR10' } } } };
const originRecords = [
  { id: '1', fields: { KUNNR: '1', VKORG: '3000', NAME1: 'ACME', TAXKD: '9' } }, // NAME1 vai bater igual; VKORG via dexpara; TAXKD via valor fixo
  { id: '2', fields: { KUNNR: '2', NAME1: 'BETA' } }, // vai dar erro (validado manualmente depois)
];
const destRecords = [
  { id: '1', fields: { KUNNR: '1', VKORG: 'BR10', NAME1: 'ACME', TAXKD: '1' } },
  { id: '2', fields: { KUNNR: '2', NAME1: 'BETA CORP' } },
];

const result = await runValidation({
  originRecords,
  destRecords,
  entityName: 'GENERIC',
  rules,
  entityConfig: null,
  fixedValueRules: { TAXKD: '1' },
});

// NOVA REGRA (visão por campo): mesmo o cliente 2 ainda tendo um campo com
// erro (NAME1), o campo que JÁ bate (KUNNR) deve aparecer na aba de
// validados — não espera o cliente inteiro ficar 100% certo.
const rows1 = buildValidatedRows(result);
assert.strictEqual(rows1.filter((r) => r.id === '1').length, 4, 'cliente 1 tem 4 campos comparados, todos ok (KUNNR, VKORG, NAME1, TAXKD)');
const client2RowsBefore = rows1.filter((r) => r.id === '2');
assert.strictEqual(client2RowsBefore.length, 1, 'cliente 2: só o KUNNR (que já bate) aparece — NAME1 ainda é erro, continua de fora');
assert.strictEqual(client2RowsBefore[0].field, 'KUNNR');

const byField1 = Object.fromEntries(rows1.filter((r) => r.id === '1').map((r) => [r.field, r]));
assert.strictEqual(byField1.NAME1.source, 'literal');
assert.strictEqual(byField1.VKORG.source, 'dexpara');
assert.strictEqual(byField1.TAXKD.source, 'valorFixo');
console.log('✅ Visão por campo: campos que já batem aparecem mesmo se o cliente ainda tem outro campo com erro.');

// Depois de validar a divergência do cliente 2 manualmente, o NAME1 passa a
// aparecer também, marcado como "manual" — o KUNNR continua "literal" (não
// muda de classificação à toa).
const store = createManualValidationStore();
const divClient2 = result.divergences.find((d) => d.id === '2');
store.validate(divClient2.divKey);
const effective = applyManualValidation(result, store.all());
const rows2 = buildValidatedRows(effective);
const client2Rows = rows2.filter((r) => r.id === '2');
assert.strictEqual(client2Rows.length, 2, 'cliente 2 agora tem os 2 campos aparecendo (KUNNR, NAME1)');
const byField2 = Object.fromEntries(client2Rows.map((r) => [r.field, r]));
assert.strictEqual(byField2.NAME1.source, 'manual', 'NAME1 era erro e foi resolvido manualmente -> "manual"');
assert.strictEqual(byField2.KUNNR.source, 'literal', 'KUNNR já batia sozinho -> mantém "literal", não vira "manual" à toa');

console.log('✅ Campo validado manualmente aparece na aba "Clientes validados" marcado como "Manual", sem afetar outros campos do mesmo cliente.');

// ---------------------------------------------------------------------------
// Cores por tipo de validação: igual=verde(ok), dexpara=amarelo, valor
// fixo=azul(info), manual=teal(resolved) — extrai a lógica de mapeamento
// do próprio módulo pra garantir que não regride.
// ---------------------------------------------------------------------------
{
  const src = (await import('node:fs')).readFileSync(new URL('../js/dashboard/validatedTable.js', import.meta.url), 'utf-8');
  const match = src.match(/const SOURCE_PILL_CLASS = (\{[^}]+\})/s);
  assert.ok(match, 'SOURCE_PILL_CLASS deveria existir em validatedTable.js');
  const mapping = eval(`(${match[1]})`);
  assert.strictEqual(mapping.literal, 'ok', 'Igual deve usar a cor verde (status-pill--ok)');
  assert.strictEqual(mapping.dexpara, 'dexpara', 'DexPara deve usar a cor amarela (status-pill--dexpara)');
  assert.strictEqual(mapping.valorFixo, 'info', 'Valor fixo deve usar a cor azul (status-pill--info)');
  assert.strictEqual(mapping.manual, 'resolved', 'Manual deve usar a cor teal (status-pill--resolved)');
  console.log('✅ Mapeamento de cores por tipo de validação está correto (verde/amarelo/azul/teal).');
}
