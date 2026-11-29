// ui/fixedRulesInput.js
// -----------------------------------------------------------------------------
// Regras de valor fixo: "o campo X sempre tem que ser Y no destino,
// independente do valor de origem" (ex.: categoria de imposto sempre "1").
// Diferente do De/Para (que mapeia um valor de origem específico para um de
// destino), aqui o valor esperado é uma constante — a origem nem é olhada.
//
// Um mesmo campo pode ter MAIS DE UM valor aceito (ex.: TAXKD pode ser "1"
// OU "2") — por isso o estado interno é { CAMPO: [valor1, valor2, ...] },
// não um único valor por campo.
// -----------------------------------------------------------------------------

export function createFixedRulesInput(container) {
  let rules = {}; // { CAMPO: [valoresFixosAceitos] } — '' representa "vazio/nulo aceito"

  container.innerHTML = `
    <div class="fixed-rules-input">
      <div class="fixed-rules-input__list" data-role="list"></div>
      <div class="fixed-rules-input__add">
        <input type="text" data-role="field" placeholder="Campo (ex: TAXKD)" />
        <input type="text" data-role="value" placeholder="Valor fixo esperado no destino (ex: 1)" />
        <button type="button" data-role="add" class="btn btn--ghost btn--small">+ Adicionar</button>
        <button type="button" data-role="add-empty" class="btn btn--ghost btn--small">+ Aceitar vazio/nulo</button>
      </div>
    </div>
  `;

  const listEl = container.querySelector('[data-role="list"]');
  const fieldInput = container.querySelector('[data-role="field"]');
  const valueInput = container.querySelector('[data-role="value"]');

  function render() {
    const chips = [];
    for (const [field, values] of Object.entries(rules)) {
      values.forEach((v, i) => {
        const label = v === '' ? '(vazio/nulo)' : v;
        chips.push(
          `<span class="tag-chip">${escapeHtml(field)} = ${escapeHtml(label)}<button type="button" data-field="${escapeHtml(field)}" data-index="${i}" aria-label="Remover">×</button></span>`
        );
      });
    }
    listEl.innerHTML = chips.join('');
  }

  function addValue(field, value) {
    if (!field) return;
    if (!rules[field]) rules[field] = [];
    const already = rules[field].some((v) => v.toUpperCase() === value.toUpperCase());
    if (!already) rules[field].push(value);
  }

  function add() {
    const field = fieldInput.value.trim().toUpperCase();
    const value = valueInput.value.trim();
    if (!field || !value) return;
    addValue(field, value);
    fieldInput.value = '';
    valueInput.value = '';
    fieldInput.focus();
    render();
  }

  function addEmpty() {
    const field = fieldInput.value.trim().toUpperCase();
    if (!field) {
      alert('Preencha o nome do campo antes de aceitar vazio/nulo como valor válido.');
      return;
    }
    // '' é o valor: significa "destino em branco/nulo é considerado correto"
    // para esse campo — o motor já trata null/undefined/'' como '' na
    // normalização, então isso funciona sem mudança nenhuma no motor.
    addValue(field, '');
    fieldInput.value = '';
    fieldInput.focus();
    render();
  }

  container.querySelector('[data-role="add"]').addEventListener('click', add);
  container.querySelector('[data-role="add-empty"]').addEventListener('click', addEmpty);
  listEl.addEventListener('click', (e) => {
    const field = e.target?.dataset?.field;
    const index = e.target?.dataset?.index;
    if (field !== undefined && index !== undefined) {
      rules[field].splice(Number(index), 1);
      if (!rules[field].length) delete rules[field];
      render();
    }
  });
  [fieldInput, valueInput].forEach((input) => {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        add();
      }
    });
  });

  return {
    /** @returns {Record<string, string[]>} */
    getValues: () => JSON.parse(JSON.stringify(rules)),
    /** @param {Record<string, string|string[]>} v */
    setValues: (v) => {
      rules = {};
      for (const [field, val] of Object.entries(v || {})) {
        rules[field.toUpperCase()] = Array.isArray(val) ? [...val] : [val];
      }
      render();
    },
  };
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
