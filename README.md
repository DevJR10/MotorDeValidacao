<div align="center">

# 🔎 Motor de Validação

### Validador de Dados SAP · V3

**Compare Origem × Destino, encontre divergências e aprove o que está certo, tudo no navegador, sem instalar nada.**

![Versão](https://img.shields.io/badge/versão-3.3.0-0f8f82)
![Execução](https://img.shields.io/badge/execução-100%25%20local-1f2d3a)
![Dependências](https://img.shields.io/badge/runtime-zero%20dependências-5b6b7a)
![Testes](https://img.shields.io/badge/testes-21%2F21-2e9e5b)
![Licença](https://img.shields.io/badge/licença-MIT-blue)

</div>

---

## 📖 Sobre

O **Motor de Validação** confere se os dados de uma migração chegaram corretos. Ele compara um arquivo de **origem** com um de **destino**, cliente a cliente e campo a campo, e entrega:

- um **dashboard** com a taxa de sucesso da migração;
- uma **lista de divergências** com a ação sugerida para cada uma;
- uma **planilha executiva** em Excel para apresentar o resultado.

Foi pensado para migrações **SAP ECC → S/4HANA**, mas é genérico: serve para qualquer entidade (KNA1, LFA1, MARA, …) e qualquer fonte (Excel, CSV ou API).

> 🔒 **Privacidade:** tudo roda no seu computador. Os arquivos são lidos localmente e **nunca são enviados a nenhum servidor**.

---

## ✨ O que ele faz

| | Recurso | Descrição |
|---|---|---|
| 🧩 | **Tudo configurado pela tela** | Coluna de ID, chave composta e campos a analisar são informados na interface, para origem e destino separadamente. Nada fixo no código. |
| 🎯 | **Filtro de campos na leitura** | Só as colunas escolhidas entram na memória. Um arquivo com 215 colunas e 3 campos filtrados lê só o necessário. |
| 🔁 | **Regras De/Para (DexPara)** | Traduz valores conhecidos (ex.: `BR` → `BRA`) e aprova o campo quando a regra se aplica. |
| 📌 | **Valores fixos** | Define que um campo do destino deve ter sempre um valor específico. |
| 📊 | **Dashboard executivo** | Taxa de sucesso, clientes válidos, clientes com divergência, campos com divergência, ranking de campos e efetividade das regras. |
| 🧾 | **Tabela de divergências** | Busca, filtros e paginação, com valor de origem, valor de destino e ação sugerida em português. |
| ✅ | **Validação manual** | Aceite uma divergência, todas as de um filtro ou todas de uma vez. A taxa original e o registro do que foi aceito ficam preservados. |
| 📗 | **Campos validados** | Painel com tudo o que passou e de que forma: igual, De/Para, valor fixo ou manual. |
| 📤 | **Resumo consolidado** | Resumo Consolidado em Excel (3 abas, com gráfico nativo), pronto para enviar a quem ajusta o cockpit. |
| 🕘 | **Histórico com restauração** | Cada validação fica no histórico e pode ser **restaurada** com um clique: campos, chave, regras e filtros voltam sozinhos. |
| 🚨 | **Alertas claros** | Erros traduzidos para o português, dizendo o que houve e o que fazer. Se faltar memória, o sistema avisa antes de travar. |

---

## 🚀 Como usar

### Abrir
Dê **duplo clique** em `Validador-de-Dados-V2.html`. Não precisa de servidor, instalação ou internet.

### Validar em 5 passos

1. **Tipo de comparação e entidade**
   Escolha o que está comparando (ex.: *SAP ECC → S/4HANA*, entidade *KNA1*). Para comparações com De/Para, as regras da entidade são carregadas.
2. **Origem e destino**
   Selecione cada arquivo (Excel, CSV ou URL de API) e informe a **coluna de ID** de cada lado. Ao escolher o arquivo, o sistema já confere se a coluna existe e sugere o nome parecido, se houver erro de digitação.
3. **Campos a analisar** *(opcional)*
   Digite os campos que quer comparar. Vazio significa todos os campos em comum. Se precisar, adicione colunas extras à chave (chave composta).
4. **Regras** *(opcional)*
   Edite o De/Para e defina valores fixos por campo.
5. **Iniciar validação**
   Acompanhe o progresso e veja os resultados.

### Trabalhar o resultado

- Clique em um campo do **ranking** para filtrar a tabela só por ele.
- Use **Validar campo** para aceitar uma divergência, ou os botões de validação em massa (**filtradas** ou **todas**, esta com confirmação).
- Abra o menu **Exportações** para gerar o resumo consolidado, divergências, válidos ou sem correspondência.

### Reaproveitar uma validação

No **Histórico**, cada linha tem:

| Botão | O que faz |
|---|---|
| **↺ Restaurar** | Preenche a tela com a configuração daquela validação. Basta escolher os arquivos de novo e clicar em Validar. |
| **⬇ Resumo** | Baixa o Resumo Consolidado daquela validação. |
| **Excluir** | Remove a entrada do histórico. |

> ℹ️ O navegador não permite guardar arquivos, por isso eles precisam ser selecionados de novo ao restaurar.

---

## 🧠 Como funciona

```
 Arquivo origem ─┐                                   ┌─► Dashboard
                 ├─► Worker: leitura em streaming ─► Comparação ─► Resultado compacto ─┼─► Tabelas paginadas
 Arquivo destino ┘   (só as colunas escolhidas)      (por ID)      (arrays tipados)    └─► Resumo consolidado
```

**Cada campo comparado recebe um destes resultados:**

| Resultado | Significado |
|---|---|
| ✅ Igual | Valor idêntico na origem e no destino |
| 🔁 Via DexPara | Diferente, mas coberto por uma regra De/Para |
| 📌 Via valor fixo | Destino com o valor fixo definido para o campo |
| ✋ Manual | Divergência aceita por uma pessoa |
| ❌ Divergente | Nenhuma regra explica a diferença |

**Indicadores:**

- **Taxa de sucesso** = clientes sem divergência pendente ÷ clientes comparados.
- Clientes que existem só de um lado ficam em **sem correspondência** e **fora do cálculo**.
- Sem denominador, o valor aparece como **N/A**, nunca como 0% ou 100%.
- A **taxa original** (antes das validações manuais) é sempre preservada.
- **Efetividade de regras:** conta clientes únicos com pelo menos uma aplicação bem-sucedida da regra.

---

## 📦 O que o Resumo Consolidado contém

Arquivo leve (poucos KB, mesmo com centenas de milhares de registros) e sem listas de clientes: foi pensado para quem **ajusta o cockpit** e para quem só acompanha. Abre em Excel e Google Sheets. Nome do arquivo: `Resumo Consolidado (TABELA).xlsx`.

| # | Aba | Conteúdo |
|---|---|---|
| 1 | **Resumo** | Faixa de status (verde/âmbar/vermelho), taxa de sucesso, clientes com erro, campos com erro e campos que passaram; gráfico de barras com os campos com erro (clientes afetados e % do total); **um exemplo de cada campo com erro** (deveria ser valor igual ou valor fixo, valor esperado, origem, destino e o que ajustar); lista dos campos que passaram; comparação com a validação anterior |
| 2 | **Regras fixas** | Todas as regras de valor fixo da validação: valor esperado, clientes que bateram, clientes com erro, % de acerto e situação |
| 3 | **Como ler** | Glossário curto para quem não usa o sistema |

> As regras De/Para não aparecem no resumo: elas são aplicadas pela equipe de validação, não por quem ajusta o cockpit.

---|---|---|
| 1 | **Dashboard Executivo** | Taxa de sucesso, 3 indicadores, campos com mais divergências e efetividade das regras |
| 2 | **Análise por Campo** | Comparações, aprovados, pendentes e taxa de cada campo |
| 3 | **Análise de Regras** | Uso e efetividade de cada regra De/Para e valor fixo |
| 4 | **Divergências** | Lista completa, com valor de origem, destino e ação sugerida |
| 5 | **Clientes Válidos** | Clientes aprovados e como cada um foi aprovado |
| 6 | **Sem Correspondência** | Clientes presentes só na origem ou só no destino |
| 7 | **Validações Manuais** | Tudo o que foi aceito manualmente, para rastreabilidade |
| 8 | **Configuração da Validação** | Arquivos, chave, campos e regras usados |

---

## ⚡ Desempenho

Pensado para máquinas comuns, de **4 a 8 GB de RAM**.

| Cenário | Resultado |
|---|---|
| 500 mil registros × 20 campos | ~6 s, pico de ~1,3 GB |
| Interface durante a validação | Sem travamentos perceptíveis |
| Resumo consolidado (500 mil) | arquivo de poucos KB, gerado em segundos |
| Memória insuficiente | Alerta antes de travar, sem apontar ID errado |

---

## 🛠️ Tecnologias

| Camada | Tecnologia |
|---|---|
| Interface | HTML5, CSS3 e JavaScript (módulos ES), sem framework |
| Processamento | **Web Worker** persistente, para a tela nunca travar |
| Leitura | Streaming de **CSV** e **XLSX** (ZIP/XML lido em blocos) |
| Resultados | Arrays tipados (`Uint8Array`, `Int32Array`) em estrutura colunar compacta |
| Exportação | Gerador **XLSX próprio** em streaming, com gráficos nativos do Excel |
| Persistência | `sessionStorage` (histórico), `localStorage` (preferências), `IndexedDB` (planilhas do histórico) |
| Build | **esbuild**, gera um único HTML de ~0,2 MB |
| Testes | Node.js, Playwright (E2E) e LibreOffice/openpyxl (conferência dos Excel) |

> Em produção o sistema não usa nenhuma biblioteca externa. A única dependência é o `esbuild`, só para gerar o HTML.

---

## 📂 Estrutura do projeto

```
├── index.html               Tela única do sistema
├── css/                     Estilos
├── config/                  Tipos de comparação, entidades e campos favoritos
├── rules/                   Regras De/Para por entidade
├── js/
│   ├── core/                Motor de validação, regras e armazenamento de resultados
│   ├── importers/           Leitores CSV, XLSX e API + proteção de memória
│   ├── worker/              Web Worker e comunicação com a página
│   ├── dashboard/           Indicadores, ranking e tabelas paginadas
│   ├── exporters/           Gerador XLSX e planilha executiva
│   └── ui/                  Telas, histórico, editor de regras e alertas
├── scripts/build.mjs        Gera o HTML único
├── test/                    21 arquivos de teste automatizados
└── dist/                    Saída do build
```

---

## 🧑‍💻 Para desenvolvedores

```bash
npm install          # instala o esbuild
npm run build        # gera dist/Validador-de-Dados-V2.html
npm test             # roda os 21 arquivos de teste
npm start            # servidor local para desenvolvimento
```

**Regras De/Para:** ficam em `rules/` (um arquivo por entidade) e podem ser editadas na própria tela. As alterações ficam salvas no navegador.

**Novas entidades e tipos de comparação:** edite os arquivos de `config/`.

Veja o [CHANGELOG](CHANGELOG.md) para o histórico de versões.

---

## 📄 Licença

Distribuído sob a licença **MIT**.

<div align="center">

Feito para tornar migrações de dados mais **rápidas**, **seguras** e **auditáveis**.

</div>
