/**
 * domainTypes — Modelo de domínio do Goal-Centered Cognitive Runtime, compartilhado
 * entre `loop/` (orquestração) e `memory/` (aprendizado). Nenhuma das duas camadas
 * "possui" este modelo sozinha — ambas o consomem, então ele mora em um local neutro
 * (ARCH-004 do backlog arquitetural).
 *
 * `loop/GoalTypes.ts` re-exporta tudo daqui para não quebrar os consumidores
 * existentes dentro de `loop/`; os tipos de execução específicos de `loop/`
 * (CycleResult, GoalResult, StepEvaluation, GoalProgressModel etc.) continuam
 * definidos lá, pois não são consumidos por `memory/`.
 */

// ── Status ────────────────────────────────────────────────────────────────────

export type GoalStatus =
    | 'active'       // objetivo vivo, aguardando próxima ação
    | 'executing'    // ciclo de execução em andamento
    | 'blocked'      // blocker detectado, aguardando replan ou auth
    | 'replanning'   // GoalPlanner calculando nova estratégia
    | 'completed'    // objetivo atingido com sucesso
    | 'failed'       // budget esgotado, sem progresso possível
    | 'abandoned';   // cancelado pelo usuário ou TTL expirado

/** Motivo gravado quando o usuário manda parar (`cancelActiveGoal`). Comparado por identidade: parar a pedido não é falha. */
export const MOTIVO_CANCELADO_PELO_USUARIO = 'Goal interrompido: cancelado explicitamente pelo usuário.';

// ── Blockers ──────────────────────────────────────────────────────────────────

export type BlockerKind =
    | 'missing_tool'         // tool não encontrada no sistema (ex: pdftotext) — veja needs_dependency para deps instaláveis
    | 'dependency_missing'   // dependência do sistema não instalada (pandoc, ffmpeg, etc.)
    | 'missing_permission'   // tool requer autorização explícita do usuário
    | 'tool_error'           // tool existe mas falhou repetidamente
    | 'context_insufficient' // informação insuficiente para prosseguir
    | 'goal_ambiguous'       // intenção do usuário está ambígua
    | 'environment_limit'    // limitação do sistema (sem internet, sem disco)
    | 'goal_incomplete'      // todos os steps rodaram mas LLM validou que o objetivo não foi atingido
    | 'repeated_tool_call'   // mesma tool chamada com mesmos args múltiplas vezes — loop sem progresso
    | 'placeholder_path'         // step contém path placeholder (ex: "caminho_do_arquivo_identificado")
    | 'hallucinated_tool'        // tool gerada pelo LLM não existe no ToolRegistry
    | 'partial_success'          // entregável existe mas pode não ser o formato ideal
    | 'workspace_missing'        // step precisa de contexto do workspace que não foi coletado
    | 'required_artifact_missing'  // artefato obrigatório existe mas está vazio — goal de modificação não pode prosseguir
    | 'semantic_mismatch'          // tool retornou sucesso mas output não é relevante para a intenção do step
    | 'content_stub'               // step write gravou placeholder em vez de conteúdo real — usar AgentLoop para síntese
    | 'grounding_blocked'          // issue 049: barreira de groundedness (ADR-010 C1) não autorizou a resposta do step
    | 'invalid_args'               // ADR-047: o despacho recusou os argumentos pelo esquema — a ferramenta NÃO rodou (não é falha dela)
    | 'user_supplement';           // NÃO é falha: usuário mandou info adicional durante a execução (ver GoalOrchestrator.trySupplementActiveGoal) — dispara replan levando em conta, sem registrar como falha de tool/step

export interface GoalBlocker {
    kind: BlockerKind;
    /** Nome da tool/step que falhou (ex: 'exec_command') — NUNCA o nome da dependência ausente. */
    toolName?: string;
    /**
     * Nome normalizado da dependência/binário ausente (ex: 'yq'), só presente quando
     * kind === 'missing_tool' e a extração teve sucesso. Distinto de `toolName`: um
     * exec_command com binário 'yq' ausente tem toolName='exec_command' e
     * missingDependency='yq' — os dois nunca compartilham o mesmo significado.
     */
    missingDependency?: string;
    /**
     * Texto para o PRÓXIMO CICLO DO LLM REPLANEJADOR (`GoalPlanner.buildReplanPrompt`, "BLOCKER
     * ATUAL") — pode conter jargão interno (retryBudget, nome de mecanismo, instrução imperativa
     * tipo "[BONUS REPLAN] Complete APENAS X"). NUNCA lido diretamente por texto voltado ao usuário
     * final — ver `userSummary` (issue 030). Continua sendo o único campo que `GoalPlanner` lê.
     */
    description: string;
    /**
     * Texto alternativo, compreensível para o USUÁRIO final, sem jargão de replanejamento/retry —
     * issue 030. Opcional: quando ausente, `description` já era adequada para o usuário (a maioria
     * dos blockers é — ex. "Ferramenta 'X' não encontrada no sistema") e continua sendo usada como
     * está. Só os produtores cujo `description` mistura instrução interna precisam preenchê-lo.
     * Único consumidor: `GracefulDeliveryOrchestrator.buildFailureMessage()` ("O que faltou").
     */
    userSummary?: string;
    /**
     * Manchete de atenção para o topo da mensagem de falha (com ⚠️), quando quem registrou o bloqueio tem um fato
     * estruturado que o usuário precisa ver antes de tudo — hoje, o limite de uso do provedor (HTTP 429; produção,
     * 14/12/2026: a usuária recebeu duas falhas sem perceber que era o limite). Único consumidor:
     * `GracefulDeliveryOrchestrator.buildFailureMessage()`.
     */
    alerta?: string;
    /** Ações sugeridas — GoalPlanner usa isso como input para replan */
    suggestedActions: string[];
    detectedAt: number;
}

// ── Success Criteria (checklist de conclusão) ─────────────────────────────────

/**
 * Tipo de verificação determinística que prova que um critério foi cumprido.
 *
 * - tool_succeeded            → algum attempt com toolName teve result='success'
 * - output_not_contains       → o output de um attempt bem-sucedido NÃO contém `value`
 * - output_contains           → o output de um attempt bem-sucedido contém `value`
 * - file_exists               → exec_command retornou output não-vazio (arquivo encontrado)
 * - pending_send_verified_on_disk → ARCH-018: todo step `send_document` ainda pendente do plano
 *   atual aponta para um arquivo que já existe no disco, com tamanho e tipo esperados — checagem
 *   DIRETA de disco (`fs.statSync`), sem depender de nenhum `GoalAttempt` como evidência
 *   indireta (diferente de `file_exists`, que checa attempt — não intercambiáveis, ver
 *   `docs/issues/010-arch018-file-exists-checks-attempts-not-disk.md`). Alvo dinâmico por
 *   design (reavalia `goal.currentPlan` a cada chamada, mesmo padrão já usado por
 *   `tool_succeeded` contra `goal.attempts`, que também cresce entre avaliações).
 * - response_produced → Sprint de Response Contract (investigação "User Request → Validated
 *   Response → Delivery"): DELIBERADAMENTE não tem verificação determinística de satisfação —
 *   nenhum branch de `evaluateCriteria()` jamais marca este check como `'met'`. Sua única função
 *   é ser um GATE estrutural: a presença deste critério em `goal.successCriteria` impede que o
 *   checklist determinístico feche `achieved=true` sozinho (porque `allMet` exige TODOS os
 *   critérios `'met'`, e este nunca fica), forçando a passagem pelo validador LLM de
 *   `validateGoalCompletion()` — o único lugar que já pergunta, em linguagem natural, se o
 *   entregável esperado foi produzido. Não é uma checagem de qualidade textual (proibido: regex,
 *   palavra-chave, tamanho, idioma) — é só a declaração estrutural "este Goal promete uma
 *   resposta ao usuário", emitida pelo próprio `GoalPlanner` (mesmo mecanismo já usado para os
 *   outros checks, sem chamada de LLM nova). Ver `docs/ARCHITECTURE/RESPONSABILIDADE_ANTES_DO_MECANISMO.md`
 *   — "determinismo valida existência, LLM interpreta significado".
 * - delivery_not_silently_abandoned → campanha "O8 — Contrato de Modalidade" (2026-08-16): mesmo
 *   GATE estrutural que `response_produced`, para a metade complementar do problema. `response_produced`
 *   protege a promessa de RESPOSTA (persiste entre replans via `preservedCriteria`); nada protegia a
 *   promessa de ARTEFATO (`tool_succeeded(send_document|send_audio)`), porque `ensureDeliverySuccessCriteria`
 *   recalcula esse critério do zero a cada replan A PARTIR DO PLANO FINAL — por design (um replan que
 *   legitimamente abandona `send_document` não deve deixar o goal preso exigindo uma tool que a
 *   estratégia atual nem usa mais). O efeito colateral: se `send_document`/`send_audio` esteve em
 *   QUALQUER geração anterior do plano (`Goal.deliveryToolsEverPromised`) e a geração atual não o
 *   contém mais, e nenhum artefato correspondente foi de fato entregue (`Goal.sentArtifacts`), nenhum
 *   critério restante força a passagem pelo validador LLM — se o resto do checklist fechar
 *   deterministicamente, `achieved=true` sai sem que `validateGoalCompletion()` jamais releia
 *   `userIntent` para notar a ausência. Não decide "foi abandono legítimo ou falha" (isso é semântico,
 *   fica com o LLM) — só garante que a pergunta chegue ao validador quando a condição estrutural
 *   (promessa anterior + ausência atual + nada entregue) é observada. Nunca fica `'met'`
 *   deterministicamente, mesma razão de `response_produced`.
 */
export type CriterionCheck =
    | 'tool_succeeded'
    | 'output_not_contains'
    | 'output_contains'
    | 'file_exists'
    | 'pending_send_verified_on_disk'
    | 'response_produced'
    | 'delivery_not_silently_abandoned';

export interface SuccessCriterion {
    id: string;
    description: string;
    check: CriterionCheck;
    /** Tool cujo attempt deve ser analisado */
    tool?: string;
    /** Texto a verificar para output_contains / output_not_contains */
    value?: string;
    /** Resultado da última avaliação determinística */
    status: 'pending' | 'met' | 'unverifiable';
    metAt?: number;
    /** Trecho de evidence que provou o critério */
    evidence?: string;
}

// ── Plan ──────────────────────────────────────────────────────────────────────

export interface PlanStep {
    id: string;
    description: string;
    toolName?: string;
    toolArgs?: Record<string, unknown>;
    /** Alternativas se este step falhar */
    fallbackSteps?: PlanStep[];
    status: 'pending' | 'executing' | 'completed' | 'skipped' | 'failed';
    executedAt?: number;
    result?: string;
    /**
     * Resultado real do `GoalAttempt` mais recente associado a este step (ARCH-007).
     * `status: 'completed'` só significa "execução terminou, não está mais pendente de
     * dispatch" — é o eixo de PROGRESSÃO do plano, não de confiança no resultado. Um step
     * pode ficar `completed` (não será redespachado) mesmo quando o attempt real foi
     * `'partial'` (ex: heurística de sucesso de baixa confiança, Sprint 0.8) — isso é
     * intencional (retry automático nesse caminho não é o design), mas antes ficava
     * invisível fora de `goal.attempts`. Este campo torna essa divergência explícita e
     * consultável em vez de acidental — consumidores que precisam da confiança real do
     * resultado (não só "terminou de rodar") devem ler este campo, não `status`.
     */
    lastAttemptOutcome?: AttemptOutcome;
    /**
     * id do `PlanStep` que gerou este step (usado hoje só por sends diferidos do AgentLoop,
     * injetados em GoalExecutionLoop.ts). Permite reconciliar retries: uma nova tentativa do
     * MESMO step de origem supera um send_document ainda pendente de uma tentativa anterior
     * do mesmo step, em vez de acumular os dois (achado real: goal_1784200808912_vw8fu,
     * 16/07/2026 — 3 arquivos .pptx enviados pra 1 pedido de "mudar as cores", um por retry).
     */
    originStepId?: string;
    /**
     * Envio adiado levado de um marco concluído para o plano do marco seguinte (índice do marco de origem). O arquivo
     * é do marco anterior: não prova nada sobre o trabalho do marco atual, então fica fora do atalho estrutural
     * `pending_send_verified_on_disk` (code-review de 18/12/2026, S540).
     */
    levadoDoMarco?: number;
    /**
     * S529 (17/12/2026, D1): etapa do agente INSERIDA por `sanitizePlanSteps` antes de um `send_audio` para escrever o
     * texto que ele fala. Ela só escreve a resposta (o envio é o passo seguinte), por isso não é obrigada a chamar
     * ferramenta. Marca estrutural: uma etapa que o planejador escreveu, mesmo alimentando o áudio, não a tem.
     */
    escreveOTextoDoAudio?: boolean;
    /**
     * S531 (17/12/2026, D2): o que a etapa faz, numa frase curta para o usuário, escrita por quem planejou (o planejador ou o
     * revisor de risco) no idioma configurado. É o que o relato de progresso mostra; `description` é instrução para o
     * executor e nunca vai ao usuário. Sem resumo, o relato diz "etapa N de M".
     */
    resumoParaOUsuario?: string;
}

// ── Attempts ─────────────────────────────────────────────────────────────────

/** Auditoria de uma mutação feita pelo ProactiveRecovery (arg mutation ou fallback tool). */
export interface ToolMutation {
    originalTool: string;
    finalTool: string;
    originalArgs: Record<string, unknown>;
    finalArgs: Record<string, unknown>;
    kind: 'arg_mutation' | 'fallback_tool';
}

/**
 * Resultado de 3 vias de uma tentativa — sucesso, falha, ou parcial (a ferramenta
 * rodou mas não satisfez completamente a intenção). Extraído como tipo nomeado
 * (S1 do roadmap de aprendizado) para que outros consumidores de "o que aconteceu"
 * — a começar pela ReflectionMemory em S2 — reusem o mesmo vocabulário em vez de
 * reinventar um enum paralelo. Nenhuma mudança de valor: os 3 literais já existiam
 * aqui, só ganharam nome.
 */
export type AttemptOutcome = 'success' | 'failure' | 'partial';

export type SubToolStatus = 'ok' | 'error' | 'incomplete';

/** ADR-061: a referência a um resultado guardado no banco (`ResultadosDeFerramenta`). */
export interface ReferenciaDoResultado {
    id: string;
    /** Caracteres guardados. */
    tamanho: number;
    /** `false`: a ferramenta foi interrompida, ou o texto passou do máximo guardado. */
    completo: boolean;
}

export interface SubToolExecution {
    seq: number;
    tool: string;
    inputKey: string;
    status: SubToolStatus;
    error?: string;
    argumentosRecusados?: true;
    /** Deu certo e pode ter mudado o que outra chamada encontra (`podeMudarOAmbiente`). Ausente = não, ou registro antigo. */
    podeTerMudadoOAmbiente?: true;
    /** ADR-061: onde ficou guardado o resultado inteiro desta chamada. */
    resultado?: ReferenciaDoResultado;
    /** O resultado curto, que não vai para o banco (ou o começo dele, com o corte dito, quando não há referência). */
    saida?: string;
    /** Código de saída, quando a chamada foi um comando. */
    exitCode?: number;
}

export interface GoalAttempt {
    id: string;
    planStepId: string;
    toolName: string;
    args: Record<string, unknown>;
    result: AttemptOutcome;
    output?: string;
    /** ADR-061: onde ficou guardado o resultado inteiro; `output` leva só um trecho. Sobrevive à pausa e ao reinício. */
    resultado?: ReferenciaDoResultado;
    /** Código de saída do comando que a tentativa rodou. Ausente: não foi um comando, ou registro anterior a 24/12/2026. */
    exitCode?: number;
    /** Um argumento veio de `{{step_N.output}}` e não é o texto original: o que foi ocultado ou se perdeu (ADR-061). */
    entradaAlterada?: string;
    error?: string;
    durationMs: number;
    executedAt: number;
    /**
     * Ciclo de execução do GoalExecutionLoop em que este attempt ocorreu.
     *
     * Preenchido nos attempts gravados DENTRO do laço (`recordFailedAttempt`, o attempt principal
     * de `dispatchToolStep` e o pseudo-attempt de entrega do AgentLoop). **Ausente** nos gravados
     * por `markStepDone` em modo 'add' — `resumeGoal()` (a autorização roda fora do laço, sem ciclo
     * corrente) e o dedup de envio diferido. Quem ler este campo deve tratar `undefined` como
     * "ciclo desconhecido", nunca como zero. Nenhum consumidor de produção o lê hoje.
     */
    cycle?: number;
    /** Descobertas feitas durante este attempt (ex: conteúdo de arquivo, estrutura detectada) */
    discoveries?: string[];
    /** Mutações aplicadas pelo ProactiveRecovery antes do resultado final */
    mutations?: ToolMutation[];
    /** Avaliação heurística do resultado */
    evaluation?: { confidence: number; reason?: string };
    /**
     * Veredito do juiz do passo (`StepSemanticValidator`) quando ele REBAIXOU esta tentativa para `partial`: o motivo e a
     * confiança, como o juiz escreveu. Gravado na própria tentativa porque a ferramenta rodou e o efeito ficou no sistema
     * (ex.: um agendamento criado com o horário errado); quem julga a conclusão do objetivo precisa ver os dois juntos.
     * Ausente = o juiz do passo não rebaixou (ou a tentativa é anterior a 18/11/2026). Separado de `evaluation`, que é a
     * avaliação heurística e alimenta `uncertainty`/ReflectionMemory.
     */
    vereditoDoPasso?: { motivo: string; confianca: number };
    /**
     * Sprint 0.10 (achado L22): id do `ExecutionTrace` do sub-turno `agentloop` que produziu
     * este attempt (quando `toolName==='agentloop'`) — correlação com `agent_traces`
     * (persistido por `AgentLoop.persistTrace`/`memory.saveTrace`), sem duplicar o conteúdo do
     * trace aqui. Ausente em attempts de tool direta (não passam por `AgentLoop`).
     */
    traceId?: string;
    /**
     * Sprint 0.10 (achado L22): nomes das tools chamadas dentro do sub-turno `agentloop`
     * (ordem de execução, só nomes — sem args/output, para não duplicar dado já coberto pelo
     * trace referenciado em `traceId`). Decompõe minimamente a "caixa-preta" do sub-turno
     * diretamente no histórico do goal, sem custo de armazenamento relevante.
     */
    subToolCalls?: string[];
    /**
     * Histórico cronológico das subchamadas de ferramenta dentro do sub-turno `agentloop`,
     * com `seq` monotônico, `inputKey` canônico e 3 estados (`ok`, `error`, `incomplete`).
     * Chamadas sem `tool_result` no trace permanecem `incomplete`.
     */
    subToolHistory?: SubToolExecution[];
    /**
     * `ADR-011`: as invocações de ferramenta do sub-turno que FALHARAM, com o erro que cada uma
     * reportou (`ToolResult.error`, sem reescrita). Fato estrutural observado, nunca veredito.
     *
     * Irmão de `subToolCalls`, e a fronteira entre os dois é o contrato: aquele diz o que foi
     * TENTADO, este diz o que FALHOU. Nenhum deriva o outro, e nenhum diz se o step deu certo —
     * isso é juízo, mora em `evaluation`.
     *
     * Deliberadamente NÃO existe um campo `success` aqui: a lista só contém falhas, e `success`
     * nomearia um juízo sobre o step, de outro dono. O contrato precisa ser incapaz de expressar
     * aprovação — é essa incapacidade que garante a separação (ADR-011 §5).
     *
     * Semântica das duas ausências, seguindo o precedente de `subToolCalls` travado em `S89.2`:
     *   ausente (`undefined`) → não houve observação (attempt que não é sub-turno agentloop)
     *   vazio (`[]`)          → houve observação e nenhuma falha REGISTRADA
     *
     * "Registrada" é literal: uma falha no fast path do AgentLoop não entra no trace (ele retorna
     * antes de gravar), então lista vazia é silêncio, nunca aval. O denominador do que foi tentado
     * continua em `subToolCalls` — só a leitura conjunta dos dois produz sentido.
     */
    subToolFailures?: Array<{ tool: string; error?: string }>;
    /**
     * Issue 057 (G3) — caminhos que o sub-turno agentloop GRAVOU com sucesso (`write`/`edit`, lidos do trace).
     * Mesma semântica de ausência de `subToolFailures`: `undefined` = não houve observação; `[]` = observado,
     * nenhuma escrita registrada. Só evidência para o StepSemanticValidator — deliberadamente separado de
     * `producedArtifactPaths`, que decide qual arquivo ENVIAR (um script auxiliar gravado competiria com a entrega).
     */
    subToolWrites?: string[];
    /**
     * Esta tentativa de tool direta deu certo e pode ter mudado o que outra chamada encontra (`podeMudarOAmbiente`): repetir
     * depois dela um comando que falhou não é a mesma tentativa. Gravado por `GoalStore.addAttempt`. Ausente = não, ou
     * registro anterior a 23/12/2026.
     */
    podeTerMudadoOAmbiente?: true;
    /**
     * ADR-028 — o que este attempt mudou nos dados do usuário (`ToolResult.alteracao`, pelo nome), inclusive quando a
     * resposta do passo foi bloqueada. A mensagem final do objetivo lista todos (`GoalExecutionLoop.buildResult`).
     */
    alteracoes?: string[];
    /**
     * ADR-028 (emenda de 26/12/2026) — o que rodou neste attempt e pode ter mudado alguma coisa (`ToolResult.execucao`), inclusive o que
     * falhou ou foi interrompido. Entra no recibo do objetivo que termina sem concluir.
     */
    execucoes?: string[];
    /**
     * Sprint R1-R7 (docs/sprints-r1-r7-2026-07-13/REVISAO_ARQUITETURAL_SPRINT_R7_2026-07-13.md): artefatos que este
     * attempt declarou ter produzido — populado por `write` (o próprio `file_path`) e por
     * `exec_command` (linhas `ARTIFACT: <path>` no stdout, verificadas contra o disco antes
     * de entrar aqui). Fonte de evidência real para `RiskAnalyzer` resolver `file_path` de
     * `send_document` no replan, em vez de inferir por proximidade sintática no JSON do plano.
     */
    producedArtifactPaths?: string[];
    /**
     * Sprint de Provenance (Modelo de Dados — Provenance + Response Contract): cópia de
     * `Goal.planGeneration` no instante em que este attempt foi criado — nunca recalculado depois
     * (imutável, mesmo espírito de `executedAt`). Resolve a ambiguidade documentada na
     * investigação: `planStepId` sozinho não é único entre gerações de plano (o LLM reusa
     * `"step_1"`/`"step_2"` em toda chamada de `GoalPlanner`, inclusive em replans) — a chave de
     * junção correta para "este attempt pertence à estratégia vigente?" é `(planGeneration,
     * planStepId)`, nunca `planStepId` isolado.
     *
     * `undefined` = attempt persistido antes desta Sprint (dado legado) — consumidores devem
     * tratá-lo como "geração desconhecida, sempre elegível", nunca excluí-lo por comparação
     * estrita (mesmo padrão de ausência-como-sinal já usado por `subToolFailures`).
     */
    planGeneration?: number;
    /**
     * ADR-047: cópia de `ToolResult.argumentosRecusados` — o despacho recusou os argumentos e a ferramenta não rodou.
     * `result` continua `'failure'` (o passo não avançou), mas a tentativa não conta como falha da ferramenta nem como
     * teste da estratégia (`StrategyDiversityGuard`). Ausente = a ferramenta rodou (ou attempt anterior a 01/12/2026).
     */
    argumentosRecusados?: true;
    /**
     * ADR-005 §8: esta tentativa é a chamada que a pessoa APROVOU dentro de uma etapa do agente e que o WorkflowEngine
     * executou (`toolName`/`args` são os da transação). A etapa continua pendente e roda de novo vendo este resultado como
     * fato dela — não como resultado de um passo anterior. Ausente = tentativa comum.
     */
    acaoAprovada?: true;
    /**
     * A ação aprovada começou e o resultado nunca chegou (o processo parou no meio). `result` é 'failure' porque não há
     * sucesso a mostrar, mas ela pode ter acontecido: ninguém deve lê-la como "não teve efeito" (ADR-057, emenda).
     */
    semResultado?: true;
    /**
     * ADR-005 §9: o pedido de aprovação que autorizou esta tentativa (`AuthTransaction.id`). A transação é apagada depois da
     * execução; o vínculo entre o pedido e o que rodou fica aqui. Ausente = tentativa comum ou anterior a 23/12/2026.
     */
    pedidoId?: string;
    /**
     * Esta tentativa é a de uma etapa que escreve a RESPOSTA ao usuário (`etapaEscreveARespostaFinal`). Depois de um replano, ela
     * é um rascunho que não concluiu o objetivo: a etapa seguinte pode lê-la, mas ela nunca vale como evidência do que afirma.
     */
    respostaAoUsuario?: true;
}

// ── Goal ──────────────────────────────────────────────────────────────────────

export interface Goal {
    id: string;                        // "goal_<timestamp>_<rand5>"
    sessionKey: string;                // "telegram:userId"
    conversationId: string;

    userIntent: string;                // texto original do usuário (≤300 chars)
    objective: string;                 // interpretação estruturada (≤500 chars)

    status: GoalStatus;
    currentPlan: PlanStep[];
    /**
     * Geração vigente do plano — 0 na criação do Goal, +1 a cada substituição TOTAL de
     * `currentPlan` (replan por blocker, ou avanço de marco em goal de construção). NUNCA
     * incrementado por ajustes que preservam o plano em vigor (retry, injeção de step de
     * dependência, enriquecimento de description, marcação de step concluído) — só quando o
     * conjunto de steps em si é descartado e substituído por um novo, de uma chamada nova de
     * `GoalPlanner`. É o lado "Goal" da chave `(planGeneration, planStepId)` — ver
     * `GoalAttempt.planGeneration`.
     *
     * Opcional no tipo (mesmo padrão de `sentArtifacts?`/`allowRoadmapAdjustment?`) para não
     * exigir que todo call site de `GoalStore.create()` passe o campo explicitamente —
     * `GoalStore` aplica o default (0) na criação e na leitura (`rowToGoal`). Em runtime, todo
     * `Goal` lido do `GoalStore` sempre tem um número real aqui, nunca `undefined`.
     */
    planGeneration?: number;
    attempts: GoalAttempt[];
    blockers: GoalBlocker[];

    toolsTried: string[];              // set de tool names já tentados
    strategiesTried: string[];        // descrições de estratégias tentadas
    sentArtifacts?: string[];         // paths de artefatos já entregues — persiste entre restarts
    /**
     * Campanha "O8 — Contrato de Modalidade" (2026-08-16): nomes de tool ⊂ {'send_document',
     * 'send_audio'} que estiveram em `currentPlan` em QUALQUER geração deste Goal (inicial ou
     * qualquer replan) — monotônico, nunca removido, só acrescentado (mesmo espírito de
     * `planGeneration`: um fato sobre o histórico, não sobre o estado atual). Usado por
     * `detectAbandonedDeliveryTools()` para saber se a geração ATUAL do plano abandonou uma
     * entrega que uma geração anterior prometeu — pergunta que `currentPlan` sozinho não
     * responde, porque só contém a estratégia vigente.
     */
    deliveryToolsEverPromised?: string[];
    /**
     * ADR-059, incremento 4: os nomes das skills que o planejador escolheu para o plano vigente (lista de títulos). O texto
     * delas vai em cada passo, sem nova escolha; o replano pode trocar. Ausente ou vazio = nenhuma (o passo ainda vê a lista
     * e pode carregar com `carregar_ferramenta`).
     */
    skillsDoPlano?: string[];
    /**
     * ADR-048: o pedido que criou este goal foi falado (`metadata.modalidade` do turno) e a resposta vai ser ouvida. Gravado
     * para valer também depois de uma aprovação (`resumeFromAuth` reconstrói o contexto do turno a partir do goal). Ausente =
     * texto, o de sempre.
     */
    modalidade?: 'fala';

    nextAction?: string;               // próxima ação calculada pelo GoalPlanner
    cycleFocus?: string;               // foco do ciclo atual (estratégia do planner, ex: "converter via pandoc")
    isConstruction?: boolean;          // true se o objetivo é classificado como construção incremental
    roadmap?: string[];                // lista de marcos (milestones) do projeto
    currentMilestoneIndex?: number;    // índice do marco atualmente ativo
    /**
     * Quando o marco atual começou (epoch ms). Os critérios de sucesso do marco são checados só com as tentativas a partir
     * daqui: um envio do marco anterior não cumpre o critério de entrega do marco novo (code-review de 18/12/2026).
     * Ausente = 1º marco ou goal sem roteiro.
     */
    marcoIniciadoEm?: number;
    allowRoadmapAdjustment?: boolean;  // true se o planner puder ajustar dinamicamente o roadmap em caso de blockers/dependências

    /** Checklist de critérios para validar conclusão do goal sem LLM. Gerado no plan inicial e preservado entre replans. */
    successCriteria: SuccessCriterion[];

    retryBudget: number;               // repetições de etapa restantes neste plano
    replanBudget: number;              // replans restantes

    confidence: number;                // 0-1: confiança de que o objetivo é alcançável

    requiresAuth: boolean;
    authorizationScope: string[];      // tools autorizadas para este goal
    pendingTxnId?: string;            // ID de AuthTransaction pendente
    /**
     * ADR-057: o goal parou porque o que falta só o usuário pode dar (senha recusada, autorização, uma escolha) — esta é a
     * pergunta que ele recebeu, escrita pelo juiz de conclusão. Presente só com status 'blocked'; a resposta retoma este
     * mesmo goal (GoalOrchestrator). Some ao entrar em estado terminal, menos quando o goal venceu à espera dela (`parada`).
     */
    perguntaPendente?: string;
    /**
     * ADR-057, emenda de 24/12/2026: a última vez que o goal parou de esperar a pessoa (prazo vencido ou reinício). Só o
     * `GoalStore` grava. Com status 'abandoned' e sem `retomadoEm`, o goal pode ser retomado; cancelado, recusado ou
     * substituído nunca tem esta marca aberta.
     */
    parada?: { desde: number; venceuEm: number; retomadoEm?: number };
    /** A ação que a pessoa aprovou e que começou: some com o pedido, quando o resultado é registrado (ADR-057, emenda). */
    acaoEmCurso?: { ferramenta: string; args: Record<string, unknown>; iniciadaEm: number; pedidoId: string };

    createdAt: number;
    updatedAt: number;
    expiresAt: number;                 // TTL: unix ms
    completedAt?: number;
}

// ── Intent (UnifiedIntentRouter) ────────────────────────────────────────────────

export type IntentCategory = 'greeting' | 'conversation' | 'information' | 'creation' | 'system_operation' | 'data_analysis' | 'memory_operation' | 'audio' | 'vision' | 'destructive' | 'confirmation' | 'rejection';

// ── Skill topic slugs (SkillLearner / UnifiedIntentRouter) ──────────────────────
//
// Achado real (26/08/2026): SkillLearner.extractPattern() classificava o texto do usuário em um
// de 7 padrões fixos via regex — uma decisão semântica ("que capacidade este pedido representa?")
// tratada como validação estrutural, proibido por RESPONSABILIDADE_ANTES_DO_MECANISMO.md. Além
// disso, o vocabulário fechado significava que, uma vez que as 7 categorias já tivessem uma skill
// ativa (como em produção, 08/2026), o mecanismo nunca mais propunha nada novo — 34 combinações
// (padrão, ferramenta) elegíveis, zero propostas em 7 semanas.
//
// Correção: UnifiedIntentRouter (que já roda um LLM por turno, para outro propósito) passa a
// também emitir um `topicSlug` livre — o LLM pode reutilizar um destes valores conhecidos (evita
// fragmentação: "crypto_price" numa ocorrência, "bitcoin_cotacao" noutra nunca acumulariam juntos)
// ou propor um slug novo para uma capacidade ainda não catalogada. SkillLearner.recordPattern()
// passa a receber esse valor já computado, em vez de recalculá-lo via regex — zero chamadas de LLM
// novas (reaproveita a classificação que já acontece), e determinismo aqui volta a ser só validação
// estrutural (formato do slug), nunca interpretação do texto do usuário.
//
// Única fonte: SkillLearner.SKILL_DEFS usa exatamente estas chaves (tipo derivado, não duplicado —
// ver S270).
export const KNOWN_SKILL_TOPICS = ['crypto_price', 'crypto_query', 'weather', 'audio_request', 'memory_write', 'memory_search', 'write'] as const;

/** Formato válido de um topicSlug — minúsculas, snake_case, 2-40 chars, começa com letra. Única
 *  fonte: UnifiedIntentRouter valida o que aceita do LLM, SkillLearner valida o que recebe do
 *  router — duas cópias divergentes aceitariam/rejeitariam valores diferentes em silêncio. */
export const VALID_SKILL_TOPIC_SLUG = /^[a-z][a-z0-9_]{1,39}$/;
