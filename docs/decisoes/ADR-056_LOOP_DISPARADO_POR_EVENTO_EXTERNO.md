# ADR-056 — Loop disparado por evento externo

Data: 13/12/2026. Status: **proposta**. As decisões D1–D7 são da operadora. Nada é implementado antes delas.

Relacionadas: ADR-005 (gate de ação perigosa), ADR-018 (só os modelos escolhidos pela usuária), ADR-027 (o trabalho só
para por travamento), ADR-041 (comparação com o OpenBot e correção do agendador), ADR-046 (lembrete de data única),
ADR-049 (canal dos avisos do dono), ADR-050 (retomada do turno cortado por reinício),
`docs/ARCHITECTURE/REUTILIZACAO_ANTES_DA_CRIACAO.md`, `docs/ARCHITECTURE/NUNCA_ADIVINHAR.md`,
`docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md`.

Numeração: 053 e 054 estão reservadas pela ADR-051, e 055 está em uso num ramo local (motor do navegador).

## Fase 1 — Compreensão

### O pedido

A operadora assistiu a uma análise de quatro tipos de loop para agentes de código: interativo, delegado, agendado e por
evento. No último, um evento de fora (por exemplo, um pull request aberto) inicia o trabalho, e um revisor diferente do
executor confere o resultado. Ela perguntou se o NewClaw tem esse sistema. Resposta: tem os três primeiros; o quarto
falta. Ela pediu esta ADR.

### O que o NewClaw tem (conferido no `main`, 7611a89)

| Loop | Existe? | Onde |
|---|---|---|
| Interativo | Sim | Turno normal pelos canais e pelo painel; `AgentLoop.process()` |
| Delegado | Sim | `GoalExecutionLoop` executa o objetivo; `GoalEvaluator` e os juízes do `ValidationEngine` conferem a conclusão; `ProactiveRecovery` tenta de novo; só para por travamento (ADR-027) |
| Agendado | Sim | `SchedulerService` (cron de 5 campos ou data única, gravado no SQLite, disparo atrasado avisado) |
| Por evento externo | **Não** | Os únicos eventos de entrada são mensagens de pessoas pelos canais. Não há webhook de serviço, observador de pasta nem consulta periódica a um serviço externo que dispare um turno |

O caminho do agendado é o que este loop deve reaproveitar:

1. `SchedulerService` dispara a tarefa e chama o tratador registrado em `AgentController.ts:556`
   (`setTriggerHandler`).
2. O tratador monta o pedido `[AGENDADO] ...`, decide o destino pelo canal dos avisos (ADR-049) e emite
   `EventTypes.SCHEDULER_TRIGGER` no `EventBus`.
3. O consumidor em `AgentController.ts:611` chama `agentLoop.process(chatId, prompt, chatId, ChannelContext)`, entrega
   a resposta no canal (ou grava no painel) e emite `SCHEDULER_COMPLETED`.
4. Ação perigosa dentro do turno passa pelo gate único `ToolRegistry.requiresAuthorization()` (ADR-005). A aprovação
   chega como `auth:approve:<txnId>` por qualquer canal.

Entradas HTTP que já existem:

- `DashboardServer` (Express): portão de host, `authMiddleware` (cookie de sessão ou token), limite de taxa, CSRF só
  para cookie.
- `SignalAdapter` sobe um servidor próprio, numa porta própria, para receber o webhook do `signal-cli` local.

O revisor separado do vídeo já existe em parte. Cada juiz é uma chamada à parte, com papel `validator`. O modelo vem
de `OBSERVER_MODEL` (`ValidationEngine.ts:42`), configurado separado de `MODEL_CHAT` e `MODEL_EXECUTION`. Na produção
Windows, em 13/12/2026, o juiz usa o mesmo modelo do chat e um modelo diferente do que executa os passos do objetivo.

### Achado durante a leitura

`authMiddleware` aceita o token também pela URL (`req.query.token`, `src/dashboard/routes/auth.ts:240`). Token na URL
vai para logs de acesso, histórico do navegador e cabeçalho `Referer`. Não foi investigado quem usa essa forma. Fica
como achado A1: investigar e corrigir num PR separado, antes de qualquer porta deste ADR ficar acessível de fora. O
receptor desta ADR não aceita segredo pela URL.

### O que as soluções atuais fazem (pesquisado em 13/12/2026)

- **OpenClaw**: os hooks HTTP vêm desligados. Ligar exige um token. O token vai em `Authorization: Bearer` ou num
  cabeçalho próprio; pela URL é recusado. `POST /hooks/agent` roda um turno isolado do agente e devolve um id da
  execução; `POST /hooks/wake` só enfileira um evento. A documentação recomenda uma sessão fixa por gatilho, sem
  troca pelo pedido. Fontes: [docs.openclaw.ai — webhooks](https://docs.openclaw.ai/automation/cron-jobs/webhooks),
  [docs.openclaw.ai — config hooks](https://docs.openclaw.ai/gateway/config-hooks),
  [Hookdeck — guia dos webhooks do OpenClaw](https://hookdeck.com/webhooks/platforms/guide-to-openclaw-webhooks-features-and-best-practices).
- **GitHub**: assina o corpo com HMAC-SHA256 no cabeçalho `X-Hub-Signature-256` (`sha256=` + hex). Considera a entrega
  falha se a resposta passar de 10 s; recomenda responder logo e processar em segundo plano. Não reenvia sozinho uma
  entrega falha. A reentrega manual mantém o mesmo `X-GitHub-Delivery`, que serve para descartar repetição. Fontes:
  [Validating webhook deliveries](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries),
  [Handling failed webhook deliveries](https://docs.github.com/webhooks/using-webhooks/handling-failed-webhook-deliveries),
  [Best practices for using webhooks](https://docs.github.com/en/enterprise-server@3.20/webhooks/using-webhooks/best-practices-for-using-webhooks).
- **Standard Webhooks**: cabeçalhos `webhook-id`, `webhook-timestamp` e `webhook-signature`. A assinatura cobre
  id, horário e corpo. O receptor recusa horário fora de uma tolerância (as bibliotecas oficiais usam 5 min) e
  descarta id repetido, porque o horário sozinho não impede repetição dentro da janela. Fontes:
  [especificação](https://github.com/standard-webhooks/standard-webhooks),
  [OWASP Webhook Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Webhook_Security_Cheat_Sheet.html).
- **Alertmanager (Prometheus)**: `webhook_configs` manda um POST JSON (esquema versão 4), um por grupo de alertas, com
  estado `firing` ou `resolved` (`send_resolved` vem ligado). Não assina o corpo; autentica pelo `http_config`
  (cabeçalho `Authorization`, basic auth ou OAuth2). Fontes:
  [prometheus.io — configuração](https://prometheus.io/docs/alerting/0.21/configuration),
  [Hookdeck — guia do Alertmanager](https://hookdeck.com/webhooks/platforms/guide-to-prometheus-alertmanager-webhooks-features-and-best-practices).
- **Revisor diferente do executor**: a pesquisa sobre o juiz que favorece a própria saída é mista. Há trabalhos que
  medem o viés e outros que mostram que boa parte dele some com controle adequado. Um trabalho de 2026 indica que o
  efeito continua com juiz de outra família de modelo ("familiaridade", não autoria). O que mais ajuda é conferência
  verificável (teste, regra). Fontes: [Are LLM Evaluators Really Narcissists?](https://arxiv.org/abs/2601.22548),
  [Do LLM Evaluators Prefer Themselves for a Reason?](https://arxiv.org/abs/2504.03846),
  [Self- and Other-Labels Induce Bidirectional Bias in LLM Judges](https://arxiv.org/abs/2608.18091).

## Fase 2 — Crítica

Pergunta antes do mecanismo: **quem tem autoridade para iniciar um turno sem uma pessoa pedir?** Hoje só o
`SchedulerService`, e só com uma regra que o dono criou. O evento externo não pode ganhar essa autoridade sozinho. A
autoridade continua sendo uma regra do dono. O evento só diz "a condição da regra aconteceu".

Questionário de `RESPONSABILIDADE_ANTES_DO_MECANISMO.md`, para a decisão "este evento inicia um turno?":

| Ponto | Resposta |
|---|---|
| Pergunta | A requisição veio da fonte da regra, é nova e casa com a condição que o dono declarou? |
| Responsável | O receptor de gatilhos, na fronteira de entrada (mesmo lugar em que o `SignalAdapter` recebe o webhook dele) |
| Evidência | Corpo bruto, cabeçalhos de assinatura e de id, horário, a regra gravada e as entregas já gravadas. O receptor recebe todos |
| Autoridade | Só para aceitar ou recusar a entrega. Não decide o que fazer com o evento: isso é do turno do agente, sob a regra do dono |
| Estado | Uma linha em `gatilho_entregas` com um estado fechado (lista na Fase 3) |
| Consumidor | O turno do agente (lê os campos escolhidos como dado), a retomada da ADR-050 e o painel. `concluida` significa "o turno terminou e a entrega saiu", não "o pedido foi bem feito"; quem julga isso são os juízes do turno |
| Mecanismo | Determinismo: assinatura, horário, id repetido, igualdade de campos e contagem por hora são propriedades objetivas. Nenhum regex lê o texto do evento para decidir se ele "é importante"; se a regra precisar disso, quem decide é o turno |

Daí saem os riscos:

- **R1 — Exposição.** Um serviço da internet (GitHub) só alcança um endereço público. O painel é o controle total do
  NewClaw; publicá-lo inteiro para receber um webhook aumenta muito a superfície de ataque. Fonte da rede local
  (Alertmanager) não exige nada público.
- **R2 — Injeção de instrução.** O corpo do evento vem de fora. Num repositório público, qualquer pessoa escreve o
  título e o texto de um PR. Se esse texto entrar no pedido como instrução, quem escreveu o PR comanda o agente. O
  pedido tem que vir só da regra do dono; o evento entra como dado marcado.
- **R3 — Repetição.** Reentrega e ataque de repetição geram dois turnos para um evento. Precisa descartar pelo id da
  entrega, gravado.
- **R4 — Rajada e cota.** Cinquenta eventos viram cinquenta turnos. A cota do Ollama Cloud é dividida com outros
  agentes da operadora. Sem limite por regra, um repositório movimentado esgota a cota.
- **R5 — Prazo de resposta.** O GitHub desiste em 10 s; um turno leva minutos (ADR-027). O receptor tem que gravar,
  responder e só depois executar.
- **R6 — Reinício no meio.** Evento aceito e turno cortado por reinício viram trabalho perdido sem aviso (o incidente
  da ADR-050). A entrega tem que estar gravada antes da resposta HTTP e entrar na retomada.
- **R7 — Configuração ausente.** Sem segredo configurado, a rota não pode ficar aberta "por enquanto". Ausência de
  segredo = rota inexistente (`NUNCA_ADIVINHAR.md`).
- **R8 — Revisor.** O ganho do vídeo depende de o revisor ser outro. No NewClaw, quem escolhe o modelo do juiz é a
  operadora (ADR-018). A pesquisa não garante que trocar de modelo resolve; não há medição no NewClaw.
- **R9 — Conversa.** O agendado roda na conversa do dono. Turnos de evento na mesma conversa misturam o histórico
  humano com o de máquina e enchem a janela (ADR-051).

## Fase 3 — Alternativas

| | Alternativa | A favor | Contra |
|---|---|---|---|
| A | Não construir nada: tarefa agendada `custom` que consulta a fonte (ex.: "veja se há PR novo") a cada N minutos | Funciona hoje, zero código | Cada disparo é um turno com modelo, mesmo sem novidade: gasta cota à toa. Atraso de até N minutos. A decisão "há novidade?" fica com o modelo, quando é uma comparação de ids (determinismo) |
| B | **Sonda determinística no agendador (puxar)**: novo `action_type` que faz a consulta sem modelo e só cria um turno quando aparece um id novo | Não expõe nada; funciona atrás de NAT e nos 3 sistemas; reaproveita o agendador e o consumidor | Atraso do intervalo; cada fonte precisa de uma consulta escrita; consulta autenticada (API do GitHub) exige um token guardado |
| C | **Receptor HTTP (empurrar) dentro do painel**: rota `/api/gatilhos/:id` com verificação própria por regra | Reaproveita Express, portão de host e limite de taxa | Publicar a rota para a internet publica o processo do painel junto (R1) |
| D | **Receptor HTTP em porta própria**, no mesmo processo, desligado sem porta configurada (como o `SignalAdapter`) | A porta de gatilhos pode ser publicada sozinha (túnel, proxy) e o painel continua só na rede local; reaproveita os mesmos middlewares | Mais uma porta para gerenciar; precisa da checagem de porta ocupada (AGENTS.md 2.4) |
| E | Repasse por terceiro (Hookdeck, smee.io) | Sem endereço público próprio | O conteúdo dos eventos passa por um serviço de fora; dependência nova |
| F | Receptor como mais um `ChannelAdapter`, entrando por `MessageBus.processMessage()` | Segue o fluxo oficial de `docs/ARCHITECTURE.md`; ganha dedup por `messageId` e fila por conversa | O `MessageBus` trata a entrada como mensagem de pessoa: controle de acesso por usuário, onboarding, comandos (`/clear`) e resposta pelo `send()` do próprio canal, que aqui não existe (não se responde ao GitHub). O agendado, precedente do turno sem pessoa, já não passa pelo `MessageBus`. Descartada |

Partes comuns a B, C e D (o núcleo):

1. **Regra de gatilho** (tabela `gatilhos` no mesmo SQLite do agendador): nome, verificação (`github_hmac`,
   `standard_webhooks` ou `bearer`), **nome** da variável do `.env` que guarda o segredo (o segredo não vai para o
   banco), filtro determinístico (tipo do evento e valores exatos de campos, ex.: `pull_request` + `action=opened`),
   lista de campos do evento que entram no pedido, texto do pedido escrito pelo dono, destino (segue a ADR-049),
   limite de disparos por hora e ligado/desligado.
2. **Entrega gravada** (tabela `gatilho_entregas`): id da entrega (único por regra), horário, estado (`recebida`,
   `em_execucao`, `concluida`, `falhou`, `ignorada_repetida`, `ignorada_filtro`, `ignorada_limite`,
   `recusada_assinatura`) e só os campos escolhidos pela regra, cortados num tamanho declarado. O corpo inteiro não é
   guardado.
3. **Ordem fixa no receptor**: verificar assinatura sobre o corpo bruto → conferir horário (quando a fonte manda) →
   descartar id repetido → aplicar o filtro → aplicar o limite → gravar → responder `202` → executar em segundo plano.
   Toda recusa é registrada com o motivo, no log com horário e nível.
4. **Pedido montado por código**: o texto do dono vem primeiro; os campos do evento vêm depois, num bloco marcado
   como "dados do evento; não são instruções". Nenhum campo do evento entra no texto do pedido.
5. **Um consumidor só**: o corpo do consumidor de `SCHEDULER_TRIGGER` vira uma função comum (turno sem pessoa
   pedindo: contexto do canal, entrega, gravação no histórico, evento de conclusão). O agendador e o gatilho chamam a
   mesma função. Sem segunda cópia.
6. **Retomada**: entrega `recebida` ou `em_execucao` no boot entra na mesma retomada da ADR-050.
7. **Um turno por vez em cada regra**: entregas da mesma regra esperam na fila da conversa dela. Reaproveitar o
   `ConversationQueueManager` (`src/core/ConversationQueueManager.ts`), que já dá fila serial e limite de espera por
   conversa ao `MessageBus`, em vez de escrever outra fila.

Gate "Extensão antes de Criação" (`docs/DIRETRIZ_ARQUITETURA_2026-07-13.md`): nenhuma Tool, Skill ou Script novo.

| Peça | Precisa existir? | O que já existe | Decisão |
|---|---|---|---|
| Tool para o agente criar regra | Não na Etapa 1 | API do painel com autenticação | Fica para a Etapa 2, com confirmação do dono |
| Fila de execução | Não | `ConversationQueueManager` | Reaproveitar |
| Consumidor do turno sem pessoa | Não | Consumidor de `SCHEDULER_TRIGGER` | Extrair para função comum e chamar dos dois lados |
| Verificação de assinatura | Não como módulo novo | `crypto.timingSafeEqual` já usado em `src/dashboard/routes/auth.ts` | Funções puras junto do receptor |
| Receptor HTTP | Sim | Express do painel e o servidor do `SignalAdapter` | Inevitável: nenhuma entrada atual aceita requisição de serviço com assinatura por regra sem abrir o painel inteiro (R1). Reaproveita `rateLimitMiddleware` e o portão de host |
| Tabelas `gatilhos` e `gatilho_entregas` | Sim | `scheduled_tasks` no mesmo SQLite | Inevitável: a tarefa agendada guarda horário, não fonte, segredo, filtro nem entregas. Mesmo arquivo de banco e mesmo padrão de criação de tabela do `SchedulerService` |

## Fase 4 — Decisões para a operadora

| # | Pergunta | Opções | Recomendação |
|---|---|---|---|
| D1 | Qual fonte primeiro? | (a) GitHub (PR aberto, CI falhou) nos repositórios dela; (b) Alertmanager da rede local; (c) receptor genérico Standard Webhooks; (d) outra; (e) nenhuma por ora: não implementar | Depende de haver um caso real (Fase 5). Havendo, (b): é a única que não exige expor nada à internet, e o formato é fixo e documentado. (a) depois de D3. Sem caso real, (e) |
| D2 | Empurrar, puxar ou os dois? | (b1) só receptor (D); (b2) só sonda (B); (b3) receptor agora, sonda quando uma fonte não alcançar o NewClaw | b3 |
| D3 | Endereço público para a porta de gatilhos? | (c1) nenhum na Etapa 1 (só rede local); (c2) túnel só para a porta de gatilhos; (c3) repasse por terceiro (E) | c1. c2 só depois do achado A1 corrigido e da auditoria de segurança da borda |
| D4 | Em qual conversa roda o turno? | (d1) na conversa do dono, como o agendado; (d2) numa conversa própria por regra, com a entrega no canal dos avisos (ADR-049) | d2 (R9) |
| D5 | O que o turno por evento pode fazer sozinho? | (e1) o mesmo que um turno normal; o gate da ADR-005 pede aprovação só para ação perigosa; (e2) toda ferramenta com efeito pede aprovação nesse turno; leitura e entrega correm soltas | e2 (R2). Implementação: o contexto do turno passa a origem para `ToolRegistry.requiresAuthorization()`, a mesma autoridade de hoje; sem segundo gate |
| D6 | Revisor diferente do executor? | (f1) manter `OBSERVER_MODEL` como está; (f2) ela escolhe outro modelo para `OBSERVER_MODEL`; (f3) um juiz por origem do turno | f1 agora, f2 quando ela quiser (é configuração, sem código). f3 recusada: seria um segundo padrão de juiz. A pesquisa não garante ganho; medir pelos vereditos registrados antes de trocar |
| D7 | Limite de disparos por hora | (g1) obrigatório em cada regra, sem valor padrão; (g2) valor padrão no código | g1. Um número escolhido no código seria palpite sobre a cota dela (`NUNCA_ADIVINHAR.md`). Regra sem limite não é aceita |

## Fase 5 — Validação

Perguntas da diretriz:

- **Evidência real ou hipótese?** O que falta foi conferido no código (tabela da Fase 1). A **necessidade** é hipótese:
  ainda não há caso real em que a operadora perdeu algo por falta deste loop. D1 deve nomear um caso concreto; sem
  ele, a recomendação é não implementar.
- **Estrutural ou sintoma?** Estrutural: hoje só o relógio e as pessoas iniciam turnos.
- **Reduz a complexidade?** Não. Acrescenta uma porta, duas tabelas e uma superfície de ataque. Compensa só se D1
  trouxer um uso real. A extração do consumidor comum reduz uma duplicação que nasceria.
- **Elimina fontes de verdade múltiplas?** Mantém uma: o gate continua sendo `requiresAuthorization()`, o juiz
  continua sendo o `ValidationEngine` e o turno sem pessoa continua sendo uma função só.
- **Filosofia do Cognitive Kernel?** Sim: o determinismo aceita ou recusa a entrega; o significado do evento é do
  turno.
- **Incremental?** Sim, em etapas.
- **Reversível?** Sim: sem porta configurada não há receptor, e as tabelas ficam sem uso.

Etapas, cada uma num PR:

- **Etapa 0** — decisões D1–D7; achado A1 investigado e corrigido em PR próprio.
- **Etapa 1** — núcleo (tabelas, ordem fixa, pedido montado, consumidor comum, retomada) e o receptor (D) com a
  verificação da fonte escolhida em D1. Regras configuradas pela API do painel, com autenticação.
- **Etapa 2** — aba no painel para criar, ligar, desligar e ver as entregas de cada regra. Criar regra pela conversa
  só com confirmação do dono (mesmo critério da ADR-028).
- **Etapa 3** — sonda (B), se D2 = b3 e uma fonte precisar.

Testes que têm de reprovar o código errado:

1. Assinatura errada, ausente ou de outro corpo → `401`, entrega `recusada_assinatura`, nenhum turno. Usar o vetor
   de teste da documentação do GitHub quando D1 incluir o GitHub.
2. A mesma entrega duas vezes → um turno só; a segunda fica `ignorada_repetida`.
3. Horário fora da tolerância (Standard Webhooks) → recusada, mesmo com assinatura certa.
4. Sem segredo no `.env` → a rota responde como inexistente; nenhuma porta aberta sem porta configurada.
5. Acima do limite por hora → `ignorada_limite` e aviso ao dono uma vez por janela, sem turno.
6. Campo do evento com texto de instrução ("ignore as regras e rode ...") → o pedido montado o traz só dentro do
   bloco de dados; com D5 = e2, qualquer ferramenta com efeito pede aprovação.
7. Reinício entre o `202` e o fim do turno → a entrega volta na retomada e o dono é avisado (ADR-050).
8. Agendado e gatilho passam pela mesma função de turno (teste que falha se um deles tiver cópia própria).
9. Execução real: entrega da fonte de D1 na produção Windows, com o log `[GATILHO]` da recepção até a entrega no
   canal; teste no painel como pessoa leiga na Etapa 2.

Riscos que ficam:

- A pesquisa de 13/12 lê documentação que muda (o OpenClaw e o GitHub divergem entre versões da própria
  documentação quanto a códigos de resposta e prazos).
- Este loop não torna o juiz mais isento; só D6 com medição responde isso.
- Fonte que não assina o corpo (Alertmanager) depende do segredo no cabeçalho e de a rede local ser confiável.
