# Changelog

Formato: [Keep a Changelog](https://keepachangelog.com/pt-BR/) · versionamento [SemVer](https://semver.org/lang/pt-BR/).

## 3.4.0
- A planilha executiva (8 abas) foi substituída pelo **Resumo Consolidado (TABELA)**: 3 abas (Resumo, Regras fixas, Como ler), leve e sem lista de clientes.
- Resumo: faixa de status, indicadores, gráfico de campos com erro (clientes e % do total), um exemplo por campo (valor igual × valor fixo) com orientação para o cockpit, campos que passaram e comparação com a validação anterior.
- DexPara não aparece no resumo (aplicado pela equipe de validação).
- Resumo sem textos miúdos; lista de campos com erro (do mais crítico ao menos) no lugar do gráfico; campos que passaram em destaque verde ao lado; exemplo com "Qtd. clientes"; layout se adapta a 30+ campos com erro.

## 3.3.0
- Histórico: botão "↺ Restaurar" em cada validação (reaplica tipo de comparação, entidade, colunas de ID, chave, campos filtrados, regras De/Para e valores fixos; só os arquivos precisam ser selecionados de novo).
- Histórico: botão "⬇ Planilha" baixa a planilha executiva daquela validação (guardada em IndexedDB; as 10 mais recentes).
- Removida das Exportações a opção de exportar campos validados (CSV).

## 3.2.0
- Dashboard (web e Excel): "Taxa de sucesso" + somente 3 indicadores (clientes válidos, clientes com divergência, campos com divergência).
- Ranking de campos e "Efetividade das regras" empilhados (um abaixo do outro), inclusive na aba Dashboard do Excel.
- "Campos validados": painel aberto por padrão; "Exportar válidos" agora inclui a aba de campos validados (até 2 milhões de linhas) e voltou a opção "Exportar campos validados (CSV completo)".

## [3.1.0] — Dashboard executivo e planilha consolidada

### Alterado
- **Dashboard** reorganizado: taxa de sucesso por cliente como KPI principal, barra de distribuição válidos × divergentes, cobertura (origem, destino, comparados, só na origem, só no destino, IDs únicos × linhas), qualidade, ranking de campos **clicável** (aplica o filtro na tabela) e **Efetividade das regras** (clientes únicos via DexPara e via regras fixas).
- Removidos: banner de veredito, tempo de processamento, % resolvido via DexPara, gráfico de pizza (Chart.js deixou de ser necessário), botões Exportar DexPara / Campos validados (CSV) / Exportar resumo.
- Exportações agrupadas no menu **Exportações**; **Nova validação** em destaque separado.
- Divergências: indicadores (pendentes, validadas, nos filtros, clientes únicos) e ações em massa distintas — *validar filtradas* (turquesa) e *validar todas* (âmbar, com confirmação e contagem de divergências e clientes).
- Taxas sem comparação passam a ser **N/A** (antes 100%).
- Cliente cuja divergência original foi aceita manualmente continua "comparado" (corrigido erro que o movia para "sem correspondência").

### Adicionado
- **Planilha executiva consolidada (8 abas):** Dashboard Executivo (gráficos nativos do Excel, barras de dados, sem linhas de grade), Análise por Campo, Análise de Regras, Divergências, Clientes Válidos, Sem Correspondência, Validações Manuais (data/hora e tipo) e Configuração da Validação. Abas grandes se dividem sozinhas em "(2)", "(3)"… ao passar de 1.000.000 linhas.
- Métricas coletadas pelo motor: resultado original × atual, por campo, por regra (aplicações, clientes únicos, aprovados/reprovados) e log de validações manuais.

## [3.0.0] — Alto volume (50 mil a 500 mil registros)

### Adicionado
- **ID e chave definidos só na tela**, por lado (ex.: `KUNNR` na origem × `CUSTOMER_ID` no destino). Nenhuma chave fixa no código; `config/entities.json` traz apenas *sugestões* de colunas de chave.
- **Campos a analisar aplicados na leitura**: só ID + chave + campos filtrados vão para a memória; o resto do arquivo é descartado enquanto lê.
- Leitura em fluxo de **CSV** (UTF-8/Windows-1252, delimitador automático) e **XLSX** (sem SheetJS).
- Resultado compacto guardado em um **Web Worker**; a tela pede só a página que exibe (paginação assíncrona).
- Exportações em fluxo (XLSX com virada de aba a cada 1.000.000 linhas e CSV).
- **Histórico de validações** no navegador (sessão), com planilha executiva, comparativo com a rodada anterior e exportar/importar `.json`.
- **Alertas traduzidos com a causa real** (coluna inexistente + colunas encontradas, arquivo corrompido, sem memória, API…), em painel na página.
- Guarda de memória: aborta com aviso antes de derrubar o navegador.
- Conferência instantânea de ID/chave/filtro ao escolher o arquivo.
- Build em arquivo único (`npm run build`).

### Removido
- Dependências SheetJS, ExcelJS e PapaParse. Arquivos `.xls` (antigos) não são mais lidos — salvar como `.xlsx` ou CSV.

### Compatibilidade
- Regras De/Para, valor fixo, favoritos e comparação 0 ≈ vazio mantidas exatamente como na versão anterior.
