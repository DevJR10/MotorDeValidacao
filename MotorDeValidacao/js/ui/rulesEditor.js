// ui/rulesEditor.js
// -----------------------------------------------------------------------------
// Editor de regras De/Para direto na tela — resolve o problema de "não
// consigo adicionar regras": antes, a única forma de configurar DexPara era
// editando rules/<ENTIDADE>.json no código-fonte (e, no arquivo único, isso
// nem refletia sem eu remontar o HTML). Agora dá pra adicionar/editar/remover
// regras aqui, elas ficam salvas no navegador (localStorage) e têm
// prioridade sobre o arquivo — funciona nas duas versões (modular e
// standalone) porque a resolução de regras roda na thread principal, não no
// Worker (o Worker não tem acesso a localStorage).
// -----------------------------------------------------------------------------

import { resolveRulesForEntity, saveRules, clearSavedRules, hasSavedRules } from '../core/ruleEngine.js';

let container = null;
let currentEntityName = null;
let rows = []; // {field, origin, target} — target pode ter vários valores separados por vírgula
let usingSaved = false;

export function initRulesEditor(el) {
  container = el;
  container.innerHTML = `
    <div class="rules-editor__header">
      <span id="rulesEditorStatus" class="hint"></span>
      <button type="button" id="rulesEditorReset" class="btn btn--ghost btn--small">Restaurar do arquivo</button>
    </div>
    <div id="rulesEditorRows" class="rules-editor__rows"></div>
    <div class="rules-editor__add">
      <input type="text" id="ruleFieldInput" placeholder="Campo (ex: VKORG)" />
      <input type="text" id="ruleOriginInput" placeholder="Valor na origem (ex: 3000)" />
      <input type="text" id="ruleTargetInput" placeholder="Valor(es) no destino (ex: BR10 ou BR10, BR20)" />
      <button type="button" id="ruleAddBtn" class="btn btn--ghost btn--small">+ Adicionar regra</button>
    </div>
    <button type="button" id="ruleSaveBtn" class="btn btn--primary btn--small">Salvar regras desta entidade</button>
  `;

  container.querySelector('#ruleAddBtn').addEventListener('click', addRow);
  container.querySelector('#ruleSaveBtn').addEventListener('click', save);
  container.querySelector('#rulesEditorReset').addEventListener('click', resetToFile);

  ['#ruleFieldInput', '#ruleOriginInput', '#ruleTargetInput'].forEach((sel) => {
    container.querySelector(sel).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addRow();
      }
    });
  });
}

/** Carrega as regras da entidade informada (salvas localmente, ou do arquivo) para edição. */
export async function loadRulesEditorForEntity(entityName) {
  currentEntityName = entityName;
  usingSaved = hasSavedRules(entityName);
  const rules = await resolveRulesForEntity(entityName, { useRules: true }, {});
  rows = rulesToRows(rules);
  render();
}

/** Substitui as regras do editor (usado ao restaurar do histórico). */
export function setCurrentRules(rules) {
  rows = rulesToRows(rules);
  render();
}

/** Regras atualmente no editor (inclusive alterações ainda não salvas) — usadas ao iniciar a validação. */
export function getCurrentRules() {
  if (!currentEntityName) return null;
  return rowsToRules(currentEntityName, rows);
}

function rulesToRows(rules) {
  const out = [];
  for (const [field, mapping] of Object.entries(rules?.fieldMappings || {})) {
    for (const [origin, target] of Object.entries(mapping.map || {})) {
      out.push({ field, origin, target: Array.isArray(target) ? target.join(', ') : String(target ?? '') });
    }
  }
  return out;
}

function rowsToRules(entityName, rowList) {
  const fieldMappings = {};
  for (const row of rowList) {
    if (!row.field || !row.origin) continue;
    if (!fieldMappings[row.field]) fieldMappings[row.field] = { map: {} };
    const targets = row.target.split(',').map((t) => t.trim()).filter(Boolean);
    fieldMappings[row.field].map[row.origin] = targets.length > 1 ? targets : targets[0] ?? null;
  }
  return { table: entityName, fieldMappings };
}

function addRow() {
  const fieldInput = container.querySelector('#ruleFieldInput');
  const originInput = container.querySelector('#ruleOriginInput');
  const targetInput = container.querySelector('#ruleTargetInput');

  const field = fieldInput.value.trim().toUpperCase();
  const origin = originInput.value.trim();
  const target = targetInput.value.trim();

  if (!field || !origin || !target) {
    alert('Preencha campo, valor de origem e valor de destino para adicionar a regra.');
    return;
  }

  rows.push({ field, origin, target });
  fieldInput.value = '';
  originInput.value = '';
  targetInput.value = '';
  fieldInput.focus();
  render();
}

function removeRow(index) {
  rows.splice(index, 1);
  render();
}

function save() {
  if (!currentEntityName) return;
  saveRules(currentEntityName, rowsToRules(currentEntityName, rows));
  usingSaved = true;
  render();
  alert(`Regras salvas para ${currentEntityName} neste navegador. Serão usadas automaticamente nas próximas validações desta entidade.`);
}

async function resetToFile() {
  if (!currentEntityName) return;
  clearSavedRules(currentEntityName);
  await loadRulesEditorForEntity(currentEntityName);
}

function render() {
  const status = container.querySelector('#rulesEditorStatus');
  status.textContent = usingSaved
    ? `📌 Usando regras salvas por você neste navegador para ${currentEntityName}.`
    : `Usando regras do arquivo rules/${currentEntityName}.json (vazio se o arquivo não existir).`;

  const rowsContainer = container.querySelector('#rulesEditorRows');
  if (!rows.length) {
    rowsContainer.innerHTML = '<p class="hint">Nenhuma regra De/Para configurada ainda para esta entidade.</p>';
    return;
  }

  rowsContainer.innerHTML = `
    <table class="rules-editor__table">
      <thead><tr><th>Campo</th><th>Origem</th><th>Destino</th><th></th></tr></thead>
      <tbody>
        ${rows
          .map(
            (r, i) => `
          <tr>
            <td class="mono">${escapeHtml(r.field)}</td>
            <td class="mono">${escapeHtml(r.origin)}</td>
            <td class="mono">${escapeHtml(r.target)}</td>
            <td><button type="button" data-index="${i}" class="rules-editor__remove" aria-label="Remover regra">×</button></td>
          </tr>`
          )
          .join('')}
      </tbody>
    </table>
  `;
  rowsContainer.querySelectorAll('.rules-editor__remove').forEach((btn) => {
    btn.addEventListener('click', () => removeRow(Number(btn.dataset.index)));
  });
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
