// core/columns.js
// -----------------------------------------------------------------------------
// Resolução de NOMES DE COLUNA digitados na interface contra as colunas reais
// dos arquivos. É isto que torna o ID/chave/filtro 100% configuráveis pela
// tela: nada de nome de coluna fixo no código.
//
// Regra: nome exato primeiro; se não houver, aceita o mesmo nome ignorando
// maiúsculas/minúsculas e espaços nas pontas (ex.: "kunnr" -> "KUNNR").
// -----------------------------------------------------------------------------

export const canon = (s) => String(s ?? '').trim().toUpperCase();

/**
 * @param {string[]} requested nomes pedidos (como digitados)
 * @param {string[]} headers colunas reais
 * @returns {{ resolved: Map<string,string>, missing: string[] }} pedido -> nome real
 */
export function resolveColumns(requested, headers) {
  const exact = new Set(headers);
  const byCanon = new Map();
  for (const h of headers) {
    const k = canon(h);
    if (!byCanon.has(k)) byCanon.set(k, h);
  }
  const resolved = new Map();
  const missing = [];
  for (const r of requested) {
    const name = String(r).trim();
    if (exact.has(name)) resolved.set(r, name);
    else if (byCanon.has(canon(name))) resolved.set(r, byCanon.get(canon(name)));
    else missing.push(r);
  }
  return { resolved, missing };
}

/** Remove duplicados (ignorando caixa) preservando a primeira grafia e a ordem. */
export function uniqueCanon(names) {
  const seen = new Set();
  const out = [];
  for (const n of names) {
    const t = String(n).trim();
    if (!t) continue;
    const k = canon(t);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

/**
 * Faz o par de colunas entre origem e destino pelo nome (ignorando caixa).
 * @returns {{name:string, key:string, o:string|null, d:string|null}[]}
 */
export function pairColumns(originCols, destCols) {
  const dByCanon = new Map();
  for (const c of destCols) if (!dByCanon.has(canon(c))) dByCanon.set(canon(c), c);
  const used = new Set();
  const out = [];
  const seenO = new Set();
  for (const o of originCols) {
    const k = canon(o);
    if (seenO.has(k)) continue;
    seenO.add(k);
    const d = dByCanon.get(k) ?? null;
    if (d !== null) used.add(k);
    out.push({ name: o, key: k, o, d });
  }
  const seenD = new Set();
  for (const d of destCols) {
    const k = canon(d);
    if (used.has(k) || seenD.has(k) || seenO.has(k)) continue;
    seenD.add(k);
    out.push({ name: d, key: k, o: null, d });
  }
  return out;
}
