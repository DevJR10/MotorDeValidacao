// dashboard/pagedTables.js — tabelas paginadas ASSÍNCRONAS: o resultado fica no worker e a tela
// só pede a página que vai mostrar (50 linhas). Aguenta milhões de divergências.
const PAGE_SIZE = 50;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n).toLocaleString('pt-BR');
const SOURCE_LABEL = { literal: 'Igual', dexpara: 'DexPara', valorFixo: 'Valor fixo', manual: 'Manual' };
const PILL = { literal: 'ok', dexpara: 'dexpara', valorFixo: 'info', manual: 'resolved' };

function debounce(fn, ms = 300) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

export function initDivergenceTable({ client, els, onChanged, onError }) {
  const st = { field: 'all', type: 'all', state: 'all', search: '', page: 1 };
  let seq = 0;
  let last = null; // stats do último carregamento

  const filterArgs = () => ({ field: st.field, type: st.type, search: st.search });

  function renderStats(r) {
    const x = r.stats;
    last = x;
    els.stats.innerHTML = `
      <div class="div-stat div-stat--err"><b>${fmt(x.pending)}</b><span>pendentes</span></div>
      <div class="div-stat div-stat--info"><b>${fmt(x.manual)}</b><span>validadas manualmente</span></div>
      <div class="div-stat"><b>${fmt(x.filtered)}</b><span>nos filtros atuais</span></div>
      <div class="div-stat"><b>${fmt(x.filteredClients)}</b><span>clientes únicos nos filtros</span></div>`;
    const f = x.pendingScope;
    els.validateFilteredBtn.innerHTML = `✓ Validar divergências filtradas<small>${fmt(f.divergences)} divergência(s) · ${fmt(f.clients)} cliente(s)</small>`;
    els.validateFilteredBtn.disabled = f.divergences === 0;
    const a = x.pendingAll;
    els.validateAllBtn.innerHTML = `⚠ Validar todas as divergências<small>${fmt(a.divergences)} divergência(s) · ${fmt(a.clients)} cliente(s)</small>`;
    els.validateAllBtn.disabled = a.divergences === 0;
  }

  async function load() {
    const my = ++seq;
    els.tableBody.style.opacity = '.55';
    try {
      const r = await client.query('divergences', { ...st, pageSize: PAGE_SIZE });
      if (my !== seq) return;
      st.page = r.page;
      els.tableBody.innerHTML = r.rows.map((d) => `
        <tr class="${d.manuallyValidated ? 'row--resolved' : ''}">
          <td class="mono">${esc(d.id)}</td><td>${esc(d.field)}</td><td>${esc(d.origin)}</td><td>${esc(d.dest)}</td>
          <td>${d.manuallyValidated ? '<span class="status-pill status-pill--resolved">Validado manualmente</span>' : '<span class="status-pill status-pill--error">Pendente</span>'}</td>
          <td><button type="button" class="btn-validate ${d.manuallyValidated ? 'btn-validate--undo' : ''}" data-cell="${d.cell}">${d.manuallyValidated ? '↺ Desfazer campo' : '✓ Validar campo'}</button></td>
        </tr>`).join('') || '<tr><td colspan="6" class="empty-row">Nenhuma divergência encontrada com esse filtro.</td></tr>';
      els.pagination.innerHTML = `<button data-action="prev" ${r.page <= 1 ? 'disabled' : ''}>&larr; Anterior</button><span>Página ${fmt(r.page)} de ${fmt(r.pages)} · ${fmt(r.filtered)} de ${fmt(r.total)} divergências</span><button data-action="next" ${r.page >= r.pages ? 'disabled' : ''}>Próxima &rarr;</button>`;
      renderStats(r);
    } catch (e) { if (my === seq && e?.code !== 'ABORTED') onError(e); }
    finally { if (my === seq) els.tableBody.style.opacity = ''; }
  }

  const reset = () => { st.page = 1; load(); };
  const search = debounce(() => { st.search = els.search.value; reset(); });
  els.search.addEventListener('input', search);
  els.typeFilter.addEventListener('change', () => { st.type = els.typeFilter.value; reset(); });
  els.fieldFilter.addEventListener('change', () => { st.field = els.fieldFilter.value; reset(); });
  els.stateFilter.addEventListener('change', () => { st.state = els.stateFilter.value; reset(); });
  els.pagination.addEventListener('click', (e) => {
    const a = e.target?.dataset?.action;
    if (a === 'prev') st.page--; else if (a === 'next') st.page++; else return;
    load();
  });
  els.tableBody.addEventListener('click', async (e) => {
    const btn = e.target.closest('.btn-validate');
    if (!btn) return;
    btn.disabled = true;
    try { const r = await client.query('toggle', { cell: Number(btn.dataset.cell) }); onChanged(r.summary); await load(); } catch (err) { onError(err); }
  });
  const bulk = async (filter, resolved, msg) => {
    if (!confirm(msg)) return;
    els.validateFilteredBtn.disabled = els.validateAllBtn.disabled = true;
    try { const r = await client.query('bulk', { filter, resolved }); onChanged(r.summary); await load(); } catch (err) { onError(err); }
  };
  els.validateFilteredBtn.onclick = () => {
    const f = last?.pendingScope;
    if (f?.divergences) bulk(filterArgs(), true, `Validar manualmente ${fmt(f.divergences)} divergência(s) pendente(s) de ${fmt(f.clients)} cliente(s) que correspondem aos filtros atuais?\n\nAs demais divergências não serão alteradas.`);
  };
  els.validateAllBtn.onclick = () => {
    const a = last?.pendingAll;
    if (a?.divergences) bulk(null, true, `ATENÇÃO: validar manualmente TODAS as ${fmt(a.divergences)} divergência(s) pendente(s), de ${fmt(a.clients)} cliente(s), ignorando os filtros?\n\nOs valores dos arquivos não são alterados e a ação pode ser desfeita.`);
  };
  els.undoAllBtn.onclick = () => bulk(null, false, 'Desfazer TODAS as validações manuais? Os campos voltam a aparecer como divergência pendente.');

  return {
    setFields(fields) {
      els.fieldFilter.innerHTML = '<option value="all">Todos os campos</option>' + fields.map((f) => `<option value="${esc(f)}">${esc(f)}</option>`).join('');
      Object.assign(st, { field: 'all', type: 'all', state: 'all', search: '', page: 1 });
      els.typeFilter.value = 'all'; els.stateFilter.value = 'all'; els.search.value = '';
    },
    /** Usado pelo ranking de campos: aplica o filtro e mostra só as pendentes daquele campo. */
    setField(field) {
      st.field = field; st.state = 'pending'; st.page = 1; st.type = 'all'; st.search = '';
      els.fieldFilter.value = field; els.stateFilter.value = 'pending'; els.typeFilter.value = 'all'; els.search.value = '';
      load();
    },
    reload: load,
  };
}

export function initValidatedTable({ client, els, onError }) {
  const st = { source: 'all', search: '', page: 1 };
  let seq = 0;
  async function load() {
    const my = ++seq;
    try {
      const r = await client.query('validated', { ...st, pageSize: PAGE_SIZE });
      if (my !== seq) return;
      st.page = r.page;
      els.tableBody.innerHTML = r.rows.map((v) => `<tr><td class="mono">${esc(v.id)}</td><td>${esc(v.field)}</td><td>${esc(v.origin)}</td><td>${esc(v.dest)}</td><td><span class="status-pill status-pill--${PILL[v.source] || 'ok'}">${SOURCE_LABEL[v.source] || v.source}</span></td></tr>`).join('') || '<tr><td colspan="5" class="empty-row">Nenhum campo validado com esse filtro.</td></tr>';
      els.pagination.innerHTML = `<button data-action="prev" ${r.page <= 1 ? 'disabled' : ''}>&larr; Anterior</button><span>Página ${fmt(r.page)} de ${fmt(r.pages)} · ${fmt(r.filtered)} de ${fmt(r.total)} campos validados</span><button data-action="next" ${r.page >= r.pages ? 'disabled' : ''}>Próxima &rarr;</button>`;
    } catch (e) { if (my === seq) onError(e); }
  }
  els.search.addEventListener('input', debounce(() => { st.search = els.search.value; st.page = 1; load(); }));
  els.sourceFilter.addEventListener('change', () => { st.source = els.sourceFilter.value; st.page = 1; load(); });
  els.pagination.addEventListener('click', (e) => {
    const a = e.target?.dataset?.action;
    if (a === 'prev') st.page--; else if (a === 'next') st.page++; else return;
    load();
  });
  return { reset() { Object.assign(st, { source: 'all', search: '', page: 1 }); els.sourceFilter.value = 'all'; els.search.value = ''; load(); }, reload: load };
}
