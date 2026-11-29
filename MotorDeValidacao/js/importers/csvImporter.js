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

import Papa from 'https://esm.sh/papaparse@5.4.1';
import { toRecords } from './common.js';
import { decodeTextAutoDetect } from './encoding.js';

/**
 * @param {File} file
 * @param {string} idField
 * @returns {Promise<{id:string, fields:object}[]>}
 */
export async function importCsv(file, idField) {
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
