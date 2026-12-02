// ui/execStore.js — guarda a planilha executiva de cada validação do histórico (IndexedDB, só neste navegador).
const DB = 'validador.planilhas.v1';
const T = 'exec';
const KEEP = 10; // mantém só as mais recentes (cada planilha pode ter dezenas de MB)

function open() {
  return new Promise((res, rej) => {
    let rq;
    try { rq = indexedDB.open(DB, 1); } catch (e) { rej(e); return; }
    rq.onupgradeneeded = () => rq.result.createObjectStore(T);
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
  });
}
async function tx(mode, fn) {
  const db = await open();
  try {
    return await new Promise((res, rej) => {
      const t = db.transaction(T, mode);
      const out = fn(t.objectStore(T));
      t.oncomplete = () => res(out?.result);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  } finally { db.close(); }
}
const safe = async (fn, fallback) => { try { return await fn(); } catch { return fallback; } };

export const putExec = (id, blob) => safe(() => tx('readwrite', (s) => s.put({ blob, at: Date.now() }, id)), null);
export const getExec = (id) => safe(async () => (await tx('readonly', (s) => s.get(id)))?.blob || null, null);
export const delExec = (id) => safe(() => tx('readwrite', (s) => s.delete(id)), null);
export const clearExec = () => safe(() => tx('readwrite', (s) => s.clear()), null);
export const listExecIds = () => safe(async () => (await tx('readonly', (s) => s.getAllKeys())) || [], []);
/** Remove planilhas de entradas que não existem mais e as mais antigas além do limite. */
export async function pruneExec(validIdsNewestFirst) {
  const have = await listExecIds();
  const keep = new Set(validIdsNewestFirst.slice(0, KEEP));
  for (const id of have) if (!keep.has(id)) await delExec(id);
}
