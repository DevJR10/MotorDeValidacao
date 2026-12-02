// core/ruleEngine.js
// -----------------------------------------------------------------------------
// Resolve e aplica as regras de De/Para (DexPara).
// O SCHEMA do JSON é o MESMO do V1 (table, keyField, fieldMappings[].map) —
// os arquivos existentes em /rules/*.json continuam funcionando sem alteração.
//
// IMPORTANTE (mudou nesta versão): a resolução de regras (fetch do arquivo +
// eventual regra salva pelo usuário no navegador) agora acontece SÓ na
// THREAD PRINCIPAL, via resolveRulesForEntity() — nunca dentro do Worker,
// porque localStorage não existe lá. O resultado já resolvido é passado ao
// Worker como um objeto pronto. Isso também é o que permite o usuário
// adicionar/editar regras De/Para pela própria tela (ui/rulesEditor.js) sem
// precisar mexer em arquivo — a regra salva localmente tem prioridade sobre
// o arquivo rules/<ENTIDADE>.json.
//
// resolveMapping()/acceptableTargets() continuam puras e são usadas dentro
// do Worker (matchingEngine.js/validationEngine.js) — não tocam em rede nem
// em localStorage, só leem o objeto de regras já resolvido.
// -----------------------------------------------------------------------------

import { normalizeValue } from './normalization.js';
import { logger } from '../utils/logger.js';

const STORAGE_PREFIX = 'validador:regras:';

/**
 * Resolve as regras De/Para para uma entidade — chamar SÓ na thread
 * principal (usa localStorage). Prioridade: regra salva pelo usuário no
 * navegador > arquivo rules/<ENTIDADE>.json > comparação literal.
 *
 * @param {string} entityName ex: "KNVV"
 * @param {{ useRules: boolean }} comparisonType
 * @param {{ rulesBasePath?: string }} [options]
 * @returns {Promise<object|null>} null quando a comparação é literal (não usa regras)
 */
export async function resolveRulesForEntity(entityName, comparisonType, { rulesBasePath = './rules' } = {}) {
  if (!comparisonType?.useRules) {
    logger.debug(`Comparação literal — regras De/Para não serão carregadas para ${entityName}.`);
    return null;
  }

  const saved = getSavedRules(entityName);
  if (saved) {
    logger.info(`Usando regras De/Para salvas pelo usuário para ${entityName} (localStorage).`);
    return saved;
  }

  return fetchFileRules(entityName, rulesBasePath);
}

/**
 * Busca o arquivo rules/<ENTIDADE>.json. Se não existir, devolve um objeto
 * de regras vazio (comparação literal) em vez de falhar — mas o motor
 * (validationEngine.js) valida separadamente se a CHAVE COMPOSTA configurada
 * bate com os dados, então um 404 aqui não é mais uma causa silenciosa de
 * "tudo sem correspondência".
 */
async function fetchFileRules(entityName, rulesBasePath) {
  const cacheKey = entityName.toUpperCase();
  const url = `${rulesBasePath}/${cacheKey}.json`;
  const embedded = globalThis.__EMBEDDED_CONFIG__?.rules?.[cacheKey];
  if (embedded) return embedded;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      logger.warn(`Nenhum arquivo de regras encontrado em ${url}. Seguindo com comparação literal para ${entityName}.`);
      return { table: entityName, fieldMappings: {} };
    }
    return await res.json();
  } catch (err) {
    logger.error(`Falha ao carregar regras de ${url}: ${err.message}`);
    return { table: entityName, fieldMappings: {} };
  }
}

/** @returns {object|null} regras salvas pelo usuário para essa entidade, ou null se não houver */
export function getSavedRules(entityName) {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + entityName.toUpperCase());
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** Salva/atualiza as regras De/Para de uma entidade no navegador (persiste entre sessões). */
export function saveRules(entityName, rules) {
  localStorage.setItem(STORAGE_PREFIX + entityName.toUpperCase(), JSON.stringify(rules));
}

/** Remove a regra salva localmente, voltando a usar o arquivo rules/<ENTIDADE>.json (se existir). */
export function clearSavedRules(entityName) {
  localStorage.removeItem(STORAGE_PREFIX + entityName.toUpperCase());
}

export function hasSavedRules(entityName) {
  return getSavedRules(entityName) !== null;
}

/**
 * Retorna o mapeamento configurado para um campo, se existir.
 * @param {object|null} rules
 * @param {string} field
 */
export function resolveMapping(rules, field) {
  if (!rules?.fieldMappings) return null;
  // suporta tanto chave = nome do campo quanto fieldMappings com eccField/s4Field explícitos
  if (rules.fieldMappings[field]) return rules.fieldMappings[field];
  return Object.values(rules.fieldMappings).find(
    (m) => m.eccField === field || m.s4Field === field || m.originField === field
  ) || null;
}

/**
 * Dado um valor de origem já normalizado, retorna a lista de valores de destino
 * aceitáveis segundo o De/Para, ou null se não houver regra para esse valor.
 * @param {object|null} mapping
 * @param {string} sourceNormalizedValue
 * @returns {string[]|null}
 */
export function acceptableTargets(mapping, sourceNormalizedValue) {
  if (!mapping?.map) return null;
  const target = mapping.map[sourceNormalizedValue];
  if (target === undefined) return null;
  const arr = Array.isArray(target) ? target : [target];
  // valores do JSON já vêm sem normalização garantida — normaliza para comparação segura
  return arr.map((t) => (t === null ? null : normalizeValue(t)));
}

/**
 * Índice campo(MAIÚSCULO) -> mapeamento, montado UMA vez por validação (em vez
 * de procurar nas regras a cada célula). Também resolve aliases
 * (eccField/s4Field/originField) e aceita cabeçalhos em qualquer caixa.
 * @param {object|null} rules
 * @returns {Map<string, object>}
 */
export function buildMappingIndex(rules) {
  const index = new Map();
  if (!rules?.fieldMappings) return index;
  for (const [key, m] of Object.entries(rules.fieldMappings)) {
    for (const name of [key, m?.eccField, m?.s4Field, m?.originField]) {
      if (name && !index.has(String(name).trim().toUpperCase())) index.set(String(name).trim().toUpperCase(), m);
    }
  }
  return index;
}
