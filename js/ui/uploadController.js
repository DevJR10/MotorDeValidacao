// ui/uploadController.js
// Tela 1. ID, chave composta e campos a analisar vêm SÓ da tela (nada fixo no código).
// Ao escolher um arquivo, o cabeçalho é lido (só a 1ª linha) para: sugerir nomes de coluna,
// conferir na hora se ID/chave/filtro existem e lembrar a configuração por entidade.
import { AppError, findSimilarColumn } from '../utils/errors.js';
import { createTagInput } from './tagInput.js';
import { createFixedRulesInput } from './fixedRulesInput.js';
import { initRulesEditor, loadRulesEditorForEntity, getCurrentRules, setCurrentRules } from './rulesEditor.js';
import { resolveRulesForEntity } from '../core/ruleEngine.js';
import { loadConfig } from '../config/loader.js';
import { showError } from './errorPanel.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SIDE_LABEL = { origin: 'Origem', dest: 'Destino' };

let cfg = null;
let client = null;
let keyInput = null;
let filterInput = null;
let fixedRulesInput = null;
let lastEntity = null;
const headers = { origin: null, dest: null }; // colunas detectadas por lado (null = desconhecido)

const norm = (s) => String(s ?? '').trim().toUpperCase();
const cfgKey = (ent) => `validador.cfg.${ent}`;
const readSaved = (ent) => { try { return JSON.parse(localStorage.getItem(cfgKey(ent)) || 'null'); } catch { return null; } };
const writeSaved = (ent, v) => { try { localStorage.setItem(cfgKey(ent), JSON.stringify(v)); } catch { /* sem armazenamento: segue sem lembrar */ } };

export async function initUploadController({ workerClient, onStart }) {
  client = workerClient;
  cfg = await loadConfig();
  populate('comparisonType', cfg.comparisonTypes, (k, c) => c.label);
  populate('entityName', cfg.entities, (k, c) => `${k} — ${c.label}`, { CUSTOM: 'Outra entidade (informar nome)' });
  buildSource('origin');
  buildSource('dest');

  keyInput = createTagInput($('keyFieldsContainer'), { placeholder: 'Colunas extras da chave (ex: VKORG) — Enter para adicionar', onChange: () => { renderChecks(); remember(); } });
  filterInput = createTagInput($('fieldFilterContainer'), { placeholder: 'Campos a analisar (ex: NAME1, STREET, CITY) — vazio = todos em comum', onChange: () => { renderChecks(); remember(); } });
  $('clearFieldFilterBtn').addEventListener('click', () => filterInput.setValues([]));
  fixedRulesInput = createFixedRulesInput($('fixedRulesContainer'));
  initRulesEditor($('rulesEditorContainer'));

  $('comparisonType').addEventListener('change', onConfigChanged);
  $('entityName').addEventListener('change', onConfigChanged);
  $('customEntityName').addEventListener('blur', onConfigChanged);
  $('reloadRulesBtn').addEventListener('click', onConfigChanged);
  $('startBtn').addEventListener('click', () => handleStart(onStart));
  await onConfigChanged();
}

function populate(id, dict, labelFn, extra = {}) {
  $(id).innerHTML = [...Object.entries(dict).map(([k, c]) => [k, labelFn(k, c)]), ...Object.entries(extra)].map(([k, l]) => `<option value="${esc(k)}">${esc(l)}</option>`).join('');
}
function entityName() {
  const sel = $('entityName').value;
  if (sel !== 'CUSTOM') return sel;
  return $('customEntityName').value.trim().toUpperCase() || 'CUSTOM';
}

// ------------------------------------------------------------------ origem/destino
function buildSource(side) {
  const box = $(`${side}Source`);
  box.innerHTML = `
    <h3>${SIDE_LABEL[side]}</h3>
    <label>Tipo de origem
      <select id="${side}Type"><option value="excel">Arquivo Excel (.xlsx)</option><option value="csv">Arquivo CSV (recomendado p/ volumes grandes)</option><option value="api">API REST (GET)</option></select>
    </label>
    <div id="${side}Fields"></div>
    <p id="${side}Check" class="check-line"></p>`;
  $(`${side}Type`).addEventListener('change', () => { renderSourceFields(side); headers[side] = null; renderChecks(); });
  renderSourceFields(side);
}
function renderSourceFields(side) {
  const type = $(`${side}Type`).value;
  const keep = $(`${side}IdField`)?.value || '';
  const idInput = (ph) => `<label>Coluna de ID desta ${side === 'origin' ? 'origem' : 'destino'}
      <input type="text" id="${side}IdField" list="cols-${side}" autocomplete="off" placeholder="${ph}" value="${esc(keep)}" /><datalist id="cols-${side}"></datalist></label>`;
  $(`${side}Fields`).innerHTML = type === 'api'
    ? `<label>URL do endpoint (GET)<input type="url" id="${side}Url" placeholder="https://api.exemplo.com/customers" /></label>
       ${idInput('propriedade do ID, ex: id')}
       <label>Caminho do array na resposta (opcional)<input type="text" id="${side}ArrayPath" placeholder="ex: data.items" /></label>`
    : `<label>Arquivo<input type="file" id="${side}File" accept="${type === 'excel' ? '.xlsx' : '.csv,.txt'}" /></label>${idInput('nome exato da coluna, ex: KUNNR')}`;
  $(`${side}IdField`).addEventListener('input', () => { renderChecks(); remember(); });
  $(`${side}File`)?.addEventListener('change', () => peek(side));
}
async function peek(side) {
  const file = $(`${side}File`).files[0];
  headers[side] = null;
  const chk = $(`${side}Check`);
  if (!file) { renderChecks(); return; }
  chk.className = 'check-line'; chk.textContent = 'Lendo cabeçalho…';
  try {
    const cols = await client.peek({ type: $(`${side}Type`).value, file }, side);
    headers[side] = cols || [];
    $(`cols-${side}`).innerHTML = headers[side].map((c) => `<option value="${esc(c)}"></option>`).join('');
    refreshSuggestions();
    autoFillId(side);
  } catch (e) { showError(e, { side }); chk.textContent = ''; }
  renderChecks();
}
/** Se o ID ainda está vazio, sugere a coluna lembrada para esta entidade (nunca inventa um nome). */
function autoFillId(side) {
  const input = $(`${side}IdField`);
  if (input.value.trim()) return;
  const saved = readSaved(entityName());
  const want = saved?.[side === 'origin' ? 'originId' : 'destId'];
  const hit = want && headers[side]?.find((h) => norm(h) === norm(want));
  if (hit) input.value = hit;
}
function refreshSuggestions() {
  const all = [...new Set([...(headers.origin || []), ...(headers.dest || [])])];
  keyInput?.setSuggestions(all);
  filterInput?.setSuggestions(all);
}

// ------------------------------------------------------------------ conferência inline
const has = (cols, name) => cols.some((c) => norm(c) === norm(name));
function renderChecks() {
  for (const side of ['origin', 'dest']) {
    const chk = $(`${side}Check`);
    const cols = headers[side];
    const id = $(`${side}IdField`)?.value.trim();
    if (!cols) { if (chk.textContent !== 'Lendo cabeçalho…') chk.textContent = ''; continue; }
    if (!id) { chk.className = 'check-line check-line--warn'; chk.textContent = `${cols.length} coluna(s) lidas. Informe a coluna de ID.`; continue; }
    if (has(cols, id)) { chk.className = 'check-line check-line--ok'; chk.textContent = `✓ Coluna "${id}" encontrada (${cols.length.toLocaleString('pt-BR')} colunas no arquivo).`; }
    else {
      const sim = findSimilarColumn(id, cols);
      chk.className = 'check-line check-line--error';
      chk.textContent = `✕ A coluna "${id}" não existe neste arquivo.${sim ? ` Você quis dizer "${sim}"?` : ` Colunas: ${cols.slice(0, 12).join(', ')}${cols.length > 12 ? '…' : ''}`}`;
    }
  }
  const verdict = (list, el) => {
    const known = ['origin', 'dest'].filter((s) => headers[s]);
    if (!list.length || !known.length) { el.textContent = ''; return; }
    const lines = [];
    for (const f of list) {
      const miss = known.filter((s) => !has(headers[s], f)).map((s) => (s === 'origin' ? 'na origem' : 'no destino'));
      if (miss.length) lines.push(`"${f}" não existe ${miss.join(' nem ')}`);
    }
    el.className = `check-line ${lines.length ? 'check-line--error' : 'check-line--ok'}`;
    el.textContent = lines.length ? `✕ ${lines.join('; ')}.` : `✓ ${list.length} campo(s) encontrado(s) ${known.length === 2 ? 'nos dois arquivos' : 'no arquivo'}.`;
  };
  if (keyInput) verdict(keyInput.getValues(), $('keyFieldsCheck'));
  if (filterInput) verdict(filterInput.getValues(), $('fieldFilterCheck'));
}

// ------------------------------------------------------------------ memória por entidade
function remember() {
  if (!cfg || lastEntity === null || restoring) return;
  writeSaved(lastEntity, {
    originId: $('originIdField')?.value.trim() || '',
    destId: $('destIdField')?.value.trim() || '',
    keyFields: keyInput?.getValues() || [],
    fieldFilter: filterInput?.getValues() || [],
  });
}
let restoring = false;

async function onConfigChanged() {
  $('customKeyRow').style.display = $('entityName').value === 'CUSTOM' ? 'flex' : 'none';
  const ent = entityName();
  if (ent !== lastEntity) {
    if (lastEntity !== null) remember();
    restoring = true;
    const saved = readSaved(ent);
    const sug = cfg.entities[ent]?.defaultKeyFields || [];
    keyInput.setValues(saved?.keyFields ?? sug);
    filterInput.setValues(saved?.fieldFilter ?? []);
    fixedRulesInput.setValues({});
    if ($('originIdField')) $('originIdField').value = saved?.originId || '';
    if ($('destIdField')) $('destIdField').value = saved?.destId || '';
    lastEntity = ent;
    restoring = false;
    autoFillId('origin'); autoFillId('dest');
    renderSuggestionChips();
    renderFavorites();
    renderChecks();
  }
  const ct = cfg.comparisonTypes[$('comparisonType').value];
  const hint = $('rulesHint');
  const panel = $('rulesEditorPanel');
  if (!ct?.useRules) { hint.textContent = '— Comparação literal: nenhuma regra De/Para será carregada.'; hint.className = 'hint'; panel.style.display = 'none'; return; }
  hint.textContent = '✓ Este tipo de comparação usa regras De/Para (DexPara) — configure abaixo, se precisar.';
  hint.className = 'hint hint--active';
  panel.style.display = 'block';
  try { await loadRulesEditorForEntity(ent); } catch (e) { showError(e); }
}

function chips(container, label, items, onAdd, onAll) {
  if (!items?.length) { container.innerHTML = ''; return; }
  container.innerHTML = `<span class="favorite-fields__label">${esc(label)}</span>${items.map((f) => `<button type="button" class="favorite-chip" data-f="${esc(f)}">${esc(f)}</button>`).join('')}<button type="button" class="favorite-chip favorite-chip--all" data-all="1">+ Adicionar todos</button>`;
  container.querySelectorAll('[data-f]').forEach((b) => b.addEventListener('click', () => onAdd(b.dataset.f)));
  container.querySelector('[data-all]').addEventListener('click', onAll);
}
const addTo = (input, vals) => { const cur = input.getValues(); const up = new Set(cur.map(norm)); input.setValues([...cur, ...vals.filter((v) => !up.has(norm(v)))]); };
function renderSuggestionChips() {
  const sug = cfg.entities[entityName()]?.suggestedKeyFields || [];
  chips($('keySuggestionRow'), `Chave sugerida para ${entityName()}:`, sug, (f) => addTo(keyInput, [f]), () => addTo(keyInput, sug));
}
function renderFavorites() {
  const fav = cfg.favoriteFields[entityName()] || [];
  chips($('favoriteFieldsContainer'), `Favoritos de ${entityName()}:`, fav, (f) => addTo(filterInput, [f]), () => addTo(filterInput, fav));
}

// ------------------------------------------------------------------ iniciar
function readSource(side) {
  const type = $(`${side}Type`).value;
  const idField = $(`${side}IdField`).value.trim();
  if (type === 'api') {
    const url = $(`${side}Url`).value.trim();
    if (!url) throw new AppError('API_URL_MISSING', { side });
    if (!idField) throw new AppError('ID_FIELD_MISSING', { side });
    const arrayPath = $(`${side}ArrayPath`).value.trim();
    return { source: { type, url, options: arrayPath ? { arrayPath } : {} }, idField };
  }
  const file = $(`${side}File`).files[0];
  if (!file) throw new AppError('FILE_MISSING', { side });
  if (!idField) throw new AppError('ID_FIELD_MISSING', { side });
  return { source: { type, file }, idField };
}

async function handleStart(onStart) {
  try {
    const ent = entityName();
    const ct = cfg.comparisonTypes[$('comparisonType').value];
    const o = readSource('origin');
    const d = readSource('dest');
    const rules = ct.useRules ? getCurrentRules() || (await resolveRulesForEntity(ent, ct, {})) : null;
    const fixed = fixedRulesInput.getValues();
    remember();
    onStart({
      originSource: o.source,
      destSource: d.source,
      idFields: { origin: o.idField, dest: d.idField },
      keyFields: keyInput.getValues(),
      fieldFilter: filterInput.getValues(),
      entityName: ent,
      rules,
      fixedValueRules: Object.keys(fixed).length ? fixed : null,
      comparisonLabel: ct.label,
      memoryLimitBytes: (() => { try { return performance.memory?.jsHeapSizeLimit || 0; } catch { return 0; } })(),
    });
  } catch (err) {
    showError(err);
  }
}

// ------------------------------------------------------------------ histórico: guardar / restaurar a configuração
/** Foto da configuração da tela (sem os arquivos em si): é o que o histórico guarda para restaurar depois. */
export function getFormState() {
  const side = (s) => {
    const type = $(`${s}Type`).value;
    return type === 'api'
      ? { type, url: $(`${s}Url`)?.value.trim() || '', arrayPath: $(`${s}ArrayPath`)?.value.trim() || '', idField: $(`${s}IdField`).value.trim() }
      : { type, fileName: $(`${s}File`)?.files[0]?.name || '', idField: $(`${s}IdField`).value.trim() };
  };
  const ct = $('comparisonType').value;
  let rules = null;
  try { rules = cfg.comparisonTypes[ct]?.useRules ? getCurrentRules() : null; } catch { rules = null; }
  return {
    version: 1,
    comparisonType: ct,
    entitySelect: $('entityName').value,
    customEntityName: $('customEntityName').value.trim(),
    origin: side('origin'),
    dest: side('dest'),
    keyFields: keyInput.getValues(),
    fieldFilter: filterInput.getValues(),
    fixedValueRules: fixedRulesInput.getValues(),
    rules,
  };
}

/** Reaplica uma configuração guardada. Só os arquivos precisam ser escolhidos de novo (o navegador não guarda arquivos). */
export async function applyFormState(st, savedAt) {
  if (!st) throw new AppError('UNKNOWN', {}, 'Esta entrada do histórico não tem configuração guardada.');
  restoring = true;
  try {
    const setSel = (id, v) => { const el = $(id); if ([...el.options].some((o) => o.value === v)) el.value = v; };
    setSel('comparisonType', st.comparisonType);
    setSel('entityName', st.entitySelect);
    $('customEntityName').value = st.customEntityName || '';
    lastEntity = null; // força recarregar tudo da entidade
    restoring = false;
    await onConfigChanged();
    restoring = true;
    for (const s of ['origin', 'dest']) {
      const v = st[s] || {};
      if ($(`${s}Type`).value !== v.type && v.type) { $(`${s}Type`).value = v.type; renderSourceFields(s); }
      headers[s] = null;
      $(`${s}IdField`).value = v.idField || '';
      if (v.type === 'api') { if ($(`${s}Url`)) $(`${s}Url`).value = v.url || ''; if ($(`${s}ArrayPath`)) $(`${s}ArrayPath`).value = v.arrayPath || ''; }
    }
    keyInput.setValues(st.keyFields || []);
    filterInput.setValues(st.fieldFilter || []);
    fixedRulesInput.setValues(st.fixedValueRules || {});
    if (st.rules && cfg.comparisonTypes[$('comparisonType').value]?.useRules) setCurrentRules(st.rules);
  } finally { restoring = false; }
  remember();
  renderChecks();
  const need = ['origin', 'dest'].map((s) => ({ s, v: st[s] || {} })).filter((x) => x.v.type !== 'api').map((x) => `${x.s === 'origin' ? 'origem' : 'destino'}${x.v.fileName ? ` (${x.v.fileName})` : ''}`);
  const when = savedAt ? new Date(savedAt).toLocaleString('pt-BR') : '';
  const box = $('restoreNotice');
  if (box) {
    box.hidden = false;
    box.textContent = `✓ Configuração restaurada do histórico${when ? ` de ${when}` : ''}: campos, chave, regras De/Para e valores fixos já estão preenchidos.${need.length ? ` Falta só selecionar o arquivo de ${need.join(' e ')} e clicar em Validar.` : ' É só clicar em Validar.'}`;
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}
