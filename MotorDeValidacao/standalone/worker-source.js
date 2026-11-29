// ============================================================================
// WORKER — motor de validação completo, sem import/export (script clássico).
// Roda via Blob URL (new Worker(URL.createObjectURL(blob))), que funciona
// mesmo com a página aberta via file://, ao contrário de um Worker apontando
// para um arquivo .js separado (isso é bloqueado pelo Chrome/Edge em file://).
//
// As regras (De/Para e valor fixo) chegam JÁ RESOLVIDAS via postMessage —
// esse worker nunca faz fetch() de regras nem acessa localStorage.
//
// IMPORTANTE: o SheetJS (xlsx) não publica mais versões recentes no
// registro npm padrão — jsDelivr/unpkg NÃO têm a 0.20.3. A URL abaixo é o
// CDN oficial deles (cdn.sheetjs.com).
// ============================================================================

importScripts('https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js');
importScripts('https://cdn.jsdelivr.net/npm/papaparse@5.4.1/papaparse.min.js');

// ---------------------------------------------------------------------------
// core/normalization
// ---------------------------------------------------------------------------
// core/normalization.js
// -----------------------------------------------------------------------------
// Responsável exclusivamente por padronizar valores ANTES de qualquer comparação.
// Nenhuma outra parte do sistema deve reimplementar trim/uppercase/etc — todo
// valor que entra no motor de validação passa por aqui primeiro.
// -----------------------------------------------------------------------------

const INVISIBLE_CHARS_REGEX = /[\u200B-\u200D\uFEFF\u00A0]/g;

/**
 * Normaliza um valor individual para comparação.
 * @param {*} value
 * @param {{ uppercase?: boolean, stripLeadingZeros?: boolean, dateFormat?: string }} [options]
 * @returns {string}
 */
function normalizeValue(value, options = {}) {
  const { uppercase = true, stripLeadingZeros = false } = options;

  if (value === null || value === undefined) return '';

  let v = value instanceof Date ? formatDate(value) : value;
  v = String(v);

  // remove caracteres invisíveis (zero-width space, BOM, nbsp) comuns em exports SAP
  v = v.replace(INVISIBLE_CHARS_REGEX, '');

  // trim + colapsa espaços múltiplos
  v = v.trim().replace(/\s+/g, ' ');

  if (uppercase) v = v.toUpperCase();

  if (stripLeadingZeros && /^0*\d+$/.test(v)) {
    v = v.replace(/^0+(?=\d)/, '');
  }

  return v;
}

/**
 * Formata uma data para um formato canônico (evita divergência 01/02/2026 vs 2026-02-01).
 * @param {Date} date
 * @param {string} [format='YYYY-MM-DD']
 */
function formatDate(date, format = 'YYYY-MM-DD') {
  if (Number.isNaN(date.getTime())) return '';
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return format === 'YYYY-MM-DD' ? `${yyyy}-${mm}-${dd}` : `${dd}/${mm}/${yyyy}`;
}

/**
 * Normaliza todos os campos de um registro de uma vez, respeitando overrides por campo.
 * @param {Record<string, any>} fields
 * @param {Record<string, object>} [fieldOptions] configuração opcional por nome de campo
 * @returns {Record<string, string>}
 */
function normalizeRecordFields(fields, fieldOptions = {}) {
  const normalized = {};
  for (const [key, value] of Object.entries(fields || {})) {
    normalized[key] = normalizeValue(value, fieldOptions[key]);
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// core/ruleEngine (funções puras)
// ---------------------------------------------------------------------------
function resolveMapping(rules, field) {
  if (!rules?.fieldMappings) return null;
  // suporta tanto chave = nome do campo quanto fieldMappings com eccField/s4Field explícitos
  if (rules.fieldMappings[field]) return rules.fieldMappings[field];
  return Object.values(rules.fieldMappings).find(
    (m) => m.eccField === field || m.s4Field === field || m.originField === field
  ) || null;
}

/**
 * Dado um valor de origem já normalizado, retorna a lista de valores de destino
 * aceitáveis segundo o De/Para, ou null se não houver regra para esse valor.
 * @param {object|null} mapping
 * @param {string} sourceNormalizedValue
 * @returns {string[]|null}
 */
function acceptableTargets(mapping, sourceNormalizedValue) {
  if (!mapping?.map) return null;
  const target = mapping.map[sourceNormalizedValue];
  if (target === undefined) return null;
  const arr = Array.isArray(target) ? target : [target];
  // valores do JSON já vêm sem normalização garantida — normaliza para comparação segura
  return arr.map((t) => (t === null ? null : normalizeValue(t)));
}

// ---------------------------------------------------------------------------
// core/matchingEngine
// ---------------------------------------------------------------------------
// core/matchingEngine.js
// -----------------------------------------------------------------------------
// Resolve o problema conhecido do V1: comparação de tabelas com múltiplos
// registros por identificador (ex.: KNVV — um Business Partner com vários
// registros de organização de vendas/canal/setor).
//
// V1 comparava por POSIÇÃO da linha na tabela HTML → falso positivo sempre que
// havia mais de um registro por cliente.
//
// V2 nunca compara por posição. A estratégia tem DUAS fases:
//
//   FASE 1 — casamento pela chave composta completa (config/entities.json),
//   considerando que um campo da chave pode ter sido convertido via De/Para
//   (ex.: VKORG "3000" → "BR10") e que essa conversão pode ser AMBÍGUA (um
//   valor de origem pode virar mais de um valor de destino — ex.: VKORG "11"
//   pode ser "50" OU "90"; se os dois existirem no destino, os dois são
//   comparados, gerando 2 pares para o mesmo registro de origem).
//
//   FASE 2 — "resgate": registros de destino que sobraram da fase 1 (nenhuma
//   assinatura bateu) mas que têm os campos ESTÁVEIS da chave (os que NÃO
//   têm regra De/Para) idênticos a algum registro de origem do mesmo cliente
//   são pareados mesmo assim. Isso cobre o caso em que o valor convertido
//   veio ERRADO (ex.: origem VTWEG "11" deveria virar "30" ou "50", mas o
//   destino tem "40") — em vez de sumir como "sem correspondência", o par é
//   formado e a comparação campo a campo (fora deste arquivo) naturalmente
//   marca esse campo específico como erro, sem afetar as outras linhas do
//   mesmo cliente que bateram certinho.
// -----------------------------------------------------------------------------


const SEP = '\u241F'; // separador de unidade — não aparece em dados reais

/**
 * Indexa registros por identificador em O(n). Nunca faz busca linear.
 * @param {{id: string, fields: object}[]} records
 * @returns {Map<string, object[]>}
 */
function indexById(records) {
  const map = new Map();
  for (const record of records) {
    const id = normalizeValue(record.id);
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(record);
  }
  return map;
}

/**
 * Faz o matching entre dois grupos de registros que pertencem ao MESMO identificador.
 * Suporta 1:1, 1:N, N:1 e N:N.
 *
 * @param {object[]} originGroup
 * @param {object[]} destGroup
 * @param {{ keyFields?: string[], rules?: object|null }} options
 * @returns {{ pairs: {origin:object, dest:object}[], unmatchedOrigin: object[], unmatchedDest: object[] }}
 */
function matchGroups(originGroup, destGroup, { keyFields, rules } = {}) {
  // Pool de destino com controle de "já usado" — cada registro serve para 1 correspondência
  const destPool = destGroup.map((record) => ({ record, used: false }));

  if (keyFields && keyFields.length) {
    return matchByCompositeKey(originGroup, destPool, keyFields, rules);
  }
  return matchGeneric(originGroup, destPool, rules);
}

// ---------------------------------------------------------------------------
// Estratégia com chave composta configurada (ex.: KNVV: KUNNR+VKORG+VTWEG+SPART)
// ---------------------------------------------------------------------------
function matchByCompositeKey(originGroup, destPool, keyFields, rules) {
  const destIndex = buildIndex(destPool, (entry) => buildSignature(entry.record, keyFields));

  const pairs = [];
  const unmatchedOrigin = [];

  // --- FASE 1: assinatura completa (literal + todas as alternativas De/Para) ---
  for (const origin of originGroup) {
    const candidateSignatures = buildCandidateSignatures(origin, keyFields, rules);

    // IMPORTANTE: percorremos TODAS as assinaturas candidatas, sem parar na
    // primeira que encontrar correspondência — necessário quando o De/Para é
    // ambíguo (um valor de origem pode virar mais de um valor de destino).
    // A exclusão "já usado" continua valendo DENTRO de cada assinatura (se
    // houver mais de um registro de destino empatado na mesma assinatura,
    // cada um só entra em um par), mas não impede que o mesmo registro de
    // origem seja comparado com registros de destino de assinaturas diferentes.
    let matchedAny = false;
    for (const sig of candidateSignatures) {
      const bucket = destIndex.get(sig);
      if (!bucket) continue;
      const freeEntry = bucket.find((e) => !e.used);
      if (!freeEntry) continue;
      freeEntry.used = true;
      pairs.push({ origin, dest: freeEntry.record });
      matchedAny = true;
    }

    if (!matchedAny) unmatchedOrigin.push(origin);
  }

  // --- FASE 2: resgate por campos estáveis (sem regra De/Para) ---
  // Só faz sentido rodar se existe pelo menos 1 campo estável para ancorar o
  // pareamento (senão não temos como saber "a quem" o registro pertence).
  const mappedFields = new Set(keyFields.filter((f) => resolveMapping(rules, f)?.map));
  const stableFields = keyFields.filter((f) => !mappedFields.has(f));

  if (stableFields.length && mappedFields.size) {
    const stableOriginIndex = buildIndex(
      originGroup.map((record) => ({ record, used: false })),
      (entry) => buildSignature(entry.record, stableFields)
    );

    for (const destEntry of destPool) {
      if (destEntry.used) continue;
      const stableSig = buildSignature(destEntry.record, stableFields);
      const candidates = stableOriginIndex.get(stableSig);
      if (!candidates || !candidates.length) continue;

      const originEntry = candidates[0]; // qualquer um serve como referência de comparação
      destEntry.used = true;
      pairs.push({ origin: originEntry.record, dest: destEntry.record });

      // Esse registro de origem passou a ter pelo menos um par — não é mais
      // "sem correspondência" (mesmo que o par tenha erro no campo convertido).
      const idx = unmatchedOrigin.indexOf(originEntry.record);
      if (idx !== -1) unmatchedOrigin.splice(idx, 1);
    }
  }

  const unmatchedDest = destPool.filter((e) => !e.used).map((e) => e.record);
  return { pairs, unmatchedOrigin, unmatchedDest };
}

/**
 * Gera todas as assinaturas candidatas para um registro de origem: a
 * assinatura literal, mais todas as combinações possíveis considerando o
 * De/Para de cada campo da chave (inclusive quando um campo é ambíguo e tem
 * mais de um valor de destino aceitável).
 */
function buildCandidateSignatures(origin, keyFields, rules) {
  const literalSig = buildSignature(origin, keyFields);
  const alternativesPerField = keyFields.map((field) => {
    const norm = normalizeValue(origin.fields[field]);
    const mapping = resolveMapping(rules, field);
    const targets = acceptableTargets(mapping, norm);
    return targets ? uniq([norm, ...targets.map((t) => t ?? '')]) : [norm];
  });
  return uniq([literalSig, ...cartesianJoin(alternativesPerField)]);
}

// ---------------------------------------------------------------------------
// Estratégia genérica (entidade sem chave composta configurada): matching
// guloso maximizando a quantidade de campos coincidentes. Ainda O(n*m) dentro
// do grupo do mesmo ID (grupos costumam ser pequenos — poucos registros por
// cliente), nunca O(n*m) no dataset inteiro.
// ---------------------------------------------------------------------------
function matchGeneric(originGroup, destPool, rules) {
  const pairs = [];
  const unmatchedOrigin = [];

  for (const origin of originGroup) {
    let best = null;
    let bestScore = -1;

    for (const entry of destPool) {
      if (entry.used) continue;
      const score = scoreFieldAgreement(origin, entry.record, rules);
      if (score > bestScore) {
        bestScore = score;
        best = entry;
      }
    }

    if (best && bestScore > 0) {
      best.used = true;
      pairs.push({ origin, dest: best.record });
    } else {
      unmatchedOrigin.push(origin);
    }
  }

  const unmatchedDest = destPool.filter((e) => !e.used).map((e) => e.record);
  return { pairs, unmatchedOrigin, unmatchedDest };
}

function scoreFieldAgreement(origin, dest, rules) {
  const fields = new Set([...Object.keys(origin.fields), ...Object.keys(dest.fields)]);
  let score = 0;
  for (const field of fields) {
    const a = normalizeValue(origin.fields[field]);
    const b = normalizeValue(dest.fields[field]);
    if (a === b) {
      score++;
      continue;
    }
    const targets = acceptableTargets(resolveMapping(rules, field), a);
    if (targets && targets.includes(b)) score++;
  }
  return score;
}

function buildIndex(entries, signatureFn) {
  const index = new Map();
  entries.forEach((entry) => {
    const sig = signatureFn(entry);
    if (!index.has(sig)) index.set(sig, []);
    index.get(sig).push(entry);
  });
  return index;
}

function buildSignature(record, keyFields) {
  return keyFields.map((f) => normalizeValue(record.fields[f])).join(SEP);
}

function cartesianJoin(arrays) {
  return arrays.reduce((acc, curr) => acc.flatMap((a) => curr.map((c) => (a ? `${a}${SEP}${c}` : c))), ['']);
}

function uniq(arr) {
  return [...new Set(arr)];
}

// ---------------------------------------------------------------------------
// core/validationEngine
// ---------------------------------------------------------------------------
// core/validationEngine.js
// -----------------------------------------------------------------------------
// O coração do sistema. ZERO dependência de interface: recebe dois datasets já
// no formato comum ({id, fields}) + configuração, devolve um objeto de
// resultado. Nunca atualiza HTML. Roda inteiro dentro do Web Worker.
//
// IMPORTANTE: as regras De/Para (`rules`) e as regras de valor fixo
// (`fixedValueRules`) chegam AQUI JÁ RESOLVIDAS pelo chamador — este módulo
// não faz mais fetch() nem lê localStorage. Isso é proposital: localStorage
// não existe dentro de um Web Worker, então a resolução (arquivo JSON +
// eventuais regras salvas pelo usuário) precisa acontecer na thread
// principal (ver ui/uploadController.js / core/ruleEngine.js) antes de
// chamar runValidation.
// -----------------------------------------------------------------------------


/**
 * @param {object} params
 * @param {{id:string, fields:object}[]} params.originRecords
 * @param {{id:string, fields:object}[]} params.destRecords
 * @param {string} params.entityName
 * @param {object|null} params.rules regras De/Para já resolvidas (ou null p/ comparação literal)
 * @param {Record<string,string>|null} [params.fixedValueRules] campo -> valor fixo esperado no destino
 * @param {{ primaryKey?: string[] }} [params.entityConfig]
 * @param {string[]|null} [params.fieldFilter] campos a analisar (null/[] = todos)
 * @param {(progress:{stage:string, percent:number})=>void} [params.onProgress]
 */
async function runValidation({
  originRecords,
  destRecords,
  entityName,
  rules,
  fixedValueRules = null,
  entityConfig,
  fieldFilter = null,
  onProgress = () => {},
}) {
  const startedAt = performance.now();

  onProgress({ stage: 'indexing', percent: 15 });
  const originIndex = indexById(originRecords); // O(1) lookup, nunca varre o arquivo inteiro
  const destIndex = indexById(destRecords);
  const allIds = new Set([...originIndex.keys(), ...destIndex.keys()]);

  const keyFields = entityConfig?.primaryKey || null;
  const fieldFilterSet = fieldFilter && fieldFilter.length ? new Set(fieldFilter.map(normalizeFieldName)) : null;

  if (fieldFilterSet) {
    validateFieldFilter(fieldFilter, originRecords, destRecords);
  }
  if (keyFields && keyFields.length) {
    validatePrimaryKeyFields(keyFields, originRecords, destRecords);
  }

  // Regras de valor fixo aceitam MAIS DE UM valor válido por campo (ex.:
  // TAXKD pode ser "1" OU "2" no destino) — por isso sempre normalizamos
  // para array aqui, mesmo que só tenha 1 valor.
  const fixedRulesMap = new Map(
    Object.entries(fixedValueRules || {}).map(([f, v]) => [normalizeFieldName(f), Array.isArray(v) ? v : [v]])
  );

  const fieldStats = new Map(); // field -> { ok, dexpara, error, affectedIds:Set }
  const divergences = [];
  const dexParaApplications = [];
  const validRecords = [];
  const invalidRecords = [];
  const clientStats = new Map(); // id -> { hasError, hasUnmatchedLeftover, matchedAny }

  let comparedPairs = 0;
  let unmatchedOriginCount = 0;
  let unmatchedDestCount = 0;
  let processed = 0;
  const total = allIds.size || 1;
  const YIELD_EVERY = 500; // permite UI/worker respirarem entre lotes

  onProgress({ stage: 'comparing', percent: 20 });

  for (const id of allIds) {
    const client = ensureClient(clientStats, id);
    const originGroup = originIndex.get(id) || [];
    const destGroup = destIndex.get(id) || [];
    client.hasOrigin = originGroup.length > 0;
    client.hasDest = destGroup.length > 0;

    if (!originGroup.length || !destGroup.length) {
      client.hasUnmatchedLeftover = true;
      unmatchedOriginCount += originGroup.length;
      unmatchedDestCount += destGroup.length;
      processed++;
      continue;
    }

    const { pairs, unmatchedOrigin, unmatchedDest } = matchGroups(originGroup, destGroup, { keyFields, rules });
    if (unmatchedOrigin.length || unmatchedDest.length) client.hasUnmatchedLeftover = true;
    unmatchedOriginCount += unmatchedOrigin.length;
    unmatchedDestCount += unmatchedDest.length;

    let pairIndex = 0;
    for (const { origin, dest } of pairs) {
      client.matchedAny = true;
      comparedPairs++;
      // Chave única do PAR (linha) dentro do cliente — necessária pra poder
      // validar manualmente UMA divergência específica (cliente+campo+linha)
      // sem "vazar" pra outras divergências do mesmo cliente em outro campo
      // ou outra linha (ex.: KNVV com várias organizações de vendas).
      const pairKey = `${id}#${pairIndex++}`;

      let fieldNames = [...new Set([...Object.keys(origin.fields), ...Object.keys(dest.fields)])];
      if (fieldFilterSet) fieldNames = fieldNames.filter((f) => fieldFilterSet.has(normalizeFieldName(f)));

      let errorFields = 0;
      let dexparaFields = 0;
      let okFields = 0;
      const comparedFieldValues = []; // {field, origin, dest, status, source, pairKey} — prova para a exportação/aba de válidos

      for (const field of fieldNames) {
        const originValue = origin.fields[field];
        const destValue = dest.fields[field];
        const fixedExpectedList = fixedRulesMap.get(normalizeFieldName(field));

        let status;
        let source = 'literal'; // 'literal' | 'dexpara' | 'valorFixo' — usado na aba "Clientes validados"
        if (fixedExpectedList !== undefined) {
          // Regra de valor fixo: o destino tem que bater com QUALQUER UM dos
          // valores constantes configurados para esse campo, independente do
          // que veio na origem (ex.: categoria de imposto sempre "1" ou "2").
          const destNorm = normalizeValue(destValue);
          status = fixedExpectedList.some((v) => normalizeValue(v) === destNorm) ? 'ok' : 'error';
          source = 'valorFixo';
        } else {
          status = compareField(originValue, destValue, resolveMapping(rules, field));
          if (status === 'dexpara') source = 'dexpara';
        }

        bumpFieldStats(fieldStats, field, status, id);
        comparedFieldValues.push({ field, origin: originValue ?? '', dest: destValue ?? '', status, source, pairKey });

        if (status === 'ok') okFields++;
        else if (status === 'dexpara') dexparaFields++;
        else errorFields++;

        if (status === 'dexpara') {
          dexParaApplications.push({ id, field, origin: originValue ?? '', dest: destValue ?? '' });
        }

        // DexPara resolvido = campo validado, não é mais listado como
        // divergência (nem na tabela do dashboard, nem na exportação).
        if (status === 'error') {
          divergences.push({
            id,
            field,
            origin: originValue ?? '',
            dest: destValue ?? '',
            status,
            isEmpty: isBlank(originValue) || isBlank(destValue),
            fixedRuleExpected: fixedExpectedList ?? null,
            suggestedAction: buildSuggestedAction({
              fixedExpectedList,
              rules,
              field,
              originValue,
            }),
            pairKey,
            divKey: `${pairKey}::${field}`,
          });
        }
      }

      if (errorFields > 0) {
        client.hasError = true;
        invalidRecords.push({ id, pairKey, fieldsChecked: fieldNames.length, okFields, dexparaFields, errorFields, fields: comparedFieldValues });
      } else {
        validRecords.push({ id, pairKey, fieldsValidated: fieldNames.length, dexparaFields, fields: comparedFieldValues });
      }
    }

    processed++;
    if (processed % YIELD_EVERY === 0) {
      onProgress({ stage: 'comparing', percent: 20 + Math.round((processed / total) * 70) });
      await yieldToEventLoop();
    }
  }

  onProgress({ stage: 'summarizing', percent: 95 });
  const elapsedMs = performance.now() - startedAt;

  const result = buildResult({
    entityName,
    originRecords,
    destRecords,
    comparedPairs,
    unmatchedOriginCount,
    unmatchedDestCount,
    fieldStats,
    divergences,
    dexParaApplications,
    validRecords,
    invalidRecords,
    clientStats,
    elapsedMs,
    usedRules: Boolean(rules),
    appliedFieldFilter: fieldFilterSet ? fieldFilter : null,
    appliedFixedRules: fixedRulesMap.size ? Object.fromEntries(fixedRulesMap) : null,
  });

  console.info(`Validação de ${entityName} concluída em ${Math.round(elapsedMs)}ms`, result.summary);
  onProgress({ stage: 'done', percent: 100 });
  return result;
}

/**
 * Compara um par de valores (já brutos) aplicando normalização e De/Para.
 * Portado do V1 (validation.js/compareTables) como função pura.
 * @returns {'ok'|'dexpara'|'error'}
 */
function compareField(originValue, destValue, mapping) {
  const a = normalizeValue(originValue);
  const b = normalizeValue(destValue);

  if (a === b) return 'ok';

  // Regra de negócio: 0 e vazio/null são considerados equivalentes, nas duas
  // direções (origem=0 & destino vazio, ou origem vazio & destino=0). Não é
  // divergência.
  const originBlank = isBlank(originValue);
  const destBlank = isBlank(destValue);
  if ((a === '0' && destBlank) || (originBlank && b === '0')) return 'ok';

  const targets = acceptableTargets(mapping, a);
  if (targets) {
    const destIsEmpty = destValue === null || destValue === undefined || destValue === '';
    if (destIsEmpty && targets.includes(null)) return 'dexpara';
    if (targets.includes(b)) return 'dexpara';
  }

  return 'error';
}

function isBlank(value) {
  return value === null || value === undefined || String(value).trim() === '';
}

/**
 * Sugere o que preencher no destino pra corrigir uma divergência — usado
 * para PRÉ-PREENCHER a coluna "Ação" na exportação de divergências (a
 * pessoa que recebe a planilha ainda pode editar, mas já sai com uma
 * sugestão pronta em vez de célula em branco):
 *   1) regra de valor fixo -> "Preencher com: <valor(es)>"
 *   2) regra De/Para com alvo conhecido pra esse valor de origem -> "Aplicar De/Para: <alvo(s)>"
 *   3) nenhuma regra -> "Copiar valor da origem: <valor>"
 */
function buildSuggestedAction({ fixedExpectedList, rules, field, originValue }) {
  if (fixedExpectedList !== undefined) {
    const values = fixedExpectedList.map((v) => (v === '' ? '(vazio/nulo)' : v));
    return `Preencher com: ${values.join(' ou ')}`;
  }

  const mapping = resolveMapping(rules, field);
  const targets = acceptableTargets(mapping, normalizeValue(originValue));
  if (targets && targets.length) {
    const values = targets.map((v) => (v === null ? '(vazio/nulo)' : v));
    return `Aplicar De/Para: ${values.join(' ou ')}`;
  }

  return `Copiar valor da origem: ${originValue ?? ''}`;
}

function classifyUnmatchedClient(id, cs) {
  if (cs.hasOrigin && !cs.hasDest) {
    return {
      id,
      foundIn: 'Origem (ECC)',
      missingFrom: 'Destino (S/4)',
      reason: 'Cliente não encontrado no arquivo de destino',
    };
  }
  if (!cs.hasOrigin && cs.hasDest) {
    return {
      id,
      foundIn: 'Destino (S/4)',
      missingFrom: 'Origem (ECC)',
      reason: 'Cliente não encontrado no arquivo de origem',
    };
  }
  // Existe em ambos os arquivos, mas parte dos registros (linhas) do cliente
  // não encontrou correspondência para comparação (ex.: entidade com chave
  // composta, como KNVV, onde uma organização de vendas só existe de um lado).
  return {
    id,
    foundIn: 'Origem e Destino',
    missingFrom: 'Parcial',
    reason: 'Cliente encontrado nos dois arquivos, mas parte dos registros (linhas) não encontrou correspondência para comparação',
  };
}

function ensureClient(clientStats, id) {
  if (!clientStats.has(id)) clientStats.set(id, { hasError: false, hasUnmatchedLeftover: false, matchedAny: false, hasOrigin: false, hasDest: false });
  return clientStats.get(id);
}

function normalizeFieldName(f) {
  return f.trim().toUpperCase();
}

/**
 * Confere se os campos digitados no filtro de análise realmente existem nos
 * dados importados. Sem isso, um nome digitado errado (ex.: "NAMEEE1" em vez
 * de "NAME1") faz o filtro não bater com nenhuma coluna real — os registros
 * ficam com zero campos comparados e, por não terem nenhum erro, acabam
 * marcados como "válidos" incorretamente. Falha cedo, com uma mensagem clara,
 * em vez de processar tudo e devolver um resultado enganoso.
 */
function validateFieldFilter(fieldFilter, originRecords, destRecords) {
  const knownFields = collectKnownFields(originRecords, destRecords);
  const missing = fieldFilter.filter((f) => !knownFields.has(normalizeFieldName(f)));
  if (missing.length) {
    const available = [...knownFields].sort().join(', ');
    throw new Error(
      `O(s) campo(s) do filtro não existe(m) nos arquivos importados: ${missing.join(', ')}. ` +
        `Confira o nome exato da coluna (maiúsculas/minúsculas não importam, mas a grafia sim). ` +
        `Colunas encontradas nos arquivos: ${available || '(nenhuma)'}.`
    );
  }
}

/**
 * Confere se os campos da CHAVE COMPOSTA configurada para a entidade
 * realmente existem nos dados importados. Se a chave configurada usa um
 * campo que não existe no arquivo (ex.: entidade sem regras testadas ainda,
 * como KNB5), o pareamento falha silenciosamente e tudo aparece como "sem
 * correspondência" sem nenhuma explicação — por isso essa checagem existe.
 */
function validatePrimaryKeyFields(keyFields, originRecords, destRecords) {
  const knownFields = collectKnownFields(originRecords, destRecords);
  const missing = keyFields.filter((f) => !knownFields.has(normalizeFieldName(f)));
  if (missing.length) {
    const available = [...knownFields].sort().join(', ');
    throw new Error(
      `A chave composta configurada para esta entidade usa o(s) campo(s) ${missing.join(', ')}, que não ` +
        `foi(ram) encontrado(s) nos arquivos importados — por isso nenhum registro consegue ser pareado ` +
        `corretamente (tudo aparece como "sem correspondência"). Ajuste a configuração da entidade (ou use ` +
        `"Outra entidade" com os campos certos da chave). Colunas encontradas nos arquivos: ${available || '(nenhuma)'}.`
    );
  }
}

function collectKnownFields(originRecords, destRecords) {
  const knownFields = new Set();
  for (const r of originRecords.slice(0, 50)) {
    Object.keys(r.fields).forEach((f) => knownFields.add(normalizeFieldName(f)));
  }
  for (const r of destRecords.slice(0, 50)) {
    Object.keys(r.fields).forEach((f) => knownFields.add(normalizeFieldName(f)));
  }
  return knownFields;
}

function bumpFieldStats(fieldStats, field, status, id) {
  if (!fieldStats.has(field)) fieldStats.set(field, { ok: 0, dexpara: 0, error: 0, affectedIds: new Set() });
  const stat = fieldStats.get(field);
  stat[status]++;
  if (status === 'error') stat.affectedIds.add(id);
}

function buildResult({
  entityName,
  originRecords,
  destRecords,
  comparedPairs,
  unmatchedOriginCount,
  unmatchedDestCount,
  fieldStats,
  divergences,
  dexParaApplications,
  validRecords,
  invalidRecords,
  clientStats,
  elapsedMs,
  usedRules,
  appliedFieldFilter,
  appliedFixedRules,
}) {
  let ok = 0;
  let dexpara = 0;
  let error = 0;
  const fieldBreakdown = [];

  for (const [field, stat] of fieldStats.entries()) {
    ok += stat.ok;
    dexpara += stat.dexpara;
    error += stat.error;
    const totalField = stat.ok + stat.dexpara + stat.error;
    fieldBreakdown.push({
      field,
      ok: stat.ok,
      dexpara: stat.dexpara,
      error: stat.error,
      affectedRecords: stat.affectedIds.size,
      successRate: totalField ? Number((((stat.ok + stat.dexpara) / totalField) * 100).toFixed(1)) : 100,
    });
  }

  let clientsValid = 0;
  let clientsWithError = 0;
  let clientsUnmatched = 0;
  const unmatchedClients = [];

  for (const [id, cs] of clientStats.entries()) {
    if (cs.hasError) {
      clientsWithError++;
      continue;
    }
    if (cs.hasUnmatchedLeftover || !cs.matchedAny) {
      clientsUnmatched++;
      unmatchedClients.push(classifyUnmatchedClient(id, cs));
      continue;
    }
    clientsValid++;
  }

  const totalFieldsAnalyzed = ok + dexpara + error;
  const validFields = ok + dexpara;

  // TODOS os campos com pelo menos 1 erro, ordenados do mais crítico ao menos
  // crítico (por quantidade de CLIENTES afetados) — sem limite de quantidade,
  // o gráfico de barras do dashboard mostra todos.
  const topCriticalFields = [...fieldBreakdown]
    .filter((f) => f.error > 0)
    .sort((a, b) => b.affectedRecords - a.affectedRecords || b.error - a.error);
  const topDexParaFields = [...fieldBreakdown].sort((a, b) => b.dexpara - a.dexpara).slice(0, 10);

  const clientsWithDexPara = new Set(dexParaApplications.map((d) => d.id)).size;

  return {
    entityName,
    generatedAt: new Date().toISOString(),
    appliedFieldFilter,
    appliedFixedRules,
    fieldsAnalyzed: fieldBreakdown.map((f) => f.field).sort(),
    summary: {
      originRecordCount: originRecords.length,
      destRecordCount: destRecords.length,
      comparedPairs,
      unmatchedOriginCount,
      unmatchedDestCount,
      totalFieldsAnalyzed,
      validFields,
      invalidFields: error,
      // Quantidade de CAMPOS distintos (ex.: VKORG, NAME1) que apresentaram
      // erro em pelo menos 1 linha — não é a quantidade de linhas/ocorrências.
      fieldsWithErrorsCount: topCriticalFields.length,
      successRate: totalFieldsAnalyzed ? Number(((validFields / totalFieldsAnalyzed) * 100).toFixed(1)) : 100,
      elapsedMs: Math.round(elapsedMs),
      recordsValid: validRecords.length,
      recordsInvalid: invalidRecords.length,
      recordSuccessRate:
        validRecords.length + invalidRecords.length
          ? Number(((validRecords.length / (validRecords.length + invalidRecords.length)) * 100).toFixed(1))
          : 100,
      clientsTotal: clientStats.size,
      clientsValid,
      clientsWithError,
      clientsUnmatched,
      clientsWithDexPara,
      // Taxa de sucesso = válidos / (válidos + com divergência). Clientes sem
      // correspondência NÃO entram no denominador — não houve comparação real.
      clientSuccessRate: clientsValid + clientsWithError ? Number(((clientsValid / (clientsValid + clientsWithError)) * 100).toFixed(1)) : 100,
    },
    dexPara: {
      used: usedRules,
      literalMatches: ok,
      dexParaMatches: dexpara,
      percentResolvedByDexPara: ok + dexpara ? Number(((dexpara / (ok + dexpara)) * 100).toFixed(1)) : 0,
      topFields: topDexParaFields,
    },
    fieldBreakdown: fieldBreakdown.sort((a, b) => a.field.localeCompare(b.field)),
    topCriticalFields,
    divergences,
    dexParaApplications,
    validRecords,
    invalidRecords,
    unmatchedClients,
  };
}

function yieldToEventLoop() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// ---------------------------------------------------------------------------
// importers (usam XLSX/Papa globais, carregados via importScripts acima;
// encoding.js detecta UTF-8 x Windows-1252 automaticamente pro CSV)
// ---------------------------------------------------------------------------
// importers/encoding.js
// -----------------------------------------------------------------------------
// Detecta automaticamente se um arquivo de texto (CSV) está em UTF-8 ou em
// Windows-1252/ISO-8859-1 (a codificação "ANSI" que o Excel usa por padrão
// ao exportar CSV no Brasil/Europa) — sem isso, acentos (ã, ç, é, õ...)
// viravam caracteres estranhos, porque o navegador sempre assume UTF-8.
// -----------------------------------------------------------------------------

/**
 * @param {ArrayBuffer} buffer
 * @returns {string} texto decodificado corretamente
 */
function decodeTextAutoDetect(buffer) {
  try {
    // { fatal: true } faz o decoder LANÇAR erro se encontrar uma sequência de
    // bytes que não é UTF-8 válido — é assim que detectamos que não é UTF-8.
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    // Não é UTF-8 válido. Windows-1252 é a aposta mais segura pra CSV
    // exportado do Excel em português/europeu — e nunca falha, porque é uma
    // codificação de 1 byte que cobre os 256 valores possíveis.
    return new TextDecoder('windows-1252').decode(buffer);
  }
}

// importers/common.js
// -----------------------------------------------------------------------------
// Qualquer importador (Excel, CSV, API, futuro conector) converte suas linhas
// brutas para o MESMO formato antes de entregar ao motor de validação:
//   { id: string, fields: Record<string, any> }
// O motor de validação NUNCA sabe de onde os dados vieram.
// -----------------------------------------------------------------------------

/**
 * @param {Record<string, any>[]} rows linhas já como objetos (linha -> {coluna: valor})
 * @param {string} idField nome da coluna/propriedade que representa o identificador
 * @returns {{id:string, fields:object}[]}
 */
function toRecords(rows, idField) {
  const records = [];
  for (const row of rows) {
    const fields = cleanRow(row);
    const hasData = Object.values(fields).some((v) => v !== null && v !== '');
    if (!hasData) continue; // ignora linhas totalmente vazias

    const rawId = fields[idField];
    if (rawId === undefined || rawId === null || rawId === '') continue; // sem ID -> não entra no dataset

    records.push({ id: String(rawId), fields });
  }
  return records;
}

/**
 * Remove colunas sem nome válido (comum em exports Excel: "__EMPTY", "__EMPTY_1"...).
 */
function cleanRow(row) {
  const out = {};
  for (const [key, value] of Object.entries(row || {})) {
    if (!key || key.toString().trim() === '' || key.toString().startsWith('__EMPTY')) continue;
    out[key] = value;
  }
  return out;
}

// importers/excelImporter.js
// -----------------------------------------------------------------------------
// Reaproveita a lógica de leitura do V1 (js/upload.js -> readExcel), só que
// agora usa file.arrayBuffer() (API baseada em Promise) e roda dentro do
// Web Worker, para não travar a interface enquanto lê arquivos grandes.
// -----------------------------------------------------------------------------


/**
 * @param {File} file
 * @param {string} idField coluna que representa o identificador (ex.: KUNNR)
 * @returns {Promise<{id:string, fields:object}[]>}
 */
async function importExcel(file, idField) {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array' });
  const firstSheetName = workbook.SheetNames[0];
  const sheet = workbook.Sheets[firstSheetName];
  const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
  return toRecords(rows, idField);
}

// importers/csvImporter.js
// -----------------------------------------------------------------------------
// Novo conector (não existia no V1). Mesma saída padronizada dos demais
// importadores — o motor de validação não diferencia CSV de Excel ou API.
//
// ENCODING: file.text() do navegador SEMPRE decodifica como UTF-8, sem opção
// de trocar — mas CSVs exportados do Excel no Brasil/Europa costumam vir em
// Windows-1252/ISO-8859-1 (ANSI), não UTF-8. Isso gerava caracteres estranhos
// em acentos (ã, ç, é, õ...). Por isso lemos o arquivo como bytes brutos e
// detectamos o encoding: se decodificar como UTF-8 válido, usamos UTF-8; se
// não (sequência de bytes inválida para UTF-8), caímos para Windows-1252, que
// nunca falha (é uma codificação de 1 byte, cobre todos os 256 valores).
// -----------------------------------------------------------------------------


/**
 * @param {File} file
 * @param {string} idField
 * @returns {Promise<{id:string, fields:object}[]>}
 */
async function importCsv(file, idField) {
  const buffer = await file.arrayBuffer();
  const text = decodeTextAutoDetect(buffer);

  const parsed = Papa.parse(text, {
    header: true,
    skipEmptyLines: true,
    dynamicTyping: false,
    transformHeader: (h) => h.trim(),
  });

  if (parsed.errors?.length) {
    // Erros de parsing não fatais (ex.: linha com nº de colunas diferente) só viram aviso,
    // continuamos com o que foi possível ler.
    console.warn('[Validador] Avisos ao ler CSV:', parsed.errors.slice(0, 5));
  }

  return toRecords(parsed.data, idField);
}

// importers/apiImporter.js
// -----------------------------------------------------------------------------
// Novo conector: consome um endpoint REST (GET) e converte para o modelo
// interno comum. A origem da API pode retornar um array direto, ou um objeto
// com o array em uma propriedade (ex.: { data: [...] }) — configurável via
// `arrayPath`.
// -----------------------------------------------------------------------------

/**
 * @param {string} url
 * @param {string} idField propriedade do JSON que representa o identificador
 * @param {{ headers?: object, arrayPath?: string }} [options]
 * @returns {Promise<{id:string, fields:object}[]>}
 */
async function importApi(url, idField, options = {}) {
  let response;
  try {
    response = await fetch(url, { method: 'GET', headers: options.headers || {} });
  } catch (err) {
    throw new Error(`Não foi possível conectar à API (${url}): ${err.message}`);
  }

  if (!response.ok) {
    throw new Error(`API retornou ${response.status} ${response.statusText} (${url})`);
  }

  let json;
  try {
    json = await response.json();
  } catch {
    throw new Error(`Resposta da API em ${url} não é um JSON válido.`);
  }

  const rows = Array.isArray(json) ? json : getByPath(json, options.arrayPath) || json.data || json.results || json.value;

  if (!Array.isArray(rows)) {
    throw new Error(
      `Não foi possível localizar uma lista de registros na resposta da API. Informe "arrayPath" apontando para o array (ex.: "data.items").`
    );
  }

  const records = [];
  for (const row of rows) {
    const rawId = row?.[idField];
    if (rawId === undefined || rawId === null || rawId === '') continue;
    records.push({ id: String(rawId), fields: row });
  }
  return records;
}

function getByPath(obj, path) {
  if (!path) return undefined;
  return path.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

// importers/importerFactory.js
// -----------------------------------------------------------------------------
// Ponto único de entrada para importação. O motor de validação nunca importa
// excelImporter/csvImporter/apiImporter diretamente — sempre passa por aqui.
// Adicionar um novo conector = adicionar um novo `case`, sem tocar no motor.
// -----------------------------------------------------------------------------


/**
 * @param {{ type: 'excel'|'csv'|'api', file?: File, url?: string, idField: string, options?: object }} source
 * @returns {Promise<{id:string, fields:object}[]>}
 */
async function importData(source) {
  switch (source.type) {
    case 'excel':
      return importExcel(source.file, source.idField);
    case 'csv':
      return importCsv(source.file, source.idField);
    case 'api':
      return importApi(source.url, source.idField, source.options);
    default:
      throw new Error(`Tipo de origem de dados desconhecido: "${source.type}"`);
  }
}


// ---------------------------------------------------------------------------
// mensageria
// ---------------------------------------------------------------------------
self.onmessage = async (event) => {
  const { originSource, destSource, entityName, rules, fixedValueRules, entityConfig, fieldFilter } = event.data;
  try {
    post({ type: 'progress', stage: 'import', percent: 2, message: 'Lendo origem...' });
    const originRecords = await importData(originSource);
    post({ type: 'progress', stage: 'import', percent: 8, message: 'Lendo destino...' });
    const destRecords = await importData(destSource);

    if (!originRecords.length) throw new Error('Nenhum registro válido encontrado na origem (verifique o campo de ID selecionado).');
    if (!destRecords.length) throw new Error('Nenhum registro válido encontrado no destino (verifique o campo de ID selecionado).');

    const result = await runValidation({
      originRecords, destRecords, entityName, rules, fixedValueRules, entityConfig, fieldFilter,
      onProgress: (progress) => post({ type: 'progress', ...progress }),
    });

    post({ type: 'done', result });
  } catch (err) {
    post({ type: 'error', message: err?.message || 'Erro desconhecido durante a validação.' });
  }
};

function post(message) {
  self.postMessage(message);
}
