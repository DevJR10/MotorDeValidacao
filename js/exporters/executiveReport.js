// exporters/executiveReport.js
// -----------------------------------------------------------------------------
// Planilha executiva consolidada (8 abas). TODOS os números vêm do ResultStore
// (o mesmo que alimenta o dashboard) — nada estático.
//   1 Dashboard Executivo · 2 Análise por Campo · 3 Análise de Regras · 4 Divergências
//   5 Clientes Válidos · 6 Sem Correspondência · 7 Validações Manuais · 8 Configuração
// Abas detalhadas são gravadas em fluxo e viram "Nome (2)", "(3)"... ao passar de
// 1.000.000 linhas (limite do Excel: 1.048.576 incluindo o cabeçalho).
// -----------------------------------------------------------------------------

import { createXlsxWriter } from './xlsxStreamWriter.js';

const C = {
  navy: 'FF1F2D3A', teal: 'FF0F8F82', tealLight: 'FFE3F5F2', green: 'FF1E9E5A', greenLight: 'FFDFF3E5', red: 'FFD64045', redLight: 'FFFCE0E1',
  amber: 'FFD98A00', amberLight: 'FFFFF3CD', blue: 'FF2F7FD1', blueLight: 'FFDCEBFA', gray: 'FF6B7B8A', grayLight: 'FFF1F4F7', white: 'FFFFFFFF', text: 'FF1F2D3A', line: 'FFD5DCE4',
};
const PCT = '0.0"%"';
const INT = '#,##0';
const fmtDate = (iso) => new Date(iso).toLocaleString('pt-BR');
const put = async (sheet, values, styles) => { const p = sheet.addRow(values, styles); if (p) await p; };
const na = (v) => (v === null || v === undefined ? 'N/A' : v);

export async function buildExecutiveReport(store, onProgress = () => {}) {
  const S = store.getSummary();
  const sm = S.summary;
  const w = createXlsxWriter();
  const step = (message, percent) => onProgress({ message, percent });

  step('Montando o dashboard executivo…', 2);
  await dashboardSheet(w, store, S);

  step('Análise por campo…', 10);
  await fieldSheet(w, store);

  step('Análise de regras…', 14);
  await ruleSheet(w, store);

  // --- Divergências
  const total = Math.max(1, store.errCount);
  const dv = await w.beginSheet({
    name: 'Divergências', headerColor: 'FFB3261E', autoFilter: true, freezeHeader: true,
    columns: [{ header: 'ID do cliente', width: 16 }, { header: 'Campo', width: 18 }, { header: 'Valor origem', width: 24 }, { header: 'Valor destino', width: 24 }, { header: 'Regra aplicada', width: 26 }, { header: 'Motivo da divergência', width: 46 }, { header: 'Status original', width: 16 }, { header: 'Status atual', width: 22 }, { header: 'Validação manual', width: 22 }],
  });
  let n = 0;
  for (let i = 0; i < store.errCount; i++) {
    const cell = store.errCells[i];
    const d = store.divergenceRow(cell);
    const log = store.manualLog.get(cell);
    await put(dv, [d.id, d.field, d.origin, d.dest, store.ruleIdForCell(cell), reason(d), 'Divergência', d.manuallyValidated ? 'Validada manualmente' : 'Pendente', log ? `Sim — ${fmtDate(log.at)}` : 'Não'], { 7: d.manuallyValidated ? 'manual' : 'error' });
    if (++n % 50000 === 0) step(`Divergências: ${n.toLocaleString('pt-BR')} de ${store.errCount.toLocaleString('pt-BR')}…`, 15 + (n / total) * 25);
  }
  if (!n) dv.addNotice('Nenhuma divergência encontrada — todos os campos comparados foram aprovados.', 9);
  await dv.end();

  // --- Clientes válidos
  step('Clientes válidos…', 42);
  const vc = await w.beginSheet({
    name: 'Clientes Válidos', headerColor: 'FF2E7D32', autoFilter: true, freezeHeader: true,
    columns: [{ header: 'ID do cliente', width: 16 }, { header: 'Aprovação', width: 30 }, { header: 'Registros comparados', width: 20 }, { header: 'Campos iguais', width: 15 }, { header: 'Campos via DexPara', width: 19 }, { header: 'Campos via regra fixa', width: 21 }, { header: 'Campos validados manualmente', width: 28 }],
  });
  n = 0;
  for (const c of store.iterValidClients()) {
    await put(vc, [c.id, c.approval, c.pairs, c.literal, c.dexpara, c.fixed, c.manual], c.manual ? { 1: 'manual' } : undefined);
    if (++n % 50000 === 0) step(`Clientes válidos: ${n.toLocaleString('pt-BR')}…`, 42 + Math.min(18, n / Math.max(1, sm.clientsValid) * 18));
  }
  if (!n) vc.addNotice('Nenhum cliente está integralmente aprovado nesta validação.', 7);
  await vc.end();

  // --- Sem correspondência
  step('Sem correspondência…', 62);
  const un = await w.beginSheet({
    name: 'Sem Correspondência', headerColor: 'FF8A6D1D', autoFilter: true, freezeHeader: true,
    columns: [{ header: 'ID do cliente', width: 16 }, { header: 'Situação', width: 26 }, { header: 'Encontrado em', width: 20 }, { header: 'Ausente em', width: 20 }, { header: 'Motivo', width: 70 }],
  });
  n = 0;
  for (const c of store.iterUnmatched()) {
    const sit = c.missingFrom === 'Parcial' ? 'Correspondência parcial' : c.foundIn.startsWith('Origem') ? 'Somente na origem' : 'Somente no destino';
    await put(un, [c.id, sit, c.foundIn, c.missingFrom, c.reason], { 1: c.missingFrom === 'Parcial' ? 'warn' : 'error' });
    n++;
  }
  if (!n) un.addNotice('Nenhum cliente sem correspondência — todos foram encontrados nos dois arquivos.', 5);
  await un.end();

  // --- Validações manuais
  step('Validações manuais…', 70);
  const mv = await w.beginSheet({
    name: 'Validações Manuais', headerColor: 'FF2F7FD1', autoFilter: true, freezeHeader: true,
    columns: [{ header: 'ID', width: 16 }, { header: 'Campo', width: 18 }, { header: 'Valor origem (original)', width: 26 }, { header: 'Valor destino (original)', width: 26 }, { header: 'Data e hora', width: 20 }, { header: 'Tipo de validação', width: 22 }, { header: 'Status anterior', width: 22 }, { header: 'Status atual', width: 22 }],
  });
  n = 0;
  for (const m of store.iterManual()) {
    await put(mv, [m.id, m.field, m.origin, m.dest, fmtDate(m.at), m.type, m.previous, m.current], { 7: 'manual' });
    n++;
  }
  if (!n) mv.addNotice('Nenhuma divergência foi aceita manualmente. Os valores dos arquivos nunca são alterados por uma validação manual.', 8);
  await mv.end();

  step('Configuração da validação…', 80);
  await configSheet(w, store, S);

  step('Compactando o arquivo…', 90);
  const blob = await w.finish();
  step('Pronto', 100);
  return blob;
}

function reason(d) {
  if (d.fixedRuleExpected != null) return `Regra de valor fixo: destino deveria ser ${Array.isArray(d.fixedRuleExpected) ? `um de [${d.fixedRuleExpected.map((x) => (x === '' ? '(vazio)' : x)).join(', ')}]` : `"${d.fixedRuleExpected}"`}.`;
  return d.isEmpty ? 'Campo vazio em um dos lados.' : 'Valores incompatíveis entre origem e destino.';
}

// ───────────────────────────── Aba 2 ─────────────────────────────
async function fieldSheet(w, store) {
  const rows = store.getFieldReport();
  const sh = await w.beginSheet({
    name: 'Análise por Campo', headerColor: 'FF1F2D3A', autoFilter: true, freezeHeader: true,
    dataBars: [{ col: 9, color: 'FF8FD3A8' }, { col: 10, color: 'FF63BE7B' }],
    columns: [{ header: 'Campo', width: 20 }, { header: 'Comparações realizadas', width: 22 }, { header: 'Aprovados originalmente', width: 23 }, { header: 'Divergências originais', width: 21 }, { header: 'Validadas manualmente', width: 21 }, { header: 'Divergências pendentes', width: 22 }, { header: 'Clientes afetados (pendentes)', width: 27 }, { header: 'Aprovações via DexPara', width: 22 }, { header: 'Taxa de sucesso original (%)', width: 26 }, { header: 'Taxa de sucesso atual (%)', width: 24 }, { header: 'Aprovações via regra fixa', width: 23 }],
  });
  for (const f of rows) {
    await put(sh, [f.field, f.comparisons, f.approvedOriginal, f.errorOriginal, f.manual, f.error, f.affectedRecords, f.dexpara, na(f.successRateOriginal), na(f.successRate), f.fixed], {
      5: f.error ? { fill: C.redLight, bold: true, color: C.red, numFmt: INT } : { numFmt: INT },
      8: { numFmt: PCT }, 9: { numFmt: PCT, bold: true },
    });
  }
  if (!rows.length) sh.addNotice('Nenhum campo foi comparado.', 11);
  await sh.end();
}

// ───────────────────────────── Aba 3 ─────────────────────────────
async function ruleSheet(w, store) {
  const rows = store.getRuleReport();
  const order = { 'Aplicada': 0, 'Configurada, sem aplicações': 1 };
  rows.sort((a, b) => (order[a.status] ?? 2) - (order[b.status] ?? 2) || (a.rate ?? 101) - (b.rate ?? 101) || b.applications - a.applications);
  const sh = await w.beginSheet({
    name: 'Análise de Regras', headerColor: 'FF6B4FA0', autoFilter: true, freezeHeader: true,
    dataBars: [{ col: 15, color: 'FF63BE7B' }],
    columns: [{ header: 'Regra', width: 28 }, { header: 'Campo', width: 14 }, { header: 'Tipo', width: 12 }, { header: 'Situação', width: 32 }, { header: 'Descrição', width: 52 }, { header: 'Condição de aplicação', width: 38 }, { header: 'Valor de origem esperado', width: 22 }, { header: 'Valor de destino esperado', width: 26 }, { header: 'Aplicações', width: 12 }, { header: 'Clientes submetidos', width: 18 }, { header: 'Clientes aprovados', width: 18 }, { header: 'Clientes reprovados', width: 19 }, { header: 'Aplicações aprovadas', width: 20 }, { header: 'Aplicações reprovadas', width: 21 }, { header: 'Taxa de sucesso da regra (%)', width: 26 }],
  });
  for (const r of rows) {
    const applied = r.applications > 0;
    await put(sh, [r.id, r.field, r.type, r.status, r.description, r.condition, r.origin || '—', r.target, r.applications, applied ? r.clients : 0, applied ? r.clientsOk : 0, applied ? r.clientsBad : 0, r.appsOk, r.appsBad, applied ? r.rate : 'N/A'], {
      3: { fill: applied ? C.greenLight : C.grayLight, color: applied ? C.green : C.gray, bold: true },
      11: r.clientsBad ? { fill: C.redLight, color: C.red, bold: true } : {},
      13: r.appsBad ? { fill: C.redLight, color: C.red, bold: true } : {},
      14: { numFmt: PCT, bold: true },
    });
  }
  if (!rows.length) sh.addNotice('Nenhuma regra DexPara ou fixa foi configurada para esta validação (comparação literal).', 15);
  await sh.end();
}

// ───────────────────────────── Aba 8 ─────────────────────────────
async function configSheet(w, store, S) {
  const src = store.sourceInfo || {};
  const sh = await w.beginSheet({ name: 'Configuração da Validação', headerColor: 'FF1F2D3A', freezeHeader: true, columns: [{ header: 'Parâmetro', width: 38 }, { header: 'Valor', width: 110 }] });
  const nm = (s) => (s ? `${s.name || s.url || '—'}${s.type ? ` (${s.type === 'excel' ? 'Excel' : s.type === 'csv' ? 'CSV' : 'API'})` : ''}` : '—');
  const fixed = store.appliedFixedRules ? Object.entries(store.appliedFixedRules).map(([f, v]) => `${f} = ${(Array.isArray(v) ? v : [v]).map((x) => (x === '' ? '(vazio)' : x)).join(' | ')}`) : [];
  const dex = {};
  for (const d of store.ruleDefs) if (d.type === 'dexpara') dex[d.field] = (dex[d.field] || 0) + 1;
  const dexTxt = Object.entries(dex).map(([f, n]) => `${f}: ${n} conversão(ões)`);
  const rows = [
    ['Tabela / entidade', store.entityName],
    ['Tipo de comparação', store.comparisonLabel || '—'],
    ['Data e horário da validação', fmtDate(store.generatedAt)],
    ['Arquivo de origem', nm(src.origin)],
    ['Arquivo de destino', nm(src.dest)],
    ['Coluna de ID (origem / destino)', `${store.idInfo?.origin ?? ''} / ${store.idInfo?.dest ?? ''}`],
    ['Colunas extras da chave composta', store.idInfo?.keyFields?.length ? store.idInfo.keyFields.join(', ') : 'Nenhuma (cada ID tem uma única linha)'],
    ['Campos selecionados', store.appliedFieldFilter?.length ? store.appliedFieldFilter.join(', ') : `Todos os campos em comum (${S.fieldsAnalyzed.length})`],
    ['Quantidade de campos analisados', S.fieldsAnalyzed.length],
    ['Regras fixas configuradas', fixed.length ? fixed.join(' ; ') : 'Nenhuma'],
    ['Regras DexPara configuradas', dexTxt.length ? `${store.ruleDefs.filter((d) => d.type === 'dexpara').length} conversão(ões) — ${dexTxt.join(' ; ')}` : store.usedRules ? 'Nenhuma conversão para esta entidade' : 'Comparação literal (sem DexPara)'],
    ['Normalização aplicada', 'Remove espaços invisíveis (zero-width, BOM, NBSP), apara as pontas, colapsa espaços repetidos e ignora maiúsculas/minúsculas.'],
    ['Tratamento de valores vazios', 'Vazio e nulo são equivalentes. Regra de negócio: 0 e vazio/nulo são considerados iguais, nas duas direções.'],
    ['Pareamento de registros', 'Por ID (e colunas extras da chave, quando informadas) — nunca por posição da linha. IDs duplicados são pareados dentro do mesmo ID.'],
    ['Validações manuais', 'Não alteram os valores dos arquivos; ficam registradas na aba "Validações Manuais" e as divergências originais permanecem na aba "Divergências".'],
    ['Taxa de sucesso por cliente', 'Clientes sem nenhuma divergência pendente ÷ clientes comparados × 100.'],
    ['Taxa de sucesso por campo', 'Comparações aprovadas (iguais + DexPara + regra fixa + aceitas manualmente) ÷ total de comparações × 100.'],
    ['Avisos da execução', (S.warnings || []).length ? S.warnings.map(warnText).join(' | ') : 'Nenhum'],
  ];
  for (const r of rows) await put(sh, r);
  await sh.end();
}
function warnText(w) {
  if (w.code === 'ROWS_WITHOUT_ID') return `Linhas ignoradas por ID vazio (origem ${w.origin || 0}, destino ${w.dest || 0})`;
  if (w.code === 'COLUMNS_ONLY_ONE_SIDE') return `Colunas em apenas um arquivo: ${[...(w.onlyOrigin || []).map((x) => `${x} (só origem)`), ...(w.onlyDest || []).map((x) => `${x} (só destino)`)].join(', ')}`;
  return w.code;
}

// ───────────────────────────── Aba 1 ─────────────────────────────
// Resumida de propósito: 1 KPI principal, 4 números de apoio, 5 campos críticos, 2 indicadores de regras.
// Paleta neutra (cinza/ardósia) com UM destaque (turquesa = aprovado) e UM alerta (coral = pendente).
// O detalhe completo está nas demais abas.
async function dashboardSheet(w, store, S) {
  const sm = S.summary;
  const fields = store.getFieldReport();
  const g = await w.beginGridSheet({ name: 'Dashboard Executivo', colWidths: [2, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14, 2], tabColor: 'FF1F2D3A', gridLines: false });
  const N = { ink: 'FF1F2D3A', mid: 'FF5B6B7A', soft: 'FF8A99A8', band: 'FFEEF1F4', card: 'FFF7F9FA', line: 'FFD9DFE5', white: 'FFFFFFFF', ok: 'FF0F8F82', bad: 'FFC0504D' };
  const n0 = (v) => Number(v || 0);
  const pctText = (v) => (v === null || v === undefined ? 'N/A' : v);
  const comp = n0(sm.clientsCompared);

  // Título
  g.fillRange(1, 2, 1, 13, { fill: N.ink });
  g.set(1, 2, `Validação ${store.entityName} — Resumo executivo`, { bold: true, size: 18, color: N.white, fill: N.ink, indent: 1 });
  g.merge(1, 2, 1, 13); g.rowHeight(1, 36);

  // Identificação (4 linhas)
  const src = store.sourceInfo || {};
  const nm = (x) => (x ? x.name || x.url || '—' : '—');
  const ident = [
    ['Validação', `${store.entityName} · ${fmtDate(store.generatedAt)}`],
    ['Arquivos', `${nm(src.origin)}  →  ${nm(src.dest)}`],
    ['Chave (ID)', `${store.idInfo?.origin ?? ''} / ${store.idInfo?.dest ?? ''}${store.idInfo?.keyFields?.length ? ' + ' + store.idInfo.keyFields.join(' + ') : ''}`],
    ['Campos analisados', `${S.fieldsAnalyzed.length}`],
  ];
  ident.forEach(([k, v], i) => {
    const r = 3 + i;
    g.set(r, 2, k, { bold: true, size: 10, color: N.mid, border: 'bottom', borderColor: N.line, indent: 1 });
    g.merge(r, 2, r, 3);
    g.set(r, 4, v, { size: 10, color: N.ink, border: 'bottom', borderColor: N.line });
    g.merge(r, 4, r, 13);
    g.fillRange(r, 3, r, 3, { border: 'bottom', borderColor: N.line });
    g.fillRange(r, 5, r, 13, { border: 'bottom', borderColor: N.line });
  });

  const section = (r, text) => { g.fillRange(r, 2, r, 13, { fill: N.band }); g.set(r, 2, text, { bold: true, size: 10, color: N.mid, fill: N.band, indent: 1 }); g.merge(r, 2, r, 13); g.rowHeight(r, 20); };
  const card = (r, c0, span, label, value, color, sub) => {
    const base = { fill: N.card, border: 'all', borderColor: N.line, halign: 'center' };
    g.fillRange(r, c0, r + 2, c0 + span - 1, base);
    g.set(r, c0, label, { ...base, size: 9, bold: true, color: N.mid }); g.merge(r, c0, r, c0 + span - 1);
    g.set(r + 1, c0, value, { ...base, size: 22, bold: true, color: color || N.ink, numFmt: INT }); g.merge(r + 1, c0, r + 1, c0 + span - 1);
    g.set(r + 2, c0, sub || '', { ...base, size: 8, italic: true, color: N.soft }); g.merge(r + 2, c0, r + 2, c0 + span - 1);
    g.rowHeight(r, 20); g.rowHeight(r + 1, 36); g.rowHeight(r + 2, 16);
  };

  // KPI principal (largura total) + 3 indicadores abaixo
  section(8, 'RESULTADO');
  const base = { fill: N.card, border: 'all', borderColor: N.line, halign: 'center' };
  g.fillRange(9, 2, 11, 13, base);
  g.set(9, 2, 'TAXA DE SUCESSO', { ...base, size: 10, bold: true, color: N.mid }); g.merge(9, 2, 9, 13);
  g.set(10, 2, pctText(sm.clientSuccessRate), { ...base, size: 40, bold: true, color: N.ok, numFmt: PCT }); g.merge(10, 2, 10, 13);
  g.set(11, 2, comp ? `${n0(sm.clientsValid).toLocaleString('pt-BR')} de ${comp.toLocaleString('pt-BR')} clientes comparados sem divergência pendente` : 'Nenhum cliente comparado', { ...base, size: 9, italic: true, color: N.soft }); g.merge(11, 2, 11, 13);
  g.rowHeight(9, 22); g.rowHeight(10, 58); g.rowHeight(11, 18);
  g.rowHeight(12, 8);
  card(13, 2, 4, 'CLIENTES VÁLIDOS', n0(sm.clientsValid), N.ok, 'sem divergência pendente');
  card(13, 6, 4, 'CLIENTES COM DIVERGÊNCIA', n0(sm.clientsWithError), sm.clientsWithError ? N.bad : N.ink, 'com ao menos um campo pendente');
  card(13, 10, 4, 'CAMPOS COM DIVERGÊNCIA', n0(sm.fieldsWithErrorsCount), sm.fieldsWithErrorsCount ? N.bad : N.ink, 'campos distintos com pendência');
  g.set(17, 2, sm.clientsUnmatched ? `${n0(sm.clientsUnmatched).toLocaleString('pt-BR')} cliente(s) sem correspondência (${n0(sm.clientsOnlyOrigin).toLocaleString('pt-BR')} só na origem · ${n0(sm.clientsOnlyDest).toLocaleString('pt-BR')} só no destino${sm.clientsPartial ? ` · ${n0(sm.clientsPartial).toLocaleString('pt-BR')} parciais` : ''}) — fora do cálculo da taxa.` : 'Todos os clientes foram encontrados nos dois arquivos.', { size: 9, italic: true, color: N.mid, indent: 1 });
  g.merge(17, 2, 17, 13);

  // Campos com divergência (dash próprio)
  section(19, 'CAMPOS COM MAIS DIVERGÊNCIAS PENDENTES');
  const top = fields.filter((f) => f.error > 0).slice(0, 5);
  if (!top.length) {
    g.set(20, 2, '✓ Nenhuma divergência pendente nos campos analisados.', { size: 11, bold: true, color: N.ok, indent: 1 });
    g.merge(20, 2, 20, 13);
  } else {
    const hdr = { bold: true, size: 9, color: N.mid, fill: N.band, border: 'bottom', borderColor: N.line, halign: 'center' };
    g.set(20, 2, 'Campo', { ...hdr, halign: 'left', indent: 1 }); g.set(20, 3, 'Pendentes', hdr); g.set(20, 4, '% ok', hdr);
    const cell = { border: 'bottom', borderColor: N.line, halign: 'center', color: N.ink, size: 10 };
    top.forEach((f, i) => {
      const r = 21 + i;
      g.set(r, 2, f.field, { ...cell, halign: 'left', bold: true, indent: 1 });
      g.set(r, 3, f.error, { ...cell, numFmt: INT, bold: true, color: N.bad });
      g.set(r, 4, f.successRate === null ? 'N/A' : f.successRate, { ...cell, numFmt: PCT });
    });
    const last = 20 + top.length;
    g.chart({ type: 'bar', grouping: 'clustered', title: '', from: { c: 4, r: 19 }, to: { c: 13, r: 26 }, legend: false, gap: 60, labelColor: '5B6B7A',
      series: [{ name: 'Pendentes', cat: [21, 2, last, 2], val: [21, 3, last, 3], color: 'C0504D' }] });
  }

  // Regras (abaixo do dash de campos)
  section(28, 'EFETIVIDADE DAS REGRAS');
  card(29, 2, 6, 'CLIENTES APROVADOS VIA DEXPARA', n0(sm.clientsWithDexPara), N.ink, comp ? `${(Math.round((sm.clientsWithDexPara / comp) * 1000) / 10).toLocaleString('pt-BR')}% dos comparados` : '');
  card(29, 8, 6, 'CLIENTES APROVADOS VIA REGRAS FIXAS', n0(sm.clientsWithFixed), N.ink, comp ? `${(Math.round((sm.clientsWithFixed / comp) * 1000) / 10).toLocaleString('pt-BR')}% dos comparados` : '');

  // Rodapé discreto
  const foot = { size: 9, italic: true, color: N.soft, indent: 1 };
  const idsTxt = (rows, u) => `${n0(rows).toLocaleString('pt-BR')} registros${rows === u ? '' : ` (${n0(u).toLocaleString('pt-BR')} IDs únicos)`}`;
  g.set(33, 2, `Origem: ${idsTxt(sm.originRecordCount, sm.uniqueOriginIds)} · Destino: ${idsTxt(sm.destRecordCount, sm.uniqueDestIds)}`, foot); g.merge(33, 2, 33, 13);
  g.set(34, 2, `Divergências encontradas: ${n0(sm.divergencesOriginal).toLocaleString('pt-BR')} · aceitas manualmente: ${n0(sm.divergencesManual).toLocaleString('pt-BR')} · taxa original (automática): ${sm.clientSuccessRateOriginal === null ? 'N/A' : String(sm.clientSuccessRateOriginal).replace('.', ',') + '%'} · taxa por campo: ${sm.successRate === null ? 'N/A' : String(sm.successRate).replace('.', ',') + '%'}`, foot); g.merge(34, 2, 34, 13);
  g.set(35, 2, 'Detalhes por campo, regra, divergência e validação manual nas demais abas.', foot); g.merge(35, 2, 35, 13);
  await g.end();
}
