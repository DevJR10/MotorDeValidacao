// importers/datasetImporter.js
// -----------------------------------------------------------------------------
// Ponto único de importação. Recebe a "fonte" (CSV, Excel ou API) e os NOMES
// DE COLUNA digitados na interface (ID, colunas extras da chave, campos do
// filtro) e devolve um dataset colunar com SÓ as colunas necessárias.
//
//   * Se há filtro de campos: lê ID + chave + campos filtrados. O resto das
//     colunas do arquivo é ignorado na própria leitura (não vai para a memória).
//   * Se não há filtro: lê todas as colunas.
//
// Nada aqui conhece nomes de coluna fixos (KUNNR, BUKRS...) — tudo vem da tela.
// Erros são sempre AppError com a causa real (coluna que falta + colunas
// encontradas, arquivo sem dados, memória, API...).
// -----------------------------------------------------------------------------

import { AppError, translateNativeError } from '../utils/errors.js';
import { createDatasetBuilder, datasetFromRecords } from '../core/dataset.js';
import { resolveColumns, uniqueCanon } from '../core/columns.js';
import { readCsv, peekCsvHeaders } from './csvStream.js';
import { readXlsxSheet } from './xlsxStream.js';
import { importApiRecords } from './apiImporter.js';

const STOP = Symbol('stop-after-headers');

/** Lê só os nomes das colunas (para a tela sugerir/validar o ID e a chave antes de rodar). */
export async function peekSourceColumns(source, side = 'origin') {
  if (source.type === 'csv') {
    if (!source.file) throw new AppError('FILE_MISSING', { side });
    return peekCsvHeaders(source.file);
  }
  if (source.type === 'excel') {
    if (!source.file) throw new AppError('FILE_MISSING', { side });
    return peekXlsxHeaders(source.file);
  }
  return null; // API: só se conhece depois da requisição
}

async function peekXlsxHeaders(file) {
  let headers = null;
  try {
    await readXlsxSheet(file, {
      wantedHeaders: [],
      onHeaders: (all) => {
        headers = all;
        throw STOP;
      },
      onRow: () => {},
    });
  } catch (e) {
    if (e !== STOP) throw e;
  }
  return headers || [];
}

/**
 * @param {object} source { type:'csv'|'excel'|'api', file?, url?, options? }
 * @param {object} req
 * @param {'origin'|'dest'} req.side
 * @param {string} req.idField coluna/propriedade do identificador (digitada na tela)
 * @param {string[]} [req.keyFields] colunas extras da chave composta
 * @param {string[]} [req.filterFields] campos a comparar (vazio = todos)
 * @param {(fraction:number)=>void} [req.onProgress]
 * @param {object} [req.guard] guarda de memória
 * @param {AbortSignal} [req.signal]
 */
export async function importDataset(source, req, pre = null) {
  const { side, idField, keyFields = [], filterFields = [], onProgress, guard, signal } = req;
  const idName = String(idField || '').trim();
  if (!idName) throw new AppError('ID_FIELD_MISSING', { side });

  if (source.type === 'api') return importFromApi(source, { side, idName, keyFields, filterFields, guard });

  const format = source.type === 'excel' ? 'xlsx' : 'csv';
  const { headers, plan } = pre || (await planSource(source, req));

  const builder = createDatasetBuilder(plan.wanted ?? uniqueCanonHeaders(headers));
  let idIdx = -1;
  let rowsRead = 0;
  let skippedNoId = 0;
  let fraction = 0;

  const onHeaders = (_all, outHeaders) => {
    idIdx = outHeaders.indexOf(plan.idColumn);
  };
  const guardEvery = 20000;
  const onRow = (values) => {
    rowsRead++;
    const raw = values[idIdx];
    const id = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
    if (id === '') {
      skippedNoId++;
      return;
    }
    builder.addRow(id, values);
    if (guard && builder.size % guardEvery === 0) {
      guard.check({ side, format, rows: builder.size, columns: builder.columns.length, builderBytes: builder.approxBytes, fraction });
    }
  };
  const progress = (f) => {
    fraction = f;
    if (onProgress) onProgress(f);
  };

  const reader = source.type === 'csv' ? readCsv : readXlsxSheet;
  const opts = { wantedHeaders: plan.wanted, onHeaders, onRow, onProgress: progress, signal };
  try {
    await reader(source.file, opts);
  } catch (e) {
    // Qualquer falha de leitura vira AppError já com o lado (origem/destino) e o formato.
    const app = translateNativeError(e, { side, format });
    if (!app.params.side) app.params.side = side;
    if (!app.params.format) app.params.format = format;
    throw app;
  }

  if (rowsRead === 0) throw new AppError('NO_ROWS', { side, columns: headers });
  if (builder.size === 0) throw new AppError('NO_VALID_ROWS', { side, idField: plan.idColumn, rowsRead });

  const dataset = builder.finish();
  if (guard) guard.commit(builder.approxBytes, dataset.n);
  return { dataset, idColumn: plan.idColumn, resolved: plan.resolved, missingFilter: plan.missingFilter, allColumns: headers, rowsRead, skippedNoId };
}

/**
 * Passo 1 (rápido): abre só o cabeçalho e confere ID, chave e filtro contra as colunas reais.
 * Roda para origem E destino ANTES de ler qualquer linha — erro de digitação aparece em
 * segundos, não depois de minutos lendo um arquivo enorme.
 */
export async function planSource(source, { side, idField, keyFields = [], filterFields = [] }) {
  const idName = String(idField || '').trim();
  if (!idName) throw new AppError('ID_FIELD_MISSING', { side });
  if (source.type === 'api') return { headers: null, plan: null };
  if (!source.file) throw new AppError('FILE_MISSING', { side });
  if (source.file.size === 0) throw new AppError('FILE_EMPTY', { side });
  const format = source.type === 'excel' ? 'xlsx' : 'csv';
  let headers;
  try {
    headers = source.type === 'csv' ? await peekCsvHeaders(source.file) : await peekXlsxHeaders(source.file);
  } catch (e) {
    const app = translateNativeError(e, { side, format });
    if (!app.params.side) app.params.side = side;
    throw app;
  }
  return { headers, plan: planColumns({ side, headers, idName, keyFields, filterFields }) };
}

/** Resolve (case-insensitive) os nomes digitados contra as colunas reais, com erros precisos. */
export function planColumns({ side, headers, idName, keyFields = [], filterFields = [] }) {
  const idRes = resolveColumns([idName], headers);
  if (idRes.missing.length) throw new AppError('ID_COLUMN_MISSING', { side, idField: idName, columns: headers });
  const idColumn = idRes.resolved.get(idName);

  const keyRes = resolveColumns(keyFields, headers);
  if (keyRes.missing.length) throw new AppError('KEY_COLUMN_MISSING', { side, fields: keyRes.missing, columns: headers });

  const filterRes = resolveColumns(filterFields, headers);
  const resolved = new Map([...keyRes.resolved, ...filterRes.resolved, [idName, idColumn]]);

  let wanted = null;
  if (filterFields.length) {
    wanted = uniqueExact([idColumn, ...keyFields.map((k) => keyRes.resolved.get(k)), ...filterFields.filter((f) => filterRes.resolved.has(f)).map((f) => filterRes.resolved.get(f))]);
  }
  return { idColumn, wanted, resolved, missingFilter: filterRes.missing };
}

function uniqueExact(arr) {
  return [...new Set(arr)];
}

function uniqueCanonHeaders(headers) {
  // mesmas regras dos leitores (ignora sem nome e repetidos exatos)
  const seen = new Set();
  return headers.filter((h) => {
    if (!h || seen.has(h)) return false;
    seen.add(h);
    return true;
  });
}

// ---------------------------------------------------------------------------
async function importFromApi(source, { side, idName, keyFields, filterFields, guard }) {
  if (!source.url) throw new AppError('API_URL_MISSING', { side });
  const rows = await importApiRecords(source.url, source.options || {}, side);

  // colunas = união das chaves dos objetos
  const seen = new Set();
  for (const r of rows) for (const k in r) seen.add(k);
  const headers = [...seen];
  const plan = planColumns({ side, headers, idName, keyFields, filterFields });

  const records = [];
  for (const r of rows) {
    const rawId = r?.[plan.idColumn];
    if (rawId === undefined || rawId === null || String(rawId).trim() === '') continue;
    records.push({ id: String(rawId).trim(), fields: r });
  }
  if (!rows.length) throw new AppError('NO_ROWS', { side, columns: headers });
  if (!records.length) throw new AppError('NO_VALID_ROWS', { side, idField: plan.idColumn, rowsRead: rows.length });

  const dataset = datasetFromRecords(records, plan.wanted ?? headers);
  if (guard) guard.commit(dataset.n * dataset.columns.length * 24, dataset.n);
  return { dataset, idColumn: plan.idColumn, resolved: plan.resolved, missingFilter: plan.missingFilter, allColumns: headers, rowsRead: rows.length, skippedNoId: rows.length - records.length };
}
