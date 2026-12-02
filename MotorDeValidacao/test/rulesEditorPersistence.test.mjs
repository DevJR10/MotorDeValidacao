import assert from 'node:assert';

// Node não tem localStorage nativo (é uma API de navegador) — simula um em
// memória só pra este teste.
class FakeStorage {
  constructor() { this.store = new Map(); }
  getItem(key) { return this.store.has(key) ? this.store.get(key) : null; }
  setItem(key, value) { this.store.set(key, String(value)); }
  removeItem(key) { this.store.delete(key); }
}
globalThis.localStorage = new FakeStorage();

const { resolveRulesForEntity, saveRules, clearSavedRules, hasSavedRules } = await import('../js/core/ruleEngine.js');

// 1. Comparação literal (useRules:false) nunca deve tentar resolver nada.
const literal = await resolveRulesForEntity('KNVV', { useRules: false });
assert.strictEqual(literal, null);
console.log('✅ useRules:false devolve null sem tentar carregar nada.');

// 2. Sem nada salvo, deve tentar buscar o arquivo (aqui simulamos um 404 -> fallback vazio).
globalThis.fetch = async () => ({ ok: false });
const fromFile = await resolveRulesForEntity('TABELA_SEM_ARQUIVO', { useRules: true });
assert.deepStrictEqual(fromFile.fieldMappings, {});
console.log('✅ Sem regra salva e sem arquivo -> cai para comparação literal (fieldMappings vazio), sem quebrar.');

// 3. Salvando uma regra pelo editor, ela passa a ter prioridade sobre o arquivo.
assert.strictEqual(hasSavedRules('LFA1'), false);
saveRules('LFA1', { table: 'LFA1', fieldMappings: { KTOKK: { map: { '0001': '1000' } } } });
assert.strictEqual(hasSavedRules('LFA1'), true);

globalThis.fetch = async () => {
  throw new Error('não deveria nem tentar buscar o arquivo quando existe regra salva');
};
const saved = await resolveRulesForEntity('LFA1', { useRules: true });
assert.strictEqual(saved.fieldMappings.KTOKK.map['0001'], '1000');
console.log('✅ Regra salva pelo usuário tem prioridade sobre o arquivo (nem tenta buscar o arquivo).');

// 4. "Restaurar do arquivo" remove a regra salva.
clearSavedRules('LFA1');
assert.strictEqual(hasSavedRules('LFA1'), false);
console.log('✅ clearSavedRules() remove a regra salva corretamente.');
