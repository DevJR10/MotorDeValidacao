import assert from 'node:assert';
import { runValidation } from '../js/core/validationEngine.js';

// Regra de valor fixo com UM valor: TAXKD sempre deve ser "1" no destino,
// não importa o que veio na origem.
{
  const originRecords = [
    { id: '1', fields: { KUNNR: '1', TAXKD: '0' } }, // origem 0, destino certo (1) -> OK
    { id: '2', fields: { KUNNR: '2', TAXKD: '9' } }, // origem 9, destino errado (2) -> ERRO
    { id: '3', fields: { KUNNR: '3', TAXKD: '1' } }, // origem já era 1, destino também -> OK
  ];
  const destRecords = [
    { id: '1', fields: { KUNNR: '1', TAXKD: '1' } },
    { id: '2', fields: { KUNNR: '2', TAXKD: '2' } },
    { id: '3', fields: { KUNNR: '3', TAXKD: '1' } },
  ];

  const result = await runValidation({
    originRecords,
    destRecords,
    entityName: 'GENERIC',
    rules: null,
    entityConfig: null,
    fixedValueRules: { TAXKD: '1' },
  });

  assert.strictEqual(result.summary.clientsValid, 2, 'clientes 1 e 3 devem ser válidos (destino bate com o valor fixo esperado)');
  assert.strictEqual(result.summary.clientsWithError, 1, 'cliente 2 deve ter erro (destino=2, mas o valor fixo esperado é 1)');

  const errorDivergence = result.divergences.find((d) => d.id === '2' && d.field === 'TAXKD');
  assert.ok(errorDivergence, 'deve haver uma divergência registrada para o cliente 2 no campo TAXKD');
  assert.deepStrictEqual(errorDivergence.fixedRuleExpected, ['1'], 'a divergência deve indicar qual(is) valor(es) fixo(s) eram esperados');

  console.log('✅ Regra de valor fixo com 1 valor aceito (TAXKD = "1") funciona como antes.');
}

// Regra de valor fixo com MAIS DE UM valor aceito para o mesmo campo: TAXKD
// pode ser "1" OU "2" no destino — antes, a segunda regra sobrescrevia a
// primeira; agora as duas ficam válidas ao mesmo tempo.
{
  const originRecords = [
    { id: '1', fields: { KUNNR: '1', TAXKD: '0' } },
    { id: '2', fields: { KUNNR: '2', TAXKD: '0' } },
    { id: '3', fields: { KUNNR: '3', TAXKD: '0' } },
  ];
  const destRecords = [
    { id: '1', fields: { KUNNR: '1', TAXKD: '1' } }, // aceito
    { id: '2', fields: { KUNNR: '2', TAXKD: '2' } }, // também aceito
    { id: '3', fields: { KUNNR: '3', TAXKD: '3' } }, // não é nenhum dos dois -> erro
  ];

  const result = await runValidation({
    originRecords,
    destRecords,
    entityName: 'GENERIC',
    rules: null,
    entityConfig: null,
    fixedValueRules: { TAXKD: ['1', '2'] },
  });

  assert.strictEqual(result.summary.clientsValid, 2, 'clientes 1 e 2 devem ser válidos (1 e 2 são ambos aceitos)');
  assert.strictEqual(result.summary.clientsWithError, 1, 'cliente 3 deve ter erro (3 não está na lista de valores aceitos)');
  assert.deepStrictEqual(result.appliedFixedRules, { TAXKD: ['1', '2'] });

  console.log('✅ Regra de valor fixo com MÚLTIPLOS valores aceitos (TAXKD = "1" ou "2") funciona corretamente.');
}

// Rastreio de "origem da validação" (source): literal, dexpara ou valor fixo
// — usado na nova aba "Clientes validados".
{
  const rules = { fieldMappings: { VKORG: { map: { '3000': 'BR10' } } } };
  const originRecords = [{ id: '1', fields: { KUNNR: '1', VKORG: '3000', NAME1: 'ACME', TAXKD: '9' } }];
  const destRecords = [{ id: '1', fields: { KUNNR: '1', VKORG: 'BR10', NAME1: 'ACME', TAXKD: '1' } }];

  const result = await runValidation({
    originRecords,
    destRecords,
    entityName: 'GENERIC',
    rules,
    entityConfig: null,
    fixedValueRules: { TAXKD: '1' },
  });

  const byField = Object.fromEntries(result.validRecords[0].fields.map((f) => [f.field, f]));
  assert.strictEqual(byField.NAME1.source, 'literal', 'NAME1 bateu igual -> source literal');
  assert.strictEqual(byField.VKORG.source, 'dexpara', 'VKORG foi convertido via De/Para -> source dexpara');
  assert.strictEqual(byField.TAXKD.source, 'valorFixo', 'TAXKD bateu por regra de valor fixo -> source valorFixo');

  console.log('✅ Rastreio de "source" (literal/dexpara/valorFixo) por campo funciona corretamente.');
}

// Regra de valor fixo aceitando "vazio/nulo" no destino — ex.: um campo que
// deveria ficar em branco no S/4 (não é mais usado), então destino vazio = OK.
{
  const originRecords = [
    { id: '1', fields: { KUNNR: '1', CAMPO_LEGADO: 'X' } }, // origem tinha algo -> não importa, destino tem que ficar vazio
    { id: '2', fields: { KUNNR: '2', CAMPO_LEGADO: 'Y' } },
  ];
  const destRecords = [
    { id: '1', fields: { KUNNR: '1', CAMPO_LEGADO: '' } }, // vazio -> aceito
    { id: '2', fields: { KUNNR: '2', CAMPO_LEGADO: 'AINDA_PREENCHIDO' } }, // não vazio -> erro
  ];

  const result = await runValidation({
    originRecords,
    destRecords,
    entityName: 'GENERIC',
    rules: null,
    entityConfig: null,
    fixedValueRules: { CAMPO_LEGADO: [''] }, // '' = vazio/nulo aceito
  });

  assert.strictEqual(result.summary.clientsValid, 1, 'cliente 1 (destino vazio) deve ser válido');
  assert.strictEqual(result.summary.clientsWithError, 1, 'cliente 2 (destino preenchido) deve dar erro');
  console.log('✅ Regra de valor fixo aceitando vazio/nulo no destino funciona corretamente.');
}

// Também funciona quando o destino é literalmente ausente (undefined), não só string vazia.
{
  const originRecords = [{ id: '1', fields: { KUNNR: '1', CAMPO_LEGADO: 'X' } }];
  const destRecords = [{ id: '1', fields: { KUNNR: '1' } }]; // campo nem existe no destino
  const result = await runValidation({
    originRecords, destRecords, entityName: 'GENERIC', rules: null, entityConfig: null,
    fixedValueRules: { CAMPO_LEGADO: [''] },
  });
  assert.strictEqual(result.summary.clientsValid, 1, 'campo ausente no destino também deve contar como vazio/nulo aceito');
  console.log('✅ Regra de vazio/nulo também aceita quando o campo está totalmente ausente no destino.');
}
