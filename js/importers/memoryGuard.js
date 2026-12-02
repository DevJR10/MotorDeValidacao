// importers/memoryGuard.js
// -----------------------------------------------------------------------------
// Guarda de memória: em vez de deixar o navegador morrer no meio da leitura
// (e a pessoa ver só "Nenhum registro válido..." ou uma tela quebrada), vai
// estimando quanto o dataset vai ocupar quando a leitura terminar e, se não
// couber, ABORTA cedo com uma mensagem precisa (quantas linhas × colunas,
// quantos MB, qual o limite).
//
// A estimativa vem do próprio dataset (createDatasetBuilder.approxBytes), não
// de performance.memory — este último conta lixo ainda não coletado e daria
// falsos alarmes durante a leitura em fluxo. performance.memory só é usado
// para saber o LIMITE do navegador, quando disponível (Chrome/Edge).
// -----------------------------------------------------------------------------

import { AppError } from '../utils/errors.js';

const MB = 1024 * 1024;
const FALLBACK_LIMIT = 2048 * MB; // navegadores sem performance.memory (Firefox/Safari): assume 2 GB
const DATA_SHARE = 0.5; // fatia do heap que os datasets podem ocupar (o resto: índices, matriz de resultado, GC)
const ENGINE_BYTES_PER_ROW = 120; // Map de ids + listas de pares, por linha (origem + destino)

export function heapLimitBytes() {
  try {
    const m = globalThis.performance?.memory;
    if (m && m.jsHeapSizeLimit) return m.jsHeapSizeLimit;
  } catch {
    /* indisponível */
  }
  return FALLBACK_LIMIT;
}

export function createMemoryGuard({ limitBytes = heapLimitBytes(), share = DATA_SHARE } = {}) {
  let committed = 0; // bytes já retidos por datasets concluídos (ex.: a origem enquanto lê o destino)
  let committedRows = 0;
  const budget = limitBytes * share;

  return {
    budgetBytes: budget,
    limitBytes,
    /**
     * @param {{side:string, format:string, rows:number, columns:number, builderBytes:number, fraction:number}} s
     * Chamado periodicamente durante a leitura de um arquivo.
     */
    check({ side, format, rows, columns, builderBytes, fraction }) {
      const f = fraction >= 0.03 ? Math.min(1, fraction) : 0;
      const projectedBytes = f ? builderBytes / f : builderBytes;
      const projectedRows = f ? rows / f : rows;
      const total = committed + projectedBytes + (committedRows + projectedRows) * ENGINE_BYTES_PER_ROW;
      if (total > budget) {
        throw new AppError(
          'MEMORY_BUDGET',
          { side, format, rows: Math.round(projectedRows), columns, estimateMB: Math.round(total / MB), limitMB: Math.round(budget / MB) },
          `projetado ${Math.round(total / MB)} MB > orçamento ${Math.round(budget / MB)} MB`
        );
      }
    },
    commit(bytes, rows) {
      committed += bytes;
      committedRows += rows;
    },
  };
}
