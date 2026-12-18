# ADR-059 — Skills e memória pelo título: nada entra sozinho, o agente escolhe e abre

Data: 17/12/2026. Status: **aceita** (17/12/2026).

A operadora escolheu D1-a (preferências fixas no começo), D2-a (60 caracteres), D3 (corrigir o nó do Navidrome) e D4-a (incrementos 1 a 3 agora).

Revê, com custo declarado, a decisão D1 da ADR-038 (Revisão 2, 04/11/2026), como ela mesma previa: "se voltar, volta como correção do que o modelo recebe, com o custo declarado".

Relacionadas:
- ADR-021 (catálogo de ferramentas sob demanda);
- ADR-035 (skills portáveis);
- ADR-038 (contexto do turno por necessidade);
- ADR-040 (gatilhos de skill em frase);
- ADR-052 (medir o cache de prefixo);
- ADR-053, proposta (ordem estável do contexto);
- ADR-060 (replano e falha de ambiente);
- `docs/analises-arquiteturais/CONSUMO_DE_TOKENS_2026-12-17.md`;
- `docs/analises-arquiteturais/EFICIENCIA_DE_CONTEXTO_E_CACHE_DE_PREFIXO.md`;
- `docs/ARCHITECTURE/INFORMACAO_COMPLETA_PARA_DECIDIR.md`;
- `docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md`.

## O que a operadora decidiu (17/12/2026)

**Skills:**
- uma lista com só os títulos (nome e para que serve), curta e fixa no começo do prompt, para aproveitar o cache;
- o corpo só entra quando o modelo pede;
- nos objetivos, o planejador escolhe uma vez e os passos usam o que ele escolheu;
- skill de outro sistema operacional fica fora da lista, como faz o Hermes.

**Memória:**
- nada entra sem pedir;
- o agente busca, vê títulos e abre só o que escolher.

Nas palavras dela: "igual uma música: se tem 1 milhão de músicas, eu busco por um nome, depois eu escuto".

**Preferências permanentes (D1-a):** ficam fixas no começo, junto com a lista de skills.

## Fase 1 — Compreensão

### Medição (VPS de produção, de 11/12 a 17/12/2026)

Em toda chamada do agente, `SessionContext.buildLLMMessages` monta sozinho dois blocos, reenviados em cada volta do laço:

| Bloco | Como é escolhido hoje | Teto | Medido |
|---|---|---|---|
| Memória | Busca semântica + palavra + grafo sobre o texto do passo (`ContextBuilder.buildContext`), mais 8 preferências permanentes | 1.000 tokens | ~850 tokens por turno |
| Skills | `discoverSkills(manualSkills, userText)` (`AgentLoop.ts:4142`): gatilho casado no texto; entra o **corpo** | 500 tokens | Em 63 de 88 turnos |

| | Voltas | Entrada do agente | Memória | Skills (no teto) | Parte da entrada |
|---|---|---|---|---|---|
| Passos de objetivo | 412 | 10,13 M | 0,41 M | 0,21 M | 6,1% |
| Conversa | 101 | 1,72 M | 0,06 M | 0,01 M | 3,9% |

**O que entra é, na maior parte, fora do assunto.**
- O próprio `ContextBuilder` mede isso:
  - `contaminationRatio ≥ 0,5` em 60 de 88 turnos;
  - `rankingInverted=true` em 78 de 88.
- No passo de health-check do Navidrome (goal `prc47`, 17/12 14:16), a memória trouxe como candidatos o cronograma acadêmico, uma CVE e a ficha comparativa.
- No mesmo passo, as skills casadas foram 6. Quatro estavam fora do assunto: duas de PowerPoint, uma de instalação no Windows e "Pedido de Áudio".
- Para o mesmo objetivo, a descoberta do objetivo tinha escolhido só as duas do Navidrome.

**A memória também levou a erro.**
- O nó do Navidrome guarda o nome interno da VM ao lado do apelido SSH `<alias-ssh>`.
- O agente tentou o nome interno como destino SSH 12 vezes.

### O que já existe e serve (reutilização)

| Peça | Onde | O que já faz |
|---|---|---|
| Lista de títulos das skills | `SkillLoader.getSkillSummaries()` / `linhaDoCatalogo` (`SkillLoader.ts:215,449`) | `- nome: descrição [avisos]`, uma linha por skill |
| A lista no planejador | `GoalPlanner.loadSkillsSummary()` (`GoalPlanner.ts:828`) | Já vai inteira em todo plano e replano |
| A lista no juiz de suficiência | `GoalOrchestrator.resumoDasSkills` (`GoalOrchestrator.ts:885`) | Já vai inteira em todo pedido com ferramenta ou objetivo |
| Carga sob demanda | `carregar_ferramenta` (ADR-021, `AgentLoop.CARREGAR_FERRAMENTA`) | Carrega na hora o que não veio no turno. A ADR-038 já indicava estender esta ferramenta, não criar outra |
| Busca na memória | `memory_search` (`memory_search.ts:159`) | Já devolve por item só `nome (score) [tipo]` + os primeiros 200 caracteres |
| Abrir um nó | `memory_admin` `inspect` (`memory_admin.ts:255`) | Abre um nó pelo id, mas é ferramenta administrativa e mostra as conexões |
| Plataforma da skill | `avisosDaSkill` (`SkillLoader.ts:153`), campos `plataformas` e `sistema_origem` | Hoje só avisa e não tira da lista (ADR-035) |

**A lista de títulos já existe e já é enviada.** Ela vai inteira ao planejador e ao juiz de suficiência: 86 skills, 15,3 mil caracteres, ~4,4 mil tokens por chamada.

**O agente é o único que não a recebe.** Ele recebe, em vez dela, o corpo das skills casadas por palavra.

### Como o Hermes faz (docs oficiais e código instalado numa máquina da rede, lido em 17/12/2026)

- `## Skills` no prompt de sistema: nome e descrição cortada em 60 caracteres (`skills.index_desc_limit`) de todas as skills.
- O índice é fixo por sessão, "para o cache do provedor continuar valendo".
- O modelo decide sozinho, sem gatilho. O corpo vem por `skill_view(nome)`.
- Skill de outra plataforma some da lista (`platforms:`).
- Categorias fora do assunto podem aparecer só com os nomes.
- O código explica por que a lista fica no prompt e não só numa busca: as skills criadas pelo agente são a memória de projeto dele, e ele "não vai redescobri-las via `skills_list`".
- No Hermes instalado, as 66 skills dão ~5,1 mil caracteres (~1,45 mil tokens).

### O cache hoje (ADR-052, mesma semana)

| | Voltas | Entrada | Em cache |
|---|---|---|---|
| 1ª volta do turno | 79 | 1,05 M | 11,5% |
| Voltas seguintes | 417 | 10,63 M | 89,1% |

- Entre turnos, o cache se perde. Logo depois do prompt-mestre vem `[ESTADO]` com data e minuto, e depois a memória e as skills, que mudam a cada turno.
- **Ninguém sabe se o Ollama desconta da cota o que vem do cache** (ADR-052, D4). O ganho certo é tempo de leitura.

## Fase 2 — Questionário e riscos

| | Skills | Memória |
|---|---|---|
| Pergunta | Que procedimento guardado serve para esta tarefa? | Que fato guardado serve para esta tarefa? |
| Responsabilidade | O modelo que faz a tarefa (o planejador, no objetivo; o agente, na conversa) | O modelo que faz a tarefa |
| Evidência | Os títulos de todas as skills que valem neste sistema | Os títulos e o começo dos nós achados na busca dele |
| Autoridade | LLM: casar tarefa com procedimento é interpretação. Hoje quem decide é o casamento de palavra, o que viola a proibição 4 de `INFORMACAO_COMPLETA_PARA_DECIDIR` | LLM. Hoje decide a busca semântica sobre o texto do passo |
| Estado | As skills escolhidas ficam no objetivo enquanto ele dura | Nenhum novo |
| Consumidor | `AgentLoop` (conversa e passo) | `AgentLoop` |

**Motivos para não fazer:**
- **A lista custa em toda volta.**
  - Com as 86 skills da VPS e a descrição cortada em 60 caracteres, ela tem 6,6 mil caracteres, ~1,9 mil tokens.
  - Hoje os dois blocos somam ~1,35 mil (memória ~850 + skills até 500).
  - **Por volta, fica parecido ou um pouco mais caro.** O ganho de tokens vem do cache, se a lista ficar fixa no começo (ADR-053), e de não haver mais corpo de skill errada.
- **O modelo pode não carregar a skill que existe.** O Hermes contorna isso com uma instrução forte no prompt ("na dúvida, carregue"); aqui vale o mesmo. A medição da Fase 5 mostra se acontece.
- **Sem memória automática, o agente pode precisar buscar mais vezes.**
  - Cada busca antes de agir é uma volta a mais (~15–20 mil tokens num passo de objetivo, ~89% dela em cache).
  - Se ele buscar em todo turno, a conversa fica mais cara. Medir antes e depois.
- **Cortar a descrição em 60 caracteres pode esconder para que a skill serve.**
  - As descrições do NewClaw começam com "Use no Linux quando…".
  - O corte é de quem lista; a regra de corte declarado vale.
  - Ou o limite é medido como no Hermes (configurável de 60 a 1.024).
- **Tirar skill de outro sistema muda a ADR-035, que escolheu avisar.**
  - A operadora decidiu tirar.
  - A skill continua instalada e editável no painel; só não aparece na lista do agente daquele sistema.
  - As skills sem `plataformas` precisam ser lidas pelo `sistema_origem`.
- **Conflito de calendário: a sessão que corrige a D2 do relato de progresso está mexendo no esquema do planejador.**
  - A parte "o planejador escolhe as skills" mexe no mesmo esquema.
  - Ela vem depois que a D2 entrar no main.

## Fase 3 — Alternativas consideradas

| | O quê | Por que não, ou por que sim |
|---|---|---|
| A | Como hoje, só corrigindo os gatilhos de uma palavra | A operadora descartou: a palavra solta continua decidindo |
| B | Só busca, sem lista (a ideia inicial da operadora) | O Hermes registrou o risco: o agente não procura o que não sabe que existe |
| C | Lista inteira, com a descrição completa, em toda volta | ~4,4 mil tokens por volta, ~9× o teto de hoje |
| **D** | **Lista curta fixa no começo + corpo sob demanda + plano escolhe uma vez + memória pela busca, com títulos** | **Escolhida.** É o padrão do Hermes, do OpenClaw e do Claude Code. Não cria ferramenta nova |

Gate "Extensão antes de Criação": nenhum arquivo novo de ferramenta, skill ou script.

| Proposta | Precisa de arquivo novo? | Estende |
|---|---|---|
| Lista de títulos no agente | não | `getSkillSummaries` / `linhaDoCatalogo` (corte de descrição declarado) |
| Carregar o corpo | não | `carregar_ferramenta` (ADR-021), passando a aceitar o nome de uma skill |
| Tirar skill de outro sistema | não | `avisosDaSkill` / `SkillLoader.loadAll` |
| Plano escolhe as skills | não | Esquema do `GoalPlanner` (depois da D2) e `GoalExecutionLoop` |
| Memória: abrir o que escolheu | não | `memory_search` aceita `abrir: [títulos]` (o título que a busca já mostra) para o texto inteiro |
| Sem memória automática | não | `SessionContext.buildLLMMessages` deixa de montar o bloco; o `memoryBlock` fica vazio |

## Fase 4 — Desenho, em incrementos

**Incremento 1 — o agente: a lista no lugar do corpo.**
- O `AgentLoop` deixa de chamar `discoverSkills` sobre o texto do turno.
- O bloco `[HABILIDADES]` vira a lista curta (nome e descrição cortada, com corte declarado), sem as skills de outro sistema.
- No topo da lista vai uma instrução: "se uma skill serve para a tarefa, carregue com `carregar_ferramenta` antes de seguir".
- O corpo carregado entra como resultado de ferramenta, no fim do contexto. O começo não muda, e o cache não quebra.

**Incremento 2 — a memória pela busca.**
- `SessionContext` deixa de montar o bloco de memória (preferências conforme D1).
- `memory_search` aceita `abrir: [títulos]`.

**Incremento 3 — a mesma lista para o planejador e o juiz de suficiência.**
- Os dois passam a receber a lista curta, a mesma fonte, sem as skills de outro sistema.
- Hoje recebem ~4,4 mil tokens por chamada. Com a lista curta, ~1,9 mil.

**Incremento 4 — o plano escolhe uma vez (depois da D2 no main).**
- O planejador devolve no plano os nomes das skills que vão ser usadas.
- O corpo delas vai junto em cada passo, sem nova escolha.
- No replano, ele pode trocar.
- Sai o bloco "INSTRUÇÕES DE SKILL ATIVAS" montado por gatilho (`GoalOrchestrator.ts:703`).

**Incremento 5 — a ordem fixa (ADR-053).**
- A lista de skills sobe para o prefixo estável, acima de `[ESTADO]`.
- Isso fica junto com a ADR-053, depois da semana de medição da ADR-052 (~18/12).

**Fora desta ADR:**
- corrigir o nó de memória ambíguo do Navidrome (D3);
- os gatilhos (`triggers:`) dos `SKILL.md`. Eles deixam de decidir o que o agente vê e ficam só para quem ainda os lê, como `SkillLearner` e `RiskAnalyzer`. Revisar à parte.

## Fase 5 — Validação planejada

1. **Regressão:**
   - o passo e a conversa não recebem mais corpo de skill nem bloco de memória sem pedir;
   - a lista não traz skill de outro sistema;
   - o corte da descrição é declarado;
   - `carregar_ferramenta` com o nome de uma skill devolve o corpo;
   - `memory_search` com `abrir` devolve o texto inteiro;
   - testes afetados + `tsc`.
2. **Etapa 4:** instância isolada com modelo real, só com OK e com a estimativa de chamadas aprovada pela operadora.
   - Casos: o Navidrome, o PowerPoint e uma conversa simples.
3. **Produção, uma semana antes e depois:**
   - entrada por volta;
   - parte em cache da 1ª volta;
   - quantas vezes `carregar_ferramenta` (skill) e `memory_search` são chamados por turno;
   - turnos em que existia skill útil e ela não foi carregada (revisão por amostra).

## Decisões para a operadora

- **D1 — preferências permanentes (8 hoje).**
  - (a) Ficam fixas no começo do prompt, junto com a lista de skills, e também vão para o cache.
  - (b) Saem como o resto da memória e passam a ser buscadas.
- **D2 — tamanho da descrição na lista.**
  - (a) 60 caracteres, como o padrão do Hermes, com corte declarado.
  - (b) Inteira (~4,4 mil tokens por volta).
  - (c) Um valor medido entre os dois, depois do incremento 1.
- **D3 — o nó ambíguo do Navidrome:** corrigir agora, separando "nome interno da máquina" de "destino SSH: `<alias-ssh>`"?
- **D4 — ordem:**
  - (a) incrementos 1 a 3 agora, o 4 depois da D2 do relato de progresso, e o 5 com a ADR-053;
  - (b) outra ordem.

## Implementação (17/12/2026, ramo `feat/adr-059-skills-memoria-pelo-titulo`)

Feitos os incrementos 1 a 3 e a D3. Testes: `S530` (novo) e `S477` (ajustado).

**Incremento 1:**
- `SkillLoader`:
  - `indiceDeSkills` monta a lista de títulos (descrição cortada em 60, `SKILLS_INDICE_DESCRICAO` muda; corte e quantas ficaram fora declarados no cabeçalho);
  - `deOutroSistema` decide quem fica fora;
  - `getSkillParaCarregar` entrega a skill pelo nome.
- `AgentLoop`:
  - o turno não chama mais `discoverSkills` sobre o texto;
  - a lista vai fixa no começo (`[HABILIDADES DISPONÍVEIS — só os títulos]`);
  - `carregar_ferramenta` aceita o nome de uma skill e devolve o corpo inteiro na resposta, com as ferramentas que ela cita;
  - o catálogo existe sempre que há skill na lista;
  - turno de responsabilidade sem ferramenta permitida (ADR-056, RD-4) não recebe lista nem carga.
- Regra de "outro sistema", só por fato do cabeçalho:
  - `plataformas` sem este sistema; ou
  - sem `plataformas`, `sistema_origem` diferente e nenhuma `validada_em` neste.
  - Sem esses campos, a skill fica.
  - Na VPS saem 3 (as aprendidas no Windows). Na produção Windows saem as aprendidas no Linux que nunca foram validadas lá.

**Incremento 2:**
- `SessionContext` não chama mais `ContextBuilder.buildContext`.
- Entram fixas no começo as preferências salvas (`blocoDePreferencias`, o formato de sempre), antes da lista de skills e do `[ESTADO]`.
- As preferências entram em todo turno, inclusive em saudações (antes, `buildContext` não mandava nada num "oi"). O custo é o tamanho do bloco (até ~3,5 mil caracteres), fixo e cacheável. É o preço da D1-a.
- Ordem nova: prompt-mestre → preferências → lista de skills → `[ESTADO]` → … O que não muda entre turnos fica antes do minuto.
- `memory_search` mostra título e começo, como antes, e aceita `abrir: [títulos]`.
  - Os títulos são os que a busca já mostra; sem expor ids internos, que o código escondia de propósito.
  - `query` deixou de ser obrigatória.
- A dica `[COGNIÇÃO]` de "memória primeiro" passou a valer para todo pedido que o roteador marca como dependente de memória (`requiresMemory`). Ela diz para buscar com `memory_search`; antes, dependia do bloco automático.

**Incremento 3:**
- O planejador (`GoalPlanner.loadSkillsSummary`) e o juiz de suficiência (`getSkillSummaries`) recebem a mesma lista curta.

**D3 (VPS, 17/12):**
- O nó do Navidrome agora diz "DESTINO SSH: o alias `<alias-ssh>` … o nome interno da máquina NÃO resolve por DNS e NÃO serve como destino SSH".
- O texto antigo foi copiado em `data/backups/` na VPS, e o índice FTS foi reconstruído.
- O vetor de busca semântica do nó é o do texto antigo, quase igual. Ele se refaz no próximo `reindex`.

**O que ainda entra sem pedir (fora desta etapa):**
- O `[HABILIDADES]` de sempre (teto de 500) continua para três coisas:
  - as 4 skills antigas só do banco (`auto_skills` não exportadas, até 261 caracteres cada), casadas pelo roteador;
  - a dica de falha por categoria (`ReflectionMemory`);
  - nos objetivos, as skills que a descoberta do objetivo escolheu (`GoalOrchestrator.ts:703`). Esta sai no incremento 4.

## Etapa 4 — instância isolada, modelo real (17/12/2026, `glm-5.3-flash:cloud`)

Instância separada (porta, banco, workspace e cópia das skills próprios), 67 skills na lista e 2 de fora (aprendidas no Linux).

| Caso | Resultado |
|---|---|
| Preferência ("que cidade você usa no clima?") | **1ª rodada errada:** o juiz de ação afirmada reprovou "uso Maringá, sua preferência salva" como ação sem ferramenta. Ele não via as preferências que o agente recebe fixas. **Corrigido:** o juiz ganhou a entrada `contexto_do_agente`. 2ª rodada: resposta certa. |
| Dado só na memória, com "procure na memória" | O agente chamou `memory_search` e respondeu certo. |
| Dado só na memória, sem a palavra "memória" | **1ª rodada:** o juiz de suficiência devolveu uma pergunta. Não era defeito: o dado de teste tinha sido gravado com o acento quebrado ("C\uFFFDdigo"), e a citação certa do juiz ("Código da sala") não batia com a fonte. A conferência da citação fez o que devia. Com o dado regravado em UTF-8, o juiz deixou seguir, o agente chamou `memory_search` e respondeu certo. |
| Skill como assunto (procedimento de slides) | O agente leu a lista e carregou as 2 skills de PowerPoint certas (`carregar_ferramenta`, 2,4 e 2,9 mil caracteres). Fez também 2 buscas na web desnecessárias. |
| Objetivo pequeno (arquivo e envio) | Concluído: 0 replanos, arquivo criado e enviado. |

**Entrada do agente na 1ª volta:** 6,6 a 7,3 mil tokens. Isso inclui prompt-mestre, preferências, lista de 67 skills (6,3 mil caracteres) e ~10,5 mil caracteres de ferramentas.

**Cache:**
- Dentro do turno, a partir da 2ª volta: 6,4 a 8,4 mil de 7,0 a 8,8 mil tokens.
- Na 1ª volta de cada turno: 0. As definições de ferramentas e o prompt-mestre mudam com a categoria do pedido e vêm antes de tudo. O ganho entre turnos depende da ADR-053 (ordem estável das ferramentas), como previsto no incremento 5.

**Consumo do teste:** ~150 mil tokens de entrada em todas as chamadas.

## Incremento 4 — o plano escolhe as skills (17/12/2026, ramo `feat/adr-059-incremento-4-plano-escolhe-skills`)

Feito depois da D2 do relato de progresso (PR #112) entrar no main. Teste: `S532` (novo); `P1_1` ajustado.

**Correção do que esta ADR dizia antes:**
- O texto das skills casadas por gatilho em `GoalOrchestrator.ts:703` ia para o **planejador** ("INSTRUÇÕES DE SKILL ATIVAS"), não para o passo. Os passos não recebiam nada do objetivo.
- O planejador não recebia a lista curta, só os **nomes** das skills, dentro do `[ENV]` (`skills: [a,b,…]`, `PromptComposer.buildCompactEnv`), e só quando havia resumo de capacidades. O incremento 3 trocou a fonte, mas a descrição era descartada antes de chegar ao prompt. Escolher só pelo nome seria adivinhar.

**O que mudou:**
- **Planejador** (`GoalPlanner`):
  - `plan` e `replan` recebem o bloco `HABILIDADES (skills)`, com a lista de títulos inteira (nome e descrição cortada, a mesma do agente). O `[ENV]` não repete mais os nomes.
  - O esquema do plano ganhou `"skills": [...]`.
  - O replano mostra as skills do plano atual ("mantenha, troque ou tire").
  - O campo é conferido contra as skills que valem neste sistema (`getSkillParaCarregar`). O que não existe sai, e o log diz qual: `[SKILLS-DO-PLANO] escolhidas=… desconhecidas=…`.
  - Campo ausente (plano mínimo ou de emergência) significa "não disse".
- **Objetivo:** a escolha fica em `Goal.skillsDoPlano`, na coluna nova `skills_do_plano` (JSON), e sobrevive a reinício. O plano adotado grava as skills (inicial, replano e troca de marco). Quando o planejador não diz nada, ficam as do plano anterior.
- **Passo:**
  - `GoalExecutionLoop` passa `skillsDoObjetivo` no contexto do passo.
  - O `AgentLoop` põe o corpo inteiro das escolhidas logo depois da lista de títulos, como bloco fixo durante o plano (cacheável) e sem o teto de 500 do `[HABILIDADES]`. O log é `[SKILLS-DO-OBJETIVO]`.
  - `carregar_ferramenta` com o nome de uma delas responde "já estavam disponíveis" e não manda o texto de novo.
- **Saíram:**
  - `AgentLoop.getSkillContextForQuery` e a chamada dele no `GoalOrchestrator`. Fica só a limpeza (`setSkillContext('')`), para as dicas do RiskAnalyzer de um goal anterior não passarem para o próximo.
  - A "descoberta" por gatilho do Q1 (`contextualize`), que dizia ao planejador que "as instruções delas já estão no contexto". Com a mudança, isso deixaria de ser verdade.
  - `discoverSkills` ficou sem chamador em produção. Sai junto com a revisão dos gatilhos.

**Custo:** a lista de títulos no plano e no replano (~6,3 mil caracteres com 67 skills) no lugar dos nomes. Do outro lado, cada passo recebe o corpo das escolhidas uma vez por volta, no lugar de nada. Antes, o modelo carregava por conta própria, com uma volta a mais.

**Continua entrando sem pedir:**
- as dicas do `RiskAnalyzer` no replano (`skillHints` por gatilho, `[BLOCK-HINT]`);
- a busca semântica na memória do Q1 (`Contexto da memória (relevante ao objetivo)`), que vai para o planejador.

Ficam fora desta etapa.

**Achado fora do escopo, não corrigido:** `plan()` e `replan()` devolvem só `{ steps, strategy }` e descartam o `successCriteria` e o `adjustedRoadmap` que `parsePlanResponse` lê do JSON do planejador.
- Os critérios escritos pelo modelo nunca chegam ao `GoalExecutionLoop`, que só tem os garantidos pelo sistema (entrega, contrato de resposta).
- O ajuste de roadmap nunca acontece.
- Ligar isso muda a validação dos objetivos; a decisão fica com a operadora.

### Etapa 4 do incremento 4 — instância isolada, modelo local (17/12/2026)

Modelo: Qwen4-35B-A3B UD-Q4_K_XL no Strata (proxy 8090, raciocínio ligado), escolhido pela operadora. Sem nuvem: o único provedor ativo da instância era o local. Instância isolada, com porta, banco, workspace e cópia das 67 skills próprios.

Pedido: organizar uma pasta com 8 documentos soltos em subpastas numeradas por assunto, sem apagar nada.

| O que se mediu | Resultado |
|---|---|
| Escolha no plano | `[SKILLS-DO-PLANO] escolhidas=organizar-pasta-documentos-soltos-windows`: a skill certa, entre 67. |
| Passo do agente | `[SKILLS-DO-OBJETIVO] … chars=3894`: o texto da skill chegou nos dois passos de agente (plano e replano), sem `carregar_ferramenta`. |
| Replano | Houve 1 replano: a 1ª resposta afirmou uma organização que não tinha acontecido, e o juiz de conclusão pegou. O replano manteve a mesma skill. |
| Persistência | `skills_do_plano = ["organizar-pasta-documentos-soltos-windows"]` no banco. |
| Resultado em disco | 8 de 8 arquivos em 4 subpastas, nenhum solto na raiz, nada apagado. Ficou uma subpasta vazia, `05_Outros`. |
| Custo | 20 chamadas, ~80 mil tokens de entrada e ~38 mil de saída, em ~7 min. Plano: 8,8 mil de entrada; replano: 8,6 mil. |

**Achados fora do incremento, registrados:**
- O primeiro plano usou a ferramenta `organize_workspace` em vez do procedimento da skill. O passo de resposta afirmou o que não aconteceu.
- A resposta final ao usuário ainda diz "o próximo passo do plano é enviar o relatório". É linguagem interna (D3/D4 do texto durante objetivos).
