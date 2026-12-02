// Gravador de XLSX em fluxo (zero dependências).
//
// O chamador adiciona linhas aos poucos; o XML da planilha é gerado em
// pedaços, comprimido na hora (CompressionStream 'deflate-raw') e só o
// resultado compactado fica em memória, montado num Blob no final.
//
// Uso:
//   const w = createXlsxWriter({ maxRowsPerSheet: 1_000_000 });
//   const sh = await w.beginSheet({ name: 'Erros', columns: [{ header: 'ID', width: 14 }],
//                                   headerColor: 'FFB3261E', autoFilter: true, freezeHeader: true });
//   for (const r of rows) { const p = sh.addRow(r, { 0: 'error' }); if (p) await p; }  // contrapressão!
//   await sh.end();
//   const blob = await w.finish();
//
// CONTRAPRESSÃO: addRow/addNotice são síncronos e devolvem `null` na maioria
// das chamadas. Quando o buffer interno (bytes ainda não entregues ao
// compressor) passa de ~1 MB devolvem uma Promise que resolve quando drenar.
// O chamador deve fazer:  const p = sheet.addRow(...); if (p) await p;
// (ignorar a Promise funciona, mas o buffer cresce sem limite.)
//
// Índices de coluna em `styles` são 0-based (mesma posição de `values`).

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MAX_ROWS_EXCEL = 1_048_576;
const MAX_COLS_EXCEL = 16_384;
const MAX_CELL_CHARS = 32_767;
const FLUSH_CHARS = 128 * 1024;          // string -> bytes a cada ~128 KB
const BACKPRESSURE_BYTES = 1024 * 1024;  // ~1 MB na fila do compressor
const ZIP32_MAX = 0xFFFFFFFF;

const FILL_COLORS = {
  error: 'FFFCE0E1',
  dexpara: 'FFFFF3CD',
  manual: 'FFE0F0FF',
  info: 'FFDCEBFA',
  ok: 'FFDFF3E5',
  warn: 'FFFFF3CD',
};
const DEFAULT_HEADER_COLOR = 'FFB3261E';
const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

// ───────────────────────── CRC32 (slicing-by-4) ─────────────────────────
const T0 = new Uint32Array(256), T1 = new Uint32Array(256), T2 = new Uint32Array(256), T3 = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  T0[n] = c >>> 0;
}
for (let n = 0; n < 256; n++) {
  T1[n] = ((T0[n] >>> 8) ^ T0[T0[n] & 255]) >>> 0;
  T2[n] = ((T1[n] >>> 8) ^ T0[T1[n] & 255]) >>> 0;
  T3[n] = ((T2[n] >>> 8) ^ T0[T2[n] & 255]) >>> 0;
}
/** Atualiza o CRC "cru" (estado inicial 0xFFFFFFFF; finalize com `^ 0xFFFFFFFF >>> 0`). */
function crcUpdate(crc, buf) {
  let c = crc | 0;
  const n = buf.length, n4 = n - 3;
  let i = 0;
  for (; i < n4; i += 4) {
    c ^= buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24);
    c = T3[c & 255] ^ T2[(c >>> 8) & 255] ^ T1[(c >>> 16) & 255] ^ T0[c >>> 24];
  }
  for (; i < n; i++) c = T0[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return c;
}
export function crc32(bytes) { return (crcUpdate(0xFFFFFFFF, bytes) ^ 0xFFFFFFFF) >>> 0; }

// ───────────────────────── Texto / XML ─────────────────────────
// Caracteres que exigem caminho lento (inválidos em XML 1.0, escapáveis ou surrogates).
const NEEDS_WORK = /[&<>"\r\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF￾￿]/;
const INVALID_XML = /[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ESC_RE = /[&<>"\r]/g;
const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\r': '&#13;' };
const escRepl = (ch) => ESC_MAP[ch];

/** Remove inválidos, corta em 32767 e escapa. Retorna '' se nada sobrar. */
function cleanText(s, limit = MAX_CELL_CHARS) {
  s = s.replace(INVALID_XML, '');
  if (s.length > limit) {
    s = s.slice(0, limit);
    const last = s.charCodeAt(s.length - 1);
    if (last >= 0xD800 && last <= 0xDBFF) s = s.slice(0, -1); // não deixar surrogate partido
  }
  return s.replace(ESC_RE, escRepl);
}
function xmlAttr(s) { return cleanText(String(s), Infinity); }

const colCache = [];
/** Índice 0-based -> letras de coluna (A, B, ..., Z, AA, ...). */
function colLetters(i) {
  let v = colCache[i];
  if (v !== undefined) return v;
  let n = i, s = '';
  do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0);
  colCache[i] = s;
  return s;
}

function normColor(c) {
  if (c == null) return DEFAULT_HEADER_COLOR;
  const s = String(c).replace(/^#/, '').toUpperCase();
  if (/^[0-9A-F]{8}$/.test(s)) return s;
  if (/^[0-9A-F]{6}$/.test(s)) return 'FF' + s;
  throw new Error(`xlsxStreamWriter: headerColor inválida "${c}" (esperado ARGB, ex.: FFB3261E)`);
}

// ───────────────────────── ZIP em fluxo ─────────────────────────
class ZipWriter {
  constructor(useDeflate) {
    this.deflate = useDeflate;
    this.parts = [];          // Uint8Array já comprimidos/prontos (vão para o Blob)
    this.offset = 0;
    this.entries = [];        // metadados para o diretório central
    this._q = [];
    this._queued = 0;
    this._running = false;
    this._err = null;
    this._waiters = [];
    this._cur = null;
    this._enc = new TextEncoder();
    const d = new Date();
    this._dosTime = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1);
    this._dosDate = (Math.max(0, d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  }

  // --- API síncrona (enfileira operações; execução ordenada no pump) ---
  open(name) { this._push({ t: 0, name }); }
  data(bytes) { if (bytes.length) { this._queued += bytes.length; this._push({ t: 1, bytes }); } }
  close() { this._push({ t: 2 }); }
  finishZip() { this._push({ t: 3 }); }
  /** Entrada pequena inteira. */
  addString(name, str) { this.open(name); this.data(this._enc.encode(str)); this.close(); }

  /** null se a fila está abaixo do limite; senão Promise que resolve ao drenar. */
  backpressure(limit = BACKPRESSURE_BYTES) {
    if (this._err) return Promise.reject(this._err);
    if (this._queued <= limit) return null;
    return this._wait(limit);
  }
  /** Promise que resolve quando todas as operações enfileiradas terminaram. */
  idle() {
    if (this._err) return Promise.reject(this._err);
    if (!this._running && this._q.length === 0) return Promise.resolve();
    return this._wait(-1);
  }
  _wait(limit) { return new Promise((res, rej) => { this._waiters.push({ limit, res, rej }); }); }
  _notify() {
    if (!this._waiters.length) return;
    const keep = [];
    for (const w of this._waiters) {
      if (this._err) w.rej(this._err);
      else if (w.limit < 0 ? (!this._running && this._q.length === 0) : this._queued <= w.limit) w.res();
      else keep.push(w);
    }
    this._waiters = keep;
  }
  _push(op) {
    if (this._err) return;
    this._q.push(op);
    if (!this._running) { this._running = true; this._loop(); }
  }
  async _loop() {
    try {
      while (this._q.length) {
        const op = this._q.shift();
        await this._exec(op);
        if (op.t === 1) this._queued -= op.bytes.length;
        this._notify();
      }
    } catch (e) {
      this._err = e;
      this._q.length = 0;
      this._queued = 0;
    }
    this._running = false;
    this._notify();
  }

  // --- execução ---
  _emit(u8) {
    this.parts.push(u8);
    this.offset += u8.length;
    if (this.offset > ZIP32_MAX) {
      throw new Error('xlsxStreamWriter: arquivo passou de 4 GB (ZIP64 não suportado)');
    }
  }
  async _exec(op) {
    switch (op.t) {
      case 0: return this._open(op.name);
      case 1: return this._data(op.bytes);
      case 2: return this._close();
      case 3: return this._finishZip();
    }
  }
  _open(name) {
    const nameBytes = this._enc.encode(name);
    const e = {
      name, nameBytes, crc: 0xFFFFFFFF, usize: 0, csize: 0, offset: this.offset,
      flags: 0x0800 | (this.deflate ? 0x0008 : 0), method: this.deflate ? 8 : 0,
      chunks: null, w: null, readDone: null,
    };
    this._cur = e;
    if (this.deflate) {
      this._emit(this._localHeader(e, 0, 0, 0));
      const cs = new CompressionStream('deflate-raw');
      e.w = cs.writable.getWriter();
      const reader = cs.readable.getReader();
      e.readDone = (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          e.csize += value.length;
          this._emit(value);
        }
      })();
      e.readDone.catch(() => {}); // erro é relançado no await de _close
    } else {
      e.chunks = []; // stored: bufferiza para conhecer tamanhos/CRC antes do header
    }
  }
  async _data(bytes) {
    const e = this._cur;
    e.crc = crcUpdate(e.crc, bytes);
    e.usize += bytes.length;
    if (e.usize > ZIP32_MAX) throw new Error('xlsxStreamWriter: entrada passou de 4 GB sem compressão (ZIP64 não suportado)');
    if (this.deflate) await e.w.write(bytes);
    else e.chunks.push(bytes);
  }
  async _close() {
    const e = this._cur;
    this._cur = null;
    e.crc = (e.crc ^ 0xFFFFFFFF) >>> 0;
    if (this.deflate) {
      await e.w.close();
      await e.readDone;
      const dd = new Uint8Array(16);
      const dv = new DataView(dd.buffer);
      dv.setUint32(0, 0x08074b50, true);
      dv.setUint32(4, e.crc, true);
      dv.setUint32(8, e.csize, true);
      dv.setUint32(12, e.usize, true);
      this._emit(dd);
    } else {
      e.csize = e.usize;
      e.offset = this.offset;
      this._emit(this._localHeader(e, e.crc, e.csize, e.usize));
      for (const c of e.chunks) this._emit(c);
      e.chunks = null;
    }
    this.entries.push(e);
  }
  _localHeader(e, crc, csize, usize) {
    const b = new Uint8Array(30 + e.nameBytes.length);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, e.flags, true);
    dv.setUint16(8, e.method, true);
    dv.setUint16(10, this._dosTime, true);
    dv.setUint16(12, this._dosDate, true);
    dv.setUint32(14, crc, true);
    dv.setUint32(18, csize, true);
    dv.setUint32(22, usize, true);
    dv.setUint16(26, e.nameBytes.length, true);
    dv.setUint16(28, 0, true);
    b.set(e.nameBytes, 30);
    return b;
  }
  _finishZip() {
    const cdStart = this.offset;
    for (const e of this.entries) {
      const b = new Uint8Array(46 + e.nameBytes.length);
      const dv = new DataView(b.buffer);
      dv.setUint32(0, 0x02014b50, true);
      dv.setUint16(4, 20, true);
      dv.setUint16(6, 20, true);
      dv.setUint16(8, e.flags, true);
      dv.setUint16(10, e.method, true);
      dv.setUint16(12, this._dosTime, true);
      dv.setUint16(14, this._dosDate, true);
      dv.setUint32(16, e.crc, true);
      dv.setUint32(20, e.csize, true);
      dv.setUint32(24, e.usize, true);
      dv.setUint16(28, e.nameBytes.length, true);
      dv.setUint32(42, e.offset, true);
      b.set(e.nameBytes, 46);
      this._emit(b);
    }
    const cdSize = this.offset - cdStart;
    const eocd = new Uint8Array(22);
    const dv = new DataView(eocd.buffer);
    dv.setUint32(0, 0x06054b50, true);
    dv.setUint16(8, this.entries.length, true);
    dv.setUint16(10, this.entries.length, true);
    dv.setUint32(12, cdSize, true);
    dv.setUint32(16, cdStart, true);
    this._emit(eocd);
  }
}

// ───────────────────────── Estilos ─────────────────────────
class StyleRegistry {
  constructor() {
    this.fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
    this.fillIdByColor = new Map();
    this.xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
    this.index = new Map(); // chave -> índice cellXf
    this.fonts = [];        // fontes extras (ids a partir de 3)
    this.borders = [];      // bordas extras (ids a partir de 1)
    this.numFmts = [];      // formatos extras (ids a partir de 164)
  }
  _fontId(sp) {
    const x = `<font>${sp.bold ? '<b/>' : ''}${sp.italic ? '<i/>' : ''}<sz val="${sp.size || 11}"/><color rgb="${sp.color || 'FF000000'}"/><name val="Calibri"/><family val="2"/></font>`;
    let i = this.fonts.indexOf(x);
    if (i < 0) { i = this.fonts.length; this.fonts.push(x); }
    return 3 + i;
  }
  _borderId(sp) {
    if (!sp.border) return 0;
    const c = sp.borderColor || 'FFBFC9D4';
    const side = (n, on) => (on ? `<${n} style="thin"><color rgb="${c}"/></${n}>` : `<${n}/>`);
    const all = sp.border === 'all';
    const x = `<border>${side('left', all)}${side('right', all)}${side('top', all || sp.border === 'top')}${side('bottom', all || sp.border === 'bottom')}<diagonal/></border>`;
    let i = this.borders.indexOf(x);
    if (i < 0) { i = this.borders.length; this.borders.push(x); }
    return 1 + i;
  }
  _numFmtId(code) {
    if (!code) return 0;
    if (code === '0') return 1;
    if (code === '0.00') return 2;
    if (code === '#,##0') return 3;
    let i = this.numFmts.indexOf(code);
    if (i < 0) { i = this.numFmts.length; this.numFmts.push(code); }
    return 164 + i;
  }
  /** Estilo livre: {bold,italic,size,color,fill,halign,valign,wrap,numFmt,border:'all'|'bottom'|'top',borderColor,indent} (cores ARGB). */
  custom(spec) {
    const key = 'c:' + JSON.stringify(spec);
    let i = this.index.get(key);
    if (i === undefined) {
      i = this.xfs.length;
      const al = `<alignment${spec.halign ? ` horizontal="${spec.halign}"` : ''} vertical="${spec.valign || 'center'}"${spec.wrap ? ' wrapText="1"' : ''}${spec.indent ? ` indent="${spec.indent}"` : ''}/>`;
      this.xfs.push(`<xf numFmtId="${this._numFmtId(spec.numFmt)}" fontId="${this._fontId(spec)}" fillId="${spec.fill ? this._fillId(spec.fill) : 0}" borderId="${this._borderId(spec)}" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">${al}</xf>`);
      this.index.set(key, i);
    }
    return i;
  }
  _fillId(color) {
    let id = this.fillIdByColor.get(color);
    if (id === undefined) {
      id = this.fills.length;
      this.fills.push(`<fill><patternFill patternType="solid"><fgColor rgb="${color}"/><bgColor indexed="64"/></patternFill></fill>`);
      this.fillIdByColor.set(color, id);
    }
    return id;
  }
  header(color) {
    const key = 'h:' + color;
    let i = this.index.get(key);
    if (i === undefined) {
      i = this.xfs.length;
      this.xfs.push(`<xf numFmtId="0" fontId="1" fillId="${this._fillId(color)}" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf>`);
      this.index.set(key, i);
    }
    return i;
  }
  /** nome -> índice (0 se o nome é desconhecido => sem estilo). */
  fill(name) {
    const color = FILL_COLORS[name];
    if (color === undefined) return 0;
    const key = 'f:' + name;
    let i = this.index.get(key);
    if (i === undefined) {
      i = this.xfs.length;
      this.xfs.push(`<xf numFmtId="0" fontId="0" fillId="${this._fillId(color)}" borderId="0" xfId="0" applyFill="1"/>`);
      this.index.set(key, i);
    }
    return i;
  }
  notice() {
    let i = this.index.get('notice');
    if (i === undefined) {
      i = this.xfs.length;
      this.xfs.push('<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>');
      this.index.set('notice', i);
    }
    return i;
  }
  toXml() {
    const nf = this.numFmts.length ? `<numFmts count="${this.numFmts.length}">${this.numFmts.map((c, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xmlAttr(c)}"/>`).join('')}</numFmts>` : '';
    return XML_DECL +
      `<styleSheet xmlns="${NS_MAIN}">` + nf +
      `<fonts count="${3 + this.fonts.length}">` +
      '<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
      '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font>' +
      '<font><i/><sz val="11"/><color rgb="FF666666"/><name val="Calibri"/><family val="2"/></font>' +
      this.fonts.join('') + '</fonts>' +
      `<fills count="${this.fills.length}">${this.fills.join('')}</fills>` +
      `<borders count="${1 + this.borders.length}"><border><left/><right/><top/><bottom/><diagonal/></border>${this.borders.join('')}</borders>` +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      `<cellXfs count="${this.xfs.length}">${this.xfs.join('')}</cellXfs>` +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      '</styleSheet>';
  }
}

// ───────────────────────── Planilha ─────────────────────────
class Sheet {
  constructor(wr, opts) {
    this._wr = wr;
    this._zip = wr._zip;
    this._baseName = opts.baseName;
    this._columns = opts.columns;
    this._headerStyle = wr._styles.header(opts.headerColor);
    this._autoFilter = opts.autoFilter;
    this._freeze = opts.freezeHeader;
    this._dataBars = opts.dataBars || [];
    this._colorScales = opts.colorScales || [];
    this._grid = opts.gridLines !== false;
    this._buf = '';
    this._ended = false;
    this._part = 0;       // nº de continuações já abertas (0 = planilha original)
    this._rowNo = 0;
    this._merges = [];
    this._physName = null;
    this._enc = new TextEncoder();
  }

  _openPhysical(name) {
    const wr = this._wr;
    wr._sheetSeq++;
    const n = wr._sheetSeq;
    this._physName = name;
    this._rowNo = 0;
    this._merges = [];
    this._zip.open(`xl/worksheets/sheet${n}.xml`);
    this._sheetNo = n;
    const cols = this._columns;
    let s = XML_DECL + `<worksheet xmlns="${NS_MAIN}"><sheetViews><sheetView${this._grid ? '' : ' showGridLines="0"'} workbookViewId="0"${n === 1 ? ' tabSelected="1"' : ''}`;
    s += this._freeze
      ? '><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>'
      : '/></sheetViews>';
    s += '<sheetFormatPr defaultRowHeight="15"/>';
    if (cols.length) {
      s += '<cols>';
      for (let i = 0; i < cols.length; i++) {
        const w = Number.isFinite(cols[i].width) && cols[i].width > 0 ? cols[i].width : 12;
        s += `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`;
      }
      s += '</cols>';
    }
    s += '<sheetData>';
    // linha de cabeçalho
    this._rowNo = 1;
    s += '<row r="1" ht="20" customHeight="1">';
    for (let i = 0; i < cols.length; i++) {
      const h = cols[i].header;
      let t = h == null ? '' : cleanText(String(h));
      if (t) s += `<c r="${colLetters(i)}1" t="inlineStr" s="${this._headerStyle}"><is><t xml:space="preserve">${t}</t></is></c>`;
      else s += `<c r="${colLetters(i)}1" s="${this._headerStyle}"/>`;
    }
    s += '</row>';
    this._buf = s;
    wr._sheetInfos.push(null); // reservado; preenchido em _closePhysical
    this._infoIdx = wr._sheetInfos.length - 1;
  }

  _closePhysical() {
    let s = '</sheetData>';
    const ncol = this._columns.length;
    let ref = null;
    if (this._autoFilter && ncol > 0) {
      ref = `A1:${colLetters(ncol - 1)}${this._rowNo}`;
      s += `<autoFilter ref="${ref}"/>`;
    }
    if (this._merges.length) {
      s += `<mergeCells count="${this._merges.length}">` +
        this._merges.map((m) => `<mergeCell ref="${m}"/>`).join('') + '</mergeCells>';
    }
    let pr = 1;
    const last = this._rowNo;
    if (last >= 2) {
      for (const b of this._dataBars) {
        const L = colLetters(b.col);
        s += `<conditionalFormatting sqref="${L}2:${L}${last}"><cfRule type="dataBar" priority="${pr++}"><dataBar><cfvo type="num" val="${b.min ?? 0}"/><cfvo type="num" val="${b.max ?? 100}"/><color rgb="${b.color || 'FF63BE7B'}"/></dataBar></cfRule></conditionalFormatting>`;
      }
      for (const b of this._colorScales) {
        const L = colLetters(b.col);
        s += `<conditionalFormatting sqref="${L}2:${L}${last}"><cfRule type="colorScale" priority="${pr++}"><colorScale><cfvo type="num" val="${b.min ?? 0}"/><cfvo type="num" val="${b.mid ?? 50}"/><cfvo type="num" val="${b.max ?? 100}"/><color rgb="FFF8696B"/><color rgb="FFFFEB84"/><color rgb="FF63BE7B"/></colorScale></cfRule></conditionalFormatting>`;
      }
    }
    s += '</worksheet>';
    this._buf += s;
    this._flush();
    this._zip.close();
    this._wr._sheetInfos[this._infoIdx] = { name: this._physName, no: this._sheetNo, filterRef: ref };
    this._merges = [];
  }

  _flush() {
    if (this._buf.length) {
      this._zip.data(this._enc.encode(this._buf));
      this._buf = '';
    }
  }

  _rollover() {
    this._closePhysical();
    this._part++;
    this._openPhysical(this._wr._uniqueName(this._baseName, this._part + 1));
  }

  _after() {
    if (this._buf.length >= FLUSH_CHARS) {
      this._flush();
      return this._zip.backpressure();
    }
    return null;
  }

  /**
   * Adiciona uma linha. Retorna null, ou uma Promise quando há contrapressão
   * (o chamador deve fazer: `const p = sheet.addRow(...); if (p) await p;`).
   * @param {Array<string|number|boolean|null|undefined>} values
   * @param {Object<number,string>} [styles] colIndex (0-based) -> 'error'|'dexpara'|'manual'|'info'|'ok'|'warn'
   */
  addRow(values, styles) {
    if (this._ended) throw new Error('xlsxStreamWriter: addRow após sheet.end()');
    if (!Array.isArray(values)) throw new TypeError('xlsxStreamWriter: addRow espera um Array');
    if (this._rowNo >= this._wr._maxRows) this._rollover();
    const r = ++this._rowNo;
    let n = values.length;
    let sidx = null;
    if (styles) {
      sidx = [];
      const styleRegistry = this._wr._styles;
      for (const k of Object.keys(styles)) {
        const ci = +k;
        if (!Number.isInteger(ci) || ci < 0 || ci >= MAX_COLS_EXCEL) continue;
        const sv = styles[k];
        const si = sv && typeof sv === 'object' ? styleRegistry.custom(sv) : styleRegistry.fill(sv);
        if (si) { sidx[ci] = si; if (ci >= n) n = ci + 1; }
      }
    }
    if (n > MAX_COLS_EXCEL) throw new RangeError(`xlsxStreamWriter: linha com ${n} colunas (máx. ${MAX_COLS_EXCEL})`);
    let s = '<row r="' + r + '">';
    for (let i = 0; i < n; i++) {
      const v = values[i];
      const st = sidx !== null ? (sidx[i] || 0) : 0;
      const sa = st ? ' s="' + st + '"' : '';
      if (v == null || v === '') {
        if (st) s += '<c r="' + colLetters(i) + r + '"' + sa + '/>';
        continue;
      }
      const ty = typeof v;
      if (ty === 'string') {
        s += this._str(v, i, r, sa);
      } else if (ty === 'number') {
        if (Number.isFinite(v)) s += '<c r="' + colLetters(i) + r + '"' + sa + '><v>' + v + '</v></c>';
        else s += this._str(String(v), i, r, sa);
      } else if (ty === 'boolean') {
        s += '<c r="' + colLetters(i) + r + '" t="b"' + sa + '><v>' + (v ? 1 : 0) + '</v></c>';
      } else if (v instanceof Date) {
        s += isNaN(v) ? '' : this._str(v.toISOString(), i, r, sa);
      } else {
        s += this._str(String(v), i, r, sa);
      }
    }
    this._buf += s + '</row>';
    return this._after();
  }

  _str(v, i, r, sa) {
    if (v.length > MAX_CELL_CHARS || NEEDS_WORK.test(v)) {
      v = cleanText(v);
      if (v === '') return sa ? '<c r="' + colLetters(i) + r + '"' + sa + '/>' : '';
    }
    return '<c r="' + colLetters(i) + r + '" t="inlineStr"' + sa + '><is><t xml:space="preserve">' + v + '</t></is></c>';
  }

  /** Linha única mesclada (A..colSpan), itálico cinza. Mesmo contrato de contrapressão de addRow. */
  addNotice(text, colSpan = 1) {
    if (this._ended) throw new Error('xlsxStreamWriter: addNotice após sheet.end()');
    if (this._rowNo >= this._wr._maxRows) this._rollover();
    const r = ++this._rowNo;
    const span = Math.max(1, Math.min(MAX_COLS_EXCEL, Math.floor(colSpan) || 1));
    const st = this._wr._styles.notice();
    const t = cleanText(String(text == null ? '' : text));
    this._buf += `<row r="${r}"><c r="A${r}" t="inlineStr" s="${st}"><is><t xml:space="preserve">${t}</t></is></c></row>`;
    if (span > 1) this._merges.push(`A${r}:${colLetters(span - 1)}${r}`);
    return this._after();
  }

  /** Fecha a planilha. Só uma fica aberta por vez. */
  async end() {
    if (this._ended) return;
    this._ended = true;
    this._closePhysical();
    this._wr._current = null;
    await this._zip.idle();
  }
}

// ───────────────────────── Workbook ─────────────────────────
/**
 * @param {{creator?: string, maxRowsPerSheet?: number, compression?: 'auto'|'stored'}} [opts]
 *   `compression: 'stored'` força o fallback sem CompressionStream (útil em testes).
 */
export function createXlsxWriter({ creator = 'Validador de Dados V2', maxRowsPerSheet = 1_000_000, compression = 'auto' } = {}) {
  if (!Number.isInteger(maxRowsPerSheet) || maxRowsPerSheet < 2 || maxRowsPerSheet > MAX_ROWS_EXCEL) {
    throw new RangeError(`xlsxStreamWriter: maxRowsPerSheet deve ser inteiro entre 2 e ${MAX_ROWS_EXCEL}`);
  }
  const useDeflate = compression !== 'stored' && typeof CompressionStream !== 'undefined';

  const wr = {
    _zip: new ZipWriter(useDeflate),
    _styles: new StyleRegistry(),
    _maxRows: maxRowsPerSheet,
    _sheetSeq: 0,
    _sheetInfos: [],
    _names: new Set(),   // minúsculas
    _current: null,
    _finished: false,
    _chartSeq: 0,
    _drawSeq: 0,
    _extraCT: [],
    _uniqueName(base, startN) {
      if (startN === 1 && !this._names.has(base.toLowerCase())) { this._names.add(base.toLowerCase()); return base; }
      for (let n = Math.max(2, startN); ; n++) {
        const suffix = ` (${n})`;
        const cand = base.slice(0, 31 - suffix.length).replace(/\s+$/, '') + suffix;
        if (!this._names.has(cand.toLowerCase())) { this._names.add(cand.toLowerCase()); return cand; }
      }
    },
  };

  function sanitizeName(name) {
    let s = String(name == null ? '' : name).replace(INVALID_XML, '').replace(/[\[\]:*?\/\\]/g, '_').trim();
    s = s.replace(/^'+|'+$/g, '');
    if (s.length > 31) s = s.slice(0, 31);
    const last = s.charCodeAt(s.length - 1);
    if (last >= 0xD800 && last <= 0xDBFF) s = s.slice(0, -1);
    s = s.trim().replace(/^'+|'+$/g, '');
    if (!s) s = 'Planilha';
    if (s.toLowerCase() === 'history') s = 'History_'; // reservado no Excel
    return s;
  }

  async function beginSheet({ name, columns = [], headerColor, autoFilter = false, freezeHeader = false, dataBars = [], colorScales = [], gridLines = true } = {}) {
    if (wr._finished) throw new Error('xlsxStreamWriter: beginSheet após finish()');
    if (wr._current) {
      throw new Error(`xlsxStreamWriter: a planilha "${wr._current._physName}" ainda está aberta; chame await sheet.end() antes de beginSheet()`);
    }
    if (!Array.isArray(columns)) throw new TypeError('xlsxStreamWriter: columns deve ser um Array');
    if (columns.length > MAX_COLS_EXCEL) throw new RangeError(`xlsxStreamWriter: colunas demais (máx. ${MAX_COLS_EXCEL})`);
    const base = sanitizeName(name);
    const sheet = new Sheet(wr, {
      baseName: base,
      columns: columns.map((c) => (typeof c === 'string' ? { header: c } : (c || {}))),
      headerColor: normColor(headerColor),
      autoFilter: !!autoFilter,
      freezeHeader: !!freezeHeader,
      dataBars, colorScales, gridLines,
    });
    sheet._openPhysical(wr._uniqueName(base, 1));
    wr._current = sheet;
    return sheet;
  }

  async function finish() {
    if (wr._finished) throw new Error('xlsxStreamWriter: finish() já foi chamado');
    if (wr._current) {
      throw new Error(`xlsxStreamWriter: a planilha "${wr._current._physName}" ainda está aberta; chame await sheet.end() antes de finish()`);
    }
    if (wr._sheetInfos.length === 0) {
      const s = await beginSheet({ name: 'Planilha1' });
      await s.end();
    }
    wr._finished = true;
    const zip = wr._zip;
    const infos = wr._sheetInfos;
    const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    const cr = xmlAttr(creator);

    zip.addString('docProps/app.xml', XML_DECL +
      '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Microsoft Excel</Application></Properties>');
    zip.addString('docProps/core.xml', XML_DECL +
      '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      `<dc:creator>${cr}</dc:creator><cp:lastModifiedBy>${cr}</cp:lastModifiedBy>` +
      `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>` +
      '</cp:coreProperties>');
    zip.addString('_rels/.rels', XML_DECL +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
      '</Relationships>');
    zip.addString('xl/styles.xml', wr._styles.toXml());

    let wb = XML_DECL + `<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><workbookPr/><bookViews><workbookView activeTab="0"/></bookViews><sheets>`;
    infos.forEach((s, i) => { wb += `<sheet name="${xmlAttr(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`; });
    wb += '</sheets>';
    const dn = infos
      .map((s, i) => s.filterRef && `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">${xmlAttr(`'${s.name.replace(/'/g, "''")}'`)}!${s.filterRef.replace(/([A-Z]+)(\d+)/g, '$$$1$$$2')}</definedName>`)
      .filter(Boolean);
    if (dn.length) wb += `<definedNames>${dn.join('')}</definedNames>`;
    wb += '</workbook>';
    zip.addString('xl/workbook.xml', wb);

    let rels = XML_DECL + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
    infos.forEach((s, i) => {
      rels += `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${s.no}.xml"/>`;
    });
    rels += `<Relationship Id="rId${infos.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
    zip.addString('xl/_rels/workbook.xml.rels', rels);

    let ct = XML_DECL + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>';
    for (const s of infos) ct += `<Override PartName="/xl/worksheets/sheet${s.no}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
    ct += wr._extraCT.join('');
    ct += '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>';
    // [Content_Types].xml vai por último: só aqui se sabe quantas planilhas existem (OPC não exige ordem).
    zip.addString('[Content_Types].xml', ct);
    zip.finishZip();
    await zip.idle();
    const parts = zip.parts;
    zip.parts = [];
    return new Blob(parts, { type: XLSX_MIME });
  }

  // ───────────── Planilha de layout livre (dashboard): células em memória, mesclagem, barras, gráficos nativos ─────────────
  async function beginGridSheet({ name, colWidths = [], tabColor, gridLines = false } = {}) {
    if (wr._finished) throw new Error('xlsxStreamWriter: beginGridSheet após finish()');
    if (wr._current) throw new Error(`xlsxStreamWriter: a planilha "${wr._current._physName}" ainda está aberta`);
    const physName = wr._uniqueName(sanitizeName(name), 1);
    const cells = new Map();      // "r:c" -> {v, st}
    const rowHeights = new Map();
    const merges = [];
    const cfs = [];
    const charts = [];
    let ended = false;
    const g = {
      /** r, c 1-based. style = objeto de estilo livre. */
      set(r, c, v, style) { cells.set(r * 16384 + c, { v, st: style ? wr._styles.custom(style) : 0 }); },
      style(r, c, style) { const k = r * 16384 + c; const o = cells.get(k) || { v: null, st: 0 }; o.st = wr._styles.custom(style); cells.set(k, o); },
      /** Aplica o mesmo estilo a um retângulo (mantém valores). */
      fillRange(r1, c1, r2, c2, style) { for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) g.style(r, c, style); },
      merge(r1, c1, r2, c2) { merges.push(`${colLetters(c1 - 1)}${r1}:${colLetters(c2 - 1)}${r2}`); },
      rowHeight(r, h) { rowHeights.set(r, h); },
      dataBar(r1, c, r2, color, min = 0, max = 100) { const L = colLetters(c - 1); cfs.push(`<cfRule type="dataBar" priority="@P"><dataBar><cfvo type="num" val="${min}"/><cfvo type="num" val="${max}"/><color rgb="${color}"/></dataBar></cfRule>`.replace('@P', '%P%') + `\u0000${L}${r1}:${L}${r2}`); },
      get(r, c) { return cells.get(r * 16384 + c)?.v; },
      /** spec: {type:'bar'|'col', grouping:'clustered'|'stacked'|'percentStacked', title, from:{c,r}, to:{c,r} (0-based, como no Excel), series:[{nameRef?, name?, cat:[r1,c1,r2,c2], val:[r1,c1,r2,c2], color}], legend, labels} */
      chart(spec) { charts.push(spec); },
      async end() {
        if (ended) return;
        ended = true;
        const n = ++wr._sheetSeq;
        const zip = wr._zip;
        const enc = new TextEncoder();
        zip.open(`xl/worksheets/sheet${n}.xml`);
        let x = XML_DECL + `<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">`;
        x += `<sheetPr>${tabColor ? `<tabColor rgb="${tabColor}"/>` : ''}<pageSetUpPr fitToPage="1"/></sheetPr>`;
        x += `<sheetViews><sheetView${gridLines ? '' : ' showGridLines="0"'} workbookViewId="0"${n === 1 ? ' tabSelected="1"' : ''}/></sheetViews><sheetFormatPr defaultRowHeight="15"/>`;
        if (colWidths.length) x += '<cols>' + colWidths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('') + '</cols>';
        x += '<sheetData>';
        const byRow = new Map();
        for (const [k, cell] of cells) { const r = Math.floor(k / 16384); const c = k % 16384; (byRow.get(r) || byRow.set(r, []).get(r)).push([c, cell]); }
        const rows = [...new Set([...byRow.keys(), ...rowHeights.keys()])].sort((a, b) => a - b);
        for (const r of rows) {
          const ht = rowHeights.get(r);
          x += `<row r="${r}"${ht ? ` ht="${ht}" customHeight="1"` : ''}>`;
          for (const [c, cell] of (byRow.get(r) || []).sort((a, b) => a[0] - b[0])) {
            const ref = `${colLetters(c - 1)}${r}`;
            const sa = cell.st ? ` s="${cell.st}"` : '';
            const v = cell.v;
            if (v == null || v === '') x += cell.st ? `<c r="${ref}"${sa}/>` : '';
            else if (typeof v === 'number' && Number.isFinite(v)) x += `<c r="${ref}"${sa}><v>${v}</v></c>`;
            else x += `<c r="${ref}" t="inlineStr"${sa}><is><t xml:space="preserve">${cleanText(String(v))}</t></is></c>`;
          }
          x += '</row>';
        }
        x += '</sheetData>';
        if (merges.length) x += `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`;
        let pr = 1;
        for (const cf of cfs) { const [rule, ref] = cf.split('\u0000'); x += `<conditionalFormatting sqref="${ref}">${rule.replace('%P%', String(pr++))}</conditionalFormatting>`; }
        x += '<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/><pageSetup orientation="portrait" fitToWidth="1" fitToHeight="0"/>';
        if (charts.length) x += '<drawing r:id="rId1"/>';
        x += '</worksheet>';
        zip.data(enc.encode(x));
        zip.close();
        wr._sheetInfos.push({ name: physName, no: n, filterRef: null });

        if (charts.length) {
          const q = (s) => `'${s.replace(/'/g, "''")}'`;
          const ref = (a) => `${q(physName)}!$${colLetters(a[1] - 1)}$${a[0]}:$${colLetters(a[3] - 1)}$${a[2]}`;
          const cellsIn = (a) => { const out = []; for (let r = a[0]; r <= a[2]; r++) for (let c = a[1]; c <= a[3]; c++) out.push(g.get(r, c)); return out; };
          let drawing = XML_DECL + '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="' + NS_REL + '" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">';
          let drels = XML_DECL + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
          charts.forEach((ch, i) => {
            const cn = ++wr._chartSeq;
            drawing += `<xdr:twoCellAnchor><xdr:from><xdr:col>${ch.from.c}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${ch.from.r}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>${ch.to.c}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${ch.to.r}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${i + 2}" name="Grafico ${i + 1}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rId${i + 1}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`;
            drels += `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${cn}.xml"/>`;
            const horizontal = ch.type !== 'col';
            const grouping = ch.grouping || 'clustered';
            const strCache = (vals) => `<c:strCache><c:ptCount val="${vals.length}"/>${vals.map((v, k) => `<c:pt idx="${k}"><c:v>${cleanText(String(v ?? ''))}</c:v></c:pt>`).join('')}</c:strCache>`;
            const numCache = (vals) => `<c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${vals.length}"/>${vals.map((v, k) => `<c:pt idx="${k}"><c:v>${Number(v) || 0}</c:v></c:pt>`).join('')}</c:numCache>`;
            const txt = (sz, color, bold) => `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${sz}" b="${bold ? 1 : 0}"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:defRPr></a:pPr><a:endParaRPr lang="pt-BR"/></a:p></c:txPr>`;
            let sers = '';
            ch.series.forEach((se, k) => {
              const nameXml = se.nameRef ? `<c:tx><c:strRef><c:f>${xmlAttr(ref([se.nameRef[0], se.nameRef[1], se.nameRef[0], se.nameRef[1]]))}</c:f>${strCache([g.get(se.nameRef[0], se.nameRef[1])])}</c:strRef></c:tx>` : `<c:tx><c:v>${cleanText(se.name || '')}</c:v></c:tx>`;
              sers += `<c:ser><c:idx val="${k}"/><c:order val="${k}"/>${nameXml}<c:spPr><a:solidFill><a:srgbClr val="${se.color}"/></a:solidFill></c:spPr><c:invertIfNegative val="0"/>` +
                (ch.labels === false ? '' : `<c:dLbls><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>${txt(900, ch.labelColor || '333333', false)}<c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>`) +
                `<c:cat><c:strRef><c:f>${xmlAttr(ref(se.cat))}</c:f>${strCache(cellsIn(se.cat))}</c:strRef></c:cat><c:val><c:numRef><c:f>${xmlAttr(ref(se.val))}</c:f>${numCache(cellsIn(se.val))}</c:numRef></c:val></c:ser>`;
            });
            const axTxt = txt(900, '555555', false);
            const chartXml = XML_DECL + '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="' + NS_REL + '"><c:roundedCorners val="0"/><c:chart>' +
              (ch.title ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1200" b="1"/></a:pPr><a:r><a:rPr lang="pt-BR" sz="1200" b="1"><a:solidFill><a:srgbClr val="1F2D3A"/></a:solidFill></a:rPr><a:t>${cleanText(ch.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>` : '<c:autoTitleDeleted val="1"/>') +
              `<c:plotArea><c:layout/><c:barChart><c:barDir val="${horizontal ? 'bar' : 'col'}"/><c:grouping val="${grouping}"/><c:varyColors val="0"/>${sers}<c:gapWidth val="${ch.gap ?? 50}"/>${grouping === 'clustered' ? '' : '<c:overlap val="100"/>'}<c:axId val="5001"/><c:axId val="5002"/></c:barChart>` +
              `<c:catAx><c:axId val="5001"/><c:scaling><c:orientation val="${horizontal ? 'maxMin' : 'minMax'}"/></c:scaling><c:delete val="0"/><c:axPos val="${horizontal ? 'l' : 'b'}"/><c:numFmt formatCode="General" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:ln><a:solidFill><a:srgbClr val="BFC9D4"/></a:solidFill></a:ln></c:spPr>${axTxt}<c:crossAx val="5002"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>` +
              `<c:valAx><c:axId val="5002"/><c:scaling><c:orientation val="minMax"/>${grouping === 'percentStacked' ? '<c:max val="1"/><c:min val="0"/>' : '<c:min val="0"/>'}</c:scaling><c:delete val="0"/><c:axPos val="${horizontal ? 't' : 'l'}"/><c:majorGridlines><c:spPr><a:ln><a:solidFill><a:srgbClr val="E3E8EE"/></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="${grouping === 'percentStacked' ? '0%' : '#,##0'}" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:ln><a:noFill/></a:ln></c:spPr>${axTxt}<c:crossAx val="5001"/><c:crosses val="${horizontal ? 'max' : 'autoZero'}"/><c:crossBetween val="between"/></c:valAx>` +
              '<c:spPr><a:noFill/></c:spPr></c:plotArea>' + (ch.legend === false ? '' : `<c:legend><c:legendPos val="b"/><c:overlay val="0"/>${axTxt}</c:legend>`) +
              '<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart><c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln><a:solidFill><a:srgbClr val="D5DCE4"/></a:solidFill></a:ln></c:spPr></c:chartSpace>';
            zip.addString(`xl/charts/chart${cn}.xml`, chartXml);
            wr._extraCT.push(`<Override PartName="/xl/charts/chart${cn}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`);
          });
          drawing += '</xdr:wsDr>';
          drels += '</Relationships>';
          const dn = ++wr._drawSeq;
          zip.addString(`xl/drawings/drawing${dn}.xml`, drawing);
          zip.addString(`xl/drawings/_rels/drawing${dn}.xml.rels`, drels);
          zip.addString(`xl/worksheets/_rels/sheet${n}.xml.rels`, XML_DECL + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${dn}.xml"/></Relationships>`);
          wr._extraCT.push(`<Override PartName="/xl/drawings/drawing${dn}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`);
        }
        await zip.idle();
      },
    };
    return g;
  }

  return { beginSheet, beginGridSheet, finish };

}
