# ADR-057 — Quando falta algo que só o usuário pode dar, o objetivo para e pergunta

Data: 14/12/2026. Status: **aceita** (14/12/2026). A operadora escolheu D1-a, D2-a e D3-a, como recomendado, e D4-b
(lembrar uma vez) no lugar de D4-a, com o lembrete na metade da janela de espera.

Relacionadas: ADR-015 e ADR-029 (juiz `suficiencia_do_pedido`, pedido guardado), ADR-014 (motor padrão de juízes),
ADR-019 (cofre de segredos), ADR-027 (só para por travamento), ADR-032 (resposta escrita para o usuário),
ADR-047 (recusa de argumento), S466 (resposta que não responde ao esclarecimento), `trySupplementActiveGoal`
(complemento durante a execução), `docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md`,
`docs/ARCHITECTURE/NUNCA_ADIVINHAR.md`, `docs/ARCHITECTURE/INFORMACAO_COMPLETA_PARA_DECIDIR.md`.

## Fase 1 — Compreensão

### O caso real (VPS de produção, glm-5.3, 14/12/2026, 18:10 → 19:02)

Pedido pelo Telegram: "consegue ver quais músicas já tem em: Navidrome http://… navidrome/navidrome". Goal
`goal_1797282630307_1ecih`: 14 ciclos, 3 replanejamentos, 18 tentativas, 51 min, cerca de 85 chamadas de modelo. Foi o
que consumiu quase toda a cota de sessão do Ollama Cloud naquele dia. Trechos do `newclaw-audit.log`:

| Hora | Evento (log) |
|---|---|
| 18:10:30 | `GOAL-LIFECYCLE state=created` |
| 18:11:35 | Replano por complemento do usuário ("E quais estão faltando") — legítimo |
| 18:25:10 | `conclusao_do_objetivo` reprova: "a credencial navidrome/navidrome foi rejeitada em todos os métodos (Subsonic código 40, /auth/login nativo, interface web, SSH) … comparativo entregue com a comparação central pendente ('⏳ Bloqueado — aguardando credencial')" |
| 18:25:12 | `[REPLAN-DECISION] root_cause=goal_incomplete selected_strategy=new_strategy` |
| 18:41:14 | O mesmo juiz reprova de novo: "a credencial … foi rejeitada definitivamente (HTTP 401 / código 40)" |
| 18:41:16 | `[REPLAN-DECISION] root_cause=goal_incomplete selected_strategy=new_strategy` |
| 19:02:06 | `GoalAudit success=true`, foco do último plano: "tentativa decisiva de credencial real (resgate na memória de setup + 2 variantes documentadas com teto anti-lockout)" |

No meio disso, o juiz `saida_contra_evidencia` recusou 4 respostas que afirmavam coisas não executadas. Cada uma dessas
chamadas gastou de 20 a 48 mil tokens de raciocínio, e cada replanejamento de 17 a 52 mil.

### Causa raiz

1. **A evidência existia e o estado certo, não.** O juiz `conclusao_do_objetivo` escreveu, nas duas vezes, que o que
   faltava era a credencial (e a própria etapa do agente escreveu "aguardando credencial"). Mas a saída do juiz só tem
   `motivo` e `sugestoes`, em prosa. O consumidor (`GoalExecutionLoop.runValidationNotAchievedPhase`) tem um caminho
   só: blocker `goal_incomplete` e replanejamento. Nada no contrato diz "o que falta só o usuário pode dar".
2. **O replanejador não tem a opção "perguntar".** O `GoalPlanner.replan` sempre devolve passos. O rótulo
   `selected_strategy=new_strategy` é só log: o replano acontece de qualquer jeito. Sem saída para perguntar, o modelo
   fez o que dava, que foi tentar adivinhar a senha ("2 variantes documentadas").
3. **Perguntar antes não resolveria.** O juiz `suficiencia_do_pedido` (ADR-015) roda antes de qualquer ferramenta. A
   senha estava no pedido. Só a execução mostrou que ela estava errada. A pergunta tem de nascer no meio do objetivo.

### O que já existe e serve

| Peça | Onde | Serve para |
|---|---|---|
| Campos extras de juiz | `contratoDeValidacao.camposExtras`, usado por `suficiencia_do_pedido` (`pergunta_ao_usuario`) | o juiz devolver um campo estruturado a mais na mesma chamada |
| Pedido guardado | `GoalOrchestrator.pendingClarifications` + `guardarEsclarecimento` | guardar a pergunta e juntar a resposta ao pedido (`[ESCLARECIMENTO — o assistente perguntou…]`) |
| "Responde ao esclarecimento?" | `GoalExtractor.classify` → `respondeAoEsclarecimento` (S466) | resposta fora do assunto vira pedido novo |
| Complemento | `trySupplementActiveGoal` + `addSupplement` + blocker `user_supplement` | levar a informação nova a um goal que já tem histórico |
| Status `blocked` | `GoalStatus` ("aguardando replan ou auth") | goal parado esperando alguém |
| Entrega do que ficou pronto | `entregarProntosAntesDaFalha` | não perder o que já foi feito |
| Prazo de goal parado | `GoalStore.expireStale` (TTL, ADR-027) | pergunta nunca respondida não fica para sempre |

`BlockerKind` já tem `context_insufficient` ("informação insuficiente para prosseguir"). Ele é o estado certo para o
blocker e não precisa de tipo novo. `AwaitingUserInput`, sugerido por fora, duplicaria `blocked` com pergunta.

## Fase 2 — Questionário (Responsabilidade antes do Mecanismo)

```text
PERGUNTA:     O que falta para concluir o objetivo depende de algo que só o usuário pode dar, de modo que novas
              tentativas do assistente não mudam o resultado?
RESPONSÁVEL:  O juiz conclusao_do_objetivo. Ele já responde "foi concluído? o que falta?" — esta é a mesma pergunta,
              decomposta ("o que falta, e de quem depende?"). Na mesma chamada, sem chamada nova.
EVIDÊNCIA:    Os resultados das ferramentas (o 401, o código 40), o pedido e os artefatos — o juiz já os recebe
              (entradas 'resultados', 'pedido', 'artefatos'). Foi com eles que ele escreveu "credencial rejeitada".
AUTORIDADE:   Sim. É decisão semântica sobre evidência que ele tem; o motor padrão (ADR-014) já é a autoridade de
              "concluído ou não". Nenhum regex lê o texto do erro.
ESTADO:       Dois campos no veredito: o que falta (texto) e a pergunta ao usuário (no idioma dele). Presença dos dois
              com estado reprovado = objetivo parado à espera do usuário; blocker context_insufficient.
CONSUMIDOR:   GoalExecutionLoop: ver os campos → não replaneja, entrega o que ficou pronto, devolve a pergunta.
              GoalOrchestrator: guarda a pergunta e, na resposta, retoma. O consumidor só testa presença de campo
              (determinismo valida); quem interpretou foi o juiz (LLM interpreta).
MECANISMO:    LLM no juiz que já existe + teste de presença de campo no consumidor. Regra de custo: substitui um
              replanejamento (17–52 mil tokens) por zero chamadas novas.
```

### Riscos (motivos para não fazer)

- **Falso positivo: o juiz manda perguntar quando o agente resolveria sozinho** (ex.: a URL estava errada e havia outra
  no cofre). Mitigação: a instrução do campo diz "só quando nenhuma ferramenta, memória ou cofre resolve e uma nova
  tentativa não muda o resultado". O custo do erro é uma pergunta a mais, não 50 minutos de cota.
- **Pergunta sensível.** Pedir senha pelo chat. O cofre (ADR-019) já mascara "rótulo + valor" e `/segredo`. A
  instrução do campo pede que a pergunta não repita a senha recusada.
- **Resposta que não responde.** Coberto pelo `respondeAoEsclarecimento` (S466): vira pedido novo.
- **Dois lugares decidindo "perguntar".** Não: antes do goal decide `suficiencia_do_pedido`; durante, decide
  `conclusao_do_objetivo`. Perguntas diferentes (dado ausente no pedido × dado que a execução mostrou faltar).

## Fase 3 — Alternativas

| | Alternativa | Por que não (ou sim) |
|---|---|---|
| A | Regex sobre o erro (401, "unauthorized", "código 40") | Proibido: interpreta significado por texto. E 401 nem sempre é "falta do usuário" (token vencido renovável). |
| B | Opção "perguntar" no `GoalPlanner.replan` | Só decide depois de pagar o replano (17–52 mil tokens) e mistura "como fazer" com "o que é o estado". |
| C | Juiz novo "falta do usuário?" | Viola "um padrão de juiz só" e a regra de custo: mais uma chamada para a mesma evidência. |
| D | Pergunta no `AgentLoop` da etapa | A etapa já escreveu "aguardando credencial"; o problema é o consumidor, não quem percebe. |
| **E** | **Dois campos extras em `conclusao_do_objetivo` + consumidor para e pergunta** | **Recomendada.** Mesma chamada, mesmo motor, estados que já existem. |

Pesquisa (14/12/2026): LangGraph `interrupt()` grava o estado e espera; `Command(resume=…)` continua do ponto
([docs](https://docs.langchain.com/oss/python/langgraph/interrupts)). OpenAI Agents SDK pausa a execução e retoma do
mesmo `RunState` ([docs](https://openai.github.io/openai-agents-python/human_in_the_loop)). Os dois fazem isso para
aprovação de ferramenta. Nenhuma das fontes trata credencial recusada especificamente. O padrão comum é **pausar com o
estado guardado e retomar do mesmo ponto**, não recomeçar.

## Fase 4 — Proposta (E)

1. `descritorConclusaoDoObjetivo` ganha dois `camposExtras`:
   - `falta_do_usuario`: se reprovado e o que falta só o usuário pode dar (senha ou credencial recusada ou ausente,
     autorização de acesso, uma escolha pessoal, um dado que nenhuma ferramenta, memória ou cofre tem) e uma nova
     tentativa do assistente não mudaria isso: o que falta, em uma frase. Vazio nos outros casos.
   - `pergunta_ao_usuario`: a pergunta curta, no idioma indicado, que pede exatamente isso.
   - O adaptador devolve `faltaDoUsuario` e `perguntaAoUsuario` em `DecisaoDeConclusao`.
2. `runValidationNotAchievedPhase`: com `faltaDoUsuario`, antes do replano e do replano bônus, entrega o que ficou
   pronto e encerra a passagem com a pergunta como saída. Blocker `context_insufficient` com `userSummary`. Log
   `[FALTA-DO-USUARIO]`. O replano não acontece.
3. A espera e a retomada: ver D1.

Não muda: `suficiencia_do_pedido`, `GoalPlanner`, `saida_contra_evidencia`.

## Fase 5 — Validação planejada

- Teste de regressão novo: juiz reprova com `falta_do_usuario` → `replan` chamado 0 vezes, uma pergunta devolvida,
  goal parado. O mesmo teste reprova o código atual (hoje o replano é chamado). Outro teste: a resposta retoma o goal.
- `npm run test:regression -- --afetados` e `npx tsc --noEmit`.
- Etapa 4 (instância isolada, modelo real): **só com OK da operadora**. Estimativa: 1 pedido com senha errada a um
  serviço local (≈ 6–10 chamadas até a pergunta; ≈ 8–15 depois da resposta).

## Decisões para a operadora

- **D1 — onde o objetivo espera.**
  - **D1-a (recomendada):** o goal fica `blocked` com a pergunta gravada nele (coluna nova `pergunta_pendente`). A
    resposta passa pelo `respondeAoEsclarecimento`. Se responder, vira complemento do **mesmo** goal, que retoma com o
    histórico (sabe que a URL e a API funcionam). Sobrevive a reinício.
  - **D1-b:** o goal termina e o pedido vai para `pendingClarifications` (pedido + pergunta + o que faltou). A resposta
    cria um goal novo. Mais simples, mas fica só na memória do processo e refaz o trabalho.
- **D2 — o que conta como "só o usuário pode dar".** D2-a (recomendada): credencial, autorização de acesso, escolha
  pessoal e dado que nenhuma ferramenta obtém. D2-b: só credencial e senha.
- **D3 — entregar o que ficou pronto junto com a pergunta.** D3-a (recomendada): sim, pelo `entregarProntosAntesDaFalha`.
  D3-b: só a pergunta.
- **D4 — pergunta sem resposta.** D4-a (recomendada): o prazo de goal parado que já existe (`expireStale`) encerra.
  D4-b: lembrar o usuário uma vez.

## Implementação (14/12/2026)

- `validation/tipos/demaisTipos.ts`: `conclusao_do_objetivo` ganhou `falta_do_usuario` e `pergunta_ao_usuario`; o
  adaptador devolve `faltaDoUsuario`/`perguntaAoUsuario` só quando reprovado e com o que falta. Sem a pergunta escrita, o
  próprio "o que falta" vira a pergunta (mesma regra do juiz de suficiência: o Core não redige).
- `loop/GoalExecutionLoop.ts`: `validateGoalCompletion` repassa os campos; `runValidationNotAchievedPhase` desvia para
  `pararEPerguntar` antes do envio de arquivos do workspace, do replano e do replano bônus. A parada entrega o que ficou
  pronto (`entregarProntosAntesDaFalha`, D3), grava `context_insufficient` e `perguntaPendente`, põe o goal em `blocked` e
  devolve a pergunta. `retomarComResposta` replaneja uma vez com a pergunta e a resposta (bloqueio `user_supplement`, sem
  gastar orçamento de replano) e segue o laço no mesmo goal.
- Lembrete (D4-b): um `setTimeout` por goal, na metade da janela de espera (`LIMITE_DO_OBJETIVO_MIN` / 2), que reenvia a
  mesma pergunta pelo `avisarUsuario` que já leva o relato de progresso. Não sai se o goal já saiu da espera ou se a pergunta
  mudou. Vai como entrega (mensagem e histórico da conversa), não como relato: o callback ganhou o tipo
  `'progresso' | 'entrega'`, como o do AgentLoop. Limite conhecido: um reinício perde o lembrete, não a espera.
- Limites aceitos (revisão de código): uma recusa ("deixa pra lá") também responde à pergunta e retoma o goal com um
  replano — o planejador lê a resposta, e `/cancelar` encerra; enquanto um goal está parado, toda mensagem da sessão paga
  a classificação sem atalhos, como qualquer esclarecimento pendente.
- `loop/GoalStore.ts` e `shared/domainTypes.ts`: coluna `pergunta_pendente` (migração por `ALTER TABLE`, como as outras),
  limpa ao entrar em estado terminal e na expiração.
- `loop/GoalOrchestrator.ts`: o goal parado conta como esclarecimento pendente (mesma junção, mesmo veredito
  `respondeAoEsclarecimento` do S466). Se a mensagem responder (ou não houver veredito), `retomarGoalComResposta` retoma o
  mesmo goal, com a modalidade do pedido original (ADR-048). Se não responder, segue como pedido novo, e o goal parado é
  abandonado quando um goal novo nasce, como já acontecia. `trySupplementActiveGoal` não captura mensagem para o goal parado.
  Goal que parou para perguntar não é registrado como concluído e devolve só a pergunta, sem resultado final.
- `shared/contratoDoTurno.ts`: estado público novo `aguardando_resposta` (aditivo; documentado em
  `docs/CONTRATO_DO_TURNO.md`). Nenhum cliente lia o enum além do núcleo.
- Teste `S524`: no código anterior, o mesmo caso dava 3 replanejamentos (`goal_incomplete` ×3), 4 chamadas ao juiz e goal
  `failed`; agora, 0 replanejamentos, 1 chamada ao juiz e 1 pergunta.

## Etapa 4 — instância isolada com modelo real (15/12/2026)

Qwen4 35B-A3B local (llama-server direto, porta 8080, sem nuvem e sem fechar o Ollama da produção); instância própria
(porta, `data`, workspace separados), modo SAFE, `LIMITE_DO_OBJETIVO_MIN=10`; um Navidrome falso local (API Subsonic) que
responde `status=failed`, código 40, a qualquer senha que não seja a certa. As aprovações do modo SAFE foram dadas pelo
endpoint do painel (`/api/chat/auth-decision`), só para chamadas ao servidor falso.

- Pedido com a senha errada: o cofre guardou a senha (`<SEGREDO:senha_1>`); 3 chamadas ao servidor, todas com código 40.
  O juiz `conclusao_do_objetivo` reprovou ("todas as chamadas … falharam com erro 40") e preencheu `falta_do_usuario`
  ("credenciais válidas para a API Subsonic…"). O goal foi a `blocked` com `context_insufficient` e `pergunta_pendente`,
  **sem replanejar**, e o usuário recebeu a pergunta escrita pelo juiz, em pt-BR, sem repetir a senha. O painel mostrou
  `aguardando_resposta`. 11 chamadas ao modelo até a pergunta (contra 14 ciclos e ~85 chamadas no caso real).
- Lembrete: saiu uma vez, exatamente na metade da janela (5 min depois), e entrou no histórico da conversa.
- Resposta "Desculpa, errei a senha. A certa é certa456, mesmo usuário teste.": o veredito "responde ao esclarecimento"
  retomou o **mesmo** goal, com um replano `user_supplement` que leva a pergunta e a resposta. Depois disso, um replano
  normal por erro real de ferramenta (script PowerShell com sintaxe errada) e o goal terminou `completed` com as 3 músicas;
  `pergunta_pendente` limpa. 10 chamadas ao modelo depois da resposta.
- Corrigido com o resultado: o log `[GOAL-LIFECYCLE] state=replanning` saía antes do desvio e dizia "replanejando" num goal
  que parou; agora só sai quando há replano.
- **Achado e corrigido (decisão da operadora: neste PR):** a senha da resposta (`certa456`) **não** foi para o cofre — o
  cofre reconheceu "senha: X" na primeira mensagem, mas não "errei a senha. A certa é X". Ela ficou em texto no histórico da
  conversa e no log. O fluxo desta ADR convida exatamente essa resposta curta a uma pergunta por senha. Duas causas em
  `shared/segredos.ts`, que continua determinístico (perguntar ao modelo se é senha já seria o vazamento — ADR-019): o ponto
  logo depois do rótulo encerrava o `VALOR_ROTULADO`; e, com a senha acabada de pedir, só a resposta inteira contava. Agora a
  pontuação depois do rótulo não o encerra, e, depois do pedido, o valor com cara de senha que vem após verbo ou sinal
  ("a certa é X", "nova: X") vai ao cofre. Sinal colado (`:4533`, `?size=500`) e valor sem cara de senha ("o usuário é
  teste") continuam fora. `S524-6` reprova o código anterior (4 casos) e passa agora; S395/S441/S458/S459/S460/S497 verdes.

## Achados ao lado (não entram nesta ADR)

- `GoalEvaluator` classifica `unauthorized|forbidden|403` por regex como `missing_permission` → `needs_auth`. Isso pede
  aprovação de ação perigosa, que é a pergunta errada para uma credencial recusada.
- Ao fim do caso, o `SkillLearner` aprendeu e **ativou** a skill "acessar-navidrome-listar-musicas" a partir de uma
  trajetória que não listou as músicas.
- O último ciclo foi aprovado (`success=true`) entregando um "veredito final" sem a lista pedida.

## Emenda de 24/12/2026 — retomar o objetivo que venceu à espera

Status: **aceita** (24/12/2026) e implementada (25/12/2026, `S567`), validada com modelo real. A operadora escolheu a opção (a) nas seis decisões, D5 a D10. Revê a D4: o prazo continua encerrando a espera, mas o trabalho feito deixa de se perder.

Relacionadas: ADR-005 (§8, §9 e §11), ADR-027, ADR-050, ADR-060 (B2), ADR-061.

### O que acontecia (medido em banco em memória, com o orquestrador, o laço e o planejador reais)

Objetivo de três etapas: consultar, registrar e publicar. As duas primeiras ficam prontas e a terceira espera aprovação, em modo SAFE.
O modelo é falso e devolve sempre o mesmo plano.

| Caso | Resultado |
|---|---|
| 40 minutos depois, "pode continuar de onde parou" | Nasce outro objetivo. Consultar e registrar rodam de novo. O pedido de plano não traz o pedido original, o resultado da consulta nem o registro já criado |
| O objetivo esperava uma resposta, que chega 40 minutos depois | O mesmo. A pergunta foi apagada do objetivo, e o planejador recebe só "no mural da biblioteca" |
| Aprovado aos 29 minutos, a ação passa dos 30 e chega mensagem de qualquer conversa | O objetivo é encerrado com a ação rodando. Ela termina, mas o objetivo não registra nada, e a pessoa lê "Autorização processada." |
| Aprovado, e o processo cai no meio da ação | O objetivo não registra que a ação começou |
| O processo reinicia enquanto o objetivo espera | O objetivo é encerrado na partida, mesmo dentro do prazo |

- O modelo falso prova que o planejador não recebe o que já foi feito. Não prova que um modelo real sempre refaria tudo: na conversa
  real, ele também vê as mensagens recentes.
- O último caso corrige a D1-a, que dizia que a espera "sobrevive a reinício". A partida encerra todo objetivo aberto (issue 045).
- O terceiro e o quarto são os perigosos: a etapa aparece como "não feita" e pode ter sido feita. Uma retomada ingênua a repetiria.

**Frequência.** Na instalação Windows, de 25/10 a 29/11/2026, 2 de 43 objetivos venceram, os dois com etapa pronta e etapa por fazer. A
amostra é pequena, e a VPS não foi medida.

### Questionário

```text
PERGUNTA:     A mensagem pede para continuar o objetivo que parou de esperar?
RESPONSÁVEL:  O classificador (GoalExtractor), que já responde "isto responde ao esclarecimento?".
EVIDÊNCIA:    A mensagem inteira; o pedido original, o que ficou pronto, o que faltava, a pergunta feita e há quanto tempo parou.
AUTORIDADE:   LLM para o significado. Se o objetivo PODE ser retomado é fato gravado, e o modelo não decide isso.
ESTADO:       A hora em que a espera venceu, gravada só por quem a encerra por silêncio.
CONSUMIDOR:   GoalOrchestrator: retoma o mesmo objetivo ou segue com a mensagem como pedido novo.
```

### Alternativas

| | O quê | A favor | Contra |
|---|---|---|---|
| **A** | **Reabrir o mesmo objetivo, com o plano e as tentativas gravados** | Etapa concluída não roda de novo por construção; estende o caminho da ADR-057 | Precisa de uma saída controlada do estado encerrado |
| B | O objetivo novo recebe um relato do antigo (ADR-060, B2) | Serve também para objetivos concluídos ou com falha | Quem decide o que refazer é o modelo: não há garantia |
| C | O objetivo não vence; só a aprovação vence | Não há o que reabrir | Contraria a decisão de que os dois vencem juntos; o objetivo fica aberto e disputa cada mensagem |

**Fora do projeto (24/12/2026, resumos de busca; as páginas não foram lidas inteiras).** O
[LangGraph](https://docs.langchain.com/oss/python/langgraph/interrupts) guarda o estado e, na retomada, roda de novo o nó interrompido
desde o começo; por isso o que vem antes da pausa precisa poder ser repetido. O
[OpenAI Agents SDK](https://openai.github.io/openai-agents-python/human_in_the_loop/) grava a execução pausada e continua dela. Não
encontrei um padrão publicado para a aprovação que vence e precisa ser pedida de novo.

### Decisões para a operadora

- **D5 — como retomar.** (a, recomendada) reabrir o mesmo objetivo; (b) objetivo novo com relato do antigo; (c) o objetivo não vence.
- **D6 — quais podem ser retomados.** (a, recomendada) os que venceram por silêncio e os que esperavam a pessoa quando o processo
  reiniciou; (b) só os que venceram por silêncio. Nos dois casos ficam fora o cancelado, o recusado, o substituído por outro pedido, o
  que falhou e o que estava executando na queda, que a ADR-050 já retoma.
- **D7 — por quanto tempo.** (a, recomendada) 7 dias de uso, a mesma regra e a mesma configuração dos resultados (ADR-061); (b) 24 horas;
  (c) sem prazo.
- **D8 — avisar que venceu.** (a, recomendada) um aviso, uma vez, na hora em que vence, dizendo que basta pedir para continuar;
  (b) só contar quando a pessoa voltar; (c) não avisar.
- **D9 — separar o prazo da aprovação do prazo do objetivo.** (a, recomendada) não: um prazo só, porque vencer deixa de custar o
  trabalho; (b) sim, duas configurações.
- **D10 — quem reconhece o pedido de continuar.** (a, recomendada) o classificador, na chamada que ele já faz; (b) um botão "Continuar" no
  aviso, além do classificador.

### Como fica

1. **Marca.** `expireStale` grava a hora do vencimento quando o objetivo esperava aprovação ou resposta, e a pergunta deixa de ser
   apagada. A partida faz o mesmo com quem esperava. `setStatus` e `update` nunca gravam a marca, então cancelar, recusar ou substituir
   continua definitivo.
2. **Reconhecimento.** Havendo objetivo retomável na conversa (só o mais recente), o classificador recebe os fatos dele e devolve um campo
   a mais: `continuar`, `continuar_com_mudanca` ou `nao`. Sem veredito vale `nao`: um objetivo parado nunca captura mensagem na dúvida.
3. **Retomada.**
   - `continuar`, quando esperava aprovação: o laço segue com o plano gravado, sem planejador. A etapa que falta faz um pedido novo.
   - `continuar_com_mudanca`, ou a resposta à pergunta: `retomarComResposta`, que replaneja no mesmo objetivo.
   - `continuar` sem responder à pergunta: a pergunta é feita de novo.
4. **Ação aprovada.** Quando a pessoa aprova, o objetivo registra que a ação começou e deixa de contar como parado, então não vence com ela
   rodando. Se o resultado não chegou, a etapa recebe o fato: "começou às …, sem resultado; confira antes de repetir". O pedido de
   aprovação novo traz o mesmo aviso. Num modo que não pede aprovação, a etapa de ferramenta pergunta à pessoa antes de repetir.
5. **Valor sigiloso.** Se a etapa por fazer traz a marca de valor não guardado, o objetivo pergunta o valor antes de rodar.
6. **Resultado vencido.** É informado como vencido (ADR-061), e a etapa recebe há quanto tempo o objetivo parou.

**Riscos e limites.**

- Enquanto houver objetivo retomável, a mensagem que hoje usa um atalho passa a gastar uma chamada do classificador.
- No caminho com replano, o planejador pode repetir uma etapa pronta, como já pode hoje na ADR-057. A garantia vale para o plano gravado.
- O aviso da D8 usa um temporizador do processo: um reinício o perde, mas não perde a retomada.
- O estado do mundo pode ter mudado durante a pausa. O agente recebe o tempo parado como fato e decide o que conferir.

**Validação.** `S567`: reprova o código anterior em cada caso da tabela e prova que cancelado, recusado e substituído não
voltam, que a aprovação antiga não vale e que uma mensagem sobre outro assunto segue como nova.

Rodada com modelo local (Qwen4-35B-A3B, app real em instância isolada, 25/12/2026):

- **Classificador.** A primeira medida acertou só 8 de 18 pedidos de continuar sem mudança: a regra escrita para quem esperava uma
  *resposta* também era lida por quem esperava *aprovação*, e "pode continuar" virava mudança, com replano. A regra passou a sair do
  que o objetivo esperava, que o programa sabe. Depois: 72 de 72 nas mesmas frases e 57 de 57 em frases que não guiaram o ajuste,
  nenhuma retomada indevida.
- **Fluxo.** Vencimento, "sim" atrasado, mudança, reinício e queda no meio da ação terminaram certos, com uma publicação só e sempre
  com aprovação nova. A queda mostrou que o pedido feito de dentro da etapa do agente não avisava que a ação podia já ter
  acontecido; o aviso passou para o ponto por onde todo pedido passa (`handleNeedsAuthOutcome`).
- **Encontro com a ADR-005 §13 e a ADR-028 (27/12/2026).** A ação interrompida entra no recibo do objetivo, e o aviso sobre ela
  oculta credenciais, como o resto do pedido. "Vai haver pedido de aprovação?" é perguntado com os argumentos já resolvidos, os mesmos
  que o portão julga. E uma etapa com pedido aberto espera a pessoa em qualquer modo: no DEVELOPER, a que apagaria dado do usuário era
  dada como feita sem rodar.
- **Senha que chega depois do vencimento (28/12/2026, S594).** A tarefa pedia uma senha, a espera vencia e a resposta seguia em claro:
  a fala do assistente só conta para o cofre (ADR-019) por 30 minutos. Agora o cofre também lê a pergunta que a tarefa deixou em
  aberto. Como ela pode ter dias, o valor com cara de senha não é guardado calado: o NewClaw pergunta antes, como no S586.
- **Fora desta emenda.** Numa das rodadas, o juiz final respondeu fora do formato, o objetivo replanejou e pediu de novo a aprovação
  de uma ação que já tinha dado certo. Nada rodou sem aprovação, mas quem aprovasse publicaria duas vezes. Vale para qualquer objetivo.
