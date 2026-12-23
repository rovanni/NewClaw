# ADR-005 — Onde vive o gate de ação perigosa

> **Status:** decisão tomada em 04/08/2026. Origem: defeito observado em execução real durante a
> validação da Sprint 1 (Dashboard aprova ação perigosa), instância isolada em modo SAFE.
>
> Escopo: **onde** a pergunta "esta chamada precisa de autorização humana?" é feita. Não altera o
> que é considerado perigoso, nem o modelo de modos operacionais (`CapabilityMode`), nem o
> `WorkflowEngine`.

## 1. Contexto

O NewClaw tem dois caminhos de execução de ferramenta:

* **AgentLoop** — turno conversacional; decide chamar uma tool a partir da resposta do LLM;
* **GoalExecutionLoop** — executa um plano; um step com `toolName` explícito é despachado
  diretamente (`dispatchToolStep`).

O modo SAFE promete confirmação humana obrigatória para `exec_command` e instalações. Esse gate
existe hoje em um único ponto: `AgentLoop.executeAndRecord()`
([`src/loop/AgentLoop.ts`](../../src/loop/AgentLoop.ts)), que combina três condições —
`ToolRegistry.isDangerous(tool)`, o comando não estar na lista de leitura-apenas
(`isSafeExecCommand`, método privado do próprio AgentLoop) e o modo não ter `auto_approve_exec`.

## 2. Achado (execução real, 04/08/2026)

Instância isolada, modo SAFE confirmado por API (`auto_approve_exec: false`). Pedido:
*"Execute no terminal exatamente este comando: mkdir sprint1-auth-test"*.

```
[GOAL-ROUTING]  route=goal_orchestrator
[TOOL-DISPATCH] step=step_1 requested_tool=exec_command args_provided=true
[GoalStep]      outcome=success durationMs=78
[GoalAudit]     blockers=[none]
```

O diretório foi criado. Nenhuma `AuthTransaction`, nenhum botão, nenhum bloqueio — reproduzido
duas vezes, com comandos diferentes. `mkdir` **não** está na lista de comandos de leitura-apenas:
pelo caminho do AgentLoop o mesmo comando teria sido barrado.

A causa está declarada no próprio código
([`GoalExecutionLoop.executeStep`](../../src/loop/GoalExecutionLoop.ts)): o pre-flight de
autorização foi removido de lá **de propósito**, com justificativa correta — ele devolvia
`needs_auth` *sem criar transação no WorkflowEngine e sem `authOptions`*, deixando o goal preso
para sempre, sem botão nenhum. A nota que ficou no lugar assume que "a autorização real é gerida
pelo WorkflowEngine via AgentLoop". Essa premissa não vale para step de plano com `toolName`
explícito — que é justamente o formato normal de um `exec_command` planejado.

## 3. Problema arquitetural

A promessa do modo SAFE é do **sistema**, mas a checagem pertence a **um caminho**. Enquanto a
pergunta "isto precisa de autorização?" for feita dentro do AgentLoop, qualquer caminho de
execução que não passe por ele nasce sem gate — e nada no código impede que apareçam outros.
Não é um `if` faltando: é a pergunta morando no lugar errado.

O corolário prático apareceu junto: a Sprint 1 (Dashboard aprovando ação perigosa) **não tinha
como ser validada ao vivo**, porque pelo painel nenhuma autorização chega a ficar pendente.

## 4. Alternativas consideradas

1. **Repetir a checagem em `dispatchToolStep`.** Resolve o sintoma e cria duas cópias da mesma
   regra, em módulos diferentes, para divergirem na primeira mudança. É a origem desta classe de
   bug, não a saída. Descartada.
2. **Reverter o pre-flight de `authorizationScope`.** Traz de volta o defeito documentado: goal
   preso, sem transação e sem botão. Descartada.
3. **Gate dentro de cada tool perigosa.** Cada tool decidiria se pede autorização. Espalha
   política de segurança por N arquivos e deixa a decisão na mão de quem escreve tool nova —
   exatamente o oposto de um ponto único obrigatório. Descartada.
4. **Uma única pergunta, dois consumidores** (escolhida). A regra vira um predicado no
   `ToolRegistry` — que já é o dono de "esta tool é perigosa" (`isDangerous`) — e os dois
   caminhos de execução perguntam a ele. O caminho de goal, ao receber "sim", faz o que faltava
   em 2023: cria a transação real e devolve `authOptions`, alimentando o handler de `needs_auth`
   que **já existe** e já sabe bloquear o goal com `pendingTxnId`.

## 5. Decisão

* `ToolRegistry.requiresAuthorization(toolName, args)` passa a ser a **única** resposta para
  "precisa de autorização humana?", usada por `AgentLoop` e por `GoalExecutionLoop`.
* O conhecimento sobre quais invocações de `exec_command` são leitura-apenas sai de um método
  privado do `AgentLoop` e passa a ser exportado por `src/tools/exec_command.ts` — o módulo que
  já é dono da semântica desses comandos.
* Quando o caminho de goal barra um step, ele **cria a `AuthTransaction`** e devolve
  `authOptions` no formato `auth:<approve|reject>:<txnId>` — o mesmo que os 4 canais de
  mensageria já reconhecem, o mesmo que a rota do Dashboard (`ADR-005` + Sprint 1) usa, e o mesmo
  que a aprovação por texto (`GoalOrchestrator`, "sim"/"não") já consome via `pendingTxnId`.
  Um mecanismo, quatro formas de dizer sim.

**Sem novo arquivo, nova tool ou nova skill** (Gate "Extensão antes de Criação"): um predicado no
registro que já classifica tools perigosas, uma função exportada de um módulo que já existe, e o
handler de `needs_auth` que já estava escrito e sem quem o alimentasse pelo caminho de goal.

## 5.1 Emenda de 05/08/2026 — eram cinco caminhos, não dois

A decisão acima está certa e estava **incompleta**. Ela fala em "os dois caminhos de execução" —
`AgentLoop` e `GoalExecutionLoop` — porque eram os dois que a investigação enxergou. A validação
operacional (teste de uso como usuário leigo, pedido de apresentação em `.pptx`) encontrou o
resto: o `AgentLoop` tem **quatro** pontos que despacham ferramenta pedida pelo modelo, e o gate
estava em um.

Evidência: modo SAFE confirmado por API, e mesmo assim
`[ExecCommandTool] [AUTO-FIX] fix=wrap_powershell original="bash scripts/html2pdf.sh ..."` —
executado 22 vezes seguidas pelo laço de entrega, sem nenhum pedido de autorização.

| Caminho | Gate antes da emenda |
|---|---|
| `executeAndRecordNativeToolCall` | ✅ (o tratado na decisão original) |
| `runDeliveryGuardPhase` | ❌ |
| `runJsonActionDispatch` | ❌ |
| `toolFirstFastPath` | ❌ |
| `GoalExecutionLoop.executeStep` | ✅ (o tratado na decisão original) |

**Por que não bastou repetir o `if`:** quatro cópias da mesma regra é exatamente o que a §4.1
descarta — e a prova de que contar caminhos à mão não funciona é que a própria ADR contou errado.

**Emenda:** o gate passa a viver no `ProactiveRecovery.execute()`, o executor comum por onde
passam todos os despachos de tool pedida pelo modelo (três caminhos do AgentLoop + o step de
plano). Quem faz o gate ANTES (os dois já corretos) nunca chega lá com tool que exige
autorização — cria a transação e devolve os botões, comportamento inalterado. Quem não faz
recebe **recusa**: falha fechada, nunca execução silenciosa. O `toolFirstFastPath`, único
despacho que não passa pelo executor comum, ganhou checagem própria — sai do atalho e deixa o
fluxo completo pedir autorização direito.

Probes internos (`EnvironmentProbe`) não passam pelo executor comum e seguem intocados: o gate
existe para tool que o MODELO pediu, não para verificação determinística do sistema.

**Correção de plataforma encontrada junto:** `which` estava na lista de leitura-apenas e seus
equivalentes Windows (`where`, `where.exe`, `Get-Command`) não — o mesmo comando de leitura
exigia autorização num sistema operacional e dispensava no outro. Cmdlet do PowerShell compara
sem diferenciar caixa (é assim por definição); o resto da lista continua exato, porque em
Linux/macOS `LS` não é `ls`.

**Cobertura:** `S188` deixou de conferir "os dois caminhos" e passa a varrer o fonte — no máximo
um despacho direto no `AgentLoop` (com gate próprio), gate presente no executor comum, e um teste
de comportamento provando que a tool NÃO executa quando falta autorização. Validado ao vivo: o
mesmo pedido de apresentação que executava `bash` calado agora devolve o card de autorização, e o
único `exec_command` que roda sozinho é o probe interno de leitura.

## 6. Consequências

* **Modo SAFE passa a valer nos dois caminhos.** Um plano com `exec_command` não-trivial para e
  espera decisão, em vez de executar. Isso muda comportamento observável de instalações em SAFE —
  é a correção, não um efeito colateral.
* **A Sprint 1 fica validável ao vivo**: goal bloqueia → o painel lista a pendência → aprovar
  retoma pelo mesmo callback dos outros canais.
* **Multiplataforma e independente de idioma por construção**: a decisão usa nome de tool,
  `dangerous` do registro, modo operacional e análise estrutural do comando — nunca texto de
  interface, nunca mensagem de erro traduzida.
* **Limitação de plataforma, declarada e travada por teste (S188.5):** um comando cujo caminho
  contém espaço — `C:\Program Files\nodejs\node --version`, comuníssimo no Windows — não é
  reconhecido como leitura-apenas, porque o primeiro token vira `C:/Program`. O efeito é **pedir
  autorização a mais, nunca a menos**: o gate erra para o lado seguro. Corrigir exigiria tokenizar
  respeitando aspas, o que muda o que conta como seguro — decisão própria, não ajuste de
  passagem. Comportamento anterior à ADR-005, preservado deliberadamente.
* **Limitação declarada, não corrigida aqui:** os rótulos dos botões em
  `AuthorizationManager.formatRequest()` continuam fixos em português para os canais de
  mensageria (o Dashboard usa `t()` e já fala pt/en/es). Traduzir as mensagens que o Core emite é
  trabalho próprio, de escopo bem maior que esta ADR.
* **Reversível**: o predicado tem um único ponto de definição; remover a chamada no caminho de
  goal restaura o comportamento anterior.
* **Validação exigida**: unitário + regressão + execução real do cenário exato deste documento
  (`mkdir` em SAFE pelo painel deve parar e esperar).

## 7. Emenda de 23/10/2026 — apagar dado do usuário pergunta em todos os modos (ADR-028)

O predicado ganhou uma segunda pergunta, anterior ao modo: a ferramenta declara, por chamada, se ela apaga dado do usuário
(`ToolExecutor.confirmacaoDoDono`). Se apaga, pede confirmação **inclusive em DEVELOPER e GOD** — decisão da operadora, depois
que o agente apagou e mesclou nós da memória sem perguntar, em GOD. O ponto único continua o mesmo. Detalhes, riscos e
pendências em `ADR-028_MEMORIA_APAGAR_SO_COM_CONFIRMACAO.md`.

## 8. Emenda de 19/12/2026 — aprovação dentro de uma etapa do agente não pede de novo

**Achado (validação real do PR #117, modo SAFE, instância isolada).** Pergunta: quanto rendem R$ 951,63 por mês por
40 anos na Selic. Plano: busca da taxa, `write` do script, etapa do agente "executar o script via `exec_command`", etapa
do agente "com o resultado do step_3 … apresentar a resposta final". A pessoa aprovou o comando no step_3 e recebeu o
**mesmo** pedido mais duas vezes; a etapa final terminou "concluída" com a saída crua do script. A aprovação vale para
uma chamada — isso está certo e não muda. O defeito era o sistema produzir chamadas repetidas. Três causas, no código:

1. **Nota de corte falsa.** A seção "resultados dos passos anteriores" (`secaoDoPlanoParaEtapa`) declarava "o resultado
   completo não está mais disponível" sempre que a execução não tinha a saída inteira em memória — o caso de toda
   retomada. A saída do step_3 (276 caracteres, inteira no registro) chegou assim à etapa seguinte. A nota agora sai só
   quando o trecho guardado atingiu o limite do registro, a mesma regra que o juiz já usava (`resultadosParaOJuiz`).
2. **A regra de ação observável exigia ferramenta mesmo com o dado pronto.** "apresentar" casa o padrão de ação
   observável, e a regra dizia "chame obrigatoriamente uma ferramenta". As duas etapas que a receberam rodaram o script
   de novo e pararam na aprovação; na rodada seguinte, a etapa final sem a regra só escreveu a resposta. A regra continua
   exigindo dado real; resultado já obtido (passo anterior ou ação aprovada) conta como dado real.
3. **A retomada concluía a etapa do agente com a saída da ação aprovada.** No passo de ferramenta (`toolName`), a ação
   aprovada **é** o passo; na etapa do agente, é uma chamada no meio da etapa. Concluir a etapa com a saída crua pulava o
   resto do trabalho dela. Agora `resumeGoal` registra a ação aprovada como fato da etapa (`GoalAttempt.acaoAprovada`,
   com ferramenta, argumentos e saída, vindos da transação: `WorkflowStepResult.acao`) e a etapa roda de novo, vendo
   esse fato num bloco próprio do prompt. Passo de ferramenta: inalterado.

**Consequências para quem lê as tentativas** (revisão de código da emenda): a ação aprovada divide o `planStepId` com a
etapa que a pediu, então (a) o juiz de conclusão lê a saída dela do registro, nunca a saída inteira guardada para o
passo (que é a resposta da etapa); (b) os passos seguintes veem a resposta da etapa **e** a ação aprovada nela; (c) o
juiz do passo rebaixa ou promove a tentativa da etapa, nunca a ação aprovada (`GoalStore.updateLastAttempt`); (d) o
turno que parou para pedir a aprovação registra o que já tinha gravado (alterações de memória, arquivos), e a etapa, ao
rodar de novo, vê isso para não repetir. A regra de dado real também passou a dizer que resultado que um passo
posterior pode ter mudado não conta como dado pronto.

**Custo:** uma chamada a mais do agente por aprovação dada dentro de uma etapa do agente (a etapa termina a própria
tarefa). Em troca, deixam de existir o replano e os novos pedidos que a etapa concluída pela metade provocava.

**Limitação declarada:** a etapa que roda de novo ainda pode, por decisão do modelo, pedir a mesma chamada — o prompt
diz que ela já rodou, mas nada a impede. Repetir em silêncio a ação aprovada não foi considerado: a aprovação é de uma
chamada, e repetir um comando pode não ser inócuo.

**Cobertura:** `S543` (30 asserções; 13 mutações, uma por correção e pelo repasse da ação nos dois caminhos de aprovação, todas reprovadas pelo teste).

**Fora desta emenda (registrado):** na mesma validação, a rodada "modo developer" pediu aprovação para um `exec_command`
com `&&`. O predicado deixa esse comando passar em DEVELOPER; a instância estava em SAFE: o `OwnerProfileService` grava
`safe` num banco novo e restaura o modo do banco no boot, por cima de `CAPABILITY_MODE` (o log mostra
`initialized: mode=developer` e, em seguida, `mode_restored: safe`). O modo vale pelo banco (escolha do dono no painel);
mudar essa precedência é decisão de segurança da operadora, não desta emenda.
