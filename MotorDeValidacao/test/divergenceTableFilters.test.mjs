import assert from 'node:assert';
import vm from 'node:vm';
import fs from 'node:fs';

// DOM mínimo o bastante pra testar a lógica de filtro/paginação sem precisar
// de jsdom — só o suficiente pra initDivergenceTable rodar de ponta a ponta.
function makeInput(initialValue = '') {
  const listeners = {};
  return {
    value: initialValue,
    addEventListener(evt, fn) { (listeners[evt] ||= []).push(fn); },
    _fire(evt) { (listeners[evt] || []).forEach((fn) => fn({})); },
  };
}
function makeSelect(initialValue = 'all') {
  const el = makeInput(initialValue);
  Object.defineProperty(el, 'innerHTML', {
    get() { return this._html || ''; },
    set(v) { this._html = v; },
  });
  return el;
}
function makeBody() {
  return { _html: '', get innerHTML() { return this._html; }, set innerHTML(v) { this._html = v; }, querySelectorAll: () => [] };
}
function makePagination() {
  const listeners = {};
  return {
    _html: '', get innerHTML() { return this._html; }, set innerHTML(v) { this._html = v; },
    addEventListener(evt, fn) { (listeners[evt] ||= []).push(fn); },
  };
}

const src = fs.readFileSync(new URL('../js/dashboard/divergenceTable.js', import.meta.url), 'utf-8').replace(/^export\s+/gm, '');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'divergenceTable.js' });
const initDivergenceTable = vm.runInContext('initDivergenceTable', sandbox);

// divKey único por divergência (cliente + campo + linha) — cliente 1 e 3 têm
// VKORG, cliente 2 tem VTWEG.
const divergences = [
  { id: '1', field: 'VKORG', origin: '3000', dest: '9999', status: 'error', isEmpty: false, divKey: '1#0::VKORG' },
  { id: '2', field: 'VTWEG', origin: '10', dest: '', status: 'error', isEmpty: true, divKey: '2#0::VTWEG' },
  { id: '3', field: 'VKORG', origin: '3000', dest: '8888', status: 'error', isEmpty: false, divKey: '3#0::VKORG' },
];

const searchInput = makeInput('');
const typeFilterSelect = makeSelect('all');
const fieldFilterSelect = makeSelect('all');
const tableBody = makeBody();
const pagination = makePagination();

const api = initDivergenceTable({
  searchInput, typeFilterSelect, fieldFilterSelect, tableBody, pagination, divergences,
  isManuallyValidated: () => false, onToggleValidate: () => {},
});

// Sem filtro nenhum: as 3 divergências devem estar disponíveis para "validar todos".
assert.deepStrictEqual(new Set(api.getAllDivKeys()), new Set(['1#0::VKORG', '2#0::VTWEG', '3#0::VKORG']));
assert.deepStrictEqual(new Set(api.getFilteredDivKeys()), new Set(['1#0::VKORG', '2#0::VTWEG', '3#0::VKORG']));
console.log('✅ Sem filtro: "validar todos" e "validar filtrados" cobrem as 3 divergências.');

// Filtra por campo = VKORG -> só as divergências dos clientes 1 e 3 (VKORG) devem ficar no filtrado.
fieldFilterSelect.value = 'VKORG';
fieldFilterSelect._fire('change');
assert.deepStrictEqual(new Set(api.getFilteredDivKeys()), new Set(['1#0::VKORG', '3#0::VKORG']), 'filtro por campo VKORG deve trazer só as divergências de VKORG (clientes 1 e 3)');
assert.deepStrictEqual(new Set(api.getAllDivKeys()), new Set(['1#0::VKORG', '2#0::VTWEG', '3#0::VKORG']), '"validar todos" continua ignorando o filtro');
console.log('✅ Filtro por campo específico funciona e "validar todos" continua abrangendo tudo.');

// Filtra por valor (busca) = "8888" -> só a divergência do cliente 3.
fieldFilterSelect.value = 'all';
fieldFilterSelect._fire('change');
searchInput.value = '8888';
searchInput._fire('input');
assert.deepStrictEqual(new Set(api.getFilteredDivKeys()), new Set(['3#0::VKORG']), 'filtro por valor "8888" deve trazer só a divergência do cliente 3');
console.log('✅ Filtro por valor (busca) funciona corretamente para a validação em massa filtrada.');

// Estado do filtro é reportado corretamente (usado para persistir entre re-renders).
const state = api.getFilterState();
assert.strictEqual(state.search, '8888');
assert.strictEqual(state.field, 'all');
console.log('✅ getFilterState() reporta o estado atual do filtro corretamente.');

// ---------------------------------------------------------------------------
// Persistência do filtro entre re-renderizações (ex.: depois de validar uma
// divergência, o dashboard inteiro re-renderiza — o filtro não pode sumir
// nessa hora, nem voltar a mostrar a lista inteira).
// ---------------------------------------------------------------------------
{
  const searchInput2 = makeInput('');
  const typeFilterSelect2 = makeSelect('all');
  const fieldFilterSelect2 = makeSelect('all');
  const tableBody2 = makeBody();
  const pagination2 = makePagination();
  const args2 = {
    searchInput: searchInput2, typeFilterSelect: typeFilterSelect2, fieldFilterSelect: fieldFilterSelect2,
    tableBody: tableBody2, pagination: pagination2, divergences,
    isManuallyValidated: () => false, onToggleValidate: () => {},
  };

  const apiA = initDivergenceTable(args2);
  fieldFilterSelect2.value = 'VTWEG';
  fieldFilterSelect2._fire('change');
  assert.strictEqual(apiA.getFilteredDivKeys().join(','), '2#0::VTWEG');

  // "re-render" simulado: chama initDivergenceTable de novo, com os MESMOS elementos DOM.
  const apiB = initDivergenceTable(args2);
  assert.strictEqual(fieldFilterSelect2.value, 'VTWEG', 'o <select> de campo continua com VTWEG selecionado após o re-render');
  assert.strictEqual(apiB.getFilteredDivKeys().join(','), '2#0::VTWEG', 'o filtro por VTWEG continua aplicado após o re-render — a lista NÃO volta a mostrar tudo');

  console.log('✅ Filtro permanece aplicado depois de um re-render — validar não faz o filtro sumir nem volta a listagem completa.');
}
