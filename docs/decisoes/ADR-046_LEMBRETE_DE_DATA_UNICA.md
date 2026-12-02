# ADR-046 — Lembrete de data única e tipo dos argumentos conferido

Data: 30/11/2026. Status: **aceita** (30/11/2026). A operadora escolheu a validação de tipo (Decisão 0) e decidiu D1–D5
como recomendado (D1-a, D2-a, D3-a, D4-a, D5-a).

Relacionadas: `docs/ARCHITECTURE/NUNCA_ADIVINHAR.md`, `docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md`,
`docs/ARCHITECTURE/REUTILIZACAO_ANTES_DA_CRIACAO.md`, ADR-015 (suficiência do pedido), ADR-028 (recibo do que ficou
gravado), ADR-029 (pedido pela conversa), ADR-041 (agendador), `S289`/`S493` (validação do esquema), `S461`, `S489`.

## Fase 1 — Compreensão

### O caso real (produção VPS, 30/11/2026, 14:25 → 14:39)

A operadora pediu pelo Telegram: "Me lembra de pagar o mercado pago dia 03/12/2026". Depois de 14 minutos, dois avisos
de progresso e dez tentativas, a resposta foi "Não consegui completar", com o erro `Too few parameter values were
provided` e trechos de memória sem relação com o pedido. Nenhum agendamento foi criado (`scheduled_tasks` vazia).

As tentativas gravadas no goal:

1. `schedule` com `title`, `date` e `description`: recusada pela checagem de campo desconhecido (S493). Correto.
2. `schedule` com `time: "2026-12-03 09:00:00"`: recusada, formato de horário não aceito.
3. `schedule` com `time: "0 9 3 12 *"` e `params: {"message": "…"}` (objeto): `Too few parameter values were provided`.
   O mesmo erro se repetiu nas tentativas seguintes.
4. Entre elas, `memory_search` e `exec_command` lendo o código-fonte do agente atrás da causa do erro. O planejador
   chegou a escrever uma explicação inventada ("7 placeholders vs 6 valores").

### Achado 1 — o tipo do argumento não era conferido (causa da falha)

O esquema do `schedule` declara `params` como texto (`type: 'string'`, "Parâmetros extras em JSON"). O modelo mandou um
objeto. O `ScheduleTool` repassou o objeto a `SchedulerService.createTask`, e o `.run()` do better-sqlite3 lê objeto
como **parâmetros nomeados**: sobraram cinco valores posicionais para seis `?`, e a gravação caiu com a mensagem
`Too few parameter values were provided`. A reprodução está no `S506`.

`validateToolArgs` (`src/core/ToolRegistry.ts`), que roda nos três despachos (ProactiveRecovery, atalho do AgentLoop e
ação aprovada do WorkflowEngine), conferia o nome do campo, o obrigatório e o enum, mas não o tipo. A mensagem do erro não
dizia o que estava errado, e o replanejamento foi procurar a causa no código.

Levantamento nos goals das duas produções (30/11/2026): só três campos já chegaram com tipo diferente do declarado
(`schedule.params` como objeto, `schedule.task_id` como texto, `read.path` como lista). Os demais tipos não-texto
(`exec_command.timeout`, `memory_search.limit`, `edit.append` etc.) batem com o esquema.

### Achado 2 — o agendador não tem lembrete de uma vez só

O `schedule` aceita só lista de horários diários ou cron de cinco campos. "Dia 03/12/2026" só cabe como `0 9 3 12 *`, que
dispara **todo 3 de dezembro**, para sempre: o cron não guarda o ano. Mesmo sem o Achado 1, o lembrete teria nascido
anual, e o recibo diria `cron "0 9 3 12 *" (próximo: 03/12/2026 09:00)`, sem avisar que se repete.

Na tentativa 2, o modelo mandou espontaneamente `time: "2026-12-03 09:00:00"`. É o formato que o Hermes aceita para
disparo único (ver Fase 3).

### Achado 3 — "Mercado Pago" virou "conta de mercado"

O objetivo do goal ficou "Criar um lembrete para o usuário pagar o mercado (conta de mercado) em 03/12/2026", e o rótulo
planejado, "Pagar conta do mercado". Mercado Pago é uma empresa; o pedido não fala de supermercado.

Quem escreveu isso **não foi o juiz de suficiência**: o veredito dele devolveu o pedido igual (`[PEDIDO-COMPLETO]
cru=… completo=…` idênticos), como a instrução manda para pedido que se entende sozinho. O texto veio do `objective` do
`GoalExtractor`, que o esquema dele descreve só como "descrição se for goal", sem pedir que nomes e termos fiquem como o
usuário escreveu. Como o juiz copiou, vale a regra do `S461` (a cópia igual do juiz não apaga o objetivo do classificador),
e a paráfrase do classificador virou o objetivo.

### Achado 4 — o horário foi adivinhado

O pedido não diz a hora. O planejador escolheu 09:00 ("sem horário especificado, usar 09:00 da manhã"). O juiz de
suficiência não listou a hora como dado faltante.

### Achado 5 — senha em texto puro nos goals (fora do escopo, registrado)

O levantamento do Achado 1 encontrou, na VPS, uma senha gravada em texto puro nos argumentos de um `ssh_exec` dentro de
`goals.attempts`. A máscara de 04/11/2026 não cobre esse campo. Fica para uma correção própria.

## Fase 2 — Crítica da hipótese

- **Validar tipo pode recusar chamadas que hoje funcionam.** O levantamento mostra que só os três campos acima chegam com
  tipo errado, e os três falhavam ou eram ignorados. `null` num campo opcional conta como ausente, e tipo fora dos seis
  do JSON Schema não é julgado (ex.: `type: 'document'`).
- **Converter em vez de recusar** (ex.: objeto → `JSON.stringify`) adivinharia a intenção do modelo campo a campo. A
  recusa com o tipo esperado e o recebido funciona como a de campo desconhecido, que o modelo corrigiu na tentativa
  seguinte (tentativa 1 → 2 deste caso).
- **Lembrete único numa coluna nova** exigiria migração e um segundo caminho em cada função do agendador. Reusar
  `cron_expr` com uma segunda forma ("AAAA-MM-DD HH:MM") mantém um caminho só: `proximoDisparo` devolve a data se ela é
  futura e `null` depois dela. `createTask` (recusa data passada), `startAll`/`disparoPerdido` (disparo atrasado ao
  voltar), `toggleTask` (recusa reativar o que já passou) e o timer passam a valer sem mudança. O nome da coluna fica
  menos exato, o que é registrado no tipo `ScheduledTask`.
- **Achado 3 é semântica, não forma.** Nenhuma regra determinística decide se "mercado pago" é empresa. O que cabe ao
  código é não deixar uma paráfrase substituir o texto do usuário sem necessidade.

## Fase 3 — Pesquisa de alternativas

- **OpenClaw** (cron jobs): lembrete único é o tipo de agenda `at`, com data ISO 8601 ou relativa (`20m`). Data sem fuso é
  lida como UTC. O job é apagado depois de rodar com sucesso; com `deleteAfterRun: false`, fica desativado.
- **Hermes** (cron): o mesmo campo de agenda aceita intervalo relativo, recorrência, cron de cinco campos e data ISO
  (`2026-03-01T09:00`), que dispara uma vez. O job some da lista depois de disparar.

Fontes: [OpenClaw — cron jobs](https://docs.openclaw.ai/cron), [Hermes — Cron Internals](https://hermes-agent.nousresearch.com/docs/developer-guide/cron-internals),
[Hermes — cron troubleshooting](https://hermes-agent.nousresearch.com/docs/guides/cron-troubleshooting).

Gate de extensão: nenhuma ferramenta, skill ou script novo. A validação de tipo estende `validateToolArgs`; o lembrete
único estende `parseTimeInput`, `proximoDisparo` e `describeCron` do `SchedulerService`.

## Decisões

### Decisão 0 (decidida em 30/11/2026) — `validateToolArgs` confere o tipo

O campo cujo valor não tem o tipo declarado recusa a chamada inteira, nos três despachos, com a mensagem
`Campo "params" precisa ser texto (string); veio objeto. Nada foi feito.` e a descrição do campo. `number` aceita inteiro;
`integer` recusa fração; lista de tipos aceita qualquer um deles. Cobertura: `S506`.

### D1 — Como o pedido diz a data única

- **D1-a (recomendada):** o campo `time` aceita também "AAAA-MM-DD HH:MM" (com `T` no lugar do espaço e segundos
  opcionais). É o formato do Hermes e o que o modelo tentou sozinho na tentativa 2.
- **D1-b:** um campo novo `at`, como o tipo `at` do OpenClaw. Mais explícito, mas o modelo precisa escolher entre dois
  campos de horário.

### D2 — O que acontece depois do disparo

- **D2-a (recomendada):** a tarefa é desativada e fica na lista (🔴), com `last_run`. A operadora vê que o lembrete
  disparou (ADR-028: o recibo diz o que ficou gravado). É o `deleteAfterRun: false` do OpenClaw.
- **D2-b:** a tarefa é apagada, como o padrão do OpenClaw e do Hermes. A lista fica limpa, mas some o registro de que
  disparou.

### D3 — Fuso da data sem fuso

- **D3-a (recomendada):** hora local da máquina, a mesma do cron e do recibo (`describeCron`). "03/12 às 9h" é 9h para
  quem pediu.
- **D3-b:** UTC, como o OpenClaw. Exigiria o modelo converter o horário, e a conversão falhou antes (S489, etapa 4).

### D4 — Lembrete sem horário

- **D4-a (recomendada):** o juiz de suficiência passa a tratar a hora de um lembrete ou agendamento como dado do usuário:
  sem hora no pedido, na memória ou na conversa, pergunta. Nada de 09:00 escolhido pelo planejador (Nunca Adivinhar).
- **D4-b:** o `schedule` aceita só a data e usa uma hora padrão declarada no recibo ("03/12/2026 às 9h, horário padrão").
- **D4-c:** nada muda; o planejador continua escolhendo a hora.

### D5 — O objetivo do classificador reescrevendo o pedido

- **D5-a (recomendada):** a instrução do `objective` do `GoalExtractor` passa a pedir que nomes, marcas e termos fiquem como
  o usuário escreveu, sem explicar nem trocar por outra coisa; o que ele acrescenta é só o valor resolvido pela memória
  (o caso da cidade padrão, que é o motivo do `S461`).
- **D5-b:** quando o juiz copia o pedido igual, o objetivo passa a ser o texto literal, revertendo parte do `S461`. Perde o
  valor resolvido pela memória que o classificador acrescenta.
- **D5-c:** as duas.

## Implementação

- `validateToolArgs` confere o `type` de cada campo (Decisão 0). Cobertura: `S506`, que reproduz o erro do SQLite com os
  argumentos da produção e reprova o código antigo (10 falhas).
- `SchedulerService`: `parseTimeInput` aceita a data única e a grava como "AAAA-MM-DD HH:MM"; `proximoDisparo` a devolve
  enquanto ela está no futuro; `disparar` desativa a data única depois do disparo bem-sucedido; `startAll` não arma timer
  para a data que já disparou atrasada; `describeCron` escreve "uma vez, em 03/12/2026 às 09:00 (hora local)"; criar e
  reativar recusam a data que passou, dizendo isso.
- `schedule`: descrição, formato do `time`, erro de formato e recibo falam da data única.
- Juiz de suficiência: item novo no checklist, a hora do lembrete é dado do usuário (D4).
- `GoalExtractor`: regra nova para o `objective` manter nomes e termos, com o exemplo do incidente (D5).
- Cobertura: `S507`.

### O que o teste real mudou (instância isolada, glm-5.3, 30/11/2026)

1. **Data com fuso.** O modelo mandou `"2026-12-03T10:00:00-03:00"`. Recusada, ele caiu no cron anual `0 10 3 12 *`. Com
   o fuso escrito, o instante é um fato: a data com `Z` ou `±HH:MM` passou a ser aceita e convertida para a hora local.
2. **`params` em texto solto.** `params: "Lembrete: pagar…"` foi gravado. O disparo faz `JSON.parse` e cairia sem avisar.
3. **Recibo do cron anual.** `cron "0 10 3 12 *" (próximo: 03/12/2026)` não dizia que se repete, e a resposta afirmou que
   o lembrete "seria desativado depois". Cron com dia e mês fixos agora sai com ", repete todo ano".
4. **D6 — `params` como objeto (decidida em 30/11/2026).** O modelo mandou `params` como objeto em 4 de 4 chamadas; cada
   vez custou um ciclo, e no pedido "Me avisa amanhã às 15h30…" o planejador desistiu do agendador depois do segundo erro
   e montou um `.bat` para o Agendador de Tarefas do Windows (parado pelo modo SAFE, ADR-005). O esquema passou a declarar
   `params: object`, que a ferramenta grava como JSON; texto e lista são recusados.
5. **Skill aprendida no teste.** A primeira rodada aprendeu uma skill (`aprendida_agendar_lembrete_schedule`) a partir da
   trajetória com erros ("`params` é SEMPRE texto", "ISO 8601 é rejeitado", "cron de data fixa → desativar depois"), e
   ela conduziu a rodada seguinte ao cron anual. Foi gravada na pasta de skills do repositório porque o `SKILLS_DIR` da
   instância de teste apontava para ela; as duas skills do teste foram apagadas e a instância passou a usar uma cópia.
   As produções não têm skill aprendida sobre criar lembrete (conferido em 30/11/2026).
6. **D7 — o planejador recebe o instante atual (decidida em 30/11/2026).** "Me avisa amanhã às 15h30" virou um passo
   `exec_command` com Python para descobrir a data de amanhã (parado pelo modo SAFE). O `contextualize` do
   `GoalExecutionLoop` (plano e replano) passou a começar por "Agora (relógio desta máquina): segunda-feira, 30/11/2026
   22:20 (UTC-03:00) — data 2026-11-30, hora local". A formatação com fuso, que o disparo atrasado do agendador já fazia
   numa função local, foi para `src/shared/horaLocal.ts` e é usada pelos dois.

### Achado que fica para uma ADR própria — o replanejamento desvia da ferramenta dedicada

Com o D7, "Me avisa amanhã às 15h30" resolveu a data sem comando (`2026-12-01T15:30:00-03:00`). Mas, depois de duas
recusas de argumento (campos inventados; `task_id` em texto no `create`), o replano montou um script para o Agendador de
Tarefas do Windows. Duas causas, ambas anteriores a esta ADR e válidas para todas as ferramentas:

- o `ReflectionMemory` registra a recusa de argumento (nada foi executado) como falha da ferramenta, e o replano recebe
  `[CONSTRAINT] A ferramenta 'schedule' falhou em 100% das tentativas recentes`;
- a estratégia escolhida foi uma "sequência inédita" de ferramentas (`write → exec_command → schedule`).

A operadora decidiu (30/11/2026) investigar isso numa sessão própria, fora deste PR.

### Revisão do PR

- `time: 9` (número), que o `parseTimeInput` tolera desde 18/11/2026, passa a ser recusado no despacho, com a mensagem
  pedindo texto. Declarar `type: ['string', 'number']` quebraria o Gemini, que recebe o esquema como está e aceita um tipo
  por campo. Nos goals das duas produções, `time` nunca veio número.
- `params` mandado sem `type_action` era descartado (valia a mensagem tirada do rótulo). Agora o tipo sai do rótulo e o
  `params` que veio é gravado.

## Validação

- Testes de regressão: `S506` e `S507` passam, e o `S506` reprova o código antigo com 10 falhas. `S489` e `S493` seguem
  passando, e o `tsc --noEmit` está limpo. Os afetados estão registrados no PR.
- Teste real, rodada sem skill aprendida (antes da D6): "Me lembra de pagar o mercado pago dia 03/12/2026" perguntou a
  hora em 18 s ("A que horas do dia 03/12/2026 você quer receber o lembrete de pagar o Mercado Pago?"); "às 10h" criou,
  em 124 s, `2026-12-03 10:00` — "uma vez, em 03/12/2026 às 10:00 (hora local)".
- Teste real depois da D6: "Me lembra de pagar o mercado pago dia 03/12/2026 às 10h" criou o lembrete em 103 s, com o
  `params` objeto aceito de primeira e o objetivo "lembrete para pagar o Mercado Pago em 03/12/2026 às 10h" (D5).
- Teste real depois da D7: a data de "amanhã" saiu do contexto, sem comando; o desvio da seção acima continua.
