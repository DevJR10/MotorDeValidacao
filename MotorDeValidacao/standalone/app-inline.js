// ============================================================================
// THREAD PRINCIPAL — UI, dashboard e exportação. Script clássico (sem
// import/export), tudo em um escopo só.
// ============================================================================

// ---------------------------------------------------------------------------
// utils
// ---------------------------------------------------------------------------
// utils/logger.js
// Logger simples e consistente. Centraliza o formato para facilitar debug
// tanto no thread principal quanto dentro do Web Worker.

const PREFIX = '[Validador]';

const logger = {
  debug: (...args) => console.debug(PREFIX, ...args),
  info: (...args) => console.info(PREFIX, ...args),
  warn: (...args) => console.warn(PREFIX, ...args),
  error: (...args) => console.error(PREFIX, ...args),
};

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmt(n) {
  return Number(n).toLocaleString('pt-BR');
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function wrapText(text, maxCharsPerLine) {
  const words = text.split(' ');
  const lines = [];
  let current = '';
  for (const word of words) {
    if ((current + ' ' + word).trim().length > maxCharsPerLine) {
      lines.push(current.trim());
      current = word;
    } else {
      current = `${current} ${word}`.trim();
    }
  }
  if (current) lines.push(current);
  return lines;
}

// utils/errorBanner.js
// -----------------------------------------------------------------------------
// Garante que QUALQUER falha fatal (fetch bloqueado, CDN inacessível, etc.)
// apareça de forma visível e acionável — em vez de deixar a tela em branco
// sem nenhum aviso.
// -----------------------------------------------------------------------------

function showFatalError(message, { hint } = {}) {
  let el = document.getElementById('fatalError');
  if (!el) {
    el = document.createElement('div');
    el.id = 'fatalError';
    document.body.prepend(el);
  }
  el.className = 'fatal-error';
  el.innerHTML = `
    <strong>Não foi possível carregar o Validador de Dados</strong>
    <p>${escapeHtml(message)}</p>
    ${hint ? `<p class="fatal-error__hint">${hint}</p>` : ''}
  `;
  el.style.display = 'block';
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------------------------------------------------------------------------
// core: normalization + ruleEngine
// ---------------------------------------------------------------------------
// core/normalization.js
// -----------------------------------------------------------------------------
// Responsável exclusivamente por padronizar valores ANTES de qualquer comparação.
// Nenhuma outra parte do sistema deve reimplementar trim/uppercase/etc — todo
// valor que entra no motor de validação passa por aqui primeiro.
// -----------------------------------------------------------------------------

const INVISIBLE_CHARS_REGEX = /[\u200B-\u200D\uFEFF\u00A0]/g;

/**
 * Normaliza um valor individual para comparação.
 * @param {*} value
 * @param {{ uppercase?: boolean, stripLeadingZeros?: boolean, dateFormat?: string }} [options]
 * @returns {string}
 */
function normalizeValue(value, options = {}) {
  const { uppercase = true, stripLeadingZeros = false } = options;

  if (value === null || value === undefined) return '';

  let v = value instanceof Date ? formatDate(value) : value;
  v = String(v);

  // remove caracteres invisíveis (zero-width space, BOM, nbsp) comuns em exports SAP
  v = v.replace(INVISIBLE_CHARS_REGEX, '');

  // trim + colapsa espaços múltiplos
  v = v.trim().replace(/\s+/g, ' ');

  if (uppercase) v = v.toUpperCase();

  if (stripLeadingZeros && /^0*\d+$/.test(v)) {
    v = v.replace(/^0+(?=\d)/, '');
  }

  return v;
}

/**
 * Formata uma data para um formato canônico (evita divergência 01/02/2026 vs 2026-02-01).
 * @param {Date} date
 * @param {string} [format='YYYY-MM-DD']
 */
function formatDate(date, format = 'YYYY-MM-DD') {
  if (Number.isNaN(date.getTime())) return '';
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return format === 'YYYY-MM-DD' ? `${yyyy}-${mm}-${dd}` : `${dd}/${mm}/${yyyy}`;
}

/**
 * Normaliza todos os campos de um registro de uma vez, respeitando overrides por campo.
 * @param {Record<string, any>} fields
 * @param {Record<string, object>} [fieldOptions] configuração opcional por nome de campo
 * @returns {Record<string, string>}
 */
function normalizeRecordFields(fields, fieldOptions = {}) {
  const normalized = {};
  for (const [key, value] of Object.entries(fields || {})) {
    normalized[key] = normalizeValue(value, fieldOptions[key]);
  }
  return normalized;
}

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
async function resolveRulesForEntity(entityName, comparisonType, { rulesBasePath = './rules' } = {}) {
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
  if (typeof RULES_DATA !== 'undefined' && RULES_DATA[cacheKey]) return RULES_DATA[cacheKey];
  logger.warn(`Nenhuma regra embutida encontrada para ${entityName}. Seguindo com comparação literal (você pode cadastrar regras pelo editor de regras acima).`);
  return { table: entityName, fieldMappings: {} };
}

/** @returns {object|null} regras salvas pelo usuário para essa entidade, ou null se não houver */
function getSavedRules(entityName) {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + entityName.toUpperCase());
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** Salva/atualiza as regras De/Para de uma entidade no navegador (persiste entre sessões). */
function saveRules(entityName, rules) {
  localStorage.setItem(STORAGE_PREFIX + entityName.toUpperCase(), JSON.stringify(rules));
}

/** Remove a regra salva localmente, voltando a usar o arquivo rules/<ENTIDADE>.json (se existir). */
function clearSavedRules(entityName) {
  localStorage.removeItem(STORAGE_PREFIX + entityName.toUpperCase());
}

function hasSavedRules(entityName) {
  return getSavedRules(entityName) !== null;
}

/**
 * Retorna o mapeamento configurado para um campo, se existir.
 * @param {object|null} rules
 * @param {string} field
 */
function resolveMapping(rules, field) {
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
function acceptableTargets(mapping, sourceNormalizedValue) {
  if (!mapping?.map) return null;
  const target = mapping.map[sourceNormalizedValue];
  if (target === undefined) return null;
  const arr = Array.isArray(target) ? target : [target];
  // valores do JSON já vêm sem normalização garantida — normaliza para comparação segura
  return arr.map((t) => (t === null ? null : normalizeValue(t)));
}

// ---------------------------------------------------------------------------
// dashboard: dicionário de campos SAP
// ---------------------------------------------------------------------------
// dashboard/fieldDictionary.js
// -----------------------------------------------------------------------------
// Dicionário de campos técnicos do SAP (mestre de Cliente e Fornecedor) —
// usado para explicar, ao passar o mouse no gráfico de campos críticos, o
// que cada nome técnico (ex.: SPART) significa no SAP.
//
// Cobre os campos mais comuns das tabelas de cliente (KNA1, KNB1, KNVV,
// KNB5, KNVI, KNVP, ARDC/ARD6) e fornecedor (LFA1, LFB1, LFM1) — as
// principais usadas em projetos de migração ECC → S/4HANA. Não é uma lista
// exaustiva de TODOS os campos do dicionário de dados do SAP (são milhares,
// incluindo campos de customização específicos de cada implementação), mas
// cobre o que normalmente aparece em bases de cliente/fornecedor.
//
// Chave: nome técnico do campo (maiúsculo). Como muitos nomes de campo são
// compartilhados entre tabelas de cliente e fornecedor (ex.: NAME1, STRAS,
// PSTLZ), uma única entrada serve para os dois contextos.
// -----------------------------------------------------------------------------

const SAP_FIELD_DICTIONARY = {
  // --- Identificação e organização ---------------------------------------
  MANDT: { label: 'Mandante', description: 'Identifica o cliente/ambiente SAP (mandante) ao qual o registro pertence.' },
  KUNNR: { label: 'Número do cliente', description: 'Identificador único do cliente no SAP (chave do mestre de clientes).' },
  LIFNR: { label: 'Número do fornecedor', description: 'Identificador único do fornecedor no SAP (chave do mestre de fornecedores).' },
  BUKRS: { label: 'Empresa', description: 'Código da empresa (company code) à qual os dados financeiros do registro pertencem.' },
  VKORG: { label: 'Organização de vendas', description: 'Unidade organizacional responsável pela venda de produtos/serviços; define a responsabilidade legal pelas vendas.' },
  VTWEG: { label: 'Canal de distribuição', description: 'Meio pelo qual produtos/serviços chegam ao cliente (ex.: varejo, atacado, e-commerce).' },
  SPART: { label: 'Setor de atividade', description: 'Também chamado de "divisão" — usado para agrupar produtos/serviços por linha de negócio dentro da organização de vendas.' },
  EKORG: { label: 'Organização de compras', description: 'Unidade organizacional responsável pelas compras junto ao fornecedor; negocia condições de compra.' },
  WERKS: { label: 'Centro', description: 'Local (fábrica, depósito, filial) de onde os produtos são fornecidos ou recebidos.' },
  KKBER: { label: 'Área de crédito', description: 'Unidade organizacional usada para gerenciar e controlar o limite de crédito do cliente.' },
  MABER: { label: 'Área de cobrança', description: 'Agrupamento usado para controlar o processo de cobrança (dunning) do cliente.' },

  // --- Dados gerais (nome, endereço, contato) -----------------------------
  NAME1: { label: 'Nome 1', description: 'Primeira linha do nome/razão social do cliente ou fornecedor.' },
  NAME2: { label: 'Nome 2', description: 'Segunda linha do nome — complemento da razão social (ex.: nome fantasia).' },
  NAME3: { label: 'Nome 3', description: 'Terceira linha do nome, usada quando o nome não cabe nas linhas anteriores.' },
  NAME4: { label: 'Nome 4', description: 'Quarta linha do nome, para nomes muito longos.' },
  SORTL: { label: 'Termo de busca', description: 'Chave curta usada para localizar o registro rapidamente em buscas e listas.' },
  ANRED: { label: 'Tratamento', description: 'Forma de tratamento do contato (ex.: Sr., Sra., Empresa).' },
  STRAS: { label: 'Rua e número', description: 'Endereço — logradouro e número.' },
  ORT01: { label: 'Cidade', description: 'Cidade do endereço do cliente/fornecedor.' },
  ORT02: { label: 'Distrito/Bairro', description: 'Distrito, bairro ou localidade dentro da cidade.' },
  PFACH: { label: 'Caixa postal', description: 'Número da caixa postal, quando usada em vez do endereço físico.' },
  PSTLZ: { label: 'CEP', description: 'Código postal (CEP) do endereço.' },
  PSTL2: { label: 'CEP da caixa postal', description: 'Código postal associado à caixa postal (PFACH), quando diferente do CEP do endereço físico.' },
  REGIO: { label: 'Região', description: 'Estado/UF ou região dentro do país do endereço.' },
  LAND1: { label: 'País', description: 'Código do país do endereço (chave de 2-3 caracteres, ex.: BR para Brasil).' },
  ADRNR: { label: 'Número do endereço', description: 'Chave técnica que aponta para o registro de endereço central (tabela ADRC), compartilhado entre várias entidades.' },
  SPRAS: { label: 'Idioma', description: 'Idioma usado na comunicação e na impressão de documentos para esse parceiro.' },
  TELF1: { label: 'Telefone 1', description: 'Número de telefone principal de contato.' },
  TELF2: { label: 'Telefone 2', description: 'Número de telefone secundário de contato.' },
  TELFX: { label: 'Fax', description: 'Número de fax de contato.' },
  TELBX: { label: 'Número de telex/teletexto', description: 'Campo legado para número de telex — raramente usado atualmente.' },
  SMTP_ADDR: { label: 'E-mail', description: 'Endereço de e-mail de contato (armazenado na área de endereço, tabela ADRC/ADR6).' },

  // --- Identificação fiscal -------------------------------------------------
  STCD1: { label: 'Identificação fiscal 1', description: 'Número de identificação fiscal principal (no Brasil, tipicamente o CNPJ).' },
  STCD2: { label: 'Identificação fiscal 2', description: 'Segundo número de identificação fiscal (no Brasil, tipicamente o CPF, para pessoa física).' },
  STCD3: { label: 'Identificação fiscal 3', description: 'Terceiro número de identificação fiscal, usado conforme a legislação local (ex.: Inscrição Estadual).' },
  STCD4: { label: 'Identificação fiscal 4', description: 'Quarto número de identificação fiscal, uso conforme legislação local (ex.: Inscrição Municipal).' },
  STCEG: { label: 'Nº de identificação de imposto (UE)', description: 'Número de identificação para imposto sobre valor agregado usado em transações intra-União Europeia.' },
  STKZA: { label: 'Indicador: pessoa física', description: 'Sinaliza se o cadastro corresponde a uma pessoa física (não jurídica).' },
  STKZU: { label: 'Indicador: sujeito a imposto', description: 'Sinaliza se o cliente/fornecedor está sujeito à tributação sobre vendas.' },
  TAXKD: { label: 'Classificação fiscal do cliente', description: 'Categoria fiscal do cliente usada na determinação automática de impostos (ex.: isento, tributado).' },

  // --- Grupos de contas e classificação ------------------------------------
  KTOKD: { label: 'Grupo de contas do cliente', description: 'Categoriza o cliente (ex.: cliente nacional, cliente one-time) e controla quais campos são obrigatórios/exibidos no cadastro.' },
  KTOKK: { label: 'Grupo de contas do fornecedor', description: 'Categoriza o fornecedor (ex.: fornecedor nacional, fornecedor one-time) e controla os campos do cadastro.' },
  BRSCH: { label: 'Ramo de atividade', description: 'Setor/segmento de atuação do cliente ou fornecedor (ex.: indústria, varejo, serviços).' },
  KUKLA: { label: 'Classificação do cliente', description: 'Classificação livre usada para segmentar clientes (ex.: por porte ou perfil comercial).' },
  KONZS: { label: 'Grupo empresarial (konzern)', description: 'Identifica o grupo econômico/corporativo ao qual o cliente ou fornecedor pertence.' },
  GFORM: { label: 'Forma jurídica', description: 'Natureza jurídica da empresa (ex.: Ltda., S.A.).' },
  XCPDK: { label: 'Indicador de conta CPD', description: 'Sinaliza uma conta "ocasional" (one-time account), usada para parceiros que não justificam um cadastro completo.' },

  // --- Bloqueios e status -----------------------------------------------------
  LOEVM: { label: 'Sinalizador de bloqueio para eliminação', description: 'Marca o registro para exclusão. Pode existir no nível geral, empresa ou área de vendas/compras.' },
  SPERR: { label: 'Bloqueio central', description: 'Bloqueia o cliente/fornecedor para lançamentos ou transações em geral.' },
  SPERM: { label: 'Bloqueio de compras', description: 'Bloqueia o fornecedor especificamente para novas ordens de compra.' },
  AUFSD: { label: 'Bloqueio de pedidos', description: 'Bloqueia a criação/processamento de pedidos de venda para o cliente.' },
  LIFSD: { label: 'Bloqueio de entrega', description: 'Bloqueia a entrega de mercadorias para o cliente.' },
  FAKSD: { label: 'Bloqueio de faturamento', description: 'Bloqueia a emissão de faturas para o cliente.' },

  // --- Dados financeiros / pagamento ------------------------------------------
  AKONT: { label: 'Conta de reconciliação', description: 'Conta contábil (razão) usada para consolidar os lançamentos desse cliente/fornecedor na contabilidade geral.' },
  ZTERM: { label: 'Condição de pagamento', description: 'Define prazo e forma de vencimento dos pagamentos (ex.: 30 dias, com desconto para pagamento antecipado).' },
  ZWELS: { label: 'Formas de pagamento', description: 'Meios de pagamento permitidos para esse parceiro (ex.: transferência, boleto, cheque).' },
  ZUAWA: { label: 'Chave de atribuição de texto', description: 'Define qual campo é usado como referência ao classificar/compensar itens em aberto.' },
  FDGRV: { label: 'Grupo de planejamento financeiro', description: 'Agrupa o cliente/fornecedor para fins de planejamento de fluxo de caixa/tesouraria.' },
  WAERS: { label: 'Moeda', description: 'Moeda usada nas transações com esse parceiro.' },
  BUSAB: { label: 'Contabilista responsável', description: 'Código do contabilista/analista responsável pela conta desse cliente/fornecedor.' },
  QLAND: { label: 'País de retenção na fonte', description: 'País cuja legislação de retenção de imposto na fonte se aplica a esse parceiro.' },
  QSSKZ: { label: 'Código de imposto retido na fonte', description: 'Indica o tipo/código de imposto retido na fonte aplicável.' },
  REPRF: { label: 'Verificação de linha duplicada', description: 'Sinaliza que o sistema deve checar linhas de pagamento potencialmente duplicadas para esse fornecedor.' },

  // --- Cobrança (dunning) --------------------------------------------------
  MAHNA: { label: 'Procedimento de cobrança (dunning)', description: 'Define a sequência de avisos e regras usadas no processo de cobrança do cliente.' },
  MAHNS: { label: 'Nível de cobrança', description: 'Estágio atual do cliente dentro do procedimento de cobrança (quantos avisos já foram emitidos).' },
  MADAT: { label: 'Data do último aviso', description: 'Data em que o último aviso de cobrança (dunning) foi emitido para o cliente.' },
  MANSP: { label: 'Bloqueio de cobrança', description: 'Impede que o cliente receba novos avisos de cobrança automaticamente.' },
  MINDK: { label: 'Chave de bloqueio mínimo de cobrança', description: 'Define um valor mínimo abaixo do qual a cobrança automática não é disparada.' },
  VZSKZ: { label: 'Indicador de calendário de juros', description: 'Calendário usado para calcular juros de mora sobre valores em atraso.' },
  WEBTR: { label: 'Valor de tolerância', description: 'Diferença de valor tolerada automaticamente ao compensar pagamentos.' },

  // --- Dados de vendas (KNVV) -----------------------------------------------
  KDGRP: { label: 'Grupo de clientes', description: 'Classificação usada para segmentar clientes em relatórios e determinação de preços/estatísticas.' },
  BZIRK: { label: 'Zona de vendas', description: 'Área geográfica de vendas à qual o cliente está associado, usada para relatórios e atribuição de equipe.' },
  KTGRD: { label: 'Grupo de determinação de preço do cliente', description: 'Usado junto com o grupo de material na formação automática de preços.' },
  KTGRM: { label: 'Grupo de determinação de preço do material', description: 'Complementa o KTGRD na lógica de formação de preços por combinação cliente-material.' },
  KALKS: { label: 'Esquema de cálculo de preço', description: 'Define qual esquema de formação de preços (pricing procedure) é usado nas vendas para esse cliente.' },
  VSBED: { label: 'Condição de expedição', description: 'Define regras de transporte/expedição, como urgência ou tipo de frete preferencial do cliente.' },
  VWERK: { label: 'Centro fornecedor', description: 'Centro (fábrica/depósito) padrão de onde os pedidos desse cliente são atendidos.' },
  INCO1: { label: 'Incoterms (parte 1)', description: 'Termo de comércio internacional (ex.: FOB, CIF) que define responsabilidades de transporte e risco.' },
  INCO2: { label: 'Incoterms (parte 2 - local)', description: 'Local ou complemento associado ao Incoterm definido (ex.: porto de embarque).' },
  KZAZU: { label: 'Atribuição automática de pedido', description: 'Indica se recebimentos devem ser automaticamente atribuídos a esse cliente com base em regras predefinidas.' },
  AWAHR: { label: 'Probabilidade do pedido', description: 'Percentual estimado de que uma cotação/pedido em aberto será efetivamente confirmado — usado em planejamento de vendas.' },
  VKGRP: { label: 'Grupo de vendedores', description: 'Equipe/grupo de vendedores responsável pelo atendimento a esse cliente.' },
  VKBUR: { label: 'Escritório de vendas', description: 'Unidade física/administrativa de vendas responsável pelo cliente.' },
  KZTLF: { label: 'Regra de entrega parcial', description: 'Define se e como entregas parciais são permitidas para esse cliente.' },
  ANTLF: { label: 'Nº máximo de entregas parciais', description: 'Quantidade máxima de remessas parciais permitidas para atender um único pedido.' },
  LPRIO: { label: 'Prioridade de entrega', description: 'Prioridade atribuída aos pedidos desse cliente ao alocar estoque/capacidade de entrega.' },
  PLTYP: { label: 'Tipo de lista de preços', description: 'Categoria de tabela de preços aplicável ao cliente.' },
  WAKON: { label: 'Grupo de estatística de material', description: 'Usado para agrupar materiais em relatórios estatísticos de vendas.' },
  KVGR1: { label: 'Grupo de clientes 1 (livre)', description: 'Campo de classificação livre nº 1, definido conforme a necessidade de relatório da empresa.' },
  KVGR2: { label: 'Grupo de clientes 2 (livre)', description: 'Campo de classificação livre nº 2, definido conforme a necessidade de relatório da empresa.' },
  KVGR3: { label: 'Grupo de clientes 3 (livre)', description: 'Campo de classificação livre nº 3, definido conforme a necessidade de relatório da empresa.' },
  KVGR4: { label: 'Grupo de clientes 4 (livre)', description: 'Campo de classificação livre nº 4, definido conforme a necessidade de relatório da empresa.' },
  KVGR5: { label: 'Grupo de clientes 5 (livre)', description: 'Campo de classificação livre nº 5, definido conforme a necessidade de relatório da empresa.' },

  // --- Crédito (ARDC/ARD6) ---------------------------------------------------
  KLIMK: { label: 'Limite de crédito', description: 'Valor máximo de exposição de crédito permitido para o cliente dentro da área de crédito.' },
  SKFOR: { label: 'Débito total em aberto', description: 'Soma dos valores em aberto (a receber) do cliente no momento da checagem de crédito.' },
  CTLPC: { label: 'Segmento de controle de crédito', description: 'Subdivisão usada para gerenciar crédito quando o cliente tem múltiplos segmentos de risco.' },

  // --- Indicador de imposto por cliente (KNVI) --------------------------------
  ALAND: { label: 'País de destino', description: 'País para o qual a mercadoria é entregue — usado na determinação automática de impostos por destino.' },
  TATYP: { label: 'Tipo de categoria de imposto', description: 'Categoria de imposto (ex.: ICMS, IPI) à qual o indicador fiscal do cliente se aplica.' },

  // --- Parceiros (KNVP) --------------------------------------------------------
  PARVW: { label: 'Função do parceiro', description: 'Papel que o parceiro desempenha na transação (ex.: solicitante, destinatário de mercadoria, pagador, destinatário de fatura).' },
  KUNN2: { label: 'Cliente parceiro', description: 'Número do cliente vinculado como parceiro na função definida (ex.: quem realmente paga a fatura).' },

  // --- Compras (LFM1) -----------------------------------------------------------
  KZAUT: { label: 'Liberação automática de pedido', description: 'Indica se pedidos de compra para esse fornecedor dispensam aprovação manual (liberação automática).' },
  VERKF: { label: 'Nome do vendedor (contato)', description: 'Nome do representante de vendas do fornecedor, usado como contato comercial.' },

  // --- Estatística / dados de crédito (KNA1) ------------------------------------
  UMSAT: { label: 'Faturamento anual', description: 'Valor de faturamento anual informado para fins de análise de crédito.' },
  UMJAH: { label: 'Ano do faturamento', description: 'Ano de referência do valor de faturamento anual informado.' },
  JMZAH: { label: 'Número de funcionários', description: 'Quantidade de funcionários do cliente, usada em análises de porte/crédito.' },

  // --- Auditoria / metadados ------------------------------------------------------
  ERDAT: { label: 'Data de criação', description: 'Data em que o registro foi criado no sistema.' },
  ERNAM: { label: 'Usuário de criação', description: 'Usuário que criou o registro no sistema.' },
  AEDAT: { label: 'Data da última alteração', description: 'Data em que o registro foi modificado pela última vez.' },
  USNAM: { label: 'Usuário da última alteração', description: 'Usuário responsável pela última alteração no registro.' },
};

/**
 * Busca a explicação de um campo técnico SAP pelo nome (case-insensitive).
 * @param {string} fieldName
 * @returns {{label: string, description: string} | null}
 */
function getFieldInfo(fieldName) {
  if (!fieldName) return null;
  return SAP_FIELD_DICTIONARY[fieldName.trim().toUpperCase()] || null;
}

// ---------------------------------------------------------------------------
// componentes de UI reutilizáveis
// ---------------------------------------------------------------------------
// ui/tagInput.js
// -----------------------------------------------------------------------------
// Campo de "chips" simples: usuário digita um nome de campo e aperta Enter
// (ou vírgula) para adicionar. Usado no filtro "quais campos analisar".
// -----------------------------------------------------------------------------

/**
 * @param {HTMLElement} container elemento onde o componente será montado
 * @returns {{ getValues: () => string[], setValues: (values:string[]) => void }}
 */
function createTagInput(container) {
  let values = [];

  container.innerHTML = `
    <div class="tag-input">
      <div class="tag-input__chips" data-role="chips"></div>
      <input type="text" data-role="input" placeholder="Digite o nome do campo e pressione Enter (ex: NAME1, STREET, CITY)" />
    </div>
  `;

  const chipsEl = container.querySelector('[data-role="chips"]');
  const inputEl = container.querySelector('[data-role="input"]');

  function render() {
    chipsEl.innerHTML = values
      .map(
        (v, i) => `<span class="tag-chip">${escapeHtml(v)}<button type="button" data-index="${i}" aria-label="Remover ${escapeHtml(v)}">×</button></span>`
      )
      .join('');
  }

  function addValue(raw) {
    const clean = raw.trim();
    if (!clean) return;
    if (!values.some((v) => v.toUpperCase() === clean.toUpperCase())) values.push(clean);
    render();
  }

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addValue(inputEl.value);
      inputEl.value = '';
    } else if (e.key === 'Backspace' && !inputEl.value && values.length) {
      values.pop();
      render();
    }
  });

  inputEl.addEventListener('blur', () => {
    if (inputEl.value.trim()) {
      addValue(inputEl.value);
      inputEl.value = '';
    }
  });

  chipsEl.addEventListener('click', (e) => {
    const idx = e.target?.dataset?.index;
    if (idx !== undefined) {
      values.splice(Number(idx), 1);
      render();
    }
  });

  return {
    getValues: () => [...values],
    setValues: (v) => {
      values = [...v];
      render();
    },
  };
}

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ui/fixedRulesInput.js
// -----------------------------------------------------------------------------
// Regras de valor fixo: "o campo X sempre tem que ser Y no destino,
// independente do valor de origem" (ex.: categoria de imposto sempre "1").
// Diferente do De/Para (que mapeia um valor de origem específico para um de
// destino), aqui o valor esperado é uma constante — a origem nem é olhada.
//
// Um mesmo campo pode ter MAIS DE UM valor aceito (ex.: TAXKD pode ser "1"
// OU "2") — por isso o estado interno é { CAMPO: [valor1, valor2, ...] },
// não um único valor por campo.
// -----------------------------------------------------------------------------

function createFixedRulesInput(container) {
  let rules = {}; // { CAMPO: [valoresFixosAceitos] } — '' representa "vazio/nulo aceito"

  container.innerHTML = `
    <div class="fixed-rules-input">
      <div class="fixed-rules-input__list" data-role="list"></div>
      <div class="fixed-rules-input__add">
        <input type="text" data-role="field" placeholder="Campo (ex: TAXKD)" />
        <input type="text" data-role="value" placeholder="Valor fixo esperado no destino (ex: 1)" />
        <button type="button" data-role="add" class="btn btn--ghost btn--small">+ Adicionar</button>
        <button type="button" data-role="add-empty" class="btn btn--ghost btn--small">+ Aceitar vazio/nulo</button>
      </div>
    </div>
  `;

  const listEl = container.querySelector('[data-role="list"]');
  const fieldInput = container.querySelector('[data-role="field"]');
  const valueInput = container.querySelector('[data-role="value"]');

  function render() {
    const chips = [];
    for (const [field, values] of Object.entries(rules)) {
      values.forEach((v, i) => {
        const label = v === '' ? '(vazio/nulo)' : v;
        chips.push(
          `<span class="tag-chip">${escapeHtml(field)} = ${escapeHtml(label)}<button type="button" data-field="${escapeHtml(field)}" data-index="${i}" aria-label="Remover">×</button></span>`
        );
      });
    }
    listEl.innerHTML = chips.join('');
  }

  function addValue(field, value) {
    if (!field) return;
    if (!rules[field]) rules[field] = [];
    const already = rules[field].some((v) => v.toUpperCase() === value.toUpperCase());
    if (!already) rules[field].push(value);
  }

  function add() {
    const field = fieldInput.value.trim().toUpperCase();
    const value = valueInput.value.trim();
    if (!field || !value) return;
    addValue(field, value);
    fieldInput.value = '';
    valueInput.value = '';
    fieldInput.focus();
    render();
  }

  function addEmpty() {
    const field = fieldInput.value.trim().toUpperCase();
    if (!field) {
      alert('Preencha o nome do campo antes de aceitar vazio/nulo como valor válido.');
      return;
    }
    // '' é o valor: significa "destino em branco/nulo é considerado correto"
    // para esse campo — o motor já trata null/undefined/'' como '' na
    // normalização, então isso funciona sem mudança nenhuma no motor.
    addValue(field, '');
    fieldInput.value = '';
    fieldInput.focus();
    render();
  }

  container.querySelector('[data-role="add"]').addEventListener('click', add);
  container.querySelector('[data-role="add-empty"]').addEventListener('click', addEmpty);
  listEl.addEventListener('click', (e) => {
    const field = e.target?.dataset?.field;
    const index = e.target?.dataset?.index;
    if (field !== undefined && index !== undefined) {
      rules[field].splice(Number(index), 1);
      if (!rules[field].length) delete rules[field];
      render();
    }
  });
  [fieldInput, valueInput].forEach((input) => {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        add();
      }
    });
  });

  return {
    /** @returns {Record<string, string[]>} */
    getValues: () => JSON.parse(JSON.stringify(rules)),
    /** @param {Record<string, string|string[]>} v */
    setValues: (v) => {
      rules = {};
      for (const [field, val] of Object.entries(v || {})) {
        rules[field.toUpperCase()] = Array.isArray(val) ? [...val] : [val];
      }
      render();
    },
  };
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ui/rulesEditor.js
// -----------------------------------------------------------------------------
// Editor de regras De/Para direto na tela — resolve o problema de "não
// consigo adicionar regras": antes, a única forma de configurar DexPara era
// editando rules/<ENTIDADE>.json no código-fonte (e, no arquivo único, isso
// nem refletia sem eu remontar o HTML). Agora dá pra adicionar/editar/remover
// regras aqui, elas ficam salvas no navegador (localStorage) e têm
// prioridade sobre o arquivo — funciona nas duas versões (modular e
// standalone) porque a resolução de regras roda na thread principal, não no
// Worker (o Worker não tem acesso a localStorage).
// -----------------------------------------------------------------------------


let container = null;
let currentEntityName = null;
let rows = []; // {field, origin, target} — target pode ter vários valores separados por vírgula
let usingSaved = false;

function initRulesEditor(el) {
  container = el;
  container.innerHTML = `
    <div class="rules-editor__header">
      <span id="rulesEditorStatus" class="hint"></span>
      <button type="button" id="rulesEditorReset" class="btn btn--ghost btn--small">Restaurar do arquivo</button>
    </div>
    <div id="rulesEditorRows" class="rules-editor__rows"></div>
    <div class="rules-editor__add">
      <input type="text" id="ruleFieldInput" placeholder="Campo (ex: VKORG)" />
      <input type="text" id="ruleOriginInput" placeholder="Valor na origem (ex: 3000)" />
      <input type="text" id="ruleTargetInput" placeholder="Valor(es) no destino (ex: BR10 ou BR10, BR20)" />
      <button type="button" id="ruleAddBtn" class="btn btn--ghost btn--small">+ Adicionar regra</button>
    </div>
    <button type="button" id="ruleSaveBtn" class="btn btn--primary btn--small">Salvar regras desta entidade</button>
  `;

  container.querySelector('#ruleAddBtn').addEventListener('click', addRow);
  container.querySelector('#ruleSaveBtn').addEventListener('click', save);
  container.querySelector('#rulesEditorReset').addEventListener('click', resetToFile);

  ['#ruleFieldInput', '#ruleOriginInput', '#ruleTargetInput'].forEach((sel) => {
    container.querySelector(sel).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addRow();
      }
    });
  });
}

/** Carrega as regras da entidade informada (salvas localmente, ou do arquivo) para edição. */
async function loadRulesEditorForEntity(entityName) {
  currentEntityName = entityName;
  usingSaved = hasSavedRules(entityName);
  const rules = await resolveRulesForEntity(entityName, { useRules: true }, {});
  rows = rulesToRows(rules);
  renderRulesEditorUI();
}

/** Regras atualmente no editor (inclusive alterações ainda não salvas) — usadas ao iniciar a validação. */
function getCurrentRules() {
  if (!currentEntityName) return null;
  return rowsToRules(currentEntityName, rows);
}

function rulesToRows(rules) {
  const out = [];
  for (const [field, mapping] of Object.entries(rules?.fieldMappings || {})) {
    for (const [origin, target] of Object.entries(mapping.map || {})) {
      out.push({ field, origin, target: Array.isArray(target) ? target.join(', ') : String(target ?? '') });
    }
  }
  return out;
}

function rowsToRules(entityName, rowList) {
  const fieldMappings = {};
  for (const row of rowList) {
    if (!row.field || !row.origin) continue;
    if (!fieldMappings[row.field]) fieldMappings[row.field] = { map: {} };
    const targets = row.target.split(',').map((t) => t.trim()).filter(Boolean);
    fieldMappings[row.field].map[row.origin] = targets.length > 1 ? targets : targets[0] ?? null;
  }
  return { table: entityName, fieldMappings };
}

function addRow() {
  const fieldInput = container.querySelector('#ruleFieldInput');
  const originInput = container.querySelector('#ruleOriginInput');
  const targetInput = container.querySelector('#ruleTargetInput');

  const field = fieldInput.value.trim().toUpperCase();
  const origin = originInput.value.trim();
  const target = targetInput.value.trim();

  if (!field || !origin || !target) {
    alert('Preencha campo, valor de origem e valor de destino para adicionar a regra.');
    return;
  }

  rows.push({ field, origin, target });
  fieldInput.value = '';
  originInput.value = '';
  targetInput.value = '';
  fieldInput.focus();
  renderRulesEditorUI();
}

function removeRow(index) {
  rows.splice(index, 1);
  renderRulesEditorUI();
}

function save() {
  if (!currentEntityName) return;
  saveRules(currentEntityName, rowsToRules(currentEntityName, rows));
  usingSaved = true;
  renderRulesEditorUI();
  alert(`Regras salvas para ${currentEntityName} neste navegador. Serão usadas automaticamente nas próximas validações desta entidade.`);
}

async function resetToFile() {
  if (!currentEntityName) return;
  clearSavedRules(currentEntityName);
  await loadRulesEditorForEntity(currentEntityName);
}

function renderRulesEditorUI() {
  const status = container.querySelector('#rulesEditorStatus');
  status.textContent = usingSaved
    ? `📌 Usando regras salvas por você neste navegador para ${currentEntityName}.`
    : `Usando regras do arquivo rules/${currentEntityName}.json (vazio se o arquivo não existir).`;

  const rowsContainer = container.querySelector('#rulesEditorRows');
  if (!rows.length) {
    rowsContainer.innerHTML = '<p class="hint">Nenhuma regra De/Para configurada ainda para esta entidade.</p>';
    return;
  }

  rowsContainer.innerHTML = `
    <table class="rules-editor__table">
      <thead><tr><th>Campo</th><th>Origem</th><th>Destino</th><th></th></tr></thead>
      <tbody>
        ${rows
          .map(
            (r, i) => `
          <tr>
            <td class="mono">${escapeHtml(r.field)}</td>
            <td class="mono">${escapeHtml(r.origin)}</td>
            <td class="mono">${escapeHtml(r.target)}</td>
            <td><button type="button" data-index="${i}" class="rules-editor__remove" aria-label="Remover regra">×</button></td>
          </tr>`
          )
          .join('')}
      </tbody>
    </table>
  `;
  rowsContainer.querySelectorAll('.rules-editor__remove').forEach((btn) => {
    btn.addEventListener('click', () => removeRow(Number(btn.dataset.index)));
  });
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------------------------------------------------------------------------
// upload controller (tela 1)
// ---------------------------------------------------------------------------
// ui/uploadController.js
// -----------------------------------------------------------------------------
// Tela 1: tipo de comparação, entidade (com suporte a nome customizado),
// regras De/Para (editor embutido), regras de valor fixo, filtro de campos
// (com favoritos por tabela) e origem dos dados. Ao clicar em "Iniciar
// validação", resolve tudo (inclusive as regras — que precisam ser
// resolvidas AQUI, na thread principal, porque usam localStorage) e delega
// ao Web Worker.
// -----------------------------------------------------------------------------


let comparisonTypes = {};
let entities = {};
let favoriteFields = {};
let fieldFilterInput = null;
let fixedRulesInput = null;
let lastEntityName = null; // usado para detectar troca de entidade e limpar filtros/regras da anterior

async function initUploadController({ onStart }) {
  comparisonTypes = COMPARISON_TYPES;
  entities = ENTITIES;
  favoriteFields = FAVORITE_FIELDS;

  populateSelect('comparisonType', comparisonTypes, (key, cfg) => `${cfg.label}`);
  populateSelect('entityName', entities, (key, cfg) => `${key} — ${cfg.label}`, { extra: { CUSTOM: 'Outra entidade (nome e chave manuais)' } });

  buildSourceForm('origin', 'Origem');
  buildSourceForm('dest', 'Destino');

  fieldFilterInput = createTagInput(document.getElementById('fieldFilterContainer'));
  document.getElementById('clearFieldFilterBtn').addEventListener('click', () => fieldFilterInput.setValues([]));

  fixedRulesInput = createFixedRulesInput(document.getElementById('fixedRulesContainer'));

  initRulesEditor(document.getElementById('rulesEditorContainer'));

  document.getElementById('comparisonType').addEventListener('change', onConfigChanged);
  document.getElementById('entityName').addEventListener('change', onConfigChanged);
  document.getElementById('customEntityName').addEventListener('blur', onConfigChanged);
  document.getElementById('reloadRulesBtn').addEventListener('click', onConfigChanged);
  document.getElementById('startBtn').addEventListener('click', () => handleStart(onStart));

  await onConfigChanged();
}

async function fetchJson(url) {
  let response;
  try {
    response = await fetch(url);
  } catch (err) {
    throw new Error(`Não foi possível carregar ${url} (${err.message}).`);
  }
  if (!response.ok) {
    throw new Error(`Falha ao carregar ${url}: HTTP ${response.status} ${response.statusText}.`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error(`${url} não retornou um JSON válido.`);
  }
}

function populateSelect(id, dict, labelFn, { extra } = {}) {
  const select = document.getElementById(id);
  select.innerHTML = '';
  for (const [key, cfg] of Object.entries(dict)) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = labelFn(key, cfg);
    select.appendChild(opt);
  }
  if (extra) {
    for (const [key, label] of Object.entries(extra)) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = label;
      select.appendChild(opt);
    }
  }
}

/** Nome efetivo da entidade — considera o nome customizado quando "Outra entidade" está selecionada. */
function getEffectiveEntityName() {
  const selected = document.getElementById('entityName').value;
  if (selected !== 'CUSTOM') return selected;
  const custom = document.getElementById('customEntityName').value.trim().toUpperCase();
  return custom || 'CUSTOM';
}

function getEffectiveEntityConfig(entityName) {
  const selected = document.getElementById('entityName').value;
  if (selected !== 'CUSTOM') return entities[selected] || null;
  const raw = document.getElementById('customKeyFields').value.trim();
  return raw ? { primaryKey: raw.split(',').map((s) => s.trim()).filter(Boolean) } : null;
}

/** Roda sempre que tipo de comparação, entidade ou nome customizado mudam. */
async function onConfigChanged() {
  toggleCustomFields();

  const entityName = getEffectiveEntityName();

  // Trocou de entidade de verdade (não só o tipo de comparação) -> os filtros
  // de campo e as regras de valor fixo eram específicos da entidade anterior,
  // então não fazem sentido continuar aplicados na nova (ex.: filtro de campo
  // "VKORG" configurado para KNVV não deveria "vazar" pra uma validação de KNA1).
  if (lastEntityName !== null && entityName !== lastEntityName) {
    fieldFilterInput.setValues([]);
    fixedRulesInput.setValues({});
  }
  lastEntityName = entityName;

  updateFavoriteFieldChips();

  const comparisonType = comparisonTypes[document.getElementById('comparisonType').value];
  const hint = document.getElementById('rulesHint');

  const rulesPanel = document.getElementById('rulesEditorPanel');
  if (!comparisonType?.useRules) {
    hint.textContent = '— Comparação literal: nenhuma regra De/Para será carregada.';
    hint.className = 'hint';
    rulesPanel.style.display = 'none';
    return;
  }

  hint.textContent = '✓ Este tipo de comparação usa regras De/Para (DexPara) — configure abaixo, se precisar.';
  hint.className = 'hint hint--active';
  rulesPanel.style.display = 'block';

  try {
    await loadRulesEditorForEntity(entityName);
  } catch (err) {
    logger.warn(`Não foi possível carregar regras para ${entityName}: ${err.message}`);
  }
}

function toggleCustomFields() {
  const isCustom = document.getElementById('entityName').value === 'CUSTOM';
  document.getElementById('customKeyRow').style.display = isCustom ? 'flex' : 'none';
}

function updateFavoriteFieldChips() {
  const entityName = getEffectiveEntityName();
  const container = document.getElementById('favoriteFieldsContainer');
  const favorites = favoriteFields[entityName];

  if (!favorites || !favorites.length) {
    container.innerHTML = '';
    return;
  }

  container.innerHTML = `
    <span class="favorite-fields__label">Favoritos de ${entityName}:</span>
    ${favorites.map((f) => `<button type="button" class="favorite-chip" data-field="${f}">${f}</button>`).join('')}
    <button type="button" id="addAllFavoritesBtn" class="favorite-chip favorite-chip--all">+ Adicionar todos</button>
  `;
  container.querySelectorAll('.favorite-chip[data-field]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const current = fieldFilterInput.getValues();
      if (!current.some((v) => v.toUpperCase() === btn.dataset.field)) {
        fieldFilterInput.setValues([...current, btn.dataset.field]);
      }
    });
  });
  document.getElementById('addAllFavoritesBtn').addEventListener('click', () => {
    const current = fieldFilterInput.getValues();
    const currentUpper = new Set(current.map((v) => v.toUpperCase()));
    const merged = [...current, ...favorites.filter((f) => !currentUpper.has(f.toUpperCase()))];
    fieldFilterInput.setValues(merged);
  });
}

function buildSourceForm(prefix, label) {
  const container = document.getElementById(`${prefix}Source`);
  container.innerHTML = `
    <h3>${label}</h3>
    <label>Tipo de origem
      <select id="${prefix}Type">
        <option value="excel">Arquivo Excel (.xlsx)</option>
        <option value="csv">Arquivo CSV</option>
        <option value="api">API REST (GET)</option>
      </select>
    </label>
    <div id="${prefix}Fields"></div>
  `;
  const typeSelect = container.querySelector(`#${prefix}Type`);
  typeSelect.addEventListener('change', () => renderSourceFields(prefix));
  renderSourceFields(prefix);
}

function renderSourceFields(prefix) {
  const type = document.getElementById(`${prefix}Type`).value;
  const fieldsContainer = document.getElementById(`${prefix}Fields`);

  if (type === 'excel' || type === 'csv') {
    fieldsContainer.innerHTML = `
      <label>Arquivo
        <input type="file" id="${prefix}File" accept="${type === 'excel' ? '.xls,.xlsx' : '.csv'}" />
      </label>
      <label>Coluna de identificador (ID)
        <input type="text" id="${prefix}IdField" placeholder="ex: KUNNR" value="KUNNR" />
      </label>
    `;
  } else {
    fieldsContainer.innerHTML = `
      <label>URL do endpoint (GET)
        <input type="url" id="${prefix}Url" placeholder="https://api.exemplo.com/customers" />
      </label>
      <label>Propriedade do identificador (ID)
        <input type="text" id="${prefix}IdField" placeholder="ex: id ou KUNNR" value="id" />
      </label>
      <label>Caminho do array na resposta (opcional)
        <input type="text" id="${prefix}ArrayPath" placeholder="ex: data.items (deixe vazio se a resposta já é um array)" />
      </label>
    `;
  }
}

function readSource(prefix) {
  const type = document.getElementById(`${prefix}Type`).value;
  const idField = document.getElementById(`${prefix}IdField`).value.trim();
  if (!idField) throw new Error(`Informe a coluna/propriedade de identificador para a ${prefix === 'origin' ? 'origem' : 'destino'}.`);

  if (type === 'excel' || type === 'csv') {
    const file = document.getElementById(`${prefix}File`).files[0];
    if (!file) throw new Error(`Selecione o arquivo de ${prefix === 'origin' ? 'origem' : 'destino'}.`);
    return { type, file, idField };
  }

  const url = document.getElementById(`${prefix}Url`).value.trim();
  if (!url) throw new Error(`Informe a URL da API de ${prefix === 'origin' ? 'origem' : 'destino'}.`);
  const arrayPath = document.getElementById(`${prefix}ArrayPath`).value.trim();
  return { type, url, idField, options: arrayPath ? { arrayPath } : {} };
}

async function handleStart(onStart) {
  try {
    const comparisonTypeKey = document.getElementById('comparisonType').value;
    const comparisonType = comparisonTypes[comparisonTypeKey];
    const entityName = getEffectiveEntityName();
    const entityConfig = getEffectiveEntityConfig(entityName);

    // As regras já foram carregadas no editor (loadRulesEditorForEntity, disparado
    // pelo onConfigChanged) — usamos o estado atual dele (inclusive edições ainda
    // não salvas em localStorage) em vez de buscar de novo.
    const rules = comparisonType.useRules ? getCurrentRules() || (await resolveRulesForEntity(entityName, comparisonType, {})) : null;

    const fixedValueRules = fixedRulesInput.getValues();

    const originSource = readSource('origin');
    const destSource = readSource('dest');
    const fieldFilter = fieldFilterInput.getValues();

    onStart({
      originSource,
      destSource,
      entityName,
      rules,
      fixedValueRules: Object.keys(fixedValueRules).length ? fixedValueRules : null,
      entityConfig,
      fieldFilter: fieldFilter.length ? fieldFilter : null,
    });
  } catch (err) {
    logger.warn(err.message);
    alert(err.message);
  }
}

// ---------------------------------------------------------------------------
// progress controller (tela 2)
// ---------------------------------------------------------------------------
// ui/progressController.js
// -----------------------------------------------------------------------------
// Exibe o progresso do processamento (rodando no Worker): leitura, indexação,
// aplicação de regras, comparação, geração de resultado. Mostra % e tempo
// estimado restante.
// -----------------------------------------------------------------------------

const STAGE_LABELS = {
  import: 'Lendo arquivos/origens...',
  rules: 'Carregando regras De/Para...',
  indexing: 'Indexando registros (Map)...',
  comparing: 'Comparando registros...',
  summarizing: 'Gerando resultados...',
  done: 'Concluído',
};

const STAGE_ORDER = ['import', 'rules', 'indexing', 'comparing', 'summarizing'];

let startedAt = null;

function resetProgress() {
  startedAt = performance.now();
  document.querySelectorAll('.pipeline li').forEach((li) => li.classList.remove('is-active', 'is-done'));
  updateProgress({ stage: 'import', percent: 0 });
}

function updateProgress({ stage, percent }) {
  const bar = document.getElementById('progressBar');
  const label = document.getElementById('progressLabel');
  const eta = document.getElementById('progressEta');

  bar.style.width = `${percent}%`;
  bar.setAttribute('aria-valuenow', String(percent));
  label.textContent = `${STAGE_LABELS[stage] || stage} (${percent}%)`;
  updatePipeline(stage);

  if (percent > 0 && percent < 100 && startedAt) {
    const elapsed = performance.now() - startedAt;
    const estimatedTotal = (elapsed / percent) * 100;
    const remaining = Math.max(0, estimatedTotal - elapsed);
    eta.textContent = `Tempo estimado restante: ${formatSeconds(remaining)}`;
  } else if (percent >= 100) {
    eta.textContent = `Concluído em ${formatSeconds(performance.now() - startedAt)}`;
  }
}

function updatePipeline(stage) {
  const currentIndex = STAGE_ORDER.indexOf(stage);
  document.querySelectorAll('.pipeline li').forEach((li) => {
    const idx = STAGE_ORDER.indexOf(li.dataset.stage);
    li.classList.toggle('is-done', idx < currentIndex || stage === 'done');
    li.classList.toggle('is-active', idx === currentIndex && stage !== 'done');
  });
}

function formatSeconds(ms) {
  const s = ms / 1000;
  return s < 1 ? '< 1s' : `${s.toFixed(1)}s`;
}

// ---------------------------------------------------------------------------
// dashboard: cards, gráficos, tabelas, validação manual
// ---------------------------------------------------------------------------
// dashboard/cards.js
// -----------------------------------------------------------------------------
// Cards de indicadores, organizados em 3 grupos (Cobertura / Qualidade /
// Performance) para leitura rápida, mais um banner-herói no topo com o
// veredito geral em uma frase — a ideia é que dê pra "bater o olho" e
// entender a situação sem precisar ler todos os números.
// -----------------------------------------------------------------------------

function renderHeroBanner(container, result) {
  const { summary } = result;
  const rate = summary.clientSuccessRate;
  const comparedClients = summary.clientsValid + summary.clientsWithError;
  let tone, icon, verdict;

  if (rate >= 98) {
    tone = 'ok';
    icon = '✓';
    verdict = 'Migração consistente';
  } else if (rate >= 85) {
    tone = 'warn';
    icon = '!';
    verdict = 'Atenção — divergências pontuais';
  } else {
    tone = 'error';
    icon = '✕';
    verdict = 'Revisão necessária — divergências relevantes';
  }

  const unmatchedNote = summary.clientsUnmatched
    ? ` · ${fmt(summary.clientsUnmatched)} cliente(s) sem correspondência (fora desse cálculo)`
    : '';

  container.className = `hero-banner hero-banner--${tone}`;
  container.innerHTML = `
    <span class="hero-banner__icon">${icon}</span>
    <div class="hero-banner__text">
      <strong>${verdict}</strong>
      <span>${fmt(summary.clientsValid)} de ${fmt(comparedClients)} clientes comparados são válidos (${rate}%)${unmatchedNote}</span>
    </div>
  `;
}

function renderFieldFilterBanner(container, result) {
  if (result.appliedFieldFilter?.length) {
    container.innerHTML = `<strong>Campos analisados (filtro aplicado):</strong> ${result.appliedFieldFilter.join(', ')}`;
  } else {
    container.innerHTML = `<strong>Campos analisados:</strong> todos os campos comuns entre origem e destino (${result.fieldsAnalyzed.length})`;
  }
  container.style.display = 'block';
}

function renderCoverageCards(container, result) {
  const { summary } = result;
  renderCards(container, [
    { label: 'Registros na origem', value: fmt(summary.originRecordCount) },
    { label: 'Registros no destino', value: fmt(summary.destRecordCount) },
    {
      label: 'Clientes sem correspondência',
      value: fmt(summary.clientsUnmatched),
      tone: summary.clientsUnmatched ? 'warn' : 'ok',
    },
  ]);
}

function renderQualityCards(container, result) {
  const { summary } = result;
  renderCards(container, [
    { label: 'Clientes válidos', value: fmt(summary.clientsValid), tone: 'ok' },
    { label: 'Clientes com divergência', value: fmt(summary.clientsWithError), tone: summary.clientsWithError ? 'error' : 'ok' },
    { label: 'Campos com erro (distintos)', value: fmt(summary.fieldsWithErrorsCount), tone: summary.fieldsWithErrorsCount ? 'error' : 'ok' },
    {
      label: 'Taxa de sucesso dos clientes',
      value: `${summary.clientSuccessRate}%`,
      tone: summary.clientSuccessRate >= 95 ? 'ok' : summary.clientSuccessRate >= 80 ? 'warn' : 'error',
      big: true,
    },
  ]);
}

function renderPerformanceCards(container, result) {
  const { summary, dexPara } = result;
  renderCards(container, [
    { label: 'Tempo de processamento', value: formatDuration(summary.elapsedMs) },
    { label: 'Resolvido via DexPara', value: dexPara.used ? `${dexPara.percentResolvedByDexPara}%` : 'não aplicável' },
    { label: 'Clientes com DexPara', value: fmt(summary.clientsWithDexPara), tone: summary.clientsWithDexPara ? 'ok' : 'neutral' },
  ]);
}

function renderCards(container, cards) {
  container.innerHTML = cards
    .map(
      (c) => `
      <div class="card card--${c.tone || 'neutral'} ${c.big ? 'card--big' : ''}">
        <span class="card__value">${c.value}</span>
        <span class="card__label">${c.label}</span>
      </div>`
    )
    .join('');
}

function fmt(n) {
  return Number(n).toLocaleString('pt-BR');
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

// dashboard/charts.js
// -----------------------------------------------------------------------------
// Dashboard: um gráfico circular (clientes válidos x com divergência) e um
// gráfico de barras (campos com erro, ordenado do mais crítico ao menos
// crítico, colorido por severidade) — substitui o antigo "Plano de ação":
// a barra já mostra visualmente onde focar a correção. Ao passar o mouse
// numa barra, o tooltip explica o que aquele campo técnico significa no SAP
// (dashboard/fieldDictionary.js).
// -----------------------------------------------------------------------------


const palette = {
  ok: '#34C77B',
  error: '#F2545B',
  text: '#8FA3B3',
  grid: 'rgba(232, 237, 242, 0.08)',
};

const instances = new Map();

function renderChart(canvasId, config) {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return null;
  if (instances.has(canvasId)) instances.get(canvasId).destroy();
  const chart = new Chart(canvas, { ...config, plugins: [ChartDataLabels] });
  instances.set(canvasId, chart);
  return chart;
}

/** Único gráfico do dashboard: clientes válidos x clientes com divergência. */
function renderClientsChart(canvasId, summary) {
  const total = summary.clientsValid + summary.clientsWithError;
  return renderChart(canvasId, {
    type: 'doughnut',
    data: {
      labels: ['Clientes válidos', 'Clientes com divergência'],
      datasets: [
        {
          data: [summary.clientsValid, summary.clientsWithError],
          backgroundColor: [palette.ok, palette.error],
          borderWidth: 0,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '58%',
      plugins: {
        legend: { position: 'bottom', labels: { color: palette.text, font: { family: 'Inter, sans-serif', size: 13 }, padding: 14 } },
        datalabels: {
          color: '#0E1620',
          font: { weight: '700', size: 15 },
          formatter: (value) => {
            if (!value) return '';
            const pct = total ? Math.round((value / total) * 100) : 0;
            return [value.toLocaleString('pt-BR'), `(${pct}%)`];
          },
        },
      },
    },
  });
}

/**
 * Gráfico de barras: campos com erro, ordenado do mais crítico ao menos
 * crítico (já vem ordenado assim em topCriticalFields — por quantidade de
 * CLIENTES afetados). Cor muda de âmbar (menos crítico) a vermelho forte
 * (mais crítico) conforme a gravidade relativa.
 */
function renderCriticalFieldsChart(canvasId, topCriticalFields) {
  const canvas = document.getElementById(canvasId);
  const outerCard = canvas?.closest('.chart-single, .chart-card, .chart-wide');
  const wrapperEl = canvas?.parentElement; // .chart-wrapper — controla a altura via CSS

  if (!topCriticalFields.length) {
    if (canvas) canvas.style.display = 'none';
    if (outerCard) {
      let empty = outerCard.querySelector('.chart-empty-note');
      if (!empty) {
        empty = document.createElement('p');
        empty.className = 'chart-empty-note';
        outerCard.appendChild(empty);
      }
      empty.textContent = 'Nenhum campo com erro — nada para mostrar aqui. 🎉';
    }
    return null;
  }
  if (canvas) canvas.style.display = '';
  outerCard?.querySelector('.chart-empty-note')?.remove();

  // Altura dinâmica: o gráfico mostra TODOS os campos com erro, sem limite —
  // cada barra precisa de espaço vertical mínimo pra não ficar espremida.
  if (wrapperEl) {
    const heightPerField = 34;
    const minHeight = 220;
    wrapperEl.style.height = `${Math.max(minHeight, topCriticalFields.length * heightPerField)}px`;
  }

  const maxAffected = Math.max(...topCriticalFields.map((f) => f.affectedRecords));
  const labels = topCriticalFields.map((f) => f.field);
  const values = topCriticalFields.map((f) => f.affectedRecords);
  const colors = values.map((v) => severityColor(v, maxAffected));

  return renderChart(canvasId, {
    type: 'bar',
    data: {
      labels,
      datasets: [{ data: values, backgroundColor: colors, borderRadius: 4, maxBarThickness: 28 }],
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        datalabels: {
          anchor: 'end',
          align: 'end',
          color: '#E7EDF3',
          font: { weight: '700', size: 12 },
          formatter: (value) => `${value.toLocaleString('pt-BR')} cliente(s)`,
        },
        tooltip: {
          backgroundColor: '#172431',
          borderColor: '#2A3B4A',
          borderWidth: 1,
          padding: 12,
          displayColors: false,
          titleFont: { family: 'JetBrains Mono, monospace', size: 13, weight: '700' },
          titleColor: '#2DD4BF',
          bodyFont: { family: 'Inter, sans-serif', size: 12 },
          bodyColor: '#E7EDF3',
          callbacks: {
            title: (items) => items[0]?.label || '',
            label: (item) => `${item.formattedValue} cliente(s) afetado(s) por erro nesse campo`,
            afterLabel: (item) => {
              const info = getFieldInfo(item.label);
              if (!info) return ['(campo não catalogado no dicionário SAP)'];
              return ['', ...wrapText(`${info.label}: ${info.description}`, 44)];
            },
          },
        },
      },
      scales: {
        x: { beginAtZero: true, grid: { color: palette.grid }, ticks: { color: palette.text, precision: 0 } },
        y: { grid: { display: false }, ticks: { color: '#E7EDF3', font: { family: 'JetBrains Mono, monospace', size: 12 } } },
      },
    },
  });
}

/** Interpola de âmbar (menos crítico) até vermelho forte (mais crítico). */
function severityColor(value, maxValue) {
  const ratio = maxValue > 0 ? value / maxValue : 0;
  const from = { r: 245, g: 185, b: 66 }; // âmbar
  const to = { r: 179, g: 38, b: 30 }; // vermelho forte
  const r = Math.round(from.r + (to.r - from.r) * ratio);
  const g = Math.round(from.g + (to.g - from.g) * ratio);
  const b = Math.round(from.b + (to.b - from.b) * ratio);
  return `rgb(${r}, ${g}, ${b})`;
}

/** Quebra um texto em várias linhas (o tooltip do Chart.js não quebra sozinho). */
function wrapText(text, maxCharsPerLine) {
  const words = text.split(' ');
  const lines = [];
  let current = '';
  for (const word of words) {
    if ((current + ' ' + word).trim().length > maxCharsPerLine) {
      lines.push(current.trim());
      current = word;
    } else {
      current = `${current} ${word}`.trim();
    }
  }
  if (current) lines.push(current);
  return lines;
}

// dashboard/divergenceTable.js
// -----------------------------------------------------------------------------
// Tabela de divergências com busca por texto (valor), filtro por CAMPO, filtro
// por TIPO (campo vazio / diferença de valor), botão "Validar" por linha
// (resolve SÓ aquela divergência específica — cliente+campo+linha, nunca as
// outras divergências do mesmo cliente), e dois botões de validação em massa
// (todos os filtrados / todos sem filtro nenhum).
//
// O estado do filtro (busca, campo, tipo, página) é preservado entre
// re-renderizações via `preserveState` — necessário porque validar uma
// divergência força o dashboard inteiro a re-renderizar, e o filtro não pode
// "sumir" nessa hora nem voltar a mostrar a lista inteira.
// -----------------------------------------------------------------------------

const PAGE_SIZE = 50;

const TYPE_FILTERS = {
  all: () => true,
  empty: (d) => d.isEmpty,
  valueDiff: (d) => !d.isEmpty,
};

function initDivergenceTable({
  searchInput,
  typeFilterSelect,
  fieldFilterSelect,
  tableBody,
  pagination,
  divergences,
  isManuallyValidated,
  onToggleValidate,
  onFilterChange,
  preserveState,
}) {
  let filtered = divergences;
  let page = preserveState?.page || 1;

  // Popula o filtro de campo dinamicamente com os campos que realmente
  // aparecem nas divergências atuais.
  if (fieldFilterSelect) {
    const distinctFields = [...new Set(divergences.map((d) => d.field))].sort();
    const desired = preserveState?.field ?? fieldFilterSelect.value ?? 'all';
    fieldFilterSelect.innerHTML =
      '<option value="all">Todos os campos</option>' + distinctFields.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`).join('');
    fieldFilterSelect.value = distinctFields.includes(desired) ? desired : 'all';
  }
  if (preserveState?.search !== undefined) searchInput.value = preserveState.search;
  if (preserveState?.type !== undefined && typeFilterSelect) typeFilterSelect.value = preserveState.type;

  function currentFilterState() {
    return {
      search: searchInput.value,
      type: typeFilterSelect ? typeFilterSelect.value : 'all',
      field: fieldFilterSelect ? fieldFilterSelect.value : 'all',
      page,
    };
  }

  function computeFiltered() {
    const term = searchInput.value.trim().toUpperCase();
    const typeKey = typeFilterSelect ? typeFilterSelect.value : 'all';
    const fieldKey = fieldFilterSelect ? fieldFilterSelect.value : 'all';
    const typePredicate = TYPE_FILTERS[typeKey] || TYPE_FILTERS.all;

    return divergences.filter((d) => {
      if (fieldKey !== 'all' && d.field !== fieldKey) return false;
      if (!typePredicate(d)) return false;
      if (!term) return true;
      return (
        d.id.toUpperCase().includes(term) ||
        d.field.toUpperCase().includes(term) ||
        String(d.origin).toUpperCase().includes(term) ||
        String(d.dest).toUpperCase().includes(term)
      );
    });
  }

  /** Chamado quando o usuário MUDA um filtro de verdade — volta pra página 1. */
  function applyAsNewFilter() {
    filtered = computeFiltered();
    page = 1;
    render();
    if (onFilterChange) onFilterChange();
  }

  /** Chamado num re-render (ex.: depois de validar) — reaplica o MESMO filtro, sem resetar nada. */
  function reapplyKeepingPage() {
    filtered = computeFiltered();
    render();
  }

  function render() {
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    page = Math.min(page, totalPages);
    const start = (page - 1) * PAGE_SIZE;
    const pageItems = filtered.slice(start, start + PAGE_SIZE);

    tableBody.innerHTML =
      pageItems
        .map((d) => {
          const validated = d.manuallyValidated || (isManuallyValidated && isManuallyValidated(d.divKey));
          return `
        <tr class="${validated ? 'row--resolved' : ''}">
          <td class="mono">${escapeHtml(d.id)}</td>
          <td>${escapeHtml(d.field)}</td>
          <td>${escapeHtml(String(d.origin ?? ''))}</td>
          <td>${escapeHtml(String(d.dest ?? ''))}</td>
          <td>${validated ? '<span class="status-pill status-pill--resolved">Validado manualmente</span>' : '<span class="status-pill status-pill--error">Erro</span>'}</td>
          <td>
            <button type="button" class="btn-validate ${validated ? 'btn-validate--undo' : ''}" data-key="${escapeHtml(d.divKey)}">
              ${validated ? '↺ Desfazer campo' : '✓ Validar campo'}
            </button>
          </td>
        </tr>`;
        })
        .join('') || `<tr><td colspan="6" class="empty-row">Nenhuma divergência encontrada com esse filtro.</td></tr>`;

    pagination.innerHTML = `
      <button data-action="prev" ${page <= 1 ? 'disabled' : ''}>&larr; Anterior</button>
      <span>Página ${page} de ${totalPages} · ${filtered.length.toLocaleString('pt-BR')} de ${divergences.length.toLocaleString('pt-BR')} registros</span>
      <button data-action="next" ${page >= totalPages ? 'disabled' : ''}>Próxima &rarr;</button>
    `;

    if (onToggleValidate) {
      tableBody.querySelectorAll('.btn-validate').forEach((btn) => {
        btn.addEventListener('click', () => onToggleValidate(btn.dataset.key));
      });
    }
  }

  searchInput.addEventListener('input', applyAsNewFilter);
  if (typeFilterSelect) typeFilterSelect.addEventListener('change', applyAsNewFilter);
  if (fieldFilterSelect) fieldFilterSelect.addEventListener('change', applyAsNewFilter);
  pagination.addEventListener('click', (e) => {
    const action = e.target?.dataset?.action;
    if (action === 'prev') page--;
    if (action === 'next') page++;
    render();
  });

  reapplyKeepingPage(); // estado inicial — respeita preserveState em vez de sempre voltar pra página 1/sem filtro

  return {
    getFilterState: currentFilterState,
    /** Chaves (divKey) das divergências que estão passando pelo filtro ATUAL — usado por "validar filtrados". */
    getFilteredDivKeys: () => filtered.map((d) => d.divKey),
    /** Chaves (divKey) de TODAS as divergências, ignorando filtro — usado por "validar todos". */
    getAllDivKeys: () => divergences.map((d) => d.divKey),
  };
}

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// dashboard/validatedTable.js
// -----------------------------------------------------------------------------
// Aba "Clientes validados" — mostra, campo a campo, os valores que passaram
// na validação e COMO passaram: igual, DexPara, valor fixo, ou validado
// manualmente. Complementa a tabela de divergências (que só mostra o que
// deu errado) — aqui é a prova do que bateu certo.
// -----------------------------------------------------------------------------

const VALIDATED_PAGE_SIZE = 50;

const SOURCE_LABELS = {
  literal: 'Igual',
  dexpara: 'DexPara',
  valorFixo: 'Valor fixo',
  manual: 'Manual',
};

// Cores por tipo de validação: igual = verde, DexPara = amarelo,
// valor fixo = azul, manual = teal (mesma cor usada em "Validado manualmente"
// na tabela de divergências).
const SOURCE_PILL_CLASS = {
  literal: 'ok',
  dexpara: 'dexpara',
  valorFixo: 'info',
  manual: 'resolved',
};

const VALIDATION_FILTERS = {
  all: () => true,
  literal: (r) => r.source === 'literal',
  dexpara: (r) => r.source === 'dexpara',
  valorFixo: (r) => r.source === 'valorFixo',
  manual: (r) => r.source === 'manual',
};

/**
 * Achata TODOS os campos que passaram na validação (visão por CAMPO, não por
 * cliente): percorre validRecords (registros 100% válidos), invalidRecords
 * (registros que AINDA têm algum campo com erro — mas os campos que já
 * bateram entram aqui do mesmo jeito) e manuallyResolvedRecords. Um campo
 * aparece aqui assim que ELE estiver certo, mesmo que o cliente/registro
 * ainda tenha outro campo pendente em outro lugar.
 */
function buildValidatedRows(result) {
  const rows = [];
  const allRecords = [...(result.validRecords || []), ...(result.invalidRecords || []), ...(result.manuallyResolvedRecords || [])];
  for (const r of allRecords) {
    for (const f of r.fields || []) {
      if (f.status === 'error') continue; // só os campos que passaram — o que ainda está errado já aparece na tabela de divergências
      rows.push({ id: r.id, field: f.field, origin: f.origin, dest: f.dest, source: f.source || 'literal' });
    }
  }
  return rows;
}

function initValidatedTable({ searchInput, sourceFilterSelect, tableBody, pagination, rows, preserveState }) {
  let filtered = rows;
  let page = preserveState?.page || 1;

  if (preserveState?.search !== undefined) searchInput.value = preserveState.search;
  if (preserveState?.source !== undefined && sourceFilterSelect) sourceFilterSelect.value = preserveState.source;

  function currentFilterState() {
    return { search: searchInput.value, source: sourceFilterSelect ? sourceFilterSelect.value : 'all', page };
  }

  function computeFiltered() {
    const term = searchInput.value.trim().toUpperCase();
    const key = sourceFilterSelect ? sourceFilterSelect.value : 'all';
    const predicate = VALIDATION_FILTERS[key] || VALIDATION_FILTERS.all;
    return rows.filter((r) => {
      if (!predicate(r)) return false;
      if (!term) return true;
      return (
        r.id.toUpperCase().includes(term) ||
        r.field.toUpperCase().includes(term) ||
        String(r.origin).toUpperCase().includes(term) ||
        String(r.dest).toUpperCase().includes(term)
      );
    });
  }

  function applyAsNewFilter() {
    filtered = computeFiltered();
    page = 1;
    render();
  }

  function render() {
    const totalPages = Math.max(1, Math.ceil(filtered.length / VALIDATED_PAGE_SIZE));
    page = Math.min(page, totalPages);
    const start = (page - 1) * VALIDATED_PAGE_SIZE;
    const pageItems = filtered.slice(start, start + VALIDATED_PAGE_SIZE);

    tableBody.innerHTML =
      pageItems
        .map(
          (r) => `
      <tr>
        <td class="mono">${escapeHtml(r.id)}</td>
        <td>${escapeHtml(r.field)}</td>
        <td>${escapeHtml(String(r.origin ?? ''))}</td>
        <td>${escapeHtml(String(r.dest ?? ''))}</td>
        <td><span class="status-pill status-pill--${SOURCE_PILL_CLASS[r.source] || 'ok'}">${SOURCE_LABELS[r.source] || r.source}</span></td>
      </tr>`
        )
        .join('') || `<tr><td colspan="5" class="empty-row">Nenhum registro validado encontrado com esse filtro.</td></tr>`;

    pagination.innerHTML = `
      <button data-action="prev" ${page <= 1 ? 'disabled' : ''}>&larr; Anterior</button>
      <span>Página ${page} de ${totalPages} · ${filtered.length.toLocaleString('pt-BR')} de ${rows.length.toLocaleString('pt-BR')} registros</span>
      <button data-action="next" ${page >= totalPages ? 'disabled' : ''}>Próxima &rarr;</button>
    `;
  }

  searchInput.addEventListener('input', applyAsNewFilter);
  if (sourceFilterSelect) sourceFilterSelect.addEventListener('change', applyAsNewFilter);
  pagination.addEventListener('click', (e) => {
    const action = e.target?.dataset?.action;
    if (action === 'prev') page--;
    if (action === 'next') page++;
    render();
  });

  filtered = computeFiltered();
  render();

  return { getFilterState: currentFilterState };
}

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// dashboard/manualValidation.js
// -----------------------------------------------------------------------------
// Botão "Validar campo" na tabela de divergências: quando alguém revisa UMA
// divergência específica (cliente + campo + linha) e decide que está tudo
// certo, pode marcar manualmente como validada.
//
// GRANULARIDADE: por DIVERGÊNCIA (d.divKey = pairKey::campo), nunca por
// cliente inteiro. Um cliente pode ter divergência em VKORG numa linha e em
// NAME1 em outra — validar a de VKORG não pode "vazar" e resolver a de NAME1
// também. Um cliente só passa a contar como "válido" (não aparece mais como
// divergência) quando TODAS as divergências dele estiverem resolvidas.
//
// IMPORTANTE: um campo validado (automaticamente ou manualmente) aparece na
// aba "Clientes validados" assim que ELE é resolvido — não espera o cliente
// inteiro ficar 100% certo. Por isso enriquecemos cada campo dentro de
// invalidRecords individualmente, em vez de mover o registro inteiro de uma
// lista pra outra.
//
// É um estado de SESSÃO (guardado em memória, some se recarregar a página) —
// não é uma correção nos dados, é uma decisão humana registrada por cima do
// resultado automático, então nunca mexemos no `result` original vindo do
// Worker: sempre geramos uma versão "efetiva" derivada.
// -----------------------------------------------------------------------------

function createManualValidationStore() {
  const validated = new Set(); // Set<string> de d.divKey

  return {
    isValidated: (divKey) => validated.has(divKey),
    validate: (divKey) => validated.add(divKey),
    unvalidate: (divKey) => validated.delete(divKey),
    toggle: (divKey) => (validated.has(divKey) ? validated.delete(divKey) : validated.add(divKey)),
    count: () => validated.size,
    all: () => new Set(validated),
    clear: () => validated.clear(),
  };
}

/**
 * Gera uma versão do resultado que reflete as validações manuais — sem
 * mutar o `result` original (o Worker continua sendo a fonte "automática").
 * @param {object} result resultado original de core/validationEngine.js
 * @param {Set<string>} validatedDivKeys chaves (d.divKey) das divergências marcadas como resolvidas
 */
function applyManualValidation(result, validatedDivKeys) {
  if (!validatedDivKeys || validatedDivKeys.size === 0) {
    return { ...result, manuallyValidatedCount: 0 };
  }

  const activeDivergences = [];
  const resolvedDivergences = [];
  for (const d of result.divergences) {
    if (validatedDivKeys.has(d.divKey)) {
      resolvedDivergences.push({ ...d, manuallyValidated: true });
    } else {
      activeDivergences.push(d);
    }
  }

  // Enriquece CADA CAMPO dentro de invalidRecords individualmente: um campo
  // que ERA erro mas teve sua divKey validada manualmente passa a contar
  // como resolvido (status 'ok', source 'manual') — SEM esperar que o
  // registro inteiro fique 100% limpo. É isso que permite a aba "Clientes
  // validados" mostrar cada campo assim que ele é resolvido, mesmo que o
  // cliente ainda tenha outro campo pendente em outro lugar.
  const enrichedInvalidRecords = result.invalidRecords.map((r) => {
    let stillHasError = false;
    const fields = (r.fields || []).map((f) => {
      if (f.status === 'error') {
        const divKey = `${f.pairKey}::${f.field}`;
        if (validatedDivKeys.has(divKey)) {
          return { ...f, status: 'ok', source: 'manual' };
        }
        stillHasError = true;
      }
      return f;
    });
    return { record: { ...r, fields, errorFields: fields.filter((f) => f.status === 'error').length }, stillHasError };
  });

  const activeInvalidRecords = enrichedInvalidRecords.filter((x) => x.stillHasError).map((x) => x.record);
  const manuallyResolvedRecords = enrichedInvalidRecords
    .filter((x) => !x.stillHasError)
    .map((x) => ({ ...x.record, manuallyValidated: true }));

  const clientsStillWithError = new Set(activeDivergences.map((d) => d.id));
  const resolvedClientIds = new Set(resolvedDivergences.map((d) => d.id));
  const clientsManuallyValidated = [...resolvedClientIds].filter((id) => !clientsStillWithError.has(id)).length;

  // Recalcula os campos críticos só com base no que CONTINUA em aberto — uma
  // divergência resolvida manualmente não deveria mais "pesar" no gráfico.
  const fieldMap = new Map();
  for (const d of activeDivergences) {
    if (!fieldMap.has(d.field)) fieldMap.set(d.field, new Set());
    fieldMap.get(d.field).add(d.id);
  }
  const topCriticalFields = [...fieldMap.entries()]
    .map(([field, ids]) => ({ field, affectedRecords: ids.size, error: ids.size, dexpara: 0, ok: 0, successRate: 0 }))
    .sort((a, b) => b.affectedRecords - a.affectedRecords);

  const summary = {
    ...result.summary,
    clientsWithError: Math.max(0, result.summary.clientsWithError - clientsManuallyValidated),
    clientsValid: result.summary.clientsValid + clientsManuallyValidated,
    fieldsWithErrorsCount: topCriticalFields.length,
  };
  summary.clientSuccessRate =
    summary.clientsValid + summary.clientsWithError
      ? Number(((summary.clientsValid / (summary.clientsValid + summary.clientsWithError)) * 100).toFixed(1))
      : 100;

  return {
    ...result,
    divergences: [...activeDivergences, ...resolvedDivergences],
    invalidRecords: activeInvalidRecords,
    manuallyResolvedRecords,
    topCriticalFields,
    summary,
    manuallyValidatedCount: clientsManuallyValidated,
  };
}

// ---------------------------------------------------------------------------
// exporters (ExcelJS)
// ---------------------------------------------------------------------------
// exporters/excelExporter.js
// -----------------------------------------------------------------------------
// Gera os arquivos de saída com formatação profissional (fonte, cor de
// cabeçalho, cor de status por linha, largura de coluna, filtro automático,
// primeira linha congelada) e uma coluna "Tabela" identificando a entidade.
//
// Por que ExcelJS aqui e SheetJS nos importadores? SheetJS (usado para LER
// .xlsx) é ótimo para leitura, mas a versão gratuita não escreve estilos de
// célula (cor/fonte) no arquivo gerado — isso é recurso pago (SheetJS Pro).
// ExcelJS é gratuito/open-source e escreve estilo completo.
// -----------------------------------------------------------------------------

const COLORS = {
  headerDivergencias: 'FFB3261E',
  headerValidos: 'FF1E7A45',
  headerResumo: 'FF12405C',
  headerUnmatched: 'FF8A6D1D',
  headerDexPara: 'FF6B4FA0',
  dexpara: 'FFFFF3CD',
  erro: 'FFFCE0E1',
  parcial: 'FFFFF3CD',
  manual: 'FFE0F0FF',
};

async function exportDivergences(result) {
  const wb = new ExcelJS.Workbook();
  setupWorkbookMeta(wb);

  const sheet = wb.addWorksheet('Divergencias por campo');
  sheet.columns = [
    { header: 'Tabela', key: 'tabela', width: 14 },
    { header: 'ID', key: 'id', width: 16 },
    { header: 'Campo', key: 'campo', width: 20 },
    { header: 'Valor Origem', key: 'origem', width: 22 },
    { header: 'Valor Destino', key: 'destino', width: 22 },
    { header: 'Status', key: 'status', width: 20 },
    { header: 'Mensagem', key: 'mensagem', width: 46 },
    { header: 'Ação', key: 'acao', width: 40 },
  ];
  styleHeader(sheet, COLORS.headerDivergencias);

  result.divergences.forEach((d) => {
    const status = d.manuallyValidated ? 'Validado manualmente' : 'Erro';
    const row = sheet.addRow({
      tabela: result.entityName,
      id: d.id,
      campo: d.field,
      origem: d.origin,
      destino: d.dest,
      status,
      mensagem: d.fixedRuleExpected != null
        ? `Regra de valor fixo: destino deveria ser ${Array.isArray(d.fixedRuleExpected) ? `um de [${d.fixedRuleExpected.join(', ')}]` : `"${d.fixedRuleExpected}"`}.`
        : d.isEmpty
          ? 'Campo vazio em um dos lados.'
          : 'Valores incompatíveis entre origem e destino.',
      acao: d.suggestedAction || '', // pré-preenchido com a sugestão (o destinatário ainda pode editar)
    });
    row.getCell('status').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: d.manuallyValidated ? COLORS.manual : COLORS.erro } };
  });

  if (!result.divergences.length) addEmptyNotice(sheet, 8, 'Nenhuma divergência de campo encontrada — todos os registros pareados bateram integralmente.');
  sheet.autoFilter = { from: 'A1', to: { row: 1, column: sheet.columns.length } };

  const recordSheet = wb.addWorksheet('Registros com divergencia');
  recordSheet.columns = [
    { header: 'Tabela', key: 'tabela', width: 14 },
    { header: 'ID', key: 'id', width: 16 },
    { header: 'Campos verificados', key: 'checked', width: 18 },
    { header: 'Campos OK', key: 'ok', width: 14 },
    { header: 'Campos DexPara', key: 'dexpara', width: 16 },
    { header: 'Campos com erro', key: 'error', width: 16 },
    { header: 'Ação', key: 'acao', width: 40 },
  ];
  styleHeader(recordSheet, COLORS.headerDivergencias);
  result.invalidRecords.forEach((r) => {
    const row = recordSheet.addRow({ tabela: result.entityName, id: r.id, checked: r.fieldsChecked, ok: r.okFields, dexpara: r.dexparaFields, error: r.errorFields, acao: '' });
    row.getCell('error').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.erro } };
  });
  if (!result.invalidRecords.length) addEmptyNotice(recordSheet, 7, 'Nenhum registro com divergência — todos os registros pareados são válidos.');

  await downloadWorkbook(wb, fileName(result, 'divergencias'));
}

async function exportValid(result) {
  const wb = new ExcelJS.Workbook();
  setupWorkbookMeta(wb);

  const manualRecords = result.manuallyResolvedRecords || [];

  const sheet = wb.addWorksheet('Registros validos');
  sheet.columns = [
    { header: 'Tabela', key: 'tabela', width: 14 },
    { header: 'ID', key: 'id', width: 16 },
    { header: 'Status', key: 'status', width: 22 },
    { header: 'Campos validados', key: 'validados', width: 18 },
    { header: 'Campos via DexPara', key: 'dexpara', width: 18 },
    { header: 'Data/Hora', key: 'data', width: 20 },
  ];
  styleHeader(sheet, COLORS.headerValidos);

  const now = new Date().toLocaleString('pt-BR');
  result.validRecords.forEach((r) => {
    sheet.addRow({ tabela: result.entityName, id: r.id, status: 'Válido (automático)', validados: r.fieldsValidated, dexpara: r.dexparaFields || 0, data: now });
  });
  manualRecords.forEach((r) => {
    const row = sheet.addRow({ tabela: result.entityName, id: r.id, status: 'Validado manualmente', validados: r.fieldsChecked, dexpara: r.dexparaFields || 0, data: now });
    row.getCell('status').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.manual } };
  });

  if (!result.validRecords.length && !manualRecords.length) {
    addEmptyNotice(
      sheet,
      6,
      `Nenhum registro ficou 100% válido nesta validação (${result.summary.recordsInvalid} de ${result.summary.comparedPairs} registros comparados têm ao menos 1 campo divergente). Veja o arquivo de divergências para o detalhe — o dashboard conta "campos válidos" separadamente de "registros válidos", por isso os dois números podem ser diferentes.`
    );
  }
  sheet.autoFilter = { from: 'A1', to: { row: 1, column: sheet.columns.length } };

  // Segunda aba: PROVA — o valor de cada campo comparado, origem e destino,
  // linha a linha, pra quem receber a planilha conseguir conferir de verdade.
  const proofSheet = wb.addWorksheet('Campos comparados (prova)');
  proofSheet.columns = [
    { header: 'Tabela', key: 'tabela', width: 14 },
    { header: 'ID', key: 'id', width: 16 },
    { header: 'Campo', key: 'campo', width: 20 },
    { header: 'Valor Origem', key: 'origem', width: 22 },
    { header: 'Valor Destino', key: 'destino', width: 22 },
    { header: 'Status', key: 'status', width: 14 },
  ];
  styleHeader(proofSheet, COLORS.headerValidos);
  const allValidLikeRecords = [...result.validRecords, ...manualRecords];
  for (const r of allValidLikeRecords) {
    for (const f of r.fields || []) {
      const row = proofSheet.addRow({ tabela: result.entityName, id: r.id, campo: f.field, origem: f.origin, destino: f.dest, status: f.status === 'dexpara' ? 'DexPara' : 'OK' });
      if (f.status === 'dexpara') row.getCell('status').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.dexpara } };
    }
  }
  if (!allValidLikeRecords.length) addEmptyNotice(proofSheet, 6, 'Nenhum registro válido para detalhar.');
  proofSheet.autoFilter = { from: 'A1', to: { row: 1, column: proofSheet.columns.length } };

  await downloadWorkbook(wb, fileName(result, 'validos'));
}

async function exportUnmatched(result) {
  const wb = new ExcelJS.Workbook();
  setupWorkbookMeta(wb);

  const sheet = wb.addWorksheet('Clientes sem correspondencia');
  sheet.columns = [
    { header: 'Cliente', key: 'id', width: 16 },
    { header: 'Tabela', key: 'tabela', width: 14 },
    { header: 'Arquivo encontrado', key: 'foundIn', width: 20 },
    { header: 'Arquivo ausente', key: 'missingFrom', width: 20 },
    { header: 'Motivo', key: 'reason', width: 60 },
  ];
  styleHeader(sheet, COLORS.headerUnmatched);

  result.unmatchedClients.forEach((c) => {
    const row = sheet.addRow({
      id: c.id,
      tabela: result.entityName,
      foundIn: c.foundIn,
      missingFrom: c.missingFrom,
      reason: c.reason,
    });
    if (c.missingFrom === 'Parcial') {
      row.getCell('missingFrom').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.parcial } };
    }
  });

  if (!result.unmatchedClients.length) {
    addEmptyNotice(sheet, 5, 'Nenhum cliente sem correspondência — todos os clientes foram encontrados nos dois arquivos.');
  }
  sheet.autoFilter = { from: 'A1', to: { row: 1, column: sheet.columns.length } };

  await downloadWorkbook(wb, fileName(result, 'sem_correspondencia'));
}

async function exportDexPara(result) {
  const wb = new ExcelJS.Workbook();
  setupWorkbookMeta(wb);

  const sheet = wb.addWorksheet('Clientes com DexPara');
  sheet.columns = [
    { header: 'Cliente', key: 'id', width: 16 },
    { header: 'Tabela', key: 'tabela', width: 14 },
    { header: 'Campo', key: 'campo', width: 20 },
    { header: 'Valor Origem', key: 'origem', width: 22 },
    { header: 'Valor Destino Aplicado', key: 'destino', width: 24 },
  ];
  styleHeader(sheet, COLORS.headerDexPara);

  (result.dexParaApplications || []).forEach((d) => {
    sheet.addRow({ id: d.id, tabela: result.entityName, campo: d.field, origem: d.origin, destino: d.dest });
  });

  if (!(result.dexParaApplications || []).length) {
    addEmptyNotice(sheet, 5, 'Nenhuma conversão De/Para foi aplicada nesta validação.');
  }
  sheet.autoFilter = { from: 'A1', to: { row: 1, column: sheet.columns.length } };

  await downloadWorkbook(wb, fileName(result, 'dexpara'));
}

async function exportSummary(result) {
  const { summary, dexPara, topCriticalFields } = result;
  const wb = new ExcelJS.Workbook();
  setupWorkbookMeta(wb);

  const sheet = wb.addWorksheet('Resumo');
  sheet.columns = [
    { header: 'Indicador', key: 'k', width: 38 },
    { header: 'Valor', key: 'v', width: 20 },
  ];
  styleHeader(sheet, COLORS.headerResumo);

  const rows = [
    ['Entidade', result.entityName],
    ['Campos analisados (filtro)', result.appliedFieldFilter ? result.appliedFieldFilter.join(', ') : 'Todos'],
    ['Regras de valor fixo aplicadas', result.appliedFixedRules ? Object.entries(result.appliedFixedRules).map(([f, v]) => `${f}=[${(Array.isArray(v) ? v : [v]).join('|')}]`).join(', ') : 'Nenhuma'],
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
    ['Clientes validados manualmente', result.manuallyValidatedCount || 0],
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
  rows.forEach(([k, v]) => sheet.addRow({ k, v }));

  const criticalSheet = wb.addWorksheet('Campos criticos');
  criticalSheet.columns = [
    { header: 'Campo', key: 'field', width: 22 },
    { header: 'Clientes afetados', key: 'affected', width: 16 },
  ];
  styleHeader(criticalSheet, COLORS.headerResumo);
  topCriticalFields.forEach((f) => {
    const row = criticalSheet.addRow({ field: f.field, affected: f.affectedRecords });
    row.getCell('affected').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.erro } };
  });

  await downloadWorkbook(wb, fileName(result, 'resumo'));
}

// ---------------------------------------------------------------------------
function setupWorkbookMeta(wb) {
  wb.creator = 'Validador de Dados V2';
  wb.created = new Date();
}

function styleHeader(sheet, argbColor) {
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' }, name: 'Calibri', size: 11 };
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: argbColor } };
    cell.alignment = { vertical: 'middle' };
  });
  header.height = 20;
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
}

function addEmptyNotice(sheet, colSpan, message) {
  const row = sheet.addRow([message]);
  sheet.mergeCells(row.number, 1, row.number, colSpan);
  row.getCell(1).font = { italic: true, color: { argb: 'FF5C7284' } };
  row.getCell(1).alignment = { wrapText: true };
}

async function downloadWorkbook(workbook, filename) {
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function fileName(result, prefix) {
  const ts = result.generatedAt.replace(/[:.]/g, '-');
  return `${prefix}_${result.entityName}_${ts}.xlsx`;
}

// ---------------------------------------------------------------------------
// results controller (tela 3)
// ---------------------------------------------------------------------------
// ui/resultsController.js
// -----------------------------------------------------------------------------
// Tela 3: dashboard. Recebe o resultado JÁ PRONTO do Worker — nenhuma
// comparação acontece aqui, só renderização. Mantém o estado de validação
// manual (campos específicos marcados como revisados — não clientes
// inteiros) e o estado dos filtros das tabelas (pra não "sumir" quando o
// dashboard re-renderiza depois de validar algo), e recalcula a versão
// "efetiva" do resultado a cada mudança, sem nunca alterar o resultado
// original do Worker.
// -----------------------------------------------------------------------------


let rawResult = null;
const manualStore = createManualValidationStore();
let divergenceFilterState = null;
let validatedFilterState = null;

function renderResults(result) {
  rawResult = result;
  manualStore.clear(); // novo resultado -> zera validações manuais da rodada anterior
  divergenceFilterState = null;
  validatedFilterState = null;
  render();
}

function render() {
  const effective = applyManualValidation(rawResult, manualStore.all());

  document.getElementById('resultEntity').textContent = effective.entityName;

  renderHeroBanner(document.getElementById('heroBanner'), effective);
  renderFieldFilterBanner(document.getElementById('fieldFilterBanner'), effective);

  renderCoverageCards(document.getElementById('coverageCards'), effective);
  renderQualityCards(document.getElementById('qualityCards'), effective);
  renderPerformanceCards(document.getElementById('performanceCards'), effective);

  renderClientsChart('clientsChart', effective.summary);
  renderCriticalFieldsChart('criticalFieldsChart', effective.topCriticalFields);

  const note = document.getElementById('manualValidationNote');
  const undoAllBtn = document.getElementById('undoAllValidationsBtn');
  if (manualStore.count() > 0) {
    note.style.display = 'block';
    note.innerHTML = `📌 ${manualStore.count()} campo(s) validado(s) manualmente nesta sessão (não persiste ao recarregar a página). Um cliente só sai da lista de divergências quando TODOS os campos dele estiverem resolvidos.`;
    undoAllBtn.style.display = 'inline-block';
    undoAllBtn.textContent = `↺ Desfazer todas as validações manuais (${manualStore.count()})`;
  } else {
    note.style.display = 'none';
    undoAllBtn.style.display = 'none';
  }
  undoAllBtn.onclick = () => {
    if (!manualStore.count()) return;
    if (!confirm(`Confirma desfazer as ${manualStore.count()} validação(ões) manual(is)? Os campos voltam a aparecer como divergência.`)) return;
    manualStore.clear();
    render();
  };

  const divergenceApi = initDivergenceTable({
    searchInput: document.getElementById('divergenceSearch'),
    typeFilterSelect: document.getElementById('divergenceTypeFilter'),
    fieldFilterSelect: document.getElementById('divergenceFieldFilter'),
    tableBody: document.getElementById('divergenceTableBody'),
    pagination: document.getElementById('divergencePagination'),
    divergences: effective.divergences,
    isManuallyValidated: (divKey) => manualStore.isValidated(divKey),
    onToggleValidate: (divKey) => {
      divergenceFilterState = divergenceApi.getFilterState();
      manualStore.toggle(divKey);
      render();
    },
    onFilterChange: () => refreshBulkValidateLabels(),
    preserveState: divergenceFilterState,
  });

  wireBulkValidateButtons(divergenceApi);
  refreshBulkValidateLabels();

  const validatedRows = buildValidatedRows(effective);
  initValidatedTable({
    searchInput: document.getElementById('validatedSearch'),
    sourceFilterSelect: document.getElementById('validatedSourceFilter'),
    tableBody: document.getElementById('validatedTableBody'),
    pagination: document.getElementById('validatedPagination'),
    rows: validatedRows,
    preserveState: validatedFilterState,
  });

  document.getElementById('exportDivergences').onclick = () => exportDivergences(effective).catch(reportExportError);
  document.getElementById('exportValid').onclick = () => exportValid(effective).catch(reportExportError);
  document.getElementById('exportUnmatched').onclick = () => exportUnmatched(effective).catch(reportExportError);
  document.getElementById('exportDexPara').onclick = () => exportDexPara(effective).catch(reportExportError);
  document.getElementById('exportSummary').onclick = () => exportSummary(effective).catch(reportExportError);

  // Fecho local — guarda referência pra refreshBulkValidateLabels() reusar.
  function refreshBulkValidateLabels() {
    const filteredBtn = document.getElementById('validateFilteredBtn');
    const allBtn = document.getElementById('validateAllBtn');
    const filteredKeys = divergenceApi.getFilteredDivKeys();
    const allKeys = divergenceApi.getAllDivKeys();
    filteredBtn.textContent = `✓ Validar todos os campos filtrados (${filteredKeys.length})`;
    filteredBtn.disabled = filteredKeys.length === 0;
    allBtn.textContent = `✓ Validar TODOS os campos com divergência (${allKeys.length})`;
    allBtn.disabled = allKeys.length === 0;
  }
}

/**
 * Liga os 2 botões de validação em massa. IMPORTANTE: as divKeys filtradas
 * são lidas DE NOVO, na hora do clique (via divergenceApi.getFilteredDivKeys()),
 * nunca de uma variável capturada antes — senão o botão valida com base num
 * filtro desatualizado. E cada divKey já identifica uma divergência
 * específica (cliente+campo+linha), então validar em massa nunca "vaza" pra
 * outros campos do mesmo cliente que não estavam no filtro.
 */
function wireBulkValidateButtons(divergenceApi) {
  const filteredBtn = document.getElementById('validateFilteredBtn');
  const allBtn = document.getElementById('validateAllBtn');

  filteredBtn.onclick = () => {
    const keys = divergenceApi.getFilteredDivKeys();
    if (!keys.length) return;
    if (!confirm(`Confirma validar manualmente ${keys.length} campo(s) filtrado(s)? Outros campos com divergência (fora do filtro) permanecem como estão.`)) return;
    keys.forEach((k) => manualStore.validate(k));
    render();
  };

  allBtn.onclick = () => {
    const keys = divergenceApi.getAllDivKeys();
    if (!keys.length) return;
    if (!confirm(`Confirma validar manualmente TODOS os ${keys.length} campo(s) com divergência? Isso ignora qualquer filtro ativo.`)) return;
    keys.forEach((k) => manualStore.validate(k));
    render();
  };
}

function reportExportError(err) {
  console.error('[Validador] Erro ao exportar planilha:', err);
  alert(`Erro ao gerar o arquivo: ${err.message}`);
}


// ---------------------------------------------------------------------------
// bootstrap / app
// ---------------------------------------------------------------------------
const APP_VIEWS = ['view-upload', 'view-progress', 'view-results'];
function showView(id) {
  for (const v of APP_VIEWS) document.getElementById(v).classList.toggle('is-active', v === id);
}

let activeWorker = null;

function startValidation(payload) {
  showView('view-progress');
  resetProgress();

  const workerSourceText = document.getElementById('workerSource').textContent;
  const blob = new Blob([workerSourceText], { type: 'application/javascript' });
  const blobUrl = URL.createObjectURL(blob);
  activeWorker = new Worker(blobUrl);

  activeWorker.onmessage = (event) => {
    const msg = event.data;
    if (msg.type === 'progress') {
      updateProgress(msg);
    } else if (msg.type === 'done') {
      logger.info('Resultado recebido do worker', msg.result.summary);
      renderResults(msg.result);
      showView('view-results');
      activeWorker.terminate();
      URL.revokeObjectURL(blobUrl);
    } else if (msg.type === 'error') {
      alert(`Erro na validação: ${msg.message}`);
      showView('view-upload');
      activeWorker.terminate();
      URL.revokeObjectURL(blobUrl);
    }
  };

  activeWorker.onerror = (err) => {
    logger.error('Erro fatal no worker', err);
    alert(`Erro inesperado ao processar: ${err.message}`);
    showView('view-upload');
  };

  activeWorker.postMessage(payload);
}

document.getElementById('backToUpload').addEventListener('click', () => showView('view-upload'));

window.addEventListener('unhandledrejection', (event) => {
  logger.error('Promise rejeitada sem tratamento:', event.reason);
  showFatalError(event.reason?.message || String(event.reason), { hint: buildHint() });
});
window.addEventListener('error', (event) => {
  logger.error('Erro não tratado:', event.error || event.message);
  showFatalError(event.error?.message || event.message, { hint: buildHint() });
});

function buildHint() {
  return 'Verifique sua conexão com a internet — este app carrega Chart.js, ExcelJS e as bibliotecas de leitura de Excel/CSV via CDN na primeira vez que são usadas.';
}

try {
  initUploadController({ onStart: startValidation });
} catch (err) {
  logger.error('Falha ao inicializar a tela de upload:', err);
  showFatalError(err.message, { hint: buildHint() });
}
