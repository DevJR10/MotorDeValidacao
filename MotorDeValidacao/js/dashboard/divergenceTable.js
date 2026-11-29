// dashboard/divergenceTable.js
// -----------------------------------------------------------------------------
// Tabela de divergências com busca por texto (valor), filtro por CAMPO, filtro
// por TIPO (campo vazio / diferença de valor), botão "Validar" por linha
// (resolve SÓ aquela divergência específica — cliente+campo+linha, nunca as
// outras divergências do mesmo cliente), e dois botões de validação em massa
// (todos os filtrados / todos sem filtro nenhum).
//
// O estado do filtro (busca, campo, tipo, página) é preservado entre
// re-renderizações via `preserveState` — necessário porque validar uma
// divergência força o dashboard inteiro a re-renderizar, e o filtro não pode
// "sumir" nessa hora nem voltar a mostrar a lista inteira.
// -----------------------------------------------------------------------------

const PAGE_SIZE = 50;

const TYPE_FILTERS = {
  all: () => true,
  empty: (d) => d.isEmpty,
  valueDiff: (d) => !d.isEmpty,
};

export function initDivergenceTable({
  searchInput,
  typeFilterSelect,
  fieldFilterSelect,
  tableBody,
  pagination,
  divergences,
  isManuallyValidated,
  onToggleValidate,
  onFilterChange,
  preserveState,
}) {
  let filtered = divergences;
  let page = preserveState?.page || 1;

  // Popula o filtro de campo dinamicamente com os campos que realmente
  // aparecem nas divergências atuais.
  if (fieldFilterSelect) {
    const distinctFields = [...new Set(divergences.map((d) => d.field))].sort();
    const desired = preserveState?.field ?? fieldFilterSelect.value ?? 'all';
    fieldFilterSelect.innerHTML =
      '<option value="all">Todos os campos</option>' + distinctFields.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`).join('');
    fieldFilterSelect.value = distinctFields.includes(desired) ? desired : 'all';
  }
  if (preserveState?.search !== undefined) searchInput.value = preserveState.search;
  if (preserveState?.type !== undefined && typeFilterSelect) typeFilterSelect.value = preserveState.type;

  function currentFilterState() {
    return {
      search: searchInput.value,
      type: typeFilterSelect ? typeFilterSelect.value : 'all',
      field: fieldFilterSelect ? fieldFilterSelect.value : 'all',
      page,
    };
  }

  function computeFiltered() {
    const term = searchInput.value.trim().toUpperCase();
    const typeKey = typeFilterSelect ? typeFilterSelect.value : 'all';
    const fieldKey = fieldFilterSelect ? fieldFilterSelect.value : 'all';
    const typePredicate = TYPE_FILTERS[typeKey] || TYPE_FILTERS.all;

    return divergences.filter((d) => {
      if (fieldKey !== 'all' && d.field !== fieldKey) return false;
      if (!typePredicate(d)) return false;
      if (!term) return true;
      return (
        d.id.toUpperCase().includes(term) ||
        d.field.toUpperCase().includes(term) ||
        String(d.origin).toUpperCase().includes(term) ||
        String(d.dest).toUpperCase().includes(term)
      );
    });
  }

  /** Chamado quando o usuário MUDA um filtro de verdade — volta pra página 1. */
  function applyAsNewFilter() {
    filtered = computeFiltered();
    page = 1;
    render();
    if (onFilterChange) onFilterChange();
  }

  /** Chamado num re-render (ex.: depois de validar) — reaplica o MESMO filtro, sem resetar nada. */
  function reapplyKeepingPage() {
    filtered = computeFiltered();
    render();
  }

  function render() {
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    page = Math.min(page, totalPages);
    const start = (page - 1) * PAGE_SIZE;
    const pageItems = filtered.slice(start, start + PAGE_SIZE);

    tableBody.innerHTML =
      pageItems
        .map((d) => {
          const validated = d.manuallyValidated || (isManuallyValidated && isManuallyValidated(d.divKey));
          return `
        <tr class="${validated ? 'row--resolved' : ''}">
          <td class="mono">${escapeHtml(d.id)}</td>
          <td>${escapeHtml(d.field)}</td>
          <td>${escapeHtml(String(d.origin ?? ''))}</td>
          <td>${escapeHtml(String(d.dest ?? ''))}</td>
          <td>${validated ? '<span class="status-pill status-pill--resolved">Validado manualmente</span>' : '<span class="status-pill status-pill--error">Erro</span>'}</td>
          <td>
            <button type="button" class="btn-validate ${validated ? 'btn-validate--undo' : ''}" data-key="${escapeHtml(d.divKey)}">
              ${validated ? '↺ Desfazer campo' : '✓ Validar campo'}
            </button>
          </td>
        </tr>`;
        })
        .join('') || `<tr><td colspan="6" class="empty-row">Nenhuma divergência encontrada com esse filtro.</td></tr>`;

    pagination.innerHTML = `
      <button data-action="prev" ${page <= 1 ? 'disabled' : ''}>&larr; Anterior</button>
      <span>Página ${page} de ${totalPages} · ${filtered.length.toLocaleString('pt-BR')} de ${divergences.length.toLocaleString('pt-BR')} registros</span>
      <button data-action="next" ${page >= totalPages ? 'disabled' : ''}>Próxima &rarr;</button>
    `;

    if (onToggleValidate) {
      tableBody.querySelectorAll('.btn-validate').forEach((btn) => {
        btn.addEventListener('click', () => onToggleValidate(btn.dataset.key));
      });
    }
  }

  searchInput.addEventListener('input', applyAsNewFilter);
  if (typeFilterSelect) typeFilterSelect.addEventListener('change', applyAsNewFilter);
  if (fieldFilterSelect) fieldFilterSelect.addEventListener('change', applyAsNewFilter);
  pagination.addEventListener('click', (e) => {
    const action = e.target?.dataset?.action;
    if (action === 'prev') page--;
    if (action === 'next') page++;
    render();
  });

  reapplyKeepingPage(); // estado inicial — respeita preserveState em vez de sempre voltar pra página 1/sem filtro

  return {
    getFilterState: currentFilterState,
    /** Chaves (divKey) das divergências que estão passando pelo filtro ATUAL — usado por "validar filtrados". */
    getFilteredDivKeys: () => filtered.map((d) => d.divKey),
    /** Chaves (divKey) de TODAS as divergências, ignorando filtro — usado por "validar todos". */
    getAllDivKeys: () => divergences.map((d) => d.divKey),
  };
}

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
