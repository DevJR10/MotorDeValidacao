// exporters/executiveReport.js
// -----------------------------------------------------------------------------
// "Resumo Consolidado (TABELA)": planilha enxuta e leve para quem vai AJUSTAR o cockpit
// (e para quem só acompanha). Não traz lista de clientes — só o que é preciso para agir.
//   1 Resumo       — indicadores, gráfico de campos com erro, um exemplo por campo, campos sem erro
//   2 Regras fixas — todas as regras de valor fixo definidas na validação
//   3 Como ler     — glossário curto
// Não inclui DexPara (quem aplica o De/Para é a equipe de validação, não quem ajusta o cockpit).
// Todos os números vêm do ResultStore — os mesmos do dashboard.
// -----------------------------------------------------------------------------
import { createXlsxWriter } from './xlsxStreamWriter.js';
import { ST } from '../core/resultStore.js';

const PCT = '0.0"%"';
const INT = '#,##0';
const N = {
  ink: 'FF111C26', mid: 'FF2F3E4D', soft: 'FF4A5968', band: 'FFEEF1F4', card: 'FFF7F9FA', line: 'FFD9DFE5', white: 'FFFFFFFF',
  ok: 'FF0F8F82', bad: 'FFC0504D', amber: 'FFB87400',
  okBg: 'FFDFF3E5', okTx: 'FF0F6B37', warnBg: 'FFFFF3CD', warnTx: 'FF744A00', badBg: 'FFFCE0E1', badTx: 'FF8E1F23',
  fixBg: 'FFDCEBFA', fixTx: 'FF164B8C',
};
const GOOD_AT = 98; // taxa >= 98% → verde
const WARN_AT = 90; // taxa >= 90% → âmbar; abaixo → vermelho
const MAX_CHART = 25;
const n0 = (v) => Number(v || 0);
const br = (v) => n0(v).toLocaleString('pt-BR');
const pctBr = (v) => (v === null || v === undefined ? 'N/A' : `${String(v).replace('.', ',')}%`);
const fmtDate = (iso) => new Date(iso).toLocaleString('pt-BR');
const show = (v) => (v === null || v === undefined || String(v).trim() === '' ? '(vazio)' : String(v));

function statusOf(rate, errFields) {
  if (rate === null || rate === undefined) return { label: 'Sem clientes comparados', bg: N.band, tx: N.mid, color: N.mid };
  if (!errFields && rate >= 100) return { label: '✔ Sem divergências — tudo conferido', bg: N.okBg, tx: N.okTx, color: N.ok };
  if (rate >= GOOD_AT) return { label: '✔ Dentro do esperado — poucos ajustes', bg: N.okBg, tx: N.okTx, color: N.ok };
  if (rate >= WARN_AT) return { label: '● Atenção — há campos para ajustar no cockpit', bg: N.warnBg, tx: N.warnTx, color: N.amber };
  return { label: '▲ Requer ajustes — vários clientes com divergência', bg: N.badBg, tx: N.badTx, color: N.bad };
}

/** Um exemplo (primeira divergência pendente) de cada campo com erro. */
function sampleByField(store) {
  const { F, status, errCells, errCount } = store;
  const out = new Map();
  for (let i = 0; i < errCount && out.size < F; i++) {
    const cell = errCells[i];
    if (status[cell] !== ST.ERROR) continue;
    const f = cell % F;
    if (!out.has(f)) out.set(f, store.divergenceRow(cell));
  }
  return out;
}

function guidance(field, fixedList, row) {
  if (fixedList) {
    const vals = fixedList.map((v) => (v === '' ? '(vazio)' : `"${v}"`)).join(' ou ');
    return `Ajustar ${field} para o valor fixo ${vals}, ou rever a regra fixa deste campo.`;
  }
  if (row.isEmpty) return `Campo ${field} chegou vazio/diferente de vazio: confirmar se o cockpit está carregando o campo.`;
  return `${field} deve chegar igual à origem: conferir o mapeamento/transformação deste campo no cockpit.`;
}

export async function buildExecutiveReport(store, onProgress = () => {}, args = {}) {
  const step = (message, percent) => onProgress({ message, percent });
  const S = store.getSummary();
  const w = createXlsxWriter();
  step('Montando o resumo…', 10);
  await summarySheet(w, store, S, args.previous || null);
  step('Regras fixas…', 70);
  await fixedRulesSheet(w, store);
  step('Como ler…', 90);
  await guideSheet(w);
  step('Finalizando…', 95);
  return w.finish();
}

// ───────────────────────────────────────────────────────────── aba 1: Resumo
async function summarySheet(w, store, S, previous) {
  const sm = S.summary;
  const comp = n0(sm.clientsCompared);
  const allFields = store.getFieldReport();
  const errFields = allFields.filter((f) => f.error > 0).sort((a, b) => b.affectedRecords - a.affectedRecords || b.error - a.error || a.field.localeCompare(b.field));
  const okFields = allFields.filter((f) => !f.error).map((f) => f.field).sort();
  const samples = sampleByField(store);
  const fieldIdx = new Map(store.fields.map((fd, i) => [fd.name, i]));
  const st = statusOf(sm.clientSuccessRate, errFields.length);

  const g = await w.beginGridSheet({ name: 'Resumo', colWidths: [2, ...Array(14).fill(13), 2], tabColor: N.ink, gridLines: false });
  const L = 2, R = 15; // colunas B..O
  const section = (r, c0, c1, text, o = {}) => { const fill = o.fill || N.band; g.fillRange(r, c0, r, c1, { fill }); g.set(r, c0, text, { bold: true, size: 11, color: o.color || N.mid, fill, indent: 1 }); g.merge(r, c0, r, c1); g.rowHeight(r, 24); };
  const base = { fill: N.card, border: 'all', borderColor: N.line, halign: 'center' };
  const card = (c0, span, label, value, color, fmt) => {
    g.fillRange(6, c0, 7, c0 + span - 1, base);
    g.set(6, c0, label, { ...base, size: 10, bold: true, color: N.mid }); g.merge(6, c0, 6, c0 + span - 1);
    g.set(7, c0, value, { ...base, size: 28, bold: true, color, numFmt: fmt || INT }); g.merge(7, c0, 7, c0 + span - 1);
  };

  // título + faixa de status
  g.fillRange(1, L, 1, R, { fill: N.ink });
  g.set(1, L, `Resumo Consolidado — ${store.entityName}`, { bold: true, size: 18, color: N.white, fill: N.ink, indent: 1 }); g.merge(1, L, 1, R); g.rowHeight(1, 38);
  g.set(2, L, fmtDate(store.generatedAt), { size: 10, color: N.mid, indent: 1 }); g.merge(2, L, 2, R); g.rowHeight(2, 20);
  let banner = st.label;
  if (previous && previous.rate !== null && previous.rate !== undefined && sm.clientSuccessRate !== null) {
    const d = Math.round((sm.clientSuccessRate - previous.rate) * 10) / 10;
    banner += `     ·     validação anterior: ${pctBr(previous.rate)} (${d > 0 ? '+' : ''}${String(d).replace('.', ',')} pontos)`;
  }
  g.fillRange(4, L, 4, R, { fill: st.bg });
  g.set(4, L, banner, { bold: true, size: 13, color: st.tx, fill: st.bg, indent: 1 }); g.merge(4, L, 4, R); g.rowHeight(4, 30);

  // cartões (só rótulo + número)
  g.rowHeight(5, 8);
  card(2, 4, 'TAXA DE SUCESSO', sm.clientSuccessRate === null ? 'N/A' : sm.clientSuccessRate, st.color, PCT);
  card(6, 3, 'CLIENTES COM ERRO', n0(sm.clientsWithError), sm.clientsWithError ? N.bad : N.ink);
  card(9, 3, 'CAMPOS COM ERRO', errFields.length, errFields.length ? N.bad : N.ink);
  card(12, 4, 'CAMPOS QUE PASSARAM', okFields.length, N.ok);
  g.rowHeight(6, 22); g.rowHeight(7, 46); g.rowHeight(8, 10);

  // ── campos com erro (do mais crítico ao menos)
  let r = 9;
  section(r, 2, 5, `CAMPOS COM ERRO  ·  ${errFields.length}`); r++;
  const hdr = { bold: true, size: 10, color: N.ink, fill: N.band, border: 'bottom', borderColor: N.line, halign: 'center' };
  g.set(r, 2, 'Campo', { ...hdr, halign: 'left', indent: 1 }); g.merge(r, 2, r, 3); g.fillRange(r, 3, r, 3, hdr);
  g.set(r, 4, 'Clientes', hdr); g.set(r, 5, '% do total', hdr); g.rowHeight(r, 22); r++;
  if (!errFields.length) {
    g.set(r, 2, '✔ Nenhum campo com divergência', { size: 12, bold: true, color: N.okTx, indent: 1, wrap: true }); g.merge(r, 2, r, 5); g.rowHeight(r, 30); r++;
  } else {
    errFields.forEach((f) => {
      const pct = comp ? Math.round((f.affectedRecords / comp) * 1000) / 10 : null;
      const cell = { border: 'bottom', borderColor: N.line, halign: 'center', color: N.ink, size: 11 };
      g.set(r, 2, f.field, { ...cell, halign: 'left', bold: true, indent: 1 }); g.merge(r, 2, r, 3); g.fillRange(r, 3, r, 3, cell);
      g.set(r, 4, f.affectedRecords, { ...cell, numFmt: INT, bold: true, color: N.badTx });
      g.set(r, 5, pct === null ? 'N/A' : pct, { ...cell, numFmt: PCT });
      g.rowHeight(r, 22); r++;
    });
  }
  r += 1;

  // exemplos
  if (errFields.length) {
    section(r, L, R, 'UM EXEMPLO DE CADA CAMPO COM ERRO'); r++;
    const h2 = { bold: true, size: 10, color: N.mid, fill: N.band, border: 'bottom', borderColor: N.line, halign: 'center', valign: 'center' };
    const cols = [[2, 2, 'Campo'], [3, 4, 'Deveria ser'], [5, 6, 'Valor esperado'], [7, 8, 'Origem'], [9, 10, 'Destino'], [11, 11, 'Qtd. clientes'], [12, 15, 'O que ajustar no cockpit']];
    for (const [a, b, t] of cols) { g.fillRange(r, a, r, b, h2); g.set(r, a, t, { ...h2, halign: a === 2 || a === 12 ? 'left' : 'center', indent: a === 2 || a === 12 ? 1 : 0 }); if (b > a) g.merge(r, a, r, b); }
    g.rowHeight(r, 22); r++;
    for (const f of errFields) {
      const idx = fieldIdx.get(f.field);
      const row = samples.get(idx);
      if (!row) continue;
      const fixed = store.fields[idx].fixedList;
      const cell = { border: 'bottom', borderColor: N.line, color: N.ink, size: 11, valign: 'center' };
      const put = (a, b, v, style) => { g.fillRange(r, a, r, b, { ...cell, ...style }); g.set(r, a, v, { ...cell, ...style }); if (b > a) g.merge(r, a, r, b); };
      put(2, 2, f.field, { bold: true, indent: 1 });
      put(3, 4, fixed ? 'Valor fixo' : 'Valor igual', { halign: 'center', bold: true, fill: fixed ? N.fixBg : N.band, color: fixed ? N.fixTx : N.ink });
      put(5, 6, fixed ? fixed.map((v) => show(v)).join(' ou ') : 'igual à origem', { halign: 'center', bold: !!fixed, color: fixed ? N.fixTx : N.ink, wrap: true });
      put(7, 8, show(row.origin), { halign: 'center', wrap: true });
      put(9, 10, show(row.dest), { halign: 'center', wrap: true, color: N.bad, bold: true });
      put(11, 11, f.affectedRecords, { halign: 'center', numFmt: INT, bold: true });
      put(12, 15, guidance(f.field, fixed, row), { wrap: true, size: 10, color: N.ink, indent: 1 });
      g.rowHeight(r, 36); r++;
    }
    r++;
  }

  // campos que passaram: lista simples no final
  section(r, L, R, `✔  CAMPOS QUE PASSARAM  ·  ${okFields.length}`, { fill: N.okBg, color: N.okTx }); r++;
  if (!okFields.length) {
    g.set(r, 2, 'Nenhum campo passou sem divergência', { size: 11, color: N.ink, indent: 1 }); g.merge(r, 2, r, 15);
  } else {
    okFields.forEach((name, i) => {
      const rr = r + Math.floor(i / 7);
      const c0 = 2 + (i % 7) * 2;
      g.set(rr, c0, name, { size: 11, bold: true, color: N.okTx, indent: 1 }); g.merge(rr, c0, rr, c0 + 1);
      g.rowHeight(rr, 22);
    });
  }
  await g.end();
}

// ───────────────────────────────────────────────────────────── aba 2: Regras fixas
async function fixedRulesSheet(w, store) {
  const rules = store.getRuleReport().filter((x) => x.type === 'Regra fixa');
  const g = await w.beginGridSheet({ name: 'Regras fixas', colWidths: [2, 18, 32, 18, 18, 14, 28, 2], tabColor: N.fixTx, gridLines: false });
  g.fillRange(1, 2, 1, 7, { fill: N.ink });
  g.set(1, 2, `Regras fixas — ${store.entityName}`, { bold: true, size: 16, color: N.white, fill: N.ink, indent: 1 }); g.merge(1, 2, 1, 7); g.rowHeight(1, 34);
  g.set(2, 2, 'Campos que devem chegar SEMPRE com um valor definido no destino, independentemente da origem.', { size: 9, italic: true, color: N.mid, indent: 1 }); g.merge(2, 2, 2, 7); g.rowHeight(2, 20);
  if (!rules.length) {
    g.set(4, 2, 'Nenhuma regra fixa foi definida nesta validação.', { size: 12, bold: true, color: N.mid, indent: 1 }); g.merge(4, 2, 4, 7);
    await g.end(); return;
  }
  const hdr = { bold: true, size: 9, color: N.mid, fill: N.band, border: 'bottom', borderColor: N.line, halign: 'center' };
  ['Campo', 'Valor fixo esperado', 'Clientes que bateram', 'Clientes com erro', '% de acerto', 'Situação'].forEach((t, i) => g.set(4, 2 + i, t, { ...hdr, halign: i < 2 ? 'left' : 'center', indent: i < 2 ? 1 : 0 }));
  g.rowHeight(4, 22);
  rules.sort((a, b) => b.clientsBad - a.clientsBad || a.field.localeCompare(b.field));
  rules.forEach((x, i) => {
    const r = 5 + i;
    const tot = x.clientsOk + x.clientsBad;
    const pct = tot ? Math.round((x.clientsOk / tot) * 1000) / 10 : null;
    const sit = !x.status.startsWith('Aplicada') ? (x.status.startsWith('Não') ? 'Fora da análise' : 'Sem aplicações') : x.clientsBad ? 'Com erros' : 'Tudo certo';
    const sitColor = sit === 'Tudo certo' ? N.okTx : sit === 'Com erros' ? N.badTx : N.warnTx;
    const sitBg = sit === 'Tudo certo' ? N.okBg : sit === 'Com erros' ? N.badBg : N.warnBg;
    const c = { border: 'bottom', borderColor: N.line, size: 10, color: N.ink, valign: 'center' };
    g.set(r, 2, x.field, { ...c, bold: true, indent: 1 });
    g.set(r, 3, x.target, { ...c, bold: true, color: N.fixTx, fill: N.fixBg, wrap: true, indent: 1 });
    g.set(r, 4, x.clientsOk, { ...c, halign: 'center', numFmt: INT });
    g.set(r, 5, x.clientsBad, { ...c, halign: 'center', numFmt: INT, bold: x.clientsBad > 0, color: x.clientsBad ? N.bad : N.ink });
    g.set(r, 6, pct === null ? 'N/A' : pct, { ...c, halign: 'center', numFmt: PCT });
    g.set(r, 7, sit, { ...c, halign: 'center', bold: true, color: sitColor, fill: sitBg });
    g.rowHeight(r, 24);
  });
  await g.end();
}

// ───────────────────────────────────────────────────────────── aba 3: Como ler
async function guideSheet(w) {
  const g = await w.beginGridSheet({ name: 'Como ler', colWidths: [2, 26, 86, 2], tabColor: N.soft, gridLines: false });
  g.fillRange(1, 2, 1, 3, { fill: N.ink });
  g.set(1, 2, 'Como ler este resumo', { bold: true, size: 16, color: N.white, fill: N.ink, indent: 1 }); g.merge(1, 2, 1, 3); g.rowHeight(1, 34);
  const rows = [
    ['Taxa de sucesso', 'Clientes sem nenhuma divergência pendente ÷ clientes comparados. Clientes que existem só na origem ou só no destino ficam fora do cálculo.'],
    ['Faixa de status', `Verde: taxa a partir de ${GOOD_AT}%. Âmbar: de ${WARN_AT}% a ${GOOD_AT - 0.1}%. Vermelho: abaixo de ${WARN_AT}%. É só uma indicação visual para bater o olho.`],
    ['Clientes com erro', 'Clientes que têm pelo menos um campo diferente do esperado.'],
    ['Campos com erro', 'Campos em que pelo menos um cliente ficou com divergência. São os campos a ajustar no cockpit.'],
    ['% do total', 'Clientes com erro naquele campo ÷ clientes comparados. Um mesmo cliente pode aparecer em mais de um campo.'],
    ['Valor igual', 'O campo deve chegar no destino exatamente como está na origem.'],
    ['Valor fixo', 'O campo deve chegar sempre com um valor definido (mostrado ao lado), qualquer que seja a origem.'],
    ['Origem × Destino', 'Valor encontrado em cada lado no cliente do exemplo. O destino em vermelho é o que está fora do esperado.'],
    ['Um exemplo por campo', 'É só uma amostra para entender o tipo de erro, não a lista completa de clientes.'],
    ['Regras fixas', 'Aba com todas as regras de valor fixo usadas nesta validação e o quanto cada uma está sendo respeitada.'],
  ];
  rows.forEach(([k, v], i) => {
    const r = 3 + i;
    g.set(r, 2, k, { bold: true, size: 10, color: N.ink, fill: N.band, border: 'bottom', borderColor: N.line, indent: 1, valign: 'top' });
    g.set(r, 3, v, { size: 10, color: N.mid, border: 'bottom', borderColor: N.line, wrap: true, valign: 'top', indent: 1 });
    g.rowHeight(r, Math.max(24, Math.ceil(v.length / 95) * 16 + 8));
  });
  await g.end();
}
