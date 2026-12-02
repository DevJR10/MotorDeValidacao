// core/dataset.js
// -----------------------------------------------------------------------------
// Formato COMUM e COMPACTO em que qualquer origem (CSV, Excel, API) chega ao
// motor. Em vez de um objeto {id, fields:{...}} por linha (centenas de bytes
// cada, 500k linhas = centenas de MB), guardamos COLUNAS:
//
//   { n, ids: string[], columns: string[], data: any[][], colIndex: Map }
//   valor da linha r na coluna c  ==  dataset.data[c][r]
//
// Só entram aqui as colunas que o motor realmente usa (ID + colunas da chave
// + campos do filtro). Textos repetidos (UF, país, status...) são internados:
// uma única cópia em memória para milhares de linhas.
// -----------------------------------------------------------------------------

const INTERN_MAX_LEN = 40; // só vale internar textos curtos
const INTERN_MAX_ENTRIES = 20000; // por coluna
const INTERN_PROBE_ROWS = 20000; // se até aqui a coluna ainda está "cheia de valores únicos", para de tentar

export function createDatasetBuilder(columns) {
  const data = columns.map(() => []);
  const ids = [];
  const interns = columns.map(() => ({ map: new Map(), off: false }));
  const nCols = columns.length;
  let approxBytes = 0; // estimativa do que este dataset ocupa (ponteiros + textos realmente guardados)

  return {
    columns,
    get size() {
      return ids.length;
    },
    /** Estimativa de bytes retidos — usada pela guarda de memória para avisar ANTES de travar. */
    get approxBytes() {
      return approxBytes + ids.length * 8;
    },
    /** @param {string} id @param {any[]} values alinhado com `columns` */
    addRow(id, values) {
      ids.push(id);
      const row = ids.length;
      for (let c = 0; c < nCols; c++) {
        let v = values[c];
        approxBytes += 8;
        if (typeof v === 'string') {
          const len = v.length;
          if (len === 0) {
            // texto vazio: nada a guardar
          } else if (len <= INTERN_MAX_LEN && !interns[c].off) {
            const it = interns[c];
            const hit = it.map.get(v);
            if (hit !== undefined) v = hit;
            else {
              v = detach(v);
              approxBytes += 16 + len;
              if (it.map.size < INTERN_MAX_ENTRIES) it.map.set(v, v);
              else if (row > INTERN_PROBE_ROWS) it.off = true; // coluna de alta cardinalidade (ID, e-mail...): internar só gasta CPU
            }
          } else {
            v = detach(v);
            approxBytes += 16 + len;
          }
        }
        data[c].push(v);
      }
    },
    finish() {
      return makeDataset(ids, columns, data);
    },
  };
}

/**
 * Textos fatiados (slice) de um pedaço grande do arquivo mantêm o pedaço
 * INTEIRO vivo na memória (V8 guarda uma referência ao texto-pai). Copiar
 * força um texto independente — sem isso, filtrar 3 colunas de um CSV de
 * 500 MB ainda seguraria os ~500 MB do arquivo na memória.
 */
function detach(s) {
  return s.length < 13 ? s : (' ' + s).slice(1);
}

export function makeDataset(ids, columns, data) {
  const colIndex = new Map();
  columns.forEach((c, i) => colIndex.set(c, i));
  return { n: ids.length, ids, columns, data, colIndex };
}

/**
 * Converte registros {id, fields} (formato antigo/API) para dataset colunar.
 * Usado pelo importador de API e pelos testes.
 * @param {{id:any, fields:object}[]} records
 * @param {string[]|null} onlyColumns se informado, guarda só essas colunas
 */
export function datasetFromRecords(records, onlyColumns = null) {
  let columns;
  if (onlyColumns) {
    columns = [...onlyColumns];
  } else {
    const seen = new Set();
    for (const r of records) for (const k in r.fields) seen.add(k);
    columns = [...seen];
  }
  const b = createDatasetBuilder(columns);
  const row = new Array(columns.length);
  for (const r of records) {
    for (let c = 0; c < columns.length; c++) row[c] = r.fields[columns[c]];
    b.addRow(String(r.id), row);
  }
  return b.finish();
}

/** Valor de uma célula (undefined se a coluna não existe neste dataset). */
export function cell(ds, colIdx, row) {
  return colIdx < 0 ? undefined : ds.data[colIdx][row];
}
