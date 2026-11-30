// core/validationEngine.js
// -----------------------------------------------------------------------------
// O coração do sistema. ZERO dependência de interface (nem de DOM, nem de
// armazenamento do navegador): recebe dois datasets colunares + configuração
// e devolve um ResultStore compacto. Roda inteiro no Web Worker.
//
// Nada aqui conhece nomes de coluna fixos. O ID, as colunas extras da chave e
// os campos do filtro chegam como TEXTO digitado na interface e são
// resolvidos contra as colunas reais dos arquivos (core/columns.js). Se algo
// não existe, o erro diz exatamente o quê e quais colunas foram encontradas.
//
// As regras De/Para (`rules`) e de valor fixo (`fixedValueRules`) chegam JÁ
// RESOLVIDAS (a leitura de localStorage/arquivo é na thread principal).
// -----------------------------------------------------------------------------

import { normalizeValue } from './normalization.js';
import { acceptableTargets, buildMappingIndex } from './ruleEngine.js';
import { matchGroups } from './matchingEngine.js';
import { datasetFromRecords } from './dataset.js';
import { canon, resolveColumns, pairColumns } from './columns.js';
import { ResultStore, ST, CLIENT_FLAGS, isBlank } from './resultStore.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

const YIELD_MS = 40;
const nextTick = () => new Promise((r) => setTimeout(r, 0));

/**
 * @param {object} params
 * @param {object} [params.origin] dataset colunar da origem (ver core/dataset.js)
 * @param {object} [params.dest] dataset colunar do destino
 * @param {{id:string, fields:object}[]} [params.originRecords] alternativa (testes/API): registros no formato antigo
 * @param {{id:string, fields:object}[]} [params.destRecords]
 * @param {string} params.entityName
 * @param {object|null} params.rules De/Para já resolvido (ou null = literal)
 * @param {object|null} [params.fixedValueRules] campo -> valor(es) fixo(s) esperado(s) no destino
 * @param {string[]} [params.keyFields] colunas EXTRAS da chave (além do ID), como digitadas na tela
 * @param {{primaryKey?:string[]}} [params.entityConfig] compatibilidade: igual a keyFields (pode incluir o ID — sem problema)
 * @param {string[]|null} [params.fieldFilter] campos a comparar (null/[] = todas as colunas em comum)
 * @param {string|null} [params.originIdColumn] nome real da coluna de ID na origem (se diferente do destino, é ignorada na comparação)
 * @param {string|null} [params.destIdColumn]
 * @param {string[]} [params.warnings]
 * @param {(p:{stage:string, percent:number, message?:string})=>void} [params.onProgress]
 * @returns {Promise<ResultStore>}
 */
export async function runValidation({
  origin,
  dest,
  originRecords,
  destRecords,
  entityName,
  rules,
  fixedValueRules = null,
  keyFields = null,
  entityConfig = null,
  fieldFilter = null,
  originIdColumn = null,
  destIdColumn = null,
  warnings = [],
  comparisonLabel = '',
  sourceInfo = null,
  onProgress = () => {},
  pairWithoutAgreement,
}) {
  const startedAt = performance.now();

  const legacy = !origin;
  if (legacy) {
    origin = datasetFromRecords(originRecords);
    dest = datasetFromRecords(destRecords);
  }
  // Modo compatível (testes): sem entityConfig, o 1×1 só pareia se houver ao menos 1 campo igual.
  if (pairWithoutAgreement === undefined) pairWithoutAgreement = !(legacy && !entityConfig);

  const extraKeys = (keyFields && keyFields.length ? keyFields : entityConfig?.primaryKey) || [];

  // ---------------------------------------------------------------- colunas
  const filter = fieldFilter && fieldFilter.length ? fieldFilter.map((f) => String(f).trim()).filter(Boolean) : null;
  const fieldPlan = planFields({ origin, dest, filter, originIdColumn, destIdColumn });
  const keyO = resolveKey(extraKeys, origin, 'origin');
  const keyD = resolveKey(extraKeys, dest, 'dest');

  const mappingIndex = buildMappingIndex(rules);
  const fixedIndex = new Map();
  for (const [f, v] of Object.entries(fixedValueRules || {})) {
    const list = Array.isArray(v) ? v : [v];
    fixedIndex.set(canon(f), { list, set: new Set(list.map((x) => normalizeValue(x))) });
  }

  const fields = fieldPlan.fields.map((x) => {
    const fixed = fixedIndex.get(x.key);
    return {
      name: x.name,
      nameUpper: x.name.toUpperCase(),
      key: x.key,
      oData: x.o !== null ? origin.data[origin.colIndex.get(x.o)] : null,
      dData: x.d !== null ? dest.data[dest.colIndex.get(x.d)] : null,
      mapping: mappingIndex.get(x.key) ?? null,
      fixedList: fixed ? fixed.list : null,
      fixedSet: fixed ? fixed.set : null,
    };
  });
  const F = fields.length;

  // ---------------------------------------------------------------- regras (rastreabilidade por regra)
  // Uma regra DexPara = uma linha do De/Para (campo + valor de origem). Uma regra fixa = um campo.
  const ruleDefs = [];
  const fieldByKey = new Map(fields.map((fd, i) => [fd.key, i]));
  for (const [fname, m] of Object.entries(rules?.fieldMappings || {})) {
    const k = canon(m?.eccField || fname);
    const fIdx = fieldByKey.has(canon(fname)) ? fieldByKey.get(canon(fname)) : fieldByKey.get(k);
    for (const [orig, target] of Object.entries(m?.map || {})) {
      const targets = (Array.isArray(target) ? target : [target]).map((t) => (t === null ? '(vazio)' : String(t)));
      const idx = ruleDefs.length;
      ruleDefs.push({ id: `DEXPARA-${String(fname).toUpperCase()}-${orig}`, type: 'dexpara', field: String(fname).toUpperCase(), origin: String(orig), targets, inScope: fIdx !== undefined, description: `Converte ${String(fname).toUpperCase()} "${orig}" (origem) para ${targets.map((t) => `"${t}"`).join(' ou ')} (destino)`, condition: `Quando ${String(fname).toUpperCase()} na origem = "${orig}"` });
      if (fIdx !== undefined) {
        const fd = fields[fIdx];
        if (!fd.ruleByOrigin) fd.ruleByOrigin = new Map();
        const nk = normalizeValue(orig);
        if (!fd.ruleByOrigin.has(nk)) fd.ruleByOrigin.set(nk, idx);
      }
    }
  }
  fields.forEach((fd) => { fd.fixedRuleIdx = -1; });
  for (const [k, v] of fixedIndex) {
    const fIdx = fieldByKey.get(k);
    const idx = ruleDefs.length;
    const name = fIdx !== undefined ? fields[fIdx].name : k;
    ruleDefs.push({ id: `FIXA-${name.toUpperCase()}`, type: 'fixed', field: name.toUpperCase(), origin: '', targets: v.list.map((x) => (x === '' ? '(vazio)' : String(x))), inScope: fIdx !== undefined, description: `O destino de ${name.toUpperCase()} deve ser sempre ${v.list.map((x) => (x === '' ? '(vazio)' : `"${x}"`)).join(' ou ')}`, condition: 'Todas as comparações do campo (independe da origem)' });
    if (fIdx !== undefined) fields[fIdx].fixedRuleIdx = idx;
  }
  const R = ruleDefs.length;
  const rApps = new Int32Array(R), rOk = new Int32Array(R), rBad = new Int32Array(R);
  const rCliSub = new Int32Array(R), rCliOk = new Int32Array(R), rCliBad = new Int32Array(R);
  const rLast = new Int32Array(R).fill(-1);
  const rCurBad = new Uint8Array(R);
  const trackRule = (r, ok, client) => {
    rApps[r]++;
    if (ok) rOk[r]++; else rBad[r]++;
    if (rLast[r] !== client) {
      if (rLast[r] >= 0) { if (rCurBad[r]) rCliBad[r]++; else rCliOk[r]++; }
      rLast[r] = client; rCurBad[r] = 0; rCliSub[r]++;
    }
    if (!ok) rCurBad[r] = 1;
  };

  // ---------------------------------------------------------------- índices
  onProgress({ stage: 'indexing', percent: 72, message: 'Indexando registros...' });
  const oIdx = indexIds(origin);
  const dIdx = indexIds(dest);

  const clientIds = [];
  const clientOrigin = []; // primeira linha de origem de cada cliente (-1 = não tem)
  const clientDest = [];
  for (const [k, row] of oIdx.head) {
    clientIds.push(origin.ids[row]);
    clientOrigin.push(row);
    clientDest.push(dIdx.head.has(k) ? dIdx.head.get(k) : -1);
  }
  for (const [k, row] of dIdx.head) {
    if (oIdx.head.has(k)) continue;
    clientIds.push(dest.ids[row]);
    clientOrigin.push(-1);
    clientDest.push(row);
  }
  const C = clientIds.length;

  // ---------------------------------------------------------------- config de matching
  const matchCfg = {
    oKey: keyO.cols,
    dKey: keyD.cols,
    keyMappings: keyO.keyNames.map((k) => mappingIndex.get(canon(k)) ?? null),
    scoreFields: fieldPlan.scoreColumns.map((x) => ({ o: origin.data[origin.colIndex.get(x.o)], d: dest.data[dest.colIndex.get(x.d)], mapping: mappingIndex.get(x.key) ?? null })),
    pairWithoutAgreement,
  };
  const hasKey = keyO.cols.length > 0;

  // ---------------------------------------------------------------- comparação
  const maxPairs = Math.max(1, dest.n);
  const status = new Uint8Array(Math.max(1, maxPairs * F));
  const pairO = new Int32Array(maxPairs);
  const pairD = new Int32Array(maxPairs);
  const pairClient = new Int32Array(maxPairs);
  const fieldCounts = new Int32Array(F * 6);
  const clientFlags = new Uint8Array(C);
  let errCells = new Int32Array(1 << 16);
  let errCount = 0;
  let pairCount = 0;
  let unmatchedOriginCount = 0;
  let unmatchedDestCount = 0;
  let clientsWithDexPara = 0;
  let clientsWithFixed = 0;

  onProgress({ stage: 'comparing', percent: 75, message: 'Comparando registros...' });
  let lastYield = performance.now();

  const comparePair = (oRow, dRow, client) => {
    const p = pairCount++;
    pairO[p] = oRow;
    pairD[p] = dRow;
    pairClient[p] = client;
    const base = p * F;
    let hasDex = false;
    let hasFixed = false;
    for (let f = 0; f < F; f++) {
      const fd = fields[f];
      const a = fd.oData ? fd.oData[oRow] : undefined;
      const b = fd.dData ? fd.dData[dRow] : undefined;
      let code;
      if (fd.fixedSet) {
        code = fd.fixedSet.has(normalizeValue(b)) ? ST.FIXED : ST.ERROR;
      } else if (a === b) {
        code = ST.LITERAL;
      } else {
        const r = compareField(a, b, fd.mapping);
        code = r === 'ok' ? ST.LITERAL : r === 'dexpara' ? ST.DEXPARA : ST.ERROR;
      }
      status[base + f] = code;
      fieldCounts[f * 6 + code]++;
      if (R) {
        if (fd.fixedRuleIdx >= 0) trackRule(fd.fixedRuleIdx, code === ST.FIXED, client);
        else if (fd.ruleByOrigin) {
          const ri = fd.ruleByOrigin.get(normalizeValue(a));
          if (ri !== undefined) trackRule(ri, code !== ST.ERROR, client);
        }
      }
      if (code === ST.FIXED) hasFixed = true;
      if (code === ST.ERROR) {
        if (errCount === errCells.length) {
          const bigger = new Int32Array(errCells.length * 2);
          bigger.set(errCells);
          errCells = bigger;
        }
        errCells[errCount++] = base + f;
      } else if (code === ST.DEXPARA) hasDex = true;
    }
    if (hasFixed && !(clientFlags[client] & CLIENT_FLAGS.FIXED)) {
      clientFlags[client] |= CLIENT_FLAGS.FIXED;
      clientsWithFixed++;
    }
    if (hasDex && !(clientFlags[client] & CLIENT_FLAGS.DEXPARA)) {
      clientFlags[client] |= CLIENT_FLAGS.DEXPARA;
      clientsWithDexPara++;
    }
  };

  for (let c = 0; c < C; c++) {
    const oFirst = clientOrigin[c];
    const dFirst = clientDest[c];
    let fl = 0;
    if (oFirst >= 0) fl |= CLIENT_FLAGS.HAS_ORIGIN;
    if (dFirst >= 0) fl |= CLIENT_FLAGS.HAS_DEST;

    if (oFirst < 0 || dFirst < 0) {
      fl |= CLIENT_FLAGS.LEFTOVER;
      unmatchedOriginCount += oFirst >= 0 ? chainLength(oIdx.next, oFirst) : 0;
      unmatchedDestCount += dFirst >= 0 ? chainLength(dIdx.next, dFirst) : 0;
      clientFlags[c] |= fl;
    } else if (!hasKey && pairWithoutAgreement && oIdx.next[oFirst] < 0 && dIdx.next[dFirst] < 0) {
      // caminho rápido: 1 linha de cada lado, sem chave composta
      clientFlags[c] |= fl | CLIENT_FLAGS.MATCHED;
      comparePair(oFirst, dFirst, c);
    } else {
      const oRows = chainToArray(oIdx.next, oFirst);
      const dRows = chainToArray(dIdx.next, dFirst);
      const m = matchGroups(oRows, dRows, matchCfg);
      if (m.unmatchedO.length || m.unmatchedD.length) fl |= CLIENT_FLAGS.LEFTOVER;
      if (m.pairsO.length) fl |= CLIENT_FLAGS.MATCHED;
      unmatchedOriginCount += m.unmatchedO.length;
      unmatchedDestCount += m.unmatchedD.length;
      clientFlags[c] |= fl;
      for (let i = 0; i < m.pairsO.length; i++) comparePair(m.pairsO[i], m.pairsD[i], c);
    }

    if ((c & 255) === 0) {
      const now = performance.now();
      if (now - lastYield > YIELD_MS) {
        onProgress({ stage: 'comparing', percent: 75 + Math.round((c / C) * 22), message: 'Comparando registros...', processed: c, total: C });
        await nextTick();
        lastYield = performance.now();
      }
    }
  }

  for (let r = 0; r < R; r++) if (rLast[r] >= 0) { if (rCurBad[r]) rCliBad[r]++; else rCliOk[r]++; }
  onProgress({ stage: 'summarizing', percent: 98, message: 'Gerando resultados...' });
  const elapsedMs = performance.now() - startedAt;

  const store = new ResultStore({
    entityName,
    comparisonLabel,
    generatedAt: new Date().toISOString(),
    fields,
    status,
    pairO,
    pairD,
    pairClient,
    pairCount,
    fieldCounts,
    errCells,
    errCount,
    clientIds,
    clientFlags,
    clientsWithDexPara,
    clientsWithFixed,
    ruleDefs,
    ruleStats: { apps: rApps, ok: rOk, bad: rBad, clientsSub: rCliSub, clientsOk: rCliOk, clientsBad: rCliBad },
    uniqueOriginIds: oIdx.head.size,
    uniqueDestIds: dIdx.head.size,
    sourceInfo,
    originCount: origin.n,
    destCount: dest.n,
    unmatchedOriginCount,
    unmatchedDestCount,
    usedRules: Boolean(rules),
    appliedFieldFilter: filter,
    appliedFixedRules: fixedIndex.size ? Object.fromEntries([...fixedIndex].map(([k, v]) => [k, v.list])) : null,
    warnings: [...warnings, ...fieldPlan.warnings],
    idInfo: { origin: originIdColumn, dest: destIdColumn, keyFields: keyO.keyNames },
    elapsedMs: Math.round(elapsedMs),
  });

  const sum = store.getSummary();
  logger.info(`Validação de ${entityName} concluída em ${Math.round(elapsedMs)}ms`, sum.summary);
  onProgress({ stage: 'done', percent: 100, message: 'Concluído' });
  return store;
}

// ---------------------------------------------------------------------------
// Planejamento de campos e chave
// ---------------------------------------------------------------------------

/**
 * Decide QUAIS campos serão comparados e valida o filtro contra as colunas reais.
 */
function planFields({ origin, dest, filter, originIdColumn, destIdColumn }) {
  const warnings = [];
  let pairs = pairColumns(origin.columns, dest.columns);

  // Se as colunas de ID têm nomes diferentes (ex.: KUNNR x CUSTOMER_ID), elas
  // não são "campos a comparar" — o ID já pareou os registros.
  if (originIdColumn && destIdColumn && canon(originIdColumn) !== canon(destIdColumn)) {
    const skip = new Set([canon(originIdColumn), canon(destIdColumn)]);
    pairs = pairs.filter((p) => !skip.has(p.key));
  }

  let chosen;
  if (filter) {
    const resO = resolveColumns(filter, origin.columns);
    const resD = resolveColumns(filter, dest.columns);
    const missingBoth = filter.filter((f) => resO.missing.includes(f) && resD.missing.includes(f));
    if (missingBoth.length) {
      throw new AppError('FILTER_FIELD_MISSING', { where: 'both', fields: missingBoth, columns: [...new Set([...origin.columns, ...dest.columns])] });
    }
    const onlyD = filter.filter((f) => resO.missing.includes(f) && !resD.missing.includes(f));
    const onlyO = filter.filter((f) => resD.missing.includes(f) && !resO.missing.includes(f));
    if (onlyD.length) throw new AppError('FILTER_FIELD_MISSING', { where: 'origin', side: 'origin', fields: onlyD, columns: origin.columns });
    if (onlyO.length) throw new AppError('FILTER_FIELD_MISSING', { where: 'dest', side: 'dest', fields: onlyO, columns: dest.columns });

    const wanted = new Set(filter.map(canon));
    chosen = [];
    const seen = new Set();
    for (const f of filter) {
      const k = canon(f);
      if (seen.has(k)) continue;
      seen.add(k);
      const pair = pairs.find((p) => p.key === k);
      if (pair) chosen.push(pair);
    }
    void wanted;
  } else {
    // Sem filtro: só colunas presentes nos DOIS arquivos. As que existem só de um lado viram aviso.
    chosen = pairs.filter((p) => p.o !== null && p.d !== null);
    const onlyO = pairs.filter((p) => p.d === null).map((p) => p.name);
    const onlyD = pairs.filter((p) => p.o === null).map((p) => p.name);
    if (onlyO.length || onlyD.length) {
      warnings.push({ code: 'COLUMNS_ONLY_ONE_SIDE', onlyOrigin: onlyO, onlyDest: onlyD });
    }
  }

  if (!chosen.length && origin.n > 0 && dest.n > 0) {
    throw new AppError('NO_COMMON_FIELDS', { originColumns: origin.columns, destColumns: dest.columns });
  }
  const scoreColumns = pairs.filter((p) => p.o !== null && p.d !== null);
  return { fields: chosen, warnings, scoreColumns };
}

function resolveKey(extraKeys, dataset, side) {
  if (!extraKeys.length) return { cols: [], keyNames: [] };
  if (dataset.n === 0) return { cols: extraKeys.map(() => []), keyNames: extraKeys }; // lado vazio: nada a parear
  const res = resolveColumns(extraKeys, dataset.columns);
  if (res.missing.length) throw new AppError('KEY_COLUMN_MISSING', { side, fields: res.missing, columns: dataset.columns });
  return { cols: extraKeys.map((k) => dataset.data[dataset.colIndex.get(res.resolved.get(k))]), keyNames: extraKeys };
}

// ---------------------------------------------------------------------------
// Índice por ID: Map<id normalizado, primeira linha> + lista encadeada para
// linhas repetidas (1:N). Evita um array por cliente.
// ---------------------------------------------------------------------------
function indexIds(ds) {
  const head = new Map();
  const next = new Int32Array(ds.n).fill(-1);
  const tail = new Int32Array(ds.n).fill(-1); // só usado nas linhas "cabeça"
  for (let row = 0; row < ds.n; row++) {
    const key = normalizeValue(ds.ids[row]);
    const h = head.get(key);
    if (h === undefined) {
      head.set(key, row);
      tail[row] = row;
    } else {
      next[tail[h]] = row;
      tail[h] = row;
    }
  }
  return { head, next };
}

function chainLength(next, first) {
  let n = 0;
  for (let r = first; r >= 0; r = next[r]) n++;
  return n;
}

function chainToArray(next, first) {
  const out = [];
  for (let r = first; r >= 0; r = next[r]) out.push(r);
  return out;
}

// ---------------------------------------------------------------------------
/**
 * Compara um par de valores (brutos) aplicando normalização e De/Para.
 * @returns {'ok'|'dexpara'|'error'}
 */
export function compareField(originValue, destValue, mapping) {
  const a = normalizeValue(originValue);
  const b = normalizeValue(destValue);

  if (a === b) return 'ok';

  // Regra de negócio: 0 e vazio/null são equivalentes, nas duas direções.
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
