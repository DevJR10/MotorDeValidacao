import assert from 'node:assert';
import { deflateRawSync } from 'node:zlib';
import { listSheets, readXlsxSheet, xlsxColumnIndex } from '../js/importers/xlsxStream.js';

// ---------- construtor de zip mínimo ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(files, { stored = [] } = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content, 'utf8');
    const method = stored.includes(name) ? 0 : 8;
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8); eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return new Blob([Buffer.concat([...locals, cd, eocd])]);
}

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function workbook(sheets, { sst = true } = {}) {
  // sheets: [{ name, xml, file }]
  const files = {
    'xl/workbook.xml': `<?xml version="1.0"?><workbook ${NS}><sheets>${sheets
      .map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
      .map((s, i) => `<Relationship Id="rId${i + 1}" Type="${REL_NS}/worksheet" Target="${s.target}"/>`).join('')}${
      sst ? `<Relationship Id="rId99" Type="${REL_NS}/sharedStrings" Target="sharedStrings.xml"/>` : ''}</Relationships>`,
  };
  for (const s of sheets) files[s.target.startsWith('/') ? s.target.slice(1) : 'xl/' + s.target] = `<?xml version="1.0"?><worksheet ${NS}><sheetData>${s.xml}</sheetData></worksheet>`;
  return files;
}

async function collect(file, opts = {}) {
  const rows = [];
  let hdr = null;
  const res = await readXlsxSheet(file, {
    ...opts,
    onHeaders: (a, b) => { hdr = { all: a, out: b }; opts.onHeaders && opts.onHeaders(a, b); },
    onRow: (v, n) => rows.push([n, v]),
  });
  return { res, rows, hdr };
}

async function expectCode(promise, code) {
  let err;
  try { await promise; } catch (e) { err = e; }
  assert.ok(err, 'esperava erro ' + code);
  assert.strictEqual(err.code, code, `code=${err.code} msg=${err.message}`);
  return err;
}

// ---------- fixture principal ----------
const SST = `<?xml version="1.0"?><sst ${NS} count="9" uniqueCount="9">` +
  '<si><t>ID</t></si>' +                                                       // 0
  '<si><t>Nome</t></si>' +                                                     // 1
  '<si><t>Obs</t></si>' +                                                      // 2
  '<si><r><rPr><b/></rPr><t>Rich </t></r><r><t xml:space="preserve">Text</t></r></si>' + // 3
  '<si><t>A &amp; B &lt;x&gt; &quot;q&quot; &apos;s&apos; &#233; &#x1F600;</t></si>' + // 4
  '<si><t>linha_x000D_fim</t><rPh sb="0" eb="1"><t>FONETICO</t></rPh></si>' + // 5
  '<si><t>  Cidade </t></si>' +                                                // 6
  '<si/>' +                                                                    // 7
  '<si><t>São Paulo</t></si>' +                                                // 8
  '</sst>';

const SHEET1 = [
  '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="E1" t="s"><v>6</v></c></row>',
  '<row r="2"><c r="A2"><v>1000001</v></c><c r="B2" t="s"><v>3</v></c><c r="C2" t="s"><v>4</v></c><c r="E2" t="s"><v>8</v></c></row>',
  '<row r="3"><c r="A3"><v>1.0000000000000001E-3</v></c><c r="B3" t="s"><v>5</v></c><c r="E3" t="inlineStr"><is><t>inline &amp; ok</t></is></c></row>',
  '<row r="4"><c r="A4" t="b"><v>1</v></c><c r="B4" t="b"><v>0</v></c><c r="C4" t="e"><v>#DIV/0!</v></c><c r="E4" t="str"><v>formula</v></c></row>',
  '<row r="5"/>',
  '<row r="6"><c r="B6"/><c r="C6" t="s"><v>7</v></c></row>',
  '<row r="8"><c r="B8" t="inlineStr"><is><r><t>in</t></r><r><t>line</t></r><rPh><t>X</t></rPh></is></c><c r="D8" t="d"><v>2024-01-31T00:00:00.000</v></c><c r="E8"><f>A2+1</f><v>12.50</v></c></row>',
  '<row r="10"><c r="G10"><v>99</v></c></row>',
].join('');

const wb1 = workbook([{ name: 'Dados', target: 'worksheets/sheet1.xml', xml: SHEET1 }]);
wb1['xl/sharedStrings.xml'] = SST;
const FILE1 = buildZip(wb1);

// 1. todas as colunas
{
  const { res, rows, hdr } = await collect(FILE1);
  assert.deepStrictEqual(hdr.all, ['ID', 'Nome', 'Obs', 'Cidade']);
  assert.deepStrictEqual(hdr.out, hdr.all);
  assert.deepStrictEqual(rows, [
    [2, ['1000001', 'Rich Text', 'A & B <x> "q" \'s\' é \u{1F600}', 'São Paulo']],
    [3, ['0.001', 'linha\rfim', '', 'inline & ok']],
    [4, ['TRUE', 'FALSE', '#DIV/0!', 'formula']],
    [8, ['', 'inline', '', '12.5']],
    [10, ['', '', '', '']],   // linha com conteúdo só em coluna sem nome: conta como não vazia
  ]);
  assert.strictEqual(res.rowCount, 5);
  assert.deepStrictEqual(res.headers, ['ID', 'Nome', 'Obs', 'Cidade']);
  console.log('✅ sharedStrings, rich text, rPh ignorado, inlineStr, str, bool, erro, entidades, _x000D_, esparsas');
}

// 2. wantedHeaders: ordem do pedido, coluna inexistente, trim
{
  const { res, rows, hdr } = await collect(FILE1, { wantedHeaders: ['Cidade', 'NaoExiste', 'ID'] });
  assert.deepStrictEqual(hdr.out, ['Cidade', 'ID']);
  assert.deepStrictEqual(hdr.all, ['ID', 'Nome', 'Obs', 'Cidade']);
  assert.deepStrictEqual(rows[0], [2, ['São Paulo', '1000001']]);
  assert.deepStrictEqual(rows[1], [3, ['inline & ok', '0.001']]);
  assert.deepStrictEqual(res.outHeaders, ['Cidade', 'ID']);
  const ci = await collect(FILE1, { wantedHeaders: ['id'] }); // case-sensitive
  assert.deepStrictEqual(ci.hdr.out, []);
  console.log('✅ wantedHeaders (ordem do pedido, inexistente omitida, trim do cabeçalho, case-sensitive)');
}

// 3. modo econômico de sharedStrings (limite forçado) == modo normal
{
  const a = await collect(FILE1, { wantedHeaders: ['Cidade', 'Nome', 'Obs'] });
  const b = await collect(FILE1, { wantedHeaders: ['Cidade', 'Nome', 'Obs'], _sstLimitBytes: 0 });
  assert.deepStrictEqual(b.rows, a.rows);
  assert.deepStrictEqual(b.hdr, a.hdr);
  assert.strictEqual(b.res.rowCount, a.res.rowCount);
  // limite baixo com wantedHeaders=null carrega tudo mesmo assim
  const c = await collect(FILE1, { _sstLimitBytes: 0 });
  assert.strictEqual(c.res.rowCount, 5);
  console.log('✅ modo econômico de sharedStrings idêntico ao modo normal');
}

// 4. cabeçalho em linha > 1, duplicado, coluna sem nome, linhas vazias, método stored
{
  const sheet = [
    '<row r="1"><c r="A1" t="inlineStr"><is><t>   </t></is></c></row>',
    '<row r="2"><c r="A2"/></row>',
    '<row r="4"><c r="A4" t="inlineStr"><is><t> KUNNR </t></is></c><c r="B4" t="inlineStr"><is><t>X</t></is></c><c r="C4"><v>5</v></c><c r="D4" t="inlineStr"><is><t>X</t></is></c><c r="F4" t="inlineStr"><is><t>Z</t></is></c></row>',
    '<row r="5"><c r="A5" t="inlineStr"><is><t>k1</t></is></c><c r="B5" t="inlineStr"><is><t>b1</t></is></c><c r="D5" t="inlineStr"><is><t>d1</t></is></c><c r="F5" t="inlineStr"><is><t>z1</t></is></c></row>',
    '<row r="6"><c r="A6" t="inlineStr"><is><t></t></is></c></row>',
    '<row r="7"><c r="A7" t="inlineStr"><is><t>k3</t></is></c></row>',
  ].join('');
  const wb = workbook([{ name: 'S', target: 'worksheets/sheet1.xml', xml: sheet }], { sst: false });
  const f = buildZip(wb, { stored: ['xl/worksheets/sheet1.xml'] });
  const { res, rows, hdr } = await collect(f);
  assert.deepStrictEqual(hdr.all, ['KUNNR', 'X', '5', 'Z']);
  assert.deepStrictEqual(rows, [[5, ['k1', 'b1', '', 'z1']], [7, ['k3', '', '', '']]]);
  assert.strictEqual(res.rowCount, 2);
  console.log('✅ cabeçalho na linha 4, duplicado (vale o primeiro), linhas vazias puladas, zip stored (método 0)');
}

// 5. múltiplas planilhas, índice e nome, caminho via rels, listSheets
{
  const s1 = '<row r="1"><c r="A1" t="inlineStr"><is><t>A</t></is></c></row><row r="2"><c r="A2"><v>1</v></c></row>';
  const s2 = '<row r="1"><c r="A1" t="inlineStr"><is><t>B</t></is></c></row><row r="2"><c r="A2"><v>2</v></c></row><row r="3"><c r="A3"><v>3</v></c></row>';
  const wb = workbook([
    { name: 'Primeira &amp; Co', target: 'worksheets/sheet7.xml', xml: s1 },
    { name: 'Segunda', target: '/xl/worksheets/outro.xml', xml: s2 },
  ], { sst: false });
  const f = buildZip(wb);
  assert.deepStrictEqual(await listSheets(f), ['Primeira & Co', 'Segunda']);
  const a = await collect(f, { sheet: 0 });
  assert.deepStrictEqual(a.hdr.all, ['A']);
  assert.deepStrictEqual(a.rows, [[2, ['1']]]);
  const b = await collect(f, { sheet: 'Segunda' });
  assert.deepStrictEqual(b.hdr.all, ['B']);
  assert.deepStrictEqual(b.rows, [[2, ['2']], [3, ['3']]]);
  const c = await collect(f, { sheet: 1 });
  assert.deepStrictEqual(c.rows, b.rows);
  const e1 = await expectCode(readXlsxSheet(f, { sheet: 'Nada' }), 'XLSX_NO_SHEET');
  assert.deepStrictEqual(e1.sheets, ['Primeira & Co', 'Segunda']);
  const e2 = await expectCode(readXlsxSheet(f, { sheet: 5 }), 'XLSX_NO_SHEET');
  assert.deepStrictEqual(e2.sheets, ['Primeira & Co', 'Segunda']);
  console.log('✅ múltiplas planilhas (índice, nome, rels relativo/absoluto), listSheets, XLSX_NO_SHEET com err.sheets');
}

// 6. erros de arquivo
{
  await expectCode(readXlsxSheet(new Blob(['isto não é um zip, é texto simples com mais de 22 bytes'])), 'XLSX_NOT_ZIP');
  await expectCode(readXlsxSheet(new Blob([])), 'XLSX_NOT_ZIP');
  const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600)]);
  await expectCode(readXlsxSheet(new Blob([ole])), 'XLSX_LEGACY_OR_ENCRYPTED');
  await expectCode(listSheets(new Blob([ole])), 'XLSX_LEGACY_OR_ENCRYPTED');
  await expectCode(readXlsxSheet(new Blob([Buffer.from('PK\x03\x04truncado')])), 'XLSX_CORRUPT');
  // zip válido porém sem workbook.xml
  await expectCode(readXlsxSheet(buildZip({ 'a.txt': 'oi' })), 'XLSX_CORRUPT');
  // planilha vazia
  const empty = buildZip(workbook([{ name: 'V', target: 'worksheets/sheet1.xml', xml: '<row r="1"/>' }], { sst: false }));
  await expectCode(readXlsxSheet(empty), 'XLSX_EMPTY');
  // compressão não suportada (método 12)
  const raw = Buffer.from(await buildZip(workbook([{ name: 'V', target: 'worksheets/sheet1.xml', xml: '' }], { sst: false })).arrayBuffer());
  const cdIdx = raw.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  raw.writeUInt16LE(12, cdIdx + 10);
  await expectCode(readXlsxSheet(new Blob([raw])), 'XLSX_UNSUPPORTED_COMPRESSION');
  // dados deflate corrompidos
  const bad = Buffer.from(await FILE1.arrayBuffer());
  bad.fill(0xff, 40, 70);
  await expectCode(readXlsxSheet(new Blob([bad])), 'XLSX_CORRUPT');
  console.log('✅ erros: XLSX_NOT_ZIP, XLSX_LEGACY_OR_ENCRYPTED, XLSX_CORRUPT, XLSX_EMPTY, XLSX_UNSUPPORTED_COMPRESSION');
}

// 7. callbacks: onHeaders aborta, signal, progresso
{
  const boom = new Error('parar');
  let rowsSeen = 0;
  await assert.rejects(
    readXlsxSheet(FILE1, { onHeaders: () => { throw boom; }, onRow: () => rowsSeen++ }),
    (e) => e === boom);
  assert.strictEqual(rowsSeen, 0);

  const ac = new AbortController();
  ac.abort();
  await expectCode(readXlsxSheet(FILE1, { signal: ac.signal }), 'ABORTED');
  const ac2 = new AbortController();
  await expectCode(readXlsxSheet(FILE1, { signal: ac2.signal, onRow: () => ac2.abort() }), 'ABORTED');

  const prog = [];
  await readXlsxSheet(FILE1, { onProgress: (f) => prog.push(f) });
  assert.ok(prog.length >= 1 && prog[prog.length - 1] === 1 && prog.every((f) => f >= 0 && f <= 1));
  console.log('✅ onHeaders aborta e propaga, AbortSignal (ABORTED), onProgress termina em 1');
}

// 8. arquivo maior com chunks quebrando tags (sintético, ~30k linhas) e conferência de cada valor
{
  const N = 30000;
  const parts = ['<row r="1"><c r="A1" t="inlineStr"><is><t>K</t></is></c><c r="B1" t="inlineStr"><is><t>V</t></is></c><c r="C1" t="inlineStr"><is><t>W</t></is></c></row>'];
  for (let i = 2; i <= N + 1; i++) {
    parts.push(`<row r="${i}" spans="1:3"><c r="A${i}" s="1"><v>${i * 7}</v></c><c r="B${i}" t="inlineStr"><is><t>valor &amp; ${i} ção</t></is></c>` +
      (i % 3 ? `<c r="C${i}" t="str"><f>A${i}*2</f><v>x${i}</v></c>` : '') + '</row>');
  }
  const f = buildZip(workbook([{ name: 'Big', target: 'worksheets/sheet1.xml', xml: parts.join('') }], { sst: false }));
  let n = 0;
  const r = await readXlsxSheet(f, {
    wantedHeaders: ['W', 'K'],
    onRow: (v, rn) => {
      n++;
      assert.strictEqual(rn, n + 1);
      assert.strictEqual(v[1], String(rn * 7));
      assert.strictEqual(v[0], rn % 3 ? 'x' + rn : '');
    },
  });
  assert.strictEqual(r.rowCount, N);
  console.log('✅ 30k linhas com tags cortadas entre chunks, valores conferidos linha a linha');
}

// 9. xlsxColumnIndex
{
  assert.strictEqual(xlsxColumnIndex('A1'), 0);
  assert.strictEqual(xlsxColumnIndex('Z9'), 25);
  assert.strictEqual(xlsxColumnIndex('AB12'), 27);
  assert.strictEqual(xlsxColumnIndex('XFD1'), 16383);
  console.log('✅ xlsxColumnIndex');
}
