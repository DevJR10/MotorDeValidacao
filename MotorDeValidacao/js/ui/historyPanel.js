// ui/historyPanel.js — lista do histórico (ver, comparar, baixar planilha executiva, excluir, exportar/importar).
import { loadHistory, deleteEntry, clearHistory, exportHistoryBlob, importHistoryFile, previousOf } from './history.js';
import { showError } from './errorPanel.js';
import { applyFormState } from './uploadController.js';
import { getExec, delExec, clearExec, pruneExec } from './execStore.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n ?? 0).toLocaleString('pt-BR');
function dl(blob, name) { const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name }); document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }

export function refreshHistoryPanel() {
  const list = loadHistory();
  $('historyCount').textContent = String(list.length);
  $('historyPanel').hidden = list.length === 0;
  pruneExec(list.map((h) => h.id)).catch(() => {});
  $('historyList').innerHTML = list.length ? `<div class="table-wrapper"><table class="data-table"><thead><tr><th>Data</th><th>Entidade</th><th>Registros</th><th>Válidos</th><th>Divergentes</th><th>Sucesso</th><th>vs. anterior</th><th>Campos analisados</th><th></th></tr></thead><tbody>${list.map(row).join('')}</tbody></table></div>` : '';
}
function row(h) {
  const s = h.summary; const prev = previousOf(h);
  let delta = '—';
  if (prev && s.clientSuccessRate != null && prev.summary.clientSuccessRate != null) { const d = Math.round((s.clientSuccessRate - prev.summary.clientSuccessRate) * 100) / 100; delta = `<span class="${d >= 0 ? 'delta--up' : 'delta--down'}">${d >= 0 ? '▲' : '▼'} ${Math.abs(d)} p.p.</span>`; }
  const fields = h.appliedFieldFilter?.length ? h.appliedFieldFilter.join(', ') : 'todos em comum';
  return `<tr><td>${esc(new Date(h.savedAt).toLocaleString('pt-BR'))}</td><td><b>${esc(h.entityName)}</b></td><td>${fmt(s.comparedPairs)}</td><td>${fmt(s.clientsValid)}</td><td>${fmt(s.clientsWithError)}</td><td>${s.clientSuccessRate == null ? 'N/A' : s.clientSuccessRate + '%'}</td><td>${delta}</td><td class="cell-clip" title="${esc(fields)}">${esc(fields)}</td><td><div class="history-actions"><button class="btn btn--primary btn--small" data-restore="${h.id}"${h.restore ? '' : ' disabled title="Validação antiga: não tem configuração guardada."'}>↺ Restaurar</button><button class="btn btn--ghost btn--small" data-xlsx="${h.id}" title="Baixar o resumo consolidado desta validação">⬇ Resumo</button><button class="btn btn--ghost btn--small" data-del="${h.id}">Excluir</button></div></td></tr>`;
}
export function initHistoryPanel() {
  $('historyList').addEventListener('click', async (e) => {
    const t = e.target.closest('button');
    const { del, restore, xlsx } = t?.dataset || {};
    try {
      if (del) { deleteEntry(del); await delExec(del); refreshHistoryPanel(); }
      else if (restore) {
        const h = loadHistory().find((x) => x.id === restore);
        showView('view-upload');
        await applyFormState(h?.restore, h?.savedAt);
      } else if (xlsx) {
        const h = loadHistory().find((x) => x.id === xlsx);
        const blob = await getExec(xlsx);
        if (!blob) { alert('O resumo consolidado desta validação não está mais disponível neste navegador (só as 10 validações mais recentes guardam a planilha). Refaça a validação para gerá-la novamente.'); return; }
        dl(blob, `Resumo Consolidado (${h?.entityName || 'validacao'}) ${String(h?.savedAt || '').replace(/[:.]/g, '-').slice(0, 19)}.xlsx`);
      }
    } catch (err) { showError(err); }
  });
  $('historyExportBtn').onclick = () => dl(exportHistoryBlob(), `historico-validacoes_${new Date().toISOString().slice(0, 10)}.json`);
  $('historyClearBtn').onclick = () => { if (confirm('Apagar todo o histórico desta sessão?')) { clearHistory(); clearExec(); refreshHistoryPanel(); } };
  $('historyImportInput').onchange = async (e) => { try { const n = await importHistoryFile(e.target.files[0]); refreshHistoryPanel(); alert(`${n} entrada(s) importada(s).`); } catch (err) { showError(err); } e.target.value = ''; };
  $('openHistoryBtn').onclick = () => { showView('view-upload'); $('historyPanel').hidden = false; $('historyPanel').scrollIntoView({ behavior: 'smooth' }); };
  refreshHistoryPanel();
}
let showView = () => {};
export function bindShowView(fn) { showView = fn; }
