# Arquitetura de Canais do NewClaw

## Filosofia do sistema

O NewClaw **não é um bot de Telegram, WhatsApp, Discord ou um Dashboard web**. O NewClaw é um
**Core de IA** (memória, planejamento, ferramentas, execução) que se comunica através de canais.
Um canal é apenas uma porta de entrada/saída — nunca um lugar onde a IA "pensa".

## Princípios

1. Todo canal é apenas um adaptador (`ChannelAdapter`).
2. Toda lógica de IA pertence ao Core (`AgentLoop`, `GoalOrchestrator`, `WorkflowEngine`,
   `ToolRegistry`, `MemoryManager`, `agentMediaHandlers`).
3. Todo canal produz um `NormalizedMessage` na entrada e consome um `NormalizedResponse` na saída.
4. Todo canal entra pelo mesmo `MessageBus.processMessage()`.
5. Toda funcionalidade nova (OCR, um novo parser de documento, um novo modelo de visão etc.) é
   implementada uma única vez no Core e passa a valer automaticamente para todos os canais.
6. `ChannelAdapter`s não contêm regras de negócio de IA.
7. Diferenças entre adapters só existem para atender limitações específicas da API de cada
   plataforma (chunking de mensagem longa, markdown→HTML, emojis, formato de anexo).
8. O pré-processamento de mídia produz **fatos** na `NormalizedMessage` — nunca decide o que a IA
   vai ver, nunca encerra o turno e nunca redige a resposta ao usuário (ver
   "Ingestão de mídia: fatos, não decisões", abaixo).

## Fluxo oficial

```
Canal (Telegram/Discord/WhatsApp/Signal/Dashboard)
        │
        ▼
  ChannelAdapter          — traduz o formato da plataforma → NormalizedMessage
        │
        ▼
  MessageBus.processMessage()
        │  (dedup, fila por conversa, comandos, onboarding)
        ▼
  agentMediaHandlers      — whisper (voz e arquivo de áudio), vision/OCR (foto/documento-imagem),
        │                    salva documentos, fotos e arquivos de áudio no workspace
        ▼
  GoalOrchestrator / AgentLoop   — Core: planejamento, ferramentas, memória
        │
        ▼
  MessageBus → adapter.send(NormalizedResponse)
        │
        ▼
  ChannelAdapter          — traduz a resposta → formato da plataforma
        │
        ▼
Canal
```

### Diagrama por camadas

```text
┌──────────────────────────────────────┐
│          Canais de Comunicação        │
│ Telegram │ WhatsApp │ Discord │ Web   │
└──────────────────────────────────────┘
                 │
                 ▼
┌──────────────────────────────────────┐
│          ChannelAdapters              │
└──────────────────────────────────────┘
                 │
                 ▼
┌──────────────────────────────────────┐
│          MessageBus                   │
└──────────────────────────────────────┘
                 │
                 ▼
┌──────────────────────────────────────┐
│             Core                      │
│ GoalOrchestrator                      │
│ AgentLoop                             │
│ Memory                                │
│ WorkflowEngine                        │
│ ToolRegistry                          │
│ agentMediaHandlers                    │
└──────────────────────────────────────┘
```

## Componentes do Core (nenhum adapter os conhece diretamente)

| Componente | Responsabilidade |
|---|---|
| `MessageBus` | Roteamento central: dedup por `messageId`, fila serial por conversa (`ConversationQueueManager`), comandos (`/clear` etc.), onboarding, dispara `agentMediaHandlers` e depois `GoalOrchestrator`/`AgentLoop`. |
| `AgentController` | Facade — instancia e conecta adapters, `MessageBus`, `AgentLoop`, `WorkflowEngine`, registra ferramentas e media handlers. |
| `agentMediaHandlers.ts` | `transcribeAttachment` (nota de voz: a transcrição é o pedido), `handleAudioFileAttachment` (arquivo de áudio: salva no workspace e transcreve à parte), `handleDocumentAttachment`/`handlePhotoAttachment` (Vision/OCR, salva no workspace). Aceita três origens de bytes: `fileId` (download via `adapter.downloadFile`), `attachment.url` (CDN direta, ex. Discord) ou `attachment.data` (base64 inline, ex. Dashboard web). |
| `GoalOrchestrator` / `AgentLoop` / `WorkflowEngine` | Planejamento, execução de ferramentas, memória, autorização de ações perigosas. |

Nenhum arquivo em `src/loop/` importa qualquer `*Adapter` — confirmado por auditoria (zero
referências). O Core não sabe que Telegram, Discord, WhatsApp, Signal ou o Dashboard existem.

## Ingestão de mídia: fatos, não decisões

Origem: `docs/decisoes/RFC-004_INGESTAO_DE_MIDIA_MULTIPLA.md` (Princípio 2), nascida de um
incidente real em que 12 imagens enviadas numa mesma conversa produziram 4 análises, 3 perdas
silenciosas e 9 respostas desconexas.

O pré-processamento de anexos (`MessageBus.processAttachments` → `agentMediaHandlers`) fica na
fronteira entre o canal e o Core, e por isso é o ponto onde é mais fácil — e mais danoso —
transformar uma etapa de tradução em uma etapa de decisão. A regra normativa:

> O pré-processamento observa **todos** os anexos, registra o que conseguiu e o que não conseguiu
> como **fato textual** na `NormalizedMessage`, e entrega ao Core. Ele nunca encerra o turno, nunca
> escolhe qual anexo a IA vai ver e nunca redige a resposta ao usuário.

É a mesma regra que `docs/ARCHITECTURE/EVIDENCE_PROVIDER_PATTERN.md` já estabelece para componentes
de conhecimento, aplicada à camada de ingestão: fornecer evidência para o Core ponderar, em vez de
decidir por ele.

Duas consequências que não são acidentais:

* **Um anexo que falha não interrompe os outros nem a conversa.** A falha é um fato como qualquer
  outro — o Core decide o que fazer com ela.
* **Mensagens de erro de anexo deixam de ser texto fixo do canal.** Quem verbaliza a falha é o LLM,
  que já obedece à diretiva de idioma (`buildLanguageDirective`) — e portanto responde em pt-BR,
  en-US ou es-ES conforme a configuração. Texto fixo emitido pelo canal nunca passa por esse
  mecanismo (ver "Gaps conhecidos").

## ChannelAdapters

Todos implementam a interface `ChannelAdapter` (`src/channels/ChannelAdapter.ts`):
`start()`, `stop()`, `send()`, `healthCheck()` são obrigatórios;
`sendToChat`, `sendTypingIndicator`, `downloadFile`, `sendVoice`, `sendDocument` são opcionais.

| Adapter | `downloadFile` | `sendVoice`/`sendDocument` | Como entrega bytes de anexo |
|---|---|---|---|
| Telegram | ✅ | ✅ | `fileId` → `bot.api.getFile` + download |
| Discord | ❌ | ❌ | `attachment.url` (CDN pública) |
| Web (Dashboard) | ❌ | ❌ | `attachment.data` (base64 inline, via `multipart/form-data`) |
| WhatsApp | ❌ | ❌ | ⚠️ nenhum — ver "Gaps conhecidos" |
| Signal | ❌ | ❌ | ⚠️ nenhum — ver "Gaps conhecidos" |

A diferença é **necessária**: cada plataforma entrega bytes de um jeito distinto (Telegram exige
um segundo request autenticado por `fileId`; Discord expõe CDN pública; o Dashboard não tem
"canal" real, então envia o arquivo já no corpo da requisição). `agentMediaHandlers` já sabe lidar
com as três formas — não há necessidade de forçar todo adapter a implementar `downloadFile`.

### Regras de negócio dentro de adapters?

Auditoria (`grep` por `AgentLoop|GoalOrchestrator|ToolRegistry|MemoryManager|WorkflowEngine` nos 5
adapters): **nenhuma ocorrência**. O que existe dentro de cada adapter é só:

* ✔ conversão de anexos (mimetype → `photo`/`audio`/`document`/`video`)
* ✔ conversão de markdown/emoji (`stripHtml`, `stripMarkdown`, `mdToTelegramHTML`)
* ✔ conversão de IDs (`fileId`, `jid`, `chatId`)
* ✔ limitações da API do canal (chunking de mensagem > 4096/2000 chars, confirmação de mídia)
* ✔ ACL por canal (`allowedUserIds`/`allowedJids`/`allowedNumbers`) — uma decisão binária de
  permitir/negar a entrada, não uma decisão de IA

Não há Planner, Skills, Memória, Prompt Engineering ou Ferramentas dentro de nenhum adapter.

## Dependências proibidas

Regra arquitetural verificável por `grep` — se aparecer, é bug de arquitetura, não estilo:

```text
src/loop/**  (GoalOrchestrator, AgentLoop, WorkflowEngine, GoalPlanner, ...)

    NUNCA importa

    TelegramAdapter, DiscordAdapter, WhatsAppAdapter, SignalAdapter, WebChannelAdapter
```

```text
src/channels/*Adapter.ts  (qualquer ChannelAdapter, incluindo futuros)

    NUNCA importa

    AgentLoop, GoalOrchestrator, WorkflowEngine, ToolRegistry, MemoryManager,
    PromptRegistry, SkillLoader
```

Um adapter só pode conhecer: `ChannelAdapter`/`NormalizedMessage`/`NormalizedResponse`/
`ChannelAttachment` (o "idioma comum"), `MessageBus` (para onde ele manda a mensagem normalizada)
e bibliotecas específicas da própria plataforma (grammY, discord.js, Baileys, signal-cli).

## Filosofia de reutilização

Antes de implementar uma funcionalidade nova, nessa ordem:

1. **Existe API nativa do Node/runtime que já resolve isso?** Use-a.
2. **Já existe implementação equivalente no Core** (`agentMediaHandlers`, uma tool, um serviço)?
   Reaproveite — não crie um segundo caminho.
3. **Já existe implementação em outro adapter** que resolve um problema parecido (ex: chunking de
   mensagem longa, download por URL)? Generalize/extraia em vez de copiar.
4. Só então, se nada acima resolve, escreva código novo — e escreva-o no Core, nunca dentro de um
   adapter específico (ver "Princípios de Evolução" abaixo).

## Princípios de Evolução

Quando uma nova capacidade surgir (análise de Excel, DWG, CAD, um novo parser, um novo modelo de
visão, um novo tipo de anexo):

```text
❌ Não implemente no Telegram.
❌ Não implemente no Dashboard.
❌ Não implemente no WhatsApp.
✔ Implemente no Core (agentMediaHandlers, uma tool nova, ou o serviço correspondente).

Os canais apenas passam a utilizá-la — nenhuma linha nova em nenhum adapter.
```

Se uma funcionalidade exige alterar mais de um `*Adapter.ts` para "funcionar em todo canal", isso
é sinal de que ela foi colocada no lugar errado — deveria estar em uma única linha do Core.

## Exceções arquiteturais documentadas

Nem todo desvio da regra "tudo passa pelo `MessageBus`" é um bug. Quando uma exceção legítima
existir (a de hoje, e outras que provavelmente surgirão), ela deve ser **documentada aqui**, não
deixada implícita no código — é isso que diferencia uma exceção arquitetural de uma gambiarra.

### workflowCallback — aprovação de ações perigosas

Os quatro adapters de mensageria (Telegram/Discord/WhatsApp/Signal) reconhecem o padrão de texto
`auth:<approve|reject>:<txnId>` (clique em botão de aprovação de ação perigosa) e chamam
`workflowCallback` diretamente — **sem passar por `MessageBus.processMessage()`**.

Isso é intencional, não um descuido: aprovar/rejeitar uma transação já pendente é uma ação de UI
binária, não uma mensagem de chat que precise ser interpretada pelo LLM. Rotear isso pelo pipeline
completo (fila, GoalOrchestrator, LLM) seria overhead desnecessário e semanticamente errado.

O que a auditoria encontrou de errado não foi o bypass em si, mas a **duplicação**: os quatro
canais tinham o mesmo bloco de ~30 linhas copiado (resume da transação, checagem de goal
pendente, envio da resposta, registro na sessão). Isso foi consolidado em
`AgentController.createWorkflowCallback(adapter, channel, format)` — um único ponto de
implementação parametrizado pelo adapter/canal/formato de saída.

### Agrupamento de álbum no Telegram — estado e janela de tempo dentro de um adapter

O `TelegramAdapter` mantém um buffer curto (`TELEGRAM_ALBUM_WINDOW_MS`, padrão 1500 ms) que junta
as mídias de um mesmo `media_group_id` numa única `NormalizedMessage` com N anexos.

É a única exceção onde um adapter guarda estado entre mensagens, e por isso está documentada aqui.
A justificativa: **o Telegram é a única plataforma suportada que fragmenta um álbum** — entrega um
update por item e anexa a legenda apenas ao primeiro. Discord e o Dashboard web já entregam N
anexos numa única mensagem. Sem o agrupamento, doze fotos enviadas juntas com a pergunta "explique
cada projeto" viravam doze conversas independentes, onze delas sem pergunta nenhuma (incidente de
04/08/2026: 27 minutos, nove respostas desconexas).

Isso é tradução do formato da plataforma para o idioma comum — exatamente o que o princípio 7
autoriza ao adapter. A alternativa, coalescer no `MessageBus`, imporia uma janela temporal a todos
os canais e também a mensagens de texto, mudando a semântica da conversa inteira para resolver a
peculiaridade de um canal.

Garantias do mecanismo: a janela conta a partir da primeira mídia e **não** é reiniciada a cada
item (um álbum grande não adia o próprio envio); atingir o teto de anexos despacha na hora; `stop()`
despacha o que estiver em montagem (mídia recebida não se perde no desligamento); mídia avulsa, sem
`media_group_id`, não espera nada. Cobertura: `S200`.

### Mensagens em sequência viram um turno — no `MessageBus`, sem janela de tempo

Mensagens de texto que chegam enquanto outra mensagem de texto da mesma conversa ainda **espera a vez na fila** entram
no mesmo turno que ela, na ordem (`MessageBus.textosEmEspera`). É o modo `collect` do OpenClaw (`messages.queue`). Caso
real (VPS, 03/11/2026): "Gera em PowerPoint editável" e "E me envia" chegaram juntas enquanto o turno anterior
terminava e viraram dois pedidos; o segundo, sozinho, não tinha objeto.

Não contradiz a decisão do álbum acima, que recusou coalescer no `MessageBus` **com janela temporal**: aqui não há
espera nenhuma. Uma mensagem com a fila livre roda na hora, sozinha; só se junta o que já ficaria parado esperando o
turno anterior. Anexos e comandos seguem sozinhos e encerram o agrupamento (juntar o que vem depois deles inverteria a
ordem da conversa). Mensagem que chega com um goal em execução continua indo para o goal (`trySupplementActiveGoal`),
antes deste agrupamento. A mensagem juntada recebe um aviso curto no próprio canal (o canal web precisa de uma resposta
para cada requisição). Cobertura: `S469`.

## Gaps conhecidos (não corrigidos nesta rodada — fora do escopo original)

**O Core não tem sistema de tradução — só o Dashboard tem.** O único mecanismo de idioma do Core é
`buildLanguageDirective(config.language)`, que instrui o **LLM** a responder em pt-BR/en-US/es-ES.
Toda string fixa que o Core emite diretamente ao usuário (mensagens de erro de anexo, ACK de fila
em `MessageBus`, texto do validador de objetivos em `GoalExecutionLoop`) sai **sempre em
português**, para qualquer usuário. O Dashboard, por outro lado, tem tabela de traduções nos três
idiomas com paridade de chaves garantida por teste (`S147`).

O caminho escolhido pela `RFC-004` não é criar um sistema de tradução no Core, e sim **reduzir a
quantidade de texto que o Core emite diretamente**: transformar o que hoje é resposta fixa em fato
para o LLM verbalizar. As mensagens de erro de anexo saem desse caminho na Sprint 013; as demais
permanecem como débito conhecido.

**WhatsApp e Signal não conseguem processar anexos hoje.** Ambos os adapters populam
`ChannelAttachment.fileId` mas nunca implementam `downloadFile()` nem preenchem `.data`/`.url`.
Como `agentMediaHandlers` só sabe obter bytes via `fileId`+`downloadFile` (só Telegram tem),
`.url` (só Discord) ou `.data` (Web), uma foto/áudio/documento enviado por WhatsApp ou Signal cai
no branch de erro (`"⚠️ Falha ao baixar o arquivo do canal ..."`) sem nunca chegar à IA.

Correção real exigiria, por canal:
* **WhatsApp**: usar `downloadMediaMessage` do Baileys para baixar o buffer no momento do
  recebimento (ou implementar `downloadFile` no adapter).
* **Signal**: `signal-cli` já grava o anexo em disco localmente — o adapter precisa ler esse
  arquivo local e popular `attachment.data`.

Isso não foi implementado agora porque é uma mudança em dois canais de produção que não há como
testar neste ambiente (sem sessão WhatsApp/Signal ativa) — ver com o operador antes de mexer.

**~~O Web Dashboard não consegue aprovar ações perigosas.~~ CORRIGIDO em 04/08/2026.** O
`WebChannelAdapter` recebe a mesma closure de `AgentController.createWorkflowCallback()` que os
outros quatro canais; a decisão chega por `POST /api/chat/auth-decision` (o equivalente do clique
no botão inline, já que o canal web não tem botão de plataforma) e a pendência é descoberta por
`GET /api/chat/active?sessionId=`, que consulta `WorkflowEngine.getPendingByConversation()`.
Cobertura: `S187`. Durante essa correção, a validação em execução real descobriu que o modo SAFE
não estava sendo aplicado no caminho de goal — ver `docs/decisoes/ADR-005_ONDE_VIVE_O_GATE_DE_ACAO_PERIGOSA.md`
(cobertura `S188`). O texto original do gap fica abaixo como registro histórico.

**O Web Dashboard não consegue aprovar ações perigosas.** Diferente de
Telegram/Discord/WhatsApp/Signal (ver seção "workflowCallback" acima), `WebChannelAdapter` nunca
recebe um `workflowCallback` — `AgentController` só injeta essa closure nos 4 adapters de
mensageria. Quando um goal disparado pelo Dashboard atinge `needs_auth` (ex.: `exec_command`
perigoso em modo SAFE), o `pendingTxnId` é criado normalmente e o goal fica `blocked` — mas não
existe nenhuma rota HTTP no Dashboard (`src/dashboard/routes/*.ts`) que reconheça o padrão
`auth:<approve|reject>:<txnId>` ou chame `WorkflowEngine.resume()`/`GoalOrchestrator.resumeFromAuth()`
— o goal fica preso esperando uma aprovação que o canal não tem como entregar, até expirar.
Achado durante a validação real do `ARCH-008` (2026-07-19, `docs/refatoracao-arquitetural-2026/SPRINTS/S17-ARCH-008.md`)
— contornado ali chamando `resumeFromAuth()` diretamente via `AgentController`, fora do canal, só
para fins de teste. Correção real exigiria um endpoint no Dashboard (ex.: `POST
/api/goals/:id/auth-decision`) que traduza a decisão do usuário (botão na UI) para a mesma chamada
que `createWorkflowCallback()` já faz para os outros 4 canais — não implementado porque está fora
do escopo do ARCH-008 (*No Opportunistic Refactoring*), registrado aqui para não ficar implícito.

## Como adicionar um canal novo

1. Criar `MeuNovoChannelAdapter implements ChannelAdapter`.
2. Na entrada: traduzir o evento da plataforma para `NormalizedMessage` e chamar
   `messageBus.processMessage(msg)`.
3. Na saída: implementar `send(response: NormalizedResponse, context)` traduzindo para a API da
   plataforma (chunking, formatação, anexos).
4. Registrar em `AgentController`: `messageBus.registerAdapter(new MeuNovoChannelAdapter(...))`.
5. Nada mais. Goals, ferramentas, memória, visão, OCR, whisper — tudo já funciona, porque tudo
   isso vive no Core e nunca no adapter.

Foi exatamente esse o caminho seguido para o Dashboard web: antes ele tinha um método próprio
(`AgentController.handleWebMessage`) que ia direto ao `AgentLoop`, sem fila, sem anexos, sem
`GoalOrchestrator`. Hoje `WebChannelAdapter` implementa a interface normal e o Dashboard é só mais
um canal — o upload de arquivo, visão e leitura de documento no chat web vieram de graça, sem
nenhuma lógica nova de IA, só reaproveitando o que Telegram/Discord já tinham.
