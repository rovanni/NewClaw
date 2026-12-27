# Diretriz Permanente de Arquitetura

A partir de 2026-07-13, toda mudança arquitetural neste projeto segue obrigatoriamente o processo abaixo antes de qualquer implementação. Objetivo: evitar que uma boa ideia seja implementada antes de ser suficientemente criticada.

Origem: Sprint R1/R2 (`docs/sprints-r1-r7-2026-07-13/AUDITORIA_PIPELINE_ARTEFATOS_SPRINT_R1_2026-07-13.md`, `docs/sprints-r1-r7-2026-07-13/ANALISE_ARQUITETURAL_COGNITIVE_ENVELOPE_SPRINT_R2_2026-07-13.md`).

## Princípio fundamental

Nunca implemente a primeira solução encontrada. Toda proposta arquitetural é apenas uma hipótese inicial — antes de implementar, tente prová-la errada. Se existir uma solução melhor, mais simples, mais elegante ou mais consistente com a arquitetura do Cognitive Kernel, ela deve ser preferida.

## Processo obrigatório

Aplica-se a qualquer mudança que introduza um novo conceito arquitetural, um novo objeto/serviço central, ou altere como múltiplas camadas se comunicam. Não se aplica a correções pontuais de bug isoladas (essas seguem [[feedback_correcoes_pontuais]] — mapear o entorno antes de mudar, mas sem exigir as 5 fases completas).

### Fase 1 — Compreensão
Antes de sugerir qualquer alteração:
- compreender completamente o problema e identificar sua causa raiz;
- verificar se já houve tentativa anterior semelhante (buscar no histórico do git e nas memórias do projeto);
- levantar decisões arquiteturais relacionadas;
- localizar bugs históricos que possam estar conectados.

Nenhuma solução deve ser proposta antes dessa análise.

### Fase 2 — Crítica da hipótese
Assuma que a proposta inicial pode estar errada. Procure deliberadamente:
- inconsistências, casos extremos, regressões possíveis;
- conflitos com decisões anteriores do projeto;
- aumento de complexidade, acoplamentos desnecessários;
- risco de criar um novo "God Object";
- alternativas mais elegantes.

O objetivo desta fase é encontrar motivos para NÃO implementar a ideia.

Quando a proposta envolver avaliação, classificação, sucesso, falha, relevância, intenção,
grounding ou recuperação, esta fase só está completa depois de responder o questionário de
`docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md` — `PERGUNTA → RESPONSABILIDADE →
EVIDÊNCIA → AUTORIDADE → ESTADO → CONSUMIDOR`, antes de qualquer discussão sobre mecanismo. Sem
esses seis demonstrados, não prosseguir. "Devemos usar regex ou LLM?" não é uma pergunta válida
para iniciar uma investigação.

### Fase 3 — Pesquisa de alternativas
Responder sempre:
- Existe uma solução mais simples?
- Existe um padrão conhecido da engenharia de software (sistemas distribuídos, bancos de dados, compiladores, sistemas operacionais, redes, arquitetura orientada a eventos, DDD etc.) que resolve isso?
- Existe decisão anterior do projeto que torna a proposta inadequada?
- Existe solução que elimine uma classe inteira de bugs, em vez de corrigir um caso específico?

Apresentar todas as alternativas relevantes, com vantagens, desvantagens e trade-offs.

### Gate obrigatório — Extensão antes de Criação (Tool / Skill / Script)

Origem: auditoria "Self Review Visual" (2026-07-23). A primeira proposta arquitetural passou
pelas Fases 1-3 normalmente e mesmo assim propôs 3 arquivos novos (`scripts/screenshot.js`, uma
Tool nova, uma Skill nova). Numa segunda passada adversarial obrigatória, os três se revelaram
desnecessários: já existia uma versão quase completa de cada um no repositório
(`scripts/html2pdf.sh`, `processVision()` + `read_document.ts`, `skills/content-validator/SKILL.md`).
A pergunta "existe solução mais simples?" da Fase 3 já existia, mas respondida em abstrato não foi
suficiente — só funcionou quando aplicada arquivo por arquivo, de forma falseável.

Sempre que uma proposta incluir uma nova **Tool** (`ToolExecutor` em `src/tools/`), uma nova
**Skill** (`skills/*/SKILL.md`) ou um novo **Script** (`scripts/*.sh`/`.js` chamado por
`exec_command`), a Fase 3 só está completa depois de responder, para CADA arquivo novo proposto:

1. Este arquivo realmente precisa existir? (SIM/NÃO)
2. Existe alguma implementação já presente no NewClaw que resolve parte disso? Nomear o arquivo exato.
3. Existe uma extensão pequena em código/skill/script já existente que elimina a necessidade deste arquivo?
4. Se, mesmo assim, o arquivo for inevitável — provar por quê (o que ele faz que nenhuma extensão
   pequena de algo já existente conseguiria fazer).

Só prosseguir para a Fase 4 com os arquivos que sobrarem depois desse filtro. Arquivo eliminado
neste gate não entra em "arquivos afetados" como arquivo novo — vira edição de um arquivo existente.

**Por que isso importa mais do que parece:** é exatamente esse tipo de crescimento incremental —
cada capacidade nova ganhando sua própria Tool/Skill/Script "porque é o padrão", sem checar
primeiro o que já existe — que transforma um projeto com poucos componentes bem entendidos num
sistema com dezenas de arquivos quase-duplicados, cada um levemente diferente do outro, nenhum
claramente responsável por nada. Cada arquivo novo precisa justificar a própria existência.

### Fase 4 — Síntese
Após criticar as alternativas, apresentar uma recomendação: por que foi escolhida, por que as demais foram descartadas, quais riscos permanecem, quais hipóteses ainda não foram comprovadas. Não esconder limitações.

### Fase 5 — Validação
Antes de implementar, responder:
- A proposta é baseada em evidências reais do projeto ou apenas em hipótese?
- Resolve um problema estrutural ou só um sintoma?
- Reduz a complexidade total do sistema?
- Elimina múltiplas fontes de verdade?
- Mantém a filosofia do Cognitive Kernel?
- Pode ser implementada incrementalmente?
- Pode ser revertida facilmente caso falhe?

Só implementar se todas as respostas forem satisfatórias.

## Implementação

Só começar quando: nenhuma alternativa significativamente melhor tiver sido encontrada; a arquitetura estiver suficientemente amadurecida; os riscos estiverem documentados; existir plano incremental de migração; existirem critérios objetivos de sucesso. Havendo dúvida arquitetural relevante, interromper a implementação e continuar a investigação.

## Validação Progressiva

Para toda mudança arquitetural relevante (mesmo critério de escopo da Fase 1), a validação segue quatro etapas obrigatórias, nesta ordem, antes de considerar a mudança pronta para merge:

1. **Testes unitários** — funções isoladas, sem I/O real.
2. **Testes de regressão** — os testes que a mudança alcança, incluindo os casos novos que a cobrem, mais
   `npx tsc --noEmit`. A escolha é do executor, nunca de memória: `npm run test:regression -- --afetados`
   (`scripts/testes-afetados.cjs`: imports, quem cita o arquivo pelo nome, o que cada teste leu na última suíte
   completa; na dúvida, o teste roda). Escolhidos de cabeça no PR #28, o S57 ficou de fora e quebrou nos quatro jobs.
   O CI faz o mesmo em todo PR, em Windows e Ubuntu e em duas versões do Node; a suíte completa roda no CI a cada
   push no main, logo depois do merge. Decisão da operadora em 30/10/2026, para economizar tempo: uma quebra fora do
   que o PR alcança aparece no main, não no PR. Localmente, a suíte inteira só roda quando o próprio `--afetados`
   a pede (mudança no executor, nas dependências ou no CI).
3. **Testes end-to-end sintéticos** — fluxo completo do componente, com dependências externas (LLM, HTTP, filesystem) mockadas.
4. **Execução em ambiente real** — app real rodando, LLM real, HTTP real, planner real, filesystem real. Numa instância isolada (porta/DB/workspace separados de qualquer processo em uso), nunca contra dado de produção.

Só considerar uma mudança validada depois da etapa 4. Etapas 1-3 continuam necessárias — não são substituídas pela 4, são complementares (guarda contra regressão futura; a etapa 4 sozinha não é repetível/barata o suficiente para rodar a cada mudança pequena no futuro).

**Por que a etapa 4 é obrigatória, não opcional:** duas evidências concretas, não hipotéticas, do próprio histórico deste projeto:
- `SessionTranscript.migrateLegacyColonPath` (`project_session_bugs_jul2026_am`, memória): passou em teste de regressão e `tsc --noEmit`, mas falhava de verdade em runtime (`fs.renameSync` retorna `EINVAL` ao mover de uma NTFS Alternate Data Stream no Windows) — só descoberto rodando contra uma cópia de dado real.
- `resolveArtifactPathFromEvidence` (Sprint R1-R7, piloto de resolução de `file_path`, 13/07/2026): passou 100% num teste de regressão com LLM mockado à mão — mas o mock foi escrito pela mesma pessoa que escreveu o fix, com a extensão de arquivo já certa. Rodando a app real contra um LLM real (Ollama), um replan real e espontâneo expôs que o código escolhia um script-fonte (`.py`) em vez do arquivo pedido (`.txt`).

Em ambos os casos, a causa nunca foi falta de rigor no teste — foi que o teste testava a implementação do jeito que o autor a entendia, não o comportamento real do sistema (SO, filesystem, LLM) sob o qual ela roda. Mock e código compartilham o mesmo ponto cego.

**Como aplicar:** ao terminar a implementação de uma mudança arquitetural relevante, antes de declarar concluído ou abrir PR — subir a app de verdade (`ts-node src/index.ts` ou equivalente) numa instância isolada, dirigir via HTTP/CLI real o fluxo que a mudança afeta, com o LLM real configurado (não mockado), e observar o resultado real. A skill `verify` do Claude Code é o mecanismo indicado para isso quando disponível.

**Armadilha conhecida ao subir a instância isolada** (08/08/2026): rodando `ts-node` a partir de um
diretório **fora do repositório** — que é o normal, já que a instância isolada tem workspace e `data`
próprios — o `ts-node` procura o `tsconfig.json` a partir do `cwd`, não o encontra, cai nos padrões
próprios e liga `noImplicitAny`. O boot morre com dezenas de `TS7006: Parameter implicitly has an
'any' type` em `AgentController.ts` e outros, **enquanto `npx tsc --noEmit` dentro do repositório
passa normalmente**.

É configuração, não código — mas parece exatamente o contrário, e já custou uma investigação falsa
sobre o produto. Exportar `TS_NODE_PROJECT` apontando para o `tsconfig.json` do repositório resolve;
`TS_NODE_TRANSPILE_ONLY=true` é conveniência, pulando a checagem de tipos que o `tsc --noEmit` já
fez. Registrado aqui, e não só na skill, porque quem tropeça nisto pode não estar usando a skill.

## Princípio da Preservação do Raciocínio

Origem: auditoria do padrão "Evidence Providers" (2026-07-23) — mapeamento de todos os
componentes que alimentam `GoalPlanner` (`CapabilityRegistry`, `SkillLoader`, `MemoryManager`,
`ReflectionMemory`, `StrategyDiversityGuard`, `GoalProgressModel`, e o caso pendente `CaseMemory`).

**Componentes determinísticos devem fornecer fatos, restrições e garantias ao agente, mas nunca
substituir seu processo de raciocínio — exceto quando houver requisito explícito de segurança,
integridade ou conformidade.**

### O que isso significa na prática

Um componente determinístico está OK quando entrega texto/dado para a chamada de LLM ponderar,
sem decidir por ela — é o que os 6 componentes acima já fazem hoje: cada um aplica seu próprio
filtro/threshold internamente (ex: `ReflectionMemory.buildContextHint()` só surge com
`failure_rate >= 0.30`), mas o resultado sempre vira um bloco de texto concatenado no prompt —
nunca um `if` em TypeScript que decide o rumo do plano. `CaseMemory.ts:432` e `:477` documentam
essa fronteira quase literalmente: *"NÃO gera plano, NÃO define estratégia... NÃO filtra, NÃO
reordena, NÃO combina score em score único"*.

Um componente determinístico está violando o princípio quando decide sozinho, sem passar pela
chamada de LLM, "o que fazer" diante de uma situação ambígua — mesmo que a decisão pareça
razoável — sem que exista uma justificativa de segurança/integridade/conformidade nomeável.

### Exceção legítima — quando um componente PODE decidir sozinho

Só por segurança/integridade/conformidade, nunca por conveniência ou para economizar uma chamada
de LLM. Precedentes reais já existentes no projeto:

- `RiskAnalyzer`/`isDestructive()` (`server_config.ts`) — bloqueio absoluto de padrões
  catastróficos (`rm -rf /`, `shutdown`, `mkfs`), em todos os modos, sem exceção. Decisão binária
  de segurança, não de estratégia.
- `ReflectionMemory.findHardConstraints()` — **só os fatos de ambiente** (PEP 668, `venv`
  indisponível) podam o passo que os viola. Em GOD mode a constraint é registrada mas marcada
  `[CONSTRAINT-BYPASSED]`, sem enforcement — o sistema nunca tira a autonomia final do operador
  que escolheu explicitamente mais risco.

Até 01/12/2026 a mesma consulta também transformava "essa tool falhou ≥90%, evite" em poda — a
mistura de segurança com estratégia que esta seção registrava como tensão. A ADR-047 desfez a
mistura: a taxa de falha da ferramenta é evidência para o Planner (plano e replano), não poda. O
caso que a expôs: duas recusas de argumento (nada executado) contaram como falha, e a poda,
além de travada em si mesma, só chegava ao plano quando o revisor LLM também ajustava.

### Violação já identificada, não corrigida (débito conhecido)

A mesma auditoria encontrou que parte de `GoalPlanner.ts` (`buildReplanPrompt`) já viola este
princípio: `pipVenvLoopDirective`, `execCommandBanDirective`, `contentStubDirective`,
`implementDirective` são heurísticas regex embutidas diretamente no Planner (não um componente
separado com threshold nomeado), com linguagem de regra dura ("será bloqueado automaticamente",
"será descartado automaticamente") — nem fato para o LLM ponderar, nem constraint de segurança
explícita como PEP 668. Registrado aqui como débito conhecido, fora do escopo desta diretriz
corrigir agora.

### Como aplicar

Na Fase 2 (Crítica da hipótese) de qualquer proposta que introduza um componente determinístico
influenciando o comportamento do agente, perguntar explicitamente: **esse componente está
fornecendo evidência para o Planner decidir, ou está decidindo por ele?** Se está decidindo,
existe uma justificativa de segurança/integridade/conformidade explícita e nomeável (como
`isDestructive()` ou o corte de 90% do `ReflectionMemory`)? Se não houver, a proposta deve ser
redesenhada para devolver fato/texto em vez de decisão.

## Princípios formalizados (Milestone C1)

Os princípios abaixo, nascidos das auditorias de 2026-07-23/24 e das que se seguiram, têm
documento normativo próprio em `docs/ARCHITECTURE/` — leitura obrigatória antes de propor qualquer
componente novo de conhecimento ou decisão. O índice completo, com a pergunta que cada um responde,
está em `docs/ARCHITECTURE/README.md`:

- **Evidence Provider Pattern** (`docs/ARCHITECTURE/EVIDENCE_PROVIDER_PATTERN.md`) — mecanismo
  concreto pelo qual o Princípio da Preservação do Raciocínio (acima) se realiza: componentes de
  conhecimento produzem texto para o Planner ponderar, nunca decidem por ele, exceto as duas
  exceções nomeadas ali (Seção 7).
- **Separação Distribuído × Aprendido** (`docs/ARCHITECTURE/SEPARACAO_DISTRIBUIDO_APRENDIDO.md`)
  — conhecimento versionado em código-fonte (`KNOWN_DEPS`) e conhecimento aprendido em runtime
  (`ReflectionMemory`, `CaseMemory`, `OperationalKnowledge`) são categorias físicas distintas;
  travessia de uma para outra exige revisão humana (PR), nunca é automática.
- **Nunca Adivinhar** (`docs/ARCHITECTURE/NUNCA_ADIVINHAR.md`) — diante de um dado necessário que
  não foi observado ou configurado explicitamente, o comportamento correto é reportar ausência,
  nunca inferir um valor plausível e apresentá-lo como fato.
- **Ferramentas de Entrega** (`docs/ARCHITECTURE/FERRAMENTAS_DE_ENTREGA.md`) — toda ferramenta cujo
  propósito é entregar conteúdo ao usuário (`send_audio`, `send_document`, `send_image`, e futuras
  como `send_email`) devolve no `output` o **conteúdo entregue**, nunca o recibo da operação;
  status e diagnóstico pertencem ao log. Nasceu de uma entrega por áudio cuja resposta textual era
  a mensagem interna do mecanismo de deduplicação — quem não pudesse ouvir ficava sem resposta.
- **Pipeline de Curadoria de Dependências**
  (`docs/ARCHITECTURE/PIPELINE_CURADORIA_DEPENDENCIAS.md`) — o processo oficial (Sprints 007-009)
  pelo qual conhecimento sobre instalação cross-platform entra em `KNOWN_DEPS`: pesquisa (Skill
  `dependency-curator`, assíncrona, fora do caminho de execução de goals) sempre separada de
  execução (Runtime — `GoalEvaluator`/`resolveInstallCommand`/`EnvironmentProbe` — nunca pesquisa,
  só consome catálogo já validado por PR humano).
- **Soberania da Configuração do Usuário** (`docs/ARCHITECTURE/SOBERANIA_DA_CONFIGURACAO.md`) —
  quando o usuário declara explicitamente qual recurso usar, nenhum componente o substitui sem que
  a troca seja permitida pela política declarada **e** visível no resultado entregue. Não vale para
  ausência de configuração (isso é `NUNCA_ADIVINHAR`), nem para recusa por segurança (isso é
  `ADR-005`). Nasceu de um turno que pediu modelo local e recebeu resposta de nuvem sem aviso, e de
  uma busca em instância local que, fora do ar, ia para um servidor público de terceiros.
- **Responsabilidade antes do Mecanismo**
  (`docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md`) — antes de escolher COMO uma
  decisão será implementada, define-se QUAL responsabilidade tem autoridade para tomá-la:
  `PERGUNTA → RESPONSABILIDADE → EVIDÊNCIA → AUTORIDADE → ESTADO → MECANISMO`, nessa ordem, com o
  mecanismo por último. Contém o questionário obrigatório de sete pontos (sem os seis primeiros
  demonstrados, não implementar), a distinção **determinismo valida / LLM interpreta** como passo
  6, a proibição de usar regex como interpretador semântico, a proibição de trocar só o mecanismo
  mantendo o estado errado, a regra de evidência (`LLM + evidência insuficiente` não é solução),
  a proibição de encadear avaliadores que se corrigem, a regra de custo (substituir, nunca somar)
  e a regra da escalada (exceção para exceção → trocar a fonte do sinal). O incidente River está
  registrado ali como exemplo canônico — não como justificativa: a regra vale independentemente
  dele.
- **Localidade da Recuperação** (`docs/ARCHITECTURE/LOCALIDADE_DA_RECUPERACAO.md`) — políticas de
  recuperação vivem na mesma camada em que a falha pode ocorrer, e precisam ser **alcançáveis** no
  instante da falha. Nasceu do `CognitiveKernelGate`: degradação graciosa correta, documentada e
  testada, que nunca executava porque o `import` era estático e a falha acontecia em tempo de
  compilação. Vale também para o **diagnóstico** — quem não alcança o sinal que classifica a causa
  deve reportar indeterminação, nunca escolher a mais provável.
- **Informação Completa para Decidir** (`docs/ARCHITECTURE/INFORMACAO_COMPLETA_PARA_DECIDIR.md`) — toda
  chamada em que o LLM decide recebe o que um humano competente precisaria para tomar a mesma decisão: a pergunta
  explícita, o objeto julgado inteiro, a fonte de verdade inteira, o pedido do usuário íntegro quando a pergunta
  depende dele e o contexto que muda a resposta. Proíbe cortar o objeto julgado, cortar contexto sem declarar,
  resumo no lugar do original e heurística escolhendo o que o LLM vê; sem orçamento para o necessário, o resultado
  é "não avaliável". Cobrado por recenseamento (`S356`: todo ponto de decisão do LLM consta no registro com o que
  recebe) e medido no uso real pelo campo `faltou` dos avaliadores. Nasceu do mapeamento de 08/10/2026: juiz sem o
  pedido, replanejamento e revisão de risco sobre um resumo de 300 caracteres, validador lendo 600 caracteres
  escolhidos por palavra-chave.
- **Quando Extrair Duplicação / Single Authoritative Knowledge**
  (`docs/ARCHITECTURE/QUANDO_EXTRAIR_DUPLICACAO.md`) — diante de código duplicado, extrair só
  quando os dois testes passam: (1) existe pelo menos um sinal de conhecimento compartilhado que
  pode divergir (comportamento, regra de negócio, divergência já observada, risco concreto,
  manutenção conjunta, ou representação do mesmo fato) — não só semelhança textual; e (2) a
  extração cria um módulo-folha neutro que os dois lados importam, nunca um lado importando o
  outro. Nem DRY sempre, nem duplicação sempre aceitável. Nasceu do Dashboard (24/08/2026):
  `LocalModelWizard.js`/`ConfigWizard.js` duplicavam a renderização da lista de modelos locais
  (já causou um bug visual — extraído para `LocalModelPickList.js`), mas mantinham `formatBytes()`
  duplicado por valor (sem lógica — extrair criaria um wizard importando o outro, à toa).
  Confirmado como padrão recorrente, não caso isolado, por investigação dedicada: **6 casos
  adicionais** de duplicação que já causou divergência real e datada, em camadas diferentes do
  sistema (retry de anexo — RFC-004; catálogos de dependências — auditoria 26/07; entrega de goal
  cru — goal 14/08; regex de comando destrutivo; prefixo `$` duplicado em crypto — goal 14/08) —
  ver Seção 5 do documento para citações e arquivos exatos.
- **Reutilização Antes da Criação (ARCH-REUSE-001)**
  (`docs/ARCHITECTURE/REUTILIZACAO_ANTES_DA_CRIACAO.md`) — nenhum agente deve criar novo
  componente, serviço, módulo, mecanismo ou abstração sem antes investigar as soluções existentes
  no repositório e avaliar sua adequação. Ordem de preferência: (1) reutilizar; (2) adaptar;
  (3) refatorar com justificativa técnica; (4) desenvolver novo apenas quando as alternativas forem
  insuficientes ou houver superioridade demonstrada por evidências. Incorporado à Regra 12 de `AGENTS.md`.
- **Tratamento de Defeitos** (`docs/ARCHITECTURE/TRATAMENTO_DE_DEFEITOS.md`) — todo defeito encontrado é investigado, de
  qualquer gravidade, e corrigido na origem; adiar exige motivo técnico e plano de resolução; nada que falhou, foi ignorado ou
  não foi executado é relatado como aprovado. Incorporado à Regra 13 de `AGENTS.md`.

## Filosofia do projeto

Prioriza: simplicidade arquitetural, baixo acoplamento, conceitos universais, evolução incremental, decisões fundamentadas em evidências, documentação antes da implementação. Elegância arquitetural é mais importante que velocidade de implementação. Sempre preferir eliminar a causa estrutural em vez de corrigir sintomas isolados.
