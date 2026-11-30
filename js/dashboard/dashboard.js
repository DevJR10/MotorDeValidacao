// dashboard/dashboard.js — renderiza o dashboard a partir do resumo REAL do store (sem dados fixos).
// Cores: verde = aprovado · vermelho = divergência pendente · âmbar = atenção · azul/turquesa = informação · cinza = neutro.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n ?? 0).toLocaleString('pt-BR');
const pctText = (v) => (v === null || v === undefined ? 'N/A' : `${String(v).replace('.', ',')}%`);
const rateTone = (v) => (v === null || v === undefined ? 'neutral' : v >= 95 ? 'ok' : v >= 80 ? 'warn' : 'error');

export function renderHeader(summary) {
  const n = summary.fieldsAnalyzed.length;
  document.getElementById('fieldsSummary').textContent = `${fmt(n)} campo${n === 1 ? '' : 's'} analisado${n === 1 ? '' : 's'} — Ver campos`;
  const filtered = summary.appliedFieldFilter?.length;
  document.getElementById('fieldsList').innerHTML = `${filtered ? '<em>Filtro aplicado:</em> ' : '<em>Todos os campos em comum:</em> '}${summary.fieldsAnalyzed.map((f) => `<code>${esc(f)}</code>`).join(' ')}`;
}

export function renderHero(el, summary) {
  const s = summary.summary;
  const tone = rateTone(s.clientSuccessRate);
  const comp = s.clientsCompared;
  const okPct = comp ? (s.clientsValid / comp) * 100 : 0;
  el.className = `hero-kpi hero-kpi--${tone}`;
  el.innerHTML = `
    <span class="hero-kpi__label">Taxa de sucesso</span>
    <span class="hero-kpi__value">${pctText(s.clientSuccessRate)}</span>
    <span class="hero-kpi__sub">${comp ? `${fmt(s.clientsValid)} de ${fmt(comp)} clientes comparados sem divergência pendente` : 'Nenhum cliente comparado — indicador não aplicável'}</span>
    <div class="distbar" role="img" aria-label="Distribuição de clientes">
      <span class="distbar__ok" style="width:${okPct}%"></span><span class="distbar__err" style="width:${comp ? 100 - okPct : 0}%"></span>
    </div>
    <div class="distbar__legend"><span><i class="dot dot--ok"></i>${fmt(s.clientsValid)} válidos</span><span><i class="dot dot--err"></i>${fmt(s.clientsWithError)} com divergência</span></div>
    ${s.clientSuccessRateOriginal !== null && s.clientSuccessRateOriginal !== s.clientSuccessRate ? `<span class="hero-kpi__orig">Taxa original (antes das validações manuais): ${pctText(s.clientSuccessRateOriginal)}</span>` : ''}`;
}

function cards(el, list) {
  el.innerHTML = list.map((c) => `<div class="card card--${c.tone || 'neutral'}"><span class="card__value">${c.value}</span><span class="card__label">${c.label}</span>${c.sub ? `<span class="card__sub">${c.sub}</span>` : ''}</div>`).join('');
}

export function renderQuality(el, summary) {
  const s = summary.summary;
  cards(el, [
    { label: 'Clientes válidos', value: fmt(s.clientsValid), tone: 'ok', sub: s.clientsManuallyValidated ? `${fmt(s.clientsManuallyValidated)} por validação manual` : '' },
    { label: 'Clientes com divergência', value: fmt(s.clientsWithError), tone: s.clientsWithError ? 'error' : 'ok' },
    { label: 'Campos com divergência', value: fmt(s.fieldsWithErrorsCount), tone: s.fieldsWithErrorsCount ? 'error' : 'ok' },
  ]);
}

/** Cobertura resumida em UMA linha de texto (sem cartões). */
export function renderCoverage(el, summary) {
  const s = summary.summary;
  const parts = [
    `${fmt(s.originRecordCount)} registros na origem${s.originRecordCount === s.uniqueOriginIds ? '' : ` (${fmt(s.uniqueOriginIds)} IDs únicos)`}`,
    `${fmt(s.destRecordCount)} no destino${s.destRecordCount === s.uniqueDestIds ? '' : ` (${fmt(s.uniqueDestIds)} IDs únicos)`}`,
    `${fmt(s.clientsOnlyOrigin)} cliente(s) só na origem`,
    `${fmt(s.clientsOnlyDest)} só no destino`,
  ];
  if (s.clientsPartial) parts.push(`${fmt(s.clientsPartial)} com correspondência parcial`);
  el.textContent = parts.join(' · ');
}

export function renderRules(el, summary) {
  const s = summary.summary;
  const comp = s.clientsCompared;
  const share = (n) => (comp ? `${pctText(Math.round((n / comp) * 1000) / 10)} dos clientes comparados` : '');
  cards(el, [
    { label: 'Clientes aprovados via DexPara', value: fmt(s.clientsWithDexPara), tone: 'info', sub: share(s.clientsWithDexPara) },
    { label: 'Clientes aprovados via regras fixas', value: fmt(s.clientsWithFixed), tone: 'info', sub: share(s.clientsWithFixed) },
  ]);
}

/** Ranking clicável: cada linha filtra a tabela de divergências pelo campo. */
export function renderRanking(el, summary, onPick) {
  const rows = summary.fieldBreakdown.filter((f) => f.error > 0).sort((a, b) => b.error - a.error || a.field.localeCompare(b.field));
  if (!rows.length) {
    el.innerHTML = `<p class="ranking__empty">✓ Nenhuma divergência pendente em ${fmt(summary.fieldsAnalyzed.length)} campo(s) analisado(s).</p>`;
    return;
  }
  const max = rows[0].error;
  el.innerHTML = rows.slice(0, 15).map((f) => `
    <button type="button" class="ranking__row" data-field="${esc(f.field)}" title="Filtrar divergências de ${esc(f.field)}">
      <span class="ranking__name">${esc(f.field)}</span>
      <span class="ranking__bar"><span style="width:${Math.max(3, (f.error / max) * 100)}%"></span></span>
      <span class="ranking__count">${fmt(f.error)}</span>
      <span class="ranking__rate rate--${rateTone(f.successRate)}">${pctText(f.successRate)} ok</span>
    </button>`).join('') + (rows.length > 15 ? `<p class="hint">+ ${rows.length - 15} campo(s) com divergência — use o filtro de campo da tabela.</p>` : '');
  el.querySelectorAll('.ranking__row').forEach((b) => b.addEventListener('click', () => onPick(b.dataset.field)));
}
