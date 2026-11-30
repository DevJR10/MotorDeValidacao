// ui/history.js — histórico de validações guardado NO NAVEGADOR (sem dados, só números e campos a corrigir).
// STORAGE_MODE: 'session' = sobrevive a recarregar a página e some ao fechar a aba; 'local' = persiste até apagar.
import { AppError } from '../utils/errors.js';

export const STORAGE_MODE = 'session';
const KEY = 'validador.historico.v1';
const MAX_ENTRIES = 50;

function store() {
  try { return STORAGE_MODE === 'local' ? window.localStorage : window.sessionStorage; } catch { return null; }
}
export function loadHistory() {
  try { const raw = store()?.getItem(KEY); const a = raw ? JSON.parse(raw) : []; return Array.isArray(a) ? a : []; } catch { return []; }
}
function persist(list) {
  const s = store();
  if (!s) return false;
  try { s.setItem(KEY, JSON.stringify(list)); return true; }
  catch (e) {
    if (list.length > 1) { list.pop(); return persist(list); } // sem espaço: descarta as mais antigas
    throw new AppError('STORAGE_FULL', {}, e.message);
  }
}
const newId = () => `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Salva (ou atualiza, se `id` já existe) uma entrada. Devolve o id. */
export function saveEntry(entry, id = null) {
  const list = loadHistory();
  if (id) {
    const i = list.findIndex((h) => h.id === id);
    if (i >= 0) { list[i] = { ...entry, id, savedAt: list[i].savedAt, updatedAt: new Date().toISOString() }; persist(list); return id; }
  }
  const nid = newId();
  list.unshift({ ...entry, id: nid, savedAt: new Date().toISOString() });
  list.length = Math.min(list.length, MAX_ENTRIES);
  persist(list);
  return nid;
}
export function deleteEntry(id) { persist(loadHistory().filter((h) => h.id !== id)); }
export function clearHistory() { persist([]); }
export function previousOf(entry) { return loadHistory().find((h) => h.id !== entry.id && h.entityName === entry.entityName && new Date(h.savedAt) < new Date(entry.savedAt)) || null; }
export function exportHistoryBlob() { return new Blob([JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), entries: loadHistory() }, null, 1)], { type: 'application/json' }); }
export async function importHistoryFile(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { throw new AppError('HISTORY_INVALID', {}, 'JSON inválido'); }
  const entries = Array.isArray(data) ? data : data?.entries;
  if (!Array.isArray(entries)) throw new AppError('HISTORY_INVALID', {}, 'sem "entries"');
  const list = loadHistory();
  const have = new Set(list.map((h) => h.id));
  let added = 0;
  for (const e of entries) if (e && e.id && e.summary && !have.has(e.id)) { list.push(e); added++; }
  list.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
  list.length = Math.min(list.length, MAX_ENTRIES);
  persist(list);
  return added;
}
