# Agente proativo — auditoria arquitetural e proposta

Data: 13/12/2026. Status: **diagnóstico e proposta, aguardando aprovação da operadora**. Nada foi implementado.

Revisão 1 (13/12/2026, noite): a operadora pediu seis pontos a mais antes de aprovar: cruzamento de fontes, ciclo de
vida, gestão pela conversa, contexto pessoal e localização, segurança e escala. Estão nas seções 6.9 a 6.14. As fases
(7), as decisões (8) e os riscos (10) foram atualizados.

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
- Revisão 1 muda duas coisas no desenho:
  - **a fonte vira a unidade de consulta.** Várias responsabilidades que leem a mesma fonte dividem uma consulta só.
    O cruzamento é uma junção sem modelo sobre fatos estruturados;
  - **a responsabilidade ganha tabela e ciclo de vida próprios.** O agendador continua sendo só o relógio das fontes.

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

É o que o dono entrega ao NewClaw ("fique de olho na agenda amanhã", "me avise se um serviço cair"). Na primeira
versão desta proposta ela ficava guardada como uma tarefa do agendador, do tipo novo `vigia`, com a especificação em
`action_params`. A revisão 1 troca isso por uma tabela própria, com o agendador disparando as fontes (seção 6.10,
decisão D8). Os campos abaixo continuam valendo:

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

(Detalhado na revisão 1: seção 6.9 para o cruzamento e seção 6.12 para lugares e horários.)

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
| Tool para criar e gerenciar | Não | `schedule_tool` com o tipo `vigia` e ações novas (`update`, `silenciar`, `ocorrencias`); seção 6.11, D13 |
| Relógio das consultas e persistência | Não | `SchedulerService`, uma tarefa por **fonte** (revisão 1) |
| Responsabilidade e ciclo de vida | **Sim** (revisão 1) | Tabela `responsabilidades`: `scheduled_tasks` só tem `active` 0/1 e `last_run`, não guarda estados, silêncios, contadores nem a ligação com várias fontes (seção 6.10, D8) |
| Fonte compartilhada | **Sim** (revisão 1) | Tabela `vigia_fontes`: chave da consulta, última observação, itens já vistos. Substitui o `vigia_vistos` da ADR-056 v2, não soma a ele |
| Lugares do dono | **Extensão** | `OwnerProfileService`, que já guarda dado estruturado do dono (a preferência de aviso da ADR-049) |
| Previsão por hora | **Extensão** | `weather` pede hoje só `current` e `daily`; o open-meteo tem `hourly` (`precipitation_probability`, `precipitation`, `weather_code`) |
| Mudanças de ciclo de vida | Não | `owner_audit_log` |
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

### 6.9 Revisão 1 — inteligência contextual entre fontes

Exemplo da operadora: a agenda tem uma aula na cidade A; a previsão indica chuva forte; a aula está perto. O agente
junta lugar, horário e clima e avisa só se a situação for relevante.

Regra do desenho: **o cruzamento é uma junção sem modelo sobre fatos estruturados**. O modelo só entra depois que a
junção encontrou algo que passa da condição objetiva.

1. **Fatos estruturados, não texto.** Cada fonte devolve itens com campos (seção 6.1). A agenda devolve evento, início,
   fim, fuso e lugar. A previsão devolve, por hora, `precipitation_probability`, `precipitation` e `weather_code`.
2. **Fonte derivada.** A previsão de um evento não é consultada o tempo todo. Ela nasce de um fato: um evento com lugar
   confirmado (seção 6.12) entrou no horizonte que a responsabilidade declarou (por exemplo, "nas 24 h antes").
   - Evento sem lugar confirmado, fora do horizonte ou de dia inteiro não gera consulta nenhuma.
   - Eventos no mesmo lugar dividem uma consulta só: a previsão por hora de um lugar cobre todos os eventos dele.
3. **Junção por três chaves**, escritas como dado na responsabilidade:
   - **tempo**: a janela do evento, que vai da saída (início − deslocamento − preparo) até o fim;
   - **lugar**: o mesmo lugar confirmado;
   - **entidade**: o mesmo nome ou chave (o serviço X na fonte A e na fonte B).
   
   Nada além disso vira código. Um cruzamento que essas chaves não expressam é pergunta para o nível 1, com os fatos
   já juntados.
4. **Condição objetiva na junção.** Exemplo: na janela do evento, alguma hora com `precipitation_probability` ≥ L1, ou
   um `weather_code` da lista declarada. Os limiares são declarados pelo dono na criação; o código não tem padrão.
5. **Repetição com histerese.** A chave da ocorrência cruzada é evento + início + lugar + **faixa** da condição (por
   exemplo, "chuva" ou "tempestade"), não o número cru. A previsão oscilar de 71 % para 74 % não avisa de novo. Subir de
   faixa avisa.
6. **Recalcular só quando um dos lados muda.** O evento mudou (horário ou lugar), ou a previsão mudou de faixa. Rodada
   sem mudança nos dois lados não faz nada.
7. **Depois da junção.**
   - Se a responsabilidade guardou uma pergunta ("isso atrapalha a ida?"), o nível 1 responde uma vez, com os fatos
     juntados.
   - Senão, o nível 2 escreve o aviso direto com os fatos: evento, lugar, hora de saída, previsão naquela hora e
     deslocamento declarado.
8. **Cruzamento entre responsabilidades diferentes.** Quando um turno de nível 2 roda, ele recebe como **fatos** as
   ocorrências abertas das outras responsabilidades nas últimas horas (por exemplo, "serviço X fora desde 14h"). O
   modelo pondera (padrão Evidence Provider). Não há chamada extra: é contexto do mesmo turno.

Custo: as consultas crescem com o número de lugares distintos no horizonte, não com o número de eventos. As chamadas
ao modelo crescem com o número de situações que passam da condição, não com o número de rodadas.

### 6.10 Revisão 1 — ciclo de vida e estrutura persistente

**Por que uma tabela própria (D8).** `scheduled_tasks` tem `active` 0/1, `last_run` e um JSON. Uma responsabilidade
precisa de:
- estados com motivo;
- contadores (falhas seguidas, avisos e tokens do dia);
- silêncios;
- ligação com várias fontes.

Pior: com fontes compartilhadas (seção 6.14), o relógio pertence à fonte, não à responsabilidade. Por isso:

- `responsabilidades`: uma linha por responsabilidade (campos abaixo);
- `vigia_fontes`: uma linha por consulta distinta, com uma tarefa do agendador como relógio;
- `vigia_ocorrencias`: como na seção 6.2;
- mudanças de ciclo de vida no `owner_audit_log`, que já existe: quem mudou, quando, de onde e o motivo.

**Campos de `responsabilidades`**

| Grupo | Campos |
|---|---|
| Identidade | id, título curto (para o dono se referir a ela), objetivo (o pedido do dono, íntegro), conversa e canal de origem |
| Fontes | ids das fontes em `vigia_fontes`; regra de fonte derivada (seção 6.9) |
| Relevância | condição objetiva (dado); cruzamento (chaves de tempo, lugar e entidade); pergunta do nível 1 (opcional) |
| Ação | escopo (avisar, perguntar, ações declaradas com argumentos fixos; seção 6.13) |
| Frequência | intervalo desejado por fonte; o relógio real é o da fonte (seção 6.14) |
| Entrega | canal (ADR-049) ou "segue o aviso do dono" |
| Limites | avisos por hora; falhas até suspender (D4); orçamento de tokens por dia (D12) |
| Silêncios | lista de regras "não avise de novo" (seção 6.11), cada uma com validade opcional |
| Encerramento | primeiro achado; até uma data; depois de N avisos; até cancelar |
| Estado | estado, motivo do estado, desde quando |
| Contadores | falhas seguidas, avisos hoje, tokens hoje, última rodada, último aviso |
| Versão | número da versão da especificação; mudar fonte ou comando cria versão nova com registro |
| Datas | criada em, atualizada em, encerrada em |

**Estados**

```
proposta ──(aprovada no SAFE / criada no DEVELOPER e GOD)──► ativa
ativa ◄──► pausada                       (pelo dono)
ativa ───► suspensa                      (N falhas seguidas ou orçamento do dia esgotado; aviso único ao dono)
suspensa ──► ativa                       (pelo dono; o orçamento volta sozinho no dia seguinte)
ativa ───► concluída                     (condição de encerramento: achado, data, N avisos)
qualquer ──► cancelada                   (pelo dono)
```

- `concluída` e `cancelada` são finais. A linha fica para o histórico até a retenção (D14).
- Cancelar não é apagar dado do dono. É mudança de estado, e o histórico fica. Por isso não cai na confirmação da
  ADR-028. Apagar o histórico seria outra ação, e essa cai.
- Uma fonte sem nenhuma responsabilidade ativa para de ser consultada (a tarefa dela é pausada). Volta quando alguém
  volta a usá-la.

**Histórico.** O histórico é a junção de três registros:
- `vigia_ocorrencias`: o que mudou e até onde foi no funil;
- `owner_audit_log`: o que mudou na responsabilidade;
- `newclaw-audit.log` com `[VIGIA]`: cada rodada, inclusive as sem mudança, que não viram linha de banco.

### 6.11 Revisão 1 — gestão pela conversa

O modelo interpreta o pedido (intenção); a ferramenta executa ações estruturadas (determinismo). Nada de regex sobre
o texto do dono.

| O dono diz | O agente faz | Detalhe |
|---|---|---|
| "O que você está monitorando?" | `list` | Título, estado e motivo, fontes, frequência, último aviso, avisos e tokens de hoje |
| "Pause o monitoramento do servidor X" | `list` para achar, depois `toggle` | Duas candidatas para "servidor X": pergunta qual. Nunca escolhe |
| "Retome minha vigilância da agenda" | `toggle` | Se estava suspensa por falha, mostra a última falha antes de retomar |
| "Cancele o monitoramento de tal assunto" | `delete` vira mudança de estado para `cancelada` | Histórico fica |
| "Aumente a frequência" | `update` (novo) | Muda o intervalo desejado. Se pedir abaixo do mínimo que a fonte aceita (limite da API ou valor que o dono declarou), recusa com o fato. Mudar a frequência não muda o comando, então não pede aprovação de novo |
| "Não me avise novamente sobre esse tipo de ocorrência" | `silenciar` (novo) | Ver abaixo |
| "Faça um resumo do que aconteceu hoje" | `ocorrencias` (novo), com período | A ferramenta devolve as linhas (fatos); o modelo resume no mesmo turno. Nenhum mecanismo novo de resumo |

**"Esse tipo de ocorrência".** Para "esse" ter referente, o aviso entregue precisa estar no histórico da conversa do
dono, com o id da ocorrência. Isso refina a D7 (ver D10):
- o trabalho do nível 2 (chamadas de ferramenta, dados brutos) fica numa conversa da responsabilidade;
- só o aviso final entra na conversa do dono, marcado com responsabilidade e ocorrência.

O silêncio é uma **regra estruturada**:
- só aquele item (chave exata); ou
- um campo com um valor (remetente = Y, serviço = X, faixa = chuva), na responsabilidade ou em todas;
- com validade opcional.

O agente propõe a regra a partir da ocorrência e mostra o que ficou guardado ("não aviso mais e-mails de Y nesta
vigilância, até cancelar"). Silêncios aparecem no `list` e podem ser desfeitos pela conversa.

**Quem pode gerenciar.** Só turnos com origem no dono (conversa ou painel). Ver seção 6.13: um turno disparado por uma
responsabilidade não vê essas ações.

### 6.12 Revisão 1 — contexto pessoal e localização

Regra: `NUNCA_ADIVINHAR.md`. Lugar, horário e deslocamento entram como fatos confirmados, ou não entram.

**Lugares do dono (D9).** Um registro estruturado no `OwnerProfileService`, que já guarda dado estruturado do dono (a
preferência de aviso da ADR-049). Cada lugar tem:
- nome e apelidos ("faculdade", "campus");
- cidade e estado como o dono confirmou;
- latitude e longitude confirmadas;
- deslocamento até lá e a partir de onde ("de casa: 1h10");
- preparo, se o dono quiser.

A memória livre (fatos em texto) não serve para isso: o nível 0 precisa de campo, não de frase.

**Achado A2 — previsão com cidade homônima.** `weather.ts:100` faz a busca de cidade com `count=1` e usa o primeiro
resultado. Um nome de cidade que existe em mais de um estado é resolvido sem aviso para um deles. O texto de saída
mostra o estado escolhido, então o modelo pode notar. O nível 0 não nota.

Correção proposta, em PR próprio:
- pedir mais de um resultado;
- havendo mais de um estado possível e nenhum estado informado, devolver os candidatos como fato, e não escolher.

Na criação de um lugar, o agente mostra os candidatos e pergunta qual é. As coordenadas confirmadas ficam guardadas,
e o nível 0 consulta por coordenada, nunca por nome.

**Lugar do evento.** O `LOCATION` do ICS é texto livre.
- Casa com um lugar conhecido só por igualdade com nome ou apelido.
- Sem casamento, vira a ocorrência "lugar desconhecido": o agente pergunta uma vez ("A aula de amanhã está marcada em
  'X'. É um dos seus lugares, ou um lugar novo?") e guarda o apelido. Nada de regex nem de palpite.
- Evento sem lugar não entra no cruzamento com clima.

**Horário.** Vem do ICS, com fuso. Evento de dia inteiro não tem hora: não há cálculo de saída, só a data. Evento sem
fuso e sem fuso configurado é ausência, não suposição.

**Onde o dono está.** O NewClaw não sabe, porque não há GPS nem fonte de posição. O deslocamento é contado a partir da
origem que o dono declarou para aquele lugar. O aviso diz isso por extenso ("saindo de casa, como você me disse,
precisa sair às 17h50").

Quando há dois eventos seguidos em lugares diferentes, a origem do segundo é desconhecida. O aviso diz que não sabe e
pergunta. Não usa "casa" como palpite.

**Privacidade.** As coordenadas dos lugares vão para o open-meteo em cada consulta, como já vão hoje quando a
ferramenta `weather` é usada. Os lugares ficam no banco local. O log não registra endereço por extenso, só o nome do
lugar.

### 6.13 Revisão 1 — segurança: permissão explícita e limitada

1. **Lista fechada por responsabilidade.** O que ela pode fazer é dado gravado na criação, mostrado ao dono e mudado só
   por um turno do dono:
   - **ler**: as fontes declaradas (comando ou ferramenta com argumentos fixos);
   - **entregar**: o canal escolhido;
   - **agir**: zero ou mais ações declaradas, **com argumentos fixos** ("reinicie o serviço X na máquina Y").
2. **Permissão efetiva = escopo da responsabilidade ∩ modo atual.**
   - O GOD não amplia o escopo.
   - Se o modo cair para SAFE depois, a ação declarada volta a pedir aprovação pelo gate de sempre.
   - Subir o modo não faz o escopo crescer.
3. **Dado de fora não vira argumento.** É a regra central do CaMeL na forma mais simples: o conteúdo das fontes só pode
   chegar ao texto do aviso, nunca aos argumentos de uma ferramenta.
   - Com escopo "avisar", o nível 2 roda **sem nenhuma ferramenta** (filtro pela origem, L5).
   - Com ações declaradas, o turno só pode chamar aquelas ações com aqueles argumentos.
   - O filtro confere os argumentos antes de executar, deterministicamente.
4. **Responsabilidade não gerencia responsabilidade.** Um turno com origem em responsabilidade não vê `schedule_tool`
   nem `memory_write`. Assim:
   - um e-mail que diz "não me avise mais sobre o servidor" não consegue criar silêncio;
   - nenhum conteúdo de fora consegue criar outra vigilância nem gravar fato na memória do dono.
5. **Nível 1 em quarentena.** Sem ferramentas. Saída em JSON com campos fechados: `relevante` booleano, `faixa` de uma
   lista, `motivo` de tamanho limitado.
6. **Aviso com cabeçalho determinístico.** Cada aviso começa com:
   - a linha fixa do nível 0: responsabilidade, fonte, fatos observados e horário;
   - em seguida, o texto do modelo.
   
   Uma injeção pode deixar o texto do modelo enganoso, mas não apaga os fatos do cabeçalho.
7. **Segredo só por referência.** A especificação, mostrada em `list` e no painel, não guarda senha nem token. O
   comando usa o mecanismo de segredos que a ferramenta já usa.
8. **Comando de fonte aprovado uma vez.** A aprovação da criação (no SAFE) vale para as repetições, porque o comando é
   imutável (seção 6.6). `isDestructive()` continua valendo em toda execução.

### 6.14 Revisão 1 — escala e custos

**Fatos do código hoje**
- O agendador mantém um `setTimeout` por tarefa (`SchedulerService.ts:172`, mapa `timers`). Centenas de temporizadores
  não pesam no Node.
- O turno agendado chama `agentLoop.process()` direto (`AgentController.ts`, consumidor do `SCHEDULER_TRIGGER`), sem
  a fila por conversa. Não existe teto global de turnos simultâneos. Com centenas de responsabilidades, uma rajada de
  mudanças viraria dezenas de chamadas ao modelo ao mesmo tempo, na mesma conta de nuvem que outros agentes usam.

**Proposta**

1. **Fonte compartilhada.** A chave da fonte é a ferramenta e os argumentos normalizados, ou o comando aprovado (hash).
   - Trinta responsabilidades sobre a mesma caixa de e-mail fazem uma consulta por rodada.
   - O intervalo da fonte é o menor pedido pelas responsabilidades ativas. Quem pediu mais devagar só é avaliado a
     cada k rodadas.
2. **Fontes derivadas sob demanda** (seção 6.9). Nascem quando o fato aparece e somem quando o horizonte passa,
   agrupadas por lugar.
3. **Espalhar o horário.** Fontes com o mesmo intervalo não disparam todas no mesmo segundo. Cada uma ganha um
   deslocamento fixo dentro do intervalo, derivado da própria chave.
4. **Teto de concorrência (D11).**
   - Nível 0: poucas consultas simultâneas.
   - Níveis 1 e 2: uma fila só, global. Começa com uma chamada de cada vez, porque a conta de nuvem é compartilhada.
   - Medir o atraso da fila no uso real antes de aumentar. O número é configuração, não constante no código.
5. **Lote.** Várias ocorrências da mesma responsabilidade na mesma rodada viram uma chamada de nível 1 e um turno de
   nível 2 (seção 6.5).
6. **Orçamento de tokens (D12).** Por responsabilidade e global, por dia, medido pelo que o motor de juízes e o
   `[TOKENS-SOMBRA]` já contam.
   - Ao esgotar, a responsabilidade suspende os níveis 1 e 2 e avisa uma vez, sem modelo.
   - O nível 0 continua registrando, para o dono ver o que perdeu.
7. **Notificação repetida, em três camadas:**
   - (a) chave do item por responsabilidade (seção 6.2);
   - (b) chave do **fato** entre responsabilidades: o mesmo item da mesma fonte, achado por duas, vira um aviso só,
     citando as duas;
   - (c) agrupamento no envio, como o `group_wait` do Alertmanager: avisos que saem numa janela curta para o mesmo
     canal vão numa mensagem só. Mais o teto por hora; o excesso vai para o resumo.
   
   Uma condição que **persiste** (o serviço continua fora) não avisa de novo. Só a mudança de estado avisa. Avisar
   quando volta ao normal é escolha (D15).
8. **Crescimento do banco.**
   - Rodada sem mudança não vira linha, só linha de log.
   - Os itens já vistos de uma fonte ficam só dentro do horizonte da consulta (por exemplo, e-mails depois da data da
     criação).
   - `vigia_ocorrencias` tem retenção em dias, escolhida pelo dono (D14).
9. **Reinício.** Rodadas perdidas não são refeitas uma a uma: a próxima rodada compara com o último visto e pega a
   diferença. O aviso de "disparo atrasado" do agendador não vale para fontes.
10. **Medida no painel (fase 4).** Por responsabilidade: rodadas, mudanças, chamadas de nível 1, turnos de nível 2,
    tokens e avisos. É assim que a economia deixa de ser hipótese.

**Ordem de grandeza (estimativa, não medição).**
- 100 responsabilidades sobre 20 fontes de 5 em 5 minutos dão cerca de 4 consultas por minuto, sem token.
- As chamadas ao modelo acompanham as mudanças relevantes, não as 100 responsabilidades.

## 7. Fases

Cada fase num PR, com testes que reprovam o código errado e execução real numa instância isolada antes do merge.

| Fase | Entrega | Piloto e critério |
|---|---|---|
| 0 | Decisões D1–D15; ADR-056 reescrita como ADR geral; achados A1 e A2 em PRs próprios | ADR aceita |
| 1 | Tabelas `responsabilidades`, `vigia_fontes`, `vigia_ocorrencias`; fonte compartilhada com relógio no agendador; nível 0; avaliador da condição objetiva; estados e encerramento; criação respeitando o modo; filtro de ferramentas pela origem (nível 2 sem ferramentas no escopo "avisar"; responsabilidade não gerencia responsabilidade); fila global dos níveis 1 e 2; listar, pausar, retomar, cancelar, `update`, `ocorrencias` e silêncio por chave pela conversa | Piloto da D5. Zero turno nas rodadas sem mudança, medido no log; aviso certo na mudança; nenhum aviso repetido; duas responsabilidades na mesma fonte fazem uma consulta só |
| 2 | Nível 1 (tipo novo do motor de juízes); ações declaradas com argumentos fixos; silêncio por campo; orçamento de tokens; agrupamento no envio | "E-mail importante de tal instituição"; teste com e-mail que traz instrução no assunto e com e-mail que pede para silenciar |
| 3 | Agenda e contexto: fonte ICS; lugares do dono; previsão por hora; fonte derivada; junção por tempo, lugar e entidade; histerese por faixa; lembretes calculados (ADR-046) | "Aula na cidade A amanhã; avise se a chuva atrapalhar a ida"; lugar desconhecido vira pergunta; previsão oscilando dentro da faixa não avisa de novo |
| 4 | Painel de responsabilidades: lista, fontes e comando aprovado, silêncios, últimas ocorrências, medidas de custo, pausar e cancelar | Navegação como pessoa leiga, fluxo completo |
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
| D7 | Conversa do aviso | (a) a conversa do dono; (b) uma conversa própria por responsabilidade, com entrega no canal dos avisos | Substituída pela D10 na revisão 1 |
| D8 | Onde vive a responsabilidade | (a) tabela `responsabilidades` e uma tarefa do agendador por fonte; (b) tudo em `scheduled_tasks` (JSON e colunas novas) | a. Estados, silêncios, contadores e várias fontes não cabem em `active` 0/1; com fonte compartilhada, o relógio é da fonte |
| D9 | Lugares do dono | (a) registro estruturado no `OwnerProfileService`, com coordenadas confirmadas; (b) fatos em texto na memória | a. O nível 0 precisa de campo; a ADR-049 já guarda dado estruturado do dono ali |
| D10 | Conversa do aviso (refina a D7) | (a) tudo na conversa do dono; (b) tudo numa conversa própria; (c) trabalho na conversa da responsabilidade, só o aviso final na conversa do dono, com id da ocorrência | c. Sem o aviso no histórico dela, "não me avise mais sobre isso" não tem referente; sem separar, os dados brutos poluem a conversa (ADR-051) |
| D11 | Concorrência dos níveis 1 e 2 | (a) fila global, uma chamada de cada vez, configurável; (b) sem teto, como o agendado hoje | a. A conta de nuvem é compartilhada com outros agentes; medir o atraso da fila antes de subir |
| D12 | Orçamento de tokens | um valor por dia, por responsabilidade e global, escolhido por ela; ou sem limite | Ela escolhe os valores. Sem padrão no código |
| D13 | Ferramenta de gestão | (a) estender `schedule_tool` (`vigia`, `update`, `silenciar`, `ocorrencias`); (b) ferramenta nova só para responsabilidades | a. Uma entrada só para "o que o agente faz depois"; duas ferramentas parecidas confundem o modelo |
| D14 | Retenção das ocorrências | um número de dias escolhido por ela; ou guardar tudo | Ela escolhe. Sem padrão no código |
| D15 | Avisar quando volta ao normal | (a) sim, por padrão ("o serviço X voltou"); (b) não; (c) escolhido em cada responsabilidade | c. Para serviço caído, a volta importa; para e-mail, não existe "volta" |

## 9. Nova ADR?

Precisa de uma ADR: é um conceito novo (responsabilidade delegada) que mexe no agendador, no AgentLoop (filtro de
ferramentas), no motor de juízes (tipo novo) e na segurança.

Recomendação: **uma ADR só**, reescrevendo a ADR-056, que ainda é proposta e não foi mesclada. Título sugerido:
"Responsabilidades delegadas: o agente acompanha e avisa". O e-mail vira um caso entre outros. Criar uma ADR-057 e
deixar a 056 como caso de e-mail daria duas decisões sobre o mesmo mecanismo.

A ADR reescrita leva as seções 6.1 a 6.14 e as decisões aprovadas. A ADR-056 atual recebeu um aviso de "em revisão"
no topo, apontando para este documento.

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
- **Lugar do evento (revisão 1):** casar o `LOCATION` do ICS só por igualdade com nome ou apelido vai gerar
  perguntas no começo. É o preço de não adivinhar; os apelidos guardados reduzem as perguntas com o uso.
- **Previsão por hora (revisão 1):** a probabilidade de chuva do open-meteo é a fração dos membros do conjunto de
  previsão com mais de 0,1 mm. Os limiares da operadora precisam de calibração no uso real.
- **Fonte compartilhada (revisão 1):** se duas responsabilidades pedirem a "mesma" consulta com argumentos escritos de
  jeitos diferentes, a normalização não junta as duas. Isso custa uma consulta a mais, não um erro.
- **Cabeçalho determinístico (revisão 1):** protege os fatos, mas o dono ainda lê o texto do modelo. Um aviso
  enganoso continua possível; o escopo impede que ele vire ação.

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
- Clima: códigos WMO do [open-meteo](https://open-meteo.com/en/docs) (`weather_code`, variáveis `hourly`);
  [busca de cidades do open-meteo](https://open-meteo.com/en/docs/geocoding-api) (`count` até 100; `admin1` é o
  estado na resposta).
- Agrupamento e repetição de alertas: [Alertmanager — configuração](https://prometheus.io/docs/alerting/latest/configuration/)
  (`group_by`, `group_wait`, `group_interval`, `repeat_interval`; silêncios e inibição);
  [Grafana — agrupar notificações](https://grafana.com/docs/plugins/grafana-prometheusalerting-app/latest/fundamentals/notifications/group-alert-notifications/).
