# ADR-051 — O histórico da conversa pela janela medida, e a compactação sem perder mensagem

Data: 11/12/2026. Status: **aceita** (11/12/2026). Os números são decisão da operadora; a implementação é a Etapa 1.

Relacionadas: ADR-038 (contexto do turno por necessidade, alternativa D "tetos derivados da janela medida"), S468
(conversa que sumia depois da compactação), S92 (janela recente apagada pela compressão), S100 (resumo fora do mutex),
`docs/ARCHITECTURE/INFORMACAO_COMPLETA_PARA_DECIDIR.md`, `docs/ARCHITECTURE/NUNCA_ADIVINHAR.md`, Diretriz do workspace §1.5
(limites derivam da medição).

## O que existia (medido no código em 11/12/2026, fa62c7d)

Três números fixos, os mesmos para qualquer modelo, que não batiam entre si:

| O quê | Onde | Valor |
|---|---|---|
| Quando compacta | `SessionManager` (`recordUserMessage` → `prepareCompression`) | 10 mensagens ou 2.500 tokens |
| Quantas ficam fora do resumo | `SessionManager.maxContextMessages` | 6 |
| Quanto o agente vê | `ContextBudget` (`DEFAULT_BUDGET`) | 6 mensagens, até 2.000 tokens |

E três perdas no caminho:

1. Da 7ª à 9ª mensagem desde o último resumo, as mais antigas não estavam no resumo nem no histórico.
2. `ContextCompressor.compress` guardava as 4 últimas do lote fora do resumo; o `SessionManager` só aproveitava o resumo, então
   essas 4 sumiam. Abaixo de 12.000 caracteres o lote voltava sem resumo e caía num resumo de 150 caracteres por pedido.
3. Cada resumo novo substituía o anterior sem incorporá-lo.

Sem checkpoint, `buildContext` devolvia só as últimas 10 **entradas** (chamadas e resultados de ferramenta incluídos).

Prova: o cenário do S514-2 (30 turnos, mensagens de ~290 tokens, resumidor que preserva tudo o que recebe) rodado contra o
código de `fa62c7d` deu 629 ausências — mensagens que não estavam nem no resumo nem no que foi ao modelo; a primeira no turno 4.

## Como Hermes e OpenClaw fazem (docs oficiais, lidas em 11/12/2026)

- **Hermes Agent:** compacta quando a conversa chega a `compression.threshold` (padrão 50%) da janela do modelo principal.
- **OpenClaw:** compacta perto da janela, descontada uma reserva (`reserveTokens`); limiar de 75–90% conforme a versão.

Os dois contam com cache de prefixo. No NewClaw não há cache medido e o histórico é reenviado a cada volta do AgentLoop (223
chamadas no mês medido pela ADR-038), por isso a fração foi menor e há teto absoluto.

## Decisões da operadora (11/12/2026)

- **D1 — orçamento do histórico:** 25% da janela medida do modelo do turno, teto 4.000 tokens (revisto no mesmo dia: a
  proposta era 16.000; fica 4.000 até a ADR-052 medir o cache de prefixo — ver "Revisão" abaixo); piso 2.000 quando cabe na
  parte de entrada da janela (75%, a mesma conta do guarda de contexto do agente); 4.000 quando a janela não foi medida.
- **D2 — depois de resumir:** fica literal 50% do orçamento; o resto vai para o resumo.
- **D3 — nunca descartar:** nenhuma mensagem sai do histórico sem entrar no resumo; métricas no log.

Todos os números ficam no `.env` (`HISTORICO_FRACAO`, `HISTORICO_MAX_TOKENS`, `HISTORICO_MIN_TOKENS`,
`HISTORICO_FALLBACK_TOKENS`, `HISTORICO_APOS_COMPACTAR`); os padrões são os da decisão.

## Implementação (Etapa 1)

- `src/session/orcamentoDoHistorico.ts` (novo, módulo-folha): a regra D1/D2 a partir da janela medida. Arquivo novo porque é
  usado pelo `SessionContext` e pelo teste; a medição em si é reaproveitada (`ProviderFactory.janelaMedida`, a mesma do juiz e
  do guarda de contexto), assim como a parte de entrada (`PARTE_DE_ENTRADA_DA_JANELA`, extraída de `caracteresQueCabem`).
- A compactação saiu do `recordUserMessage` (lá o modelo do turno ainda não é conhecido) e foi para
  `SessionContext.buildLLMMessages`, que recebe a janela do `AgentLoop`. `SessionManager.compactarParaCaber` resume o que não
  cabe usando a MESMA conta do histórico (`tokensNoHistorico`, o recorte `mensagemNoLimite`) — o que não está no histórico está
  no resumo, por construção.
- O resumo incorpora o anterior; conversas longas sem resumo vão em partes do tamanho do orçamento. `ContextCompressor.resumir`
  manda ao modelo o resumo anterior e todas as mensagens; resposta vazia é falha.
- Resumo que falhou: nada é marcado como resumido; o histórico declara as mensagens que não couberam
  (`[corte do sistema: …]`) e o turno seguinte tenta de novo.
- O histórico do agente perdeu o limite por contagem (6 mensagens): só tokens. O resumo tem teto próprio (`resumoMaxTokens`,
  2.000, o mesmo de antes). As decisões antes do agente (MessageBus → roteador, juiz de suficiência) continuam com o orçamento
  padrão (6 mensagens / 2.000 tokens) — custo dessas chamadas, fora desta decisão.
- O teto total do `ContextBudget` continua o de sempre (num_ctx), não a janela medida: com a reserva fixa de 4.000 para a
  resposta, uma janela de 8.192 deixava 4.192 de entrada e o ajuste por prioridade cortava o histórico que a compactação
  acabara de garantir (achado da revisão; S514-9). A janela real segue guardada no `AgentLoop` (`capacidadeDeContexto`).
  **Revisto em 23/12/2026** para janelas maiores que o num_ctx — ver a segunda revisão, no fim.
- O resumo é pedido ao modelo padrão (`ContextCompressor`), cuja janela pode ser menor que a do modelo do turno: cada parte
  cabe no orçamento das duas janelas (S514-8). Sem LLM, o resumo determinístico encadeado tem teto que corta o mais antigo,
  declarado (S514-10).
- Log por turno: `[HISTORICO] janela= orcamento= apos_compactar= enviado= ocupacao= msgs= resumo= compactou=
  compactacoes_na_sessao= origem=`. Os tokens por volta do AgentLoop já saem em `[TOKENS-SOMBRA]`.

Cobertura: S514 (novo); S92, S100, S468, S304 e S509 adaptados à compactação por tokens.

## Riscos e o que falta medir

- **Custo:** com o teto de 4.000, o histórico pode chegar a 4 mil tokens por chamada (antes, no máximo 2.000). Medir a
  entrada média do `AgentLoop:loop` em `[TOKENS-SOMBRA]` antes e depois, na VPS e no Windows.
- **Provedor sem janela medida** (Gemini, Anthropic, OpenRouter…): 4.000 fixos até existir medição para eles.
- O resumo segue pedindo "máximo 200 palavras"; com mais conversa por resumo, vale conferir no uso real se fatos antigos se
  perdem ao longo de muitas compactações.
- A compactação só roda em turnos que passam pelo `AgentLoop` (onde o modelo é conhecido). Caminhos sem `AgentLoop` não
  compactam; a conversa fica no arquivo e é resumida no próximo turno que passar por ele.

## Revisão (11/12/2026) — teto de 4.000 até medir o cache

A operadora temeu que 16.000 tokens de histórico multiplicassem o consumo na nuvem (até 8× o de hoje, por chamada). A
investigação (`docs/analises-arquiteturais/EFICIENCIA_DE_CONTEXTO_E_CACHE_DE_PREFIXO.md`, PR da ADR-052) mostrou que o custo
real depende do cache de prefixo do provedor, que o NewClaw ainda não mede. Decisão: padrão `HISTORICO_MAX_TOKENS=4000` até a
ADR-052 estabelecer a linha de base; o teto volta a ser discutido com os números dela. O mecanismo não muda — só o padrão.

## Revisão (23/12/2026) — uma medida só para montar a etapa, cortar o contexto e parar o agente

Dois defeitos com a mesma causa: tetos que não se falavam.

1. **Janela pequena.** `GoalExecutionLoop` montava o pedido da etapa até a capacidade inteira do `MODEL_CHAT`, e
   `AgentLoop.checkContextGrowthGuard` encerra o trabalho ao passar da mesma capacidade. Com 32.768 tokens (73.728 caracteres),
   as instruções, a lista de skills e a conversa iam por cima: a etapa com muitos resultados anteriores já começava acima do
   limite e parava depois da primeira ferramenta. Achado lendo o código e reproduzido no S559; não foi visto nos logs.
2. **Janela grande.** O teto total do `ContextBudget` era sempre o num_ctx − 4.000 = 28.768 tokens, também para um modelo de
   nuvem com 1.048.576. Num objetivo longo de 23/12/2026, 6 de 1.100 montagens passaram do teto (30.606 a 33.833 tokens) e o
   histórico enviado caiu para entre 0 e 143 tokens.

Decisão:

- O pedido da etapa é montado por último (`ChannelContext.pedidoNoTamanho`), quando o agente já sabe o modelo do turno e quanto
  o resto ocupa. Recebe a capacidade medida, menos o ocupado, menos um terço para o trabalho da etapa — o mesmo terço de
  `AgentLoop.textoJuntoDaChamada`. O que não cabe sai só dos resultados anteriores, com o corte declarado.
- A conta inclui tudo o que vai na chamada: mensagens, argumentos das chamadas de ferramenta e definições das ferramentas. Vale
  para o espaço da etapa, para o limite que encerra o trabalho e para o teto total.
- Janela medida maior que o padrão: o teto total é a parte de entrada dela (75%), menos as ferramentas. Janela até o num_ctx, ou
  não medida: o padrão de sempre (S514-9).

Alternativas recusadas: um gerenciador de contexto novo (os componentes já existiam; o defeito era cada um medir de um jeito);
reserva configurável (sem medição que a justifique); contar com o tokenizador de cada modelo (a conta de 3 caracteres por token já
é conservadora, e o Ollama informa os tokens reais de cada chamada, que é melhor fonte se isso for preciso).

Fica para depois: quando o contexto enche no meio do trabalho, o agente ainda é mandado responder com o que tem.

Junto veio a auditoria dos cortes: `exec_command`, `ssh_exec`, `read_document`, a leitura de páginas (`web_search`,
`web_navigate`), as listas de links e de elementos e o começo dos itens de memória eram cortados sem dizer. Agora declaram quanto
foi mostrado e o tamanho original; na saída de comando ficam o começo e o fim, onde vêm o erro e o código de saída. O registro do
objetivo continua guardando só um trecho da saída das ferramentas, o que os prompts já declaram.

Verificado com um modelo local real de 32.768 tokens: uma etapa que lê três arquivos e soma os totais, com 201.397 caracteres
de resultados anteriores. Antes: começava com 78.725 caracteres, foi encerrada depois do segundo arquivo e não deu a soma. Agora:
começa com cerca de 48 mil, lê os três e responde certo. É uma rodada de cada versão.

Cobertura: S559.

## Emenda de 24/12/2026 — o pedido do turno, uma vez só

A mensagem da pessoa é gravada na conversa antes de o agente rodar e entrava duas vezes no contexto: no fim do histórico e como
mensagem atual. Num teste real o modelo comentou que "o pedido apareceu duas vezes". Agora a última mensagem do histórico sai quando é
da pessoa e tem o mesmo texto da atual. Pedido repetido de propósito e etapa de objetivo não mudam (`S514-3b`).
