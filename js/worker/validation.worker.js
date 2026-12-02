// worker/validation.worker.js
// -----------------------------------------------------------------------------
// Worker PERSISTENTE. Faz toda a leitura + comparação e FICA com o resultado
// na memória (ResultStore compacto). A tela nunca recebe o resultado inteiro:
// pede ao worker só o que vai mostrar (resumo, uma página da tabela, um
// arquivo de exportação). É isso que mantém a página leve com centenas de
// milhares de registros.
//
// Protocolo (mensagens):
//   -> { op:'peek',  reqId, source, side }              colunas do arquivo
//   -> { op:'run',   reqId, payload }                   lê + valida (guarda o store)
//   -> { op:'query', reqId, name, args }                consultas ao store
//   -> { op:'export',reqId, kind, args }                gera arquivo (Blob)
//   <- { type:'progress', ...}                          andamento
//   <- { type:'reply', reqId, ok, data | error }        resposta (erro já serializado)
// -----------------------------------------------------------------------------

import { importDataset, planSource, peekSourceColumns } from '../importers/datasetImporter.js';
import { createMemoryGuard } from '../importers/memoryGuard.js';
import { runValidation } from '../core/validationEngine.js';
import { AppError, serializeError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { runExport } from '../exporters/exportService.js';

let store = null;

self.onmessage = async (event) => {
  const { op, reqId } = event.data;
  try {
    if (op === 'peek') {
      reply(reqId, await peekSourceColumns(event.data.source, event.data.side));
    } else if (op === 'run') {
      store = null; // libera o resultado anterior antes de começar
      reply(reqId, await run(event.data.payload, reqId));
    } else if (op === 'query') {
      reply(reqId, await query(event.data.name, event.data.args || {}));
    } else if (op === 'export') {
      if (!store) throw new AppError('NO_RESULT');
      const blob = await runExport(store, event.data.kind, event.data.args || {}, (p) => self.postMessage({ type: 'progress', reqId, stage: 'export', ...p }));
      reply(reqId, blob);
    } else if (op === 'dispose') {
      store = null;
      reply(reqId, true);
    }
  } catch (err) {
    logger.error(`Erro em ${op}:`, err);
    self.postMessage({ type: 'reply', reqId, ok: false, error: serializeError(err) });
  }
};

function reply(reqId, data) {
  self.postMessage({ type: 'reply', reqId, ok: true, data });
}

function progress(stage, percent, message, extra = {}) {
  self.postMessage({ type: 'progress', stage, percent: Math.min(100, Math.max(0, Math.round(percent))), message, ...extra });
}

async function run(payload) {
  const { originSource, destSource, idFields, keyFields, fieldFilter, entityName, rules, fixedValueRules, comparisonLabel } = payload;
  const filter = fieldFilter && fieldFilter.length ? fieldFilter : [];
  const base = { keyFields: keyFields || [], filterFields: filter };
  const reqO = { ...base, side: 'origin', idField: idFields.origin };
  const reqD = { ...base, side: 'dest', idField: idFields.dest };

  progress('import', 1, 'Conferindo colunas dos arquivos...');
  // Passo 1: valida ID/chave/filtro nos DOIS arquivos antes de ler linhas.
  const preO = await planSource(originSource, reqO);
  const preD = await planSource(destSource, reqD);
  precheckFilter(filter, preO, preD);

  // O worker não enxerga o limite de memória do navegador: a página principal envia (performance.memory).
  const guard = payload.memoryLimitBytes ? createMemoryGuard({ limitBytes: payload.memoryLimitBytes }) : createMemoryGuard();
  const t0 = performance.now();

  progress('import', 2, 'Lendo origem...');
  const o = await importDataset(originSource, { ...reqO, guard, onProgress: (f) => progress('import', 2 + f * 33, 'Lendo origem...') }, preO);
  progress('import', 35, 'Lendo destino...');
  const d = await importDataset(destSource, { ...reqD, guard, onProgress: (f) => progress('import', 35 + f * 33, 'Lendo destino...') }, preD);

  const warnings = [];
  if (o.skippedNoId || d.skippedNoId) warnings.push({ code: 'ROWS_WITHOUT_ID', origin: o.skippedNoId, dest: d.skippedNoId });

  progress('indexing', 70, 'Indexando registros...');
  store = await runValidation({
    origin: o.dataset,
    dest: d.dataset,
    entityName,
    rules,
    fixedValueRules,
    keyFields: keyFields || [],
    fieldFilter: filter,
    originIdColumn: o.idColumn,
    destIdColumn: d.idColumn,
    warnings,
    comparisonLabel,
    sourceInfo: { origin: describeSource(originSource), dest: describeSource(destSource) },
    onProgress: (p) => progress(p.stage, p.percent, p.message, { processed: p.processed, total: p.total }),
  });
  store.readMs = Math.round(performance.now() - t0);
  progress('done', 100, 'Concluído');
  return store.getSummary();
}

function describeSource(src) {
  return { type: src.type, name: src.file?.name || null, url: src.url || null };
}

/** Campo do filtro que não existe em NENHUM dos arquivos: erro imediato, com as colunas reais. */
function precheckFilter(filter, preO, preD) {
  if (!filter.length || !preO.plan || !preD.plan) return;
  const missO = new Set(preO.plan.missingFilter);
  const missD = new Set(preD.plan.missingFilter);
  const both = filter.filter((f) => missO.has(f) && missD.has(f));
  if (both.length) throw new AppError('FILTER_FIELD_MISSING', { where: 'both', fields: both, columns: [...new Set([...preO.headers, ...preD.headers])] });
  const onlyInD = filter.filter((f) => missO.has(f) && !missD.has(f));
  if (onlyInD.length) throw new AppError('FILTER_FIELD_MISSING', { where: 'origin', side: 'origin', fields: onlyInD, columns: preO.headers });
  const onlyInO = filter.filter((f) => missD.has(f) && !missO.has(f));
  if (onlyInO.length) throw new AppError('FILTER_FIELD_MISSING', { where: 'dest', side: 'dest', fields: onlyInO, columns: preD.headers });
}

async function query(name, args) {
  if (!store) throw new AppError('NO_RESULT');
  switch (name) {
    case 'summary':
      return store.getSummary();
    case 'divergences':
      return store.queryDivergences(args);
    case 'validated':
      return store.queryValidated(args);
    case 'toggle': {
      const resolved = store.toggleManual(args.cell);
      return { resolved, summary: store.getSummary() };
    }
    case 'bulk': {
      const changed = await store.setManualBulk(args.filter || null, args.resolved !== false);
      return { changed, summary: store.getSummary() };
    }
    case 'history':
      return store.buildHistoryEntry();
    default:
      throw new AppError('UNKNOWN', {}, `consulta desconhecida: ${name}`);
  }
}
