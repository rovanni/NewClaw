# Diagnóstico — comunicação em texto durante objetivos (16/12/2026)

> **Atualização 17/12/2026:** D1 decidida — opção (b), com a intenção do pedido preservada (resumo pedido = resumo
> validado nos dois canais). Implementada no ramo `fix/resposta-unica-texto-e-audio` (teste `S529`): corrige R3 e R4.
> D2, D3 e D4 seguem pendentes; R1, R2 e R5–R10 não foram tocados.

O diagnóstico abaixo é o de 16/12, somente leitura. Nada foi alterado no código, no banco ou nas produções. Fonte: log de auditoria da VPS (19:10–22:06),
estado dos goals no SQLite (lido em modo `ro`), código em `main` (`ddc309b`, que já contém `feat/ux-excellence`:
merge `c378f92`, publicado na VPS às 19:11 e de novo às 20:26).

Três objetivos na conversa analisada:

| Goal | Pedido | Resultado |
|---|---|---|
| `goal_1797459698933_5z9lh` | "Como ficou o navdrome?" | concluído em 37 min; texto final **cortado** |
| `goal_1797462232277_k9e6y` | "Pode baixar as faixas que estão faltando!" | abandonado no reinício das 20:27 |
| `goal_1797463711867_ml9uj` | retomada do pedido acima | **ainda executando às 22:06** (100+ min, geração de plano 3) |

---

## 1. Fluxo arquitetural identificado

```text
Telegram → MessageBus.processMessage
   ├─ goal ativo na sessão? → GoalOrchestrator.trySupplementActiveGoal / complementosAntesDoGoal
   │      └─ pareceNovaSolicitacao(msg) (regex, 1118fc8) → true = NÃO é complemento → volta p/ a fila
   ├─ ConversationQueueManager (fila serial por conversa, só em memória)
   │      └─ ocupada → ACK fixo "🧠 Estou concluindo a tarefa anterior…" (MessageBus.ts:572)
   └─ processMessageCore → GoalOrchestrator → GoalExecutionLoop.runLoop   (o turno segura a fila até o goal acabar)
          ├─ iniciarRelatoDeProgresso: setInterval 5 min → avaliarRelatoDeProgresso → avisarUsuario   (texto ⏳ ✔ ▶)
          ├─ GoalPlanner (plano / replano: nova planGeneration, ids step_1..N reaproveitados)
          ├─ executeStep → addAttempt (result success|partial|failure, output cortado: 300 chars fora do agentloop)
          │      └─ agentloop: AgentLoop (+ juiz de grounding, + síntese parcial) → send_audio ADIADO (8625888)
          ├─ StepSemanticValidator → promote / downgradeLastAttemptToPartial
          ├─ validação de conclusão (ValidationEngine conclusao_do_objetivo)
          ├─ entrega adiada: send_audio (vira tentativa própria, depois da validação)
          └─ buildResult → pickBestAvailableContent → comAlteracoes ("📝 O que foi alterado") → texto final
SIGINT → AgentController.avisarDesligamento (turnos_em_andamento) → boot → avisarVoltaERetomar
       → goal antigo `abandoned`, pedido reenviado como mensagem nova "[RETOMADA APÓS REINÍCIO …]" → goal novo
```

Origem de cada mensagem de texto da conversa:

| Mensagem | Origem |
|---|---|
| `⏳ Ainda estou trabalhando… ✔ Concluído… ▶ Agora…` | `relatoDeProgresso.ts:37` (`montarRelatoDeProgresso`), chamado em `GoalExecutionLoop.ts:357` |
| `🧠 Estou concluindo a tarefa anterior…` | `MessageBus.ts:572` (texto fixo, pt-BR) |
| `⏸️ Vou desligar… / ▶️ Voltei… / ↩️ Fui reiniciado…` | `ReinicioDoProcesso` (ADR-050) |
| Texto final + `📝 O que foi alterado neste objetivo` | `GoalExecutionLoop.buildResult` → `AgentLoop.comAlteracoes` (ADR-028) |
| `💡 Aprendi o roteiro… /skill_desativar …` | `SkillLearner` (aviso de skill aprendida) |

---

## 2. Causas-raiz comprovadas

### R1 — Relato lê tentativas de planos anteriores como se fossem do plano atual (problemas B e C)

`montarRelatoDeProgresso`/`coletarConcluidosDesde` (`relatoDeProgresso.ts:46-49` e `92-95`) percorrem **todas** as
tentativas do goal e buscam a descrição por `planStepId` no plano **atual**. O replano reaproveita os ids `step_1…`, e a
tentativa guarda `planGeneration`, mas o relato não o usa.

Prova (reprodução com a função real e as tentativas reais do banco, `scratchpad/repro/repro.ts`): às 20:09 a única
tentativa bem-sucedida desde o início era `step_1` da **geração 1** (`memory_search`, 20:06:17). O plano vigente era a
geração 2, cujo `step_1` é "Abrir acesso à <vm-da-musica> pela tool dedicada ssh_exec…" e ainda estava rodando. O relato gerado é,
caractere por caractere, o que chegou no Telegram:

```text
✔ Concluído desde o último aviso: Abrir acesso à <vm-da-musica> pela tool dedicada ssh_exec (…).
▶ Agora: Abrir acesso à <vm-da-musica> pela tool dedicada ssh_exec (…).
```

O mesmo erro aparece às 19:32 ("Concluído: … mapear a pasta de música…", passo do plano novo que nunca rodou: a tentativa
era o `step_2` do plano anterior). Ele também faz `houveNovidade = true`, então o relato não é suprimido.

### R2 — "Concluído" conta resultados que o validador do passo ainda não aprovou ou já reprovou (problema C)

1. `partial` conta como concluído (decisão registrada no comentário de `relatoDeProgresso.ts:33`, teste S445). Mas o
   `StepSemanticValidator`, quando reprova, **rebaixa a tentativa para `partial`** (`downgradeLastAttemptToPartial`,
   `GoalExecutionLoop.ts:~2300`) e o passo é repetido. Às 20:21 o passo 1 foi reprovado ("o passo exigia lançar o download…
   a ferramenta …") e às 20:24 o relato disse "Concluído: Abrir acesso…" e "Agora: Abrir acesso…" de novo.
2. A tentativa é gravada como `success` **antes** do validador do passo rodar (19:32:54 gravada; validação às 19:33:33).
   O relógio do relato pode cair nessa janela.

`partial` hoje significa duas coisas diferentes: "a heurística não teve confiança" e "o validador disse que não serve".
O relato não tem como distinguir.

### R3 — O texto final de todo objetivo que responde em áudio sai cortado em 300 caracteres (problema não listado no pedido, o mais grave)

Cadeia, confirmada no banco e reproduzida com `pickBestAvailableContent` real:

1. `8625888` adiou o `send_audio` para depois da validação; ele virou uma **tentativa própria** do goal, a última.
2. `executeStep` grava a saída da tentativa cortada por `attemptOutputLimit(toolName)`: 8000 chars só para `agentloop`,
   **300 para qualquer outra ferramenta** (`GoalExecutionLoop.ts:101,121,3337`).
3. `pickBestAvailableContent` (S462, `0f18e16`, 29/10) escolhe a última tentativa legível da geração, e `send_audio` conta
   como legível ("o texto falado É a resposta").
4. Resultado: a mensagem final é o texto do áudio cortado em 300 chars — termina em "Agora, a playlist" — e logo abaixo o
   recibo de memória.

O defeito estava latente desde 29/10 (o teste S462 usa uma fala de 75 caracteres e não pode pegá-lo); `8625888` o tornou
regra para todo objetivo com resposta falada maior que 300 caracteres. **É a explicação mais direta de "o áudio está bom,
o texto não".**

### R4 — O texto do áudio não passa pelo juiz de grounding (premissa do pedido que não se sustenta)

No goal das 19:21: às 19:51:19 o agente chamou `send_audio` (1706 chars, registrado como adiado). Às 19:51:22 escreveu a
resposta em texto (1319 chars). O juiz julgou **o texto**: `REJECTED`, 2 de 16 afirmações não sustentadas (ex.:
"Além das 6 citadas, há 'mais 30' faltantes (6+30=36)"). A síntese parcial (1199 chars, 14/16) foi revalidada. O áudio
enviado às 19:58 foi o de 1706 chars, **que nenhum juiz viu**. O áudio "bom" carregava afirmações que o juiz recusou no
texto. Não dá para tratar o texto sem tocar nessa assimetria — decisão sua (D1).

### R5 — A descrição do passo tem um leitor só: o executor (problema A)

`PlanStep.description` é escrita pelo planejador **para o AgentLoop**: ferramenta a usar, sintaxe `ssh://`, aliases,
"NÃO usar '<host-antigo>'", "chamada REFORMULADA — nunca idêntica à que falhou", "(sem toolName)". O relato a mostra ao usuário,
cortada em 140 chars. `descricaoParaOUsuario` remove por regex alguns prefixos e marcadores; não tem como transformar uma
instrução técnica em frase de resultado (e regex para isso violaria "determinismo valida, LLM interpreta"). O passo de
áudio injetado por `8625888` tem a descrição fixa "Enviar resposta em áudio ao usuário", que aparece como "Agora" durante
a validação, antes de qualquer áudio.

### R6 — A fila da conversa só existe em memória (problemas E e F)

`turnos_em_andamento` (ADR-050) registra o turno em `processing_start`. Mensagem que espera na fila nunca começou, então
não está em lugar nenhum. A pergunta das 20:03 ("qual o espaço livre da vps?") recebeu o ACK, ficou na fila, e o reinício
das 20:27 (`ConversationQueueManager destroyed`) a **perdeu**: nenhum `processing_start` com o `correlationId` dela.
O aviso de desligamento citou só o pedido do download. Você repetiu a pergunta às 20:28; ela segue na fila às 22:06.

### R7 — O turno do objetivo segura a fila da conversa até o fim (problema E)

`processMessageCore` aguarda o goal inteiro; a fila é serial por conversa (decisão de arquitetura, `ARCHITECTURE.md`).
Antes de `1118fc8`, uma mensagem durante o goal virava **complemento** dele (S156). `1118fc8` acrescentou
`pareceNovaSolicitacao` (`GoalOrchestrator.ts:1140`): uma regex decide se a frase "parece nova solicitação" ("qual…",
"pode baixar…") e, se sim, manda para a fila — onde ela espera o objetivo acabar (aqui, 100+ min). Duas observações:
a decisão é semântica e foi entregue a uma regex (viola a regra 9 e `RESPONSABILIDADE_ANTES_DO_MECANISMO`); e o ACK diz
"aguarde um momento" e "tarefa anterior" quando a tarefa é a atual e o momento pode ser de horas. Conversas diferentes já
rodam em paralelo (as mensagens do Hermes pelo painel foram atendidas durante o goal).

### R8 — O relato só conhece passos do plano (problemas B e "bloqueio/falha")

Replanejamento, validação final reprovada e bloqueio não aparecem. Às 21:02 o validador concluiu "As 35 faixas ausentes
não foram baixadas: a pasta segue com 36/71"; às 21:58 de novo "o entregável não tem confirmação objetiva". O usuário viu
só "Nenhum passo novo concluído" e um "Agora" diferente. O fato existe (`goal.blockers[].userSummary` / descrição do
bloqueio) e não é usado.

### R9 — Duração (problema D): não há laço infinito; há custo alto por passo e um ambiente que falha

Tempo de modelo por componente no goal em execução (soma de `[LLM-CALL]`, até 22:03):

| Componente | Chamadas | Minutos |
|---|---|---|
| AgentLoop (passos) | 51 | 29,7 |
| Juiz de grounding (`saida_contra_evidencia`) | 8 | 23,9 |
| Juiz de qualidade da resposta | 4 | 8,2 |
| Validação de conclusão | 2 | 5,4 |
| Planejador (plano + 3 replanos) | 4 | 7,7 |

Juízes ≈ 48% do tempo de modelo (mesma ordem da medição de 17/11). Cada passo do agente levou 6 a 18 min. Por cima, o
ambiente: o nome `<host-antigo>` e depois `<vm-da-musica>` deixaram de resolver no DNS (19:25, 20:06), `ssh_exec` deu prazo esgotado
(20:25), `yt-dlp` não existe na VM do Navidrome (21:07), e o "vigia" com `sleep 45` foi cortado pelo detector de silêncio
de 30 s do `exec_command` (20:53). O objetivo replaneja corretamente diante de cada falha; não há laço nem relógio. Pela
ADR-027, a resposta não é um teto de tempo — é tornar visível o que está acontecendo (R8) e reduzir o custo por passo.

### R10 — Retomada após reinício (problema F)

Funcionou como a ADR-050 decidiu: o goal antigo virou `abandoned`, o pedido voltou com o fato da retomada, e o agente
reconstruiu o estado (memória + inventário) antes de agir. Lacunas: (1) a fila perdida (R6); (2) os fatos do goal
antigo (o que cada passo já verificou) não vão para a retomada — só complementos e arquivos prontos/entregues; (3) a
prevenção de duplicação de efeito externo (ex.: um downloader desacoplado com `nohup` na VM) depende só de o agente
conferir — não há registro do que foi disparado; (4) o texto do aviso: "Desliguei … por o sinal SIGINT (pedido para
desligar)".

### Achados ao lado

- "Como ficou o navdrome?" virou objetivo de 37 min: o extrator disse `isGoal=false`, o roteador `requiresPlanning=true`
  e a rota foi para goal (`GOAL-ROUTING-COMPARISON agree=false`).
- O recibo `📝 O que foi alterado` (ADR-028, decisão sua) listou o mesmo nó de memória 3 vezes, com nome interno e
  conteúdo cortado.
- O aviso de skill aprendida descreve o roteiro em termos técnicos (alias, `pgrep || echo`, SQLite).
- O ACK da fila é texto fixo em pt-BR (débito de idioma já registrado em `ARCHITECTURE.md`).

---

## 3. Problemas por gravidade

| # | Gravidade | Problema | Causa |
|---|---|---|---|
| 1 | **P0** | Resposta final em texto cortada em 300 chars em todo objetivo com áudio | R3 |
| 2 | **P0** | Mensagem na fila perdida no reinício | R6 |
| 3 | **P0** (decisão sua) | Texto do áudio sem juiz | R4 |
| 4 | P1 | Relato diz "concluído" sobre passo que não rodou (outra geração) | R1 |
| 5 | P1 | Relato diz "concluído" sobre passo reprovado ou ainda não validado | R2 |
| 6 | P1 | Relato expõe instruções internas | R5 |
| 7 | P1 | Pergunta independente espera o objetivo inteiro; ACK engana; regex decide semântica | R7 |
| 8 | P2 | Relato não mostra replano, bloqueio, validação reprovada | R8 |
| 9 | P2 | Custo por passo (juízes ≈ metade) + falhas de ambiente | R9 |
| 10 | P2 | Retomada sem fatos do goal antigo e sem registro de efeito disparado; texto técnico do aviso | R10 |

---

## 4. Plano de correção incremental (cada etapa com teste que reprova o código atual)

1. **Texto final íntegro (P0).** A tentativa de `send_audio` passa a guardar a saída com o limite de entregável, e o
   texto final de um objetivo com áudio sai da fonte íntegra (D1 decide qual: a fala ou a resposta revisada pelo juiz).
   Teste: fala de 1700 chars → mensagem final com 1700; mutação "voltar a 300" reprova.
2. **Fila durável (P0).** Mensagem enfileirada entra no mesmo registro da ADR-050 (`turnos_em_andamento`, com estado
   "na fila"), é avisada no desligamento e retomada na volta, na ordem. Reaproveita `ReinicioDoProcesso`; nenhuma tabela
   nova se o estado couber na existente. Teste com SQLite real: enfileira, derruba, sobe, a mensagem é processada uma vez.
3. **"Concluído" = validado, da geração atual (P1).** O relato só considera tentativas com `planGeneration` atual; e só
   anuncia concluído o passo com `status=completed` e resultado aprovado pelo validador do passo (separar "parcial por
   baixa confiança" de "reprovado"). Testes: os dois casos reais deste relatório viram fixtures (R1, R2).
4. **Relato com estados reais (P1/P2).** Novidade = fato novo (passo validado, replano com o motivo do bloqueio em
   linguagem do usuário, validação final reprovada com o motivo, espera de ferramenta). Sem fato novo, nada é enviado.
5. **Texto para o usuário escrito por quem interpreta (P1).** O planejador já escreve o plano: cada passo ganha um
   resumo curto para o usuário, no idioma configurado (D2). Sem resumo, o relato usa "etapa N de M", nunca a
   descrição técnica. O passo de áudio injetado ganha rótulo próprio.
6. **Pergunta durante objetivo (P1).** Depende da D3. Em qualquer opção: tirar a regex `pareceNovaSolicitacao`
   (classificação semântica vai para o classificador que já roda em toda mensagem) e trocar o ACK por fatos: qual pedido
   está rodando, há quanto tempo, e `/cancelar`.
7. **Retomada (P2).** Levar à retomada os fatos verificados do goal antigo e os efeitos externos disparados (comando
   desacoplado, PID, host), para o agente conferir antes de repetir; corrigir o texto do aviso ("por o sinal SIGINT").
8. **Custo por passo (P2).** Fora desta campanha de texto: medir com a frente "tempo do turno" já aberta (17/11).

Ordem sugerida: 1 → 2 → 3 → 4 → 5 → 6 → 7. As etapas 1–3 não dependem de decisão além da D1.

---

## 5. Testes necessários

- Fixture real R1 (goal `k9e6y`, 20:09) e R2 (rebaixamento 20:21) contra `relatoDeProgresso`: hoje reprovam.
- Texto final com áudio de 1706 chars (goal `5z9lh`): hoje sai com 300.
- Fila durável com SQLite real e reinício no meio.
- Varredura dos textos do relato: nenhum nome de ferramenta registrada no `ToolRegistry` aparece (o teste lê a lista do
  registro, não uma lista fixa).
- Pergunta durante objetivo: comportamento escolhido na D3, nos três idiomas.
- Não-regressão de áudio: S462, S527 (Fase 3 de áudio) e S201 continuam passando.
- Etapa 4 da diretriz: instância isolada com modelo real, objetivo longo com replano.

---

## 6. Riscos de regressão

- Mudar a fonte do texto final mexe com S175/S234/S247/S462 (cada um fechou uma variante de "resumo no lugar da
  resposta"). A correção tem de manter essas quatro passando.
- Separar `partial` em dois estados toca `GoalEvaluator`, `CaseMemory` e `ReflectionMemory`, que leem `result`.
- Fila durável: reprocessar uma mensagem que já tinha sido respondida (precisa de marca de concluída, como os turnos).
- Paralelismo na mesma conversa (se D3 = b): ordem das mensagens na sessão, disputa pelo mesmo modelo de nuvem (cota),
  ferramentas com estado (navegador, workspace).
- Resumo para o usuário vindo do planejador: mais tokens de saída por plano; se o modelo não produzir, cair no
  "etapa N de M" sem inventar.

---

## 7. Pontos do pedido que não se sustentam

1. **"As mensagens de áudio estão boas; não alterar o áudio."** O áudio desta conversa levou afirmações que o juiz
   recusou no texto (R4), e a falha mais visível do texto (R3) nasce da mudança de áudio `8625888`. Corrigir o texto
   sem tocar no caminho de entrega do áudio não é possível; o som e a voz podem ficar iguais.
2. **"Não alterar a branch `feat/ux-excellence`."** Ela já foi mesclada no `main` (`c378f92`) e está publicada na VPS
   desde 19:11. A correção vai num ramo novo a partir do `main`.
3. **"Criar testes de regressão" e "começar exclusivamente pelo diagnóstico".** Teste de regressão de um defeito reprova
   enquanto o defeito existe; ele entra junto com a correção. Aqui ficaram as reproduções (fora do repositório) que
   provam cada causa.
4. **Problema D, tempo.** Pela ADR-027 não há teto de duração; a resposta é visibilidade e custo por passo, não relógio.
5. **"Mensagens em português quando `APP_LANG=pt-BR`".** A variável do projeto é `config.language`
   (`buildLanguageDirective`); os textos fixos do Core (relato, ACK, aviso de reinício) não têm tradução nenhuma hoje.

---

## 8. Decisões pendentes

- **D1 — fonte do texto final quando há áudio.** (a) O texto falado, íntegro, sem juiz (como hoje, só sem o corte);
  (b) a resposta revisada pelo juiz, e o áudio passa a falar essa mesma resposta; (c) a resposta revisada no texto e o
  áudio como está. Recomendação: (b) — uma resposta só, julgada, em duas modalidades. **Decidida em 16/12: (b);
  implementada em 17/12 (ver a atualização no topo).**
- **D2 — resumo do passo para o usuário.** (a) O planejador escreve um resumo por passo; (b) o relato não cita passos,
  só fatos agregados (validados, bloqueios, tempo). Recomendação: (a), com (b) como queda.
- **D3 — pergunta independente durante um objetivo.** (a) Continua na fila, com ACK honesto e fila durável;
  (b) turno paralelo só com ferramentas de leitura; (c) o NewClaw pergunta "respondo agora em paralelo ou depois?".
  Recomendação: (a) agora, (b) como ADR própria depois de medir a disputa pelo modelo.
- **D4 — recibo "O que foi alterado" (ADR-028).** Manter como está, agrupar por nó sem conteúdo, ou só no painel.
