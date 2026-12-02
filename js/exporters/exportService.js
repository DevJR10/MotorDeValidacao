// exporters/exportService.js
// -----------------------------------------------------------------------------
// Exportações EM FLUXO (rodam no Worker, sobre o ResultStore): cada linha vai
// direto para o arquivo, sem montar a planilha inteira na memória e sem
// travar a página. Acima de ~1 milhão de linhas o gravador continua
// automaticamente em outra aba ("Nome (2)"), respeitando o limite do Excel.
//
// CONSISTÊNCIA: as contagens do dashboard e as linhas exportadas saem da MESMA
// fonte (o store), então "o dashboard diz 11 mil e o arquivo veio vazio" não
// tem como acontecer.
// -----------------------------------------------------------------------------

import { buildExecutiveReport } from './executiveReport.js';
import { createXlsxWriter } from './xlsxStreamWriter.js';
import { AppError } from '../utils/errors.js';

const COLORS = {
  divergencias: 'FFB3261E',
  validos: 'FF1E7A45',
  resumo: 'FF12405C',
  unmatched: 'FF8A6D1D',
  dexpara: 'FF6B4FA0',
};

/** Limite acima do qual o "detalhe campo a campo" sai só em CSV (planilha com 10 milhões de linhas não é utilizável). */
const PROOF_SHEET_MAX_ROWS = 2_000_000;

export async function runExport(store, kind, args, onProgress = () => {}) {
  switch (kind) {
    case 'divergences':
      return exportDivergences(store, onProgress);
    case 'valid':
      return exportValid(store, onProgress);
    case 'unmatched':
      return exportUnmatched(store, onProgress);
    case 'dexpara':
      return exportDexPara(store, onProgress);
    case 'summary':
      return exportSummary(store);
    case 'executive':
      return buildExecutiveReport(store, onProgress, args || {});
    case 'validatedCsv':
      return exportValidatedCsv(store, onProgress);
    default:
      throw new AppError('EXPORT_FAILED', { reason: `Tipo de exportação desconhecido: ${kind}` });
  }
}

export function exportFileName(store, prefix, ext = 'xlsx') {
  const ts = String(store.generatedAt).replace(/[:.]/g, '-');
  return `${prefix}_${store.entityName}_${ts}.${ext}`;
}

// ---------------------------------------------------------------------------
async function put(sheet, values, styles) {
  const p = sheet.addRow(values, styles);
  if (p) await p;
}

function tick(onProgress, label, n, every = 50000) {
  if (n % every === 0) onProgress({ message: `${label}: ${n.toLocaleString('pt-BR')} linhas...` });
}

function messageFor(d) {
  if (d.fixedRuleExpected != null) {
    return `Regra de valor fixo: destino deveria ser ${Array.isArray(d.fixedRuleExpected) ? `um de [${d.fixedRuleExpected.join(', ')}]` : `"${d.fixedRuleExpected}"`}.`;
  }
  return d.isEmpty ? 'Campo vazio em um dos lados.' : 'Valores incompatíveis entre origem e destino.';
}

async function exportDivergences(store, onProgress) {
  const w = createXlsxWriter();
  const entity = store.entityName;

  const s1 = await w.beginSheet({
    name: 'Divergencias por campo',
    columns: [
      { header: 'Tabela', width: 14 },
      { header: 'ID', width: 16 },
      { header: 'Campo', width: 20 },
      { header: 'Valor Origem', width: 22 },
      { header: 'Valor Destino', width: 22 },
      { header: 'Status', width: 20 },
      { header: 'Mensagem', width: 46 },
      { header: 'Ação', width: 40 },
    ],
    headerColor: COLORS.divergencias,
  });
  let n = 0;
  for (const d of store.iterDivergences()) {
    await put(s1, [entity, d.id, d.field, d.origin, d.dest, d.manuallyValidated ? 'Validado manualmente' : 'Erro', messageFor(d), d.suggestedAction || ''], { 5: d.manuallyValidated ? 'manual' : 'error' });
    tick(onProgress, 'Divergências', ++n);
  }
  if (!n) s1.addNotice('Nenhuma divergência de campo encontrada — todos os registros pareados bateram integralmente.', 8);
  await s1.end();

  const s2 = await w.beginSheet({
    name: 'Registros com divergencia',
    columns: [
      { header: 'Tabela', width: 14 },
      { header: 'ID', width: 16 },
      { header: 'Campos verificados', width: 18 },
      { header: 'Campos OK', width: 14 },
      { header: 'Campos DexPara', width: 16 },
      { header: 'Campos com erro', width: 16 },
      { header: 'Ação', width: 40 },
    ],
    headerColor: COLORS.divergencias,
  });
  let m = 0;
  for (const r of store.iterPairs('invalid')) {
    await put(s2, [entity, r.id, r.checked, r.ok + r.manual, r.dexpara, r.error, ''], { 5: 'error' });
    tick(onProgress, 'Registros com divergência', ++m);
  }
  if (!m) s2.addNotice('Nenhum registro com divergência — todos os registros pareados são válidos.', 7);
  await s2.end();

  return w.finish();
}

async function exportValid(store, onProgress) {
  const w = createXlsxWriter();
  const entity = store.entityName;
  const now = new Date().toLocaleString('pt-BR');
  const sum = store.getSummary().summary;

  const s1 = await w.beginSheet({
    name: 'Registros validos',
    columns: [
      { header: 'Tabela', width: 14 },
      { header: 'ID', width: 16 },
      { header: 'Status', width: 22 },
      { header: 'Campos validados', width: 18 },
      { header: 'Campos via DexPara', width: 18 },
      { header: 'Data/Hora', width: 20 },
    ],
    headerColor: COLORS.validos,
  });
  let n = 0;
  for (const r of store.iterPairs('valid')) {
    const manual = r.manual > 0;
    await put(s1, [entity, r.id, manual ? 'Validado manualmente' : 'Válido (automático)', r.checked, r.dexpara, now], manual ? { 2: 'manual' } : undefined);
    tick(onProgress, 'Registros válidos', ++n);
  }
  if (!n) {
    s1.addNotice(
      `Nenhum registro ficou 100% válido nesta validação (${sum.recordsInvalid} de ${sum.comparedPairs} registros comparados têm ao menos 1 campo divergente). Veja o arquivo de divergências para o detalhe.`,
      6
    );
  }
  await s1.end();

  // Prova campo a campo: a MESMA lista da aba "Campos validados" do dashboard.
  const totalValidFields = sum.validFields;
  const s2 = await w.beginSheet({
    name: 'Campos validados',
    columns: [
      { header: 'Tabela', width: 14 },
      { header: 'ID', width: 16 },
      { header: 'Campo', width: 20 },
      { header: 'Valor Origem', width: 22 },
      { header: 'Valor Destino', width: 22 },
      { header: 'Como validou', width: 16 },
    ],
    headerColor: COLORS.validos,
  });
  {
    let k = 0;
    for (const v of store.iterValidated()) {
      if (k >= PROOF_SHEET_MAX_ROWS) break;
      await put(s2, [entity, v.id, v.field, v.origin, v.dest, SOURCE_LABEL[v.source]], v.source === 'dexpara' ? { 5: 'dexpara' } : v.source === 'manual' ? { 5: 'manual' } : v.source === 'valorFixo' ? { 5: 'info' } : undefined);
      tick(onProgress, 'Campos validados', ++k);
    }
    if (!k) s2.addNotice('Nenhum campo validado para detalhar.', 6);
    else if (totalValidFields > k) {
      s2.addNotice(`Mostrando os primeiros ${k.toLocaleString('pt-BR')} de ${totalValidFields.toLocaleString('pt-BR')} campos validados (limite de tamanho do Excel).`, 6);
    }
  }
  await s2.end();

  return w.finish();
}

const SOURCE_LABEL = { literal: 'Igual', dexpara: 'DexPara', valorFixo: 'Valor fixo', manual: 'Manual' };

async function exportUnmatched(store) {
  const w = createXlsxWriter();
  const s = await w.beginSheet({
    name: 'Clientes sem correspondencia',
    columns: [
      { header: 'Cliente', width: 16 },
      { header: 'Tabela', width: 14 },
      { header: 'Arquivo encontrado', width: 20 },
      { header: 'Arquivo ausente', width: 20 },
      { header: 'Motivo', width: 60 },
    ],
    headerColor: COLORS.unmatched,
  });
  let n = 0;
  for (const c of store.iterUnmatched()) {
    await put(s, [c.id, store.entityName, c.foundIn, c.missingFrom, c.reason], c.missingFrom === 'Parcial' ? { 3: 'warn' } : undefined);
    n++;
  }
  if (!n) s.addNotice('Nenhum cliente sem correspondência — todos os clientes foram encontrados nos dois arquivos.', 5);
  await s.end();
  return w.finish();
}

async function exportDexPara(store, onProgress) {
  const w = createXlsxWriter();
  const s = await w.beginSheet({
    name: 'Clientes com DexPara',
    columns: [
      { header: 'Cliente', width: 16 },
      { header: 'Tabela', width: 14 },
      { header: 'Campo', width: 20 },
      { header: 'Valor Origem', width: 22 },
      { header: 'Valor Destino Aplicado', width: 24 },
    ],
    headerColor: COLORS.dexpara,
  });
  let n = 0;
  for (const d of store.iterDexPara()) {
    await put(s, [d.id, store.entityName, d.field, d.origin, d.dest]);
    tick(onProgress, 'DexPara', ++n);
  }
  if (!n) s.addNotice('Nenhuma conversão De/Para foi aplicada nesta validação.', 5);
  await s.end();
  return w.finish();
}

async function exportSummary(store) {
  const { summary, dexPara, topCriticalFields, fieldBreakdown } = store.getSummary();
  const w = createXlsxWriter();
  const s = await w.beginSheet({ name: 'Resumo', columns: [{ header: 'Indicador', width: 40 }, { header: 'Valor', width: 24 }], headerColor: COLORS.resumo });
  const rows = [
    ['Entidade', store.entityName],
    ['Coluna de ID (origem / destino)', `${store.idInfo?.origin ?? ''} / ${store.idInfo?.dest ?? ''}`],
    ['Colunas extras da chave', store.idInfo?.keyFields?.length ? store.idInfo.keyFields.join(', ') : 'Nenhuma (1 linha por ID)'],
    ['Campos analisados (filtro)', store.appliedFieldFilter ? store.appliedFieldFilter.join(', ') : 'Todos os campos em comum'],
    ['Regras de valor fixo aplicadas', store.appliedFixedRules ? Object.entries(store.appliedFixedRules).map(([f, v]) => `${f}=[${(Array.isArray(v) ? v : [v]).join('|')}]`).join(', ') : 'Nenhuma'],
    ['Registros na origem', summary.originRecordCount],
    ['Registros no destino', summary.destRecordCount],
    ['Registros comparados', summary.comparedPairs],
    ['Registros sem correspondência (origem)', summary.unmatchedOriginCount],
    ['Registros sem correspondência (destino)', summary.unmatchedDestCount],
    ['Clientes totais', summary.clientsTotal],
    ['Clientes válidos', summary.clientsValid],
    ['Clientes com divergência', summary.clientsWithError],
    ['Clientes sem correspondência', summary.clientsUnmatched],
    ['Clientes com DexPara aplicado', summary.clientsWithDexPara],
    ['Clientes validados manualmente', summary.clientsManuallyValidated],
    ['Taxa de sucesso por cliente (%)', summary.clientSuccessRate],
    ['Registros válidos', summary.recordsValid],
    ['Registros com divergência', summary.recordsInvalid],
    ['Taxa de sucesso por registro (%)', summary.recordSuccessRate],
    ['Campos com erro (distintos)', summary.fieldsWithErrorsCount],
    ['Tempo de processamento (ms)', summary.elapsedMs],
    ['Usou regras De/Para', dexPara.used ? 'Sim' : 'Não'],
    ['Comparações resolvidas por DexPara', dexPara.dexParaMatches],
    ['% resolvido por DexPara', dexPara.percentResolvedByDexPara],
  ];
  for (const r of rows) await put(s, r);
  await s.end();

  const c = await w.beginSheet({ name: 'Campos criticos', columns: [{ header: 'Campo', width: 22 }, { header: 'Clientes afetados', width: 18 }, { header: 'Divergências', width: 14 }], headerColor: COLORS.resumo });
  for (const f of topCriticalFields) await put(c, [f.field, f.affectedRecords, f.error], { 1: 'error' });
  if (!topCriticalFields.length) c.addNotice('Nenhum campo com divergência pendente.', 3);
  await c.end();

  const b = await w.beginSheet({ name: 'Por campo', columns: [{ header: 'Campo', width: 22 }, { header: 'Iguais', width: 12 }, { header: 'DexPara', width: 12 }, { header: 'Manual', width: 12 }, { header: 'Divergências', width: 14 }, { header: '% sucesso', width: 12 }], headerColor: COLORS.resumo });
  for (const f of fieldBreakdown) await put(b, [f.field, f.ok, f.dexpara, f.manual, f.error, f.successRate], f.error ? { 4: 'error' } : undefined);
  await b.end();
  return w.finish();
}

// ---------------------------------------------------------------------------
// CSV (UTF-8 com BOM, separador ";" — abre direto no Excel em português)
// ---------------------------------------------------------------------------
const csvCell = (v) => {
  const s = String(v ?? '');
  return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function exportValidatedCsv(store, onProgress) {
  const parts = ['﻿' + ['Tabela', 'ID', 'Campo', 'Valor Origem', 'Valor Destino', 'Como validou'].join(';') + '\r\n'];
  let buf = '';
  let n = 0;
  for (const v of store.iterValidated()) {
    buf += `${csvCell(store.entityName)};${csvCell(v.id)};${csvCell(v.field)};${csvCell(v.origin)};${csvCell(v.dest)};${SOURCE_LABEL[v.source]}\r\n`;
    if (buf.length > 1 << 20) {
      parts.push(buf);
      buf = '';
    }
    if (++n % 200000 === 0) {
      onProgress({ message: `Campos validados: ${n.toLocaleString('pt-BR')} linhas...` });
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  if (buf) parts.push(buf);
  return new Blob(parts, { type: 'text/csv;charset=utf-8' });
}
