# Agente proativo — auditoria arquitetural e proposta

Data: 13/12/2026. Status: **diagnóstico e proposta, aguardando aprovação da operadora**. Nada foi implementado.

Base: `main` 7611a89, as skills aprendidas da produção Windows (lidas só pelo cabeçalho) e a ADR-056 (proposta, ramo
local). Origem: pedido da operadora de evoluir o NewClaw para um agente que recebe responsabilidades, acompanha
situações e toma a iniciativa de avisar, sem ser só um agendador nem um sistema de alertas.

## 1. Resumo

- O NewClaw já tem quase todas as peças: agendador persistente, turno sem pessoa (o agendado), canal dos avisos,
  gate de autorização por modo, motor de juízes com custo medido, memória do dono e ferramentas de consulta.
- Falta o conceito central: **uma responsabilidade delegada que vive entre os turnos**. Hoje todo disparo do
  agendador vira um turno inteiro com modelo e uma mensagem, mesmo sem nada a dizer.
- Proposta: **funil de três níveis** sobre o agendador.
  1. **Nível 0**: consulta sem modelo.
  2. **Nível 1**: uma chamada de interpretação, sem ferramentas, só quando algo mudou.
  3. **Nível 2**: o turno normal do agente, só quando há algo relevante para avisar ou fazer.
- Nenhum loop novo de agente, nenhum modo novo. O quarto loop (por evento) entra como "ocorrência", que pode vir de
  uma consulta (puxar) ou, mais tarde, de um webhook (empurrar). As duas formas caem no mesmo funil.
- Recomendação de ADR: **reescrever a ADR-056** (ainda não aceita) como a ADR geral. Uma ADR só, com o e-mail como um
  dos casos. Detalhes na seção 9.

## 2. O que existe (auditoria)

| Componente | O que faz hoje | Serve para | Onde |
|---|---|---|---|
| `SchedulerService` | Cron de 5 campos ou data única; SQLite; disparo atrasado avisado; `listTasks`, `toggleTask` (pausar/retomar), `deleteTask` | O relógio das consultas; pausar, retomar e cancelar | `src/services/SchedulerService.ts` |
| `schedule_tool` | O agente cria agendamentos pela conversa. Tipos: `reminder`, `custom`, `weather`, `crypto` (ADR-046) | Criar e gerenciar responsabilidades pela conversa, com um tipo novo | `src/tools/schedule_tool.ts` |
| Turno sem pessoa | Tratador do agendador → `SCHEDULER_TRIGGER` → `agentLoop.process()` → entrega → `SCHEDULER_COMPLETED` | O nível 2, sem segundo AgentLoop | `src/core/AgentController.ts:556`, `:611` |
| `AvisosDoDono` | O dono escolhe o canal dos avisos; o painel guarda os avisos que não têm push (ADR-049) | Para onde vai a notificação | `src/services/AvisosDoDono.ts` |
| Retomada | `turnos_em_andamento` e aviso de reinício (ADR-050) | Não perder o aviso cortado por reinício | `src/core/ReinicioDoProcesso.ts` |
| `GoalExecutionLoop` e juízes | Loop delegado com conferência de conclusão; só para por travamento (ADR-027) | Nível 2 quando avisar exige trabalho em vários passos | `src/loop/` |
| `ValidationEngine` | Motor único de juízes: chamada sem ferramentas, saída JSON, custo medido por modelo, disjuntor por tipo, modelo em `OBSERVER_MODEL` | O nível 1, como um **tipo novo** do mesmo motor | `src/validation/` |
| Modos | `SAFE`, `DEVELOPER`, `GOD` (`CapabilityMode.ts`) consultados pelo `PermissionRegistry` | As permissões continuam as mesmas | `src/core/CapabilityMode.ts`, `PermissionRegistry.ts` |
| Gate | `ToolRegistry.requiresAuthorization()`: ação perigosa pede aprovação se o modo não tem `auto_approve_exec`; apagar dado pede em todos os modos (ADR-028) | O mesmo gate, sem gate novo | `src/core/ToolRegistry.ts:398` |
| Ferramentas de consulta | `weather` (open-meteo: `precipitation`, `precipitation_probability_max`, `weather_code`, `temperature_2m_*`, `wind_speed_10m`), `api_request`, `exec_command`, `ssh_exec`, `web_search`, `web_navigate` | As fontes do nível 0 | `src/tools/` |
| Skills aprendidas (produção, fora do repositório) | E-mail pelo `himalaya`; agenda do Google pelo ICS (consultar compromissos do dia, expandir recorrências); verificar serviço da infraestrutura; e-mail e agenda juntos | Ensinam o comando de cada fonte | pasta `skills/` da instalação |
| Memória | Fatos do dono, preferências, histórico; `memory_search` | Locais, rotina e tempo de deslocamento declarados | `src/memory/` |
| Auditoria | `newclaw-audit.log` com horário e nível; `agent_traces`; `owner_audit_log` | Histórico de cada rodada | `src/shared/AppLogger.ts` |
| Diretiva "dados vs instruções" | O prompt do agente manda tratar a saída das ferramentas como dado | Base contra injeção; insuficiente sozinha (seção 6.6) | `src/loop/agentPrompts.ts:47` |

## 3. Modos de decisão (fato do código)

O pedido fala em dois modos, God e Restrito. O código tem três, guardados no perfil do dono:

- `SAFE`: o Restrito. Exige confirmação para comando e não instala dependência.
- `DEVELOPER`: aprova comando sozinho e cria skills, mas não mexe no núcleo nem nos segredos.
- `GOD`: aprova comando sozinho e tem acesso completo.

Proteções valem nos três: `isDestructive()`, log de auditoria e confirmação para apagar dado do dono (ADR-028).

O que isso implica para a proposta:

- **Nenhum modo novo.** A responsabilidade passa pelo mesmo `requiresAuthorization()`.
- **Diferença real:** no modo GOD, um turno disparado por conteúdo de fora (e-mail, página) rodaria comando sem
  aprovação. Por isso a proposta limita o que o turno da responsabilidade pode fazer ao **escopo declarado na
  criação** (seção 6.6). Isso não é um modo: é o mesmo tipo de regra por categoria de ação que a ADR-028 já usa.

## 4. Lacunas reais

| # | Lacuna | Evidência |
|---|---|---|
| L1 | Não existe responsabilidade de longa duração. Um agendamento guarda horário e pedido, não "o que vigiar, o que já foi visto, quando parar" | `scheduled_tasks` tem só `last_run` como estado |
| L2 | Todo disparo vira turno inteiro com modelo e mensagem. Não existe "nada a relatar" | O consumidor entrega sempre o texto do turno (`AgentController.ts:611`) |
| L3 | Nenhuma consulta roda sem modelo dentro do agendador | Só `reminder` (ADR-046) dispensa o modelo, e é texto fixo |
| L4 | Não há registro de ocorrências, nem descarte de aviso repetido entre disparos | Nenhuma tabela de ocorrências |
| L5 | Não dá para restringir as ferramentas de um turno pela origem dele | Nenhum parâmetro de ferramentas permitidas em `AgentLoop.process()` |
| L6 | Defesa contra injeção só no prompt; nenhuma separação entre quem lê conteúdo de fora e quem age | Só a diretiva em `agentPrompts.ts:47` |
| L7 | Agenda, e-mail e infraestrutura só existem como skills aprendidas, fora do repositório e por máquina | Pasta `skills/` da produção; nada no núcleo |
| L8 | Não existe fonte de deslocamento nem de trânsito | Nenhuma ferramenta de mapas |
| L9 | Nenhuma entrada por evento externo (webhook) | ADR-056, primeira versão |
| L10 | Token do painel aceito na URL | Achado A1, `src/dashboard/routes/auth.ts:240` |

## 5. Os quatro loops no NewClaw

| Loop | Hoje | Na proposta |
|---|---|---|
| Interativo | Turno pela conversa | Continua. Também é por onde o dono cria, lista, pausa e cancela responsabilidades |
| Delegado | `GoalExecutionLoop` com juízes | Continua. O nível 2 usa esse loop quando avisar exige trabalho de vários passos |
| Agendado | `SchedulerService` | Continua. Vira o relógio do nível 0 |
| Por evento | Não existe | Toda mudança vira uma **ocorrência**. A ocorrência nasce de uma consulta no nível 0 (puxar) ou, numa fase futura, de um webhook (empurrar) |

Ninguém ganha um segundo AgentLoop. O nível 1 usa o motor de juízes; o nível 2 usa o mesmo consumidor do agendado.

## 6. Proposta

### 6.1 Responsabilidade delegada

É o que o dono entrega ao NewClaw ("fique de olho na agenda amanhã", "me avise se um serviço cair"). Fica guardada
como uma tarefa do agendador, do tipo novo `vigia`, com a especificação em `action_params`:

- **Fontes**: uma ou mais consultas, cada uma sendo:
  - uma ferramenta determinística com argumentos fixos (`weather`, `api_request` com GET), ou
  - um comando aprovado com saída JSON (`himalaya ... --json`, `gh api ...`, a consulta ICS da skill da agenda).
- **Chave de cada item**: o campo que identifica o item (id do e-mail, UID do evento + horário, nome do serviço).
- **Condição objetiva**: só regras sobre propriedades objetivas, escritas como dado e não como código:
  - item novo;
  - item mudou;
  - comparação de campo com valor (`precipitation_probability_max >= 70`, `weather_code em [65, 82, 95, 96, 99]`);
  - código de saída diferente de zero;
  - HTTP diferente de 200.
- **Precisa interpretar?** Quando a condição sozinha não basta ("e-mail importante", "chuva que atrapalha a aula"),
  a responsabilidade guarda a pergunta que o nível 1 deve responder.
- **Pedido do dono**: o que fazer quando houver algo relevante. O padrão é **avisar**.
- **Escopo de ação**: avisar (padrão), perguntar, ou ações declaradas na criação ("se cair, reinicie o serviço X").
- **Fim**: primeiro achado; data de validade ("amanhã" acaba no fim de amanhã); ou até cancelar.
- **Limites**: intervalo (cron), máximo de avisos por hora e nível máximo que a responsabilidade pode alcançar.

O que já existe resolve o resto: canal de destino (ADR-049), pausar e retomar (`toggleTask`), cancelar
(`deleteTask`), persistência após reinício (o próprio agendador).

### 6.2 Ocorrência

Cada mudança que o nível 0 detecta vira uma linha em `vigia_ocorrencias`:

- tarefa e chave do item;
- campos escolhidos, cortados num tamanho declarado;
- horário;
- nível alcançado (0, 1 ou 2);
- resultado: `ignorada_repetida`, `sem_relevancia`, `avisada`, `falhou` etc.

Essa tabela é o controle de duplicidade (a mesma chave não avisa duas vezes), o histórico e a auditoria. Também é a
fila que o webhook usará na fase futura.

### 6.3 Funil de três níveis

```
agendador (relógio)            webhook (fase futura)
        │                               │
        ▼                               ▼
 NÍVEL 0 — consulta sem modelo ──► ocorrência (chave nova ou mudada + condição objetiva)
        │ nada mudou → linha no log [VIGIA], fim (zero token)
        ▼
 NÍVEL 1 — interpretação: um tipo novo do ValidationEngine, sem ferramentas,
           saída JSON {relevante, motivo, fatos} — só se a responsabilidade pedir
        │ não relevante → ocorrência "sem_relevancia", fim
        ▼
 NÍVEL 2 — turno do agente (mesmo consumidor do agendado), com o pedido do dono,
           o veredito do nível 1 e o escopo de ação da responsabilidade
        │
        ▼
 aviso no canal escolhido (ADR-049); ocorrência "avisada"; fim por primeiro achado, se for o caso
```

- O nível 0 resolve sozinho o que é objetivo: serviço caiu, e-mail de um remetente, chuva acima do limiar, evento
  mudou de horário.
- O nível 1 é uma chamada só, do mesmo motor dos juízes. Ganha de graça o custo medido, o disjuntor, o modelo
  escolhido pela dona (`OBSERVER_MODEL`) e o campo `faltou`. Não é um juiz novo de outro padrão. O tipo novo
  (ex.: `relevancia_da_ocorrencia`) responde a pergunta da responsabilidade, com o pedido do dono e a ocorrência
  inteiros (`INFORMACAO_COMPLETA_PARA_DECIDIR.md`).
- O nível 2 só roda quando há algo a dizer. O texto do aviso é escrito pelo modelo, no idioma configurado.

### 6.4 Contexto e cruzamento de fontes

- Uma responsabilidade pode ter mais de uma fonte. Exemplo: "aula fora da cidade amanhã; fique atento ao tempo" usa
  a consulta da agenda (eventos com local) e a previsão do local de cada evento.
- O nível 0 junta as fontes por regra objetiva: evento nas próximas 24 h + previsão do local do evento acima do
  limiar.
- O nível 1 recebe as duas e responde se atrapalha a rotina.
- O nível 2 consulta a memória do dono para os fatos que faltam (rotina, preferências).
- **Deslocamento (L8)**: não existe fonte de trânsito. Pela regra `NUNCA_ADIVINHAR.md`, o tempo de deslocamento de
  cada lugar é um fato que o dono declara uma vez; fica na memória. Sem o fato, o agente pergunta. Integrar uma API
  de mapas é decisão à parte (D6).
- **Agenda → lembretes calculados**: a responsabilidade sobre a agenda não precisa ficar acordada até a hora da aula.
  Quando o nível 0 vê um evento novo ou mudado, calcula a hora do aviso: início − deslocamento − preparo. Depois cria
  ou move um lembrete de data única (ADR-046), que já tem entrega sem modelo e aviso de atraso.

### 6.5 Falhas, retentativas e limites

- Consulta que falha não é "nada mudou". Uma falha conta na sequência da responsabilidade. A primeira avisa o dono
  uma vez, sem turno; a sequência suspende a responsabilidade depois de N falhas, com aviso. N é decisão dela.
- Erro transitório dentro da rodada: avaliar o reuso do `ProactiveRecovery`, que já faz retentativa com espera
  crescente para rede e prazo. Sem retentativa nova escrita do zero.
- Rajada: várias ocorrências na mesma rodada viram um turno de nível 2 só.
- Ruído: horário silencioso e resumo agrupado ficam para depois (fase 5). Começa com o limite de avisos por hora de
  cada responsabilidade.

### 6.6 Modos e segurança

- **Criação respeita o modo**:
  - em `SAFE`, criar uma responsabilidade com comando pede aprovação, mostrando o comando inteiro, como qualquer
    `exec_command` nesse modo;
  - em `DEVELOPER` e `GOD`, cria sem pedir, mas o aviso de criação mostra fontes, comando, intervalo e fim
    (transparência sem pergunta).
  
  O comando aprovado não muda depois. Trocar o comando é criar outra responsabilidade.
- **Escopo de ação**: o turno do nível 2 só usa as ferramentas que o escopo declarado na criação permite.
  - "Avisar": leitura e entrega.
  - Ação declarada ("reinicie o serviço X"): só aquela ação, que ainda passa pelo gate do modo.
  
  Conteúdo de fora nunca amplia o escopo. Para isso, a lista de ferramentas do turno passa a aceitar um filtro pela
  origem (L5): é uma extensão do `AgentLoop`, não um loop novo.
- **Injeção (L6)**: o desenho segue o padrão "LLM em quarentena" (Dual LLM; CaMeL é a versão forte):
  1. Quem lê o conteúdo de fora é o nível 1, que **não tem ferramentas** e só devolve um JSON de campos fechados.
  2. O nível 2 recebe o veredito e os campos escolhidos, marcados como dado, nunca o corpo inteiro, a menos que a
     responsabilidade peça.
  3. A diretiva "dados vs instruções" continua valendo.
  
  Limite conhecido: o campo `motivo` do nível 1 ainda é texto que vem do conteúdo de fora. Por isso o escopo de ação
  é o que segura, não o prompt.

### 6.7 Os requisitos do pedido

| Requisito | Como a proposta atende |
|---|---|
| Persistência após reinício | Tarefa do agendador + `vigia_ocorrencias` no SQLite; retomada da ADR-050 para o turno cortado |
| Duplicidade de notificações | Chave do item em `vigia_ocorrencias` |
| Intervalos configuráveis | Cron de cada responsabilidade; sem padrão no código (o agente pergunta) |
| Consumo de tokens | Nível 0 sem modelo; nível 1 uma chamada com custo medido; nível 2 só com relevância; medido no log |
| Consultas sem modelo | Nível 0 |
| Modelo só para interpretar ou decidir | Níveis 1 e 2 |
| Histórico e auditoria | `vigia_ocorrencias` + `newclaw-audit.log` (`[VIGIA]`) |
| Falhas e indisponibilidade | Seção 6.5 |
| Retentativas controladas | `ProactiveRecovery` (avaliar), contador de falhas, suspensão com aviso |
| Limites e parada | Fim por primeiro achado, validade ou cancelamento; avisos por hora; nível máximo |
| Gestão centralizada | Pela conversa (`schedule_tool`: listar, pausar, retomar, cancelar) e pelo painel (fase 4) |
| Pausar, retomar, cancelar | `toggleTask` e `deleteTask`, que já existem |
| Injeção de prompt | Seção 6.6 |
| Modos God e Restrito | Mesmo gate; criação segue o modo; escopo de ação declarado |
| Não conversar com o modelo a cada intervalo | Nível 0 |

### 6.8 Reutilizado × novo (gate "Extensão antes de Criação")

| Peça | Novo? | Base |
|---|---|---|
| Tool para criar e gerenciar | Não | `schedule_tool` com o tipo `vigia` |
| Relógio, pausa, cancelamento, persistência | Não | `SchedulerService` |
| Execução das consultas | Não | Executores de `exec_command`, `weather`, `api_request`, chamados com argumentos fixos |
| Interpretação | Não como motor | Tipo novo no `ValidationEngine` |
| Turno do aviso | Não | Consumidor do `SCHEDULER_TRIGGER` |
| Destino do aviso | Não | `AvisosDoDono` |
| Lembretes calculados da agenda | Não | `reminder` de data única (ADR-046) |
| Ocorrências | **Sim** | Tabela `vigia_ocorrencias`. Nenhuma tabela atual guarda estado entre disparos |
| Avaliador da condição objetiva | **Sim** | Função pura pequena (novo, mudou, comparação, código de saída). Sem regex sobre texto |
| Filtro de ferramentas pela origem do turno | **Extensão** | Parâmetro novo em `AgentLoop.process()` e na montagem da lista de ferramentas (ADR-021) |
| Agenda, e-mail, infra no núcleo | Não por ora | As skills aprendidas ensinam o comando; o núcleo só roda o comando aprovado |

Alternativas descartadas:

- **Responsabilidade como Goal**: o `GoalStore` tem estados de um objetivo com plano e tentativas, e o TTL abandona
  o goal. Não serve para algo que vive semanas.
- **Heartbeat** (um turno a cada N minutos com uma lista de verificação, como o OpenClaw fazia): paga modelo a cada
  batida. A documentação nova do OpenClaw migra esses monitores para tarefas próprias, que é o desenho daqui.
- **Sonda tipada em código por fonte**: duplica o que as skills já fazem.
- **Receptor como `ChannelAdapter`**: o `MessageBus` trata a entrada como mensagem de pessoa.

## 7. Fases

Cada fase num PR, com testes que reprovam o código errado e execução real numa instância isolada antes do merge.

| Fase | Entrega | Piloto e critério |
|---|---|---|
| 0 | Decisões D1–D7; ADR-056 reescrita como ADR geral; achado A1 em PR próprio | ADR aceita |
| 1 | Tipo `vigia`; nível 0 (comando aprovado e ferramenta fixa); avaliador da condição objetiva; `vigia_ocorrencias`; fim, validade e limite; criação respeitando o modo; listar, pausar, retomar e cancelar pela conversa | Piloto da D5. Zero turno nas rodadas sem mudança, medido no log; aviso certo na mudança; nenhum aviso repetido |
| 2 | Nível 1 (tipo novo do motor de juízes); escopo de ação e filtro de ferramentas pela origem | "E-mail importante de tal instituição"; teste com e-mail que traz instrução no assunto |
| 3 | Agenda e contexto: fonte ICS; lembretes calculados (ADR-046); deslocamento declarado; cruzamento com a previsão | "Aula fora da cidade amanhã; fique atento ao tempo" |
| 4 | Painel de responsabilidades: lista, fontes e comando aprovado, últimas ocorrências, pausar e cancelar | Navegação como pessoa leiga, fluxo completo |
| 5 | Webhook (empurrar) para fontes que só empurram; horário silencioso; resumo agrupado | Depende do A1 e de decisão sobre endereço público |

## 8. Decisões da operadora

| # | Pergunta | Opções | Recomendação |
|---|---|---|---|
| D1 | Criação nos modos | (a) segue o modo: SAFE pergunta; DEVELOPER e GOD criam e avisam com o comando; (b) pergunta sempre | a. É o pedido ("respeitar os modos"). A transparência vem do aviso de criação |
| D2 | O que o turno da responsabilidade pode fazer | (a) só o escopo declarado na criação (padrão: avisar); (b) tudo o que o modo permite | a. Sem isso, no GOD, um e-mail com instrução pode virar comando |
| D3 | Modelo do nível 1 | (a) o do juiz (`OBSERVER_MODEL`), pelo mesmo motor; (b) outro modelo escolhido por ela só para isso | a. Um padrão de juiz só; trocar o modelo é configuração |
| D4 | Falhas seguidas até suspender | um número escolhido por ela; ou nunca suspender, só avisar | Ela escolhe o número. Sem padrão no código |
| D5 | Piloto da fase 1 | (a) serviço do homelab caiu; (b) e-mail de um remetente; (c) chuva acima do limiar numa cidade | a. É todo objetivo (código de saída, HTTP), não traz texto de fora (sem risco de injeção antes da fase 2) e valida o funil inteiro. b e c logo depois |
| D6 | Deslocamento | (a) declarado por ela, uma vez por lugar, na memória; (b) API de mapas e trânsito | a por ora. b é integração nova, com chave e custo, e precisa de pesquisa de licença e de termos |
| D7 | Conversa do aviso | (a) a conversa do dono; (b) uma conversa própria por responsabilidade, com entrega no canal dos avisos | b. Não mistura o histórico humano com o de máquina (ADR-051) |

## 9. Nova ADR?

Precisa de uma ADR: é um conceito novo (responsabilidade delegada) que mexe no agendador, no AgentLoop (filtro de
ferramentas), no motor de juízes (tipo novo) e na segurança.

Recomendação: **uma ADR só**, reescrevendo a ADR-056, que ainda é proposta e não foi mesclada. Título sugerido:
"Responsabilidades delegadas: o agente acompanha e avisa". O e-mail vira um caso entre outros. Criar uma ADR-057 e
deixar a 056 como caso de e-mail daria duas decisões sobre o mesmo mecanismo.

## 10. Riscos e hipóteses não comprovadas

- **Custo:** a economia do funil é hipótese até a medição da fase 1. O custo do nível 1 por ocorrência sai do perfil
  do juiz (já medido pelo motor). O do nível 2 sai do `[TOKENS-SOMBRA]`.
- **Fontes nas skills:** as skills aprendidas são de cada máquina e mudam. A responsabilidade guarda o comando
  aprovado, então uma skill que muda não atualiza as responsabilidades antigas.
- **Injeção:** a defesa por quarentena reduz o risco, mas não elimina. O que garante é o escopo de ação (D2).
- **Ruído:** o limite por hora não substitui um bom critério de relevância. O nível 1 precisa de medição de falso
  positivo e falso negativo no uso real.
- **Contexto da rotina:** "entender a rotina" depende do que está na memória. Sem o fato, o agente pergunta em vez
  de supor.

## Fontes (pesquisadas em 13/12/2026)

- LangChain, [Introducing ambient agents](https://blog.langchain.com/introducing-ambient-agents): agente sobre fluxo
  de eventos; padrões notificar, perguntar e revisar; caixa de entrada do agente.
- Rework, [Ambient agents: when they should interrupt you](https://resources.rework.com/libraries/ai-agents/ambient-agents):
  mudança material, resumo agrupado, horário silencioso, silenciar e cancelar.
- OpenClaw: [heartbeat](https://docs.openclaw.ai/heartbeat), [automation](https://docs.openclaw.ai/automation),
  [cron vs heartbeat](https://docs.openclaw.ai/automation/cron-vs-heartbeat.md),
  [Gmail Pub/Sub](https://docs.openclaw.ai/automation/cron-jobs/gmail),
  [webhooks](https://docs.openclaw.ai/automation/cron-jobs/webhooks).
- Injeção: [CaMeL (arXiv 2503.18813)](https://arxiv.org/abs/2503.18813),
  [Simon Willison sobre CaMeL e o padrão Dual LLM](https://simonwillison.net/2025/Apr/11/camel/),
  [Minimize & sanitize (arXiv 2510.05244)](https://arxiv.org/pdf/2510.05244v2).
- Webhooks: [GitHub — validating deliveries](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries),
  [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks),
  [OWASP Webhook Security](https://cheatsheetseries.owasp.org/cheatsheets/Webhook_Security_Cheat_Sheet.html).
- Clima: códigos WMO do [open-meteo](https://open-meteo.com/en/docs) (`weather_code`).
