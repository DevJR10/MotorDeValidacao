// utils/errors.js
// -----------------------------------------------------------------------------
// Erros PRECISOS e TRADUZIDOS. Regra de ouro: nunca mostrar "verifique o ID"
// quando o problema real é outro (memória, arquivo corrompido, coluna faltando,
// API fora do ar...). Todo erro que sai do motor vira um AppError com:
//   code    -> identificador estável (usado em testes e logs)
//   params  -> dados reais do problema (colunas encontradas, linhas, MB...)
// E a função describeError() transforma isso em texto em português com:
//   title, message (o que aconteceu), cause (por que), actions (o que fazer)
// e technical (mensagem original, para suporte).
//
// AppError é serializável (code + params + technical): atravessa o
// postMessage do Worker sem perder informação, e o texto em português é
// montado na thread principal.
// -----------------------------------------------------------------------------

export class AppError extends Error {
  constructor(code, params = {}, technical = '') {
    super(technical || code);
    this.name = 'AppError';
    this.code = code;
    this.params = params;
    this.technical = technical;
  }
}

export function serializeError(err, context = {}) {
  const app = err instanceof AppError ? err : translateNativeError(err, context);
  return { code: app.code, params: app.params, technical: app.technical || String(err?.message || err || '') };
}

/** Converte erros nativos (RangeError, DOMException, TypeError de fetch, erros de importadores) em AppError. */
export function translateNativeError(err, context = {}) {
  if (err instanceof AppError) return err;
  const msg = String(err?.message || err || '');
  const name = err?.name || '';
  const code = err?.code;

  // Importador de XLSX em fluxo
  if (typeof code === 'string' && code.startsWith('XLSX_')) {
    return new AppError(code, { sheets: err.sheets, ...context }, msg);
  }
  if (code === 'ABORTED') return new AppError('ABORTED', {}, msg);

  // Memória / limites do V8
  if (
    (name === 'RangeError' && /(invalid (string|array|typed array) length|array buffer allocation|out of memory|maximum call stack)/i.test(msg)) ||
    /out of memory|allocation failed|oom/i.test(msg)
  ) {
    return new AppError('OUT_OF_MEMORY', { ...context }, msg);
  }

  // Arquivo local
  if (name === 'NotReadableError' || /could not be read|permission/i.test(msg) && name === 'DOMException') {
    return new AppError('FILE_READ_FAILED', { ...context }, msg);
  }
  if (name === 'NotFoundError') return new AppError('FILE_READ_FAILED', { ...context, reason: 'notFound' }, msg);

  // Rede / API
  if (name === 'TypeError' && /failed to fetch|networkerror|load failed|network request failed/i.test(msg)) {
    return new AppError('API_NETWORK', { ...context }, msg);
  }
  if (name === 'SyntaxError' && /json/i.test(msg)) return new AppError('API_NOT_JSON', { ...context }, msg);

  // Armazenamento do navegador
  if (name === 'QuotaExceededError' || /quota/i.test(msg)) return new AppError('STORAGE_FULL', { ...context }, msg);

  return new AppError('UNKNOWN', { ...context }, msg);
}

const fmtInt = (n) => Number(n).toLocaleString('pt-BR');
const list = (arr, max = 40) => {
  const a = [...arr];
  return a.length > max ? `${a.slice(0, max).join(', ')} … (+${a.length - max})` : a.join(', ');
};
const sideLabel = (side) => (side === 'origin' ? 'origem' : side === 'dest' ? 'destino' : side || 'arquivo');

/** Procura o nome "parecido" (ignorando maiúsculas/minúsculas e espaços) entre as colunas encontradas. */
export function findSimilarColumn(wanted, columns = []) {
  const norm = (s) => String(s).trim().toUpperCase().replace(/[\s_-]+/g, '');
  const target = norm(wanted);
  return columns.find((c) => norm(c) === target) || null;
}

const SIZE_TIP = 'Use o filtro "Campos para análise" (só as colunas escolhidas são lidas) ou divida o arquivo em partes menores.';

/**
 * @param {{code:string, params?:object, technical?:string}} e
 * @returns {{title:string, message:string, cause?:string, actions:string[], technical:string, code:string}}
 */
export function describeError(e) {
  const p = e.params || {};
  const base = { code: e.code, technical: e.technical || '', actions: [] };
  const side = sideLabel(p.side);

  switch (e.code) {
    case 'ID_COLUMN_MISSING': {
      const similar = findSimilarColumn(p.idField, p.columns);
      return {
        ...base,
        title: `Coluna de ID não encontrada na ${side}`,
        message: `A coluna "${p.idField}" não existe no arquivo de ${side}.`,
        cause: `O arquivo tem ${fmtInt((p.columns || []).length)} coluna(s): ${list(p.columns || [])}.`,
        actions: [
          similar ? `Existe a coluna "${similar}" — ajuste o campo "Coluna de ID" para esse nome (a grafia precisa ser a mesma).` : 'Digite em "Coluna de ID" exatamente o nome de uma das colunas listadas acima.',
        ],
      };
    }
    case 'KEY_COLUMN_MISSING': {
      return {
        ...base,
        title: `Coluna da chave não encontrada na ${side}`,
        message: `As colunas da chave composta ${list(p.fields)} não existem no arquivo de ${side}.`,
        cause: `Colunas encontradas: ${list(p.columns || [])}.`,
        actions: ['Corrija o campo "Colunas da chave" (ou deixe vazio se cada ID tem uma única linha).'],
      };
    }
    case 'FILTER_FIELD_MISSING': {
      const where = p.where === 'both' ? 'nenhum dos dois arquivos' : `o arquivo de ${side}`;
      return {
        ...base,
        title: 'Campo do filtro não encontrado',
        message: `O(s) campo(s) ${list(p.fields)} não existe(m) em ${where}.`,
        cause: `Colunas encontradas: ${list(p.columns || [])}.`,
        actions: ['Confira a grafia do campo em "Campos para análise" (maiúsculas/minúsculas não importam, mas a grafia sim).'],
      };
    }
    case 'NO_COMMON_FIELDS':
      return {
        ...base,
        title: 'Nenhum campo para comparar',
        message: 'Os arquivos de origem e destino não têm nenhuma coluna em comum além do ID.',
        cause: `Origem: ${list(p.originColumns || [], 25)}. Destino: ${list(p.destColumns || [], 25)}.`,
        actions: ['Confirme se os dois arquivos são da mesma tabela e se o cabeçalho está na primeira linha.'],
      };
    case 'NO_ROWS':
      return {
        ...base,
        title: `O arquivo de ${side} não tem dados`,
        message: `Foi lido o cabeçalho (${fmtInt((p.columns || []).length)} colunas), mas não há nenhuma linha de dados abaixo dele.`,
        actions: ['Verifique se o arquivo é o correto e se os dados não estão em outra aba da planilha.'],
      };
    case 'NO_VALID_ROWS':
      return {
        ...base,
        title: `Nenhum registro utilizável na ${side}`,
        message: `Foram lidas ${fmtInt(p.rowsRead)} linha(s), mas todas estão com a coluna de ID "${p.idField}" vazia.`,
        cause: 'A coluna existe, porém sem valores.',
        actions: [`Confirme se "${p.idField}" é mesmo a coluna de identificador e se não há linhas de título acima do cabeçalho.`],
      };
    case 'FILE_EMPTY':
      return { ...base, title: `Arquivo de ${side} vazio`, message: 'O arquivo tem 0 bytes ou nenhum conteúdo.', actions: ['Selecione o arquivo correto.'] };
    case 'FILE_MISSING':
      return { ...base, title: 'Arquivo não selecionado', message: `Selecione o arquivo de ${side}.`, actions: [] };
    case 'ID_FIELD_MISSING':
      return { ...base, title: 'Coluna de ID não informada', message: `Informe a coluna/propriedade de identificador da ${side}.`, actions: [] };
    case 'API_URL_MISSING':
      return { ...base, title: 'URL da API não informada', message: `Informe a URL da API da ${side}.`, actions: [] };

    case 'OUT_OF_MEMORY': {
      const stage = { read: 'lendo o arquivo', compare: 'comparando os registros', export: 'gerando o arquivo de exportação', index: 'indexando os registros' }[p.phase] || 'processando';
      const detail = [];
      if (p.rows) detail.push(`${fmtInt(p.rows)} linhas`);
      if (p.columns) detail.push(`${fmtInt(p.columns)} colunas lidas`);
      return {
        ...base,
        title: 'Memória insuficiente',
        message: `O navegador ficou sem memória ${stage}${p.side ? ` (${side})` : ''}${detail.length ? ` — ${detail.join(' × ')}` : ''}.`,
        cause: p.estimateMB && p.limitMB ? `Estimativa de uso: ~${fmtInt(p.estimateMB)} MB; limite disponível para esta página: ~${fmtInt(p.limitMB)} MB.` : 'O volume de dados (linhas × colunas) é maior do que a memória que o navegador libera para esta página.',
        actions: [
          SIZE_TIP,
          'Feche outras abas/programas pesados e tente novamente.',
          p.format === 'xlsx' ? 'Se possível, salve o arquivo como CSV: é mais leve de ler.' : 'Reduza a quantidade de colunas no arquivo.',
        ],
      };
    }
    case 'MEMORY_BUDGET':
      return {
        ...base,
        title: 'Arquivo grande demais para a memória disponível',
        message: `Pela estimativa, ler cerca de ${fmtInt(p.rows)} linhas × ${fmtInt(p.columns)} colunas (${side}) exigiria ~${fmtInt(p.estimateMB)} MB, e o navegador libera cerca de ${fmtInt(p.limitMB)} MB para esta página.`,
        cause: 'A leitura foi interrompida ANTES de travar o navegador.',
        actions: [SIZE_TIP, 'Adicione em "Campos para análise" só as colunas que precisa comparar.'],
      };
    case 'WORKER_CRASH':
      return {
        ...base,
        title: 'O processamento parou de responder',
        message: p.silentSeconds ? `O motor de validação ficou ${fmtInt(p.silentSeconds)} s sem dar sinal de vida e foi encerrado.` : 'O motor de validação foi encerrado inesperadamente.',
        cause: 'Isso costuma acontecer quando o navegador esgota a memória (a aba/worker é derrubada sem mensagem).',
        actions: [SIZE_TIP, 'Feche outras abas/programas pesados e tente novamente.'],
      };

    case 'XLSX_NOT_ZIP':
      return { ...base, title: `Arquivo de ${side} não é um Excel (.xlsx) válido`, message: 'O arquivo não tem a estrutura de uma planilha .xlsx.', cause: 'Pode ter sido renomeado de outro formato (ex.: CSV/.xls) ou estar incompleto.', actions: ['Abra no Excel e use "Salvar como" → Pasta de Trabalho do Excel (.xlsx), ou salve como CSV.'] };
    case 'XLSX_LEGACY_OR_ENCRYPTED':
      return { ...base, title: `Arquivo de ${side} em formato antigo ou protegido por senha`, message: 'O arquivo é um Excel antigo (.xls) ou está protegido por senha, formatos que esta versão não lê.', actions: ['Abra no Excel, remova a senha se houver e salve como .xlsx ou CSV.'] };
    case 'XLSX_CORRUPT':
      return { ...base, title: `Arquivo de ${side} corrompido`, message: 'O conteúdo do .xlsx está danificado ou incompleto e não pôde ser lido.', cause: p.detail || '', actions: ['Gere o arquivo novamente (ou reabra e salve no Excel). Se foi baixado, baixe de novo.'] };
    case 'XLSX_UNSUPPORTED_COMPRESSION':
      return { ...base, title: `Arquivo de ${side} usa compressão não suportada`, message: 'O .xlsx foi gravado com um método de compressão que esta versão não lê.', actions: ['Abra no Excel e salve novamente como .xlsx, ou salve como CSV.'] };
    case 'XLSX_NO_STREAMS':
      return { ...base, title: 'Navegador sem suporte para ler .xlsx grande', message: 'Este navegador não oferece a descompressão em fluxo necessária para ler planilhas Excel.', actions: ['Use uma versão atual do Chrome ou Edge, ou salve o arquivo como CSV.'] };
    case 'XLSX_NO_SHEET':
      return { ...base, title: `Aba não encontrada no arquivo de ${side}`, message: 'A planilha solicitada não existe no arquivo.', cause: p.sheets?.length ? `Abas existentes: ${list(p.sheets)}.` : '', actions: [] };
    case 'XLSX_EMPTY':
      return { ...base, title: `Planilha de ${side} vazia`, message: 'Não foi encontrada nenhuma linha de cabeçalho na primeira aba.', actions: ['Confira se os dados estão na primeira aba e se o cabeçalho está preenchido.'] };
    case 'XLSX_OUT_OF_MEMORY':
      return describeError({ ...e, code: 'OUT_OF_MEMORY', params: { ...p, format: 'xlsx', phase: 'read' } });
    case 'ABORTED':
      return { ...base, title: 'Processamento cancelado', message: 'A validação foi cancelada.', actions: [] };

    case 'CSV_BINARY':
      return { ...base, title: `Arquivo de ${side} não parece ser um CSV`, message: 'O conteúdo parece binário (não é texto).', cause: 'Provavelmente é um .xlsx/.xls/.zip renomeado como .csv, ou um arquivo corrompido.', actions: ['Se for Excel, escolha o tipo "Arquivo Excel (.xlsx)" na origem.'] };
    case 'CSV_NO_HEADER':
      return { ...base, title: `CSV de ${side} sem cabeçalho legível`, message: 'A primeira linha do arquivo está vazia ou não pôde ser interpretada como cabeçalho.', actions: ['A primeira linha precisa conter os nomes das colunas.'] };

    case 'FILE_READ_FAILED':
      return { ...base, title: `Não foi possível ler o arquivo de ${side}`, message: p.reason === 'notFound' ? 'O arquivo não foi encontrado (foi movido, renomeado ou apagado depois de selecionado).' : 'O navegador não conseguiu ler o arquivo.', cause: 'Costuma ocorrer quando o arquivo está aberto/bloqueado por outro programa (Excel), foi alterado depois de selecionado ou está em uma pasta de rede/nuvem indisponível.', actions: ['Feche o arquivo no Excel, selecione-o novamente e tente de novo.'] };

    case 'API_NETWORK':
      return { ...base, title: `Não foi possível acessar a API (${side})`, message: `A requisição para ${p.url || 'a URL informada'} não chegou ao servidor.`, cause: 'Sem conexão, endereço incorreto, servidor fora do ar, certificado inválido ou bloqueio de CORS pelo navegador.', actions: ['Teste a URL no navegador, confira a conexão/VPN e se a API libera acesso (CORS) para esta página.'] };
    case 'API_HTTP':
      return { ...base, title: `A API (${side}) respondeu com erro ${p.status}`, message: `${p.url || 'A URL'} retornou HTTP ${p.status}${p.statusText ? ` — ${p.statusText}` : ''}.`, cause: p.status === 401 || p.status === 403 ? 'Falta autenticação ou permissão.' : p.status === 404 ? 'O endereço não existe.' : p.status >= 500 ? 'Erro interno no servidor da API.' : '', actions: [] };
    case 'API_NOT_JSON':
      return { ...base, title: `A resposta da API (${side}) não é JSON`, message: 'O servidor respondeu, mas o conteúdo não pôde ser lido como JSON.', actions: ['Confira se a URL devolve JSON (e não uma página HTML de login/erro).'] };
    case 'API_NO_ARRAY':
      return { ...base, title: `Não há lista de registros na resposta da API (${side})`, message: p.arrayPath ? `Não encontrei uma lista no caminho "${p.arrayPath}".` : 'A resposta não é uma lista de registros.', actions: ['Informe em "Caminho do array" onde está a lista (ex.: data.items).'] };

    case 'CONFIG_LOAD':
      return { ...base, title: 'Não foi possível carregar a configuração', message: `Falha ao carregar ${p.url}${p.status ? ` (HTTP ${p.status})` : ''}.`, cause: location.protocol === 'file:' ? 'A versão modular não funciona abrindo o index.html direto (file://).' : '', actions: ['Use o arquivo único Validador-de-Dados-V2.html (duplo clique) ou rode "npm start" na pasta do projeto.'] };
    case 'HISTORY_INVALID':
      return { ...base, title: 'Arquivo de histórico inválido', message: 'O arquivo não é um histórico exportado por este sistema.', actions: ['Use um arquivo gerado por "Exportar histórico".'] };
    case 'STORAGE_FULL':
      return { ...base, title: 'Sem espaço no armazenamento do navegador', message: 'Não foi possível salvar (histórico/regras) por falta de espaço no navegador.', actions: ['Exporte o histórico em arquivo e apague entradas antigas.'] };
    case 'EXPORT_FAILED':
      return { ...base, title: 'Falha ao gerar o arquivo de exportação', message: p.reason || 'Não foi possível gerar o arquivo.', actions: [] };
    case 'NO_RESULT':
      return { ...base, title: 'Sem resultado carregado', message: 'O resultado da validação não está mais disponível (a página foi recarregada ou o processamento foi encerrado).', actions: ['Rode a validação novamente. O histórico guarda os números principais.'] };

    default:
      return {
        ...base,
        title: 'Erro inesperado',
        message: e.technical || 'Ocorreu um erro que o sistema não soube classificar.',
        actions: ['Se persistir, copie o detalhe técnico abaixo e envie ao suporte.'],
      };
  }
}
