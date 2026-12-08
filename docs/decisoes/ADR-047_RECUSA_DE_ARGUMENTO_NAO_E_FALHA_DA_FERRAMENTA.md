# ADR-047 — Recusa de argumento não é falha da ferramenta

Data: 01/12/2026. Status: **aceita** (01/12/2026). A operadora escolheu B com D1-a, D2-a, D4-a e, para não deixar
débito, D3-b e D5-b (no lugar de D3-a e D5-a, recomendadas na proposta). Implementação e validação no fim.

Relacionadas: ADR-046 (seção "Achado que fica para uma ADR própria"), ADR-041 (risco de `system_operation` puxar o plano
para `exec_command`), ADR-022 (ferramenta consertada não herda falhas), ADR-005 (gate de ação perigosa), `S453` (juiz sem
veredito não grava falha na ferramenta), issue 043 (validação antes do retry), `docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md`,
`docs/ARCHITECTURE/EVIDENCE_PROVIDER_PATTERN.md`, `docs/ARCHITECTURE/LOCALIDADE_DA_RECUPERACAO.md`,
`docs/ARCHITECTURE/NUNCA_ADIVINHAR.md`, `docs/DIRETRIZ_ARQUITETURA_2026-07-13.md` (Princípio da Preservação do
Raciocínio, débito do `buildReplanPrompt`).

## Fase 1 — Compreensão

### O caso real (instância isolada, glm-5.3, modo SAFE, 30/11/2026, 22:30 → 22:36)

Pedido pelo canal web: "Me avisa amanhã às 15h30 para ligar para o contador". Goal `goal_1796088720826_i2c58`, 4 ciclos,
2 replanejamentos, 240 s, nenhum lembrete criado. A sequência, tirada do `newclaw-audit.log` e do banco da instância:

| Hora | Evento (log) |
|---|---|
| 22:32:41 | Plano inicial `[schedule, agentloop]`. A estratégia já dizia "com fallbacks de memória e tarefa do Windows". |
| 22:32:41 | `[RECOVERY] "schedule" falhou com os argumentos do planejador: Campos que esta ferramenta não tem: when, message, title. Nada foi feito.` (7 ms) |
| 22:32:41 | `GoalEvaluator ... blocker=tool_error`; `[REFLECT] Falha registrada: tool=schedule` |
| 22:32:55 | Replano 1: `[schedule, exec_command, memory_write]` — o passo 2 é "Fallback SOMENTE se step_1 falhar novamente: … schtasks + msg". |
| 22:32:55 | `[RECOVERY] ... Campo "task_id" precisa ser número; veio texto (string). Nada foi feito.` (2 ms) |
| 22:32:55 | `blocker=tool_error`; `[REFLECT] Falha registrada: tool=schedule` (2ª) |
| 22:35:33 | Replano 2 (2 min 15 s de LLM): `[write, exec_command, schedule]`, estratégia "Garantia dupla com sequência inédita write→exec_command→schedule: popup nativo do Windows via Agendador de Tarefas (canal independente que não depende da tool instável) + recriação do lembrete na tool schedule … (omitir task_id …)". |
| 22:35:33 | `[RiskAnalyzer] pruned 1 step(s) violating constraint: A ferramenta 'schedule' falhou em 100% das tentativas recentes. Alternativa: Tentar com argumentos diferentes` — e, na linha seguinte, `risks=1 planAdjusted=false`. O `PLAN-TRACE` logo depois ainda tem os três passos. |
| 22:35:33 | `write setup_lembrete.ps1` (sucesso) |
| 22:36:00 | `exec_command BLOQUEADO — aguardando autorização (mode=safe)`; goal termina sem lembrete. |

No banco da instância, `reflection_annotations` tem exatamente dois registros de `schedule`, os dois `approved=0`,
`failure_type='tool_error'`, mesma `tool_version` — as duas recusas. Nenhuma das duas executou a ferramenta.

O terceiro plano tinha o passo certo, `schedule` sem `task_id`, mas como **último** passo. Não chegou a rodar: o
`exec_command` antes dele parou no gate do modo SAFE. (Na proposta, esta ADR dizia que o `RiskAnalyzer` tinha tirado o
passo do plano. Não tirou — ver Causa 2.)

### Recorrência

É a terceira vez que um pedido de lembrete deriva para o Agendador de Tarefas do Windows:

1. ADR-041 (bitcoin, "todo dia às 8:30 e às 12h"): plano rejeitado pelo contrato de resposta, replano foi para
   `exec_command`. Mecanismo diferente (rejeição do plano, não recusa de argumento), mesmo destino.
2. ADR-046, rodada antes da D6: `params` como objeto recusado duas vezes, o replano montou um `.bat`.
3. Este caso.

### Causa raiz — três camadas determinísticas decidem antes do planejador

**Causa 1 — a recusa é gravada como falha da ferramenta.** `validateToolArgs` (`src/core/ToolRegistry.ts`) roda antes da
ferramenta e devolve texto. `ProactiveRecovery.tryWithRetry` (`src/loop/ProactiveRecovery.ts:397`) transforma esse texto
em `{ success: false, error }`, a mesma forma de uma execução que falhou. Daí em diante nada distingue as duas:
`GoalEvaluator.classifyError` cai no fallback genérico `tool_error` (`src/loop/GoalEvaluator.ts:560`),
`GoalExecutionLoop.handleBlockedOutcome` grava `approved=false` na `ReflectionMemory` (`GoalExecutionLoop.ts:1349`) e a
tentativa entra em `goal.attempts` com `result: 'failure'`. O fato que separa os dois casos — "nada foi executado" — existe
no despacho e só sobrevive como frase dentro da mensagem.

**Causa 2 — duas recusas bastam para a ferramenta virar "proibida", por 7 dias, em todos os goals.**
`ReflectionMemory.findHardConstraints` (`src/memory/ReflectionMemory.ts:378`) devolve uma restrição quando a ferramenta tem
`total >= 2` e `failure_rate >= 0.90` nos últimos 7 dias, sem sucesso nas últimas 3 horas, com o texto "falhou em 100%"
mesmo quando a taxa é 90%. O `RiskAnalyzer` (`src/loop/RiskAnalyzer.ts:311–333`) poda do plano os passos dessa
ferramenta nos modos SAFE e DEVELOPER (só GOD tem `bypass_reflection_constraints`; o comentário na linha 303 dizia
"DEVELOPER/GOD"). Neste caso a poda não pesou no desvio — o replano 2 foi escrito antes dela, e ela não chegou ao plano
(abaixo). Mas a restrição continua errada e com quatro defeitos:

- **A poda quase nunca chegava ao plano.** O `RiskAnalyzer` devolve `planAdjusted` só do revisor por LLM, que fica
  desligado por padrão (`RISK_REVIEW_LLM`). Com ele desligado, o `GoalExecutionLoop` seguia com o plano **cru** e a poda
  ficava no log — foi o que aconteceu às 22:35:33. Ela só tinha efeito quando esvaziava o plano: aí o goal era
  **bloqueado** (um plano só com `schedule`, depois de duas recusas, terminaria sem tentar). O mesmo defeito valia para a
  poda dos fatos de ambiente (`pip install` com PEP 668).
- **Trava em si mesma.** A restrição só cai com um sucesso recente; uma ferramenta podada não tem como ter sucesso.
- **Não é por goal.** A contagem é global: dois erros de um modelo num goal pesam sobre os goals seguintes de qualquer
  conversa, até sair da janela de 7 dias ou mudar de versão (ADR-022).
- **É assimétrica.** `patternToConstraint` isenta as `CORE_TOOLS` (`read`, `write`, `exec_command`, …) nos modos SAFE e
  DEVELOPER. Uma ferramenta dedicada pode ser proibida; o `exec_command`, nunca — o risco que a ADR-041 registrou.

**Causa 3 — o guarda de diversidade manda trocar de estratégia quando o certo era corrigir o argumento.**
`StrategyDiversityGuard.buildConstraints` (`src/shared/StrategyDiversityGuard.ts`) foi feito para "o plano falhou, não
repita". Reconstruído com o estado do goal (execução do próprio código, não suposição), o bloco que o replano 2 recebeu foi:

```text
SEQUÊNCIAS DE TOOLS JÁ TENTADAS (NÃO repita):
  ✗ schedule→exec_command→memory_write
TOOLS ESGOTADAS (falharam ≥2x — evite como step inicial):
  schedule
SUGESTÃO: tente uma abordagem via script Python inline ou ferramenta diferente
REGRA: o novo plano DEVE ter uma sequência de tools DIFERENTE de todas listadas acima.
```

O plano que saiu é a resposta literal a esse bloco: `schedule` deixou de ser o primeiro passo, a sequência mudou e um
script entrou. Dois defeitos no guarda:

- `extractExhaustedTools` conta `goal.attempts` com `result === 'failure'`, ou seja, as recusas.
- A sugestão vem de `TOOL_ALTERNATIVES`, uma tabela fixa por nome de ferramenta. Ela disparou porque `exec_command` aparece
  numa sequência "já tentada" — mas essa sequência vem de `goal.currentPlan`, e o passo `exec_command` nunca rodou. O texto
  "script Python inline" é receita no código, não fato sobre este goal.

**Fator contribuinte, fora do escopo desta ADR.** O plano inicial já previa "tarefa do Windows" como reserva, antes de
qualquer erro. É a inclinação do modelo diante de `system_operation` (ADR-041). As três causas acima transformaram essa
inclinação no único caminho que restou.

### Tentativas anteriores e decisões relacionadas

- **`S453`** (28/10/2026): o juiz que não concluiu deixou de gravar falha na ferramenta — "duas dessas bastam para
  findToolFailures devolver 'Falha: 100%'". Mesmo defeito, outra porta de entrada.
- **ADR-022**: a pergunta "esta ferramenta costuma falhar?" só conta evidência sobre o código que está rodando. Uma recusa
  no despacho não é evidência sobre o código da ferramenta.
- **Issue 043**: criou a validação antes do retry para economizar uma tentativa — "um campo obrigatório ausente nunca é
  transiente". O sinal já era tratado como diferente ali; só não foi levado adiante.
- **Precedente de sinal estruturado**: `ToolResult.exitCode` (`src/loop/agentLoopTypes.ts`) existe para o `GoalEvaluator`
  decidir "comando não encontrado" sem ler texto.

## Fase 2 — Crítica da hipótese

### Questionário (`RESPONSABILIDADE_ANTES_DO_MECANISMO.md`)

```text
PERGUNTA:     esta chamada falhou porque a ferramenta não funcionou, ou porque o pedido de chamada estava mal formado?
RESPONSÁVEL:  o despacho — validateToolArgs, nos três pontos que o chamam (ProactiveRecovery, atalho do AgentLoop,
              ação aprovada do WorkflowEngine).
EVIDÊNCIA:    o retorno não nulo de validateToolArgs. É o único componente que sabe, com certeza, que tool.execute()
              não foi chamado.
AUTORIDADE:   sim. É validação de forma contra o esquema declarado: determinismo valida.
ESTADO:       uma marca estruturada no resultado ("recusado no despacho, nada executado"), carregada até o blocker e a
              tentativa — não a frase "Nada foi feito" dentro do texto.
CONSUMIDOR:   (1) ReflectionMemory.findToolFailures/findHardConstraints — perguntam "esta ferramenta costuma falhar?";
              a recusa não responde isso. (2) StrategyDiversityGuard — pergunta "esta estratégia já falhou?"; a recusa
              não testou a estratégia. (3) GoalPlanner.replan — precisa saber que a ferramenta certa não rodou e qual
              campo corrigir. Hoje os três recebem "a ferramenta falhou", que não é o que aconteceu.
MECANISMO:    determinístico, por campo tipado. Nada de regex sobre "Nada foi feito".
```

### Motivos para não fazer

- **Um modelo que erra o argumento sempre ficaria em laço.** Hoje a poda "resolve" isso banindo a ferramenta. Sem
  contar a recusa como falha, quem segura o laço? Resposta: o `replanBudget` do goal (o goal do caso tinha 5) e o
  `repeated_tool_call` do `GoalEvaluator` (mesma chamada, mesmos argumentos). Hermes e OpenClaw também têm um limite
  próprio para recusas (Fase 3). Se a operadora quiser um, é a D4.
- **A ferramenta pode ter um esquema ruim**, e a recusa repetida ser o sintoma. Aí a informação certa é "o esquema confunde
  o modelo", que cabe em relatório (os `goals.attempts` já guardam isso; foi com eles que a ADR-046 fez o levantamento dos
  três campos com tipo errado), não em proibir a ferramenta.
- **Um `BlockerKind` novo** amplia uma taxonomia que outros pontos leem (`S118`, `S128b`, prompts de replano). Mitigação:
  quem não conhecer o tipo novo cai no comportamento genérico, como hoje.
- **Mexer na poda do `RiskAnalyzer`** encosta numa exceção que a diretriz documentou ("falha ≥ 90% vira proibição dura") e
  registrou como tensão aceitável. Por isso a poda em si é uma decisão separada (D3), e a recomendação não a altera.
- **Viola a Preservação do Raciocínio?** A proposta tira decisões de componentes determinísticos (banir, mandar trocar) e
  devolve fato ao planejador. Vai no sentido da regra, não contra.

## Fase 3 — Pesquisa de alternativas

### Como OpenClaw e Hermes tratam a recusa de argumento (código-fonte lido em 01/12/2026)

**OpenClaw** (`openclaw/openclaw`, `main` em `9b526c9439`):

- A validação acontece na preparação da chamada (`packages/agent-core/src/agent-loop-tool-execution.ts`). A recusa vira um
  resultado de erro **com tipo**: `errorKind: "argument-validation"` e `executionStarted: false`
  (`packages/agent-core/src/tool-call-outcome.ts`, `types.ts`: "Typed reason a tool call ended before execution").
- O resultado volta para o modelo no mesmo turno, como resultado da ferramenta, e ele corrige.
- O diagnóstico usa o tipo, não o texto: `embedded-agent-subscribe.handlers.tools.completion.ts` monta um resumo próprio
  quando `executionStarted === false && errorKind === "argument-validation"`; sem resposta, o aviso diz "failed: invalid
  arguments" em vez de "blocked" (`docs/plugins/tool-plugins.md`).
- O único freio de laço é o guarda de repetição (`docs/tools/loop-detection.md`): mesma ferramenta **com os mesmos
  argumentos** em sequência — nota na 3ª, parada na 20ª, zera com mensagem nova do usuário. Não compara resultados e não
  proíbe a ferramenta em turnos futuros. Os detectores antigos (`warningThreshold`, `criticalThreshold`, …) foram
  aposentados.

**Hermes** (`NousResearch/hermes-agent`, `main` em `b250c15ef2`):

- `tools/arg_validation.py`: campo obrigatório ausente recusa a chamada com "The tool was NOT invoked. Valid parameters:
  …"; campo desconhecido em ferramenta nativa roda e devolve um aviso; esquema de terceiros fechado
  (`additionalProperties: false`) recusa.
- `agent/turn_tool_validation.py`: nome de ferramenta inválido e JSON quebrado têm contadores **próprios**
  (`_invalid_tool_retries`, `_invalid_json_retries`), separados das falhas da ferramenta. O erro volta como resultado da
  ferramenta; na 3ª vez seguida, o turno termina como parcial. A qualidade da chamada é medida à parte
  (`record_tool_call_quality`), não como falha.
- `agent/tool_guardrails.py`: o guarda de laço conta falhas **por turno**, avisa por padrão e só para em plataformas sem
  pessoa (cron, gateway). Recusa do próprio harness não conta como falha: "nothing failed; counting it lets the cheap
  refusal feed the streak that fires the next, harder one".
- Nenhum dos dois proíbe uma ferramenta em sessões futuras por causa de recusas.

**Especificação MCP**: a proposta SEP-1303 trata erro de validação de entrada como erro de execução da ferramenta,
devolvido ao modelo para ele corrigir os parâmetros, porque só assim ele vê o erro.

Fontes: [OpenClaw — loop detection](https://github.com/openclaw/openclaw/blob/main/docs/tools/loop-detection.md),
[OpenClaw — tool plugins](https://github.com/openclaw/openclaw/blob/main/docs/plugins/tool-plugins.md),
[OpenClaw — tool-call-outcome.ts](https://github.com/openclaw/openclaw/blob/main/packages/agent-core/src/tool-call-outcome.ts),
[Hermes — arg_validation.py](https://github.com/NousResearch/hermes-agent/blob/main/tools/arg_validation.py),
[Hermes — turn_tool_validation.py](https://github.com/NousResearch/hermes-agent/blob/main/agent/turn_tool_validation.py),
[Hermes — tool_guardrails.py](https://github.com/NousResearch/hermes-agent/blob/main/agent/tool_guardrails.py),
[MCP SEP-1303](https://modelcontextprotocol.io/seps/1303-input-validation-errors-as-tool-execution-errors).

O que os dois têm em comum e o NewClaw não: **a recusa tem tipo próprio desde o despacho** e **não alimenta estatística
de falha da ferramenta**.

### Alternativas

- **A — Corrigir só o texto do guarda e do replano** (ex.: tirar "evite como step inicial"). Trata o sintoma: o
  `ReflectionMemory` continua contando, a poda continua banindo. Descartada.
- **B — Sinal estruturado da recusa, do despacho até os consumidores** (recomendada). `ToolResult` ganha uma marca de
  "recusado no despacho" (precedente: `exitCode`); o `GoalEvaluator` a lê antes de qualquer regex e produz um blocker de
  tipo próprio; `ReflectionMemory` e `StrategyDiversityGuard` deixam de contá-la como falha; o replano recebe o fato. É o
  que OpenClaw (`errorKind`/`executionStarted`) e Hermes (contadores separados) fazem. Elimina a classe inteira — vale
  para toda ferramenta, não só o `schedule`.
- **C — B mais correção no mesmo passo, sem replano completo.** Em vez de um replano (o do caso levou 2 min 15 s), pedir
  ao modelo só os argumentos corrigidos da mesma chamada, com limite de tentativas, como o laço de turno do OpenClaw e do
  Hermes. Mais barato e mais próximo da localidade da recuperação, mas é um mecanismo novo (uma chamada de LLM nova, com
  prompt próprio). Fica como D2-b, para decidir com B medido.
- **D — Tirar a poda dura do `RiskAnalyzer`** e passar a restrição como evidência ao planejador. Resolve a trava e a
  assimetria para falhas reais também, mas muda uma exceção documentada da diretriz. Fica como D3-b.
- **E — Limitar a poda por goal** (contar só falhas do goal atual). Perde o aprendizado entre goals, que é o propósito da
  `ReflectionMemory`. Descartada.

### Gate de extensão

Nenhuma ferramenta, skill ou script novo. B estende: `ToolResult` (um campo), `BlockerKind` (um valor),
`GoalEvaluator.classifyError` (um ramo antes do texto), `GoalExecutionLoop.handleBlockedOutcome` (não gravar),
`StrategyDiversityGuard` (contar só o executado), `GoalPlanner.buildReplanPrompt` (uma linha de fato). C criaria um prompt
novo; por isso fica condicionada à medição de B.

## Decisões (decididas pela operadora em 01/12/2026)

Escolhidas: **D1-a, D2-a, D3-b, D4-a, D5-b.** As opções ficam abaixo como estavam na proposta.

### D1 — O que a `ReflectionMemory` grava quando o despacho recusa os argumentos

- **D1-a (recomendada):** nada. A recusa fica em `goal.attempts` e no blocker do goal (auditoria e levantamentos como o da
  ADR-046 continuam possíveis), mas não entra em `reflection_annotations`. Mesmo raciocínio do `S453`: nada rodou, não há
  evidência sobre a ferramenta. Mais simples: nenhuma consulta precisa de filtro novo.
- **D1-b:** grava com um `failure_type` próprio e as consultas de "ferramenta falha" (`findToolFailures`,
  `findHardConstraints`, `findBlockerLessons`, `top_fix`) passam a excluí-lo. Guarda a estatística de "quais campos os
  modelos erram" junto do resto, ao custo de um filtro em cada consulta (esquecer um reabre o defeito).
- **D1-c:** como hoje.

### D2 — Como o replano fica sabendo da recusa

- **D2-a (recomendada):** replano normal, com o blocker de tipo próprio levando a mensagem inteira da recusa e o fato
  "a ferramenta X não foi executada; os argumentos foram recusados pelo esquema". O `StrategyDiversityGuard` conta como
  esgotada só a ferramenta que **rodou** e falhou, e a sequência de um plano cujo único passo tentado foi recusado não
  entra como "já tentada". O planejador decide se corrige a chamada ou muda de caminho.
- **D2-b:** além de D2-a, um passo curto antes do replano: o modelo recebe a recusa e devolve só os argumentos corrigidos
  da mesma chamada (alternativa C), até N vezes; esgotado, cai no replano normal. Mais rápido no caso comum, mas é uma
  chamada de LLM nova.
- **D2-c:** como hoje.

### D3 — A poda dura do `RiskAnalyzer` para falhas reais

Com D1-a, este caso some, mas a trava (sem sucesso não sai; podada não tem sucesso) e a isenção das `CORE_TOOLS` continuam
para falhas reais de ferramentas dedicadas.

- **D3-a (recomendada agora):** não mexer nesta ADR. Corrigir só o comentário de `RiskAnalyzer.ts:303` (DEVELOPER também
  poda) e registrar a trava e a assimetria como débito, com o caso como evidência. A diretriz já tratou a mistura de
  segurança e estratégia em `findHardConstraints` como tensão aceitável.
- **D3-b:** a restrição de ≥ 90% deixa de podar e vira evidência no prompt (Evidence Provider), mantendo poda só para os
  fatos de ambiente (PEP 668, venv). Resolve a trava e a assimetria, mas muda uma exceção documentada; pede ADR própria.
- **D3-c:** mantém a poda, mas ela vale só enquanto houver um caminho de liberação (ex.: a poda some depois de N horas sem
  nova falha). Regra nova sobre regra — tende à "escalada" que a diretriz proíbe.

### D4 — Limite para recusas repetidas

Sem contar a recusa como falha, um modelo que erra o argumento repetidamente gasta o `replanBudget` (5 no caso).

- **D4-a (recomendada):** nenhum limite novo. O `replanBudget` e o `repeated_tool_call` (mesmos argumentos) já seguram o
  laço; medir no teste real antes de criar outro.
- **D4-b:** limite próprio por goal para recusas da mesma ferramenta (o Hermes usa 3), depois do qual o goal informa que
  não conseguiu montar a chamada — sem trocar de ferramenta sozinho.

### D5 — A sugestão fixa do `StrategyDiversityGuard`

`TOOL_ALTERNATIVES` sugere "script Python inline" quando `exec_command` aparece num plano anterior, mesmo que não tenha
rodado.

- **D5-a (recomendada):** a sugestão passa a olhar só ferramentas que rodaram (consequência direta de D2-a), e o texto
  fixo fica como está.
- **D5-b:** além disso, `TOOL_ALTERNATIVES` sai: o bloco passa a trazer só fatos (sequências que rodaram e falharam,
  ferramentas que falharam ao rodar). Receita no código a menos; muda o texto de todos os replanos (testes `S117`/`S118`
  a conferir).
- **D5-c:** como hoje.

## Fase 4 — Síntese

Recomendação da proposta: B com D1-a, D2-a, D3-a, D4-a, D5-a. A operadora pediu que nada ficasse como débito e escolheu
D3-b e D5-b: a poda por taxa de falha sai (resolve a trava e a assimetria) e a tabela de sugestões também. A ADR própria
que a D3-b pedia é esta: a mudança da exceção documentada foi feita aqui, com a diretriz e o `EVIDENCE_PROVIDER_PATTERN`
atualizados. Segue o que OpenClaw e Hermes fazem e o precedente do `S453`. Não cria componente, prompt nem chamada de LLM.

Riscos que ficam:

- A inclinação do modelo para o Agendador do Windows em `system_operation` (ADR-041) continua: o plano inicial já a
  trazia. Sem as três causas, ela vira uma opção que o planejador pondera, não o único caminho. Medir no teste real.
- Um modelo que nunca acerta o argumento passa a gastar replanos (D4-a: o `replanBudget` e o `repeated_tool_call`
  seguram o laço).
- Sem a isenção das `CORE_TOOLS`, o planejador passa a ver "exec_command falhou em N%" quando passar de 90% na versão
  atual. É fato, e só evidência; medir no uso real se isso desvia planos que precisam de comando.

Hipóteses não comprovadas:

- Que o glm-5.3, recebendo "não foi executada; argumentos recusados", corrige a chamada em vez de trocar de caminho. O
  replano 2 do caso sugere que sim (o plano dele já omitia `task_id`), mas ali o guarda o empurrava junto.

## Fase 5 — Validação (plano, antes de implementar)

- **Baseada em evidência?** Sim: log e banco do caso, o bloco do guarda reproduzido com o código real, três ocorrências do
  mesmo desvio.
- **Estrutural ou sintoma?** Estrutural: troca a fonte do sinal (texto → campo tipado no despacho), como a ADR-009 fez.
- **Reduz complexidade?** Remove um uso de regex/fallback genérico para um caso que o despacho já conhece; não acrescenta
  componente.
- **Elimina fonte de verdade duplicada?** Sim: hoje "nada foi executado" existe como fato no despacho e como frase no
  texto; passa a existir só como fato.
- **Incremental e reversível?** Sim: cada consumidor passa a ler o campo; sem o campo, o comportamento é o de hoje.

Testes de regressão previstos (a escrever na implementação, reprovando o código atual):

1. Recusa de argumento no `ProactiveRecovery` produz o blocker de tipo próprio, não `tool_error`.
2. Duas recusas da mesma ferramenta não geram registro na `ReflectionMemory` nem restrição em `findHardConstraints`; o
   `RiskAnalyzer` não poda o passo.
3. `StrategyDiversityGuard.buildConstraints` com o estado do caso não lista `schedule` como esgotada nem sugere script.
4. Controle negativo: duas falhas **executadas** (`tool.execute` devolve erro) continuam gerando restrição e poda.

Teste real (etapa 4 da validação progressiva): o mesmo pedido, "Me avisa amanhã às 15h30 para ligar para o contador", na
instância isolada com glm-5.3, pela skill `newclaw:verify`, com `SKILLS_DIR` numa cópia das skills dentro do sandbox (a
ADR-046 mostrou que o teste aprende skills na pasta do repositório sem isso). Estimativa de cota: o caso usou 1 plano, 2
replanos e os juízes de cada passo; contar de 10 a 15 chamadas por rodada e duas rodadas (com e sem o erro de argumento
provocado). Pedir a aprovação da cota do Ollama Cloud antes.

Critério de sucesso: depois de uma recusa, o plano seguinte tenta o `schedule` de novo com os argumentos corrigidos, sem
`write`/`exec_command` para o Agendador do Windows, e o lembrete é criado.

## Implementação (01/12/2026)

- **Sinal no despacho.** `ToolResult.argumentosRecusados` (`src/loop/agentLoopTypes.ts`), posto pelo
  `ProactiveRecovery.tryWithRetry` quando `validateToolArgs` recusa. Copiado para `GoalAttempt.argumentosRecusados`
  (`src/shared/domainTypes.ts`). Precedente: `ToolResult.exitCode`.
- **Blocker próprio.** `BlockerKind` ganhou `invalid_args`. O `GoalEvaluator.evaluate` lê a marca antes de qualquer texto
  e devolve a mensagem inteira da recusa, dizendo que a ferramenta não foi executada.
- **D1-a.** `GoalExecutionLoop.handleBlockedOutcome` não grava na `ReflectionMemory` a recusa — nem a repetida, que o
  `GoalEvaluator` classifica como `repeated_tool_call` (a decisão lê a marca da tentativa).
- **D2-a.** `StrategyDiversityGuard`: recusas não contam como falha ("esgotada"); o plano vigente que só teve recusas não
  entra como sequência "já tentada"; ferramenta só recusada sai do `toolsTried` usado na comparação. Goal só com recusas
  não recebe bloco de diversidade.
- **D3-b.** `RiskAnalyzer.pruneConstrainedSteps` não poda mais por nome de ferramenta; só os fatos de ambiente
  (`pip install`, `python3 -m venv`). A poda agora chega ao chamador (`planAdjusted` também quando houve poda — antes só
  valia se o revisor LLM ajustasse). `ReflectionMemory.patternToConstraint` diz a taxa medida ("falhou em 92% (12/13) das
  execuções dos últimos 7 dias nesta versão") e não isenta mais as `CORE_TOOLS`. O `GoalPlanner.replan` recebe a mesma
  evidência histórica do `plan()`, e nos dois ela vai no **início** do contexto (o orçamento de memória corta o fim).
- **D5-b.** `TOOL_ALTERNATIVES` e a linha `SUGESTÃO` saíram do `StrategyDiversityGuard`; "TOOLS ESGOTADAS (… evite como
  step inicial)" virou o fato "TOOLS QUE FALHARAM AO RODAR ≥2x NESTE GOAL". A `REGRA` ficou: o `GoalExecutionLoop`
  descarta mesmo o plano repetido (`isDiverse`).
- **Documentos.** Diretriz (exceção do `ReflectionMemory`) e `EVIDENCE_PROVIDER_PATTERN.md` (desvio corrigido).

### O que a revisão do código mudou

- **Fato de ambiente por igualdade.** Sem a isenção das `CORE_TOOLS`, a restrição de taxa do `exec_command` leva um
  `top_fix` livre, que pode citar "pip install" — e a poda testava `/pip install/` no texto inteiro. Os dois textos de
  ambiente viraram constantes exportadas (`RESTRICAO_PIP_PEP668`, `RESTRICAO_VENV_INDISPONIVEL`); o `RiskAnalyzer` poda
  só por igualdade com elas e rotula a taxa de falha como `[EVIDÊNCIA]`, não `[CONSTRAINT]`.
- **Plano com um passo bom e outro recusado.** O guarda só deixava de contar a sequência quando *todas* as tentativas da
  geração eram recusas; com [write ✓, schedule recusado], corrigir o schedule era tratado como repetição. Agora vale a
  tentativa que disparou o replano (a última da geração).
- **Ação aprovada que falha (bug anterior, corrigido a pedido da operadora).** `resumeFromAuth` só repassava o `output`, e
  `resumeGoal` marcava o passo como concluído e gravava sucesso na `ReflectionMemory`, mesmo quando a ação aprovada falhava
  ou o `WorkflowEngine` recusava os argumentos. Agora `falhaDaAcaoAprovada(result)` (`WorkflowTypes.ts`) leva a falha
  pelos dois caminhos de aprovação; o passo ganha uma tentativa `failure` e segue o `GoalEvaluator` e o bloqueio/replano.
  O `GoalEvaluator` avalia sem as tentativas deste passo na geração atual — a do bloqueio de autorização não rodou, e com
  ela o erro real virava `repeated_tool_call`. O `WorkflowEngine` repassa `argumentosRecusados`.

## Validação

- **Regressão.** `S508` (29 verificações) passa. A primeira versão (22 verificações), rodada contra o código do `main`
  num worktree separado, reprovou com 14 falhas; as 7 da revisão cobrem o top_fix com "pip install", o plano parcial e a
  retomada da ação aprovada que falha. Cobre: recusa → `invalid_args` sem executar; nada na `ReflectionMemory`; guarda sem restrição; controle com
  falhas executadas (continuam contando, texto com a taxa); `RiskAnalyzer` não bloqueia nem poda por taxa, e a poda de
  ambiente chega ao plano; replano com a evidência inteira mesmo com 4000 caracteres de memória; bloco do guarda sem
  sugestão fixa.
- `npm run test:regression -- --afetados` (depois da revisão): 393 afetados, 390 passaram, 0 falhas, 3 ignorados (dependências opcionais
  ausentes: `newclaw-kernel-adapter`, `puppeteer-core`). `npx tsc --noEmit` limpo.
- **Teste real (01/12/2026, cota aprovada pela operadora).** Instância isolada (porta, banco, workspace e cópia das
  skills próprios), glm-5.3, modo SAFE, com o código do PR #83 (ADR-046, ainda sem merge) mais este. Sem a ADR-046 o
  `schedule` não tem data única nem o "agora" do planejador, e o teste mediria outra coisa.
  - **Rodada 1, o pedido do caso** — "Me avisa amanhã às 15h30 para ligar para o contador": o modelo repetiu os dois
    erros do caso (campos inventados `date, timezone, title, message, repeat`; depois `task_id` em texto). As duas
    recusas viraram `invalid_args`; os dois replanos ficaram no `schedule` ("remapeando os campos ao esquema real…";
    "omitir task_id por completo"), sem `write`/`exec_command`. Lembrete criado em 220 s: "uma vez, em 02/12/2026 às
    15:30 (hora local)". `reflection_annotations` do `schedule`: um registro, o sucesso; nenhuma recusa gravada.
  - **Rodada 2, goal seguinte** — "Me lembra dia 03/12/2026 às 10h de pagar o Mercado Pago": uma recusa (campos
    inventados), um replano no `schedule`, lembrete criado em 96 s. Nenhuma evidência contra o `schedule` herdada do goal
    anterior.
  - Antes: o mesmo pedido terminou sem lembrete, com um `.ps1` para o Agendador do Windows parado no gate do SAFE.
