// importers/apiImporter.js
// -----------------------------------------------------------------------------
// Conector de API REST (GET): devolve a LISTA de objetos da resposta. O
// importador unificado (datasetImporter.js) transforma isso no dataset comum.
// Erros viram AppError com a causa real (rede/CORS, HTTP, não-JSON, sem lista).
// -----------------------------------------------------------------------------

import { AppError } from '../utils/errors.js';

/**
 * @param {string} url
 * @param {{ headers?: object, arrayPath?: string }} [options]
 * @param {string} [side]
 * @returns {Promise<object[]>}
 */
export async function importApiRecords(url, options = {}, side = 'origin') {
  let response;
  try {
    response = await fetch(url, { method: 'GET', headers: options.headers || {} });
  } catch (err) {
    throw new AppError('API_NETWORK', { side, url }, String(err?.message || err));
  }

  if (!response.ok) {
    throw new AppError('API_HTTP', { side, url, status: response.status, statusText: response.statusText }, `HTTP ${response.status}`);
  }

  let json;
  try {
    json = await response.json();
  } catch (err) {
    throw new AppError('API_NOT_JSON', { side, url }, String(err?.message || err));
  }

  const rows = Array.isArray(json) ? json : getByPath(json, options.arrayPath) || json?.data || json?.results || json?.value;
  if (!Array.isArray(rows)) throw new AppError('API_NO_ARRAY', { side, url, arrayPath: options.arrayPath });
  return rows;
}

function getByPath(obj, path) {
  if (!path) return undefined;
  return path.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}
