# ADR-045 — O objetivo pode buscar no histórico inteiro da conversa

Data: 30/11/2026. Status: **aceita** (30/11/2026). A operadora escolheu a alternativa A e decidiu D1–D3 como recomendado. A D4 nasceu do teste real e foi decidida no mesmo dia.

Relacionadas: `docs/ARCHITECTURE/INFORMACAO_COMPLETA_PARA_DECIDIR.md`, `docs/ARCHITECTURE/NUNCA_ADIVINHAR.md`,
`docs/ARCHITECTURE/REUTILIZACAO_ANTES_DA_CRIACAO.md`, ADR-015 (suficiência do pedido), ADR-029 (pedido pela conversa),
ADR-038 (tokens), `S468` (histórico no orçamento).

## Fase 1 — Compreensão

### O caso real (produção VPS, 30/11/2026, 09:16 → 09:35)

Na noite anterior, o usuário mandou, em mensagens separadas, quatro links curtos do TikTok e pediu para baixar os
vídeos. O NewClaw baixou e enviou três vídeos. Na manhã seguinte, o usuário pediu: "Pode passar os links dos videos?".

O turno levou cerca de 18 minutos e terminou em `replan_budget_exhausted`, com 1 dos 3 links entregue:

1. O juiz de suficiência reescreveu o pedido com o único link que ainda estava no histórico recente (o do vídeo 2).
2. O planejador tentou `memory_search` (nada: os links nunca viraram nó de memória), depois uma varredura do workspace,
   `web_search`, os metadados dos MP4 com `ffprobe`, o perfil do autor no TikTok (CAPTCHA) e uma API pública de terceiros.
   Foram 6 planos.
3. O juiz de conclusão reprovou duas vezes ("só 1 dos 3 links foi entregue") e o orçamento de replanejamento acabou.

O usuário recebeu, por áudio e por texto, só o link que ele mesmo tinha mandado por último.

### Onde os links estavam

Consulta somente leitura no banco da VPS (`data/newclaw.db`, tabela `messages`):

- Os links de 20:31, 21:42 e 23:53 estão gravados inteiros, como mensagens do usuário.
- O link de 23:58 **não está em lugar nenhum** do histórico. Ele chegou enquanto um objetivo rodava, foi desviado como
  complemento (`message_supplemented_active_goal`) e nunca foi gravado (ver "Achado 2").
- A conversa guarda as últimas 1.000 mensagens (`MemoryCurator` → `pruneOldMessagesForConversation(convId, 1000)`). Na
  conversa do Telegram da operadora, isso cobre desde 30/05/2026.

### Por que o objetivo não chegou neles

- **O agente e os juízes recebem só o histórico recente.** `MessageBus` monta `recentSessionMessages` com
  `historicoNoOrcamento(..., DEFAULT_BUDGET)` a partir de `SessionManager.buildContext()`, que entrega as mensagens depois
  do último checkpoint de compressão (`MessageBus.ts:636-650`, `SessionManager.ts:454-476`). O que veio antes vira resumo
  do checkpoint, e um resumo não guarda quatro links curtos.
- **Nenhuma ferramenta lê o resto.** Nenhuma ferramenta de `src/tools/` consulta `messages` nem o
  transcript. `memory_search` busca só nos nós de memória (`MemoryManager.semanticSearch` e `searchNodes`).
- **O transcript também perde o original.** `SessionAutoCleaner` chama `SessionManager.compactSession()`, que reescreve
  o JSONL com o checkpoint e as mensagens recentes; o arquivo antigo fica como `.bak` por 7 dias.

Então a informação existia, na própria máquina, e o objetivo não tinha nenhum caminho até ela. Pela regra de
`NUNCA_ADIVINHAR.md`, o certo seria buscar o dado observado; sem o caminho, o planejador tentou reconstruir o dado por
fontes externas.

### Achado 2 — complemento de objetivo não entra no histórico

`MessageBus.ts:422-439`: texto que chega com um objetivo ativo (ou antes de o objetivo nascer) vai para
`trySupplementActiveGoal` ou `guardarComplementoDoTurnoEmAndamento`, recebe "📎 Anotado" e retorna antes de
`sessionManager.recordUserMessage` (`MessageBus.ts:621`). O objetivo daquele momento usa o texto, mas a conversa perde a
mensagem para sempre: nem `messages`, nem transcript. Qualquer turno seguinte que dependa dela fica sem.

### Achado 3 — o índice de conversa (CMI) não funciona e não serviria

Existe `src/memory/conversational/` (CMI, "Conversational Memory Index"), que se declara "Fase 1: ingestion-only",
sem recuperação. Na VPS, a tabela `conversation_chunks` tem **0** linhas. E, mesmo funcionando, ele guarda um resumo de
80–150 palavras feito por modelo e as mensagens cortadas em 400 caracteres (`CMIIngestionPipeline.ts:24`): resumo não é
fonte confiável para um link exato. Fica registrado aqui, fora do escopo desta ADR.

### Como os agentes atuais resolvem (pesquisa de 30/11/2026)

- **OpenClaw** ([session search](https://docs.openclaw.ai/concepts/session-search),
  [memory search](https://docs.openclaw.ai/concepts/memory-search)): `sessions_search` busca palavras exatas nos
  transcripts brutos; `memory_search` cobre a memória durável e a busca por sentido. A indexação de sessões em
  `memory_search` existe, mas é opcional (`memorySearch.experimental.sessionMemory`, `sources: ["sessions"]`).
- **Hermes Agent** ([sessions](https://hermes-agent.nousresearch.com/docs/user-guide/sessions),
  [session storage](https://hermes-agent.nousresearch.com/docs/developer-guide/session-storage)): `session_search` faz
  busca de texto (FTS5 no SQLite) em todo o histórico, devolve as conversas que casam com uma janela de mensagens em
  volta, e a versão atual faz isso **sem chamada de modelo** (a anterior resumia com um modelo barato e foi trocada).
- **Letta** ([base tools](https://docs.letta.com/guides/agents/base-tools)): `conversation_search` ("recall memory")
  busca as mensagens que saíram da janela de contexto; o histórico é indexado automaticamente, separado da memória de
  arquivo (`archival_memory_search`).

Os três seguem a mesma regra: **o histórico bruto da conversa é pesquisável pelo agente, por texto, sem passar por
resumo nem por modelo.** Os três o expõem como ferramenta separada da memória durável (D1 trata disso).

## Fase 2 — Responsabilidade antes do mecanismo

| | |
|---|---|
| **Pergunta** | O que o usuário disse ou recebeu antes, nesta conversa, que não está no contexto recente? |
| **Responsabilidade** | O modelo (planejador ou agente) decide quando precisa procurar e o que procurar. A busca só devolve o que achou. |
| **Evidência** | As mensagens gravadas da conversa atual (tabela `messages`), inteiras, com data e autor. |
| **Autoridade** | O modelo interpreta o que encontrou. A busca é determinística: casar termos, ordenar, devolver; nunca escolhe a resposta. |
| **Estado** | Nenhum novo (D2, alternativa recomendada). A tabela `messages` já existe e já é mantida. |
| **Consumidor** | O passo do objetivo e o AgentLoop, pelo resultado da ferramenta; os juízes veem esse resultado como evidência. |

Casar palavras é forma, não sentido: a busca não tenta adivinhar o que o usuário quis, só acha onde as palavras
aparecem. Não há regex interpretando intenção, e nenhum componente decide pelo modelo (Princípio da Preservação do
Raciocínio).

Motivos para NÃO fazer, e como cada um fica:

1. **Mais texto no contexto, mais tokens.** A busca só roda quando o modelo pede, e devolve um número limitado de
   mensagens. O histórico recente continua do tamanho de hoje (ADR-038 não muda).
2. **Privacidade entre conversas.** A busca fica presa à conversa atual (`conversation_id` da sessão). Nada de outra
   conversa, de outro canal ou de outra pessoa entra no resultado.
3. **O modelo pode não saber que pode buscar.** É o caso real: o planejador tentou `memory_search` primeiro. D1 trata disso.
4. **Mensagem antiga pode estar desatualizada.** O resultado leva a data de cada mensagem; o modelo pondera.

## Fase 3 — Alternativas

| Alternativa | Vantagem | Desvantagem |
|---|---|---|
| **A. Busca por texto nas mensagens gravadas da conversa** (padrão do OpenClaw, do Hermes e do Letta) | Fonte já existe e já é mantida. Sem modelo, sem índice novo. Acha o dado exato. | Casa palavras, não sentido: "os vídeos de ontem" só acha se o modelo procurar pelas palavras certas. |
| **B. Aumentar o histórico que vai ao contexto** | Nenhuma ferramenta nova. | Custo em todo turno, contra ADR-038. Não escala: a conversa da VPS tem 1.000 mensagens. |
| **C. Terminar o CMI (recuperação por embedding dos resumos)** | Busca por sentido. | Hoje tem 0 trechos. Uma chamada de modelo por trecho. Resumo e corte em 400 caracteres perdem o dado exato. |
| **D. Pré-busca automática no histórico com palavras do pedido** | O modelo não precisa pedir. | Um componente determinístico escolhendo o que o modelo vê por palavra-chave: proibido por `INFORMACAO_COMPLETA_PARA_DECIDIR.md`. |

Gate de extensão antes de criação (só para a alternativa A):

1. **Precisa de arquivo novo?** Não, se a busca entrar no `memory_search` (D1-a ou D1-b). Sim, se virar ferramenta
   própria (D1-c).
2. **O que já existe:** `src/tools/memory_search.ts` (busca na memória, com volta por texto em `searchNodes`),
   `src/memory/conversationRepository.ts` (lê `messages` por conversa), `SessionManager.conversationId()` (o
   `conversation_id` da sessão).
3. **Extensão pequena que elimina o arquivo novo:** uma consulta de leitura em `conversationRepository.ts` e uma seção
   "Na conversa" no resultado do `memory_search`.
4. **Se o arquivo for inevitável:** só se a operadora preferir separar, como os três projetos externos (D1-c).

## Fase 4 — Síntese (recomendação)

**Alternativa A**, mais a correção do Achado 2:

1. **Busca:** `conversationRepository.ts` ganha uma leitura das mensagens da conversa atual que casam com os termos da
   busca (forma decidida na D2), em trechos contínuos com até 3 mensagens antes e depois de cada achado (trechos que se
   encostam viram um só), com data e autor, e o corte declarado quando há mais achados do que os 12 mostrados. A
   primeira versão mostrava uma mensagem de cada lado e 8 achados; o teste real mostrou que isso troca os vídeos (ver
   "Validação").
2. **Onde o modelo encontra a busca:** forma decidida na D1. A descrição da ferramenta diz que ela também procura no
   que foi dito e enviado antes nesta conversa, inclusive o que saiu do contexto.
3. **A ferramenta precisa saber a conversa:** recebe o `conversation_id` da sessão pelo mesmo caminho de contexto que as
   ferramentas de entrega já usam (`setContext`), também quando é chamada por um passo de objetivo. Dentro de um turno,
   vale a conversa do contexto assíncrono do turno (`conversaDoTurno()`), que não sofre corrida entre conversas
   simultâneas; `setContext` fica para o que roda fora de um turno. Sem conversa conhecida, a seção diz isso (nunca
   busca em todas).
4. **Achado 2:** o complemento de objetivo passa a ser gravado com `recordUserMessage`, como qualquer mensagem do
   usuário, antes do desvio. O objetivo em curso continua recebendo o complemento como hoje. Quando o complemento
   sobra e é reprocessado como mensagem nova, ele não é gravado de novo.
5. **D4 — o juiz de suficiência:** recebe a entrada "conversa anterior" (a mesma busca, com as palavras do pedido), como
   já recebe a memória próxima do pedido (e com o mesmo limite de 5 achados, porque este juiz roda em todo pedido), e o
   checklist aceita esse lugar como origem do dado.

Riscos que ficam:
- O planejador pode continuar indo para fontes externas antes de buscar na conversa. Medir no uso real; se acontecer,
  o planejador recebe o fato de que a busca existe (texto, não regra).
- Mensagens além das 1.000 últimas continuam fora (D3).
- O tempo do turno (cerca de 7 dos 18 minutos foram juízes) não muda com esta ADR. É outra frente.

## Decisões da operadora (30/11/2026)

Escolhidas: **D1-a, D2-a, D3-a** e, depois do teste real, **D4-a**. As opções avaliadas ficam abaixo como registro.

- **D1 — Onde fica a busca.**
  - (a) **Recomendada:** o `memory_search` sempre procura nos dois lugares e devolve duas seções, "Na memória" e "Na
    conversa". No caso real, o primeiro passo do plano já teria achado os links, sem o modelo precisar conhecer
    ferramenta nova. Passa no gate sem arquivo novo.
  - (b) `memory_search` com um parâmetro de onde procurar (memória, conversa ou os dois). O modelo precisa escolher.
  - (c) Ferramenta nova só para a conversa, como `sessions_search` (OpenClaw), `session_search` (Hermes) e
    `conversation_search` (Letta). Separa memória durável de histórico, mas o modelo precisa saber que ela existe.
- **D2 — Como casar o texto.**
  - (a) **Recomendada:** sem índice novo. Normaliza busca e mensagens (minúsculas, sem acento), casa qualquer termo e
    ordena por quantidade de termos casados e depois pela mais recente. São no máximo 1.000 mensagens por conversa.
  - (b) Índice FTS5 na tabela `messages` (como o Hermes), com gatilhos de sincronização. Mais rápido em histórico
    grande, mas soma esquema e migração; o `memory_nodes_fts` mostra o risco de índice sem gatilho (`memorySchema.ts`).
- **D3 — Alcance.**
  - (a) **Recomendada:** manter as 1.000 últimas mensagens por conversa (o corte do `MemoryCurator` de hoje).
  - (b) Aumentar ou remover o corte. Mais alcance, banco maior.
- **D4 — O juiz de suficiência e a conversa antiga** (achado no teste real; ver "Validação").
  - (a) **Escolhida:** o juiz recebe a busca na conversa com as palavras do pedido, como já recebe a memória próxima do
    pedido. Ele reescreve o pedido com o dado achado, e o objetivo nasce com ele. Sem chamada de modelo a mais.
  - (b) Só uma regra no texto do juiz: o que "foi dito antes" é achável pelo `memory_search`, então segue sem perguntar.
  - (c) Deixar como está: quando o dado sai do contexto, o juiz pergunta e a pessoa responde.

## Fase 5 — Validação

- Baseada em caso real da produção, conferido no banco e no log, e nos três precedentes acima.
- Resolve a causa (nenhum caminho até o dado observado), não o sintoma de um turno.
- Não soma estado nem modelo na alternativa recomendada: estende uma ferramenta e um repositório que já existem.
- Reverter é desfazer a seção de conversa e a gravação do complemento.
- Critérios de sucesso:
  - Teste de regressão que reprova quando o link dito na conversa, fora do histórico recente, não volta na busca; quando
    a busca devolve mensagem de outra conversa; e quando um complemento de objetivo não fica gravado.
  - Execução real numa instância isolada: conversa com links antigos fora do orçamento, pedido "me passa os links",
    links inteiros na resposta sem fonte externa.
  - No Telegram de produção: repetir o pedido do caso real.

## Validação (30/11/2026)

- `S505` (busca, ferramenta, contexto do turno, juiz) e `S500` estendido (complemento gravado uma vez). Os dois reprovam
  o código anterior. `npx tsc --noEmit` limpo.
- Execução real numa instância isolada (canal web, `glm-5.3:cloud` em todos os papéis). Cada conversa foi semeada direto
  na tabela `messages` com três links de vídeo da noite anterior, cada um seguido de "Baixa e me envia esse vídeo" e da
  resposta com o tema, mais 30 mensagens sem relação. Nada disso estava no histórico recente, como na VPS.
  1. **Primeira versão:** "Pode passar os links dos videos?" virou pergunta no juiz de suficiência. Respondida a
     pergunta, o `memory_search` achou a conversa e o turno levou cerca de 1 minuto, mas a resposta trocou os temas e
     esqueceu um link: com uma mensagem de cada lado, a resposta "baixei o vídeo do roteiro" do link 1 aparecia colada
     no link 2, e o limite de 8 achados deixou o link 1 de fora. Daí os trechos de ±3 mensagens e o corte declarado.
  2. **Com os trechos:** o pedido explícito ("os links do TikTok que eu te mandei ontem à noite") também virou pergunta
     no juiz. Daí a D4.
  3. **Com a D4:** os dois pedidos, o vago e o explícito, foram respondidos com os três links inteiros e o tema certo de
     cada um. O juiz marcou os links como resolvidos a partir da conversa anterior. O pedido vago levou 33 segundos do
     envio à resposta (na VPS, 18 minutos).
- Falta conferir no Telegram de produção, repetindo o pedido do caso real.
