import assert from 'node:assert';
import { inflateRawSync } from 'node:zlib';
import { createXlsxWriter, crc32 } from '../js/exporters/xlsxStreamWriter.js';

// ── mini-leitor de zip (diretório central; sem dependências) ──
function readZip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  assert.ok(e >= 0, 'EOCD não encontrado');
  const count = buf.readUInt16LE(e + 10);
  let p = buf.readUInt32LE(e + 16);
  const files = {};
  const order = [];
  for (let i = 0; i < count; i++) {
    assert.strictEqual(buf.readUInt32LE(p), 0x02014b50);
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    p += 46 + nl + xl + cl;
    assert.strictEqual(buf.readUInt32LE(off), 0x04034b50, 'local header de ' + name);
    const lnl = buf.readUInt16LE(off + 26), lxl = buf.readUInt16LE(off + 28);
    const dataStart = off + 30 + lnl + lxl;
    const raw = buf.subarray(dataStart, dataStart + csize);
    if (flags & 8) { // data descriptor logo após os dados
      assert.strictEqual(buf.readUInt32LE(dataStart + csize), 0x08074b50, 'data descriptor de ' + name);
      assert.strictEqual(buf.readUInt32LE(dataStart + csize + 4), crc);
      assert.strictEqual(buf.readUInt32LE(dataStart + csize + 8), csize);
      assert.strictEqual(buf.readUInt32LE(dataStart + csize + 12), usize);
    }
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    assert.strictEqual(data.length, usize, 'tamanho de ' + name);
    assert.strictEqual(crc32(data), crc, 'CRC de ' + name);
    files[name] = data.toString('utf8');
    order.push({ name, flags, method });
  }
  return { files, order };
}
const toBuf = async (blob) => Buffer.from(await blob.arrayBuffer());

// Extração simples de células de um sheetN.xml
function cells(xml) {
  const out = {};
  const re = /<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let m;
  while ((m = re.exec(xml))) {
    const attrs = m[2], inner = m[3] || '';
    const s = /s="(\d+)"/.exec(attrs);
    const t = /t="(\w+)"/.exec(attrs);
    let value = null;
    if (t && t[1] === 'inlineStr') value = (/<t[^>]*>([\s\S]*)<\/t>/.exec(inner) || [])[1] ?? '';
    else if (/<v>/.test(inner)) value = Number(/<v>(.*?)<\/v>/.exec(inner)[1]);
    out[m[1]] = { value, s: s ? +s[1] : 0, t: t ? t[1] : null };
  }
  return out;
}
const lastRow = (xml) => Math.max(...[...xml.matchAll(/<row r="(\d+)"/g)].map((x) => +x[1]));

async function build(opts, fn) {
  const w = createXlsxWriter(opts);
  await fn(w);
  const blob = await w.finish();
  assert.strictEqual(blob.type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  return readZip(await toBuf(blob));
}

// ── 1. Estrutura básica, valores, estilos, cols, autofilter, freeze ──
for (const compression of ['auto', 'stored']) {
  const { files, order } = await build({ creator: 'Ana & <Co>', compression }, async (w) => {
    const sh = await w.beginSheet({
      name: 'Erros',
      columns: [{ header: 'ID', width: 14 }, { header: 'Valor', width: 20.5 }, { header: 'Ok?' }],
      headerColor: 'FFB3261E', autoFilter: true, freezeHeader: true,
    });
    assert.strictEqual(sh.addRow(['0001234', 42.5, true]), null);
    sh.addRow(['x', null, undefined], { 0: 'error', 1: 'dexpara', 2: 'inexistente' });
    sh.addRow(['a', 'b', 'c'], { 0: 'manual', 1: 'info', 2: 'ok' });
    sh.addRow([1, 2, 3], { 0: 'warn' });
    sh.addNotice('Nenhum registro encontrado', 3);
    await sh.end();
  });
  const names = order.map((o) => o.name);
  for (const n of ['[Content_Types].xml', '_rels/.rels', 'docProps/app.xml', 'docProps/core.xml', 'xl/workbook.xml',
    'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml']) assert.ok(names.includes(n), 'falta ' + n);
  for (const o of order) {
    if (compression === 'auto') { assert.strictEqual(o.method, 8); assert.ok(o.flags & 8, 'bit 3'); }
    else { assert.strictEqual(o.method, 0); }
    assert.ok(o.flags & 0x800, 'UTF-8');
  }
  assert.ok(files['docProps/core.xml'].includes('<dc:creator>Ana &amp; &lt;Co&gt;</dc:creator>'));
  const xml = files['xl/worksheets/sheet1.xml'];
  const c = cells(xml);
  assert.deepStrictEqual([c.A2.value, c.A2.t], ['0001234', 'inlineStr'], 'zeros à esquerda ficam texto');
  assert.deepStrictEqual([c.B2.value, c.B2.t], [42.5, null]);
  assert.strictEqual(c.C2.t, 'b');
  assert.ok(xml.includes('<c r="A2" t="inlineStr"><is><t xml:space="preserve">0001234</t></is></c>'));
  assert.strictEqual(c.A1.value, 'ID');
  assert.ok(c.A1.s > 0 && c.A1.s === c.B1.s);
  assert.ok(xml.includes('<row r="1" ht="20" customHeight="1">'));
  // estilos
  assert.ok(c.A3.s > 0 && c.B3.s > 0 && c.A3.s !== c.B3.s);
  assert.strictEqual(c.B3.value, null);       // célula vazia estilizada
  assert.ok(!c.C3);                            // e sem valor => omitida
  assert.strictEqual(c.B3.s !== c.B4.s, true);
  // warn e dexpara: mesma cor, índices próprios
  assert.ok(c.A5.s > 0);
  // ordem dos elementos
  const idx = ['<sheetViews>', '<sheetFormatPr', '<cols>', '<sheetData>', '<autoFilter', '<mergeCells'].map((t) => xml.indexOf(t));
  assert.ok(idx.every((v) => v >= 0) && idx.every((v, i) => i === 0 || v > idx[i - 1]), 'ordem: ' + idx);
  assert.ok(xml.includes('<col min="1" max="1" width="14" customWidth="1"/>'));
  assert.ok(xml.includes('width="20.5"'));
  assert.ok(xml.includes('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'));
  assert.ok(xml.includes('<autoFilter ref="A1:C6"/>'), 'autofilter cobre todas as linhas');
  assert.ok(xml.includes('<mergeCells count="1"><mergeCell ref="A6:C6"/></mergeCells>'));
  assert.ok(files['xl/workbook.xml'].includes("<sheet name=\"Erros\" sheetId=\"1\" r:id=\"rId1\"/>"));
  assert.ok(files['xl/workbook.xml'].includes("'Erros'!$A$1:$C$6"));
  // styles
  const st = files['xl/styles.xml'];
  for (const col of ['FFB3261E', 'FFFCE0E1', 'FFFFF3CD', 'FFE0F0FF', 'FFDCEBFA', 'FFDFF3E5']) assert.ok(st.includes(col), col);
  assert.ok(st.includes('<name val="Calibri"/>') && st.includes('<b/>') && st.includes('FFFFFFFF'));
  const nxf = +/<cellXfs count="(\d+)"/.exec(st)[1];
  assert.strictEqual((st.match(/<xf /g) || []).length, nxf + 1); // +1 do cellStyleXfs
  assert.ok(Math.max(c.A1.s, c.A3.s, c.B3.s, c.A4.s, c.B4.s, c.C4.s, c.A5.s, c.A6.s) < nxf);
  assert.ok(files['[Content_Types].xml'].includes('/xl/worksheets/sheet1.xml'));
}

// ── 2. Sem autofilter/freeze, cabeçalho sem cols ──
{
  const { files } = await build({}, async (w) => {
    const sh = await w.beginSheet({ name: 'S', columns: [{ header: 'A' }] });
    sh.addRow(['1']);
    await sh.end();
  });
  const xml = files['xl/worksheets/sheet1.xml'];
  assert.ok(!xml.includes('<autoFilter') && !xml.includes('<pane') && !xml.includes('<mergeCells'));
  assert.ok(!files['xl/workbook.xml'].includes('definedName'));
}

// ── 3. Caracteres inválidos, escape, truncamento ──
{
  const long = 'x'.repeat(40000);
  const { files } = await build({}, async (w) => {
    const sh = await w.beginSheet({ name: 'T', columns: [{ header: 'H&<>' }, { header: 'B' }] });
    sh.addRow(['a\x00b\x01c\x0Bd\x0Ce\x1Ff￾g￿h', 'ok\tTab\nNL']);
    sh.addRow(['A & B < C > D "q"', 'lone\uD800 high, \uDC00 low, pair 😀 fim']);
    sh.addRow([long, 'cr\rx']);
    sh.addRow(['\x00\x01', 'z']); // vira vazio => omitida
    sh.addRow([('y'.repeat(32766)) + '😀', 'w']); // corte no meio do par surrogate
    sh.addRow([Symbol.iterator.description, 7n, new Date(Date.UTC(2020, 0, 2, 3, 4, 5)), NaN]);
    await sh.end();
  });
  const xml = files['xl/worksheets/sheet1.xml'];
  const c = cells(xml);
  assert.strictEqual(c.A1.value, 'H&amp;&lt;&gt;');
  assert.strictEqual(c.A2.value, 'abcdefgh');
  assert.strictEqual(c.B2.value, 'ok\tTab\nNL');
  assert.strictEqual(c.A3.value, 'A &amp; B &lt; C &gt; D &quot;q&quot;');
  assert.strictEqual(c.B3.value, 'lone high,  low, pair 😀 fim');
  assert.strictEqual(c.A4.value.length, 32767);
  assert.strictEqual(c.B4.value, 'cr&#13;x');
  assert.ok(!c.A5);
  assert.strictEqual(c.B5.value, 'z');
  assert.strictEqual(c.A6.value, 'y'.repeat(32766)); // não deixa surrogate solto
  assert.strictEqual(c.A7.value, 'Symbol.iterator');
  assert.strictEqual(c.B7.value, '7');
  assert.strictEqual(c.C7.value, '2020-01-02T03:04:05.000Z');
  assert.strictEqual(c.D7.value, 'NaN');
  assert.ok(!/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(xml));
}

// ── 4. Nomes: sanitização, truncamento, deduplicação ──
{
  const { files } = await build({}, async (w) => {
    const a = await w.beginSheet({ name: 'A[b]:c*d?e/f\\g', columns: [{ header: 'h' }] }); await a.end();
    const b = await w.beginSheet({ name: 'A_b__c_d_e_f_g', columns: [{ header: 'h' }] }); await b.end();
    const c = await w.beginSheet({ name: 'a_b__c_d_e_f_g', columns: [{ header: 'h' }] }); await c.end();
    const long = 'N'.repeat(50);
    const d = await w.beginSheet({ name: long, columns: [{ header: 'h' }] }); await d.end();
    const e = await w.beginSheet({ name: long, columns: [{ header: 'h' }] }); await e.end();
    const f = await w.beginSheet({ name: '', columns: [{ header: 'h' }] }); await f.end();
    const g = await w.beginSheet({ name: "'quoted'", columns: [{ header: 'h' }] }); await g.end();
  });
  const names = [...files['xl/workbook.xml'].matchAll(/<sheet name="([^"]*)"/g)].map((m) => m[1]);
  assert.deepStrictEqual(names.slice(0, 3), ['A_b__c_d_e_f_g', 'A_b__c_d_e_f_g (2)', 'a_b__c_d_e_f_g (3)']);
  assert.strictEqual(names[3], 'N'.repeat(31));
  assert.strictEqual(names[4], 'N'.repeat(27) + ' (2)');
  assert.strictEqual(names[5], 'Planilha');
  assert.strictEqual(names[6], 'quoted');
  assert.ok(names.every((n) => n.length <= 31));
  assert.strictEqual(new Set(names.map((n) => n.toLowerCase())).size, names.length);
}

// ── 5. Rollover com maxRowsPerSheet pequeno ──
{
  const { files } = await build({ maxRowsPerSheet: 5 }, async (w) => {
    const a = await w.beginSheet({
      name: 'Dados', columns: [{ header: 'ID', width: 10 }, { header: 'V', width: 5 }],
      headerColor: 'FF112233', autoFilter: true, freezeHeader: true,
    });
    for (let i = 1; i <= 11; i++) a.addRow([String(i).padStart(4, '0'), i], { 0: i % 2 ? 'ok' : null });
    await a.end();
    const b = await w.beginSheet({ name: 'Dados', columns: [{ header: 'X' }], autoFilter: true });
    b.addNotice('vazio', 1);
    await b.end();
  });
  const names = [...files['xl/workbook.xml'].matchAll(/<sheet name="([^"]*)"/g)].map((m) => m[1]);
  // 11 linhas de dados + cabeçalho por planilha de 5 linhas => 4 de dados cada: 4,4,3
  assert.deepStrictEqual(names, ['Dados', 'Dados (2)', 'Dados (3)', 'Dados (4)']);
  const ids = [];
  for (let n = 1; n <= 3; n++) {
    const xml = files[`xl/worksheets/sheet${n}.xml`];
    assert.ok(lastRow(xml) <= 5);
    const c = cells(xml);
    assert.strictEqual(c.A1.value, 'ID');           // mesmo cabeçalho
    assert.ok(xml.includes('<pane ySplit="1"'));    // mesmo freeze
    assert.ok(xml.includes('width="10"'));
    assert.ok(xml.includes(`<autoFilter ref="A1:B${lastRow(xml)}"/>`));
    assert.ok(c.A1.s === cells(files['xl/worksheets/sheet1.xml']).A1.s);
    for (const [k, v] of Object.entries(c)) if (/^A\d+$/.test(k) && k !== 'A1') ids.push(v.value);
  }
  assert.deepStrictEqual(ids, Array.from({ length: 11 }, (_, i) => String(i + 1).padStart(4, '0')));
  assert.strictEqual(lastRow(files['xl/worksheets/sheet1.xml']), 5);
  assert.strictEqual(lastRow(files['xl/worksheets/sheet3.xml']), 4);
  assert.ok(files['xl/worksheets/sheet4.xml'].includes('<mergeCells') === false); // colSpan 1: sem mescla
  assert.ok(files['xl/workbook.xml'].includes("'Dados (2)'!$A$1:$B$5"));
  assert.ok(files['xl/workbook.xml'].match(/<sheet [^>]*\/>/g).length === 4);
}

// ── 6. Erros claros ──
{
  const w = createXlsxWriter();
  const a = await w.beginSheet({ name: 'A', columns: [{ header: 'h' }] });
  await assert.rejects(() => w.beginSheet({ name: 'B' }), /ainda está aberta/);
  await assert.rejects(() => w.finish(), /ainda está aberta/);
  await a.end();
  assert.throws(() => a.addRow(['x']), /após sheet\.end/);
  assert.throws(() => createXlsxWriter({ maxRowsPerSheet: 1 }), /maxRowsPerSheet/);
  const blob = await w.finish();
  assert.ok(blob.size > 0);
  await assert.rejects(() => w.beginSheet({ name: 'C' }), /após finish/);
  // workbook vazio => ainda é um xlsx válido
  const e = createXlsxWriter();
  const { files } = readZip(await toBuf(await e.finish()));
  assert.ok(files['xl/workbook.xml'].includes('Planilha1'));
  await assert.rejects(async () => { const x = createXlsxWriter(); await x.beginSheet({ name: 'q', headerColor: 'zzz' }); }, /headerColor/);
}

// ── 7. Referências de coluna (A..Z, AA, AB, ...) ──
{
  const { files } = await build({}, async (w) => {
    const sh = await w.beginSheet({ name: 'W', columns: Array.from({ length: 30 }, (_, i) => ({ header: 'c' + i })) });
    sh.addRow(Array.from({ length: 30 }, (_, i) => i));
    await sh.end();
  });
  const c = cells(files['xl/worksheets/sheet1.xml']);
  assert.strictEqual(c.Z2.value, 25);
  assert.strictEqual(c.AA2.value, 26);
  assert.strictEqual(c.AD2.value, 29);
  assert.strictEqual(c.AD1.value, 'c29');
}

// ── 8. Muitas linhas: fluxo, contrapressão e integridade (CRC/tamanhos) ──
{
  let backpressured = 0;
  const N = 60000;
  const { files } = await build({ maxRowsPerSheet: 40000 }, async (w) => {
    const sh = await w.beginSheet({ name: 'Big', columns: Array.from({ length: 8 }, (_, i) => ({ header: 'C' + i })), autoFilter: true });
    for (let i = 0; i < N; i++) {
      const p = sh.addRow([`ID${i}`, i, 'texto repetido & <x>', null, `0000${i}`, i * 0.5, true, 'z'.repeat(i % 50)]);
      if (p) { backpressured++; await p; }
    }
    await sh.end();
  });
  const s1 = files['xl/worksheets/sheet1.xml'], s2 = files['xl/worksheets/sheet2.xml'];
  assert.strictEqual(lastRow(s1), 40000);
  assert.strictEqual(lastRow(s2), 20002); // 60000 dados - 39999 + cabeçalho
  assert.ok(s2.includes(`<autoFilter ref="A1:H${lastRow(s2)}"/>`));
  // total de linhas de dados = N
  assert.strictEqual((lastRow(s1) - 1) + (lastRow(s2) - 1), N);
  assert.ok(backpressured > 0, 'contrapressão deve ter sido sinalizada');
}

// ── 9. Contrapressão: sem await, a Promise aparece e resolve ──
{
  const w = createXlsxWriter();
  const sh = await w.beginSheet({ name: 'BP', columns: [{ header: 'a' }] });
  let p = null, n = 0;
  const row = ['x'.repeat(200)];
  while (!p && n < 2_000_000) { p = sh.addRow(row); n++; }
  assert.ok(p && typeof p.then === 'function', 'Promise de contrapressão esperada');
  await p;
  assert.strictEqual(sh.addRow(row), null);
  await sh.end();
  await w.finish();
}

console.log('✅ xlsxStreamWriter: estrutura, estilos, escape, nomes, rollover, contrapressão e ZIP (deflate + stored) OK');
