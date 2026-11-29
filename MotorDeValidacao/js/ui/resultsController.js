// ui/resultsController.js
// -----------------------------------------------------------------------------
// Tela 3: dashboard. Recebe o resultado JÁ PRONTO do Worker — nenhuma
// comparação acontece aqui, só renderização. Mantém o estado de validação
// manual (campos específicos marcados como revisados — não clientes
// inteiros) e o estado dos filtros das tabelas (pra não "sumir" quando o
// dashboard re-renderiza depois de validar algo), e recalcula a versão
// "efetiva" do resultado a cada mudança, sem nunca alterar o resultado
// original do Worker.
// -----------------------------------------------------------------------------

import { renderHeroBanner, renderFieldFilterBanner, renderCoverageCards, renderQualityCards, renderPerformanceCards } from '../dashboard/cards.js';
import { renderClientsChart, renderCriticalFieldsChart } from '../dashboard/charts.js';
import { initDivergenceTable } from '../dashboard/divergenceTable.js';
import { buildValidatedRows, initValidatedTable } from '../dashboard/validatedTable.js';
import { createManualValidationStore, applyManualValidation } from '../dashboard/manualValidation.js';
import { exportDivergences, exportValid, exportUnmatched, exportDexPara, exportSummary } from '../exporters/excelExporter.js';

let rawResult = null;
const manualStore = createManualValidationStore();
let divergenceFilterState = null;
let validatedFilterState = null;

export function renderResults(result) {
  rawResult = result;
  manualStore.clear(); // novo resultado -> zera validações manuais da rodada anterior
  divergenceFilterState = null;
  validatedFilterState = null;
  render();
}

function render() {
  const effective = applyManualValidation(rawResult, manualStore.all());

  document.getElementById('resultEntity').textContent = effective.entityName;

  renderHeroBanner(document.getElementById('heroBanner'), effective);
  renderFieldFilterBanner(document.getElementById('fieldFilterBanner'), effective);

  renderCoverageCards(document.getElementById('coverageCards'), effective);
  renderQualityCards(document.getElementById('qualityCards'), effective);
  renderPerformanceCards(document.getElementById('performanceCards'), effective);

  renderClientsChart('clientsChart', effective.summary);
  renderCriticalFieldsChart('criticalFieldsChart', effective.topCriticalFields);

  const note = document.getElementById('manualValidationNote');
  const undoAllBtn = document.getElementById('undoAllValidationsBtn');
  if (manualStore.count() > 0) {
    note.style.display = 'block';
    note.innerHTML = `📌 ${manualStore.count()} campo(s) validado(s) manualmente nesta sessão (não persiste ao recarregar a página). Um cliente só sai da lista de divergências quando TODOS os campos dele estiverem resolvidos.`;
    undoAllBtn.style.display = 'inline-block';
    undoAllBtn.textContent = `↺ Desfazer todas as validações manuais (${manualStore.count()})`;
  } else {
    note.style.display = 'none';
    undoAllBtn.style.display = 'none';
  }
  undoAllBtn.onclick = () => {
    if (!manualStore.count()) return;
    if (!confirm(`Confirma desfazer as ${manualStore.count()} validação(ões) manual(is)? Os campos voltam a aparecer como divergência.`)) return;
    manualStore.clear();
    render();
  };

  const divergenceApi = initDivergenceTable({
    searchInput: document.getElementById('divergenceSearch'),
    typeFilterSelect: document.getElementById('divergenceTypeFilter'),
    fieldFilterSelect: document.getElementById('divergenceFieldFilter'),
    tableBody: document.getElementById('divergenceTableBody'),
    pagination: document.getElementById('divergencePagination'),
    divergences: effective.divergences,
    isManuallyValidated: (divKey) => manualStore.isValidated(divKey),
    onToggleValidate: (divKey) => {
      divergenceFilterState = divergenceApi.getFilterState();
      manualStore.toggle(divKey);
      render();
    },
    onFilterChange: () => refreshBulkValidateLabels(),
    preserveState: divergenceFilterState,
  });

  wireBulkValidateButtons(divergenceApi);
  refreshBulkValidateLabels();

  const validatedRows = buildValidatedRows(effective);
  initValidatedTable({
    searchInput: document.getElementById('validatedSearch'),
    sourceFilterSelect: document.getElementById('validatedSourceFilter'),
    tableBody: document.getElementById('validatedTableBody'),
    pagination: document.getElementById('validatedPagination'),
    rows: validatedRows,
    preserveState: validatedFilterState,
  });

  document.getElementById('exportDivergences').onclick = () => exportDivergences(effective).catch(reportExportError);
  document.getElementById('exportValid').onclick = () => exportValid(effective).catch(reportExportError);
  document.getElementById('exportUnmatched').onclick = () => exportUnmatched(effective).catch(reportExportError);
  document.getElementById('exportDexPara').onclick = () => exportDexPara(effective).catch(reportExportError);
  document.getElementById('exportSummary').onclick = () => exportSummary(effective).catch(reportExportError);

  // Fecho local — guarda referência pra refreshBulkValidateLabels() reusar.
  function refreshBulkValidateLabels() {
    const filteredBtn = document.getElementById('validateFilteredBtn');
    const allBtn = document.getElementById('validateAllBtn');
    const filteredKeys = divergenceApi.getFilteredDivKeys();
    const allKeys = divergenceApi.getAllDivKeys();
    filteredBtn.textContent = `✓ Validar todos os campos filtrados (${filteredKeys.length})`;
    filteredBtn.disabled = filteredKeys.length === 0;
    allBtn.textContent = `✓ Validar TODOS os campos com divergência (${allKeys.length})`;
    allBtn.disabled = allKeys.length === 0;
  }
}

/**
 * Liga os 2 botões de validação em massa. IMPORTANTE: as divKeys filtradas
 * são lidas DE NOVO, na hora do clique (via divergenceApi.getFilteredDivKeys()),
 * nunca de uma variável capturada antes — senão o botão valida com base num
 * filtro desatualizado. E cada divKey já identifica uma divergência
 * específica (cliente+campo+linha), então validar em massa nunca "vaza" pra
 * outros campos do mesmo cliente que não estavam no filtro.
 */
function wireBulkValidateButtons(divergenceApi) {
  const filteredBtn = document.getElementById('validateFilteredBtn');
  const allBtn = document.getElementById('validateAllBtn');

  filteredBtn.onclick = () => {
    const keys = divergenceApi.getFilteredDivKeys();
    if (!keys.length) return;
    if (!confirm(`Confirma validar manualmente ${keys.length} campo(s) filtrado(s)? Outros campos com divergência (fora do filtro) permanecem como estão.`)) return;
    keys.forEach((k) => manualStore.validate(k));
    render();
  };

  allBtn.onclick = () => {
    const keys = divergenceApi.getAllDivKeys();
    if (!keys.length) return;
    if (!confirm(`Confirma validar manualmente TODOS os ${keys.length} campo(s) com divergência? Isso ignora qualquer filtro ativo.`)) return;
    keys.forEach((k) => manualStore.validate(k));
    render();
  };
}

function reportExportError(err) {
  console.error('[Validador] Erro ao exportar planilha:', err);
  alert(`Erro ao gerar o arquivo: ${err.message}`);
}
