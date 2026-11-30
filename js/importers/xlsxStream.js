// Leitor de XLSX em fluxo (streaming), JavaScript puro, sem dependências.
//
// - Lê o diretório central do ZIP via Blob.slice() (nunca o arquivo inteiro).
// - Descompacta com DecompressionStream('deflate-raw') e faz parse SAX do XML
//   por varredura de chunks (indexOf), sem materializar o XML.
// - Só entrega as colunas pedidas (wantedHeaders); o resto é descartado na hora.
//
// API: listSheets(file), readXlsxSheet(file, opts), xlsxColumnIndex(ref).
// Erros: Error com `code` (XLSX_NOT_ZIP, XLSX_LEGACY_OR_ENCRYPTED, XLSX_CORRUPT,
// XLSX_UNSUPPORTED_COMPRESSION, XLSX_NO_STREAMS, XLSX_NO_SHEET, XLSX_EMPTY,
// XLSX_OUT_OF_MEMORY, ABORTED).

const MAX_COLS = 16384;
const DEFAULT_SST_LIMIT = 64 * 1024 * 1024;

function mkErr(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

function abortedErr() {
  return mkErr('ABORTED', 'Operation aborted');
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortedErr();
}

/** "AB12" -> 27 (0-based). Retorna -1 se não houver letras. */
export function xlsxColumnIndex(ref) {
  let c = 0;
  let i = 0;
  for (; i < ref.length; i++) {
    let ch = ref.charCodeAt(i);
    if (ch >= 97 && ch <= 122) ch -= 32;
    if (ch < 65 || ch > 90) break;
    c = c * 26 + (ch - 64);
  }
  return i === 0 ? -1 : c - 1;
}

// ---------------------------------------------------------------------------
// Texto: entidades XML, escapes _xHHHH_ e cópia "plana" de strings
// ---------------------------------------------------------------------------

// substring() de >= 13 chars vira SlicedString e mantém o chunk inteiro vivo
// (o XML todo, se o consumidor guardar os valores). Forçamos uma cópia pequena.
function flat(x) {
  return x.length < 13 ? x : (x + '\u0000').slice(0, -1);
}

const ENTITY_RE = /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g;
const ESC_RE = /_x([0-9a-fA-F]{4})_/g;

function entityRepl(m, g) {
  switch (g) {
    case 'amp': return '&';
    case 'lt': return '<';
    case 'gt': return '>';
    case 'quot': return '"';
    case 'apos': return "'";
  }
  const cp = g.charCodeAt(1) === 120 || g.charCodeAt(1) === 88
    ? parseInt(g.slice(2), 16)
    : parseInt(g.slice(1), 10);
  if (!(cp >= 0 && cp <= 0x10ffff)) return m;
  return String.fromCodePoint(cp);
}

function decodeText(x) {
  if (x.indexOf('&') >= 0) x = x.replace(ENTITY_RE, entityRepl);
  if (x.indexOf('_x') >= 0) {
    x = x.replace(ESC_RE, (m, h) => String.fromCharCode(parseInt(h, 16)));
  }
  return flat(x);
}

// ---------------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------------

function blobStream(blob) {
  if (typeof blob.stream === 'function') return blob.stream();
  return new Response(blob).body;
}

async function readBuf(file, start, end) {
  return new DataView(await file.slice(start, end).arrayBuffer());
}

const u8dec = new TextDecoder('utf-8');

async function openZip(file) {
  const size = file.size;
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if (head.length >= 4 && head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0) {
    throw mkErr('XLSX_LEGACY_OR_ENCRYPTED',
      'File is an OLE2 compound document (legacy .xls or password-protected workbook), not an OOXML zip');
  }
  if (head.length < 4 || head[0] !== 0x50 || head[1] !== 0x4b) {
    throw mkErr('XLSX_NOT_ZIP', 'File does not start with a ZIP signature (not an .xlsx)');
  }
  const tailLen = Math.min(size, 22 + 65535);
  const tail = await readBuf(file, size - tailLen, size);
  let eocd = -1;
  for (let p = tail.byteLength - 22; p >= 0; p--) {
    if (tail.getUint32(p, true) === 0x06054b50) {
      const cl = tail.getUint16(p + 20, true);
      if (p + 22 + cl <= tail.byteLength) { eocd = p; break; }
    }
  }
  if (eocd < 0) throw mkErr('XLSX_CORRUPT', 'ZIP end of central directory record not found');
  let total = tail.getUint16(eocd + 10, true);
  let cdSize = tail.getUint32(eocd + 12, true);
  let cdOff = tail.getUint32(eocd + 16, true);
  if (total === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
    if (eocd < 20 || tail.getUint32(eocd - 20, true) !== 0x07064b50) {
      throw mkErr('XLSX_CORRUPT', 'ZIP64 locator not found');
    }
    const z64 = Number(tail.getBigUint64(eocd - 20 + 8, true));
    const z = await readBuf(file, z64, z64 + 56);
    if (z.byteLength < 56 || z.getUint32(0, true) !== 0x06064b50) {
      throw mkErr('XLSX_CORRUPT', 'ZIP64 end of central directory record invalid');
    }
    total = Number(z.getBigUint64(32, true));
    cdSize = Number(z.getBigUint64(40, true));
    cdOff = Number(z.getBigUint64(48, true));
  }
  if (cdOff + cdSize > size) throw mkErr('XLSX_CORRUPT', 'ZIP central directory out of bounds');
  const cd = await readBuf(file, cdOff, cdOff + cdSize);
  const entries = new Map();
  const lower = new Map();
  let p = 0;
  for (let k = 0; k < total && p + 46 <= cd.byteLength; k++) {
    if (cd.getUint32(p, true) !== 0x02014b50) throw mkErr('XLSX_CORRUPT', 'ZIP central directory entry invalid');
    const flags = cd.getUint16(p + 8, true);
    const method = cd.getUint16(p + 10, true);
    let comp = cd.getUint32(p + 20, true);
    let uncomp = cd.getUint32(p + 24, true);
    const nameLen = cd.getUint16(p + 28, true);
    const extraLen = cd.getUint16(p + 30, true);
    const commentLen = cd.getUint16(p + 32, true);
    let offset = cd.getUint32(p + 42, true);
    const name = u8dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen));
    if (comp === 0xffffffff || uncomp === 0xffffffff || offset === 0xffffffff) {
      let q = p + 46 + nameLen;
      const qEnd = q + extraLen;
      while (q + 4 <= qEnd) {
        const id = cd.getUint16(q, true);
        const sz = cd.getUint16(q + 2, true);
        if (id === 1) {
          let r = q + 4;
          if (uncomp === 0xffffffff) { uncomp = Number(cd.getBigUint64(r, true)); r += 8; }
          if (comp === 0xffffffff) { comp = Number(cd.getBigUint64(r, true)); r += 8; }
          if (offset === 0xffffffff) { offset = Number(cd.getBigUint64(r, true)); r += 8; }
          break;
        }
        q += 4 + sz;
      }
    }
    const e = { name, flags, method, comp, size: uncomp, offset, _start: -1 };
    entries.set(name, e);
    lower.set(name.toLowerCase(), e);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return {
    get(name) { return entries.get(name) || lower.get(name.toLowerCase()) || null; },
  };
}

async function entryRange(file, e) {
  if (e._start >= 0) return e._start;
  if (e.flags & 1) {
    throw mkErr('XLSX_LEGACY_OR_ENCRYPTED', `ZIP entry "${e.name}" is encrypted`);
  }
  if (e.method !== 0 && e.method !== 8) {
    throw mkErr('XLSX_UNSUPPORTED_COMPRESSION', `ZIP entry "${e.name}" uses unsupported compression method ${e.method}`);
  }
  const h = await readBuf(file, e.offset, e.offset + 30);
  if (h.byteLength < 30 || h.getUint32(0, true) !== 0x04034b50) {
    throw mkErr('XLSX_CORRUPT', `ZIP local header invalid for "${e.name}"`);
  }
  const start = e.offset + 30 + h.getUint16(26, true) + h.getUint16(28, true);
  if (start + e.comp > file.size) throw mkErr('XLSX_CORRUPT', `ZIP entry "${e.name}" data out of bounds`);
  e._start = start;
  return start;
}

function isOwnErr(e) {
  return !!e && typeof e.code === 'string' && (e.code === 'ABORTED' || e.code.startsWith('XLSX_'));
}

function mapStreamError(e) {
  if (isOwnErr(e)) return e;
  if (e instanceof RangeError) return mkErr('XLSX_OUT_OF_MEMORY', 'Out of memory while reading: ' + e.message, { cause: e });
  return mkErr('XLSX_CORRUPT', 'Failed to inflate ZIP entry: ' + (e && e.message), { cause: e });
}

/** Gera Uint8Array descompactados. ctl: { signal, onBytes(n) } */
async function* entryChunks(file, e, ctl) {
  const start = await entryRange(file, e);
  if (e.method === 8 && typeof DecompressionStream === 'undefined') {
    throw mkErr('XLSX_NO_STREAMS', 'DecompressionStream is not available in this environment');
  }
  throwIfAborted(ctl && ctl.signal);
  const srcReader = blobStream(file.slice(start, start + e.comp)).getReader();
  const onBytes = ctl && ctl.onBytes;
  let stream;
  if (e.method === 8) {
    const counted = new ReadableStream({
      async pull(c) {
        const r = await srcReader.read();
        if (r.done) c.close();
        else { if (onBytes) onBytes(r.value.byteLength); c.enqueue(r.value); }
      },
      cancel(reason) { return srcReader.cancel(reason); },
    });
    stream = counted.pipeThrough(new DecompressionStream('deflate-raw'));
  } else {
    stream = new ReadableStream({
      async pull(c) {
        const r = await srcReader.read();
        if (r.done) c.close();
        else { if (onBytes) onBytes(r.value.byteLength); c.enqueue(r.value); }
      },
      cancel(reason) { return srcReader.cancel(reason); },
    });
  }
  const reader = stream.getReader();
  try {
    for (;;) {
      throwIfAborted(ctl && ctl.signal);
      let r;
      try { r = await reader.read(); } catch (err) { throw mapStreamError(err); }
      if (r.done) break;
      yield r.value;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Alimenta feed(text) com os chunks decodificados; feed devolve true para parar. */
async function pump(file, e, ctl, feed) {
  const dec = new TextDecoder('utf-8');
  for await (const chunk of entryChunks(file, e, ctl)) {
    if (feed(dec.decode(chunk, { stream: true }))) break;
  }
}

async function readEntryText(file, e, ctl) {
  let out = '';
  await pump(file, e, ctl, (t) => { out += t; return false; });
  return out;
}

// ---------------------------------------------------------------------------
// workbook.xml + rels
// ---------------------------------------------------------------------------

const ATTR_RE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function parseAttrs(tag) {
  const o = {};
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(tag))) o[m[1]] = m[2] !== undefined ? m[2] : m[3];
  return o;
}

function resolveTarget(base, target) {
  let t = target;
  if (t.charCodeAt(0) === 47) t = t.slice(1);
  else t = base + t;
  const parts = [];
  for (const seg of t.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.' && seg !== '') parts.push(seg);
  }
  return parts.join('/');
}

async function loadWorkbook(file, zip, ctl) {
  const wbE = zip.get('xl/workbook.xml');
  if (!wbE) throw mkErr('XLSX_CORRUPT', 'xl/workbook.xml not found (not an OOXML spreadsheet)');
  const wbXml = await readEntryText(file, wbE, ctl);
  const relsE = zip.get('xl/_rels/workbook.xml.rels');
  const rels = new Map();
  let sstPath = null;
  if (relsE) {
    const relsXml = await readEntryText(file, relsE, ctl);
    const re = /<Relationship\b[^>]*>/g;
    let m;
    while ((m = re.exec(relsXml))) {
      const a = parseAttrs(m[0]);
      if (a.Id && a.Target) {
        const path = resolveTarget('xl/', a.Target);
        rels.set(a.Id, path);
        if (a.Type && /\/sharedStrings$/.test(a.Type)) sstPath = path;
      }
    }
  }
  const sheets = [];
  const re = /<sheet\b[^>]*>/g;
  let m;
  while ((m = re.exec(wbXml))) {
    const a = parseAttrs(m[0]);
    if (a.name === undefined) continue;
    const rid = a['r:id'] || a.id;
    let path = rid ? rels.get(rid) : null;
    if (!path) path = `xl/worksheets/sheet${sheets.length + 1}.xml`;
    sheets.push({ name: decodeText(a.name), path });
  }
  if (!sstPath && zip.get('xl/sharedStrings.xml')) sstPath = 'xl/sharedStrings.xml';
  return { sheets, sstPath };
}

export async function listSheets(file) {
  try {
    const zip = await openZip(file);
    const wb = await loadWorkbook(file, zip, null);
    return wb.sheets.map((s) => s.name);
  } catch (e) {
    throw normalizeError(e);
  }
}

// ---------------------------------------------------------------------------
// sharedStrings
// ---------------------------------------------------------------------------

// Concatena <t> de um trecho [a,b), ignorando <rPh>. Varredura sequencial (linear).
function extractT(s, a, b) {
  let out = '';
  let p = a;
  while (p < b) {
    const lt = s.indexOf('<', p);
    if (lt < 0 || lt >= b) break;
    const c1 = s.charCodeAt(lt + 1);
    if (c1 === 116) { // t
      const c2 = s.charCodeAt(lt + 2);
      if (c2 === 62 || c2 === 32 || c2 === 47) {
        const gt = s.indexOf('>', lt + 2);
        if (gt < 0) break;
        if (s.charCodeAt(gt - 1) === 47) { p = gt + 1; continue; }
        let te = s.indexOf('<', gt + 1);
        if (te < 0 || te > b) te = b;
        out += s.substring(gt + 1, te);
        p = te;
        continue;
      }
    } else if (c1 === 114 && s.charCodeAt(lt + 2) === 80 && s.charCodeAt(lt + 3) === 104) { // <rPh
      const e = s.indexOf('</rPh>', lt);
      if (e < 0 || e >= b) break;
      p = e + 6;
      continue;
    }
    p = lt + 1;
  }
  return out;
}

/**
 * Scanner de sharedStrings. store(idx, str) é chamado para índices aceitos por
 * filter (ou todos se filter = null). stopAfter: índice a partir do qual para.
 */
function createSstScanner(filter, store, stopAfter) {
  let carry = '';
  let idx = 0;
  return function feed(text) {
    const s = carry === '' ? text : carry + text;
    carry = '';
    const n = s.length;
    let i = 0;
    for (;;) {
      const lt = s.indexOf('<', i);
      if (lt < 0) return false;
      if (lt + 4 >= n) { carry = s.substring(lt); return false; }
      if (s.charCodeAt(lt + 1) === 115 && s.charCodeAt(lt + 2) === 105) {
        const c3 = s.charCodeAt(lt + 3);
        if (c3 === 62 || c3 === 32 || c3 === 47) {
          const gt = s.indexOf('>', lt + 3);
          if (gt < 0) { carry = s.substring(lt); return false; }
          let value = '';
          let end;
          if (s.charCodeAt(gt - 1) === 47) {
            end = gt + 1;
          } else {
            const ce = s.indexOf('</si>', gt + 1);
            if (ce < 0) { carry = s.substring(lt); return false; }
            if (filter === null || filter(idx)) value = decodeText(extractT(s, gt + 1, ce));
            end = ce + 5;
          }
          if (filter === null || filter(idx)) store(idx, value);
          idx++;
          i = end;
          if (idx > stopAfter) return true;
          continue;
        }
      }
      i = lt + 1;
    }
  };
}

async function loadSstArray(file, e, ctl) {
  const arr = [];
  await pump(file, e, ctl, createSstScanner(null, (i, v) => { arr.push(v); }, Infinity));
  return arr;
}

async function loadSstMap(file, e, ctl, filter, stopAfter) {
  const map = new Map();
  await pump(file, e, ctl, createSstScanner(filter, (i, v) => { map.set(i, v); }, stopAfter));
  return map;
}

// ---------------------------------------------------------------------------
// Scanner da planilha
// ---------------------------------------------------------------------------

const T_N = 0, T_S = 1, T_STR = 2, T_INL = 3, T_B = 4, T_E = 5, T_D = 6;

// Início do texto de <v> dentro de [a,b), pulando <f>; -1 se não houver.
function findV(s, a, b) {
  let p = a;
  for (;;) {
    const lt = s.indexOf('<', p);
    if (lt < 0 || lt >= b) return -1;
    const c1 = s.charCodeAt(lt + 1);
    if (c1 === 118) { // v
      const c2 = s.charCodeAt(lt + 2);
      if (c2 === 62) return lt + 3;
      if (c2 === 47) return -1;
      if (c2 === 32) {
        const gt = s.indexOf('>', lt);
        if (gt < 0 || s.charCodeAt(gt - 1) === 47) return -1;
        return gt + 1;
      }
    } else if (c1 === 102) { // f
      const gt = s.indexOf('>', lt);
      if (gt < 0 || gt >= b) return -1;
      if (s.charCodeAt(gt - 1) === 47) { p = gt + 1; continue; }
      const e = s.indexOf('</f>', gt);
      if (e < 0 || e >= b) return -1;
      p = e + 4;
      continue;
    }
    p = lt + 1;
  }
}

// Texto da célula (exceto t="s").
function cellText(s, type, a, b) {
  if (type === T_INL) return decodeText(extractT(s, a, b));
  const vs = findV(s, a, b);
  if (vs < 0) return '';
  let ve = s.indexOf('<', vs);
  if (ve < 0 || ve > b) ve = b;
  if (ve === vs) return '';
  const raw = s.substring(vs, ve);
  if (type === T_N) {
    const x = Number(raw);
    return Number.isFinite(x) ? String(x) : decodeText(raw);
  }
  if (type === T_B) return raw === '1' || raw === 'true' ? 'TRUE' : 'FALSE';
  return decodeText(raw);
}

function sharedIndex(s, a, b) {
  const vs = findV(s, a, b);
  if (vs < 0) return -1;
  let n = 0;
  let k = vs;
  let ch = s.charCodeAt(k);
  if (!(ch >= 48 && ch <= 57)) return -1;
  while (ch >= 48 && ch <= 57) { n = n * 10 + (ch - 48); ch = s.charCodeAt(++k); }
  return n;
}

function cellHasContent(s, type, a, b) {
  if (type === T_INL) return extractT(s, a, b) !== '';
  const vs = findV(s, a, b);
  return vs >= 0 && s.charCodeAt(vs) !== 60;
}

/**
 * cfg.mode: 'header' | 'mark' | 'emit'
 *  header: coleta a primeira linha com conteúdo e para (cfg.sst opcional).
 *  mark:   marca em cfg.bits os índices de sharedStrings das colunas em colMap.
 *  emit:   chama onRow(values, rowNumber).
 */
function createSheetScanner(cfg) {
  const mode = cfg.mode;
  const isHeader = mode === 'header';
  const isMark = mode === 'mark';
  const isEmit = mode === 'emit';
  const colMap = cfg.colMap;
  const headerRow = cfg.headerRow || 0;
  const sstArr = cfg.sstArr || null;
  const sstMap = cfg.sstMap || null;
  const outN = cfg.outN || 0;
  const onRow = cfg.onRow;
  const bitsRef = cfg.bitsRef;

  let carry = '';
  let rowNum = 0;
  let rowOK = false;
  let hasContent = false;
  let vals = null;
  let nextCol = 0;
  const st = { rowCount: 0, stopped: false, hdr: null };

  // header
  let hCols = [], hVals = [], hIdx = [], hContent = false;

  function handleCell(s, col, type, a, b) {
    if (isHeader) {
      if (col >= MAX_COLS) return;
      if (type === T_S) {
        const idx = sharedIndex(s, a, b);
        if (idx < 0) return;
        if (sstArr) {
          const v = sstArr[idx];
          if (v === undefined) return;
          hCols.push(col); hVals.push(v); hIdx.push(-1);
          if (v.trim() !== '') hContent = true;
        } else {
          hCols.push(col); hVals.push(null); hIdx.push(idx);
          hContent = true;
        }
      } else {
        const v = cellText(s, type, a, b);
        if (v === '') return;
        hCols.push(col); hVals.push(v); hIdx.push(-1);
        if (v.trim() !== '') hContent = true;
      }
      return;
    }
    const o = col < MAX_COLS ? colMap[col] : -1;
    if (isMark) {
      if (o >= 0 && type === T_S) {
        const idx = sharedIndex(s, a, b);
        if (idx >= 0) {
          let bits = bitsRef.bits;
          if (idx >= bits.length) {
            const nb = new Uint8Array(Math.max(idx + 1, bits.length * 2));
            nb.set(bits);
            bitsRef.bits = bits = nb;
          }
          bits[idx] = 1;
        }
      }
      return;
    }
    // emit
    if (o >= 0) {
      let v;
      if (type === T_S) {
        const idx = sharedIndex(s, a, b);
        v = idx < 0 ? '' : (sstArr !== null ? sstArr[idx] : (sstMap !== null ? sstMap.get(idx) : ''));
        if (v === undefined) v = '';
      } else {
        v = cellText(s, type, a, b);
      }
      if (v !== '') { vals[o] = v; hasContent = true; }
    } else if (!hasContent) {
      if (type === T_S) {
        const vs = findV(s, a, b);
        if (vs >= 0 && s.charCodeAt(vs) !== 60) hasContent = true;
      } else if (cellHasContent(s, type, a, b)) hasContent = true;
    }
  }

  function endRow() {
    if (isHeader) {
      if (hContent) {
        st.hdr = { row: rowNum, cols: hCols, vals: hVals, idxs: hIdx };
        st.stopped = true;
      } else { hCols = []; hVals = []; hIdx = []; }
    } else if (isEmit && rowOK && hasContent) {
      st.rowCount++;
      onRow(vals, rowNum);
    }
    vals = null;
    rowOK = false;
  }

  function feed(text) {
    const s = carry === '' ? text : carry + text;
    carry = '';
    const n = s.length;
    let i = 0;
    for (;;) {
      const lt = s.indexOf('<', i);
      if (lt < 0) return false;
      if (n - lt < 6) { carry = s.substring(lt); return false; }
      const c1 = s.charCodeAt(lt + 1);
      if (c1 === 99) { // <c
        const c2 = s.charCodeAt(lt + 2);
        if (c2 !== 32 && c2 !== 62 && c2 !== 47 && c2 !== 10 && c2 !== 9 && c2 !== 13) { i = lt + 2; continue; }
        const gt = s.indexOf('>', lt + 2);
        if (gt < 0) { carry = s.substring(lt); return false; }
        const selfClosing = s.charCodeAt(gt - 1) === 47;
        let ce = -1;
        if (!selfClosing) {
          ce = s.indexOf('</c>', gt + 1);
          if (ce < 0) { carry = s.substring(lt); return false; }
        }
        // atributos r e t
        let col = -1;
        let type = T_N;
        const e = selfClosing ? gt - 1 : gt;
        for (let j = lt + 2; j < e; j++) {
          if (s.charCodeAt(j) !== 32) continue;
          if (s.charCodeAt(j + 2) !== 61) continue;
          const a = s.charCodeAt(j + 1);
          const vs = j + 4;
          if (a === 114) { // r
            let k = vs;
            let c = 0;
            let ch = s.charCodeAt(k);
            while ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) {
              c = c * 26 + ((ch & 31));
              ch = s.charCodeAt(++k);
            }
            col = c - 1;
            j = k;
          } else if (a === 116) { // t
            const t0 = s.charCodeAt(vs);
            if (t0 === 115) type = s.charCodeAt(vs + 1) === 116 ? T_STR : T_S;
            else if (t0 === 105) type = T_INL;
            else if (t0 === 98) type = T_B;
            else if (t0 === 101) type = T_E;
            else if (t0 === 100) type = T_D;
            else type = T_N;
            j = vs;
          }
        }
        if (col < 0) col = nextCol;
        nextCol = col + 1;
        i = selfClosing ? gt + 1 : ce + 4;
        if (!selfClosing && (rowOK || isHeader)) handleCell(s, col, type, gt + 1, ce);
        if (st.stopped) return true;
        continue;
      }
      if (c1 === 114 && s.charCodeAt(lt + 2) === 111 && s.charCodeAt(lt + 3) === 119) { // <row
        const c4 = s.charCodeAt(lt + 4);
        if (c4 === 32 || c4 === 62 || c4 === 47 || c4 === 10 || c4 === 9 || c4 === 13) {
          const gt = s.indexOf('>', lt + 4);
          if (gt < 0) { carry = s.substring(lt); return false; }
          let num = rowNum + 1;
          for (let j = lt + 4; j < gt; j++) {
            if (s.charCodeAt(j) === 32 && s.charCodeAt(j + 1) === 114 && s.charCodeAt(j + 2) === 61) {
              let k = j + 4;
              let v = 0;
              let ch = s.charCodeAt(k);
              if (ch >= 48 && ch <= 57) {
                while (ch >= 48 && ch <= 57) { v = v * 10 + (ch - 48); ch = s.charCodeAt(++k); }
                num = v;
              }
              break;
            }
          }
          rowNum = num;
          nextCol = 0;
          hasContent = false;
          i = gt + 1;
          if (s.charCodeAt(gt - 1) === 47) { rowOK = false; vals = null; continue; } // <row/> vazio
          rowOK = isHeader || rowNum > headerRow;
          vals = isEmit && rowOK ? new Array(outN).fill('') : null;
          continue;
        }
      } else if (c1 === 47 && s.charCodeAt(lt + 2) === 114 && s.charCodeAt(lt + 3) === 111 && s.charCodeAt(lt + 4) === 119) { // </row
        i = lt + 5;
        endRow();
        if (st.stopped) return true;
        continue;
      }
      i = lt + 1;
    }
  }
  feed.state = st;
  return feed;
}

// ---------------------------------------------------------------------------
// readXlsxSheet
// ---------------------------------------------------------------------------

function normalizeError(e) {
  if (isOwnErr(e)) return e;
  if (e instanceof RangeError) {
    return mkErr('XLSX_OUT_OF_MEMORY', 'Out of memory while reading workbook: ' + e.message, { cause: e });
  }
  return e;
}

export async function readXlsxSheet(file, opts = {}) {
  try {
    return await readImpl(file, opts);
  } catch (e) {
    throw normalizeError(e);
  }
}

async function readImpl(file, opts) {
  const { sheet = 0, wantedHeaders = null, onHeaders, onRow, onProgress, signal } = opts;
  const sstLimit = typeof opts._sstLimitBytes === 'number' ? opts._sstLimitBytes : DEFAULT_SST_LIMIT;
  throwIfAborted(signal);

  const zip = await openZip(file);
  const wb = await loadWorkbook(file, zip, { signal });
  const names = wb.sheets.map((x) => x.name);
  let sel = null;
  if (typeof sheet === 'number') sel = wb.sheets[sheet] || null;
  else sel = wb.sheets.find((x) => x.name === sheet) || null;
  if (!sel) {
    throw mkErr('XLSX_NO_SHEET', `Sheet ${JSON.stringify(sheet)} not found; available: ${JSON.stringify(names)}`, { sheets: names });
  }
  const sheetE = zip.get(sel.path);
  if (!sheetE) throw mkErr('XLSX_CORRUPT', `Worksheet part "${sel.path}" not found in zip`);
  const sstE = wb.sstPath ? zip.get(wb.sstPath) : null;
  const econ = !!(sstE && wantedHeaders && sstE.size > sstLimit);

  // progresso (bytes compactados consumidos nas passadas "contadas")
  const totalComp = (econ ? 2 * sheetE.comp : sheetE.comp) + (sstE ? sstE.comp : 0) || 1;
  let done = 0;
  let lastReport = 0;
  const countBytes = (nb) => {
    done += nb;
    if (onProgress) {
      const now = Date.now();
      if (now - lastReport >= 100) {
        lastReport = now;
        onProgress(Math.min(1, done / totalComp));
      }
    }
  };
  const ctlCounted = { signal, onBytes: countBytes };
  const ctlQuiet = { signal, onBytes: null };

  // 1) sharedStrings completo (modo normal)
  let sstArr = null;
  let sstMap = null;
  if (sstE && !econ) sstArr = await loadSstArray(file, sstE, ctlCounted);

  // 2) cabeçalho
  const hscan = createSheetScanner({ mode: 'header', sstArr });
  await pump(file, sheetE, ctlQuiet, hscan);
  const hdr = hscan.state.hdr;
  if (!hdr) throw mkErr('XLSX_EMPTY', 'Worksheet has no header row (no non-empty cells)');
  if (econ) {
    const need = new Set();
    let maxIdx = -1;
    for (const ix of hdr.idxs) if (ix >= 0) { need.add(ix); if (ix > maxIdx) maxIdx = ix; }
    const m = need.size ? await loadSstMap(file, sstE, ctlQuiet, (i) => need.has(i), maxIdx) : new Map();
    for (let k = 0; k < hdr.cols.length; k++) {
      if (hdr.idxs[k] >= 0) hdr.vals[k] = m.get(hdr.idxs[k]) || '';
    }
  }

  const nameToCol = new Map();
  const headers = [];
  const colMap = new Int32Array(MAX_COLS).fill(-1);
  for (let k = 0; k < hdr.cols.length; k++) {
    const nm = (hdr.vals[k] || '').trim();
    if (nm === '' || nameToCol.has(nm)) continue;
    nameToCol.set(nm, hdr.cols[k]);
    headers.push(nm);
  }
  // headers na ordem das colunas
  headers.sort((x, y) => nameToCol.get(x) - nameToCol.get(y));
  let outHeaders;
  if (wantedHeaders) {
    outHeaders = [];
    const seen = new Set();
    for (const w of wantedHeaders) {
      const t = String(w).trim();
      if (nameToCol.has(t) && !seen.has(t)) { seen.add(t); outHeaders.push(t); }
    }
  } else {
    outHeaders = headers.slice();
  }
  outHeaders.forEach((nm, k) => { colMap[nameToCol.get(nm)] = k; });

  if (onHeaders) {
    const r = onHeaders(headers.slice(), outHeaders.slice());
    if (r && typeof r.then === 'function') await r;
  }
  throwIfAborted(signal);

  // 3) modo econômico: marca índices usados e carrega só esses
  if (econ) {
    const bitsRef = { bits: new Uint8Array(1 << 16) };
    const mscan = createSheetScanner({ mode: 'mark', colMap, headerRow: hdr.row, bitsRef });
    await pump(file, sheetE, ctlCounted, mscan);
    const bits = bitsRef.bits;
    sstMap = await loadSstMap(file, sstE, ctlCounted, (i) => i < bits.length && bits[i] === 1, Infinity);
  }

  // 4) passada final
  const escan = createSheetScanner({
    mode: 'emit', colMap, headerRow: hdr.row, sstArr, sstMap,
    outN: outHeaders.length, onRow: onRow || (() => {}),
  });
  await pump(file, sheetE, ctlCounted, escan);
  if (onProgress) onProgress(1);
  return { headers, outHeaders, rowCount: escan.state.rowCount };
}
