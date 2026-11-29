import assert from 'node:assert';
import vm from 'node:vm';
import fs from 'node:fs';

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
  Object.defineProperty(el, 'innerHTML', { get() { return this._html || ''; }, set(v) { this._html = v; } });
  return el;
}
function makeBody() {
  return { _html: '', get innerHTML() { return this._html; }, set innerHTML(v) { this._html = v; }, querySelectorAll: () => [] };
}
function makePagination() {
  const listeners = {};
  return { _html: '', get innerHTML() { return this._html; }, set innerHTML(v) { this._html = v; }, addEventListener(evt, fn) { (listeners[evt] ||= []).push(fn); } };
}

const src = fs.readFileSync(new URL('../js/dashboard/divergenceTable.js', import.meta.url), 'utf-8').replace(/^export\s+/gm, '');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'divergenceTable.js' });
const initDivergenceTable = vm.runInContext('initDivergenceTable', sandbox);

// Cenário do relato: cliente 1 e 3 têm divergência no campo VKORG; cliente 2
// tem divergência em VTWEG. Usuário filtra por VKORG e clica em "validar
// filtrados" — só 1 e 3 deveriam ser validados, o 2 tem que continuar de fora.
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

let filterChangeCount = 0;
const api = initDivergenceTable({
  searchInput, typeFilterSelect, fieldFilterSelect, tableBody, pagination, divergences,
  isManuallyValidated: () => false, onToggleValidate: () => {},
  onFilterChange: () => { filterChangeCount++; },
});

// Simula o "render" inicial do dashboard, que capturaria os IDs disponíveis
// NAQUELE momento (sem filtro ainda) — é exatamente o que causava o bug: se
// o botão usasse essa lista capturada aqui, validaria todo mundo.
const idsNoMomentoDoRenderInicial = api.getFilteredDivKeys();
assert.deepStrictEqual(new Set(idsNoMomentoDoRenderInicial), new Set(['1#0::VKORG', '2#0::VTWEG', '3#0::VKORG']));

// Usuário filtra por VKORG DEPOIS do render.
fieldFilterSelect.value = 'VKORG';
fieldFilterSelect._fire('change');
assert.strictEqual(filterChangeCount, 1, 'onFilterChange deveria ter dado sinal pro botão atualizar a contagem exibida');

// O botão "validar filtrados" precisa ler os IDs DE NOVO nesse momento (é
// isso que o resultsController.js faz agora dentro do onclick) — não pode
// usar `idsNoMomentoDoRenderInicial`, que já está desatualizada.
const idsNoClique = api.getFilteredDivKeys();
assert.deepStrictEqual(new Set(idsNoClique), new Set(['1#0::VKORG', '3#0::VKORG']), 'validar filtrados deve pegar só quem está com VKORG, não todo mundo');
assert.notDeepStrictEqual(new Set(idsNoClique), new Set(idsNoMomentoDoRenderInicial), 'a lista no momento do clique tem que ser diferente da lista capturada antes do filtro (prova do bug antigo)');

console.log('✅ "Validar filtrados" usa o filtro atual no momento do clique, não uma lista desatualizada — bug corrigido.');
