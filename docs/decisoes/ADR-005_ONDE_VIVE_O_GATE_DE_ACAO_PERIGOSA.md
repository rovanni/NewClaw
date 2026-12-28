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

**Limitação declarada (resolvida em 23/12/2026, §9):** a etapa que roda de novo ainda podia, por decisão do modelo, pedir
a mesma chamada — o prompt dizia que ela já tinha rodado, mas nada a impedia.

**Cobertura:** `S543` (30 asserções; 13 mutações, uma por correção e pelo repasse da ação nos dois caminhos de aprovação, todas reprovadas pelo teste).

**Fora desta emenda (registrado):** na mesma validação, a rodada "modo developer" pediu aprovação para um `exec_command`
com `&&`. O predicado deixa esse comando passar em DEVELOPER; a instância estava em SAFE: o `OwnerProfileService` grava
`safe` num banco novo e restaura o modo do banco no boot, por cima de `CAPABILITY_MODE` (o log mostra
`initialized: mode=developer` e, em seguida, `mode_restored: safe`). O modo vale pelo banco (escolha do dono no painel);
mudar essa precedência é decisão de segurança da operadora, não desta emenda.

## 9. Emenda de 23/12/2026 — a pausa para aprovação não apaga mais a memória do que já rodou

**Achado (rodada real, modelo local, modo SAFE, instância isolada).** Pedido: rodar `python relatorio.py` e dizer o total.
A pessoa aprovou, o comando devolveu `TOTAL 98.0`, e a etapa pediu a mesma aprovação mais 7 vezes. O modelo via que o
comando já tinha rodado e escrevia que ia "conferir". O aviso no prompt (§8) não bastou.

**Causa.** Dentro de um turno, a chamada idêntica é reconhecida e barrada (`usedToolInputs`, TOOL-DEDUP). A pausa para
aprovação encerra o turno; a etapa recomeça com essa memória vazia, e os contadores de ciclos do objetivo também
recomeçam a cada retomada. Só em modo SAFE isso acontece: em DEVELOPER não há pausa. O pedido de aprovação tem ID
(`txn_…`) e status, mas a transação é apagada depois da decisão, e ninguém consultava, antes de criar um pedido, se
aquela chamada já tinha sido aprovada.

**Decisão da operadora:** corrigir a memória que a aprovação apaga — sem pergunta nova à pessoa e sem nova tentativa por
insistência.

**O que muda.**

1. O registro do pedido aprovado é a tentativa do objetivo (`GoalAttempt.acaoAprovada`), que agora guarda também o ID do
   pedido (`pedidoId`). Não há tabela nova: o que rodou, a saída e a hora já estavam ali.
2. Ao despachar a etapa, o `GoalExecutionLoop` entrega ao turno as chamadas já aprovadas dela que deram certo e cujo
   resultado ainda vale (`ChannelContext.acoesJaAprovadas`).
3. Antes de criar um pedido, o `AgentLoop` consulta essa lista, na chamada nativa e no protocolo JSON. A chamada idêntica
   recebe o resultado guardado, com a data e a hora em que rodou, e conta no mesmo limite de repetições do TOOL-DEDUP.
4. O juiz do passo recebe o que a etapa executou antes de parar no pedido e a própria ação aprovada, com a saída
   (`GoalExecutionLoop.fatosDaEtapa`). Ele via só o turno depois da pausa. Na primeira rodada real desta correção, a
   etapa usou o resultado sem repetir o comando e respondeu "98.0", o valor certo; o juiz recusou porque "nenhuma
   ferramenta foi chamada", o replano reescreveu o script e a resposta final saiu errada (18.75).

**Quando o resultado guardado deixa de valer.** Quando algo registrado depois dele pode ter mudado o que o comando
encontra (`podeMudarOAmbiente`): arquivo gravado, outro comando aprovado, comando que rodou sem pedir. Vale para o turno
atual e para os anteriores, inclusive o que parou em outra aprovação, que passou a gravar o histórico das suas chamadas.
Aí a repetição é uma chamada nova, com o seu próprio pedido. Uma exceção evita que dois comandos se alternem sem fim: se
o comando já foi aprovado de novo e devolveu a mesma saída, daí em diante só arquivo gravado ou movido o libera.

**O que não muda.** Nenhum comando roda sem aprovação: o que se devolve é um resultado, nunca uma execução. A aprovação
continua valendo para uma chamada. Ação que falhou não entra na memória: corrigir e rodar de novo segue possível, e o
limite de replanos do objetivo encerra a repetição sem saída. Outra etapa, outro plano e turno fora de objetivo: como
antes.

**Limitações declaradas.** (a) O que muda fora do NewClaw entre a aprovação e a repetição não é observado; por isso a
mensagem ao modelo traz a hora e afirma só que nada *registrado* mudou. Uma etapa que precise do mesmo comando duas vezes
de propósito, sem nada entre elas, recebe o primeiro resultado, como já acontecia em DEVELOPER. (b) Dois comandos que se
alternam com saídas sempre diferentes continuam pedindo, porque cada resposta é informação nova.

**Rodadas reais (23/12/2026, modelo local, modo SAFE).** O objetivo do incidente foi retomado do próprio banco, com o
pedido pendente, 3 vezes em cada versão. O roteiro parava no 5º pedido ou aos 420 s; 4 das 6 rodadas pararam aí:

| | Mesmo pedido repetido na mesma etapa, sem nada mudar | Objetivo terminou com a resposta certa |
|---|---|---|
| Antes | 2 de 3 (o comando devolveu `TOTAL 98.0` de 3 a 4 vezes) | 0 de 3 |
| Depois | 0 de 3 (`[PEDIDO-JA-APROVADO]` atuou nas 3; o único pedido repetido na mesma etapa veio depois de o script ser editado, e o total mudou de 0.00 para 98.00) | 0 de 3 |

O ciclo de pedidos acabou, mas esta emenda **não** faz esse objetivo terminar. Ele já chega com `retryBudget=0` e com uma
etapa cujo texto pede "ler o arquivo" enquanto o modelo entrega o total: o juiz recusa pelo desencontro e o replano
recomeça o trabalho, com pedidos novos em planos novos. Em duas rodadas com o pedido feito do zero, o objetivo terminou
sem pedido repetido, mas com o total errado, porque o modelo reescreveu o cálculo do script.

**Cobertura:** `S556` (37 asserções; 24 mutações, todas reprovadas pelo teste).

## 10. Emenda de 23/12/2026 — aprovar uma ação não gasta mais o orçamento de repetições

**Achado.** O `retryBudget=0` citado no §9 não vinha de repetições. `GoalStore.addAttempt` descontava 1 a cada tentativa
gravada, inclusive etapa concluída, pausa para aprovação e ação aprovada; `handlePartialOutcome` descontava de novo quando
a etapa era repetida. Com o teto de 5 por plano, duas aprovações na mesma etapa e a resposta dela já zeravam o orçamento.
A partir daí, a primeira recusa do juiz do passo ia direto ao replano. O desconto está no código desde o primeiro commit
(23/05/2026), sem justificativa registrada. O comentário do campo dizia "tentativas restantes por step", mas o valor é um
só para o plano inteiro: uma etapa certa gastava o que a seguinte teria para repetir.

**O que muda.** Só gasta quem decide repetir a etapa (`handlePartialOutcome`). O marco novo começa com o orçamento
inteiro, como o replano já fazia.

**Por que não abre laço.** Cada caminho de repetição tem trava própria, por etapa: aviso do juiz já dado, verificação de
evidência já pedida, falha anterior do provedor, tentativa idêntica que falhou. Acima delas seguem o limite de ciclos sem
avanço (ADR-027) e o de replanos. O `S558` conta quantas vezes roda a etapa que nunca dá certo: o número é o mesmo nas
duas versões.

**Evidência.** Nos registros das rodadas do §9 houve 5 recusas com `retryBudget=0`. Em 3 delas a etapa ainda não tinha
sido repetida, e só o orçamento impediu a repetição; nas outras 2 o replano viria de qualquer forma.

Depois da correção, o mesmo objetivo foi retomado 3 vezes em cada versão (modelo local, modo SAFE, instância isolada):

| | Terminou com o total certo | Recusas do juiz do passo |
|---|---|---|
| Código anterior | 3 de 3 | 0 |
| Código novo | 3 de 3 | 1: a etapa foi repetida com o motivo e terminou certa, sem replano |

As rodadas mostram o caminho corrigido funcionando, mas **não** medem ganho na taxa de acerto: na versão anterior o juiz
não recusou nenhuma vez, então o defeito não teve como aparecer. A versão nova partiu com orçamento 4 (o que a regra nova
teria deixado) e a anterior com 0 (o valor gravado). Quem prova a diferença entre as versões é o `S558`.

**Cobertura:** `S558` (13 asserções; 13 mutações, todas reprovadas pelo teste).

## 11. Emenda de 24/12/2026 — quanto vale um pedido de aprovação

**Achado.** Quando um objetivo que esperava aprovação era encerrado, o pedido continuava em `workflow_transactions`. A pessoa lia
"foi cancelada", e o botão antigo ainda executava a ação, por até 30 dias. O painel seguia mostrando o cartão. Reproduzido com o
callback real do botão. A mesma investigação achou mais dois casos:

- botão e "sim" escrito ao mesmo tempo executavam a ação duas vezes: o texto não passa pela fila do botão, e
  `WorkflowEngine.resume` não conferia se o pedido ainda estava pendente;
- se o processo caísse no meio da ação, o botão a executava de novo depois do reinício.

**Decisão da operadora.** Revoga "autorização não expira", de 23/05/2026.

| Situação | Regra |
|---|---|
| Objetivo encerrado (pedido novo, cancelamento, falha, prazo, reinício) | O pedido é apagado junto. `/cancelar` também cancela o pedido feito fora de um objetivo |
| Prazo | O mesmo da espera do objetivo: `LIMITE_DO_OBJETIVO_MIN`, 30 minutos por padrão, contados da criação do pedido. Vale também fora de um objetivo |
| Duas respostas ao mesmo pedido | Uma só vence. A outra não executa nada |
| Queda durante a ação | O pedido já foi usado. Para tentar de novo é preciso outro pedido |

**Como.** `resume` toma o pedido com um único `UPDATE`, que só muda a linha se ela está pendente e no prazo, e segue apenas se
mudou. A ação começa logo depois, sem espera no meio, por isso não há segunda conferência. O prazo fica no pedido porque o
objetivo vencido só é encerrado quando chega alguma mensagem: sem ela, o clique tardio ainda encontrava o objetivo à espera.

**Alternativas descartadas.**

- *Estados `EXPIRED`, `CANCELLED` e `SUPERSEDED`:* a hora de vencimento já está na linha, e a limpeza periódica apaga o vencido. O
  custo de não os ter é que o botão antigo não diz qual dos motivos o fechou.
- *Número de geração da execução, como no Hermes Agent:* cada pedido já nasce com outro ID.
- *Passar o texto pela fila do botão:* não resolveria a queda no meio da ação.

**Consequências.**

- O prazo limita o início da ação, não a duração: a que começou a tempo termina.
- A aprovação é de uso único; a ação, não. Se ela falhar, o agente pode propor outra, com novo pedido.
- O aviso do botão antigo fala só daquela resposta ("não executou nada"): depois de uma queda, a ação pode ter rodado em parte.
- Um "sim" de até duas palavras recebe o mesmo aviso. Uma mensagem maior que começa igual ("faz um resumo…") segue como nova.
- Um "não" ou "cancela" escrito enquanto a ação aprovada roda encerra o objetivo e interrompe a ação (emenda de 26/12/2026, abaixo).
- Se outra mensagem já encerrou o objetivo vencido, um "sim" posterior é uma mensagem comum: não há mais pedido a que responder.
- Pedidos gravados com validade de 30 dias passam ao prazo atual na primeira partida.

**Cobertura:** `S565` (60 asserções; 29 mutações, todas reprovadas pelo teste).

**Emenda de 26/12/2026 — cancelar para a ação aprovada.** A primeira versão desta seção deixava a ação em curso terminar. Na prática
isso dependia do caminho: a aprovada por texto roda no turno e era interrompida, e a aprovada pelo botão rodava fora dele, sem sinal
de cancelamento, e ia até o fim. No teste real, um comando de 90 s terminou inteiro depois do `/cancelar`. A pedido da operadora, os
dois caminhos passam a parar.

- O clique roda em `GoalOrchestrator.executarAprovacao`, com um sinal próprio que o `/cancelar` e a recusa escrita alcançam. Vale para
  a ação e para o que vem depois dela: a resposta do modelo e o objetivo retomado.
- Esse registro é separado do dos turnos. Uma mensagem que chega durante a ação não é complemento de um turno, e o `MessageBus` não a
  buscaria de volta.
- A resposta do cancelamento diz que a ação recebeu a ordem de parar. Quando ela para, outra mensagem diz o que rodou (ADR-028). Se a
  ação acabou antes da ordem, a mensagem diz que ela terminou. Nenhum modelo é chamado para escrever isso.
- O que a ação já fez não é desfeito.
- Param no meio: `exec_command` (com os processos que abriu) e `ssh_exec`. No `ssh_exec` só a conexão daqui é encerrada, e o comando
  pode continuar no servidor; o resultado diz isso. As outras ferramentas terminam a operação em curso, e nada roda depois dela.
- Um pedido novo que encerra o objetivo não é um cancelamento: a ação em curso continua, e o aviso diz isso.

Cobertura: `S577`.

## 12. Emenda de 24/12/2026 — o que conta como comando de leitura

**Achado.** No teste real da §11, em modo SAFE, `echo clique >> conta.txt` gravou o arquivo sem pedir aprovação. `isReadOnlyExecCommand`
olhava só a primeira palavra de cada trecho separado por `&&` e `;`, e só via gravação em caminho começado por `/`. Nos comandos já
usados nas duas instalações passavam do mesmo jeito `find … -exec sed -i`, `marp --version || npm install -g …`, `cat $(…)` e
`node script.js`. Outro trecho do mesmo arquivo já registrava a falha e a contornava só para a sua pergunta (`podeMudarOAmbiente`).

**Regra.** Comando de leitura é aquele em que tudo é leitura:

- cada pedaço, separado por `;`, `|`, `&` ou quebra de linha, começa com um comando de leitura;
- nada vai para arquivo (`2>&1`, `/dev/null`, `nul` e `$null` não são arquivo);
- não há comando dentro do comando (`$( )`, crase, `( )`, `{ }`);
- `find`, `file`, `sort`, `date`, `env`, `command`, `hostname`, `uniq` e `npm` dependem dos argumentos;
- `node` e `npx` rodam código e saíram da lista. A consulta de versão ou de ajuda de qualquer programa continua livre, menos depois
  de um `|`: `cat x.sh | bash -v` roda o script;
- `./ls` é um arquivo qualquer com nome conhecido: caminho completo só vale nas pastas do sistema.

O operador entre aspas é texto (`grep "a|b"`), conforme o shell em que o comando roda. Quando não dá para saber onde a aspa fecha,
o comando pede autorização. `podeMudarOAmbiente` passou a usar a mesma regra, e as três expressões que ela tinha à parte saíram.

**Medido** nos 2.009 usos de comando guardados nas duas instalações: os que rodavam sem pedir caem de 855 para 734. Conferidos um a
um, os que passam a pedir gravam, instalam, rodam código ou têm comando dentro do comando, como `echo "$(date)"`, que só lê.

**Consequências.**

- Só muda o modo SAFE. DEVELOPER e GOD seguem sem pedir.
- O avaliador que confere a saída de um comando que age passa a ver também estes. Os de leitura continuam fora.
- `marp` continua na lista, como decidido em 23/05/2026, embora grave o arquivo convertido.

**Cobertura:** `S188` (52 mutações, todas reprovadas pelo teste) e `S555`.

## 13. Emenda de 24/12/2026 — o pedido mostra o que vai rodar, e só existe para o que pode rodar

**Achado (leitura do código no PR 137, reproduzido pelo `S566`).** No passo do plano, em modo SAFE:

1. o pedido levava `{{step_1.output}}` sem resolver: a pessoa via a referência e a ação aprovada rodava com esse texto;
2. o portão julgava a referência, não o conteúdo: `cat {{step_1.output}}` parecia leitura, passava sem pedido, e o executor
   comum recusava o comando resolvido. O passo falhava sem a pessoa ter como aprovar;
3. uma chamada que o esquema recusa pedia aprovação, e a recusa só vinha depois do clique. Valia também para a etapa do
   agente (chamada nativa e JSON);
4. o texto do pedido cortava o comando em 70 caracteres, mostrava só a primeira linha de um script e só dois argumentos das
   outras ferramentas.

**O que muda.**

* `GoalExecutionLoop.executeStep` resolve as referências uma vez, antes do portão. O que ele julga, o que a pessoa lê, o que a
  transação guarda e o que roda são os mesmos argumentos. Se o texto resolvido não é o original (credencial ocultada, parte
  perdida), o pedido diz, e a tentativa registra, como no passo sem aprovação (ADR-061).
* `requiresAuthorization` devolve `false` para a chamada que o esquema recusa. Ela não roda por nenhum caminho: todo despacho
  confere o esquema antes de executar, e o motivo volta a quem pediu.
* No `ProactiveRecovery`, argumentos ajustados e ferramenta alternativa são outra chamada: se ela precisa de aprovação, não
  roda. A alternativa também passou a conferir o esquema, que ela não conferia. Sem isso, a recusa do esquema poderia abrir um
  desvio do portão.
* O pedido mostra todos os argumentos. Discord e WhatsApp o dividem em partes em vez de cortar, com os botões na última, e o
  Telegram deixou de aplicar formatação dentro de código (`__init__.py` aparecia como `init.py`).

**Limites declarados.** (a) Acima de 3000 caracteres somados, o pedido mostra o começo e diz o tamanho verdadeiro. (b) O valor
sigiloso aparece como marca, de propósito (ADR-019), e a credencial também, venha do resultado de outro passo ou de um comando
escrito pelo agente (este caso foi visto em 27/12/2026, num teste com modelo local: ela saía em claro na conversa). O pedido diz
quantas foram ocultadas, avisa se a parte ocultada tem símbolos que o terminal pode executar, a ação recebe o valor, e o pedido
que a guarda é apagado com o objetivo (§11). (c) A referência a um
passo que não produziu resultado continua como antes: vazia, ou literal se nenhum passo produziu; o pedido a mostra assim. (d) Os achados 1 e
2 foram reproduzidos com o plano montado direto no teste. No uso, `sanitizePlanSteps` transforma em etapa do agente o passo que
traz a referência em qualquer argumento de texto que não seja o conteúdo de `write` ou `send_audio`; com um modelo local, em
27/12/2026, nenhum plano levou a referência até o portão. Resolver antes dele é a garantia para o caso de esse filtro mudar.

**Cobertura:** `S566`.

## 14. Emenda de 28/12/2026 — a chave de um servidor só muda com a pessoa confirmando

**Achado (uso real, 28/12/2026).** O `ssh` recusou uma conexão porque a chave do servidor não era a guardada
(`REMOTE HOST IDENTIFICATION HAS CHANGED`). O agente rodou `ssh-keygen -R` e `ssh-keyscan … >> known_hosts`, e a chave nova
passou a valer sem ninguém ser perguntado. Ela era legítima: o sistema do servidor tinha sido refeito. Num ataque, o agente teria
gravado a chave de quem estava no meio do caminho, mandado a ele os comandos seguintes e acreditado nas respostas.

**Decisão.** Mudar ou dispensar a conferência da chave de um servidor pede confirmação em **todos** os modos, pelo mesmo caminho
do apagar dado (§7). O agente não tem como saber se a troca é legítima; a pessoa pode saber, ou conferir no próprio servidor.

* `exec_command` e `ssh_exec` perguntam quando o comando cita o arquivo de chaves e não é só leitura, tira uma chave
  (`ssh-keygen -R`), apaga a pasta `.ssh` ou usa uma opção que dispensa a conferência (`StrictHostKeyChecking=no`,
  `UserKnownHostsFile`, `GlobalKnownHostsFile`, `HostKeyAlias`, `KnownHostsCommand`).
* `write` e `edit` perguntam quando o destino é o arquivo de chaves.
* O pedido diz o que muda, mostra o comando e avisa do risco. O cartão do painel mostra a ação junto do comando.
* A recusa por chave trocada volta ao agente como fato: nada rodou, qual chave foi apresentada e de quem é a decisão.

**O que não muda.** O primeiro contato com um servidor continua aceito (`accept-new`), e uma chave trocada continua recusada.

**Limites declarados.** O portão lê o texto da chamada. Não alcança um script já gravado que faça a troca, nem um nome de arquivo
montado em pedaços.

**Cobertura:** `S598`.
