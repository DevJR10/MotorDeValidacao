// dashboard/manualValidation.js
// -----------------------------------------------------------------------------
// Botão "Validar campo" na tabela de divergências: quando alguém revisa UMA
// divergência específica (cliente + campo + linha) e decide que está tudo
// certo, pode marcar manualmente como validada.
//
// GRANULARIDADE: por DIVERGÊNCIA (d.divKey = pairKey::campo), nunca por
// cliente inteiro. Um cliente pode ter divergência em VKORG numa linha e em
// NAME1 em outra — validar a de VKORG não pode "vazar" e resolver a de NAME1
// também. Um cliente só passa a contar como "válido" (não aparece mais como
// divergência) quando TODAS as divergências dele estiverem resolvidas.
//
// IMPORTANTE: um campo validado (automaticamente ou manualmente) aparece na
// aba "Clientes validados" assim que ELE é resolvido — não espera o cliente
// inteiro ficar 100% certo. Por isso enriquecemos cada campo dentro de
// invalidRecords individualmente, em vez de mover o registro inteiro de uma
// lista pra outra.
//
// É um estado de SESSÃO (guardado em memória, some se recarregar a página) —
// não é uma correção nos dados, é uma decisão humana registrada por cima do
// resultado automático, então nunca mexemos no `result` original vindo do
// Worker: sempre geramos uma versão "efetiva" derivada.
// -----------------------------------------------------------------------------

export function createManualValidationStore() {
  const validated = new Set(); // Set<string> de d.divKey

  return {
    isValidated: (divKey) => validated.has(divKey),
    validate: (divKey) => validated.add(divKey),
    unvalidate: (divKey) => validated.delete(divKey),
    toggle: (divKey) => (validated.has(divKey) ? validated.delete(divKey) : validated.add(divKey)),
    count: () => validated.size,
    all: () => new Set(validated),
    clear: () => validated.clear(),
  };
}

/**
 * Gera uma versão do resultado que reflete as validações manuais — sem
 * mutar o `result` original (o Worker continua sendo a fonte "automática").
 * @param {object} result resultado original de core/validationEngine.js
 * @param {Set<string>} validatedDivKeys chaves (d.divKey) das divergências marcadas como resolvidas
 */
export function applyManualValidation(result, validatedDivKeys) {
  if (!validatedDivKeys || validatedDivKeys.size === 0) {
    return { ...result, manuallyValidatedCount: 0 };
  }

  const activeDivergences = [];
  const resolvedDivergences = [];
  for (const d of result.divergences) {
    if (validatedDivKeys.has(d.divKey)) {
      resolvedDivergences.push({ ...d, manuallyValidated: true });
    } else {
      activeDivergences.push(d);
    }
  }

  // Enriquece CADA CAMPO dentro de invalidRecords individualmente: um campo
  // que ERA erro mas teve sua divKey validada manualmente passa a contar
  // como resolvido (status 'ok', source 'manual') — SEM esperar que o
  // registro inteiro fique 100% limpo. É isso que permite a aba "Clientes
  // validados" mostrar cada campo assim que ele é resolvido, mesmo que o
  // cliente ainda tenha outro campo pendente em outro lugar.
  const enrichedInvalidRecords = result.invalidRecords.map((r) => {
    let stillHasError = false;
    const fields = (r.fields || []).map((f) => {
      if (f.status === 'error') {
        const divKey = `${f.pairKey}::${f.field}`;
        if (validatedDivKeys.has(divKey)) {
          return { ...f, status: 'ok', source: 'manual' };
        }
        stillHasError = true;
      }
      return f;
    });
    return { record: { ...r, fields, errorFields: fields.filter((f) => f.status === 'error').length }, stillHasError };
  });

  const activeInvalidRecords = enrichedInvalidRecords.filter((x) => x.stillHasError).map((x) => x.record);
  const manuallyResolvedRecords = enrichedInvalidRecords
    .filter((x) => !x.stillHasError)
    .map((x) => ({ ...x.record, manuallyValidated: true }));

  const clientsStillWithError = new Set(activeDivergences.map((d) => d.id));
  const resolvedClientIds = new Set(resolvedDivergences.map((d) => d.id));
  const clientsManuallyValidated = [...resolvedClientIds].filter((id) => !clientsStillWithError.has(id)).length;

  // Recalcula os campos críticos só com base no que CONTINUA em aberto — uma
  // divergência resolvida manualmente não deveria mais "pesar" no gráfico.
  const fieldMap = new Map();
  for (const d of activeDivergences) {
    if (!fieldMap.has(d.field)) fieldMap.set(d.field, new Set());
    fieldMap.get(d.field).add(d.id);
  }
  const topCriticalFields = [...fieldMap.entries()]
    .map(([field, ids]) => ({ field, affectedRecords: ids.size, error: ids.size, dexpara: 0, ok: 0, successRate: 0 }))
    .sort((a, b) => b.affectedRecords - a.affectedRecords);

  const summary = {
    ...result.summary,
    clientsWithError: Math.max(0, result.summary.clientsWithError - clientsManuallyValidated),
    clientsValid: result.summary.clientsValid + clientsManuallyValidated,
    fieldsWithErrorsCount: topCriticalFields.length,
  };
  summary.clientSuccessRate =
    summary.clientsValid + summary.clientsWithError
      ? Number(((summary.clientsValid / (summary.clientsValid + summary.clientsWithError)) * 100).toFixed(1))
      : 100;

  return {
    ...result,
    divergences: [...activeDivergences, ...resolvedDivergences],
    invalidRecords: activeInvalidRecords,
    manuallyResolvedRecords,
    topCriticalFields,
    summary,
    manuallyValidatedCount: clientsManuallyValidated,
  };
}
