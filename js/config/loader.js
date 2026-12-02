// config/loader.js
// Carrega a configuração (tipos de comparação, entidades, favoritos e regras).
// Na versão "arquivo único" os dados vêm embutidos em globalThis.__EMBEDDED_CONFIG__
// (funciona com duplo clique, sem servidor). Na versão modular vêm de ./config via fetch.
import { AppError } from '../utils/errors.js';

async function fetchJson(url) {
  let res;
  try { res = await fetch(url); } catch (err) { throw new AppError('CONFIG_LOAD', { url }, err.message); }
  if (!res.ok) throw new AppError('CONFIG_LOAD', { url, status: res.status });
  try { return await res.json(); } catch (e) { throw new AppError('CONFIG_LOAD', { url }, 'JSON inválido'); }
}

export async function loadConfig() {
  const emb = globalThis.__EMBEDDED_CONFIG__;
  if (emb) return { comparisonTypes: emb.comparisonTypes, entities: emb.entities, favoriteFields: emb.favoriteFields };
  const [comparisonTypes, entities, favoriteFields] = await Promise.all([
    fetchJson('./config/comparisonTypes.json'),
    fetchJson('./config/entities.json'),
    fetchJson('./config/favoriteFields.json'),
  ]);
  return { comparisonTypes, entities, favoriteFields };
}
