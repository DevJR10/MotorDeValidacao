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
export function decodeTextAutoDetect(buffer) {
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
