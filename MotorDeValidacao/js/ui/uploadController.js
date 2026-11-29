// ui/uploadController.js
// -----------------------------------------------------------------------------
// Tela 1: tipo de comparação, entidade (com suporte a nome customizado),
// regras De/Para (editor embutido), regras de valor fixo, filtro de campos
// (com favoritos por tabela) e origem dos dados. Ao clicar em "Iniciar
// validação", resolve tudo (inclusive as regras — que precisam ser
// resolvidas AQUI, na thread principal, porque usam localStorage) e delega
// ao Web Worker.
// -----------------------------------------------------------------------------

import { logger } from '../utils/logger.js';
import { createTagInput } from './tagInput.js';
import { createFixedRulesInput } from './fixedRulesInput.js';
import { initRulesEditor, loadRulesEditorForEntity, getCurrentRules } from './rulesEditor.js';
import { resolveRulesForEntity } from '../core/ruleEngine.js';

let comparisonTypes = {};
let entities = {};
let favoriteFields = {};
let fieldFilterInput = null;
let fixedRulesInput = null;
let lastEntityName = null; // usado para detectar troca de entidade e limpar filtros/regras da anterior

export async function initUploadController({ onStart }) {
  [comparisonTypes, entities, favoriteFields] = await Promise.all([
    fetchJson('./config/comparisonTypes.json'),
    fetchJson('./config/entities.json'),
    fetchJson('./config/favoriteFields.json'),
  ]);

  populateSelect('comparisonType', comparisonTypes, (key, cfg) => `${cfg.label}`);
  populateSelect('entityName', entities, (key, cfg) => `${key} — ${cfg.label}`, { extra: { CUSTOM: 'Outra entidade (nome e chave manuais)' } });

  buildSourceForm('origin', 'Origem');
  buildSourceForm('dest', 'Destino');

  fieldFilterInput = createTagInput(document.getElementById('fieldFilterContainer'));
  document.getElementById('clearFieldFilterBtn').addEventListener('click', () => fieldFilterInput.setValues([]));

  fixedRulesInput = createFixedRulesInput(document.getElementById('fixedRulesContainer'));

  initRulesEditor(document.getElementById('rulesEditorContainer'));

  document.getElementById('comparisonType').addEventListener('change', onConfigChanged);
  document.getElementById('entityName').addEventListener('change', onConfigChanged);
  document.getElementById('customEntityName').addEventListener('blur', onConfigChanged);
  document.getElementById('reloadRulesBtn').addEventListener('click', onConfigChanged);
  document.getElementById('startBtn').addEventListener('click', () => handleStart(onStart));

  await onConfigChanged();
}

async function fetchJson(url) {
  let response;
  try {
    response = await fetch(url);
  } catch (err) {
    throw new Error(`Não foi possível carregar ${url} (${err.message}).`);
  }
  if (!response.ok) {
    throw new Error(`Falha ao carregar ${url}: HTTP ${response.status} ${response.statusText}.`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error(`${url} não retornou um JSON válido.`);
  }
}

function populateSelect(id, dict, labelFn, { extra } = {}) {
  const select = document.getElementById(id);
  select.innerHTML = '';
  for (const [key, cfg] of Object.entries(dict)) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = labelFn(key, cfg);
    select.appendChild(opt);
  }
  if (extra) {
    for (const [key, label] of Object.entries(extra)) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = label;
      select.appendChild(opt);
    }
  }
}

/** Nome efetivo da entidade — considera o nome customizado quando "Outra entidade" está selecionada. */
function getEffectiveEntityName() {
  const selected = document.getElementById('entityName').value;
  if (selected !== 'CUSTOM') return selected;
  const custom = document.getElementById('customEntityName').value.trim().toUpperCase();
  return custom || 'CUSTOM';
}

function getEffectiveEntityConfig(entityName) {
  const selected = document.getElementById('entityName').value;
  if (selected !== 'CUSTOM') return entities[selected] || null;
  const raw = document.getElementById('customKeyFields').value.trim();
  return raw ? { primaryKey: raw.split(',').map((s) => s.trim()).filter(Boolean) } : null;
}

/** Roda sempre que tipo de comparação, entidade ou nome customizado mudam. */
async function onConfigChanged() {
  toggleCustomFields();

  const entityName = getEffectiveEntityName();

  // Trocou de entidade de verdade (não só o tipo de comparação) -> os filtros
  // de campo e as regras de valor fixo eram específicos da entidade anterior,
  // então não fazem sentido continuar aplicados na nova (ex.: filtro de campo
  // "VKORG" configurado para KNVV não deveria "vazar" pra uma validação de KNA1).
  if (lastEntityName !== null && entityName !== lastEntityName) {
    fieldFilterInput.setValues([]);
    fixedRulesInput.setValues({});
  }
  lastEntityName = entityName;

  updateFavoriteFieldChips();

  const comparisonType = comparisonTypes[document.getElementById('comparisonType').value];
  const hint = document.getElementById('rulesHint');

  const rulesPanel = document.getElementById('rulesEditorPanel');
  if (!comparisonType?.useRules) {
    hint.textContent = '— Comparação literal: nenhuma regra De/Para será carregada.';
    hint.className = 'hint';
    rulesPanel.style.display = 'none';
    return;
  }

  hint.textContent = '✓ Este tipo de comparação usa regras De/Para (DexPara) — configure abaixo, se precisar.';
  hint.className = 'hint hint--active';
  rulesPanel.style.display = 'block';

  try {
    await loadRulesEditorForEntity(entityName);
  } catch (err) {
    logger.warn(`Não foi possível carregar regras para ${entityName}: ${err.message}`);
  }
}

function toggleCustomFields() {
  const isCustom = document.getElementById('entityName').value === 'CUSTOM';
  document.getElementById('customKeyRow').style.display = isCustom ? 'flex' : 'none';
}

function updateFavoriteFieldChips() {
  const entityName = getEffectiveEntityName();
  const container = document.getElementById('favoriteFieldsContainer');
  const favorites = favoriteFields[entityName];

  if (!favorites || !favorites.length) {
    container.innerHTML = '';
    return;
  }

  container.innerHTML = `
    <span class="favorite-fields__label">Favoritos de ${entityName}:</span>
    ${favorites.map((f) => `<button type="button" class="favorite-chip" data-field="${f}">${f}</button>`).join('')}
    <button type="button" id="addAllFavoritesBtn" class="favorite-chip favorite-chip--all">+ Adicionar todos</button>
  `;
  container.querySelectorAll('.favorite-chip[data-field]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const current = fieldFilterInput.getValues();
      if (!current.some((v) => v.toUpperCase() === btn.dataset.field)) {
        fieldFilterInput.setValues([...current, btn.dataset.field]);
      }
    });
  });
  document.getElementById('addAllFavoritesBtn').addEventListener('click', () => {
    const current = fieldFilterInput.getValues();
    const currentUpper = new Set(current.map((v) => v.toUpperCase()));
    const merged = [...current, ...favorites.filter((f) => !currentUpper.has(f.toUpperCase()))];
    fieldFilterInput.setValues(merged);
  });
}

function buildSourceForm(prefix, label) {
  const container = document.getElementById(`${prefix}Source`);
  container.innerHTML = `
    <h3>${label}</h3>
    <label>Tipo de origem
      <select id="${prefix}Type">
        <option value="excel">Arquivo Excel (.xlsx)</option>
        <option value="csv">Arquivo CSV</option>
        <option value="api">API REST (GET)</option>
      </select>
    </label>
    <div id="${prefix}Fields"></div>
  `;
  const typeSelect = container.querySelector(`#${prefix}Type`);
  typeSelect.addEventListener('change', () => renderSourceFields(prefix));
  renderSourceFields(prefix);
}

function renderSourceFields(prefix) {
  const type = document.getElementById(`${prefix}Type`).value;
  const fieldsContainer = document.getElementById(`${prefix}Fields`);

  if (type === 'excel' || type === 'csv') {
    fieldsContainer.innerHTML = `
      <label>Arquivo
        <input type="file" id="${prefix}File" accept="${type === 'excel' ? '.xls,.xlsx' : '.csv'}" />
      </label>
      <label>Coluna de identificador (ID)
        <input type="text" id="${prefix}IdField" placeholder="ex: KUNNR" value="KUNNR" />
      </label>
    `;
  } else {
    fieldsContainer.innerHTML = `
      <label>URL do endpoint (GET)
        <input type="url" id="${prefix}Url" placeholder="https://api.exemplo.com/customers" />
      </label>
      <label>Propriedade do identificador (ID)
        <input type="text" id="${prefix}IdField" placeholder="ex: id ou KUNNR" value="id" />
      </label>
      <label>Caminho do array na resposta (opcional)
        <input type="text" id="${prefix}ArrayPath" placeholder="ex: data.items (deixe vazio se a resposta já é um array)" />
      </label>
    `;
  }
}

function readSource(prefix) {
  const type = document.getElementById(`${prefix}Type`).value;
  const idField = document.getElementById(`${prefix}IdField`).value.trim();
  if (!idField) throw new Error(`Informe a coluna/propriedade de identificador para a ${prefix === 'origin' ? 'origem' : 'destino'}.`);

  if (type === 'excel' || type === 'csv') {
    const file = document.getElementById(`${prefix}File`).files[0];
    if (!file) throw new Error(`Selecione o arquivo de ${prefix === 'origin' ? 'origem' : 'destino'}.`);
    return { type, file, idField };
  }

  const url = document.getElementById(`${prefix}Url`).value.trim();
  if (!url) throw new Error(`Informe a URL da API de ${prefix === 'origin' ? 'origem' : 'destino'}.`);
  const arrayPath = document.getElementById(`${prefix}ArrayPath`).value.trim();
  return { type, url, idField, options: arrayPath ? { arrayPath } : {} };
}

async function handleStart(onStart) {
  try {
    const comparisonTypeKey = document.getElementById('comparisonType').value;
    const comparisonType = comparisonTypes[comparisonTypeKey];
    const entityName = getEffectiveEntityName();
    const entityConfig = getEffectiveEntityConfig(entityName);

    // As regras já foram carregadas no editor (loadRulesEditorForEntity, disparado
    // pelo onConfigChanged) — usamos o estado atual dele (inclusive edições ainda
    // não salvas em localStorage) em vez de buscar de novo.
    const rules = comparisonType.useRules ? getCurrentRules() || (await resolveRulesForEntity(entityName, comparisonType, {})) : null;

    const fixedValueRules = fixedRulesInput.getValues();

    const originSource = readSource('origin');
    const destSource = readSource('dest');
    const fieldFilter = fieldFilterInput.getValues();

    onStart({
      originSource,
      destSource,
      entityName,
      rules,
      fixedValueRules: Object.keys(fixedValueRules).length ? fixedValueRules : null,
      entityConfig,
      fieldFilter: fieldFilter.length ? fieldFilter : null,
    });
  } catch (err) {
    logger.warn(err.message);
    alert(err.message);
  }
}
