import assert from 'node:assert';
import { decodeTextAutoDetect } from '../js/importers/encoding.js';

// Texto com acentos comuns em dados de cliente/fornecedor SAP.
const original = 'São Paulo, Ração Ltda, Ilhéus, José da Silva';

// Caso 1: bytes já em UTF-8 (ex.: CSV salvo como "CSV UTF-8" no Excel).
const utf8Bytes = new TextEncoder().encode(original);
const decodedUtf8 = decodeTextAutoDetect(utf8Bytes.buffer);
assert.strictEqual(decodedUtf8, original, 'texto UTF-8 deve ser lido corretamente como UTF-8');
console.log('✅ Arquivo em UTF-8 é lido corretamente.');

// Caso 2: bytes em Windows-1252 (ex.: CSV salvo como "CSV (separado por
// vírgulas)" comum no Excel em português — NÃO é UTF-8).
// Simula manualmente os bytes de "ã", "ç", "é" em Windows-1252 (0xE3, 0xE7, 0xE9).
const win1252Text = 'S\xE3o Paulo, Ra\xE7\xE3o Ltda, Ilh\xE9us';
const win1252Bytes = new Uint8Array([...win1252Text].map((c) => c.charCodeAt(0)));
const decodedWin1252 = decodeTextAutoDetect(win1252Bytes.buffer);
assert.strictEqual(decodedWin1252, 'São Paulo, Ração Ltda, Ilhéus', 'texto Windows-1252 deve ser detectado e decodificado corretamente (fallback automático)');
console.log('✅ Arquivo em Windows-1252/ANSI (comum em CSV exportado do Excel no Brasil) é detectado e lido corretamente, sem caracteres estranhos.');

// Caso 3: texto simples sem acentos -> funciona em qualquer um dos dois casos, sem ambiguidade.
const plain = 'KUNNR,NAME1,BUKRS\n1001,ACME,1000';
assert.strictEqual(decodeTextAutoDetect(new TextEncoder().encode(plain).buffer), plain);
console.log('✅ Texto sem acentos funciona normalmente (caso comum, sem ambiguidade de encoding).');
