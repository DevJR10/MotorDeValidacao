import assert from 'node:assert';
import { runValidation } from '../js/core/validationEngine.js';

// Cenário com os 3 tipos de sugestão que a coluna "Ação" precisa cobrir:
// - NAME1: divergência simples (sem regra) -> sugestão de cópia da origem
// - TAXKD: regra de valor fixo -> sugestão do(s) valor(es) fixo(s)
// - VKORG: regra De/Para, mas o destino veio errado -> sugestão do alvo esperado
const rules = { fieldMappings: { VKORG: { map: { '3000': ['BR10', 'BR20'] } } } };

const originRecords = [{ id: '1', fields: { KUNNR: '1', NAME1: 'JOAO SILVA', TAXKD: '9', VKORG: '3000' } }];
const destRecords = [{ id: '1', fields: { KUNNR: '1', NAME1: 'J. SILVA', TAXKD: '5', VKORG: '9999' } }];

const result = await runValidation({
  originRecords,
  destRecords,
  entityName: 'GENERIC',
  rules,
  entityConfig: null,
  fixedValueRules: { TAXKD: ['1', '2'] },
});

const byField = Object.fromEntries(result.divergences.map((d) => [d.field, d]));

assert.strictEqual(byField.NAME1.suggestedAction, 'Copiar valor da origem: JOAO SILVA', 'sem regra nenhuma -> sugere copiar o valor da origem');
assert.strictEqual(byField.TAXKD.suggestedAction, 'Preencher com: 1 ou 2', 'regra de valor fixo -> sugere o(s) valor(es) fixo(s) configurado(s)');
assert.strictEqual(byField.VKORG.suggestedAction, 'Aplicar De/Para: BR10 ou BR20', 'regra De/Para com alvo conhecido -> sugere o(s) alvo(s) esperado(s)');

console.log('✅ Coluna "Ação" pré-preenchida corretamente: cópia, valor fixo e De/Para, cada um com a sugestão certa.');

// Regra de valor fixo aceitando vazio/nulo -> sugestão deve deixar isso claro por extenso.
{
  const o2 = [{ id: '1', fields: { KUNNR: '1', CAMPO: 'X' } }];
  const d2 = [{ id: '1', fields: { KUNNR: '1', CAMPO: 'AINDA_PREENCHIDO' } }];
  const r2 = await runValidation({
    originRecords: o2, destRecords: d2, entityName: 'GENERIC', rules: null, entityConfig: null,
    fixedValueRules: { CAMPO: [''] },
  });
  assert.strictEqual(r2.divergences[0].suggestedAction, 'Preencher com: (vazio/nulo)', 'sugestão de valor fixo vazio deve ser legível, não uma string vazia confusa');
  console.log('✅ Sugestão de valor fixo vazio/nulo aparece de forma legível ("(vazio/nulo)"), não como célula vazia sem explicação.');
}
