// dashboard/validatedTable.js
// -----------------------------------------------------------------------------
// Aba "Clientes validados" — mostra, campo a campo, os valores que passaram
// na validação e COMO passaram: igual, DexPara, valor fixo, ou validado
// manualmente. Complementa a tabela de divergências (que só mostra o que
// deu errado) — aqui é a prova do que bateu certo.
// -----------------------------------------------------------------------------

const PAGE_SIZE = 50;

const SOURCE_LABELS = {
  literal: 'Igual',
  dexpara: 'DexPara',
  valorFixo: 'Valor fixo',
  manual: 'Manual',
};

// Cores por tipo de validação: igual = verde, DexPara = amarelo,
// valor fixo = azul, manual = teal (mesma cor usada em "Validado manualmente"
// na tabela de divergências).
const SOURCE_PILL_CLASS = {
  literal: 'ok',
  dexpara: 'dexpara',
  valorFixo: 'info',
  manual: 'resolved',
};

const VALIDATION_FILTERS = {
  all: () => true,
  literal: (r) => r.source === 'literal',
  dexpara: (r) => r.source === 'dexpara',
  valorFixo: (r) => r.source === 'valorFixo',
  manual: (r) => r.source === 'manual',
};

/**
 * Achata TODOS os campos que passaram na validação (visão por CAMPO, não por
 * cliente): percorre validRecords (registros 100% válidos), invalidRecords
 * (registros que AINDA têm algum campo com erro — mas os campos que já
 * bateram entram aqui do mesmo jeito) e manuallyResolvedRecords. Um campo
 * aparece aqui assim que ELE estiver certo, mesmo que o cliente/registro
 * ainda tenha outro campo pendente em outro lugar.
 */
export function buildValidatedRows(result) {
  const rows = [];
  const allRecords = [...(result.validRecords || []), ...(result.invalidRecords || []), ...(result.manuallyResolvedRecords || [])];
  for (const r of allRecords) {
    for (const f of r.fields || []) {
      if (f.status === 'error') continue; // só os campos que passaram — o que ainda está errado já aparece na tabela de divergências
      rows.push({ id: r.id, field: f.field, origin: f.origin, dest: f.dest, source: f.source || 'literal' });
    }
  }
  return rows;
}

export function initValidatedTable({ searchInput, sourceFilterSelect, tableBody, pagination, rows, preserveState }) {
  let filtered = rows;
  let page = preserveState?.page || 1;

  if (preserveState?.search !== undefined) searchInput.value = preserveState.search;
  if (preserveState?.source !== undefined && sourceFilterSelect) sourceFilterSelect.value = preserveState.source;

  function currentFilterState() {
    return { search: searchInput.value, source: sourceFilterSelect ? sourceFilterSelect.value : 'all', page };
  }

  function computeFiltered() {
    const term = searchInput.value.trim().toUpperCase();
    const key = sourceFilterSelect ? sourceFilterSelect.value : 'all';
    const predicate = VALIDATION_FILTERS[key] || VALIDATION_FILTERS.all;
    return rows.filter((r) => {
      if (!predicate(r)) return false;
      if (!term) return true;
      return (
        r.id.toUpperCase().includes(term) ||
        r.field.toUpperCase().includes(term) ||
        String(r.origin).toUpperCase().includes(term) ||
        String(r.dest).toUpperCase().includes(term)
      );
    });
  }

  function applyAsNewFilter() {
    filtered = computeFiltered();
    page = 1;
    render();
  }

  function render() {
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    page = Math.min(page, totalPages);
    const start = (page - 1) * PAGE_SIZE;
    const pageItems = filtered.slice(start, start + PAGE_SIZE);

    tableBody.innerHTML =
      pageItems
        .map(
          (r) => `
      <tr>
        <td class="mono">${escapeHtml(r.id)}</td>
        <td>${escapeHtml(r.field)}</td>
        <td>${escapeHtml(String(r.origin ?? ''))}</td>
        <td>${escapeHtml(String(r.dest ?? ''))}</td>
        <td><span class="status-pill status-pill--${SOURCE_PILL_CLASS[r.source] || 'ok'}">${SOURCE_LABELS[r.source] || r.source}</span></td>
      </tr>`
        )
        .join('') || `<tr><td colspan="5" class="empty-row">Nenhum registro validado encontrado com esse filtro.</td></tr>`;

    pagination.innerHTML = `
      <button data-action="prev" ${page <= 1 ? 'disabled' : ''}>&larr; Anterior</button>
      <span>Página ${page} de ${totalPages} · ${filtered.length.toLocaleString('pt-BR')} de ${rows.length.toLocaleString('pt-BR')} registros</span>
      <button data-action="next" ${page >= totalPages ? 'disabled' : ''}>Próxima &rarr;</button>
    `;
  }

  searchInput.addEventListener('input', applyAsNewFilter);
  if (sourceFilterSelect) sourceFilterSelect.addEventListener('change', applyAsNewFilter);
  pagination.addEventListener('click', (e) => {
    const action = e.target?.dataset?.action;
    if (action === 'prev') page--;
    if (action === 'next') page++;
    render();
  });

  filtered = computeFiltered();
  render();

  return { getFilterState: currentFilterState };
}

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
