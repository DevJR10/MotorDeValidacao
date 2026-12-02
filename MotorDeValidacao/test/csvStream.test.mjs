import assert from 'node:assert';
import { readCsv } from '../js/importers/csvStream.js';

async function read(bytes, opts = {}) {
  const rows = [];
  const info = await readCsv(new Blob([bytes]), { ...opts, onRow: (v) => rows.push([...v]) });
  return { rows, info };
}
const enc = (s) => new TextEncoder().encode(s);

// UTF-8 com BOM + acentos
{
  const { rows, info } = await read(enc('﻿KUNNR;NAME1\n1;São Paulo\n2;Ração\n'));
  assert.deepStrictEqual(info.headers, ['KUNNR', 'NAME1']);
  assert.deepStrictEqual(rows, [['1', 'São Paulo'], ['2', 'Ração']]);
  console.log('✅ UTF-8 com BOM, delimitador ";" detectado.');
}
// Windows-1252 (CSV do Excel BR)
{
  const bytes = new Uint8Array([...'KUNNR,NAME1\n1,S\xE3o Paulo\n'].map((c) => c.charCodeAt(0)));
  const { rows } = await read(bytes);
  assert.strictEqual(rows[0][1], 'São Paulo');
  console.log('✅ Windows-1252 detectado e decodificado sem caracteres estranhos.');
}
// Aspas, delimitador e quebra de linha dentro do campo, CRLF
{
  const { rows } = await read(enc('A,B\r\n"x,1","linha1\nlinha2"\r\n"diz ""oi""",z\r\n'));
  assert.deepStrictEqual(rows, [['x,1', 'linha1\nlinha2'], ['diz "oi"', 'z']]);
  console.log('✅ Campos entre aspas (vírgula, quebra de linha, aspas duplas) e CRLF.');
}
// Filtro de colunas na leitura: só as pedidas são entregues
{
  const { rows, info } = await read(enc('ID,A,B,C\n1,a1,b1,c1\n2,a2,b2,c2\n'), { wantedHeaders: ['ID', 'C'] });
  assert.deepStrictEqual(info.outHeaders, ['ID', 'C']);
  assert.deepStrictEqual(rows, [['1', 'c1'], ['2', 'c2']]);
  console.log('✅ Só as colunas pedidas (ID + filtro) são entregues; o resto é descartado na leitura.');
}
// Arquivo > 1 bloco (limite entre blocos não pode corromper linhas)
{
  const n = 400000;
  const parts = ['ID;NOME;OBS\n'];
  for (let i = 0; i < n; i++) parts.push(`${i};"Cliente ${i}, Ltda";valor-${i}\n`);
  const { rows, info } = await read(enc(parts.join('')));
  assert.strictEqual(info.rowCount, n);
  assert.deepStrictEqual(rows[n - 1], [String(n - 1), `Cliente ${n - 1}, Ltda`, `valor-${n - 1}`]);
  assert.ok(rows.every((r, i) => r[0] === String(i) && r.length === 3), 'nenhuma linha partida na fronteira dos blocos');
  console.log('✅ 400 mil linhas em vários blocos de leitura, sem linhas partidas.');
}
// Erros com causa real
await assert.rejects(() => readCsv(new Blob([])), (e) => e.code === 'FILE_EMPTY');
await assert.rejects(() => readCsv(new Blob([new Uint8Array([0, 1, 2, 0, 0, 7, 0, 0, 255, 0, 0, 0])])), (e) => ['CSV_BINARY', 'CSV_NO_HEADER'].includes(e.code));
console.log('✅ Arquivo vazio e arquivo binário geram erros específicos.');
