# Consumo de tokens dos objetivos — 17/12/2026

Diagnóstico, sem mudança de código, configuração ou produção.

Pergunta: por que os objetivos (goals) do NewClaw gastam tanto da cota do Ollama Cloud, e se o agente "se perde" nos pedidos.

## Fontes e método

- Linhas `[LLM-CALL]` do `logs/newclaw-audit.log` das duas produções, de 11/12 a 17/12 (14:26).
  - Campos usados: `component`, `phase`, `goal`, `step`, `model`, `in`, `out`, `ms`.
- Tabela `goals` do banco da produção VPS, aberta só para leitura (`mode=ro`).
- Log do PM2 da VPS, para as linhas `[SKILL]` e `[SKILL-MATCH]`.
- Tela de uso do Ollama em 17/12, por volta de 14:25:
  - uso semanal de 59,1%, com reinício em 3 dias;
  - glm-5.3: 584 pedidos;
  - glm-5.3-flash: 284 pedidos;
  - deepseek-v4.1-flash: 576 pedidos;
  - gemma4:31b: 2 pedidos.

Cópias do log e scripts ficaram fora do repositório: `llm.cjs`, `sinais.cjs` e `goals.py`.

## 1. De quem é o consumo

| Origem | Pedidos medidos desde 14/12 | Pedidos na tela do Ollama |
|---|---|---|
| NewClaw VPS, glm-5.3 | 569 | 584 |
| NewClaw VPS, glm-5.3-flash | 275 | 284 |
| NewClaw Windows | 6 em 7 dias (2 no flash) | — |
| deepseek-v4.1-flash | 0 no NewClaw | 576 (Thorial/OpenClaw e Hermes, conforme a medição de 04/12) |

- **O glm da semana é quase todo da produção VPS do NewClaw.**
  - As contagens batem com a tela com 2–3% de diferença.
  - A diferença inclui as chamadas feitas depois de 14:26.
- A produção Windows está praticamente parada.
- O modelo da VPS mudou ao longo da semana:
  - 15/12: flash;
  - 16/12: glm-5.3;
  - noite de 17/12: `qwen4-35b-a3b` local;
  - 17/12 às 14:02: glm-5.3.
- Fato de configuração:
  - o `.env` da VPS diz `glm-5.3-flash:cloud` em todas as categorias;
  - no boot de 17/12 às 14:02, o `ModelProfileRegistry` registrou `Overriding ... model: glm-5.3:cloud` para chat, code, light, analysis e execution;
  - quem manda é a escolha salva pelo painel, não o `.env`.

## 2. Quanto e onde (VPS, 11/12 a 17/12)

Total: **1.147 chamadas, 23,25 M tokens, 492 min de modelo.**

| Dia | Chamadas | Entrada | Saída | Total |
|---|---|---|---|---|
| 11/12 | 22 | 0,22 M | 0,03 M | 0,25 M |
| 12/12 | 158 | 1,58 M | 0,40 M | 1,98 M |
| 13/12 | 38 | 0,28 M | 0,09 M | 0,37 M |
| 14/12 | 189 | 3,60 M | 1,42 M | 5,02 M |
| 15/12 | 305 | 5,91 M | 1,62 M | 7,54 M |
| 16/12 | 255 | 3,17 M | 1,86 M | 5,03 M |
| 17/12 | 180 | 2,12 M | 0,94 M | 3,06 M |

### Por componente

O Ollama não publica a fórmula exata do uso. Fontes antigas dizem que o uso segue o tempo de GPU, que cresce com o tamanho do modelo e a duração do pedido. Fontes de agosto falam em cobrança por token. Por isso a tabela mostra tokens e também minutos.

| Componente | Tokens | % tokens | Saída | Minutos | % tempo |
|---|---|---|---|---|---|
| AgentLoop (executor) | 14,33 M | 61,6% | 2,14 M | 162 | 32,8% |
| ValidationEngine (juízes) | 5,94 M | 25,5% | 2,51 M | 205 | 41,6% |
| GoalPlanner (plano e replano) | 1,84 M | 7,9% | 1,36 M | 97 | 19,7% |
| UnifiedIntentRouter | 0,79 M | 3,4% | 0,18 M | 14 | 2,9% |
| Demais (DomainRegistry, GoalExtractor, SkillLearner) | 0,35 M | 1,5% | — | 15 | 3,0% |

Comparado com 17/11: AgentLoop 54% → 62%, juízes 28% → 26%, planejador 8% → 8%. A proporção quase não mudou. O que mudou foi o volume.

### Saída de raciocínio por chamada

O glm-5.3 escreve raciocínio longo. Por isso, a saída pesa mais que a entrada nos componentes que "pensam".

| Chamada | n | Entrada p50 | Saída p50 | Saída p90 | Duração p50 |
|---|---|---|---|---|---|
| Juiz `saida_contra_evidencia` | 58 | 23,6k | **26,0k** | 47,1k | 107 s |
| Replanejamento (`GoalPlanner/replan`) | 41 | 8,2k | **23,0k** | 46,6k | 95 s |
| Plano inicial | 19 | 7,3k | 16,0k | 34,2k | 69 s |
| Juiz `qualidade_da_resposta` | 42 | 17,4k | 6,4k | 17,6k | 27 s |
| AgentLoop (cada volta) | 513 | 20,6k | 1,4k | 11,3k | 7 s |

Um replano lê 8 mil tokens e escreve 23 mil. Desligar o raciocínio (`think:false`) já foi tentado: em 10/10, o glm-5.3 passou a escrever ~25 mil caracteres de análise no conteúdo (`src/validation/tipos/*.ts`, `raciocinio: 'livre'`).

## 3. Os objetivos que mais gastam

83% dos tokens da semana (19,4 M) foram gastos dentro de goals.

**Desses, 96,7% (18,7 M, ou 80% de toda a semana) foram de uma só missão:** a playlist do Spotify no Navidrome. Essa missão gerou 15 goals entre 14/12 e 17/12:
- 6 concluídos;
- 6 com falha;
- 3 abandonados.

**Goals que falharam ou foram abandonados somam 12,2 M tokens: 53% de toda a semana.**

| Goal (final) | Tokens | Chamadas | Min | Replanos | Desfecho | Pedido |
|---|---|---|---|---|---|---|
| nqrj8 | 3,77 M | 127 | 41 | 5 | falhou | "faz essa agora" + link da playlist |
| 1ecih | 3,08 M | 85 | 46 | 3 | concluído | ver quais músicas já tem no Navidrome |
| ml9uj | 2,94 M | 109 | 90 | 4 | falhou | retomada após reinício: baixar as 35 faixas que faltam |
| 6e2yj | 1,96 M | 74 | 34 | 2 | abandonado | corrigir tags vazias + criar alias SSH |
| 8xs04 | 1,43 M | 57 | 27 | 4 | abandonado | "Deu certo?" (correção dos nomes) |
| 38gy5 | 1,32 M | 45 | 22 | 3 | concluído | "Pronto" (acesso SSH liberado, varredura) |
| kwwt7 | 1,07 M | 42 | 29 | 5 | falhou | retomar a comparação sem refazer a extração |
| 5z9lh | 1,05 M | 44 | 35 | 1 | concluído | "Como ficou o Navidrome?" |
| k9e6y | 0,65 M | 36 | 15 | 2 | abandonado | "Pode baixar as faixas que estão faltando!" |
| prc47 | 0,48 M | 18 | 11 | 0 | concluído | conferir as correções feitas pelo Hermes |

Goals com 3 ou mais replanos: 8 goals, 14,1 M tokens (60% da semana). Goals sem replano: 5 goals, 0,8 M.

## 4. "Ele se perde?" — o que o log mostra

### 4.1 Não é replano em círculo

- Os 41 replanos tiveram `REPLAN_DIFF strategy_changed=true` e nenhum `structurally_identical=true`.
- O planejador muda de estratégia a cada vez.
- O padrão é outro: cada estratégia nova esbarra num problema diferente do ambiente.

| Goal | Bloqueio que forçou o replano |
|---|---|
| nqrj8 | Script `sync_spotify_navidrome.py` lembrado da memória não existia no workspace |
| nqrj8 | `write` bloqueado como placeholder (`content_stub`) |
| nqrj8, kwwt7 | Juiz rejeitou afirmações não confirmadas (`GROUNDING-BLOCK REJECTED`) |
| 5z9lh, k9e6y | `ssh: Could not resolve hostname <host>` (dois apelidos diferentes) |
| 38gy5 | `ssh_exec` autenticando como `USUARIO_SSH@…` (placeholder não substituído) |
| k9e6y | `exec_command` recusou `shell` junto com `ssh://` |
| 8xs04 | Diagnóstico do Navidrome terminou com código ≠ 0 |
| nqrj8, ml9uj, 1ecih | `goal_incomplete`: passos "concluídos", objetivo não cumprido (58/71 faixas; 36/71 arquivos; credencial) |

**Cada replano custa caro:**
- a chamada do planejador (~23k de saída);
- os passos refeitos pelo AgentLoop, até 32 voltas num só passo;
- de novo os juízes.

A recuperação funciona: muda a estratégia. Mas paga o preço inteiro a cada tentativa, contra causas que são de ambiente. Nome de host, usuário do SSH e arquivo ausente não se resolvem trocando de estratégia.

### 4.2 A missão é refeita do zero a cada goal

- Os 15 goals do Navidrome são uma mesma tarefa longa (71 faixas, extração, download, rescan) quebrada em mensagens curtas: "Pronto", "Deu certo?", "Pode baixar!".
- Cada mensagem vira um goal novo, que recomeça com `memory_search` e redescobre acesso, caminhos e ferramentas.
- A primeira chamada do AgentLoop em cada goal já parte de 10k–24k de entrada. Dentro do goal, a entrada sobe até 30k–56k.

### 4.3 Skills fora do assunto (confirmado)

No goal `prc47` (17/12 14:16), o AgentLoop injetou 6 skills:
- 2 do Navidrome (corretas);
- `pptx-editavel-pptxgenjs-windows`;
- `monitorar-instalacao-pacote-windows`;
- `pptx-generator`;
- `Pedido de Áudio`.

**Na semana, as duas skills de Windows foram injetadas 56 e 51 vezes num servidor Linux.** Causa, medida nos arquivos da VPS:

- Os `SKILL.md` dessas duas skills na VPS ainda têm **gatilhos de uma palavra**:
  - `gerar`, `arquivo`, `slides`;
  - `verificar`, `instalar`, `mandei`, `instalação`.
- A migração da ADR-040 para gatilhos em frase não chegou a esses arquivos.
- Como `discoverSkills(manualSkills, userText)` (`AgentLoop.ts:4142`) casa contra o texto do passo, quase todo passo de goal contém "verificar" ou "gerar".
- As duas têm `sistema_origem: win32`. Nada no caminho do AgentLoop deixa de fora skills de outra plataforma. Na VPS há 3 skills `win32`.
- Peso: ~6,7k caracteres (~1,9k tokens) a mais em cada volta dos turnos afetados. O ganho de corrigir é real, mas é pequeno perto dos itens 4.1 e 4.2.

Sobre a `email_management`:
- **não há nenhuma ocorrência dela no log de auditoria da VPS desde 08/12;**
- no log do PM2, a última menção é de 12/10;
- ela não foi carregada nesta semana e não é causa do consumo.

A skill que manda usar `send_audio` e apareceu no `prc47` é a `Pedido de Áudio` (`audio_request`), que tem gatilhos em frase ("em áudio", "por voz").

### 4.4 Reinício no meio da missão

- O `ml9uj` (2,94 M, falhou) é a retomada de um pedido interrompido pelo reinício de 16/12 às 20:02.
- A retomada refez o trabalho e terminou com 36 de 71 arquivos.
- O downloader lançado na VM morreu sem concluir.

## 5. Opções de correção (para decisão)

Nenhuma foi aplicada. Estão ordenadas por relação ganho/risco.

**A. Corrigir os gatilhos das skills `win32` da VPS e não oferecer skill de outra plataforma ao AgentLoop.**
- Prós:
  - correção pequena;
  - termina uma migração (ADR-040) que já foi decidida;
  - tira ~1,9k tokens por volta dos turnos afetados.
- Contras:
  - ganho modesto, estimado em menos de 5% da semana;
  - antes de criar um filtro novo, conferir se já existe filtro por plataforma em outro caminho, como `SkillDiscovery` do planejador.

**B. Fatos de ambiente antes do replano.** Quando o bloqueio é de ambiente, o replanejador recebe o fato e a pergunta vai para a dona, sem trocar de estratégia de novo. Exemplos de bloqueio de ambiente: host não resolve, autenticação falha, arquivo não existe.
- Prós:
  - ataca a causa de 4.1;
  - 60% da semana foi em goals com 3 ou mais replanos.
- Contras:
  - precisa separar com evidência "falha do ambiente" de "falha da estratégia";
  - isso é decisão de quem classifica o erro (Localidade da Recuperação);
  - mexe no ciclo de replano;
  - pede ADR.

**C. Uma missão longa, um estado só.** "Pronto", "Deu certo?" e "Pode baixar" continuariam o goal ou missão anterior em vez de abrir outro do zero. A continuação levaria o que já foi descoberto: acesso, caminhos, lista de faltantes.
- Prós: corta a redescoberta de 4.2.
- Contras:
  - mudança arquitetural grande;
  - conversa com a ADR-056 (agente proativo) e com o `trySupplementActiveGoal`;
  - pede ADR e medição.

**D. Modelo mais leve só nos papéis que "pensam" muito.** Esses papéis são o juiz `saida_contra_evidencia` e o replanejador.
- Prós: os dois respondem por ~45% do tempo de modelo.
- Contras:
  - risco de qualidade nos juízes, onde já houve campanhas para estabilizar;
  - a escolha do modelo é sempre dela.
- `think:false` já foi refutado no glm-5.3.
- Limitar a saída por `max_tokens` contraria a regra de só parar por silêncio (ADR-027).

**E. Teto de replanos menor, ou parar e perguntar após N replanos sem progresso.**
- Prós: simples; limita o pior caso. Hoje `replanBudget=5`, e 4 goals usaram os 5.
- Contras:
  - corta também os casos em que o 5º replano acertaria;
  - é um limite de contagem, não de relógio, mas convém conferir se cabe no espírito da ADR-027.

**F. Rever a escolha de modelo salva no painel da VPS.** O painel força glm-5.3 em tudo, e o `.env` diz flash.
- Prós: nenhuma mudança de código.
- Contras: é decisão dela qual modelo usar; o flash também gasta cota (275 pedidos na semana).

## 6. Limites desta medição

- O log não separa, na entrada do AgentLoop, quanto vem do resultado de ferramenta e quanto vem dos argumentos.
- A fórmula da cota do Ollama não é pública. Os percentuais por componente usam tokens e minutos como aproximação.
- Os desfechos vêm do banco. O motivo exato de cada abandono não foi lido mensagem a mensagem.

## 7. Adendo (mesmo dia): memória e skills que entram sem ninguém pedir

A pedido da operadora, foi medido o que o `SessionContext` injeta sozinho em toda chamada do agente.

| | Voltas | Entrada do agente | Memória | Skills (no teto de 500) | Parte |
|---|---|---|---|---|---|
| Passos de objetivo | 412 | 10,13 M | 0,41 M | 0,21 M | 6,1% |
| Conversa | 101 | 1,72 M | 0,06 M | 0,01 M | 3,9% |

- Juntas, ~3% da semana. É um custo real, mas menor que o do replano.
- O próprio `ContextBuilder` marca a memória escolhida como "contaminada" (`contaminationRatio ≥ 0,5`) em 60 de 88 turnos.
- **A memória levou a erro:**
  - o nó do Navidrome tem o nome interno da VM ao lado do alias de SSH;
  - o agente tentou o nome interno como destino SSH 12 vezes.
- **Pôr a lista de skills no prompt (ADR-038 C.1, descartada em 04/11) custaria hoje ~4,4 mil tokens por volta.**
- **Buscar sob demanda custa uma volta a mais (~15–20 mil) cada vez que o agente busca.**

Propostas:
- `docs/decisoes/ADR-059_SKILLS_E_MEMORIA_PELO_TITULO.md` — skills e memória pelo título: lista curta fixa, corpo sob demanda, nada injetado sem pedir;
- `docs/decisoes/ADR-060_FALHA_DE_AMBIENTE_E_MISSAO_QUE_RECOMECA.md` — apelidos SSH medidos, `REPLAN_FACTS` e continuação entre objetivos.
