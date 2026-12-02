// ui/resultsController.js — Tela 3. O resultado fica no worker; aqui só se renderiza o resumo e
// se pedem páginas/arquivos. Mantém o histórico sincronizado (inclusive após validação manual).
import { renderHeader, renderHero, renderQuality, renderCoverage, renderRules, renderRanking } from '../dashboard/dashboard.js';
import { initDivergenceTable, initValidatedTable } from '../dashboard/pagedTables.js';
import { renderWarnings, showError } from './errorPanel.js';
import { saveEntry, loadHistory } from './history.js';
import { putExec } from './execStore.js';

const $ = (id) => document.getElementById(id);
let client = null;
let divTable = null;
let valTable = null;
let currentSummary = null;
let historyId = null;
let onHistoryChanged = () => {};
let saveTimer = null;

export function initResults({ workerClient, onHistory }) {
  client = workerClient;
  onHistoryChanged = onHistory || (() => {});
  divTable = initDivergenceTable({
    client,
    els: { search: $('divergenceSearch'), typeFilter: $('divergenceTypeFilter'), fieldFilter: $('divergenceFieldFilter'), stateFilter: $('divergenceStateFilter'), tableBody: $('divergenceTableBody'), pagination: $('divergencePagination'), validateFilteredBtn: $('validateFilteredBtn'), validateAllBtn: $('validateAllBtn'), undoAllBtn: $('undoAllValidationsBtn'), stats: $('divStats') },
    onChanged: (summary) => { applySummary(summary); scheduleHistorySave(); valTable.reload(); },
    onError: (e) => showError(e),
  });
  valTable = initValidatedTable({
    client,
    els: { search: $('validatedSearch'), sourceFilter: $('validatedSourceFilter'), tableBody: $('validatedTableBody'), pagination: $('validatedPagination') },
    onError: (e) => showError(e),
  });

  // Menu "Exportações"
  const menu = $('exportMenu');
  const btn = $('exportMenuBtn');
  const toggle = (open) => { menu.hidden = !open; btn.setAttribute('aria-expanded', String(open)); };
  btn.onclick = (e) => { e.stopPropagation(); toggle(menu.hidden); };
  document.addEventListener('click', (e) => { if (!menu.hidden && !menu.contains(e.target)) toggle(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggle(false); });
  const exp = (id, kind, prefix, label) => ($(id).onclick = () => { toggle(false); return download(kind, prefix, label); });
  exp('exportExecutive', 'executive', 'Resumo Consolidado', 'Resumo consolidado');
  exp('exportDivergences', 'divergences', 'Divergencias', 'Divergências');
  exp('exportValid', 'valid', 'Validados', 'Válidos');
  exp('exportUnmatched', 'unmatched', 'SemCorrespondencia', 'Sem correspondência');
}

/** Progresso de exportação (mensagens do worker). */
export function onExportProgress(m) {
  const box = $('exportProgress');
  if (!box || box.hidden) return;
  if (typeof m.percent === 'number') $('exportProgressBar').style.width = `${m.percent}%`;
  if (m.message) $('exportProgressLabel').textContent = m.message;
}

let lastRestore = null;
let bg = Promise.resolve();
let bgTimer = null;

export async function showResults(summary, restore = null) {
  historyId = null;
  lastRestore = restore;
  $('resultEntity').textContent = summary.entityName;
  divTable.setFields(summary.fieldsAnalyzed);
  valTable.reset();
  applySummary(summary);
  renderWarnings($('warningsBanner'), summary.warnings);
  await divTable.reload();
  await saveHistoryNow();
}

function applySummary(summary) {
  currentSummary = summary;
  renderHeader(summary);
  renderHero($('heroKpi'), summary);
  renderQuality($('qualityCards'), summary);
  renderCoverage($('coverageLine'), summary);
  renderRules($('ruleCards'), summary);
  renderRanking($('fieldRanking'), summary, (field) => { divTable.setField(field); $('divergencesPanel').scrollIntoView({ behavior: 'smooth', block: 'start' }); });
  const n = summary.summary.divergencesManual || 0;
  const note = $('manualValidationNote');
  const undo = $('undoAllValidationsBtn');
  note.style.display = n ? 'block' : 'none';
  undo.style.display = n ? 'inline-block' : 'none';
  if (n) {
    note.textContent = `📌 ${n.toLocaleString('pt-BR')} divergência(s) validada(s) manualmente. O cliente só fica válido quando não restar nenhuma pendência. As divergências originais continuam registradas para rastreabilidade.`;
    undo.textContent = `↺ Desfazer todas as validações manuais (${n.toLocaleString('pt-BR')})`;
  }
}

function scheduleHistorySave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveHistoryNow().catch((e) => showError(e)), 800);
}
async function saveHistoryNow() {
  try {
    const entry = await client.query('history');
    if (lastRestore) entry.restore = lastRestore;
    historyId = saveEntry(entry, historyId);
    queueExecutive(historyId);
    const el = $('historyNote');
    el.textContent = '✓ salvo no histórico';
    el.title = 'Esta validação foi salva no histórico (fica no navegador enquanto a aba estiver aberta).';
    onHistoryChanged();
  } catch (e) { showError(e); }
}

/** Taxa da validação anterior da mesma entidade (para o comparativo do resumo), ou null. */
function previousRun() {
  const list = loadHistory();
  const cur = list.find((h) => h.id === historyId);
  if (!cur) return null;
  const prev = list.find((h) => h.id !== cur.id && h.entityName === cur.entityName && h.savedAt < cur.savedAt && h.summary?.clientSuccessRate != null);
  return prev ? { rate: prev.summary.clientSuccessRate, at: prev.savedAt } : null;
}

/** Gera em segundo plano a planilha executiva desta validação e guarda no histórico (para baixar depois). */
function queueExecutive(id) {
  clearTimeout(bgTimer);
  bgTimer = setTimeout(() => {
    bg = bg.then(async () => {
      if (exporting || id !== historyId) return;
      try { await putExec(id, await client.export('executive', { previous: previousRun() })); onHistoryChanged(); } catch { /* sem espaço/IndexedDB: o histórico segue sem a planilha */ }
    });
  }, 2500);
}

function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

let exporting = false;
async function download(kind, prefix, label) {
  if (exporting) return;
  await bg;
  exporting = true;
  const box = $('exportProgress');
  box.hidden = false;
  $('exportProgressBar').style.width = '2%';
  $('exportProgressLabel').textContent = `Gerando ${label.toLowerCase()}…`;
  $('exportMenuBtn').disabled = true;
  try {
    const blob = await client.export(kind, kind === 'executive' ? { previous: previousRun() } : undefined);
    triggerDownload(blob, kind === 'executive' ? `Resumo Consolidado (${currentSummary.entityName}).xlsx` : `${prefix}_${currentSummary.entityName}_${stamp()}.${kind === 'validatedCsv' ? 'csv' : 'xlsx'}`);
    $('exportProgressLabel').textContent = `${label} gerada ✓`;
    $('exportProgressBar').style.width = '100%';
    setTimeout(() => { box.hidden = true; }, 2500);
  } catch (e) { box.hidden = true; showError(e, { phase: 'export' }); }
  finally { exporting = false; $('exportMenuBtn').disabled = false; }
}
