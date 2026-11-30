// importers/csvStream.js
// -----------------------------------------------------------------------------
// Leitor de CSV em FLUXO (streaming), feito sob medida para volume:
//   * lê o arquivo em pedaços de 8 MB — nunca existe "o arquivo inteiro como
//     um texto gigante" na memória (o que estourava com arquivos grandes);
//   * só extrai (fatia) as colunas pedidas em `wantedHeaders` — numa tabela
//     de 215 colunas com filtro de 3 campos, as outras 212 são só "puladas";
//   * detecta o encoding (UTF-8 / UTF-16 com BOM / Windows-1252) e o
//     delimitador (; , TAB |) automaticamente;
//   * aceita aspas, aspas escapadas (""), quebras de linha dentro de campo e
//     CRLF/LF/CR.
//
// Protocolo de callbacks IGUAL ao do leitor de XLSX (xlsxStream.js), para o
// resto do sistema tratar os dois formatos do mesmo jeito.
// -----------------------------------------------------------------------------

import { AppError } from '../utils/errors.js';

const CHUNK_BYTES = 8 * 1024 * 1024;
const DELIMS = [';', ',', '\t', '|'];

/**
 * @param {Blob} file
 * @param {object} o
 * @param {string[]|null} [o.wantedHeaders] null = todas as colunas
 * @param {(all:string[], out:string[])=>void} [o.onHeaders]
 * @param {(values:string[], rowNumber:number)=>void} [o.onRow] `values` é REUTILIZADO: copie se for guardar
 * @param {(fraction:number)=>void} [o.onProgress]
 * @param {boolean} [o.headersOnly] para logo após ler o cabeçalho
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<{headers:string[], outHeaders:string[], rowCount:number, delimiter:string, encoding:string}>}
 */
export async function readCsv(file, { wantedHeaders = null, onHeaders, onRow, onProgress, headersOnly = false, signal } = {}) {
  if (!file || file.size === 0) throw new AppError('FILE_EMPTY');

  const { encoding, bomSkip } = await detectEncoding(file, headersOnly);
  const decoder = new TextDecoder(encoding, { fatal: false });

  let delim = -1;
  let delimiter = ',';
  let headers = null;
  let outHeaders = null;
  let wantPos = null; // posição da coluna no arquivo -> posição em outHeaders (-1 = ignorar)
  let outValues = null;
  let rowCount = 0;
  let rowNumber = 0;
  let leftover = '';
  let finished = false;
  let lastProgress = 0;

  /** Processa o texto acumulado; devolve o que sobrou (linha incompleta). */
  function feed(chunkText, final) {
    const text = leftover + chunkText;
    const L = text.length;
    let i = 0;

    if (delim < 0) {
      delimiter = detectDelimiter(text);
      delim = delimiter.charCodeAt(0);
    }

    while (i < L) {
      const rowStart = i;
      const isHeader = headers === null;
      let col = 0;
      let blank = true;
      const headerFields = isHeader ? [] : null;
      if (!isHeader) outValues.fill('');

      let incomplete = false;
      for (;;) {
        // ---- um campo ----
        let value = null;
        const wanted = isHeader || (col < wantPos.length && wantPos[col] >= 0);
        if (i < L && text.charCodeAt(i) === 34 /* " */) {
          let j = i + 1;
          let val = '';
          for (;;) {
            const k = text.indexOf('"', j);
            if (k === -1) {
              if (!final) {
                incomplete = true;
                break;
              }
              val += text.slice(j);
              j = L;
              break;
            }
            if (text.charCodeAt(k + 1) === 34) {
              val += text.slice(j, k + 1);
              j = k + 2;
              continue;
            }
            val += text.slice(j, k);
            j = k + 1;
            break;
          }
          if (incomplete) break;
          // tolera lixo entre o fecha-aspas e o próximo delimitador
          while (j < L) {
            const cc = text.charCodeAt(j);
            if (cc === delim || cc === 10 || cc === 13) break;
            j++;
          }
          i = j;
          value = val;
        } else {
          let j = i;
          while (j < L) {
            const cc = text.charCodeAt(j);
            if (cc === delim || cc === 10 || cc === 13) break;
            j++;
          }
          if (j >= L && !final) {
            incomplete = true;
            break;
          }
          if (wanted) value = text.slice(i, j);
          if (j > i) blank = false;
          i = j;
        }
        if (value !== null && value !== '') blank = false;

        if (isHeader) headerFields.push(value ?? '');
        else if (wanted && col < wantPos.length) outValues[wantPos[col]] = value ?? '';
        col++;

        // ---- o que vem depois do campo ----
        if (i >= L) break; // fim do texto (só chega aqui se final)
        const c = text.charCodeAt(i);
        if (c === delim) {
          i++;
          if (i >= L) {
            if (!final) {
              incomplete = true;
              break;
            }
            // último campo vazio no fim do arquivo
            if (isHeader) headerFields.push('');
            col++;
            break;
          }
          continue;
        }
        // quebra de linha
        if (c === 13 && text.charCodeAt(i + 1) === 10) i += 2;
        else i++;
        break;
      }

      if (incomplete) {
        leftover = text.slice(rowStart);
        return;
      }

      if (isHeader) {
        if (blank) continue; // linhas em branco antes do cabeçalho
        headers = headerFields.map((h, idx) => (idx === 0 ? String(h).replace(/^﻿/, '') : h).trim());
        const seen = new Set();
        const wantedList = wantedHeaders
          ? wantedHeaders
          : headers.filter((h) => {
              if (!h || seen.has(h)) return false;
              seen.add(h);
              return true;
            });
        outHeaders = [];
        wantPos = new Int32Array(headers.length).fill(-1);
        const firstIdx = new Map();
        headers.forEach((h, idx) => {
          if (h && !firstIdx.has(h)) firstIdx.set(h, idx);
        });
        for (const w of wantedList) {
          const idx = firstIdx.get(w);
          if (idx === undefined || wantPos[idx] >= 0) continue;
          wantPos[idx] = outHeaders.length;
          outHeaders.push(w);
        }
        outValues = new Array(outHeaders.length).fill('');
        if (onHeaders) onHeaders(headers, outHeaders);
        if (headersOnly) {
          finished = true;
          leftover = '';
          return;
        }
        rowNumber = 1;
        continue;
      }

      rowNumber++;
      if (blank) continue; // linha vazia
      rowCount++;
      if (onRow) onRow(outValues, rowNumber);
    }
    leftover = '';
  }

  let offset = bomSkip;
  const total = file.size;
  while (offset < total && !finished) {
    if (signal?.aborted) throw new AppError('ABORTED');
    const end = Math.min(total, offset + CHUNK_BYTES);
    let buf;
    try {
      buf = await file.slice(offset, end).arrayBuffer();
    } catch (e) {
      throw e; // NotReadableError etc. é traduzido por quem chamou
    }
    const text = decoder.decode(buf, { stream: end < total });
    offset = end;
    feed(text, false);
    if (onProgress) {
      const now = Date.now();
      if (now - lastProgress > 100) {
        lastProgress = now;
        onProgress(offset / total);
      }
    }
  }
  if (!finished) {
    const tail = decoder.decode(); // flush
    feed(tail, true);
  }
  if (headers === null) throw new AppError('CSV_NO_HEADER');
  if (onProgress) onProgress(1);
  return { headers, outHeaders, rowCount, delimiter, encoding };
}

/** Lê só o cabeçalho (para detectar colunas na tela e para resolver nomes antes da leitura completa). */
export async function peekCsvHeaders(file) {
  const r = await readCsv(file, { headersOnly: true, wantedHeaders: [] });
  return r.headers;
}

// ---------------------------------------------------------------------------
async function detectEncoding(file, quick) {
  const headBuf = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (headBuf[0] === 0xef && headBuf[1] === 0xbb && headBuf[2] === 0xbf) return { encoding: 'utf-8', bomSkip: 0 };
  if (headBuf[0] === 0xff && headBuf[1] === 0xfe) return { encoding: 'utf-16le', bomSkip: 0 };
  if (headBuf[0] === 0xfe && headBuf[1] === 0xff) return { encoding: 'utf-16be', bomSkip: 0 };

  // Arquivos binários renomeados para .csv (xlsx/zip/pdf) — erro claro, em vez de lixo.
  const sniff = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
  if (sniff[0] === 0x50 && sniff[1] === 0x4b) throw new AppError('CSV_BINARY', {}, 'ZIP signature (PK)');
  if (sniff[0] === 0xd0 && sniff[1] === 0xcf) throw new AppError('CSV_BINARY', {}, 'OLE signature');
  if (sniff.includes(0)) throw new AppError('CSV_BINARY', {}, 'NUL bytes');

  // Passada rápida validando UTF-8 no arquivo todo (não guarda nada).
  // Se algum byte não for UTF-8 válido, o arquivo é "ANSI" (Windows-1252),
  // o padrão do CSV exportado pelo Excel no Brasil.
  const limit = quick ? Math.min(file.size, 1024 * 1024) : file.size;
  const dec = new TextDecoder('utf-8', { fatal: true });
  try {
    for (let off = 0; off < limit; off += CHUNK_BYTES) {
      const buf = await file.slice(off, Math.min(limit, off + CHUNK_BYTES)).arrayBuffer();
      dec.decode(buf, { stream: off + CHUNK_BYTES < limit });
    }
    return { encoding: 'utf-8', bomSkip: 0 };
  } catch {
    return { encoding: 'windows-1252', bomSkip: 0 };
  }
}

function detectDelimiter(text) {
  // Conta candidatos na primeira linha não vazia, ignorando o que está entre aspas.
  let inQ = false;
  const counts = [0, 0, 0, 0];
  let seenContent = false;
  const max = Math.min(text.length, 200000);
  for (let i = 0; i < max; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) inQ = !inQ;
    else if (!inQ) {
      if (c === 10 || c === 13) {
        if (seenContent) break;
        continue;
      }
      seenContent = true;
      const k = c === 59 ? 0 : c === 44 ? 1 : c === 9 ? 2 : c === 124 ? 3 : -1;
      if (k >= 0) counts[k]++;
    }
  }
  let best = 0;
  for (let k = 1; k < 4; k++) if (counts[k] > counts[best]) best = k;
  return counts[best] === 0 ? ',' : DELIMS[best];
}
