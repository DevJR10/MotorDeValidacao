// core/resultStore.js
// -----------------------------------------------------------------------------
// Resultado da validação em formato COMPACTO. Em vez de um objeto por campo
// comparado (milhões de objetos = GBs de memória), guardamos:
//
//   status : Uint8Array(P × F)  — 1 byte por (par de registros × campo)
//            0 não comparado · 1 igual · 2 DexPara · 3 valor fixo ok
//            4 divergência (erro) · 5 validado manualmente
//   pairO/pairD/pairClient : Int32Array — de onde veio cada par
//   errCells : Int32Array — índices (par*F+campo) das divergências
//
// Os valores de origem/destino NÃO são copiados: ficam nos datasets e são lidos
// só para as linhas que a tela/exportação pede (uma página por vez).
//
// A tela nunca recebe "o resultado": pergunta ao store (que vive no Worker)
// só o que precisa — resumo, uma página de divergências, etc.
// -----------------------------------------------------------------------------

import { normalizeValue } from './normalization.js';
import { acceptableTargets } from './ruleEngine.js';
import { AppError } from '../utils/errors.js';

export const ST = Object.freeze({ NONE: 0, LITERAL: 1, DEXPARA: 2, FIXED: 3, ERROR: 4, MANUAL: 5 });
const SOURCE_TO_CODE = { literal: ST.LITERAL, dexpara: ST.DEXPARA, valorFixo: ST.FIXED, manual: ST.MANUAL };
const CODE_TO_SOURCE = ['', 'literal', 'dexpara', 'valorFixo', 'error', 'manual'];

export const isBlank = (v) => v === null || v === undefined || String(v).trim() === '';

export const CLIENT_FLAGS = Object.freeze({ HAS_ORIGIN: 1, HAS_DEST: 2, LEFTOVER: 4, MATCHED: 8, DEXPARA: 16, FIXED: 32 });

const YIELD_MS = 40;
const nextTick = () => new Promise((r) => setTimeout(r, 0));

export class ResultStore {
  /**
   * @param {object} d dados montados pelo validationEngine
   */
  constructor(d) {
    Object.assign(this, d);
    this.F = this.fields.length;
    this.CLIENT_FLAGS = CLIENT_FLAGS;
    this.version = 0;
    this._dirty = true;
    this._summary = null;
    this._cache = new Map(); // kind -> { key, cells }
    this._tokens = { divergences: 0, validated: 0 };
    // Foto ORIGINAL (resultado automático): nunca muda com validações manuais -> rastreabilidade.
    this.fieldCountsOrig = Int32Array.from(this.fieldCounts);
    this.origErrClient = new Uint8Array(this.clientIds.length);
    let oc = 0;
    for (let i = 0; i < this.errCount; i++) {
      const c = this.pairClient[(this.errCells[i] / this.F) | 0];
      if (!this.origErrClient[c]) { this.origErrClient[c] = 1; oc++; }
    }
    this.origErrClientCount = oc;
    this.manualLog = new Map(); // cell -> { at, type }  (type: individual | filtro | global)
  }

  // ------------------------------------------------------------------ valores
  _values(cell) {
    const F = this.F;
    const p = (cell / F) | 0;
    const f = cell - p * F;
    const fd = this.fields[f];
    const oRow = this.pairO[p];
    const dRow = this.pairD[p];
    return { p, f, fd, origin: fd.oData ? fd.oData[oRow] : undefined, dest: fd.dData ? fd.dData[dRow] : undefined, clientIdx: this.pairClient[p] };
  }

  _suggestedAction(fd, originValue) {
    if (fd.fixedList) {
      const values = fd.fixedList.map((v) => (v === '' ? '(vazio/nulo)' : v));
      return `Preencher com: ${values.join(' ou ')}`;
    }
    const targets = acceptableTargets(fd.mapping, normalizeValue(originValue));
    if (targets && targets.length) {
      const values = targets.map((v) => (v === null ? '(vazio/nulo)' : v));
      return `Aplicar De/Para: ${values.join(' ou ')}`;
    }
    return `Copiar valor da origem: ${originValue ?? ''}`;
  }

  /** Linha de divergência pronta para tabela/exportação. */
  divergenceRow(cell) {
    const v = this._values(cell);
    const resolved = this.status[cell] === ST.MANUAL;
    return {
      cell,
      id: this.clientIds[v.clientIdx],
      field: v.fd.name,
      origin: v.origin ?? '',
      dest: v.dest ?? '',
      isEmpty: isBlank(v.origin) || isBlank(v.dest),
      fixedRuleExpected: v.fd.fixedList ?? null,
      suggestedAction: this._suggestedAction(v.fd, v.origin),
      manuallyValidated: resolved,
    };
  }

  validatedRow(cell) {
    const v = this._values(cell);
    return { cell, id: this.clientIds[v.clientIdx], field: v.fd.name, origin: v.origin ?? '', dest: v.dest ?? '', source: CODE_TO_SOURCE[this.status[cell]] };
  }

  // ------------------------------------------------------------------ resumo
  /** Resumo e estatísticas. Recalcula (barato: O(divergências + clientes)) só quando algo mudou. */
  getSummary() {
    if (!this._dirty && this._summary) return this._summary;
    this._summary = this._computeSummary();
    this._dirty = false;
    return this._summary;
  }

  _computeSummary() {
    const { F, status, errCells, errCount, pairClient, fields, fieldCounts: fc } = this;
    const C = this.clientIds.length;

    const affected = new Int32Array(F);
    const lastClientForField = new Int32Array(F).fill(-1);
    const clientHasError = new Uint8Array(C);
    const clientHasManual = new Uint8Array(C);
    let pairsWithError = 0;
    let lastPair = -1;
    let activeErrors = 0;
    let manualCells = 0;

    for (let i = 0; i < errCount; i++) {
      const cell = errCells[i];
      const p = (cell / F) | 0;
      const client = pairClient[p];
      if (status[cell] === ST.ERROR) {
        const f = cell - p * F;
        activeErrors++;
        clientHasError[client] = 1;
        if (lastClientForField[f] !== client) {
          affected[f]++;
          lastClientForField[f] = client;
        }
        if (p !== lastPair) {
          pairsWithError++;
          lastPair = p;
        }
      } else {
        manualCells++;
        clientHasManual[client] = 1;
      }
    }

    let clientsWithError = 0;
    let clientsValid = 0;
    let clientsUnmatched = 0;
    let clientsManuallyValidated = 0;
    let clientsOnlyOrigin = 0;
    let clientsOnlyDest = 0;
    let clientsPartial = 0;
    const FL = this.CLIENT_FLAGS;
    for (let c = 0; c < C; c++) {
      if (clientHasError[c]) {
        clientsWithError++;
        continue;
      }
      const fl = this.clientFlags[c];
      // Cliente que teve divergência original e hoje não tem pendência continua COMPARADO (válido por validação manual).
      if (!this.origErrClient[c] && (fl & FL.LEFTOVER || !(fl & FL.MATCHED))) {
        clientsUnmatched++;
        const hasO = !!(fl & FL.HAS_ORIGIN);
        const hasD = !!(fl & FL.HAS_DEST);
        if (hasO && !hasD) clientsOnlyOrigin++;
        else if (!hasO && hasD) clientsOnlyDest++;
        else clientsPartial++;
        continue;
      }
      clientsValid++;
      if (clientHasManual[c]) clientsManuallyValidated++;
    }
    const clientsCompared = clientsValid + clientsWithError;
    const pct = (a, b) => (b ? Number(((a / b) * 100).toFixed(1)) : null);

    const fco = this.fieldCountsOrig;
    let okTotal = 0;
    let dexTotal = 0;
    let fixedTotal = 0;
    let manualTotal = 0;
    let comparisonsTotal = 0;
    let approvedOrigTotal = 0;
    let errOrigTotal = 0;
    const fieldBreakdown = [];
    for (let f = 0; f < F; f++) {
      const lit = fc[f * 6 + ST.LITERAL];
      const fix = fc[f * 6 + ST.FIXED];
      const dex = fc[f * 6 + ST.DEXPARA];
      const err = fc[f * 6 + ST.ERROR];
      const man = fc[f * 6 + ST.MANUAL];
      const ok = lit + fix;
      okTotal += ok;
      dexTotal += dex;
      fixedTotal += fix;
      manualTotal += man;
      const total = ok + dex + err + man;
      const approvedOrig = fco[f * 6 + 1] + fco[f * 6 + 2] + fco[f * 6 + 3];
      const errOrig = fco[f * 6 + 4];
      comparisonsTotal += total;
      approvedOrigTotal += approvedOrig;
      errOrigTotal += errOrig;
      fieldBreakdown.push({
        field: fields[f].name,
        comparisons: total,
        ok,
        literal: lit,
        fixed: fix,
        dexpara: dex,
        error: err,
        errorOriginal: errOrig,
        approvedOriginal: approvedOrig,
        manual: man,
        affectedRecords: affected[f],
        successRate: total ? Number((((ok + dex + man) / total) * 100).toFixed(1)) : null,
        successRateOriginal: total ? Number(((approvedOrig / total) * 100).toFixed(1)) : null,
      });
    }

    const topCriticalFields = fieldBreakdown
      .filter((x) => x.error > 0)
      .sort((a, b) => b.affectedRecords - a.affectedRecords || b.error - a.error);
    const topDexParaFields = [...fieldBreakdown].filter((x) => x.dexpara > 0).sort((a, b) => b.dexpara - a.dexpara).slice(0, 10);

    const P = this.pairCount;
    const recordsInvalid = pairsWithError;
    const recordsValid = P - pairsWithError;
    const validFields = okTotal + dexTotal + manualTotal;
    const totalFieldsAnalyzed = validFields + activeErrors;

    return {
      entityName: this.entityName,
      generatedAt: this.generatedAt,
      appliedFieldFilter: this.appliedFieldFilter,
      appliedFixedRules: this.appliedFixedRules,
      fieldsAnalyzed: fields.map((x) => x.name).sort(),
      warnings: this.warnings,
      idInfo: this.idInfo,
      summary: {
        originRecordCount: this.originCount,
        destRecordCount: this.destCount,
        comparedPairs: P,
        unmatchedOriginCount: this.unmatchedOriginCount,
        unmatchedDestCount: this.unmatchedDestCount,
        totalFieldsAnalyzed,
        validFields,
        invalidFields: activeErrors,
        fieldsWithErrorsCount: topCriticalFields.length,
        successRate: pct(validFields, totalFieldsAnalyzed),
        successRateOriginal: pct(approvedOrigTotal, comparisonsTotal),
        comparisonsTotal,
        elapsedMs: this.elapsedMs,
        recordsValid,
        recordsInvalid,
        recordSuccessRate: pct(recordsValid, P),
        clientsTotal: C,
        clientsValid,
        clientsWithError,
        clientsUnmatched,
        clientsWithDexPara: this.clientsWithDexPara,
        clientSuccessRate: pct(clientsValid, clientsCompared),
        clientSuccessRateOriginal: pct(clientsCompared - this.origErrClientCount, clientsCompared),
        clientsCompared,
        clientsOriginalWithError: this.origErrClientCount,
        clientsOnlyOrigin,
        clientsOnlyDest,
        clientsPartial,
        uniqueOriginIds: this.uniqueOriginIds,
        uniqueDestIds: this.uniqueDestIds,
        clientsWithFixed: this.clientsWithFixed || 0,
        divergencesOriginal: errCount,
        divergencesPending: activeErrors,
        divergencesManual: manualCells,
        manuallyValidatedFields: manualCells,
        clientsManuallyValidated,
        divergencesTotal: errCount,
      },
      dexPara: {
        used: this.usedRules,
        literalMatches: okTotal,
        dexParaMatches: dexTotal,
        percentResolvedByDexPara: okTotal + dexTotal ? Number(((dexTotal / (okTotal + dexTotal)) * 100).toFixed(1)) : 0,
        clientsWithDexPara: this.clientsWithDexPara,
        topFields: topDexParaFields,
      },
      fieldBreakdown: fieldBreakdown.sort((a, b) => a.field.localeCompare(b.field)),
      topCriticalFields,
      divergenceFields: [...new Set(fields.filter((_, f) => fc[f * 6 + ST.ERROR] + fc[f * 6 + ST.MANUAL] > 0).map((x) => x.name))].sort(),
    };
  }

  // ------------------------------------------------------------ divergências
  _matchesSearch(term, id, fd, origin, dest) {
    if (id.toUpperCase().includes(term) || fd.nameUpper.includes(term)) return true;
    return String(origin ?? '').toUpperCase().includes(term) || String(dest ?? '').toUpperCase().includes(term);
  }

  /** Células de divergência que passam pelo filtro (pendentes primeiro, depois as validadas manualmente). */
  async _filteredDivergences({ field = 'all', type = 'all', search = '', state = 'all' }, token) {
    const key = `d|${field}|${type}|${search}|${state}|${this.version}`;
    const cached = this._cache.get('divergences');
    if (cached && cached.key === key) return cached.cells;

    const term = String(search).trim().toUpperCase();
    const fIdx = field === 'all' ? -1 : this.fields.findIndex((x) => x.name === field);
    if (field !== 'all' && fIdx < 0) return new Int32Array(0);
    const { F, errCells, errCount, status } = this;

    const pending = [];
    const resolved = [];
    let last = performance.now();
    for (let i = 0; i < errCount; i++) {
      const cell = errCells[i];
      const f = cell % F;
      if (fIdx >= 0 && f !== fIdx) continue;
      const isResolved = status[cell] === ST.MANUAL;
      if (state === 'pending' && isResolved) continue;
      if (state === 'resolved' && !isResolved) continue;
      if (type !== 'all' || term) {
        const v = this._values(cell);
        if (type !== 'all') {
          const empty = isBlank(v.origin) || isBlank(v.dest);
          if (type === 'empty' && !empty) continue;
          if (type === 'valueDiff' && empty) continue;
        }
        if (term && !this._matchesSearch(term, this.clientIds[v.clientIdx], v.fd, v.origin, v.dest)) continue;
      }
      (isResolved ? resolved : pending).push(cell);
      if ((i & 8191) === 0 && performance.now() - last > YIELD_MS) {
        await nextTick();
        last = performance.now();
        if (token !== undefined && token !== this._tokens.divergences) throw new AppError('ABORTED');
      }
    }
    const cells = Int32Array.from(pending.concat(resolved));
    this._cache.set('divergences', { key, cells });
    return cells;
  }

  /**
   * Uma página da tabela de divergências.
   * @returns {{rows:object[], filtered:number, total:number, page:number, pages:number}}
   */
  async queryDivergences({ field = 'all', type = 'all', search = '', state = 'all', page = 1, pageSize = 50 } = {}) {
    const token = ++this._tokens.divergences;
    const cells = await this._filteredDivergences({ field, type, search, state }, token);
    const pages = Math.max(1, Math.ceil(cells.length / pageSize));
    const pg = Math.min(Math.max(1, page), pages);
    const rows = [];
    for (let i = (pg - 1) * pageSize; i < Math.min(cells.length, pg * pageSize); i++) rows.push(this.divergenceRow(cells[i]));
    // Indicadores do filtro atual (todas as páginas, não só a visível).
    const pendingCells = state === 'resolved' ? new Int32Array(0) : state === 'pending' ? cells : await this._filteredDivergences({ field, type, search, state: 'pending' });
    const pendingScope = { divergences: pendingCells.length, clients: this._uniqueClients(pendingCells) };
    const filteredClients = state === 'pending' ? pendingScope.clients : this._uniqueClients(cells);
    const sm = this.getSummary().summary;
    return {
      rows, filtered: cells.length, total: this.errCount, page: pg, pages,
      stats: { pending: sm.divergencesPending, manual: sm.divergencesManual, filtered: cells.length, filteredClients, pendingScope, pendingAll: { divergences: sm.divergencesPending, clients: sm.clientsWithError } },
    };
  }

  _uniqueClients(cells) {
    const seen = new Uint8Array(this.clientIds.length);
    let n = 0;
    const F = this.F;
    for (let i = 0; i < cells.length; i++) {
      const c = this.pairClient[(cells[i] / F) | 0];
      if (!seen[c]) { seen[c] = 1; n++; }
    }
    return n;
  }

  // ----------------------------------------------------------- validação manual
  _setStatus(cell, to) {
    const from = this.status[cell];
    if (from === to) return false;
    const f = cell % this.F;
    this.fieldCounts[f * 6 + from]--;
    this.fieldCounts[f * 6 + to]++;
    this.status[cell] = to;
    return true;
  }

  _touch() {
    this.version++;
    this._dirty = true;
    this._cache.clear();
  }

  /** Alterna UMA divergência (cliente+linha+campo). @returns {boolean} true = agora validada manualmente */
  toggleManual(cell, type = 'individual') {
    const s = this.status[cell];
    if (s !== ST.ERROR && s !== ST.MANUAL) return false;
    this._setStatus(cell, s === ST.ERROR ? ST.MANUAL : ST.ERROR);
    if (s === ST.ERROR) this.manualLog.set(cell, { at: new Date().toISOString(), type });
    else this.manualLog.delete(cell);
    this._touch();
    return this.status[cell] === ST.MANUAL;
  }

  /**
   * Valida (ou desfaz) em massa. `filter` ausente = TODAS as divergências.
   * A seleção é sempre feita AGORA, com o filtro informado no clique — nunca
   * a partir de uma lista guardada antes.
   * @returns {Promise<number>} quantidade de campos alterados
   */
  async setManualBulk(filter, resolved) {
    const type = filter ? 'filtro' : 'global';
    const at = new Date().toISOString();
    const base = filter ? { ...filter, state: 'all' } : { state: 'all' };
    const cells = await this._filteredDivergences(base);
    let changed = 0;
    const to = resolved ? ST.MANUAL : ST.ERROR;
    for (let i = 0; i < cells.length; i++) {
      if (this._setStatus(cells[i], to)) {
        changed++;
        if (resolved) this.manualLog.set(cells[i], { at, type });
        else this.manualLog.delete(cells[i]);
      }
    }
    if (changed) this._touch();
    return changed;
  }

  // ------------------------------------------------------------------ validados
  /** Células de campos que passaram (igual / DexPara / valor fixo / manual). */
  async _filteredValidated({ source = 'all', search = '' }, token) {
    const term = String(search).trim().toUpperCase();
    const key = `v|${source}|${search}|${this.version}`;
    const cached = this._cache.get('validated');
    if (cached && cached.key === key) return cached.cells;

    const want = source === 'all' ? null : SOURCE_TO_CODE[source];
    const { status } = this;
    const total = this.pairCount * this.F;
    const out = [];
    let last = performance.now();
    for (let cell = 0; cell < total; cell++) {
      const s = status[cell];
      if (s === ST.NONE || s === ST.ERROR) continue;
      if (want !== null && s !== want) continue;
      if (term) {
        const v = this._values(cell);
        if (!this._matchesSearch(term, this.clientIds[v.clientIdx], v.fd, v.origin, v.dest)) continue;
      }
      out.push(cell);
      if ((cell & 262143) === 0 && performance.now() - last > YIELD_MS) {
        await nextTick();
        last = performance.now();
        if (token !== undefined && token !== this._tokens.validated) throw new AppError('ABORTED');
      }
    }
    const cells = Int32Array.from(out);
    this._cache.set('validated', { key, cells });
    return cells;
  }

  async queryValidated({ source = 'all', search = '', page = 1, pageSize = 50 } = {}) {
    const token = ++this._tokens.validated;
    const totalValid = this._totalValidated();
    // Caminho rápido: sem busca, pagina direto pela matriz (sem materializar lista).
    if (!String(search).trim()) {
      const want = source === 'all' ? null : SOURCE_TO_CODE[source];
      const fc = this.fieldCounts;
      let filtered = 0;
      for (let f = 0; f < this.F; f++) {
        if (want === null) filtered += fc[f * 6 + 1] + fc[f * 6 + 2] + fc[f * 6 + 3] + fc[f * 6 + 5];
        else filtered += fc[f * 6 + want];
      }
      const pages = Math.max(1, Math.ceil(filtered / pageSize));
      const pg = Math.min(Math.max(1, page), pages);
      const skip = (pg - 1) * pageSize;
      const rows = [];
      let seen = 0;
      const { status } = this;
      const total = this.pairCount * this.F;
      for (let cell = 0; cell < total && rows.length < pageSize; cell++) {
        const s = status[cell];
        if (s === ST.NONE || s === ST.ERROR) continue;
        if (want !== null && s !== want) continue;
        if (seen++ < skip) continue;
        rows.push(this.validatedRow(cell));
      }
      return { rows, filtered, total: totalValid, page: pg, pages };
    }
    const cells = await this._filteredValidated({ source, search }, token);
    const pages = Math.max(1, Math.ceil(cells.length / pageSize));
    const pg = Math.min(Math.max(1, page), pages);
    const rows = [];
    for (let i = (pg - 1) * pageSize; i < Math.min(cells.length, pg * pageSize); i++) rows.push(this.validatedRow(cells[i]));
    return { rows, filtered: cells.length, total: totalValid, page: pg, pages };
  }

  _totalValidated() {
    let n = 0;
    const fc = this.fieldCounts;
    for (let f = 0; f < this.F; f++) n += fc[f * 6 + 1] + fc[f * 6 + 2] + fc[f * 6 + 3] + fc[f * 6 + 5];
    return n;
  }

  // ------------------------------------------------------- iteração (exportação)
  /** Todas as divergências (pendentes + validadas manualmente) na ordem natural. */
  *iterDivergences() {
    for (let i = 0; i < this.errCount; i++) yield this.divergenceRow(this.errCells[i]);
  }

  /** Campos que passaram, um a um (para o CSV/planilha de prova). */
  *iterValidated(source = 'all') {
    const want = source === 'all' ? null : SOURCE_TO_CODE[source];
    const total = this.pairCount * this.F;
    for (let cell = 0; cell < total; cell++) {
      const s = this.status[cell];
      if (s === ST.NONE || s === ST.ERROR) continue;
      if (want !== null && s !== want) continue;
      yield this.validatedRow(cell);
    }
  }

  /**
   * Um item por PAR de registros: contagens de campos por situação.
   * @param {'valid'|'invalid'|'all'} which
   */
  *iterPairs(which = 'all') {
    const { F, status } = this;
    for (let p = 0; p < this.pairCount; p++) {
      let checked = 0;
      let ok = 0;
      let dex = 0;
      let err = 0;
      let man = 0;
      const base = p * F;
      for (let f = 0; f < F; f++) {
        const s = status[base + f];
        if (s === ST.NONE) continue;
        checked++;
        if (s === ST.LITERAL || s === ST.FIXED) ok++;
        else if (s === ST.DEXPARA) dex++;
        else if (s === ST.ERROR) err++;
        else man++;
      }
      const isValid = err === 0;
      if (which === 'valid' && !isValid) continue;
      if (which === 'invalid' && isValid) continue;
      yield { pair: p, id: this.clientIds[this.pairClient[p]], checked, ok, dexpara: dex, error: err, manual: man };
    }
  }

  /** Aplicações de DexPara (campos que só passaram por conversão). */
  *iterDexPara() {
    yield* this.iterValidated('dexpara');
  }

  /** Clientes sem correspondência (ou só com correspondência parcial). Mesmo critério do resumo. */
  *iterUnmatched() {
    const C = this.clientIds.length;
    const FL = this.CLIENT_FLAGS;
    for (let c = 0; c < C; c++) {
      if (this.origErrClient[c]) continue;
      const fl = this.clientFlags[c];
      if (!(fl & FL.LEFTOVER) && fl & FL.MATCHED) continue;
      yield classifyUnmatched(this.clientIds[c], fl, FL);
    }
  }

  /** Clientes comparados e SEM pendência (aprovação automática ou dependente de validação manual). */
  *iterValidClients() {
    const C = this.clientIds.length;
    const FL = this.CLIENT_FLAGS;
    const { F, status } = this;
    const pend = new Uint8Array(C);
    const manual = new Uint8Array(C);
    for (let i = 0; i < this.errCount; i++) {
      const cell = this.errCells[i];
      const c = this.pairClient[(cell / F) | 0];
      if (status[cell] === ST.ERROR) pend[c] = 1;
      else manual[c] = 1;
    }
    const cnt = new Int32Array(C * 5); // pares, iguais, dexpara, fixa, manual
    for (let p = 0; p < this.pairCount; p++) {
      const c = this.pairClient[p];
      cnt[c * 5]++;
      const base = p * F;
      for (let f = 0; f < F; f++) {
        const st = status[base + f];
        if (st === ST.LITERAL) cnt[c * 5 + 1]++;
        else if (st === ST.DEXPARA) cnt[c * 5 + 2]++;
        else if (st === ST.FIXED) cnt[c * 5 + 3]++;
        else if (st === ST.MANUAL) cnt[c * 5 + 4]++;
      }
    }
    for (let c = 0; c < C; c++) {
      if (pend[c]) continue;
      const fl = this.clientFlags[c];
      if (!this.origErrClient[c] && (fl & FL.LEFTOVER || !(fl & FL.MATCHED))) continue;
      yield { id: this.clientIds[c], pairs: cnt[c * 5], literal: cnt[c * 5 + 1], dexpara: cnt[c * 5 + 2], fixed: cnt[c * 5 + 3], manual: cnt[c * 5 + 4], approval: manual[c] ? 'Depende de validação manual' : 'Automática' };
    }
  }

  /** Validações manuais vigentes (com data/hora e tipo). */
  *iterManual() {
    const labels = { individual: 'Individual', filtro: 'Em massa (filtro)', global: 'Global (todas)' };
    const cells = [...this.manualLog.keys()].sort((a, b) => a - b);
    for (const cell of cells) {
      const r = this.validatedRow(cell);
      const log = this.manualLog.get(cell);
      yield { id: r.id, field: r.field, origin: r.origin, dest: r.dest, at: log.at, type: labels[log.type] || log.type, previous: 'Divergência pendente', current: 'Validada manualmente' };
    }
  }

  /** Id da regra (DexPara/fixa) que se aplicava à célula, ou ''. */
  ruleIdForCell(cell) {
    const v = this._values(cell);
    const fd = v.fd;
    if (fd.fixedRuleIdx >= 0) return this.ruleDefs[fd.fixedRuleIdx].id;
    if (fd.ruleByOrigin) {
      const ri = fd.ruleByOrigin.get(normalizeValue(v.origin));
      if (ri !== undefined) return this.ruleDefs[ri].id;
    }
    return '';
  }

  /** Tabela por campo (aba "Análise por Campo"), ordenada por pendências. */
  getFieldReport() {
    return this.getSummary().fieldBreakdown.slice().sort((a, b) => b.error - a.error || b.errorOriginal - a.errorOriginal || a.field.localeCompare(b.field));
  }

  /** Relatório por regra (aba "Análise de Regras"). Resultado = automático (original). */
  getRuleReport() {
    const st = this.ruleStats;
    return this.ruleDefs.map((d, i) => {
      const apps = st.apps[i];
      const status = !d.inScope ? 'Não aplicável (campo fora da análise)' : apps ? 'Aplicada' : 'Configurada, sem aplicações';
      return {
        id: d.id, field: d.field, type: d.type === 'dexpara' ? 'DexPara' : 'Regra fixa', description: d.description, condition: d.condition,
        origin: d.origin, target: d.targets.join(' | '), status,
        applications: apps, clients: st.clientsSub[i], clientsOk: st.clientsOk[i], clientsBad: st.clientsBad[i],
        appsOk: st.ok[i], appsBad: st.bad[i], rate: apps ? Number(((st.ok[i] / apps) * 100).toFixed(1)) : null,
      };
    });
  }

  // ------------------------------------------------------------------ histórico
  /** Foto resumida para o histórico: números + o que ainda precisa corrigir + o que já está validado. */
  buildHistoryEntry() {
    const s = this.getSummary();
    const sample = new Map();
    for (let i = 0; i < this.errCount && sample.size < this.F; i++) {
      const cell = this.errCells[i];
      if (this.status[cell] !== ST.ERROR) continue;
      const f = cell % this.F;
      if (!sample.has(f)) sample.set(f, this.divergenceRow(cell));
    }
    return {
      entityName: this.entityName,
      comparisonLabel: this.comparisonLabel || '',
      generatedAt: this.generatedAt,
      idInfo: this.idInfo,
      appliedFieldFilter: this.appliedFieldFilter,
      summary: s.summary,
      sourceInfo: this.sourceInfo || null,
      dexPara: { used: s.dexPara.used, dexParaMatches: s.dexPara.dexParaMatches, percentResolvedByDexPara: s.dexPara.percentResolvedByDexPara },
      fieldsToFix: s.topCriticalFields.map((x) => {
        const idx = this.fields.findIndex((fd) => fd.name === x.field);
        const sm = sample.get(idx);
        return { field: x.field, divergences: x.error, clientsAffected: x.affectedRecords, example: sm ? { id: sm.id, origin: sm.origin, dest: sm.dest, action: sm.suggestedAction } : null };
      }),
      fieldsValidated: s.fieldBreakdown.map((x) => ({ field: x.field, ok: x.ok, dexpara: x.dexpara, manual: x.manual, errors: x.error, successRate: x.successRate })),
    };
  }

  // ------------------------------------------------------------ compatibilidade
  /**
   * Formato antigo (objetos por registro/campo). SÓ para testes e volumes
   * pequenos — materializa tudo e, em volume grande, consome muita memória.
   */
  toLegacy() {
    const s = this.getSummary();
    const { F, status } = this;
    const pairKeys = new Array(this.pairCount);
    let prevClient = -1;
    let idxInClient = 0;
    for (let p = 0; p < this.pairCount; p++) {
      const c = this.pairClient[p];
      idxInClient = c === prevClient ? idxInClient + 1 : 0;
      prevClient = c;
      pairKeys[p] = `${this.clientIds[c]}#${idxInClient}`;
    }
    const divergences = [];
    for (let i = 0; i < this.errCount; i++) {
      const cell = this.errCells[i];
      const row = this.divergenceRow(cell);
      const p = (cell / F) | 0;
      divergences.push({ ...row, status: 'error', pairKey: pairKeys[p], divKey: `${pairKeys[p]}::${row.field}` });
    }
    const validRecords = [];
    const invalidRecords = [];
    const dexParaApplications = [];
    for (let p = 0; p < this.pairCount; p++) {
      const fields = [];
      let okFields = 0;
      let dexparaFields = 0;
      let errorFields = 0;
      for (let f = 0; f < F; f++) {
        const st = status[p * F + f];
        if (st === ST.NONE) continue;
        const v = this._values(p * F + f);
        const entry = { field: v.fd.name, origin: v.origin ?? '', dest: v.dest ?? '', status: st === ST.DEXPARA ? 'dexpara' : st === ST.ERROR ? 'error' : 'ok', source: st === ST.ERROR ? 'literal' : CODE_TO_SOURCE[st] === 'error' ? 'literal' : CODE_TO_SOURCE[st], pairKey: pairKeys[p] };
        fields.push(entry);
        if (st === ST.ERROR) errorFields++;
        else if (st === ST.DEXPARA) {
          dexparaFields++;
          dexParaApplications.push({ id: this.clientIds[this.pairClient[p]], field: v.fd.name, origin: v.origin ?? '', dest: v.dest ?? '' });
        } else okFields++;
      }
      const id = this.clientIds[this.pairClient[p]];
      if (errorFields > 0) invalidRecords.push({ id, pairKey: pairKeys[p], fieldsChecked: fields.length, okFields, dexparaFields, errorFields, fields });
      else validRecords.push({ id, pairKey: pairKeys[p], fieldsValidated: fields.length, dexparaFields, fields });
    }
    return { ...s, divergences, validRecords, invalidRecords, dexParaApplications, unmatchedClients: [...this.iterUnmatched()] };
  }
}

function classifyUnmatched(id, fl, FL) {
  const hasO = !!(fl & FL.HAS_ORIGIN);
  const hasD = !!(fl & FL.HAS_DEST);
  if (hasO && !hasD) return { id, foundIn: 'Origem (ECC)', missingFrom: 'Destino (S/4)', reason: 'Cliente não encontrado no arquivo de destino' };
  if (!hasO && hasD) return { id, foundIn: 'Destino (S/4)', missingFrom: 'Origem (ECC)', reason: 'Cliente não encontrado no arquivo de origem' };
  return {
    id,
    foundIn: 'Origem e Destino',
    missingFrom: 'Parcial',
    reason: 'Cliente encontrado nos dois arquivos, mas parte dos registros (linhas) não encontrou correspondência para comparação',
  };
}
