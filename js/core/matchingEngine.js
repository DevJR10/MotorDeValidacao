// core/matchingEngine.js
// -----------------------------------------------------------------------------
// Correspondência entre registros do MESMO identificador (1:1, 1:N, N:1, N:N).
// Nunca compara por posição de linha.
//
// A "chave" aqui são só as colunas EXTRAS da chave composta (as que você
// digita na tela, além do ID). O ID em si já separou os grupos: todos os
// registros de um grupo têm o mesmo ID.
//
// Opera sobre LINHAS de datasets colunares (números), sem criar um objeto por
// registro — por isso aguenta centenas de milhares de linhas.
//
//   Sem colunas extras (cada ID tem 1 linha, ou você não informou chave):
//     1×1 → pareia direto. Grupo maior → pareamento guloso pelo maior número
//     de campos coincidentes.
//   Com colunas extras (ex.: KNVV = VKORG+VTWEG+SPART):
//     FASE 1 — assinatura completa (inclui alternativas De/Para, mesmo que
//              ambíguas: um valor de origem pode virar 2 de destino).
//     FASE 2 — resgate: linhas de destino que sobraram mas têm os campos
//              ESTÁVEIS (sem De/Para) iguais ao de alguma origem do mesmo ID
//              são pareadas — assim um valor convertido errado vira
//              divergência de campo, e não "sem correspondência".
// -----------------------------------------------------------------------------

import { normalizeValue } from './normalization.js';
import { acceptableTargets } from './ruleEngine.js';

const SEP = '␟'; // separador de unidade — não aparece em dados reais

/**
 * @typedef {object} MatchConfig
 * @property {any[][]} oKey colunas (arrays de valores) da chave extra no dataset de origem — uma por campo da chave
 * @property {any[][]} dKey idem no destino
 * @property {(object|null)[]} keyMappings mapeamento De/Para de cada campo da chave (ou null)
 * @property {{o:any[]|null, d:any[]|null, mapping:object|null}[]} scoreFields campos usados no pareamento guloso
 * @property {boolean} pairWithoutAgreement 1×1 sem chave pareia mesmo sem nenhum campo igual
 */

/**
 * @param {number[]} oRows linhas da origem pertencentes ao ID
 * @param {number[]} dRows linhas do destino pertencentes ao ID
 * @param {MatchConfig} cfg
 * @returns {{ pairsO:number[], pairsD:number[], unmatchedO:number[], unmatchedD:number[] }}
 */
export function matchGroups(oRows, dRows, cfg) {
  if (cfg.oKey.length) return matchByCompositeKey(oRows, dRows, cfg);

  // sem colunas extras: 1×1 direto (caso de 99% dos cadastros — rápido)
  if (oRows.length === 1 && dRows.length === 1 && cfg.pairWithoutAgreement) {
    return { pairsO: [oRows[0]], pairsD: [dRows[0]], unmatchedO: [], unmatchedD: [] };
  }
  return matchGeneric(oRows, dRows, cfg);
}

// ---------------------------------------------------------------------------
function signature(cols, row, idxs) {
  let s = '';
  for (let k = 0; k < idxs.length; k++) {
    if (k) s += SEP;
    s += normalizeValue(cols[idxs[k]][row]);
  }
  return s;
}

function matchByCompositeKey(oRows, dRows, cfg) {
  const nKey = cfg.oKey.length;
  const allIdx = [...Array(nKey).keys()];
  const destUsed = new Uint8Array(dRows.length);

  const destIndex = new Map(); // assinatura -> posições em dRows
  dRows.forEach((row, pos) => {
    const sig = signature(cfg.dKey, row, allIdx);
    const bucket = destIndex.get(sig);
    if (bucket) bucket.push(pos);
    else destIndex.set(sig, [pos]);
  });

  const pairsO = [];
  const pairsD = [];
  const matchedOrigin = new Uint8Array(oRows.length);

  // --- FASE 1 ---
  oRows.forEach((oRow, oPos) => {
    // IMPORTANTE: percorre TODAS as assinaturas candidatas (De/Para pode ser ambíguo).
    for (const sig of candidateSignatures(oRow, cfg)) {
      const bucket = destIndex.get(sig);
      if (!bucket) continue;
      const free = bucket.find((pos) => !destUsed[pos]);
      if (free === undefined) continue;
      destUsed[free] = 1;
      pairsO.push(oRow);
      pairsD.push(dRows[free]);
      matchedOrigin[oPos] = 1;
    }
  });

  // --- FASE 2: resgate por campos estáveis (sem De/Para) ---
  const mappedIdx = allIdx.filter((k) => cfg.keyMappings[k]?.map);
  if (mappedIdx.length) {
    const stableIdx = allIdx.filter((k) => !cfg.keyMappings[k]?.map);
    const stableIndex = new Map();
    oRows.forEach((row, pos) => {
      const sig = signature(cfg.oKey, row, stableIdx);
      if (!stableIndex.has(sig)) stableIndex.set(sig, pos); // qualquer origem do grupo serve de referência
    });
    dRows.forEach((dRow, dPos) => {
      if (destUsed[dPos]) return;
      const oPos = stableIndex.get(signature(cfg.dKey, dRow, stableIdx));
      if (oPos === undefined) return;
      destUsed[dPos] = 1;
      pairsO.push(oRows[oPos]);
      pairsD.push(dRow);
      matchedOrigin[oPos] = 1;
    });
  }

  const unmatchedO = oRows.filter((_, pos) => !matchedOrigin[pos]);
  const unmatchedD = dRows.filter((_, pos) => !destUsed[pos]);
  return { pairsO, pairsD, unmatchedO, unmatchedD };
}

/** Assinatura literal + todas as combinações via De/Para (inclusive ambíguas). */
function candidateSignatures(oRow, cfg) {
  const nKey = cfg.oKey.length;
  const literal = [];
  const alternatives = [];
  for (let k = 0; k < nKey; k++) {
    const norm = normalizeValue(cfg.oKey[k][oRow]);
    literal.push(norm);
    const targets = acceptableTargets(cfg.keyMappings[k], norm);
    alternatives.push(targets ? uniq([norm, ...targets.map((t) => t ?? '')]) : [norm]);
  }
  const sigs = [literal.join(SEP)];
  let combos = [''];
  alternatives.forEach((alts, k) => {
    combos = combos.flatMap((acc) => alts.map((a) => (k === 0 ? a : `${acc}${SEP}${a}`)));
  });
  for (const c of combos) sigs.push(c);
  return uniq(sigs);
}

// ---------------------------------------------------------------------------
function matchGeneric(oRows, dRows, cfg) {
  const used = new Uint8Array(dRows.length);
  const pairsO = [];
  const pairsD = [];
  const unmatchedO = [];

  for (const oRow of oRows) {
    let best = -1;
    let bestScore = -1;
    for (let pos = 0; pos < dRows.length; pos++) {
      if (used[pos]) continue;
      const score = scoreAgreement(oRow, dRows[pos], cfg.scoreFields);
      if (score > bestScore) {
        bestScore = score;
        best = pos;
      }
    }
    if (best >= 0 && (bestScore > 0 || cfg.pairWithoutAgreement)) {
      used[best] = 1;
      pairsO.push(oRow);
      pairsD.push(dRows[best]);
    } else {
      unmatchedO.push(oRow);
    }
  }
  return { pairsO, pairsD, unmatchedO, unmatchedD: dRows.filter((_, pos) => !used[pos]) };
}

function scoreAgreement(oRow, dRow, fields) {
  let score = 0;
  for (const f of fields) {
    const a = normalizeValue(f.o ? f.o[oRow] : undefined);
    const b = normalizeValue(f.d ? f.d[dRow] : undefined);
    if (a === b) {
      score++;
      continue;
    }
    const targets = acceptableTargets(f.mapping, a);
    if (targets && targets.includes(b)) score++;
  }
  return score;
}

function uniq(arr) {
  return [...new Set(arr)];
}
