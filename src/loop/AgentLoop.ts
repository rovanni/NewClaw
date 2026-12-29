/**
 * AgentLoop — Atomic Cognition Pattern
 *
 * Unifies execution, validation, reassessment, and criticism into a single TURN.
 *
 * Delegates to:
 *   agentLoopTypes.ts    — interfaces
 *   agentPrompts.ts      — PROMPT_COMPONENTS + buildMasterPrompt()
 *   agentOutputParser.ts — sanitizeContent, parseLLMResponse, extractFinalText
 *   agentMetrics.ts      — buildLoopMetric, summarizeMetrics
 */

import { createHash } from 'crypto';
import { ProviderFactory, LLMMessage, ToolDefinition, LLMResult, MetricsSummary, ToolCall } from '../core/ProviderFactory';
import { computeDynamicTimeout } from '../shared/dynamicTimeout';
import { caracteresDasMensagens, caracteresQueCabem, DECISION_PROMPT_MAX_CHARS } from '../core/providerTypes';
import { ferramentaQueLe } from '../tools/formatosDeDocumento';
import { CognitiveWorkspace } from '../cognitive/CognitiveWorkspace';
import { SessionContext } from '../session/SessionContext';
import type { SessionKey } from '../session/SessionManager';
import { ModelProfileRegistry } from './ModelProfileRegistry';
import { UnifiedIntentRouter, IntentDecision, IntentCategory } from './UnifiedIntentRouter';
import { generationQueue, TaskPriority } from '../core/providerQueue';
import { MemoryManager, descreverNoDaMemoria } from '../memory/MemoryManager';
import { SkillLearner } from './SkillLearner';
import { AgentStateManager } from '../core/AgentStateManager';
import { extractText } from './ResponseAdapter';
import { cabecalhoDoResultado, ehMensagemInterna } from '../shared/protocolJson';
import { AuthorizationManager, textoOuLiteral } from './AuthorizationManager';
import { ProtocolParser, detectDegeneratedOutput } from './ProtocolParser';
import { createLogger } from '../shared/AppLogger';
import { intervaloDoRelatoMs, montarRelatoDoTurno } from './relatoDeProgresso';
import { gravarEfeito } from '../shared/evaluatorFlightRecorder';
import type { ValidationEngine } from '../validation/ValidationEngine';
import { obterMotor } from '../validation/motorPadrao';
import { ANALYSIS_INTENT_PATTERN } from '../shared/analysisIntentPattern';
import { ClassificationMemory } from '../memory/ClassificationMemory';
import { DecisionMemory } from '../memory/DecisionMemory';
import { traceManager, ExecutionTrace } from '../core/ExecutionTrace';
import { AgentFSM, AgentFSMEvent, type AgentFSMState } from './AgentFSM';
import { FSMHistoryStore } from './FSMHistoryStore';
import { descreverArgumentos, semSigilosos } from '../shared/argumentosDaChamada';
import type { GoalAttempt } from '../shared/domainTypes';
import { ToolRegistry, DIRECT_DELIVERABLE_TOOLS } from '../core/ToolRegistry';
import { comSegredos, validateToolArgs } from '../core/ToolRegistry';
import { isReadOnlyExecCommand } from '../tools/exec_command';
import { SkillLoader, indiceDeSkills } from '../skills/SkillLoader';
import { ContextBuilder } from './ContextBuilder';
import { ModelProfile } from './ModelProfileRegistry';
import { errorMessage } from '../shared/errors';
import type { SemanticStatusEvent } from '../shared/SemanticStatus';
import { ObserverValidator, ResponseCommit, EvidenceItem, GroundingState, GroundedClaim, type GroundingTraceContext } from './ObserverValidator';
import { mascararSegredos, trechoSemCredenciais } from '../shared/segredos';
import { comecoEFim, limiteComum } from '../shared/orcamentoDeTexto';
import { ReflectionMemory } from '../memory/ReflectionMemory';
import { ProactiveRecovery } from './ProactiveRecovery';
import type { WorkflowEngine } from './WorkflowEngine';
import { sinalDoTurno } from '../shared/turnCancellation';
import { mensagemDaAcaoCancelada, MENSAGEM_PEDIDO_FECHADO, soRespondeAoPedido, type ContinuationContext, type WorkflowStepResult, type AuthDecision } from './WorkflowTypes';

import {
    ToolResult, ToolExecutor, LoopMetrics, ChannelContext,
    AcaoJaExecutada, AgentLoopConfig, ProcessedResult, ContextAwareTool, toolResultForModel, resultadoNoRastro, textoDaAcaoJaExecutada, motivoDaFalhaParaOModelo, mandaLerResultado, GroundingBlock, ProviderFailure
} from './agentLoopTypes';
import { buildMasterPrompt } from './agentPrompts';
import { parseLLMResponse, extractFinalText } from './agentOutputParser';
import { buildLoopMetric, summarizeMetrics } from './agentMetrics';
import { extractMissingExecutable } from './planning/extractMissingExecutable';
import { computeToolInputKey } from './planning/computeToolInputKey';
import { mudaArquivos, podeMudarOAmbiente } from '../tools/exec_command';
import { SOURCE_SCRIPT_EXTENSIONS, DELIVERABLE_EXTENSIONS } from './planning/inferExpectedExtensions';

export type { ToolResult, ToolExecutor, LoopMetrics, ChannelContext, AgentLoopConfig, ProcessedResult };

const log = createLogger('Agentloop');

// ── Adaptive Step Budget ─────────────────────────────────────────────────────
// Maps execution mode (from UnifiedIntentRouter) to a max-step ceiling.
// Values chosen to match cognitive complexity of each mode:
//   direct  — LLM answers directly, at most one lookup tool.
//   tool    — structured tool execution (file ops, APIs).
//   planner — multi-step goal with explicit planning loops.
//   hybrid  — default: reasoning + a few tool calls.
// Extend here when new execution modes are introduced — do not hardcode inside
// the loop logic.
export const STEP_BUDGETS: Record<string, number> = {
    direct:  4,
    hybrid:  6,
    tool:   10,
    planner: 15,
};

// ── Tool Group Registry ──────────────────────────────────────────────────────
// Assigns tools to logical groups so the loop can detect cross-tool loops
// (e.g. web_search ↔ web_navigate alternation).
// Add new tools here as the tool surface grows — the guard logic is group-aware,
// not tool-name-aware.
export const TOOL_GROUP_REGISTRY: Record<string, string> = {
    web_search:   'search',
    web_navigate: 'search',
};

/**
 * Último recurso quando uma trava de segurança encerrou o turno e nem a síntese conseguiu texto:
 * relata SÓ o estado factual (o que rodou, com que resultado) e diz que o pedido não foi concluído.
 *
 * Existe para que a narração do LLM que acompanhava uma chamada de ferramenta ("Executando agora
 * com o caminho correto:") nunca seja entregue como se fosse a conclusão da tarefa. Log de auditoria
 * de 23/09/2026: exec_command ×4 → same_tool_limit → o texto de 110 caracteres do passo anterior
 * (> 100, logo "bom conteúdo") saiu como resposta final, sem nenhuma execução depois dele.
 *
 * Texto fixo em português: mesmo débito de i18n do Core já declarado em ARCHITECTURE.md ("Gaps
 * conhecidos"); só é usado quando a síntese por LLM, que respeita o idioma, também falhou.
 */
function resumoPorFerramenta(cycleHistory: Array<{ tool: string; status: string }>): string {
    const porFerramenta = new Map<string, { ok: number; erro: number }>();
    for (const h of cycleHistory) {
        const e = porFerramenta.get(h.tool) ?? { ok: 0, erro: 0 };
        if (h.status === 'success') e.ok++; else e.erro++;
        porFerramenta.set(h.tool, e);
    }
    return [...porFerramenta.entries()]
        .map(([tool, e]) => `${tool} (${e.ok} com sucesso${e.erro > 0 ? `, ${e.erro} com erro` : ''})`)
        .join('; ');
}

/**
 * Achado B (18/12/2026): o turno executou ferramentas, as duas sínteses depois da ação vieram vazias e o único texto do
 * LLM é a narração de antes da ação ("Adicionarei…"). Entregá-la diria no futuro algo que já rodou — sai só o estado
 * factual, como na interrupção por trava.
 */
export function buildNoSynthesisNotice(cycleHistory: Array<{ tool: string; status: string }>): string {
    const feito = resumoPorFerramenta(cycleHistory);
    return `Executei as ações, mas não consegui escrever a resposta final. ` +
        (feito ? `O que rodou: ${feito}. ` : 'Nenhuma ferramenta chegou a ser concluída. ') +
        `Peça para eu resumir o resultado.`;
}

export function buildInterruptionNotice(cycleHistory: Array<{ tool: string; status: string }>): string {
    const falhas = cycleHistory.filter(h => h.status !== 'success').length;
    const total = cycleHistory.length;
    // Sem nome de ferramenta nem de trava: isso vai para o log. Quem lê é a pessoa.
    const feito = total === 0 ? 'Nada chegou a ser feito.'
        : `Fiz ${total} ${total === 1 ? 'consulta ou ação' : 'consultas e ações'}` +
            (falhas === 0 ? ', sem falha, mas não cheguei à resposta.' : ` (${falhas} com falha) e não cheguei à resposta.`);
    return `Parei antes de concluir este pedido. ${feito} Peça para eu continuar ou reformule.`;
}

/** O modelo pediu ferramenta na hora de escrever a resposta final (S599): dito a ele, para não pedir de novo na última tentativa. */
export function avisoDeFerramentaNaSintese(resposta: Pick<LLMResult, 'toolCalls'>): string {
    const nomes = [...new Set((resposta.toolCalls ?? []).map(c => c.name))];
    return nomes.length === 0 ? '' : `Você acabou de pedir ${nomes.join(', ')} em vez de responder. O pedido não rodou e não vai rodar. `;
}

const FERRAMENTAS_ENCERRADAS = 'As ferramentas deste turno acabaram: nenhuma chamada será executada. Escreva a resposta com o que já foi obtido, no formato que o pedido manda; ' +
    'se algo ficou sem conferir, diga o quê.';

/**
 * Issue 052 (Sprint 1) — o que a trava `same_tool_limit` conta.
 *
 * Antes: toda chamada da mesma ferramenta no turno, só pelo NOME. Quatro `exec_command` diferentes,
 * todos com sucesso e cada um trazendo informação nova (extrair aulas passo a passo), encerravam o
 * turno no 4º — no passo 4 de um orçamento de 15. Produção, set-out/2026: 4 sub-turnos de goal
 * cortados assim no meio do trabalho, cada um deixando como saída a frase "Vou …" do passo seguinte.
 *
 * A intenção da trava continua: pegar o loop com argumentos VARIADOS que o TOOL-DEDUP (argumentos
 * idênticos) não pega — ex. `python3`, `python`, `py` falhando um após o outro. O que distingue esse
 * loop de progresso é observável sem interpretar texto: a chamada falhou, ou devolveu exatamente a
 * mesma saída de uma chamada anterior da mesma ferramenta (nenhuma informação nova). Só essas contam.
 * Chamadas produtivas continuam limitadas pelo orçamento de passos do turno (maxSteps), pelo limite
 * de grupo, pelas falhas consecutivas e pelo crescimento de contexto.
 */
export class SameToolLoopTracker {
    private readonly seenOutputs = new Map<string, Set<string>>();
    private readonly unproductive = new Map<string, number>();
    private readonly enderecosVistos = new Set<string>();

    /** Registra uma chamada e devolve quantas chamadas IMPRODUTIVAS a ferramenta acumulou no turno. */
    record(tool: string, success: boolean, output: string): number {
        const seen = this.seenOutputs.get(tool) ?? new Set<string>();
        this.seenOutputs.set(tool, seen);
        const digest = createHash('sha1').update(output).digest('hex');
        const isUnproductive = !success || seen.has(digest);
        seen.add(digest);
        const count = (this.unproductive.get(tool) ?? 0) + (isUnproductive ? 1 : 0);
        this.unproductive.set(tool, count);
        return count;
    }

    /**
     * A mesma regra para um grupo de ferramentas de busca (S599, 28/12/2026): devolve quantas chamadas IMPRODUTIVAS o grupo
     * acumulou. Antes contava toda chamada, e uma varredura com 8 buscas diferentes, todas com páginas novas, era cortada na 6ª.
     *
     * A saída idêntica não serve aqui: a busca repete a consulta e a hora no texto, e nunca sai igual. O fato observável é o
     * endereço: produtiva é a chamada que trouxe um ainda não visto por aquela ação (abrir uma página que a busca listou é novo).
     */
    recordGroup(group: string, tool: string, action: unknown, success: boolean, output: string): number {
        const chaves = (output.match(/https?:\/\/[^\s"'<>)\]]+/g) ?? []).map(url => `${tool}|${String(action ?? '')}|${url}`);
        const trouxeNovo = success && chaves.some(c => !this.enderecosVistos.has(c));
        chaves.forEach(c => this.enderecosVistos.add(c));
        const count = (this.unproductive.get(`group:${group}`) ?? 0) + (trouxeNovo ? 0 : 1);
        this.unproductive.set(`group:${group}`, count);
        return count;
    }
}

// ── Tool Utility Score ───────────────────────────────────────────────────────
// Generic keyword-overlap heuristic measuring how relevant a tool's output is
// to the user's original message. Used for observability only — does NOT affect
// control flow in this version. Collect data before adding decision logic.
export function computeToolUtilityScore(userMessage: string, toolOutput: string): number {
    if (!userMessage || !toolOutput || toolOutput.length < 10) return 0.5;
    const terms = userMessage.toLowerCase().split(/\W+/).filter(t => t.length >= 4);
    if (terms.length === 0) return 0.5;
    const lowerOutput = toolOutput.toLowerCase();
    const hits = terms.filter(t => lowerOutput.includes(t)).length;
    return Math.round((hits / terms.length) * 100) / 100;
}

// ── DecisionContext ──────────────────────────────────────────────────────────
// Aggregates cognitive signals available at turn-start into a single struct
// consumed by the loop to *orient* (not mandate) agent behaviour.
// Principle: boost priorities and inject hints — never remove tool options.

export type MemoryConfidence = 'high' | 'medium' | 'low' | 'none';

export interface DecisionContext {
    memoryConfidence:            MemoryConfidence;
    hasHighRelevancePreference:  boolean;
    /** When true: inject memory-first hint (doesn't block external tools). */
    requiresMemoryFirst:         boolean;
    /** When non-null: override step budget to this higher ceiling. */
    extendedStepBudget:          number | null;
    /** Historical success rate per tool (0–1). Used for cost-aware hints. */
    toolSuccessRates:            Record<string, number>;
}

/**
 * ARCH-019 (S25, Incremento 1): snapshot somente-leitura do estado do turno, usado por
 * `logTurnDiagnostics()` — extraído do bloco "Structured turn diagnostics" de
 * `runWithTools()`. Nenhum campo é mutado pelo método; é só um agrupamento nomeado dos ~20
 * sinais soltos que o bloco original lia via closure, evitando 25 parâmetros posicionais.
 */
interface TurnDiagnosticsInput {
    stepCount: number;
    executionMode: string;
    maxSteps: number;
    decisionCtx: DecisionContext;
    getContextChars: () => number;
    initialContextChars: number;
    toolTypeCallCount: Map<string, number>;
    groupCallCount: Map<string, number>;
    cycleHistory: Array<{ step: number; tool: string; input: string; status: string }>;
    maxSameToolCalls: number;
    totalToolCalls: number;
    consecutiveToolFailures: number;
    toolFailureCount: number;
    totalThinkingChars: number;
    guardsTriggered: number;
    dedupAbortTool: string;
    memoryFirstInjected: boolean;
    toolFailureHintInjected: boolean;
    toolFailureHintFirstStep: number | null;
    toolSuccessHintInjected: boolean;
    toolSuccessHintFirstStep: number | null;
    observerFeedbackInjected: boolean;
    observerFeedbackFirstStep: number | null;
    reflectionHintInjected: boolean;
    intentCategory: string;
}

/**
 * ARCH-019 (S25, Incremento 2): retorno de `runDeliveryGuardPhase()`, extraído do bloco
 * "Delivery guard" de `runWithTools()`. `earlyReturn: true` replica um `return` que existia
 * dentro do bloco original (cancelamento ou entrega terminal bem-sucedida); `earlyReturn: false`
 * replica a queda para o código seguinte (síntese pós-loop) — só `stepCount` precisa ser
 * devolvido explicitamente (mutado pelo laço interno do próprio guard); `cycleHistory` e
 * `loopMessages` são mutados em placee (mesma referência de array/Map) e não precisam de
 * threading de retorno, mesmo padrão de `sentArtifacts`/`trackArtifact` em ARCH-020/S24.
 */
type DeliveryGuardResult =
    | { earlyReturn: true; result: string | ProcessedResult }
    | { earlyReturn: false; stepCount: number };

/**
 * ARCH-019 (S25, Incremento 4): retorno de `runJsonActionDispatch()`, extraído do bloco
 * "JSON-action tool execution" de `runWithTools()` (caminho alternativo ao tool-calling nativo,
 * usado por modelos sem suporte a function-calling — parseia a ação de um blob JSON na resposta
 * do LLM). 4 variantes, refletindo os 4 desfechos que o bloco original podia ter dentro do
 * `while` principal: `earlyReturn` (tool terminal com sucesso), `continueLoop`/`breakLoop`
 * (replicam os `continue`/`break` que já existiam), `fallThrough` (a condição externa
 * `atomicData?.action?.type === 'tool'` era falsa — cai direto na checagem de STEP-LIMIT, que
 * permanece em `runWithTools()` por se aplicar a AMBOS os caminhos de dispatch, não só a este).
 * Os 6 contadores/flags primitivos mutados pelo bloco (dedupAbort, dedupAbortTool,
 * consecutiveToolFailures, guardsTriggered, totalToolCalls, toolFailureCount) são devolvidos em
 * TODA variante não-earlyReturn — mesma disciplina que pegou os 3 bugs de priorFeedback em
 * ARCH-020/S24: nunca hardcode um valor "sem mudança", sempre threade o valor recebido.
 */
type JsonActionDispatchResult =
    | { action: 'earlyReturn'; result: string | ProcessedResult }
    | {
        action: 'continueLoop' | 'breakLoop' | 'fallThrough';
        /** Uma ferramenta de entrega teve sucesso: quem percorre a lista decide se o turno fecha (`textoQueFechaOTurno`). */
        terminalOutput?: string;
        dedupAbort: boolean;
        dedupAbortTool: string;
        consecutiveToolFailures: number;
        guardsTriggered: number;
        totalToolCalls: number;
        toolFailureCount: number;
    };

/**
 * ARCH-019 (S25, Incremento 5): retorno de `runNativeToolCallDispatch()`, extraído do bloco
 * `if (response.toolCalls && response.toolCalls.length > 0) {...}` de `runWithTools()` — o
 * caminho principal de tool-calling nativo (function-calling real da API do provider), com um
 * `for` interno que processa TODO o batch de tool calls do step antes de decidir o próximo
 * passo (permite múltiplos `send_document` no mesmo step, por exemplo). O `for` interno e seus
 * próprios `continue`/`break` ficam inteiramente DENTRO do método extraído — nunca precisam
 * cruzar a fronteira do método, porque nenhum deles teria como "escapar" para o `while` externo
 * no código original (o `for` é o loop mais próximo). Só o desfecho DEPOIS do `for` completar
 * cruza a fronteira: `earlyReturn` (auth pendente, ou terminalBatchResult != null),
 * `continueLoop` (replica o `continue` que fechava o bloco original), `fallThrough` (a condição
 * externa `response.toolCalls?.length > 0` era falsa — cai no dispatch JSON-action, Incremento
 * 4). 7 primitivos mutados são devolvidos em toda variante não-earlyReturn — incluindo
 * `maxSteps`, que só este caminho (não o JSON-action) pode fazer upgrade (achado real durante a
 * extração: assimetria pré-existente entre os 2 caminhos de dispatch, não introduzida aqui).
 */
type NativeToolCallDispatchResult =
    | { action: 'earlyReturn'; result: string | ProcessedResult }
    | {
        action: 'continueLoop' | 'fallThrough';
        dedupAbort: boolean;
        dedupAbortTool: string;
        maxSteps: number;
        totalToolCalls: number;
        consecutiveToolFailures: number;
        guardsTriggered: number;
        toolFailureCount: number;
    };

/**
 * ARCH-019 (S25, Incremento 5, sub-decomposição): `runNativeToolCallDispatch()` sozinho ficou
 * com 487 linhas — acima do limite de 300 do critério de aceite do card. Decisão do usuário
 * (apresentada via AskUserQuestion): sub-decompor mais 2 níveis em vez de aceitar como exceção
 * documentada. `dispatchSingleNativeToolCall()` processa UMA toolCall do batch (o corpo do
 * `for` interno) — extrai os guards de pré-voo (read-blocked/dedup/send_document-defer/
 * send_audio-already-sent) inline, e delega a execução real para `executeAndRecordNativeToolCall`
 * + `applyPostToolCallGuardsAndFinalize`. `earlyReturn` (auth pendente) sobe direto;
 * `continueFor`/`breakFor` replicam os `continue`/`break` do `for` original — nunca cruzam para
 * o `while` externo, o `for` inteiro vive dentro de `dispatchSingleNativeToolCall`.
 */
type SingleToolCallDispatchResult =
    | { action: 'earlyReturn'; result: string | ProcessedResult }
    | {
        action: 'continueFor' | 'breakFor';
        terminalOutput?: string;
        dedupAbort: boolean;
        dedupAbortTool: string;
        maxSteps: number;
        totalToolCalls: number;
        consecutiveToolFailures: number;
        guardsTriggered: number;
        toolFailureCount: number;
    };

/**
 * ARCH-019 (S25, Incremento 5, sub-decomposição): retorno de `executeAndRecordNativeToolCall()`
 * — a 1ª metade do antigo bloco `if (tool) {...}` (checagem de perigo, guard de edit-loop,
 * despacho real via `proactiveRecovery.execute`, e todo o registro/telemetria/upgrade de
 * budget). `proceed` entrega `result`/`resolvedToolName`/`resolvedArgs` para
 * `applyPostToolCallGuardsAndFinalize()` continuar (2ª metade: detectores de loop/grupo/falha
 * + tratamento terminal).
 */
type ExecuteAndRecordResult =
    | { action: 'earlyReturn'; result: string | ProcessedResult }
    | { action: 'continueFor' | 'breakFor'; dedupAbort: boolean; dedupAbortTool: string }
    | {
        action: 'proceed';
        result: ToolResult;
        resolvedToolName: string;
        resolvedArgs: Record<string, unknown>;
        maxSteps: number;
        totalToolCalls: number;
    };

/**
 * ARCH-019 (S25, Incremento 6): estado que `setupTurn()` inicializa e devolve para
 * `runWithTools()` entrar no `while` principal. Escopo DELIBERADAMENTE menor do que "toda
 * variável usada depois do setup" — `trace`/`fsm`/`move`/`turnAbort`/`turnSignal` e todo o
 * estado acumulador do loop principal (`cycleHistory`, `toolFailureCount`, `usedToolInputs`,
 * os contadores de guard, etc.) são declarados ANTES do `try{}` de `runWithTools()` e
 * PERMANECEM lá — só o código que roda DEPOIS de `move('START_TURN')` (roteamento de intenção,
 * fast-paths, sessão/DecisionContext, orçamento de steps) vira `setupTurn()`, chamado de DENTRO
 * do `try` do chamador. Mover a criação de `trace` para dentro de `setupTurn()` teria sido um
 * bug real: se `traceManager.startTrace()` lançasse exceção depois de movido, o
 * `catch(fsmError)` do chamador tentaria ler `trace.status` de um `trace` nunca atribuído — o
 * mesmo `trace` no original é criado ANTES do `try`, então uma falha ali propaga sem nunca
 * passar por este catch. Achado por análise cuidadosa da fronteira try/catch antes de escrever
 * qualquer código, não por teste.
 */
interface RunWithToolsLoopState {
    intentDecision: IntentDecision;
    reflectionHintInjected: boolean;
    toolDefs: ToolDefinition[];
    chatProfile: ModelProfile;
    loopMessages: LLMMessage[];
    getContextChars: () => number;
    initialContextChars: number;
    /** Quantos chars de contexto cabem na janela do modelo DESTE turno (medida; sem medição, o num_ctx). */
    capacidadeDeContexto: number;
    decisionCtx: DecisionContext;
    executionMode: string;
    maxSteps: number;
    stepCount: number;
    hasUsedNativeTools: boolean;
    consecutiveNonProgressSteps: number;
    blockedKeyCount: Map<string, number>;
    dedupAbort: boolean;
    dedupAbortTool: string;
    contextGuardWriteExtensionUsed: boolean;
    memoryFirstInjected: boolean;
}

type RunWithToolsSetupResult =
    | { action: 'earlyReturn'; result: string | ProcessedResult }
    | { action: 'proceed'; state: RunWithToolsLoopState };

/**
 * ARCH-019 (S25, Incremento 6, corte final): retorno de `checkContextGrowthGuard()`, extraído
 * do bloco "Context Growth Guard" no topo do `while` de `runWithTools()`. Nunca retorna
 * `earlyReturn` (o guard só decide `continue` ou deixar o step prosseguir) — por isso só 2
 * variantes, sempre com os 5 primitivos devolvidos (mesma disciplina que já pegou 3 bugs de
 * threading nesta Sprint: nenhum branch pode devolver um valor diferente do recebido sem
 * reatribuir explicitamente).
 */
type ContextGrowthGuardResult = {
    action: 'continueLoop' | 'proceed';
    dedupAbort: boolean;
    dedupAbortTool: string;
    maxSteps: number;
    contextGuardWriteExtensionUsed: boolean;
    guardsTriggered: number;
};

/**
 * Queries whose answers are likely to be volatile even when in memory.
 * Applied generically — not specific to any entity, currency, or domain.
 * Pattern: financial prices, weather, news, legal changes, real-time data.
 */
// Bug real encontrado em auditoria (07/07/2026): faltavam parênteses ao redor da alternação —
// "\bprice|X|Y|coin\b" só aplica "\b" na PRIMEIRA ("price") e na ÚLTIMA ("coin") alternativa
// (precedência de "|" é mais baixa que concatenação). Todas as alternativas do meio (preço,
// cotação, clima, weather, notícia, news, legisla, law, stock, bolsa, dólar, câmbio, cripto,
// crypto, token) casavam como SUBSTRING LIVRE, sem boundary nenhum — ex: "clima" casava dentro
// de "aclimatar" ("Precisamos nos aclimatar ao novo horário" tratado como consulta volátil sem
// nenhuma relação com clima/tempo). "bolsa" continua ambíguo mesmo depois do fix (bolsa de
// valores vs. bolsa/mochila) — isso é ambiguidade de sentido da palavra, não bug de boundary;
// nenhuma correção de regex resolve, ficaria fora de escopo aqui.
const VOLATILE_QUERY_PATTERN =
    /\b(price|preço|cotação|cotaçao|clima|weather|notícia|noticia|news|legisla|law|stock|bolsa|dólar|dolar|câmbio|cambio|cripto|crypto|token|coin)\b/i;

/**
 * Compute how much the agent should trust its retrieved memory for this query.
 *
 * High  — explicit user preference or stable personal fact (always authoritative).
 * Medium — entity-matched context or non-volatile domain (use + optionally validate).
 * Low   — volatile domain (price, weather, news) even if memory exists.
 * None  — no memory selected.
 *
 * NOTE: 'high' confidence for preferences in volatile domains is downgraded to
 * 'medium' because the preference identifies the subject but the value (price)
 * still needs external validation.
 */
export function computeMemoryConfidence(
    metadata: import('../loop/ContextBuilder').ContextBuildMetadata | null,
    query: string,
): MemoryConfidence {
    if (!metadata || !metadata.memoryUsed || metadata.selectedCount === 0) return 'none';

    const queryIsVolatile = VOLATILE_QUERY_PATTERN.test(query);

    // Explicit user preference — highest trust, but downgraded if volatile domain
    if (metadata.hasHighRelevancePreference) {
        return queryIsVolatile ? 'medium' : 'high';
    }

    // Entity match in volatile domain → low confidence (stale financial/news data)
    if (queryIsVolatile) return 'low';

    // Entity match in stable domain → medium (may be outdated, but not inherently volatile)
    if (metadata.hasEntityMatch) return 'medium';

    return 'low';
}

export interface TurnState {
    cognitiveWorkspace: CognitiveWorkspace;
    lastToolExecution: { toolName: string; toolOutput: string; intent: string; category: IntentCategory } | null;
    pendingObserverFeedback: string[];
    semanticStatus?: SemanticStatusEvent;
    /** Veredito que bloqueou a ÚLTIMA resposta comprometida neste turno (issue 049) — `run()` o devolve em `ProcessedResult`. */
    groundingBlock?: GroundingBlock;
    /** O provedor de LLM não respondeu e o turno terminou com a mensagem fixa (issue 053) — `run()` o devolve. */
    providerFailure?: ProviderFailure;
    /** O turno terminou sem cumprir o pedido (S599) — `run()` o devolve em `ProcessedResult`. */
    naoConcluido?: ProcessedResult['naoConcluido'];
    /** O roteador declarou que este pedido exige ferramenta (`IntentDecision.requiresTools`) — portão de `verificarAcaoAfirmada`. */
    exigeFerramenta?: boolean;
    /**
     * ADR-027 (code-review de 23/10/2026): sinal das validações que rodam em SEGUNDO PLANO neste turno (tryValidateTool). Sem o
     * abort de 60 s, elas podiam disputar a GPU/fila com o pedido seguinte; o próximo `run()` da conversa aborta este sinal.
     */
    validacoesEmSegundoPlano?: AbortController;
    /** ADR-028: o que as ferramentas mudaram neste turno (`ToolResult.alteracao`), na ordem — `run()` anexa à resposta. */
    alteracoes?: string[];
    /** Ferramentas pedidas no mesmo passo (lote nativo ou lista em JSON) que vêm depois da que está rodando agora. */
    acoesDepoisDesta?: string[];
}

/**
 * O que o agente lê depois de pedir um áudio dentro de um objetivo (entrega adiada). D1 da operadora (16/12/2026): o áudio
 * fala a resposta final em texto, depois de conferida pelo juiz — o texto posto no `send_audio` não é falado. Por isso a
 * resposta em texto é o próprio conteúdo a ser falado, no formato pedido (resumo pedido = resumo), nunca um aviso de que o
 * áudio foi enviado. Fonte única dos dois caminhos
 * (tool-calling nativo e ação JSON).
 */
export const MENSAGEM_DO_AUDIO_ADIADO = '[DIFERIDO] Áudio registrado para entrega após validação do objetivo. O áudio vai falar a sua resposta final em texto, ' +
    'depois de conferida — o mesmo conteúdo no texto e na voz. Não gere nem envie outro áudio agora; se não há mais tarefas pendentes, ' +
    'conclua com a resposta final em texto, no formato que o usuário pediu (completa, resumo, ditado, outro idioma): é ' +
    'exatamente esse texto que será falado. Não escreva apenas que enviou um áudio.';

/** S5: marca literal da linha em que a resposta parcial avisa o que NÃO foi confirmado (o resto da resposta é o que foi sustentado). */
export const MARCA_DO_AVISO_PARCIAL = '⚠️';

export class AgentLoop {
    private providerFactory: ProviderFactory;
    private readonly motorDeValidacao: ValidationEngine;
    private memory: MemoryManager;
    private tools: Map<string, ToolExecutor> = new Map();
    private authManager = new AuthorizationManager();
    private skillLearner: SkillLearner;
    private skillLoader: SkillLoader;
    private profileRegistry: ModelProfileRegistry;
    private intentRouter: UnifiedIntentRouter;
    private stateManager: AgentStateManager;
    private sessionContext: SessionContext | null = null;
    private metrics: LoopMetrics[] = [];
    private metricsMaxSize = 100;
    private activeTurns: Map<string, AbortController> = new Map();
    private turnStartTimes: Map<string, number> = new Map();
    private readonly TURN_STALE_MS = 7 * 60 * 1000; // 7 min — matches MAX_TIMEOUT (420s) + small buffer
    private activeTurnStates: Map<string, TurnState> = new Map();
    /** ADR-021: a lista de ferramentas de cada turno em andamento (por conversa) — cresce quando o agente carrega uma ferramenta. */
    private ferramentasDoTurno: Map<string, ToolDefinition[]> = new Map();

    private getTurnState(conversationId?: string): TurnState {
        const key = conversationId || 'legacy-fallback-id';
        let state = this.activeTurnStates.get(key);
        if (!state) {
            state = {
                cognitiveWorkspace: new CognitiveWorkspace(),
                lastToolExecution: null,
                pendingObserverFeedback: [],
            };
            this.activeTurnStates.set(key, state);
        }
        return state;
    }

    private classificationMemory: ClassificationMemory;
    private decisionMemory: DecisionMemory;
    private protocolParser: ProtocolParser;
    private observer: ObserverValidator;
    private goalOrchestrator: import('./GoalOrchestrator').GoalOrchestrator | null = null;
    private reflectionMemory: ReflectionMemory;
    private fsmHistoryStore: FSMHistoryStore;
    private readonly proactiveRecovery = new ProactiveRecovery();
    private workflowEngine?: WorkflowEngine;
    /** Callback pós-turno: disparado fire-and-forget após cada resposta entregue. */
    private postTurnCallback: (() => void) | null = null;

    constructor(
        providerFactory: ProviderFactory,
        memory: MemoryManager,
        config: AgentLoopConfig,
        skillLearner: SkillLearner,
        skillLoader: SkillLoader,
        classificationMemory?: ClassificationMemory,
        decisionMemory?: DecisionMemory
    ) {
        this.providerFactory = providerFactory;
        // O motor ÚNICO desta fábrica (ADR-014), não uma instância própria: o modelo do juiz trocado no painel
        // (`ObserverValidator.setModel`) mora nele. Com instância própria, `qualidade_da_resposta` seguia no modelo antigo (S451).
        this.motorDeValidacao = obterMotor(providerFactory);
        this.memory = memory;
        this.skillLearner = skillLearner as SkillLearner;
        this.skillLoader = skillLoader as SkillLoader;
        this.profileRegistry = new ModelProfileRegistry(config.modelRouter, providerFactory);
        providerFactory.definirNiveis?.(config.modelRouter);   // ADR-062
        this.intentRouter = new UnifiedIntentRouter(this.skillLearner, providerFactory);
        this.stateManager = new AgentStateManager(memory);
        this.protocolParser = new ProtocolParser();
        this.classificationMemory = classificationMemory as ClassificationMemory;
        this.decisionMemory = decisionMemory as DecisionMemory;
        this.observer = new ObserverValidator(providerFactory);
        this.observer.definirDescritorDeFerramentas(nome => this.tools.get(nome)?.description);
        this.reflectionMemory = new ReflectionMemory(memory);
        this.fsmHistoryStore = new FSMHistoryStore(memory);
    }

    // ── Accessors ──────────────────────────────────────────────────────────────

    /**
     * Expõe a instância de ReflectionMemory já construída internamente — reaproveitada por
     * `MemoryCurator` (Sprint 0.6, Front D) para agendar `prune()` no mesmo ciclo que já poda
     * `agent_traces`/`procedural_executions`, sem criar uma segunda instância desnecessária.
     */
    getReflectionMemory(): ReflectionMemory {
        return this.reflectionMemory;
    }

    /** Injeta o WorkflowEngine para habilitar callbacks estruturados (Fase 2). */
    setWorkflowEngine(engine: WorkflowEngine): void {
        this.workflowEngine = engine;
        log.info('[WF] WorkflowEngine registered in AgentLoop');
    }

    /** Registra o GoalOrchestrator para que updateConfig possa propagar modelos internos em runtime. */
    setGoalOrchestrator(go: import('./GoalOrchestrator').GoalOrchestrator): void {
        this.goalOrchestrator = go;
    }

    /**
     * Registra callback pós-turno (fire-and-forget).
     * Disparado via setImmediate após cada resposta entregue.
     * Usado para enfileirar tarefas de cognição background (reflection, curation).
     */
    setPostTurnCallback(cb: () => void): void {
        this.postTurnCallback = cb;
    }

    /** Expõe o modelo de classificação configurado no profileRegistry. */
    getClassifierModel(): string {
        return this.profileRegistry.getClassifierModel();
    }

    /** Os modelos configurados (todas as categorias + o classificador), sem repetição. */
    modelosConfigurados(): string[] {
        return [...new Set([...this.profileRegistry.getProfiles().map(p => p.model), this.profileRegistry.getClassifierModel()].filter(Boolean))];
    }

    /**
     * Mede, em segundo plano, a velocidade dos modelos configurados que ainda não têm medição (ADR-024) — na partida e quando
     * a escolha de modelos muda. Nunca bloqueia nem lança.
     */
    medirModelosSemVelocidade(alemDestes: Array<string | undefined> = []): void {
        const pf = this.providerFactory as unknown as Partial<Pick<ProviderFactory, 'medirVelocidadeDosModelos'>>;
        if (typeof pf.medirVelocidadeDosModelos !== 'function') return;
        let modelos: string[] = [];
        try { modelos = [...this.modelosConfigurados(), ...alemDestes.filter((m): m is string => typeof m === 'string' && !!m)]; } catch { return; }
        pf.medirVelocidadeDosModelos(modelos).catch(() => { /* a medição nunca afeta o agente */ });
    }

    /**
     * Aplica mudanças de configuração em runtime (chamado pelo dashboard após POST /api/config).
     * Reconstrói o ModelProfileRegistry quando modelRouter muda para que novos modelos/providers
     * entrem em vigor sem restart.
     */
    updateConfig(cfg: { maxIterations?: number; systemPrompt?: string; modelRouter?: Record<string, string | undefined> }): void {
        if (cfg.modelRouter) {
            this.profileRegistry = new ModelProfileRegistry(
                cfg.modelRouter as Partial<import('./ModelProfileRegistry').ProfileRegistryConfig> & Record<string, string>,
                this.providerFactory
            );
            this.providerFactory.definirNiveis?.(cfg.modelRouter);   // ADR-062
            log.info('[updateConfig] ModelProfileRegistry reloaded with updated modelRouter');

            const { observerModel, plannerModel, riskModel, classifierModel } = cfg.modelRouter;
            if (observerModel) {
                this.observer.setModel(observerModel);
                log.info(`[updateConfig] ObserverValidator model → ${observerModel}`);
            }
            if (plannerModel || riskModel || classifierModel) {
                this.goalOrchestrator?.updateInternalModels(plannerModel, riskModel, classifierModel);
                log.info(`[updateConfig] internal models → planner=${plannerModel ?? '—'} risk=${riskModel ?? '—'} classifier=${classifierModel ?? '—'}`);
            }
            // Modelo novo escolhido: mede a velocidade dele já (uma vez), antes do primeiro pedido.
            this.medirModelosSemVelocidade([observerModel, plannerModel, riskModel, classifierModel]);
        }
    }

    public getIntentRouter(): UnifiedIntentRouter { return this.intentRouter; }

    public getProfileRegistry(): ModelProfileRegistry { return this.profileRegistry; }

    public getStateManager(): AgentStateManager { return this.stateManager; }

    /** Set session context for hybrid context building (checkpoint + recent + semantic). */
    public setSessionContext(sessionContext: SessionContext): void {
        this.sessionContext = sessionContext;
    }

    // ADR-019: toda ferramenta do loop resolve <SEGREDO:nome> só na execução e devolve a saída mascarada (idempotente).
    public registerTool(tool: ToolExecutor): void { this.tools.set(tool.name, comSegredos(tool)); }

    private ts(): string { return new Date().toLocaleTimeString('pt-BR', { hour12: false }); }

    // ── Helpers para WorkflowEngine ───────────────────────────────────────────

    private inferWorkflowName(intent: string, toolName: string): string {
        const i = (intent || '').toLowerCase();
        if (i.includes('pdf') || i.includes('document') || i.includes('resumo')) return 'document_processing';
        if (i.includes('edit') || i.includes('file') || i.includes('write')) return 'file_operation';
        if (i.includes('search') || i.includes('web') || i.includes('busca')) return 'web_research';
        if (i.includes('schedule') || i.includes('agenda')) return 'scheduling';
        return toolName.replace(/_/g, '-');
    }

    private extractResourceNames(args: Record<string, unknown>): string[] {
        const resources: string[] = [];
        for (const val of Object.values(args)) {
            if (typeof val === 'string') {
                // Captura nomes de arquivo (qualquer string com extensão ou path)
                if (/\.\w{2,5}$/.test(val) || val.includes('/') || val.includes('\\')) {
                    const name = val.split(/[/\\]/).pop() || val;
                    if (name) resources.push(name.slice(0, 80));
                }
            }
        }
        return resources.slice(0, 3);
    }

    private findSafeAlternatives(dangerousTool: string): string[] {
        const alternatives: Record<string, string[]> = {
            'exec_command': ['read_document', 'list_workspace', 'web_navigate'],
            'ssh_exec':     ['read_document', 'web_navigate'],
            'write_file':   ['read_tool'],
            'edit_file':    ['read_tool'],
        };
        return alternatives[dangerousTool] ?? [];
    }

    // ── Síntese pós-workflow (chamado pelo AgentController) ───────────────────

    /**
     * A transação foi resolvida (botão ou expiração) — a pendência dela não pode sobrar no authManager. Sem isto, no passo de
     * objetivo (que não passa por resumeFromWorkflow) a próxima mensagem curta ("ok", "não") virava decisão sobre uma transação
     * já encerrada (S456).
     */
    esquecerAutorizacao(txnId: string): void {
        this.authManager.removePendingByTxn(txnId);
    }

    /**
     * Recebe o resultado de um passo de workflow já executado pelo WorkflowEngine
     * e produz uma resposta final para o usuário com uma única chamada compacta ao LLM.
     *
     * NÃO usa histórico episódico. NÃO replica o contexto completo da conversa.
     * O ContinuationContext carrega tudo que o LLM precisa (~200 tokens).
     */
    async resumeFromWorkflow(
        conversationId: string,
        result: WorkflowStepResult
    ): Promise<string> {
        const ctx = result.continuationCtx;
        const isApproved = result.decision === 'approved';
        // ADR-028: o que o turno já tinha mudado antes de parar para perguntar, mais o que a ação aprovada mudou — junto de
        // qualquer texto abaixo, aprovada ou recusada.
        const alteracoesAntes = ctx.alteracoesAntes ?? [];
        const recibo = [...alteracoesAntes, ...(result.alteracao ? [result.alteracao] : [])];
        const comRecibo = (texto: string) => AgentLoop.comAlteracoes(texto, recibo);
        // Cancelado: não há resposta a escrever, só o fato e o que a ação fez antes de parar.
        const cancelado = (): boolean => sinalDoTurno()?.aborted === true;
        const encerradoPeloCancelamento = () => {
            log.info(`[WF] cancelado pelo usuário conv=${conversationId} decision=${result.decision} success=${result.success}`);
            return isApproved
                ? AgentLoop.reciboDoObjetivo(mensagemDaAcaoCancelada(result.success), [{ alteracoes: recibo, execucoes: result.acao?.execucao ? [result.acao.execucao] : [] }], true, 'no pedido anterior')
                : comRecibo('❌ Ação cancelada.');
        };

        log.info(`[WF] resume conv=${conversationId} decision=${result.decision} success=${result.success} workflow=${ctx.workflow}`);
        // Limpa o safety net legado — o WorkflowEngine já resolveu, authManager não deve disparar
        this.authManager.removePending(conversationId);
        if (cancelado()) return encerradoPeloCancelamento();

        const systemInstruction = isApproved
            ? result.success
                ? `Você executou com sucesso o passo "${ctx.step}" do workflow "${ctx.workflow}".`
                : `O passo "${ctx.step}" falhou no workflow "${ctx.workflow}".`
            : `O usuário recusou a ferramenta "${ctx.step}" no workflow "${ctx.workflow}".`;

        // O fato, para quando não há modelo que escreva a resposta: quem decidiu precisa saber se a ação rodou.
        const desfecho = !isApproved ? '❌ Ação cancelada.' : result.success ? '✅ Ação executada com sucesso.' : `⚠️ A ação falhou: ${result.error ?? 'Erro desconhecido'}`;

        const contextPayload: Record<string, unknown> = {
            workflow: ctx.workflow,
            step: ctx.step,
            userGoal: ctx.userGoal,
            ...(ctx.activeResources?.length ? { activeResources: ctx.activeResources } : {}),
            // Fato para o modelo não negar o que já foi gravado (ADR-028).
            ...(alteracoesAntes.length ? { alteracoesJaGravadasNesteTurno: alteracoesAntes } : {}),
            ...(ctx.naoExecutadas?.length ? { pedidasJuntoENaoExecutadas: ctx.naoExecutadas } : {}),
        };

        if (isApproved && result.success) {
            contextPayload.toolResult = result.output;
        } else if (isApproved && !result.success) {
            contextPayload.error = result.error ?? 'Erro desconhecido';
            if (ctx.alternativeTools?.length) contextPayload.alternativeTools = ctx.alternativeTools;
        } else {
            // Rejeitado
            contextPayload.rejectedTool = ctx.step;
            if (ctx.alternativeTools?.length) contextPayload.alternativeTools = ctx.alternativeTools;
        }

        // extractMissingExecutable() distingue evidência real de executável ausente (spawn
        // ENOENT, "command not found", cmd.exe "is not recognized"...) de ENOENT de arquivo/
        // diretório (ex: input ausente) — a regex anterior aqui usava "ENOENT" bare, então um
        // erro de arquivo/diretório ausente virava "a ferramenta não está instalada" de forma
        // enganosa para o usuário.
        const isCommandNotFound = extractMissingExecutable((result.error ?? '') + (result.output ?? '')) !== null;
        const failTask = isCommandNotFound
            ? `O passo "${ctx.step}" falhou porque a ferramenta não está instalada no sistema. ` +
              `O objetivo do usuário é: "${ctx.userGoal}". ` +
              `Explique o problema ao usuário e oriente-o a instalar a ferramenta necessária ` +
              `(por exemplo, via "npm install -g <ferramenta>", "pip install", ou gerenciador de pacotes). ` +
              `Depois instrua-o a repetir o pedido para que a instalação seja feita automaticamente.`
            : `O passo "${ctx.step}" falhou no workflow "${ctx.workflow}". ` +
              `O objetivo do usuário é: "${ctx.userGoal}". Informe claramente a falha e sugira como prosseguir.`;

        const task = isApproved
            ? result.success
                ? 'O comando foi executado e o resultado está no campo "toolResult" do JSON acima. Apresente esse conteúdo ao usuário de forma clara e útil. Não peça ao usuário para colar ou informar a saída — você já a possui no campo toolResult.'
                : failTask
            : 'Informe que a ação foi cancelada e ofereça uma alternativa sem precisar de autorização, se disponível.'
              + (alteracoesAntes.length
                  ? ' Só a ação recusada foi cancelada: o que está em "alteracoesJaGravadasNesteTurno" já tinha sido gravado antes do pedido e continua valendo — não diga que nada foi gravado.'
                  : '');
        const tarefa = [
            task,
            ctx.resultadosAntes?.length ? 'O que está em "obtidoAntesDoPedidoDeAutorizacao" também responde ao pedido do usuário: apresente esses dados junto. Um item com "falhou" é um erro, não um dado: diga que essa parte não foi obtida.' : '',
            ctx.naoExecutadas?.length ? 'As ações em "pedidasJuntoENaoExecutadas" NÃO foram executadas: diga que elas ainda faltam, não as dê como feitas.' : '',
        ].filter(Boolean).join(' ');

        const chatProfile = this.profileRegistry.getProfileByCategory('chat');
        const profile = chatProfile
            ?? this.profileRegistry.getProfileByCategory('light')
            ?? this.profileRegistry.getProfileByCategory('execution');
        if (!chatProfile && profile) {
            log.warn(`[WF] [PROFILE-FALLBACK] requested=chat fallback=${profile.category ?? 'unknown'}`);
        }
        if (!profile) {
            log.error('[WF] [PROFILE-FALLBACK] requested=chat fallback=none — no model profile available');
            return comRecibo(desfecho);
        }

        if (ctx.resultadosAntes?.length || isApproved) {
            const teto = await AgentLoop.tetoDoPrompt(this.providerFactory, profile.model);
            const campo = result.success ? 'toolResult' : 'error';
            const daAcao = isApproved ? [{ ferramenta: ctx.step, resultado: String(contextPayload[campo] ?? '') }] : [];
            const usados = systemInstruction.length + tarefa.length + JSON.stringify({ ...contextPayload, [campo]: '' }, null, 2).length + 200;
            const cabem = AgentLoop.resultadosQueCabem([...daAcao, ...(ctx.resultadosAntes ?? [])], teto - usados);
            if (isApproved) contextPayload[campo] = cabem.shift()?.resultado;
            if (cabem.length > 0) contextPayload.obtidoAntesDoPedidoDeAutorizacao = cabem;
        }

        // Merge into a single system message — some Ollama models discard all but the first
        // system message, causing the toolResult JSON to be invisible to the LLM.
        const messages: LLMMessage[] = [
            {
                role: 'system',
                content: `${systemInstruction}\n\nContexto:\n\`\`\`json\n${JSON.stringify(contextPayload, null, 2)}\n\`\`\``,
            },
            { role: 'user', content: tarefa },
        ];

        try {
            const response = await this.callLLMWithFallback(
                messages, [], profile, new AbortController().signal, 'workflow-synthesis'
            );
            if (cancelado()) return encerradoPeloCancelamento();
            const text = extractFinalText(response, null);
            log.info(`[WF] synthesis done conv=${conversationId} chars=${text.length}`);
            return comRecibo(text || `${desfecho}\n\n⚠️ Sem resposta do modelo.`);
        } catch (err) {
            if (cancelado()) return encerradoPeloCancelamento();
            log.error('[WF] resumeFromWorkflow LLM error:', err);
            return comRecibo(`${desfecho}\n\n⚠️ Erro ao gerar resposta.`);
        }
    }

    /** Teto de entrada (caracteres) do modelo que vai escrever a resposta; sem janela medida, o padrão conservador. */
    private static async tetoDoPrompt(provedores: ProviderFactory | undefined, modelo: string | undefined): Promise<number> {
        if (typeof provedores?.tetoDeEntrada !== 'function') return DECISION_PROMPT_MAX_CHARS;
        return provedores.tetoDeEntrada(modelo).then(t => t.chars, () => DECISION_PROMPT_MAX_CHARS);
    }

    /**
     * O que as ferramentas devolveram neste turno, para quem escreve a resposta final (Informação Completa para Decidir).
     *
     * Antes a síntese recebia só o ÚLTIMO resultado, até 1.200 caracteres. Teste real na VPS (23/12/2026): a comparação de uma
     * playlist terminou (73 faixas, 23 faltantes), o último comando do turno era outro, e a resposta disse "a comparação não foi
     * executada"; o juiz reprovou e o objetivo recomeçou. A fonte é o registro do turno, o mesmo que o juiz lê. Tudo vai inteiro
     * quando cabe na janela do modelo; quando não, com o corte declarado.
     */
    private static resultadosParaSintese(trace: ExecutionTrace, loopMessages: LLMMessage[], disponivel: number): LLMMessage[] {
        const registrados = trace.steps?.length ? AgentLoop.evidencesFromTrace(trace) : [];
        const itens = registrados.length > 0
            ? registrados.map(e => ({ ferramenta: e.tool, ...(e.input ? { argumentos: e.input } : {}), resultado: e.output, ...(e.falhou ? { falhou: true as const } : {}) }))
            : loopMessages.filter(m => m.role === 'tool' && m.content?.trim()).map(m => ({ ferramenta: '', resultado: m.content ?? '' }));
        if (itens.length === 0) return [];
        return AgentLoop.resultadosQueCabem(itens, disponivel).map((r, i) => ({
            role: 'tool' as const,
            ...(r.ferramenta ? { ferramenta: r.ferramenta } : {}),
            content: r.ferramenta
                ? `${cabecalhoDoResultado(i + 1, itens.length, r.ferramenta, r.falhou)}${r.argumentos ? `\nChamada: ${r.argumentos}` : ''}\n${r.resultado}`
                : r.resultado,
        }));
    }

    /**
     * O texto que acompanha uma chamada nativa de ferramenta, como ele volta ao modelo no histórico. Vai inteiro até o tamanho de
     * uma saída normal: a parte da janela reservada para a saída (um terço da capacidade de entrada — `caracteresQueCabem`), no
     * máximo o teto padrão de um prompt. Acima disso, ou em repetição, é contido, com o corte declarado. Teste real (23/12/2026):
     * 307.311 caracteres num só passo levaram o contexto das chamadas seguintes de 19 mil para 97 mil tokens.
     * A chamada de ferramenta segue intacta. A repetição é procurada nas duas pontas: no texto todo, a busca seria lenta demais.
     */
    private static readonly TRECHO_CONFERIDO = 8000;
    private static textoJuntoDaChamada(conteudo: string, capacidade: number): string {
        const trecho = AgentLoop.TRECHO_CONFERIDO;
        if (detectDegeneratedOutput(conteudo.slice(0, trecho))) return `[texto que acompanhava a chamada descartado: saída repetitiva ou corrompida, ${conteudo.length} caracteres]`;
        const degenerouNoFim = conteudo.length > trecho && detectDegeneratedOutput(conteudo.slice(-trecho)) !== null;
        const max = degenerouNoFim ? trecho : Math.min(DECISION_PROMPT_MAX_CHARS, Math.floor(capacidade / 3));
        return conteudo.length > max ? `${conteudo.slice(0, max)}\n[texto cortado: mostrando ${max} de ${conteudo.length} caracteres; a chamada de ferramenta foi executada normalmente]` : conteudo;
    }

    /** Os resultados inteiros quando cabem; senão, cada um até o limite comum, com o corte declarado (Informação Completa). */
    private static resultadosQueCabem(resultados: NonNullable<ContinuationContext['resultadosAntes']>, disponivel: number): NonNullable<ContinuationContext['resultadosAntes']> {
        const comLimite = (limite: number): typeof resultados => {
            const cortar = (t: string) => (t.length > limite ? `${t.slice(0, limite)} [cortado para caber: mostrando ${limite} de ${t.length} caracteres]` : t);
            // Do resultado ficam o começo e o fim: é no fim que vêm o erro, o total e a última parte lida.
            const cortarResultado = (t: string) => (t.length > limite ? `${comecoEFim(t, limite)} [cortado para caber: mostrando ${limite} de ${t.length} caracteres]` : t);
            return resultados.map(r => ({ ...r, ...(r.argumentos ? { argumentos: cortar(r.argumentos) } : {}), resultado: cortarResultado(r.resultado) }));
        };
        // Vão dentro de um JSON: aspas, barras e quebras de linha crescem ao serializar. Vale o tamanho serializado.
        let limite = limiteComum(resultados.flatMap(r => [r.resultado.length, r.argumentos?.length ?? 0]), disponivel);
        let escolhidos = comLimite(limite);
        while (limite > 0 && JSON.stringify(escolhidos, null, 2).length > disponivel) {
            limite = Math.floor(Math.min(limite, Math.max(...resultados.map(r => Math.max(r.resultado.length, r.argumentos?.length ?? 0)))) * 0.8);
            escolhidos = comLimite(limite);
        }
        return escolhidos;
    }

    private async tryValidateTool(
        userText: string,
        intent: string,
        category: IntentCategory,
        toolName: string,
        toolOutput: string,
        messages: LLMMessage[],
        traceId?: string,
        conversationId?: string,
        finalResponse?: string,
        /** Sprint A (10/10/2026): os argumentos da chamada — o conteúdo gravado, o que foi pedido à ferramenta — para o juiz de qualidade. */
        toolInput?: unknown,
    ): Promise<void> {
        try {
            // ADR-027: sem o abort aos 60 s — ele cortava o juiz gerando. O juiz para por silêncio (motor de validação e
            // provedor), pelo "Parar" do turno e, por rodar em segundo plano, quando o PRÓXIMO pedido desta conversa começa
            // (sinal abortado em run()).
            const sinalDoTurnoAtual = this.getTurnState(conversationId).validacoesEmSegundoPlano?.signal;
            const validation = await this.observer.validate(
                userText, intent, toolName, toolOutput, finalResponse ?? '', sinalDoTurnoAtual,
                [{ tool: toolName, input: descreverArgumentos(semSigilosos(toolName, toolInput)), output: toolOutput }],
            );
            if (sinalDoTurnoAtual?.aborted) {
                log.info(`[OBSERVER] validação de ${toolName} interrompida: um pedido novo chegou nesta conversa (resultado descartado)`);
                return;
            }
            log.info(`[OBSERVER] ${validation.validationSkipped ? '⚠️ skipped' : validation.approved ? '✅' : '❌'} ${toolName} confidence=${validation.confidence} reason="${validation.reason}"`);

            // S2b: outcome binário — ValidationResult só tem {approved, reason, confidence},
            // sem sinal de parcial. category vem de intentDecision.category nos 2 call sites
            // (já IntentCategory tipado) — fonte real, não inferida. failureType ausente:
            // ValidationResult não tem taxonomia de tipo de falha, não vou inventar uma.
            if (!validation.validationSkipped) this.reflectionMemory.record({
                traceId,
                conversationId,
                userInput: userText,
                intent,
                toolUsed: toolName,
                toolOutput: toolOutput.slice(0, 1000),
                finalResponse: finalResponse?.slice(0, 500),
                approved: validation.approved,
                reason: validation.reason,
                confidence: validation.confidence,
                suggestedFix: validation.suggestedFix,
                pattern: category,
                outcome: validation.approved ? 'success' : 'failure',
                category,
            });

            if (!validation.approved && validation.confidence >= 0.6) {
                // Push existing in-flight hint (immediate, arrives at next LLM call via messages[]).
                if (validation.suggestedFix) {
                    messages.push({
                        role: 'system',
                        content: `[OBSERVER] A ferramenta "${toolName}" pode não ter atendido à solicitação. ${validation.reason} — Sugestão: ${validation.suggestedFix}`
                    });
                }
                // Also store structured feedback in the per-turn queue so the next while
                // iteration can flush it even if this async call completes later than expected.
                this.getTurnState(conversationId).pendingObserverFeedback.push(
                    `[OBSERVER] "${toolName}" — ${validation.reason} (confidence=${validation.confidence.toFixed(2)})`
                );
            }
        } catch (err) {
            log.warn(`[${this.ts()}] [VALIDATE] tryValidateTool failed (non-fatal): ${errorMessage(err)}`);
        }
    }

    // ── Response Commit Phase (Q4 pré-envio) ─────────────────────────────────

    /**
     * Valida a resposta final ANTES do envio ao usuário — fase Q4 do modelo espiral.
     * Usa Promise.race com timeout de 5 s para não bloquear UX indefinidamente.
     * Se bloqueada, substitui por resposta corrigida e registra na ReflectionMemory.
     */
    /**
     * Returns true when the response text contains success claim patterns.
     * Used to detect the LLM fabricating a positive outcome after tool failures.
     */
    private static looksLikeFalseSuccess(text: string): boolean {
        return /✅\s*\w*(gerado|enviado|criado|concluído|salvo|feito|pronto|completo|limpo|corrigido)/i.test(text)
            || /\b(gerado|enviado|criado|salvo|concluído|limpo|corrigido)\s+(com\s+sucesso|e enviado|e salvo)/i.test(text)
            || /\b(arquivo|slides?|documento|relat[oó]rio)\s+(foi\s+)?(gerado|enviado|criado|salvo|limpo|corrigido)/i.test(text)
            || /\b(foi\s+)?(enviado|gerado|salvo|limpo|corrigido)\s+(com\s+sucesso|para\s+voc[eê])/i.test(text)
            || /\bsem\s+(duplicatas?|capas?\s+duplicadas?)\b/i.test(text)
            || /\b\d+\s+slides?\s*[,.]?\s*(1|uma)\s+capa/i.test(text);
    }

    /**
     * Returns true when the response promises an ongoing/imminent action ("estou gerando
     * agora", "te envio em instantes") with high confidence — used only when NO tool ran
     * this turn (see commitResponse below), where such phrasing can only be a fabricated
     * promise, never a legitimate progress update. Kept deliberately narrow (present-
     * continuous + "agora", or an explicit imminent-delivery promise) to avoid false
     * positives on responses that legitimately describe a plan without claiming it's already
     * in motion. If this needs extending again, follow shared/contentStubPatterns.ts's
     * precedent and consolidate into a shared module instead of growing this list ad hoc.
     */
    private static looksLikePendingActionPromise(text: string): boolean {
        return /\best(ou|á)\s+\w+ndo\b[^.!?]{0,40}\b(agora|neste\s+momento)\b/i.test(text)
            || /\b(te\s+|lhe\s+)?(envio|mando)\s+em\s+(instantes|breve|seguida)\b/i.test(text)
            // \b não funciona de forma confiável após vogais acentuadas em regex JS (á não é
            // \w) — usa negative lookahead por letra em vez de \b no limite direito.
            || /\bj[aá]\s+j[aá](?![a-zà-ÿ])/i.test(text);
    }

    /**
     * Mesma classe semântica de looksLikePendingActionPromise (promessa de ação futura em vez
     * de entrega), mas construção gramatical diferente: futuro perifrástico "vou X" em vez de
     * gerúndio "estou X-ndo". Evidência real (11/07/2026): "Vou buscar informações atualizadas
     * agora." — web_search já tinha rodado com sucesso, mas a resposta não usou o resultado.
     * Deliberadamente SEPARADO de looksLikePendingActionPromise em vez de fundido nela: "vou
     * verbo... agora" é mais propenso a falso positivo em respostas legítimas que mencionam
     * "agora" mais adiante sem prometer ação nenhuma (ex: "vou explicar como isso funciona:
     * primeiro, agora observe que..."). Por isso só é usado no guard de commitResponse() que já
     * exige commit.valid===false (rejeição independente do ObserverValidator) como segundo
     * sinal — nunca sozinho, ao contrário de looksLikePendingActionPromise no caminho `!last`.
     */
    private static looksLikeUnfulfilledFuturePromise(text: string): boolean {
        return /\bvou\s+\w+[^.!?]{0,40}\b(agora|neste\s+momento)\b/i.test(text);
    }

    /**
     * Registra no rastro um envio adiado: aceito agora, entregue pelo objetivo depois da validação. `deferred` é o que separa
     * "adiada" de "entrega_confirmada" em `montarRegistroDeExecucaoDoTurno`; sem ele, o juiz lia como entregue o que ainda não saiu.
     */
    private recordDeferredDeliveryInTrace(
        trace: ExecutionTrace,
        tool: string,
        input: Record<string, unknown>,
        output: string,
    ): void {
        traceManager.addStep(trace, 'tool_call', { tool, input });
        traceManager.addStep(trace, 'tool_result', { tool, success: true, deferred: true, output });
    }

    /**
     * ADR-010 §4 — evidências candidatas do turno, derivadas de ExecutionTrace.steps. Substitui
     * `lastToolExecution` (só a última execução) como fonte para C1: no incidente River
     * (08/08/2026), a resposta falava de um ativo cujo dado veio de uma chamada ANTERIOR à
     * última, e o validador comparou contra a execução errada.
     *
     * Pareamento estrito (ADR-010 §4, risco nomeado "Reality VR"): para cada `tool_result`, olha
     * só a chamada de ferramenta IMEDIATAMENTE anterior. Se for da mesma ferramenta, usa os args
     * dela; se não for, não sobe mais no histórico atrás — reaproveitar args de uma invocação
     * NÃO-adjacente da mesma ferramenta descreveria uma evidência que não é aquela.
     *
     * Nunca lança: roda FORA do try que envolve a chamada ao juiz (ver commitResponse) — uma
     * exceção aqui não pode escapar para o catch fail-open externo.
     */
    private static evidencesFromTrace(trace: ExecutionTrace): EvidenceItem[] {
        const evidences: EvidenceItem[] = [];
        const steps = trace.steps;
        for (let i = 0; i < steps.length; i++) {
            const step = steps[i];
            if (step.type !== 'tool_result') continue;
            const d = step.data as { tool: string; success?: boolean; output?: string; error?: string; deliveryFacts?: string[]; exitCode?: number };
            // Com os fatos da entrega (ADR-007), como o modelo recebeu: sem eles a resposta final deixava de contar o fato.
            const output = d.success === false ? String(d.error ?? '') : toolResultForModel({ success: true, output: String(d.output ?? ''), deliveryFacts: d.deliveryFacts, exitCode: d.exitCode });
            if (!output) continue;

            let input: string | undefined;
            for (let j = i - 1; j >= 0; j--) {
                if (steps[j].type !== 'tool_call') continue;
                const pd = steps[j].data as { tool: string; input?: unknown };
                if (pd.tool === d.tool) {
                    try { input = JSON.stringify(pd.input); } catch { /* evidencesFromTrace nunca lança — roda fora do try do gate */ }
                }
                break;
            }

            evidences.push({ id: `E${evidences.length + 1}`, tool: d.tool, input, output, ...(d.success === false ? { falhou: true as const } : {}) });
        }
        return evidences;
    }

    /**
     * ADR-010 §10 — mensagem de bloqueio quando C1 (barreira de groundedness) não aprova a
     * entrega, e `trySynthesizePartialResponse()` (S269, 26/08/2026) não teve claim SUPPORTED
     * nenhum para reescrever a partir dele. O único contrato NEGATIVO permanece: o usuário nunca
     * recebe `response` (a alegação não sustentada) nem `g.reason` cru (texto de log/auditoria,
     * formato técnico "REJECTED: N afirmação(ões); primeira não sustentada: '...'" — não é texto
     * de usuário, mesma lição da issue 030 para `GoalBlocker.description`).
     *
     * Achado real (22/09/2026, audit log de instância em produção, 16-30/08): dos 53
     * bloqueios reais em produção, só 3 tiveram recuperação parcial (S269); os outros 50 (94%)
     * caíam aqui — e ATÉ AQUI, `REJECTED` e `NOT_EVALUABLE` recebiam o MESMO texto ("continha uma
     * afirmação que os dados não sustentam"), apesar de serem estados epistemológicos opostos
     * (ADR-010 §5): `REJECTED` é uma contradição POSITIVAMENTE determinada pela evidência;
     * `NOT_EVALUABLE` é a evidência não determinar nada — nem a favor, nem contra. Um usuário
     * perguntando sobre "DeepSeek Harness" (o mesmo caso real do S269) recebia repetidamente uma
     * mensagem que soa como "você disse algo falso", quando o caso real era "não achei confirmação
     * específica o bastante nas fontes" — a MESMA confusão que `ADR-010 §15` já proíbe
     * explicitamente ("não transformar ausência de evidência em falsidade"), só que na barreira,
     * não na mensagem final.
     *
     * Puramente determinístico — `state` já é um enum FECHADO, decidido pelo LLM Judge antes deste
     * ponto (o trabalho semântico já aconteceu); mapear texto por valor de enum já resolvido é
     * "este valor pertence a este enum?", não interpretação (RESPONSABILIDADE_ANTES_DO_MECANISMO,
     * passo 6). Herda o mesmo débito de idioma que toda mensagem fixa deste método já tinha antes
     * desta correção (Core só emite pt-BR — issue 018, fora do escopo aqui).
     */
    /**
     * Aviso de resposta entregue sem veredito do juiz (ADR-010, adendo de 14/10/2026). Texto fixo do núcleo, no idioma configurado
     * (APP_LANG) — o núcleo não tem tabela de traduções; as três línguas suportadas ficam aqui, juntas.
     */
    static readonly AVISO_SEM_VEREDITO: Record<string, string> = {
        'pt-BR': '⚠️ Não consegui conferir esta resposta contra os dados obtidos a tempo — confirme os detalhes importantes antes de usar.',
        'en-US': '⚠️ I could not check this answer against the retrieved data in time — confirm the important details before relying on it.',
        'es-ES': '⚠️ No pude verificar a tiempo esta respuesta con los datos obtenidos — confirma los detalles importantes antes de usarla.',
    };

    static comAvisoSemVeredito(resposta: string, idioma: string = process.env.APP_LANG || 'pt-BR'): string {
        const aviso = AgentLoop.AVISO_SEM_VEREDITO[idioma] ?? AgentLoop.AVISO_SEM_VEREDITO['pt-BR'];
        return `${resposta.trimEnd()}\n\n${aviso}`;
    }

    /**
     * A1-r (decisão da operadora, 05/11/2026): a mesma política de entrega com aviso, para o juiz que CONCLUIU sem achar contradição
     * mas não confirmou parte das afirmações (`NOT_EVALUABLE`). O aviso diz QUAIS afirmações não foram confirmadas — "não avaliável"
     * não é "validado". Nunca vale quando o juiz apontou contradição (ver `liberavelComAviso`).
     */
    static readonly AVISO_NAO_CONFIRMADO: Record<string, { titulo: string; mais: (n: number) => string }> = {
        'pt-BR': { titulo: '⚠️ Não encontrei, nos dados obtidos, confirmação para estes pontos — confira antes de usar:', mais: n => `…e mais ${n}` },
        'en-US': { titulo: '⚠️ I could not find confirmation in the retrieved data for these points — check them before relying on them:', mais: n => `…and ${n} more` },
        'es-ES': { titulo: '⚠️ No encontré confirmación en los datos obtenidos para estos puntos — verifícalos antes de usarlos:', mais: n => `…y ${n} más` },
    };

    /**
     * ADR-042 (A3, decisões da operadora de 19/11/2026): na conversa direta, a resposta sai antes do juiz contra a evidência,
     * com a `marca`; o que o juiz achar chega numa 2ª mensagem. Nenhum canal edita mensagem já enviada.
     */
    static readonly TEXTOS_DO_JUIZ_DEPOIS: Record<string, { marca: string; naoConferida: string; semVeredito: string; correcao: string; fonte: string }> = {
        'pt-BR': {
            marca: '🔎 Conferindo esta resposta com os dados obtidos; aviso aqui se encontrar algum erro.',
            naoConferida: '⚠️ A resposta anterior ficou sem conferência: o novo pedido interrompeu a verificação.',
            semVeredito: '⚠️ Não consegui conferir a resposta anterior contra os dados obtidos — confirme os detalhes importantes antes de usar.',
            correcao: '⚠️ Conferi a resposta anterior, e estes pontos não batem com os dados obtidos:',
            fonte: 'fonte',
        },
        'en-US': {
            marca: '🔎 Checking this answer against the retrieved data; I will post here if I find an error.',
            naoConferida: '⚠️ The previous answer was not checked: the new request interrupted the verification.',
            semVeredito: '⚠️ I could not check the previous answer against the retrieved data — confirm the important details before relying on it.',
            correcao: '⚠️ I checked the previous answer, and these points do not match the retrieved data:',
            fonte: 'source',
        },
        'es-ES': {
            marca: '🔎 Verificando esta respuesta con los datos obtenidos; aviso aquí si encuentro algún error.',
            naoConferida: '⚠️ La respuesta anterior quedó sin verificar: el nuevo pedido interrumpió la verificación.',
            semVeredito: '⚠️ No pude verificar la respuesta anterior con los datos obtenidos — confirma los detalles importantes antes de usarla.',
            correcao: '⚠️ Verifiqué la respuesta anterior, y estos puntos no coinciden con los datos obtenidos:',
            fonte: 'fuente',
        },
    };

    private static textosDoJuizDepois(idioma: string = process.env.APP_LANG || 'pt-BR') {
        return AgentLoop.TEXTOS_DO_JUIZ_DEPOIS[idioma] ?? AgentLoop.TEXTOS_DO_JUIZ_DEPOIS['pt-BR'];
    }

    /**
     * ADR-042 (code-review de 19/11/2026): a resposta como vai para o HISTÓRICO, sem a marca. Com a marca gravada, o modelo a
     * via nas próprias respostas anteriores e podia passar a escrevê-la sozinho (em objetivo, sem juiz nenhum depois).
     * Retirada exata das marcas que o próprio núcleo escreve, nos três idiomas — não interpreta texto.
     */
    static semMarcaConferindo(texto: string): string {
        for (const t of Object.values(AgentLoop.TEXTOS_DO_JUIZ_DEPOIS)) {
            const sufixo = `\n\n${t.marca}`;
            if (texto.endsWith(sufixo)) return texto.slice(0, -sufixo.length);
        }
        return texto;
    }

    /** ADR-042: a resposta que sai na hora, com a marca de que a conferência está em curso. */
    static comMarcaConferindo(resposta: string, idioma?: string): string {
        return `${resposta.trimEnd()}\n\n${AgentLoop.textosDoJuizDepois(idioma).marca}`;
    }

    /** ADR-042, D2: a correção posterior — os pontos que não conferem e, quando o juiz citou, o trecho da fonte. Sem chamada nova. */
    static correcaoDepoisDaEntrega(pontos: ReadonlyArray<{ claim: string; trecho?: string }>, idioma?: string): string {
        const t = AgentLoop.textosDoJuizDepois(idioma);
        const MOSTRAR = 8;
        const linhas = pontos.slice(0, MOSTRAR).map(p => `• ${p.claim.slice(0, 200)}${p.trecho ? `\n  ${t.fonte}: "${p.trecho.slice(0, 240)}"` : ''}`);
        if (pontos.length > MOSTRAR) linhas.push(`• …+${pontos.length - MOSTRAR}`);
        return `${t.correcao}\n${linhas.join('\n')}`;
    }

    /**
     * ADR-042: o juiz roda depois da entrega? Só na conversa direta (o objetivo usa o veredito para replanejar), com canal e
     * conversa conhecidos (sem para onde mandar a correção, ele continua na frente) e sem `JUIZ_DEPOIS_DA_ENTREGA=desligado`.
     */
    /**
     * ADR-042, revisão de 19/11/2026: a operadora escolhe em Configurações → Validadores se a conversa direta é conferida
     * contra a evidência (`CONFERENCIA_DA_CONVERSA=ligada`). Sem a variável, não é — padrão decidido por ela. Lida a cada turno,
     * para a troca no painel valer na hora. O passo de objetivo é sempre conferido: o veredito alimenta o replanejamento.
     */
    static conferenciaDaConversaLigada(valor: string | undefined = process.env.CONFERENCIA_DA_CONVERSA): boolean {
        return (valor ?? '').trim().toLowerCase() === 'ligada';
    }

    static juizDepoisDaEntrega(ctx: { goalTrace?: unknown; channel?: string; chatId?: string } | undefined, temAviso: boolean): boolean {
        if ((process.env.JUIZ_DEPOIS_DA_ENTREGA ?? '').trim().toLowerCase() === 'desligado') return false;
        return temAviso && !ctx?.goalTrace && !!ctx?.channel && !!ctx?.chatId;
    }

    static comAvisoNaoConfirmado(resposta: string, naoConfirmadas: readonly string[], idioma: string = process.env.APP_LANG || 'pt-BR'): string {
        const t = AgentLoop.AVISO_NAO_CONFIRMADO[idioma] ?? AgentLoop.AVISO_NAO_CONFIRMADO['pt-BR'];
        const MOSTRAR = 8;
        // Mesmo formato da lista de `groundingBlockedMessage` (texto simples, um ponto por linha).
        const linhas = naoConfirmadas.slice(0, MOSTRAR).map(c => `• ${c.slice(0, 160)}`);
        if (naoConfirmadas.length > MOSTRAR) linhas.push(`• ${t.mais(naoConfirmadas.length - MOSTRAR)}`);
        return `${resposta.trimEnd()}\n\n${t.titulo}\n${linhas.join('\n')}`;
    }

    /**
     * A1-r: o veredito pode ser entregue com aviso? Só `NOT_EVALUABLE` em que NENHUMA afirmação foi apontada como contradição pelo
     * juiz — contando o que o modelo disse ANTES do rebaixamento pela conferência literal da citação (`contradicaoApontada`). Regra
     * sobre campos estruturados do veredito (enum + flag), sem interpretar texto. `REJECTED` nunca passa por aqui.
     */
    static liberavelComAviso(g: { state: GroundingState; claims: ReadonlyArray<Pick<GroundedClaim, 'verdict' | 'contradicaoApontada'>> }): boolean {
        return g.state === 'NOT_EVALUABLE'
            && g.claims.some(c => c.verdict === 'NOT_EVALUABLE')
            && !g.claims.some(c => c.verdict === 'NOT_SUPPORTED' || c.contradicaoApontada === true);
    }

    /**
     * E4 (18/12/2026): o juiz de qualidade não roda no passo INTERNO de objetivo — a saída não vai ao usuário e os juízes do
     * goal a julgam. Roda no passo que escreve a resposta final (`goalTrace.respostaFinal`) e quando a resposta parece só
     * prometer a ação: a guarda de promessa pendente (abaixo) precisa do veredito dele como segundo sinal, e o juiz da etapa
     * aprova por termos em comum sem chamar o modelo (StepSemanticValidator, hitRate ≥ 0,35).
     */
    /**
     * Achado B (18/12/2026): a resposta do LLM trouxe uma chamada de ferramenta — nativa (`toolCalls`), pelo protocolo
     * (`tool_call`) ou como ação JSON no texto. Fato de forma: o texto que veio junto é narração de antes da ação.
     */
    static respostaVeioComAcao(
        hasNativeToolCalls: boolean,
        tipoDoProtocolo: string | undefined,
        atomicData: { action?: { type?: string; name?: string } } | null | undefined,
    ): boolean {
        return hasNativeToolCalls || tipoDoProtocolo === 'tool_call'
            || (atomicData?.action?.type === 'tool' && !!atomicData?.action?.name);
    }

    /**
     * Achado A (medição de 18/12/2026, 4 de 4 execuções): "como faço para adicionar as músicas novas na playlist?" foi
     * respondido FAZENDO — o agente editou a playlist sem ninguém pedir. O roteador já tinha decidido a pergunta semântica
     * (`information`: "o usuário pergunta COMO, não pede que você faça"), mas o agente não recebia esse fato. Aqui ele
     * recebe — evidência do roteador, não bloqueio: as ferramentas continuam lá, e quem decide o que fazer é o agente.
     * Fora do passo de objetivo (o planejador já decidiu que o passo age) e quando o roteador não tem certeza (< 0.65,
     * mesmo corte de `buildToolDefs`).
     */
    static diretivaDoPedidoDeInformacao(intent: Pick<IntentDecision, 'category' | 'confidence'>, channelContext: ChannelContext | undefined): string {
        if (intent.category !== 'information' || intent.confidence < 0.65 || channelContext?.goalTrace) return '';
        return '[PEDIDO DE INFORMAÇÃO] O roteador classificou esta mensagem como pedido de informação ou de orientação ' +
            '("como faço…?"): o usuário quer saber, não pediu que você faça. Responda com a explicação ou os passos. Pode ler e ' +
            'consultar o que precisar para responder certo, mas não altere arquivos, serviços nem configurações dele. Se entender ' +
            'que ele também quer que você faça, pergunte antes de fazer.';
    }

    static pulaJuizDeQualidade(channelContext: ChannelContext | undefined, response: string): boolean {
        const g = channelContext?.goalTrace;
        if (!g || g.respostaFinal) return false;
        return !(AgentLoop.looksLikePendingActionPromise(response) || AgentLoop.looksLikeUnfulfilledFuturePromise(response));
    }

    /**
     * Quais afirmações o juiz de evidência não sustentou, para o `[GROUNDING-TRACE]` da decisão. Antes só iam as contagens, e
     * um bloqueio com 11 de 12 confirmadas (17/12/2026, +10 min no objetivo) não dava para conferir depois. Trecho curto,
     * com segredos mascarados: o log já leva o pedido do usuário e a descrição do passo no mesmo registro.
     */
    static afirmacoesNaoSustentadasParaOLog(claims: readonly GroundedClaim[], max = 5): Array<{ afirmacao: string; veredito: string; contradicao?: true }> {
        return claims.filter(c => c.verdict !== 'SUPPORTED').slice(0, max).map(c => {
            const texto = mascararSegredos(c.claim.replace(/\s+/g, ' ').trim());
            return {
                afirmacao: texto.length > 200 ? `${texto.slice(0, 199)}…` : texto,
                veredito: c.verdict,
                ...(c.contradicaoApontada ? { contradicao: true as const } : {}),
            };
        });
    }

    /**
     * ADR-028: a resposta com a lista do que as ferramentas mudaram neste turno. Pedido da operadora (23/10/2026): o juiz
     * bloqueou a resposta de um turno que tinha mesclado, atualizado e apagado nós da memória, e ela nunca soube das
     * mudanças. Texto fixo do núcleo em pt-BR (mesmo débito de idioma do relato de progresso, ADR-027).
     */
    static comAlteracoes(texto: string, alteracoes: readonly string[], onde: 'neste turno' | 'neste objetivo' | 'no pedido anterior' = 'neste turno'): string {
        if (alteracoes.length === 0) return texto;
        // D4 (18/12/2026): linhas iguais viram uma, com a contagem. Caso real (17/12): 7 linhas, 3 delas o mesmo
        // "Atualizou". A linha leva só o nome, não o id: dois nós de mesmo nome dão linhas iguais — a contagem mostra que
        // foram duas alterações, em vez de esconder uma.
        const lista = AgentLoop.semLinhasRepetidas(alteracoes);
        const MOSTRAR = 20;
        const linhas = lista.slice(0, MOSTRAR).map(a => `• ${textoOuLiteral(a)}`);
        if (lista.length > MOSTRAR) linhas.push(`• …e mais ${lista.length - MOSTRAR}`);
        return `${texto.trimEnd()}\n\n📝 O que foi alterado ${onde}:\n${linhas.join('\n')}`;
    }

    private static semLinhasRepetidas(linhas: readonly string[]): string[] {
        const vezes = new Map<string, number>();
        for (const l of linhas) vezes.set(l, (vezes.get(l) ?? 0) + 1);
        return [...vezes].map(([l, n]) => (n > 1 ? `${l} (${n} vezes)` : l));
    }

    /**
     * O recibo no fim de um objetivo (ADR-028): o que mudou nos dados da pessoa e, quando ele termina sem concluir, também o que
     * rodou e pode ter mudado algo. Decisão da operadora (26/12/2026): concluído, a resposta já conta o que foi feito. Caso real:
     * cancelado depois de um comando que já tinha trocado as faixas de uma playlist, o recibo citou só a memória.
     */
    static reciboDoObjetivo(texto: string, tentativas: ReadonlyArray<Pick<GoalAttempt, 'alteracoes' | 'execucoes'>>, terminouSemConcluir: boolean, onde: 'neste objetivo' | 'no pedido anterior' = 'neste objetivo'): string {
        const alteracoes = tentativas.flatMap(t => t.alteracoes ?? []);
        const comLista = AgentLoop.comAlteracoes(texto, alteracoes, onde);
        // De trás para a frente: a linha repetida vale no lugar da última vez que rodou.
        const execucoes = terminouSemConcluir ? AgentLoop.semLinhasRepetidas(tentativas.flatMap(t => t.execucoes ?? []).reverse()).reverse() : [];
        if (execucoes.length === 0) return comLista;
        // As últimas: é nelas que está o que foi interrompido.
        const MOSTRAR = 10;
        const linhas = execucoes.slice(-MOSTRAR).map(e => `• ${textoOuLiteral(e)}`);
        if (execucoes.length > MOSTRAR) linhas.unshift(`• …e mais ${execucoes.length - MOSTRAR} antes destas`);
        return `${comLista.trimEnd()}\n\n⚙️ ${alteracoes.length > 0 ? 'Também foi executado' : 'Foi executado'}, e pode ter alterado algo:\n${linhas.join('\n')}`;
    }

    /** ADR-028: guarda o que uma chamada bem-sucedida mudou, para o fim do turno contar (ver `comAlteracoes`). */
    private registrarAlteracao(conversationId: string, result: ToolResult): void {
        if (!result.success || !result.alteracao) return;
        const turno = this.getTurnState(conversationId);
        (turno.alteracoes ??= []).push(result.alteracao);
    }

    private static groundingBlockedMessage(state: GroundingState, unconfirmedClaims?: Array<{ claim: string; verdict: string }>): string {
        const claimsList = unconfirmedClaims && unconfirmedClaims.length > 0
            ? '\n\n' + (state === 'REJECTED' ? 'Pontos divergentes encontrados:\n' : 'Pontos que não foram confirmados pelas fontes:\n') +
              unconfirmedClaims.slice(0, 3).map(c => `• ${c.claim.slice(0, 140)}`).join('\n')
            : '';

        if (state === 'UNVALIDATED') {
            return 'Não consegui confirmar se a resposta é sustentada pelos dados obtidos nesta tentativa. Pode pedir de novo?';
        }
        if (state === 'NOT_EVALUABLE') {
            const nextStep = unconfirmedClaims && unconfirmedClaims.length > 0
                ? '\n\nPode reformular pedindo menos detalhe, apontar uma fonte específica, ou solicitar que eu execute a verificação diretamente (por exemplo: "verifique meus e-mails").'
                : ' Pode reformular pedindo menos detalhe, ou apontar uma fonte específica para eu consultar?';
            return `Não encontrei, nas fontes que consultei, confirmação específica o suficiente para os detalhes da minha resposta — não é que os dados contradigam o que eu ia dizer, é que eles não chegam a confirmar.${claimsList}${nextStep}`;
        }
        const nextStep = unconfirmedClaims && unconfirmedClaims.length > 0
            ? '\n\nPode pedir de novo ou indicar a fonte correta? Vou revisar antes de responder.'
            : ' Pode pedir de novo? Vou revisar antes de responder.';
        return `A resposta que eu ia enviar continha uma afirmação que os dados coletados contradizem.${claimsList}${nextStep}`;
    }

    /**
     * Turno que o roteador marcou como exigindo ferramenta e terminou sem nenhuma executada com sucesso: a resposta
     * pode afirmar uma ação feita que nunca aconteceu ("Salvo!", "criei o arquivo"). O portão é estrutural (fato do
     * roteador + fato da execução); a pergunta "o que a resposta AFIRMA?" é do motor único — o MESMO tipo
     * `qualidade_da_resposta` que julga a resposta nos turnos com ferramenta, agora também aqui.
     *
     * - reprovado por `claimed_without_execution`: entrega a mensagem escrita pelo próprio modelo, no idioma do pedido,
     *   dizendo que nada foi feito. Outras reprovações de qualidade não bloqueiam (fora do escopo deste portão).
     * - sem veredito (prazo, modelo fora): não bloqueia — mesma política do ADR-015; fica no log e no gravador de voo.
     * - Passo de goal com evidência de passos anteriores fica de fora: o consolidador fala de ações já feitas e os
     *   validadores do goal (conclusão, evidência) são quem as confere.
     * Desliga com `VALIDACAO_ACAO_AFIRMADA=off`.
     */
    /**
     * Monta o registro factual e determinístico das ações executadas neste turno,
     * distinguindo: iniciada, concluida, falhou, adiada e entrega_confirmada.
     * Pareamento estritamente FIFO por ferramenta e tratamento uniforme para as
     * ferramentas de entrega (send_audio, send_document, send_image, send_video).
     */
    static montarRegistroDeExecucaoDoTurno(
        trace?: ExecutionTrace,
        channelContext?: ChannelContext,
        toolFailureCount = 0,
    ): string {
        const DELIVERY_TOOLS = ['send_audio', 'send_document', 'send_image', 'send_video'] as const;
        const DELIVERY_TOOL_SET = new Set<string>(DELIVERY_TOOLS);
        const steps = trace?.steps ?? [];
        const entries: Array<{ tool: string; state: 'iniciada' | 'concluida' | 'falhou' | 'adiada' | 'entrega_confirmada'; detail?: string }> = [];
        const pendingCalls = new Map<string, number[]>();

        for (const step of steps) {
            if (step.type === 'tool_call') {
                const tool = String((step.data as { tool?: string }).tool ?? '').trim();
                if (!tool) continue;
                const idx = entries.push({ tool, state: 'iniciada' }) - 1;
                const queue = pendingCalls.get(tool);
                if (queue) queue.push(idx);
                else pendingCalls.set(tool, [idx]);
            } else if (step.type === 'tool_result') {
                const d = step.data as { tool?: string; success?: boolean; output?: string; error?: string; deferred?: boolean };
                const tool = String(d.tool ?? '').trim();
                if (!tool) continue;
                let state: 'concluida' | 'falhou' | 'adiada' | 'entrega_confirmada';
                let detail: string | undefined;
                if (d.success === false) {
                    state = 'falhou';
                    detail = String(d.error ?? d.output ?? '').slice(0, 120);
                } else if (d.deferred === true) {
                    state = 'adiada';
                } else if (DELIVERY_TOOL_SET.has(tool)) {
                    state = 'entrega_confirmada';
                } else {
                    state = 'concluida';
                }
                const queue = pendingCalls.get(tool);
                const existingIdx = queue?.shift();
                if (queue && queue.length === 0) pendingCalls.delete(tool);
                if (existingIdx !== undefined) {
                    entries[existingIdx] = { tool, state, detail };
                } else {
                    entries.push({ tool, state, detail });
                }
            }
        }

        const bemSucedidas = entries.filter(e => e.state === 'concluida' || e.state === 'entrega_confirmada');
        const lines: string[] = [];
        if (bemSucedidas.length === 0) {
            lines.push('Ferramentas executadas com sucesso neste turno: nenhuma.');
        } else {
            lines.push(`Ferramentas executadas com sucesso neste turno (${bemSucedidas.length}): ${bemSucedidas.map(e => `${e.tool} [${e.state}]`).join(', ')}.`);
        }

        if (entries.length > 0) {
            lines.push('Registro individual por chamada:');
            entries.forEach((e, i) => {
                lines.push(`  [${i + 1}] ferramenta=${e.tool} estado=${e.state}${e.detail ? ` detalhe="${e.detail}"` : ''}`);
            });
        }

        if (toolFailureCount > 0 && !entries.some(e => e.state === 'falhou')) {
            lines.push(`Chamadas de ferramenta que falharam neste turno: ${toolFailureCount}.`);
        }

        const entregasConfirmadas: string[] = [];
        const entregasAdiadas: string[] = [];
        const entregasNaoExecutadas: string[] = [];
        for (const tool of DELIVERY_TOOLS) {
            const confirmada = entries.some(e => e.tool === tool && e.state === 'entrega_confirmada')
                || (tool === 'send_audio' && channelContext?.deliveryTracking?.isAudioAlreadySent?.() === true);
            const adiada = entries.some(e => e.tool === tool && e.state === 'adiada');
            // Um arquivo já entregue e outro adiado pela mesma ferramenta: os dois fatos valem.
            if (confirmada) entregasConfirmadas.push(tool);
            if (adiada) entregasAdiadas.push(tool);
            if (!confirmada && !adiada) entregasNaoExecutadas.push(tool);
        }

        if (entregasConfirmadas.length > 0) {
            lines.push(`Entregas de mídia confirmadas neste turno: ${entregasConfirmadas.join(', ')}.`);
        }
        if (entregasAdiadas.length > 0) {
            lines.push(`Entregas de mídia adiadas (aguardando validação final, ainda NÃO entregues): ${entregasAdiadas.join(', ')}. Estão registradas e saem sozinhas logo depois desta resposta.`);
        }
        if (entregasNaoExecutadas.length > 0) {
            lines.push(`Entregas de mídia NÃO executadas neste turno: ${entregasNaoExecutadas.join(', ')}.`);
        }
        return lines.join('\n');
    }

    /** Nenhuma ferramenta foi sequer pedida: refazer o turno não repete efeito nenhum. Sem rastro, não se sabe. */
    private static nenhumaFerramentaPedida(trace?: ExecutionTrace): boolean {
        return trace?.steps !== undefined && !trace.steps.some(s => s.type === 'tool_call' || s.type === 'tool_result');
    }

    private async verificarAcaoAfirmada(
        response: string,
        userText: string,
        conversationId: string,
        toolFailureCount: number,
        signal?: AbortSignal,
        channelContext?: ChannelContext,
        trace?: ExecutionTrace,
        forcarPorContexto = false,
    ): Promise<string> {
        if (process.env.VALIDACAO_ACAO_AFIRMADA === 'off' || !response.trim()) return response;
        if ((channelContext?.priorStepEvidence?.length ?? 0) > 0) return response;
        const exige = this.getTurnState(conversationId).exigeFerramenta === true;
        const conferenciaLigada = AgentLoop.conferenciaDaConversaLigada(process.env.CONFERENCIA_DA_CONVERSA);
        const teveFalhaDeFerramenta = toolFailureCount > 0;
        const teveChamadaNoTrace = (trace?.steps ?? []).some(s => s.type === 'tool_call' || s.type === 'tool_result');
        if (!forcarPorContexto && !exige && !conferenciaLigada && !teveFalhaDeFerramenta && !teveChamadaNoTrace) {
            return response;
        }
        try {
            const ferramentas = AgentLoop.montarRegistroDeExecucaoDoTurno(trace, channelContext, toolFailureCount);
            // ADR-059: as preferências vão fixas no contexto do agente; o juiz precisa saber que a resposta pode citá-las sem ferramenta.
            let contexto_do_agente = '';
            try {
                contexto_do_agente = ContextBuilder.blocoDePreferencias(
                    this.memory.getPreferences().map(p => ({ nome: p.name, texto: p.content })), Number.POSITIVE_INFINITY, 'entrada do juiz de ação afirmada');
            } catch { /* sem preferências legíveis: o juiz decide com o resto */ }
            const { veredito } = await this.motorDeValidacao.validar('qualidade_da_resposta',
                { pedido: userText, resposta: response, ferramentas, ...(contexto_do_agente ? { contexto_do_agente } : {}) },
                { conversationId, phase: 'commit-acao-afirmada', signal });
            const bloquear = veredito.estado === 'reprovado' && veredito.extras?.tipo_de_falha === 'claimed_without_execution';
            log.info(`[${this.ts()}] [ACAO-AFIRMADA] estado=${veredito.estado} falha=${veredito.extras?.tipo_de_falha ?? '-'} bloquear=${bloquear}${veredito.naoAvaliavelPorque ? ` (sem veredito: ${veredito.naoAvaliavelPorque.slice(0, 80)})` : ''}`);
            gravarEfeito({
                avaliacaoId: veredito.avaliacaoId, avaliador: 'validacao_qualidade_da_resposta',
                efeito: bloquear ? 'resposta_bloqueada' : 'resposta_liberada', detalhe: { portao: 'acao_afirmada', falha: veredito.extras?.tipo_de_falha },
                contexto: { conversationId },
            });
            if (!bloquear) return response;
            if (AgentLoop.nenhumaFerramentaPedida(trace)) this.getTurnState(conversationId).naoConcluido = 'sem_execucao';
            return veredito.extras?.mensagem_ao_usuario?.trim()
                || 'Eu disse que tinha feito a ação, mas nenhuma ferramenta correspondente foi confirmada — nada foi feito para essa ação. Pode pedir de novo?';
        } catch (err) {
            log.warn(`[${this.ts()}] [ACAO-AFIRMADA] falhou — entrega sem bloquear: ${errorMessage(err)}`);
            return response;
        }
    }

    private async commitResponse(
        response: string,
        userText: string,
        trace: ExecutionTrace,
        conversationId: string,
        signal?: AbortSignal,
        toolFailureCount = 0,
        channelContext?: ChannelContext,
    ): Promise<string> {
        const turnState = this.getTurnState(conversationId);
        const last = turnState.lastToolExecution;
        // Vale o veredito da ÚLTIMA resposta comprometida: um commit posterior que passa apaga o bloqueio anterior.
        turnState.groundingBlock = undefined;
        turnState.naoConcluido = undefined;

        // When no tool succeeded but tools did run and fail, the LLM may fabricate a success
        // message. The normal validator is skipped when last===null, so we guard here first.
        if (!last && toolFailureCount > 0 && AgentLoop.looksLikeFalseSuccess(response)) {
            log.warn(
                `[${this.ts()}] [COMMIT] False-success detected after ${toolFailureCount} tool failure(s) — blocking response`
            );
            return 'Não consegui completar a tarefa: ocorreram erros durante a execução. Por favor, reformule o pedido ou tente novamente.';
        }

        // Read-only turn with write-claim: last tool was 'read' (no write/edit/exec happened)
        // but the response claims the file was modified. This happens when ratio_limit fires
        // after a large-file read and the model hallucinates the completion of a write operation.
        // EXCEPTION: When the user asked for analysis/review/evaluation, success claims like
        // "a aula está completa" or "30 slides prontos" are legitimate outcomes of a read-only
        // turn — the read IS the goal, not a prelude to write.
        if (last && last.toolName === 'read' && toolFailureCount === 0 && AgentLoop.looksLikeFalseSuccess(response)) {
            const isAnalysisIntent = ANALYSIS_INTENT_PATTERN.test(userText);
            if (!isAnalysisIntent) {
                log.warn(
                    `[${this.ts()}] [COMMIT] False-success after read-only turn (last=read, no write) — blocking hallucinated write claim`
                );
                // NUNCA prescrever uma linguagem/runtime específico aqui (ex: "usará Python") —
                // essa é uma decisão do planner, informada pelo bloco [CAPACIDADES DO AMBIENTE]
                // (EnvironmentProbe), não algo que este guard determinístico possa garantir. Uma
                // versão anterior deste texto prometia "exec_command com Python", que é falso em
                // qualquer ambiente sem runtime Python real (comum no Windows — ver
                // EnvironmentProbe.ts) e reforçava exatamente o mesmo diagnóstico errado que
                // outras correções desta sessão eliminaram (ver extractMissingExecutable.ts,
                // pptx-generator/SKILL.md). A estratégia (script via exec_command em vez de
                // read+write inline) continua válida e é mencionada sem amarrar a uma linguagem.
                return 'Li o arquivo mas não consegui concluir a modificação: o contexto ficou grande demais para processar read+write no mesmo turno. ' +
                       'Tente novamente — prefira gerar um script executado via exec_command (na linguagem disponível no ambiente) para modificar o arquivo diretamente, sem carregar o conteúdo inteiro no contexto de uma chamada de LLM.';
            }
            // Analysis intent: success claims are legitimate read outcomes, not hallucinated writes
            log.info(`[${this.ts()}] [COMMIT] Read-only success-claim allowed for analysis intent: "${userText.slice(0, 80)}"`);
        }

        // Zero tools ran this turn, but the response promises an ongoing/imminent action
        // ("estou gerando agora e te envio em instantes"). The comment below ("no tool ran →
        // no hallucination risk") assumed silence is always safe when nothing executed — false
        // here: no tool means no background job either, so the promised delivery will never
        // arrive and the user is left waiting indefinitely. Evidence: 2026-07-05 audit log,
        // correlationId 321b0506 — user said "ok" (confirming a plan described in the previous
        // turn), UnifiedIntentRouter deterministically routed it to category=confirmation with
        // ALL tools available (not withheld), the model produced a `final_answer` with
        // toolCalls=0 claiming "Estou gerando o arquivo agora e te envio em instantes!", and
        // the turn ended there — nothing was ever generated or sent.
        if (!last && AgentLoop.looksLikePendingActionPromise(response)) {
            log.warn(`[${this.ts()}] [COMMIT] Pending-action promise with zero tool calls this turn — blocking response`);
            if (AgentLoop.nenhumaFerramentaPedida(trace)) turnState.naoConcluido = 'sem_execucao';
            return 'Falei que ia fazer algo agora, mas nenhuma ferramenta foi executada neste turno — nada foi gerado ou enviado ainda. ' +
                   'Pode pedir de novo? Desta vez a ação será executada de verdade antes de eu responder.';
        }

        // Sem tool executada o risco de alucinação de AÇÃO não some: "Salvo!" sem memory_write (09/10/2026). Quem julga é o
        // motor (a pergunta é semântica); aqui só o portão estrutural — ver verificarAcaoAfirmada.
        if (!last) return await this.verificarAcaoAfirmada(response, userText, conversationId, toolFailureCount, signal, channelContext, trace);

        try {
            // S3c — Opção B (conexão conservadora, com escopo limitado e documentado):
            // ResponseCommit não tem failureType confiável (ver S2c) — não dá pra saber
            // SE este tool tende a "alegar sucesso falso" vs. "responder truncado" vs.
            // "prometer e não executar". O que É real e confiável é tool_used (sempre
            // populado corretamente, inclusive em dados anteriores à S2). Por isso a
            // conexão aqui é só por ferramenta, e só OBSERVACIONAL: não altera
            // commit.valid/commit.blocked nem entra no prompt do LLM — apenas correlaciona
            // e loga, para medir antes de decidir se vale conectar de forma mais ativa
            // numa Sprint futura ("conectar corretamente, depois medir").
            const toolHistoryHint = this.reflectionMemory.findToolFailures(last.toolName);
            if (toolHistoryHint) {
                log.info(`[${this.ts()}] [COMMIT] Padrão histórico conhecido para tool=${last.toolName} (correlação observacional, não altera a decisão de commit): ${toolHistoryHint.split('\n')[1] ?? ''}`);
            }

            // ADR-027: espera o juiz. Antes, aos 12 s a conferência desistia e APROVAVA por padrão — 72 de 422 vezes no Windows
            // (17%) e 24 de 282 na VPS (9%), o juiz ainda trabalhando. Ele para por silêncio (motor e provedor) e pelo "Parar".
            const commit: ResponseCommit = await this.observer.validateResponseCommit(
                userText,
                last.toolName,
                last.toolOutput,
                response,
                signal,
                // Sprint V6: o julgamento de qualidade vê todas as ferramentas do turno, não só a última.
                AgentLoop.evidencesFromTrace(trace).map(e => ({ tool: e.tool, input: descreverArgumentos(e.input), output: e.output })),
                { semJuizDeQualidade: AgentLoop.pulaJuizDeQualidade(channelContext, response) },
            );

            log.info(`[${this.ts()}] [COMMIT] Q4 tool=${last.toolName} valid=${commit.valid} risk=${commit.hallucinationRisk.toFixed(2)} blocked=${commit.blocked} ms=${commit.validationMs}`);

            // Registrar na ReflectionMemory independente do resultado
            // S2c (ponto de maior risco, feito por último): outcome binário direto de
            // commit.valid — ResponseCommit não distingue partial. failureType e category
            // DELIBERADAMENTE ausentes: ResponseCommit = {valid, hallucinationRisk,
            // blocked, blockReason?} não tem taxonomia (não dá pra distinguir "alegação
            // falsa de sucesso" de "artefato não produzido" de "resposta truncada" etc. —
            // ver relatório da S2). Mapear blockReason para um BlockerKind por conveniência
            // seria inventar classificação sem base real — reason (texto livre, já rico)
            // e pattern legado continuam preservando essa informação sem distorção.
            // E4: sem julgamento não há veredito a registrar — gravar o "aprovado" fixo do pulo como sucesso inflaria a
            // taxa de acerto da ferramenta que o planejador lê. As falhas do passo continuam registradas pelo goal.
            if (!commit.juizDeQualidade) this.reflectionMemory.record({
                traceId: trace.id,
                conversationId,
                userInput: userText,
                intent: last.intent,
                toolUsed: last.toolName,
                toolOutput: last.toolOutput.slice(0, 1000),
                finalResponse: response.slice(0, 500),
                approved: commit.valid,
                reason: commit.blockReason ?? (commit.valid ? 'Q4 commit aprovado' : 'Q4 commit: risco de alucinação'),
                confidence: commit.valid ? 1 - commit.hallucinationRisk : commit.hallucinationRisk,
                pattern: commit.blocked ? 'hallucination_blocked_pre_commit' : 'commit_approved',
                outcome: commit.valid ? 'success' : 'failure',
            });

            if (commit.blocked && commit.correctedResponse) {
                log.warn(`[${this.ts()}] [COMMIT] Hallucination bloqueada (risk=${commit.hallucinationRisk.toFixed(2)}): ${commit.blockReason}`);
                return commit.correctedResponse;
            }

            // Mesma classe de bug do guard `!last` acima (pending-action promise), mas para o
            // caso em que a tool JÁ RODOU E TEVE SUCESSO — a resposta final ainda assim só
            // repete a promessa em vez de usar o resultado que já está em last.toolOutput.
            // ObserverValidator.validateResponseCommit() deliberadamente nunca bloqueia
            // rejeições vindas do caminho de qualidade via LLM (ver comentário lá: evita
            // esconder a interação do usuário e loops de erro) — então commit.valid=false
            // sozinho não basta pra corrigir aqui. Combinamos com o mesmo padrão regex já
            // testado (looksLikePendingActionPromise) como segundo sinal independente, pra não
            // bloquear por causa só de uma rejeição de qualidade genérica do LLM.
            // Evidência real (11/07/2026, Telegram): web_search rodou 2x com sucesso, resposta
            // final foi só "Vou buscar informações atualizadas agora." — ObserverValidator
            // aprovou=false confidence=0.95, mas nada impediu o envio; o usuário respondeu
            // "Conseguiu fazer isso?" sem nunca receber os dados já coletados.
            if (!commit.valid && (AgentLoop.looksLikePendingActionPromise(response) || AgentLoop.looksLikeUnfulfilledFuturePromise(response))) {
                log.warn(`[${this.ts()}] [COMMIT] Pending-action promise apesar de "${last.toolName}" já ter sucesso — bloqueando resposta`);
                return `Já executei "${last.toolName}" e tenho os resultados, mas minha resposta anterior não os apresentou — só repetiu que ia buscar. Pode perguntar de novo? Desta vez uso os dados já coletados.`;
            }

            // Bug A v2: quando validateResponseCommit usou atalho determinístico (KNOWN_GOOD_TOOLS) sem rodar
            // o juiz semântico, só aciona verificarAcaoAfirmada quando houver sinal objetivo no contexto
            // (conferência da conversa ligada ou falha no turno), preservando latência zero nos atalhos limpos.
            // Entrega adiada não é sinal: ela está registrada e sai sozinha. Contá-la chamaria um juiz a mais em todo objetivo com áudio.
            if (!commit.verificacaoSemanticaExecutada && !commit.juizDeQualidade && (channelContext?.priorStepEvidence?.length ?? 0) === 0) {
                const conferenciaLigada = AgentLoop.conferenciaDaConversaLigada(process.env.CONFERENCIA_DA_CONVERSA);
                const houveFalha = toolFailureCount > 0
                    || (trace?.steps ?? []).some(s => s.type === 'tool_result' && (s.data as { success?: boolean }).success === false);
                if (conferenciaLigada || houveFalha) {
                    const verificado = await this.verificarAcaoAfirmada(response, userText, conversationId, toolFailureCount, signal, channelContext, trace, true);
                    if (verificado !== response) return verificado;
                }
            }

            // ADR-010 (C1) — barreira de groundedness: `ResponseCommit` acima valida alucinação
            // de AÇÃO ("a ferramenta foi mesmo executada?"); este gate valida FIDELIDADE DO
            // CONTEÚDO ("os números/fatos na resposta batem com o que a ferramenta devolveu?") —
            // contrato irmão, não substituto (ADR-010 cabeçalho: "ResponseCommit NÃO foi
            // alterado"). evidencesFromTrace roda fora deste try — não pode lançar (ver seu
            // comentário) — e o try abaixo cobre só a preparação/chamada do juiz: se algo
            // escapar ANTES do try interno de validateGrounding (ex: getBudgetAuxiliar), este
            // catch bloqueia com UNVALIDATED em vez de deixar cair no catch externo fail-open.
            //
            // channelContext.priorStepEvidence (achado real, 17/08/2026 — ver comentário em
            // agentLoopTypes.ts): evidência real de steps ANTERIORES do MESMO goal, mesclada aqui
            // para o juiz também enxergar fatos legitimamente reaproveitados de um step anterior
            // (não só do ExecutionTrace deste turno). IDs renumerados sequencialmente após o
            // merge — evidencesFromTrace e priorStepEvidence numeram cada um a partir de E1/G1
            // independentemente, e o juiz recebe uma lista só, sem rótulos duplicados.
            const evidences = [...AgentLoop.evidencesFromTrace(trace), ...(channelContext?.priorStepEvidence ?? [])]
                .map((e, i) => ({ ...e, id: `E${i + 1}` }));
            if (!channelContext?.goalTrace && !AgentLoop.conferenciaDaConversaLigada()) {
                // Escolha da operadora no painel: conversa direta sem o juiz contra a evidência — nem antes, nem depois da entrega.
                log.info(`[GROUNDING-TRACE] ${JSON.stringify({ v: 1, phase: 'decision', traceId: trace.id, conversationId, path: 'conversation_check_off', evidences: evidences.length })}`);
                return response;
            }
            if (AgentLoop.juizDepoisDaEntrega(channelContext, !!this.avisarUsuario)) {
                // ADR-042 (A3): a resposta sai agora, com a marca; o mesmo julgamento roda em segundo plano, preso ao sinal da
                // conversa (ADR-027: o próximo pedido dela o interrompe — D3), e o desfecho vira uma 2ª mensagem (D1/D2).
                const sinal = this.getTurnState(conversationId).validacoesEmSegundoPlano?.signal;
                void this.julgarDepoisDaEntrega({ response, evidences, userText, conversationId, traceId: trace.id, channelContext: channelContext!, last, sinal });
                log.info(`[${this.ts()}] [GROUNDING] A3: resposta entregue antes do juiz (conversa direta); o veredito sai depois`);
                return AgentLoop.comMarcaConferindo(response);
            }
            try {
                const g = await this.observer.validateGrounding(response, evidences, signal, { traceId: trace.id, conversationId, phase: 'initial', userRequest: userText, recentMessages: channelContext?.recentMessages, ...channelContext?.goalTrace });
                // Gravador de voo (ADR-013): o que o turno fez com o veredito.
                const efeitoDoJuiz = (efeito: string, detalhe?: Record<string, unknown>): void => gravarEfeito({
                    avaliacaoId: g.avaliacaoId, avaliador: 'validacao_saida_contra_evidencia', efeito, detalhe,
                    contexto: { traceId: trace.id, conversationId, goalId: channelContext?.goalTrace?.goalId, stepId: channelContext?.goalTrace?.stepId },
                });
                if (g.state === 'VALIDATED' || g.state === 'NOT_APPLICABLE') efeitoDoJuiz('resposta_liberada', { estado: g.state });
                if (g.state !== 'VALIDATED' && g.state !== 'NOT_APPLICABLE') {
                    // O destino é decidido abaixo (parcial / com aviso / bloqueio) — esta linha só registra o veredito. Antes dizia
                    // "bloqueando entrega" também para UNVALIDATED, que é ENTREGUE com aviso desde 14/10: o log contradizia o que
                    // acontecia na linha seguinte (achado ao revisar os logs de 15–21/10/2026).
                    log.warn(`[${this.ts()}] [GROUNDING] estado=${g.state} — resposta não confirmada pelo juiz (${g.reason})`);
                    // S453: o juiz que NÃO CONCLUIU (UNVALIDATED) não disse nada da ferramenta — gravar falha nela a fazia
                    // "falhar 30%+" em findToolFailures e virar dica contra exec_command/read/memory_write (Windows, 25/10).
                    if (g.state !== 'UNVALIDATED') this.reflectionMemory.record({
                        traceId: trace.id,
                        conversationId,
                        userInput: userText,
                        intent: last.intent,
                        toolUsed: last.toolName,
                        toolOutput: last.toolOutput.slice(0, 1000),
                        finalResponse: response.slice(0, 500),
                        approved: false,
                        reason: g.reason,
                        confidence: 0,
                        pattern: 'grounding_blocked',
                        outcome: 'failure',
                        category: last.category,
                    });

                    // Achado real (26/08/2026, prompt.txt + newclaw-audit.log — "deepseek harness",
                    // 5 tentativas bloqueadas na mesma conversa): a barreira acima está correta em
                    // recusar a resposta, mas sem NENHUM caminho depois do bloqueio o usuário nunca
                    // recebia nada, mesmo quando a maioria das afirmações era sustentada e só um
                    // detalhe periférico (ex.: "com licença MIT") não era. ADR-010 §16 deixou a
                    // política de recuperação deliberadamente em aberto — isto a implementa.
                    //
                    // g.claims já decompõe a resposta em afirmação → veredito (mesma chamada de LLM
                    // que bloqueou acima); reaproveitado aqui, não recalculado. Se nenhuma afirmação
                    // foi SUPPORTED (inclui sempre o caso UNVALIDATED, cujo claims é sempre []), não
                    // há material para uma resposta parcial — cai direto no bloqueio de sempre.
                    const supportedClaims = g.claims.filter(c => c.verdict === 'SUPPORTED');

                    if (AgentLoop.liberavelComAviso(g)) {
                        // A1-r (05/11/2026) + decisão da operadora (19/11/2026): o juiz concluiu, não achou contradição, mas não
                        // confirmou parte das afirmações. Entrega-se a resposta original com o aviso de QUAIS pontos não foram
                        // confirmados, SEM tentar antes a resposta parcial: a parcial custava uma escrita nova e um 2º julgamento
                        // (03–16/11 no Windows: 43 revalidações, 15,5 min de espera, 19 descartadas). Contradição apontada — mesmo
                        // com citação que não conferiu — continua tentando a parcial e, sem ela, bloqueia (abaixo).
                        const naoConfirmadas = g.claims.filter(c => c.verdict === 'NOT_EVALUABLE').map(c => c.claim);
                        efeitoDoJuiz('resposta_entregue_com_aviso_nao_confirmada', { estado: g.state, sustentadas: supportedClaims.length, total: g.claims.length, naoConfirmadas: naoConfirmadas.length, tentouParcial: false });
                        log.warn(`[${this.ts()}] [GROUNDING] NOT_EVALUABLE sem contradição apontada — entregando COM AVISO, sem parcial (${naoConfirmadas.length} ponto(s) não confirmado(s))`);
                        // A mesma linha de decisão dos outros caminhos: sem ela, a medição do juiz (03–16/11) não contava este.
                        log.info(`[GROUNDING-TRACE] ${JSON.stringify({ v: 1, phase: 'decision', traceId: trace.id, conversationId, ...channelContext?.goalTrace, state: g.state, claimsTotal: g.claims.length, supported: supportedClaims.length, path: 'delivered_with_notice', unconfirmed: naoConfirmadas.length, naoSustentadas: AgentLoop.afirmacoesNaoSustentadasParaOLog(g.claims), evidenceSources: { turn: evidences.length - (channelContext?.priorStepEvidence?.length ?? 0), priorSteps: channelContext?.priorStepEvidence?.length ?? 0 } })}`);
                        return AgentLoop.comAvisoNaoConfirmado(response, naoConfirmadas);
                    }

                    if (supportedClaims.length > 0) {
                        const naoConfirmadas = g.claims.filter((c): c is GroundedClaim & { verdict: 'NOT_SUPPORTED' | 'NOT_EVALUABLE' } => c.verdict !== 'SUPPORTED');
                        const partial = await this.trySynthesizePartialResponse(userText, supportedClaims, evidences, signal, channelContext?.recentMessages, naoConfirmadas,
                            { traceId: trace.id, conversationId, ...channelContext?.goalTrace });
                        if (partial) {
                            log.info(`[${this.ts()}] [GROUNDING] resposta parcial (${supportedClaims.length}/${g.claims.length} afirmações sustentadas) revalidada e entregue`);
                            efeitoDoJuiz('resposta_parcial_entregue', { estado: g.state, sustentadas: supportedClaims.length, total: g.claims.length, parcialChars: partial.length, comAviso: partial.includes(MARCA_DO_AVISO_PARCIAL) });
                            log.info(`[GROUNDING-TRACE] ${JSON.stringify({ v: 1, phase: 'decision', traceId: trace.id, conversationId, ...channelContext?.goalTrace, state: g.state, claimsTotal: g.claims.length, supported: supportedClaims.length, path: 'partial_delivered', partialChars: partial.length, evidenceSources: { turn: evidences.length - (channelContext?.priorStepEvidence?.length ?? 0), priorSteps: channelContext?.priorStepEvidence?.length ?? 0 }, ...(process.env.TRACE_CONTENT === 'true' ? { deliveredText: partial.slice(0, 3000) } : {}) })}`);
                            this.reflectionMemory.record({
                                traceId: trace.id,
                                conversationId,
                                userInput: userText,
                                intent: last.intent,
                                toolUsed: last.toolName,
                                toolOutput: last.toolOutput.slice(0, 1000),
                                finalResponse: partial.slice(0, 500),
                                approved: true,
                                reason: `resposta parcial: ${supportedClaims.length}/${g.claims.length} afirmações sustentadas`,
                                confidence: 0.6,
                                pattern: 'grounding_partial_recovered',
                                outcome: 'partial',
                                category: last.category,
                            });
                            return partial;
                        }
                    }

                    if (g.state === 'UNVALIDATED') {
                        // Decisão da mantenedora (14/10/2026, ADR-010 adendo): o juiz que NÃO CONCLUIU (prazo, provedor) não disse
                        // que a resposta está errada — entrega-se a resposta com um aviso explícito de que não foi conferida, em vez
                        // de bloquear e replanejar (produção 12/10: 34 min até abandonar um pedido cuja resposta saiu em 1 min 44 s).
                        // Sem a revalidação de antes: era mais uma chamada inteira do juiz (~200 s) na frente do usuário.
                        // REJECTED (o juiz concluiu e achou contradição) continua bloqueando, com correção dirigida; NOT_EVALUABLE sem
                        // contradição apontada é entregue com aviso dos pontos não confirmados (A1-r, logo abaixo).
                        efeitoDoJuiz('resposta_entregue_sem_veredito', { estado: g.state, motivo: (g.reason ?? '').slice(0, 120) });
                        log.warn(`[${this.ts()}] [GROUNDING] juiz não concluiu — entregando COM AVISO (${g.reason})`);
                        return AgentLoop.comAvisoSemVeredito(response);
                    }

                    log.info(`[GROUNDING-TRACE] ${JSON.stringify({ v: 1, phase: 'decision', traceId: trace.id, conversationId, ...channelContext?.goalTrace, state: g.state, claimsTotal: g.claims.length, supported: supportedClaims.length, path: supportedClaims.length > 0 ? 'blocked_partial_rejected' : 'blocked_no_supported_claims', evidenceSources: { turn: evidences.length - (channelContext?.priorStepEvidence?.length ?? 0), priorSteps: channelContext?.priorStepEvidence?.length ?? 0 }, naoSustentadas: AgentLoop.afirmacoesNaoSustentadasParaOLog(g.claims) })}`);
                    efeitoDoJuiz('resposta_bloqueada', { estado: g.state, sustentadas: supportedClaims.length, total: g.claims.length, tentouParcial: supportedClaims.length > 0 });
                    turnState.groundingBlock = {
                        state: g.state,
                        unconfirmedClaims: g.claims
                            .filter((c): c is GroundedClaim & { verdict: 'NOT_SUPPORTED' | 'NOT_EVALUABLE' } => c.verdict !== 'SUPPORTED')
                            .map(c => ({ claim: c.claim, verdict: c.verdict, ...(c.trecho ? { trecho: c.trecho } : {}) })),
                    };
                    return AgentLoop.groundingBlockedMessage(g.state, turnState.groundingBlock.unconfirmedClaims);
                }
            } catch (groundingErr) {
                // O juiz nem chegou a julgar: mesma política de "sem veredito" acima — entrega com aviso (decisão de 14/10/2026).
                log.warn(`[${this.ts()}] [GROUNDING] falha antes do julgamento (${errorMessage(groundingErr)}) — entregando COM AVISO`);
                return AgentLoop.comAvisoSemVeredito(response);
            }

            return response;
        } catch (err) {
            log.warn(`[${this.ts()}] [COMMIT] commitResponse falhou (non-fatal): ${errorMessage(err)}`);
            return response; // fail-safe: nunca bloquear por erro interno de validação
        }
    }

    /**
     * ADR-010 §16 — política de recuperação para REJECTED/NOT_EVALUABLE (antes inexistente).
     *
     * Reescreve a resposta usando SOMENTE as afirmações que o juiz de groundedness já marcou como
     * SUPPORTED na mesma chamada que bloqueou a resposta original — não decide sozinho o que é
     * "verdade": só sintetiza texto a partir de um veredito que a camada de julgamento (o juiz LLM
     * de `validateGrounding`) já produziu. A síntese resultante passa pela MESMA barreira antes de
     * ser aceita (uma única vez — sem recursão, sem retry em loop): se ela também falhar, o
     * chamador cai no bloqueio padrão. "INSUFICIENTE" é um sinal estrutural que o próprio prompt
     * pede ao modelo para emitir quando os fatos sustentados não bastam para responder — checado
     * literalmente, não interpretado.
     */
    private async trySynthesizePartialResponse(
        userText: string,
        supportedClaims: GroundedClaim[],
        evidences: EvidenceItem[],
        signal?: AbortSignal,
        recentMessages?: Array<{ role: string; content: string }>,
        /** S5: o que a resposta recusada afirmava e as fontes NÃO sustentaram — o usuário precisa saber que ficou de fora. */
        unconfirmedClaims: Array<{ claim: string; verdict: 'NOT_SUPPORTED' | 'NOT_EVALUABLE'; trecho?: string }> = [],
        /**
         * De onde veio o julgamento que pediu esta síntese (mesmo traceId, conversa e goal/passo). Sem ele, o 2º julgamento ia ao
         * gravador de voo sem conversa nem traceId e não dava para ligá-lo ao 1º (medição de 17/11/2026: 43 revalidações órfãs).
         */
        contextoDoJulgamento?: Pick<GroundingTraceContext, 'traceId' | 'conversationId' | 'goalId' | 'stepId' | 'stepDescription' | 'planGeneration'>,
    ): Promise<string | null> {
        try {
            const factsList = supportedClaims.map(c => `- ${c.claim}`).join('\n');
            // Correção dirigida (14/10/2026): quando o juiz citou o trecho da fonte que contradiz a afirmação, ele vai junto — é o valor
            // que a fonte mostra. Sem ele, a reescrita sabia O QUE estava errado mas não o valor certo, e refazia a mesma conta errada
            // (produção 12/10: horários de e-mail convertidos de fuso "de cabeça", contraditos pelos cabeçalhos Date).
            const pendentes = unconfirmedClaims.slice(0, 8)
                .map(c => `- ${c.claim.slice(0, 160)} (${c.verdict === 'NOT_SUPPORTED' ? 'as fontes dizem outra coisa' : 'as fontes não confirmam'})` +
                    (c.trecho ? ` — na fonte: "${c.trecho.slice(0, 200)}"` : '')).join('\n');
            // role: 'user', não 'system' — achado real (26/08/2026, produção): uma mensagem ÚNICA
            // com role:'system' (sem nenhuma mensagem 'user') fez o provider (Ollama) devolver
            // stream vazio (`done_reason="load"`, 0 chars) em vez de gerar texto, mesmo o modelo já
            // estando carregado (uma chamada anterior, MESMO modelo, tinha acabado de responder
            // normalmente). Todo outro chamador de callLLMWithFallback nesta classe envia um
            // histórico de conversa real; todo outro ponto do projeto que faz UMA chamada avulsa
            // (ObserverValidator.validateGrounding, GoalPlanner, RiskAnalyzer, GoalExtractor,
            // DomainRegistry) usa role:'user' para essa mensagem única — nunca 'system' sozinho.
            const messages: LLMMessage[] = [{
                role: 'user',
                content:
                    `O usuário perguntou: "${userText}"\n\n` +
                    `Uma resposta anterior foi recusada porque continha afirmações não sustentadas pelas fontes consultadas. ` +
                    `Os fatos abaixo, e SOMENTE eles, já foram confirmados contra as fontes:\n${factsList}\n\n` +
                    `Escreva uma resposta curta e direta usando SOMENTE esses fatos — não acrescente nenhum detalhe, nome, ` +
                    `número, data ou afirmação que não esteja explicitamente na lista acima, mesmo que pareça óbvio ou ` +
                    `provável. Se os fatos acima não permitem responder de forma minimamente útil ao usuário, responda ` +
                    `apenas com a palavra "INSUFICIENTE" e nada mais.` +
                    (pendentes
                        ? `\n\nPontos da resposta anterior que NÃO foram confirmados (não os afirme como estavam):\n${pendentes}\n` +
                          `Quando um ponto traz o trecho da fonte, você PODE informar o valor exatamente como aparece nesse trecho — copiado, sem ` +
                          `converter fuso, unidade ou formato e sem deduzir nada a partir dele.\n` +
                          `Depois da resposta, numa linha À PARTE que comece com "${MARCA_DO_AVISO_PARCIAL}", diga em UMA frase curta, no idioma do usuário, ` +
                          `que esses pontos não puderam ser confirmados nas fontes consultadas, citando-os de forma breve. Não afirme nada sobre eles.`
                        : ''),
            }];

            const profile = this.profileRegistry.getProfileByCategory('execution');
            if (!profile) return null;
            const result = await this.callLLMWithFallback(messages, [], profile, signal, 'aux-execution-profile');
            if (result.status !== 'success' || !result.content) return null;

            // Sem `|| result.content`: extractText devolve vazio justamente quando só há controle interno.
            const bruto = extractText(result.content).trim();
            // S5: o aviso do que ficou de fora vem numa linha marcada por NÓS (marca literal) — só o corpo é revalidado; o aviso é um
            // juízo sobre o que NÃO foi confirmado, não uma afirmação de dado.
            const iAviso = bruto.indexOf(MARCA_DO_AVISO_PARCIAL);
            const text = (iAviso >= 0 ? bruto.slice(0, iAviso) : bruto).trim();
            const avisoDoModelo = iAviso >= 0 ? bruto.slice(iAviso).trim() : '';
            // Sinal estrutural literal, tolerante só a formatação (aspas, negrito markdown,
            // pontuação final) que o próprio modelo costuma acrescentar mesmo seguindo a
            // instrução "responda apenas com a palavra X" — nunca uma interpretação de sentido.
            const isInsufficientSentinel = /^["'*_\s]*INSUFICIENTE["'.!*_\s]*$/i.test(text);
            if (!text || text.length < 10 || isInsufficientSentinel) return null;

            // Sprint V3: a revalidação também julga com o pedido do usuário como contexto.
            const revalidated = await this.observer.validateGrounding(text, evidences, signal, { ...contextoDoJulgamento, phase: 'partial-revalidation', userRequest: userText, recentMessages });
            if (revalidated.state !== 'VALIDATED' && revalidated.state !== 'NOT_APPLICABLE') {
                log.warn(`[${this.ts()}] [GROUNDING] resposta parcial também não passou (estado=${revalidated.state}) — descartando`);
                return null;
            }
            // Sem o aviso do modelo, nunca silêncio: a marca e os pontos (que já estão no idioma da resposta) — melhor que entregar menos sem dizer.
            const aviso = unconfirmedClaims.length === 0 ? '' : (avisoDoModelo.length > MARCA_DO_AVISO_PARCIAL.length + 5
                ? avisoDoModelo
                : `${MARCA_DO_AVISO_PARCIAL} ${unconfirmedClaims.slice(0, 5).map(c => c.claim.slice(0, 120)).join('; ')}`);
            return aviso ? `${text}\n\n${aviso}` : text;
        } catch (err) {
            log.warn(`[${this.ts()}] [GROUNDING] síntese parcial falhou (non-fatal): ${errorMessage(err)}`);
            return null;
        }
    }

    // ── Entry points ───────────────────────────────────────────────────────────

    /**
     * Conversas com um turno em andamento agora, com há quanto tempo começaram.
     *
     * Existe porque o estado "está processando" vivia apenas no navegador: recarregar a página,
     * navegar para outra tela ou reiniciar o servidor deixava a interface sem o indicador de
     * progresso e sem o botão de parar — enquanto o turno continuava rodando aqui, consumindo
     * modelo e GPU. Quem não conhecesse o comando `/cancelar` ficava sem saída (relatado em
     * 02/08/2026, com um turno de ~50 minutos invisível na tela).
     *
     * Só leitura de mapas em memória: pode ser chamado no polling do dashboard.
     */
    public getActiveTurns(): Array<{ conversationId: string; elapsedMs: number; statusEvent?: SemanticStatusEvent }> {
        const now = Date.now();
        return [...this.activeTurns.keys()].map(conversationId => ({
            conversationId,
            elapsedMs: now - (this.turnStartTimes.get(conversationId) ?? now),
            statusEvent: this.activeTurnStates.get(conversationId)?.semanticStatus,
        }));
    }

    public cancel(conversationId: string): void {
        const ctrl = this.activeTurns.get(conversationId);
        if (ctrl) {
            ctrl.abort();
            // removed: this.activeTurns.delete(conversationId);
            // removed: this.turnStartTimes.delete
            log.info(`[${this.ts()}] [AGENT-FSM] Turn cancelled: ${conversationId}`);
        }
    }

    /**
     * ADR-027 + ADR-042 (D3): interrompe as validações em segundo plano da conversa (inclusive o juiz depois da entrega). Só sem
     * turno ativo nela: um pedido que chega com um turno rodando não apaga as validações desse turno (S224). Chamado no
     * começo do `run()` e, desde 19/11/2026, pelo `MessageBus` quando a mensagem do usuário CHEGA — na etapa 4, o `run()` só
     * começava 28 s depois (classificador de objetivo + roteador), e o juiz da resposta anterior terminava e disputava o
     * modelo com o pedido novo nesse intervalo.
     */
    public interromperValidacoesDaConversa(conversationId: string): void {
        if (this.activeTurns.has(conversationId)) return;
        const pendentes = this.validacoesPorConversa?.get(conversationId);
        if (!pendentes || pendentes.length === 0) return;
        for (const anterior of pendentes) anterior.abort();
        pendentes.length = 0;
    }

    public async process(conversationId: string, userText: string, _userId?: string, context?: ChannelContext, options?: { onStatus?: (event: SemanticStatusEvent) => void }): Promise<string | ProcessedResult> {
        return this.run(conversationId, userText, conversationId, context, options);
    }

    /** ADR-059, incremento 4: o SkillLoader deste agente (pasta `SKILLS_DIR`), para o planejador escolher na mesma pasta. */
    public getSkillLoader(): SkillLoader | undefined {
        return this.skillLoader;
    }

    /**
     * ADR-059, incremento 4: o texto das skills que o planejador escolheu para o plano vigente (`ChannelContext.skillsDoObjetivo`),
     * para o passo do goal. Substitui o gatilho casado no pedido (`getSkillContextForQuery`, que saiu). Nome que deixou de valer
     * neste sistema (removida, de outro sistema) fica de fora e o log diz qual.
     */
    private blocoDasSkillsDoObjetivo(channelContext?: ChannelContext, toolDefs: ToolDefinition[] = []): string {
        const nomes = channelContext?.skillsDoObjetivo ?? [];
        if (nomes.length === 0) return '';
        const corpos: string[] = [];
        const ausentes: string[] = [];
        for (const nome of nomes) {
            const skill = this.skillLoader?.getSkillParaCarregar(nome);
            if (!skill) { ausentes.push(nome); continue; }
            // O mesmo aviso do `carregar_ferramenta`: ferramenta citada pela skill que existe mas não está na lista deste turno.
            const naLista = new Set(toolDefs.map(d => d.name));
            const registro = this.registroDoTurno(channelContext);
            const citadas = (skill.tools ?? []).filter(f => registro.has(f) && !naLista.has(f));
            corpos.push(`### SKILL: ${skill.name}\n${skill.content}` +
                (citadas.length ? `\n[Ferramentas citadas por esta skill que não estão na lista: ${citadas.join(', ')} — carregue com ${AgentLoop.CARREGAR_FERRAMENTA} as que for usar.]` : ''));
        }
        const chars = corpos.reduce((n, c) => n + c.length, 0);
        log.info(`[SKILLS-DO-OBJETIVO] goal=${channelContext?.goalTrace?.goalId ?? '-'} step=${channelContext?.goalTrace?.stepId ?? '-'} ` +
            `skills=${nomes.filter(n => !ausentes.includes(n)).join(',') || '-'} chars=${chars}` + (ausentes.length ? ` ausentes=${ausentes.join(',')}` : ''));
        if (corpos.length === 0) return '';
        return `[SKILLS DESTE OBJETIVO — escolhidas no plano, já carregadas: siga o texto delas; não precisa carregar de novo]\n${corpos.join('\n\n')}`;
    }

    /**
     * Decisão da operadora (19/11/2026): um áudio por turno também na conversa direta. O objetivo já tinha isso
     * (`deliveryTracking.isAudioAlreadySent`, S44); a conversa direta não tinha rastreador nenhum, e em 16/11 (VPS) o mesmo
     * `send_audio` saiu duas vezes numa resposta direta. Este rastreador só registra o áudio entregue neste turno — não
     * adia nem deduplica documentos (sem `deferSendDocument`).
     */
    static rastreadorDeAudioDoTurno(): NonNullable<ChannelContext['deliveryTracking']> {
        let audioEntregue = false;
        return {
            isAudioAlreadySent: () => audioEntregue,
            onArtifactDelivered: (artefato: string) => { if (artefato === '__send_audio_delivered__') audioEntregue = true; },
        };
    }

    public async run(conversationId: string, userText: string, userId?: string, context?: ChannelContext, options?: { onStatus?: (event: SemanticStatusEvent) => void }): Promise<string | ProcessedResult> {
        if (context && !context.goalTrace && !context.deliveryTracking) {
            context = { ...context, deliveryTracking: AgentLoop.rastreadorDeAudioDoTurno() };
        }
        // ADR-027: um pedido NOVO nesta conversa interrompe a validação em segundo plano do turno anterior — ela não disputa a
        // GPU/fila com ele. Não no fim do turno: ela começa no meio dele e quase sempre termina depois da resposta (é por isso
        // que roda em segundo plano); abortá-la ali apagaria o que ela grava na ReflectionMemory.
        // Só um pedido DO USUÁRIO interrompe (turno sem goalTrace): os passos de um objetivo se sucedem em segundos e, abortando
        // a validação do passo anterior, quase nenhuma terminaria dentro de um objetivo — os sinais deles se acumulam e o próximo
        // pedido do usuário os interrompe de uma vez. E só sem turno ativo na conversa: uma chamada que será rejeitada como
        // concorrente (S224: Scheduler durante um passo) não pode apagar as validações do turno legítimo.
        // ?.: objetos parciais de teste (S101, S229) chamam run() sem o mapa — o mesmo cuidado de ferramentasDoTurno.
        // Pelo protótipo: testes (S447, S448) chamam run() sobre objetos parciais que só têm os campos.
        if (!context?.goalTrace) AgentLoop.prototype.interromperValidacoesDaConversa.call(this, conversationId);
        const pendentes = this.validacoesPorConversa?.get(conversationId) ?? [];
        const validacoesEmSegundoPlano = new AbortController();
        pendentes.push(validacoesEmSegundoPlano);
        this.validacoesPorConversa?.set(conversationId, pendentes);
        // ADR-028 (code-review): uma chamada que o guard de runWithTools vai recusar não troca nem limpa o estado do turno
        // legítimo: antes, a lista do que ele já tinha mudado sumia. A MESMA pergunta do guard (turnoAtivoNaoVencido), e sem
        // espera entre as duas, então a previsão é a decisão.
        const concorrente = this.turnoAtivoNaoVencido(conversationId);
        if (!concorrente) {
            this.activeTurnStates.set(conversationId, {
                cognitiveWorkspace: new CognitiveWorkspace(),
                lastToolExecution: null,
                pendingObserverFeedback: [],
                validacoesEmSegundoPlano,
            });
        }
        const pararRelato = this.iniciarRelatoDoTurno(conversationId, context);
        try {
            const result = await this.runWithTools(conversationId, userText, 0, userId, context, options);
            // Issues 049/053: bloqueio de grounding e falha do provedor saem como fato estruturado, não só
            // como a prosa de `text`.
            // A recusa concorrente não leva fatos do turno legítimo (o estado na tabela é o dele).
            const turnState = concorrente ? undefined : this.activeTurnStates.get(conversationId);
            const facts = {
                ...(turnState?.groundingBlock ? { groundingBlock: turnState.groundingBlock } : {}),
                ...(turnState?.providerFailure ? { providerFailure: turnState.providerFailure } : {}),
                ...(turnState?.naoConcluido ? { naoConcluido: turnState.naoConcluido } : {}),
            };
            // ADR-028: o que mudou vai junto de QUALQUER resposta do turno — a normal, a bloqueada pelo juiz, o pedido de
            // confirmação. Anexado aqui, depois do juiz, porque é fato do sistema e não afirmação do modelo. Passo de
            // objetivo fica de fora: o texto dele é material do objetivo, não a resposta ao usuário.
            const alteracoes = context?.goalTrace || (typeof result !== 'string' && result.concurrentTurnRejected)
                ? undefined : turnState?.alteracoes;
            const comLista = !alteracoes?.length ? result
                : typeof result === 'string' ? AgentLoop.comAlteracoes(result, alteracoes)
                : { ...result, text: AgentLoop.comAlteracoes(result.text, alteracoes) };
            if (Object.keys(facts).length === 0) return comLista;
            return typeof comLista === 'string'
                ? { text: comLista, ...facts }
                : { ...comLista, ...facts };
        } finally {
            // S229: o comentário anterior aqui ("movido para clearActiveTurn via MessageBus para
            // suportar Outbox") não corresponde ao código real — WebChannelAdapter/chat.ts (onde
            // vive o Outbox: asyncTurns, outbox) nunca leem activeTurns/activeTurnStates/
            // turnStartTimes; são mecanismos independentes. Sem esta chamada, nada nunca limpava
            // esses mapas (clearActiveTurn() existia mas não era chamado em lugar nenhum),
            // deixando o guard de turno concorrente preso até TURN_STALE_MS (7min) — causa raiz
            // do incidente River #2 (ver S223) e da regressão em S101.
            pararRelato();
            if (!concorrente) this.clearActiveTurn(conversationId);   // o turno legítimo limpa no próprio finally
        }
    }

    /**
     * Há um turno em andamento nesta conversa que ainda não venceu (TURN_STALE_MS)? Ponto único da pergunta: o guard de
     * `runWithTools` recusa a chamada nova quando sim, e `run()` então preserva o estado do turno legítimo (ADR-028).
     * `?.`: objetos parciais de teste (S447) não têm `turnStartTimes` — sem início conhecido, o turno conta como vencido.
     */
    private turnoAtivoNaoVencido(conversationId: string): boolean {
        if (!this.activeTurns.has(conversationId)) return false;
        const startedAt = this.turnStartTimes?.get(conversationId) || 0;
        return Date.now() - startedAt <= this.TURN_STALE_MS;
    }

    /** ADR-027: os sinais das validações em segundo plano ainda não interrompidas de cada conversa (ver run()). */
    private readonly validacoesPorConversa = new Map<string, AbortController[]>();

    /** Entrega uma mensagem ao usuário no canal/conversa do turno (ligado pelo AgentController ao MessageBus). */
    /**
     * `tipo`: 'progresso' (ADR-027, relato de andamento; o canal web mostra só o último enquanto o trabalho roda) ou
     * 'entrega' (ADR-042, a 2ª mensagem do juiz depois da entrega: vai para a fila de entregas e para o histórico da conversa).
     */
    private avisarUsuario?: (canal: string, chatId: string, texto: string, tipo?: 'progresso' | 'entrega', userId?: string) => Promise<void>;
    setAvisoAoUsuario(avisar: (canal: string, chatId: string, texto: string, tipo?: 'progresso' | 'entrega', userId?: string) => Promise<void>): void {
        this.avisarUsuario = avisar;
    }

    /**
     * ADR-042 (A3): o julgamento contra a evidência de uma resposta JÁ entregue. Mesmo juiz, mesma evidência; muda o destino
     * do veredito (decisões da operadora, 19/11/2026): aprovado → nada (D1); contradição → os pontos e o trecho da fonte, sem
     * chamada nova (D2); "não avaliável" sem contradição → o aviso da A1-r; juiz que não concluiu → uma linha dizendo que não
     * pôde conferir; pedido novo da conversa durante o julgamento → interrompe e diz que ficou "não conferida" (D3).
     * Nunca lança: roda solto (`void`) depois que o turno já respondeu.
     */
    private async julgarDepoisDaEntrega(a: {
        response: string; evidences: EvidenceItem[]; userText: string; conversationId: string; traceId: string;
        channelContext: ChannelContext; last: TurnState['lastToolExecution']; sinal?: AbortSignal;
    }): Promise<void> {
        const canal = a.channelContext.channel!;
        const chatId = a.channelContext.chatId!;
        const t = AgentLoop.textosDoJuizDepois();
        const contexto = { traceId: a.traceId, conversationId: a.conversationId, goalId: undefined, stepId: undefined };
        const enviar = async (texto: string): Promise<void> => {
            try { await this.avisarUsuario?.(canal, chatId, texto, 'entrega', a.channelContext.userId); }
            catch (err) { log.warn(`[${this.ts()}] [GROUNDING] A3: falha ao enviar o aviso posterior (${errorMessage(err)})`); }
        };
        let g: Awaited<ReturnType<ObserverValidator['validateGrounding']>>;
        try {
            g = await this.observer.validateGrounding(a.response, a.evidences, a.sinal, { traceId: a.traceId, conversationId: a.conversationId, phase: 'initial', userRequest: a.userText, recentMessages: a.channelContext.recentMessages });
        } catch (err) {
            const interrompido = a.sinal?.aborted === true;
            log.warn(`[${this.ts()}] [GROUNDING] A3: ${interrompido ? 'interrompido pelo pedido seguinte' : `falha no julgamento (${errorMessage(err)})`}`);
            await enviar(interrompido ? t.naoConferida : t.semVeredito);
            return;
        }
        const efeito = (nome: string, detalhe?: Record<string, unknown>): void => gravarEfeito({
            avaliacaoId: g.avaliacaoId, avaliador: 'validacao_saida_contra_evidencia', efeito: nome, detalhe: { ...detalhe, depoisDaEntrega: true }, contexto,
        });
        const trace = (path: string, extra?: Record<string, unknown>): void => log.info(`[GROUNDING-TRACE] ${JSON.stringify({ v: 1, phase: 'decision', traceId: a.traceId, conversationId: a.conversationId, state: g.state, claimsTotal: g.claims.length, supported: g.claims.filter(c => c.verdict === 'SUPPORTED').length, path, depoisDaEntrega: true, ...extra })}`);

        if (a.sinal?.aborted) {
            // O veredito chegou, mas a conversa já seguiu (D3): o desfecho não é entregue fora de contexto.
            efeito('juiz_depois_interrompido', { estado: g.state });
            trace('after_delivery_interrupted');
            await enviar(t.naoConferida);
            return;
        }
        if (g.state === 'VALIDATED' || g.state === 'NOT_APPLICABLE') {
            efeito('resposta_liberada', { estado: g.state });
            trace('after_delivery_confirmed');
            return;
        }
        if (g.state === 'UNVALIDATED') {
            efeito('resposta_entregue_sem_veredito', { estado: g.state, motivo: (g.reason ?? '').slice(0, 120) });
            trace('after_delivery_unvalidated');
            await enviar(t.semVeredito);
            return;
        }
        // Daqui em diante o juiz concluiu e não aprovou: a mesma gravação de falha do caminho síncrono (S453 exclui UNVALIDATED).
        if (a.last) this.reflectionMemory.record({
            traceId: a.traceId, conversationId: a.conversationId, userInput: a.userText, intent: a.last.intent, toolUsed: a.last.toolName,
            toolOutput: a.last.toolOutput.slice(0, 1000), finalResponse: a.response.slice(0, 500), approved: false, reason: g.reason,
            confidence: 0, pattern: 'grounding_blocked', outcome: 'failure', category: a.last.category,
        });
        if (AgentLoop.liberavelComAviso(g)) {
            const naoConfirmadas = g.claims.filter(c => c.verdict === 'NOT_EVALUABLE').map(c => c.claim);
            efeito('resposta_entregue_com_aviso_nao_confirmada', { estado: g.state, naoConfirmadas: naoConfirmadas.length, tentouParcial: false });
            trace('after_delivery_notice', { unconfirmed: naoConfirmadas.length });
            await enviar(AgentLoop.comAvisoNaoConfirmado('', naoConfirmadas).trim());
            return;
        }
        const pontos = g.claims.filter(c => c.verdict !== 'SUPPORTED').map(c => ({ claim: c.claim, ...(c.trecho ? { trecho: c.trecho } : {}) }));
        efeito('correcao_enviada_depois_da_entrega', { estado: g.state, pontos: pontos.length });
        trace('after_delivery_correction', { pontos: pontos.length });
        await enviar(AgentLoop.correcaoDepoisDaEntrega(pontos.length > 0 ? pontos : [{ claim: g.reason ?? '' }]));
    }

    /**
     * ADR-027 (code-review de 23/10/2026): relato de progresso também no turno de CONVERSA longo — sem teto, um comando que
     * trabalha sem parar deixava o usuário só com "Pensando...". Turno que é passo de objetivo (`goalTrace`) não relata: o
     * objetivo já relata o dele. Devolve a função que para o relato.
     */
    private iniciarRelatoDoTurno(conversationId: string, context?: ChannelContext): () => void {
        const intervalo = intervaloDoRelatoMs();
        const canal = context?.channel;
        const chatId = context?.chatId;
        if (!intervalo || !this.avisarUsuario || !canal || !chatId || context?.goalTrace) return () => { /* sem relato */ };
        const inicio = Date.now();
        const timer = setInterval(() => {
            if (!this.activeTurns.has(conversationId)) return;
            const agora = Date.now();
            log.info(`[RELATO-PROGRESSO] turno=${conversationId} há ${Math.round((agora - inicio) / 60_000)} min`);
            this.avisarUsuario?.(canal, chatId, montarRelatoDoTurno(inicio, agora, this.activeTurnStates.get(conversationId)?.semanticStatus))
                .catch(() => { /* relato nunca derruba o turno */ });
        }, intervalo);
        timer.unref?.();
        return () => clearInterval(timer);
    }

    public clearActiveTurn(conversationId: string): void {
        this.activeTurnStates.delete(conversationId);
        this.activeTurns.delete(conversationId);
        this.turnStartTimes.delete(conversationId);
        this.ferramentasDoTurno?.delete(conversationId);   // ?.: objetos parciais de teste (S101) não têm o mapa
        // Dispara cognição pós-turno (fire-and-forget — nunca bloqueia resposta)
        if (this.postTurnCallback) {
            setImmediate(this.postTurnCallback);
        }
    }

    // ── Metrics ───────────────────────────────────────────────────────────────

    private pushMetric(result: LLMResult, timeoutMs: number, totalChars: number, approxTokens: number, preferredModel: string | undefined): void {
        const fallbackModel = this.profileRegistry.resolveProfileSync('').model || 'unknown';
        const metric = buildLoopMetric(result, timeoutMs, totalChars, approxTokens, preferredModel || fallbackModel);
        this.metrics.push(metric);
        if (this.metrics.length > this.metricsMaxSize) this.metrics.shift();
    }

    public getMetrics(): { recent: LoopMetrics[]; summary: MetricsSummary } {
        return summarizeMetrics(this.metrics);
    }

    // ── Trace persistence ──────────────────────────────────────────────────────

    private persistTrace(trace: ExecutionTrace, step: number, status: string, finalResponse: string, _context?: ChannelContext): void {
        try {
            const lastStep = trace.steps[trace.steps.length - 1];
            this.memory.saveTrace({
                id: trace.id,
                conversation_id: trace.sessionId,
                step,
                decision: status,
                tool: lastStep?.type === 'tool_call' ? lastStep.data?.tool : undefined,
                input: trace.userInput,
                output: finalResponse,
                provider: this.providerFactory.getProvider()?.name,
                duration_ms: trace.totalDurationMs,
                correlation_id: trace.correlationId
            });
        } catch (e) {
            log.warn('persist_trace_failed', errorMessage(e));
        }
    }

    // ── Tool filtering by intent category ────────────────────────────────────

    // Tools always sent regardless of category (agent always needs these for delivery + memory).
    private static readonly CORE_TOOLS = new Set([
        'write', 'read', 'edit',
        'send_document', 'send_audio', 'send_image',
        'memory_search', 'memory_write',
    ]);

    // Extra tools per intent category — combined with CORE_TOOLS.
    private static readonly CATEGORY_TOOLS: Record<string, string[]> = {
        creation:         ['exec_command', 'web_search', 'web_navigate', 'memory_admin'],
        information:      ['web_search', 'web_navigate', 'weather', 'memory_admin'],
        data_analysis:    ['web_search', 'web_navigate', 'crypto_analysis', 'exec_command', 'memory_admin'],
        system_operation: ['exec_command', 'ssh_exec', 'server_config', 'memory_admin'],
        memory_operation: ['memory_admin', 'crypto_analysis', 'web_search'],
        audio:            ['exec_command'],
        vision:           ['web_navigate', 'web_search'],
        conversation:     [],
        destructive:      ['exec_command', 'ssh_exec', 'server_config'],
    };

    /**
     * ADR-021 — a seleção abaixo (skill preferida + CATEGORY_TOOLS) é DICA DE ECONOMIA, não proibição: as ferramentas que ficam de
     * fora vão num catálogo de uma linha dentro da meta-ferramenta `carregar_ferramenta`, e o agente carrega o que precisar.
     * `carregadas`: o que o agente já carregou antes neste goal — continua disponível ("carregada fica carregada").
     */
    private buildToolDefs(intent: IntentDecision, carregadas: ReadonlySet<string> = new Set()): ToolDefinition[] {
        const completa = (t: ToolExecutor): ToolDefinition => ({ name: t.name, description: t.description, parameters: t.parameters });
        const comCatalogo = (escolhidas: ToolExecutor[]): ToolDefinition[] => {
            const defs = escolhidas.map(completa);
            const catalogo = AgentLoop.definicaoDoCatalogo(this.tools, new Set(defs.map(d => d.name)), AgentLoop.temSkillsParaCarregar(this.skillLoader));
            return catalogo ? [...defs, catalogo] : defs;
        };
        // Preferred tools from skill + category tools (never exclude domain-appropriate tools).
        // Skills can add specific preferred tools, but category tools are always merged in so
        // the model still has access to domain-relevant tools (e.g. crypto_analysis for data_analysis).
        if (intent.preferredTools && intent.preferredTools.length > 0) {
            const categoryExtras = AgentLoop.CATEGORY_TOOLS[intent.category] ?? [];
            const allowed = new Set([...AgentLoop.CORE_TOOLS, ...intent.preferredTools, ...categoryExtras, ...carregadas]);
            const filtered = Array.from(this.tools.values()).filter(t => allowed.has(t.name));
            log.info(`[TOOLS] Skill-preferred filter: ${filtered.map(t => t.name).join(', ')} (${filtered.length}/${this.tools.size})`);
            return comCatalogo(filtered);
        }

        const extras = AgentLoop.CATEGORY_TOOLS[intent.category] ?? null;
        // Categoria sem lista, confiança baixa ou conversa com topicSlug: o roteador não sabe o que o turno precisa. Antes iam as
        // 22 definições completas (o "oi" de 17/10: ~69% da entrada; 24 de 695 turnos medidos em 17/11). ADR-040: o núcleo
        // completo e TODO o resto no catálogo da ADR-021 — o agente vê que cada ferramenta existe e carrega a que usar.
        if (extras === null || intent.confidence < 0.65 || (intent.category === 'conversation' && intent.topicSlug)) {
            const nucleo = Array.from(this.tools.values()).filter(t => AgentLoop.CORE_TOOLS.has(t.name) || carregadas.has(t.name));
            const motivo = extras === null ? 'categoria sem lista' : intent.confidence < 0.65 ? 'roteador sem certeza' : 'conversa com tópico';
            log.info(`[TOOLS] ${motivo} (category=${intent.category}, confidence=${intent.confidence}${intent.topicSlug ? `, topicSlug=${intent.topicSlug}` : ''}): núcleo + catálogo (${nucleo.length}/${this.tools.size} completas)`);
            return comCatalogo(nucleo);
        }

        const allowed = new Set([...AgentLoop.CORE_TOOLS, ...extras, ...carregadas]);
        const filtered = Array.from(this.tools.values()).filter(t => allowed.has(t.name));
        log.info(`[TOOLS] Category filter '${intent.category}': ${filtered.map(t => t.name).join(', ')} (${filtered.length}/${this.tools.size})`);
        return comCatalogo(filtered);
    }

    /**
     * ADR-056, RD-4 (seção 10, itens 3 e 4): o registro que ESTE turno enxerga. Sem `ferramentasPermitidas`, o registro inteiro
     * (todo turno do dono, como antes). Com a lista, só as ferramentas dela — o catálogo da ADR-021 e o `carregar_ferramenta`
     * também só mostram e carregam essas.
     */
    private registroDoTurno(ctx?: ChannelContext): ReadonlyMap<string, ToolExecutor> {
        const permitidas = ctx?.ferramentasPermitidas;
        if (!permitidas) return this.tools;
        const nomes = new Set(permitidas);
        return new Map([...this.tools].filter(([nome]) => nomes.has(nome)));
    }

    /**
     * ADR-056, RD-4: a ferramenta que este turno pode EXECUTAR. Todo caminho de execução (nativo, protocolo JSON, entrega,
     * atalho do roteador, retentativa) passa por aqui: uma ferramenta fora da lista do turno não existe para ele, mesmo que o
     * modelo a peça pelo nome (o conteúdo da fonte chega ao prompt e pode tentar isso).
     */
    private ferramentaDoTurno(nome: string, ctx?: ChannelContext): ToolExecutor | undefined {
        const ferramenta = this.tools.get(nome);
        const permitidas = ctx?.ferramentasPermitidas;
        if (!ferramenta || !permitidas || permitidas.includes(nome)) return ferramenta;
        log.warn(`[${this.ts()}] [TOOLS] "${nome}" recusada: fora das ferramentas permitidas deste turno (${permitidas.join(', ') || 'nenhuma'}; conversa ${ctx?.channel}:${ctx?.chatId})`);
        return undefined;
    }

    /** ADR-056, RD-4: a lista do turno depois do filtro da origem. Sem filtro, a lista de sempre, sem cópia. */
    private filtrarPelaOrigemDoTurno(defs: ToolDefinition[], ctx?: ChannelContext): ToolDefinition[] {
        const permitidas = ctx?.ferramentasPermitidas;
        if (!permitidas) return defs;
        const registro = this.registroDoTurno(ctx);
        const ficam = defs.filter(d => d.name !== AgentLoop.CARREGAR_FERRAMENTA && registro.has(d.name));
        // ADR-059: com filtro e nenhuma permitida, nada a carregar — nem skill (a lista do turno fica vazia, como na RD-4).
        const catalogo = AgentLoop.definicaoDoCatalogo(registro, new Set(ficam.map(d => d.name)), permitidas.length > 0 && AgentLoop.temSkillsParaCarregar(this.skillLoader));
        const lista = catalogo ? [...ficam, catalogo] : ficam;
        log.info(`[${this.ts()}] [TOOLS] filtro da origem do turno (${ctx?.channel}:${ctx?.chatId}): ${lista.length} ferramenta(s) na lista${lista.length ? ` (${lista.map(d => d.name).join(', ')})` : ''}; permitidas: ${permitidas.join(', ') || 'nenhuma'}`);
        return lista;
    }

    /** ADR-059: há skill na lista deste sistema — `carregar_ferramenta` precisa existir para o agente pedir o corpo. */
    private static temSkillsParaCarregar(loader: SkillLoader | undefined): boolean {
        try { return !!loader && indiceDeSkills(loader.getAllSkills()).listadas > 0; } catch { return false; }
    }

    /** ADR-021: nome da meta-ferramenta. Não é um ToolExecutor registrado — o AgentLoop a monta e a intercepta. */
    static readonly CARREGAR_FERRAMENTA = 'carregar_ferramenta';

    /**
     * ADR-021: a meta-ferramenta com o catálogo das ferramentas registradas que NÃO estão na lista do turno — uma linha cada, gerada
     * da própria descrição da ferramenta (resumo declarado; a definição completa vem ao carregar). undefined: nada fora da lista.
     */
    static definicaoDoCatalogo(registro: ReadonlyMap<string, ToolExecutor>, naLista: ReadonlySet<string>, carregaSkills = false): ToolDefinition | undefined {
        const fora = Array.from(registro.values()).filter(t => !naLista.has(t.name));
        if (!fora.length && !carregaSkills) return undefined;
        const primeiraFrase = (d: string) => {
            const linha = d.split(/\n/)[0].trim();
            const fim = linha.search(/[.;:](\s|$)/);
            const frase = fim > 0 ? linha.slice(0, fim) : linha;
            return frase.length > 140 ? `${frase.slice(0, 140)}…` : frase;
        };
        return {
            name: AgentLoop.CARREGAR_FERRAMENTA,
            description:
                'Carrega ferramentas que EXISTEM mas não vieram completas neste turno — use quando precisar de uma delas. ' +
                'Ficam disponíveis a partir da sua próxima resposta (e nos próximos passos do mesmo objetivo). ' +
                // ADR-059: o mesmo carregamento entrega o texto de uma skill da lista [HABILIDADES DISPONÍVEIS], pelo nome.
                (carregaSkills ? 'Também carrega o texto de uma skill pelo nome da lista de habilidades (o texto vem na resposta). ' : '') +
                (fora.length
                    ? 'Disponíveis para carregar (resumo de uma linha; a definição completa vem ao carregar):\n' +
                      fora.map(t => `- ${t.name}: ${primeiraFrase(t.description)}`).join('\n')
                    : 'Nenhuma ferramenta ficou de fora deste turno.'),
            parameters: {
                type: 'object',
                properties: { nomes: { type: 'array', items: { type: 'string' }, description: 'Nomes das ferramentas a carregar, exatamente como no catálogo.' } },
                required: ['nomes'],
            },
        };
    }

    /**
     * ADR-021: carrega ferramentas pedidas pelo agente na lista DESTE turno (e na memória do goal). Valida que existem; troca a
     * meta-ferramenta pelo catálogo atualizado (ou a remove, se nada mais ficou de fora). Devolve o texto da resposta ao agente.
     */
    private carregarFerramentas(nomesPedidos: unknown, toolDefs: ToolDefinition[], channelContext?: ChannelContext): string {
        const nomes = (Array.isArray(nomesPedidos) ? nomesPedidos : [nomesPedidos]).map(n => String(n ?? '').trim()).filter(Boolean);
        const naLista = new Set(toolDefs.map(d => d.name));
        const carregadas: string[] = [];
        const jaTinha: string[] = [];
        const inexistentes: string[] = [];
        // ADR-056, RD-4: com filtro da origem do turno, só se carrega o que o turno pode ver; o resto conta como inexistente.
        const registro = this.registroDoTurno(channelContext);
        const skills: string[] = [];
        for (const nome of nomes) {
            const t = registro.get(nome);
            if (!t && nome !== AgentLoop.CARREGAR_FERRAMENTA) {
                // ADR-059: nome de skill da lista → o corpo inteiro vai na resposta (fim do contexto; o começo não muda).
                const skill = this.skillLoader?.getSkillParaCarregar(nome);
                // ADR-059, incremento 4: a skill que o plano já escolheu está no contexto do passo — o texto não vem de novo.
                if (skill && channelContext?.skillsDoObjetivo?.includes(skill.name)) { jaTinha.push(nome); continue; }
                if (skill) {
                    const citadas = (skill.tools ?? []).filter(f => registro.has(f) && !naLista.has(f));
                    skills.push(`### SKILL: ${skill.name}\n${skill.content}` +
                        (citadas.length ? `\n[Ferramentas citadas por esta skill que não estão na lista: ${citadas.join(', ')} — carregue com ${AgentLoop.CARREGAR_FERRAMENTA} as que for usar.]` : ''));
                    log.info(`[SKILL] carregada pelo agente: ${skill.name} (${skill.content.length} chars)`);
                    continue;
                }
            }
            if (!t || nome === AgentLoop.CARREGAR_FERRAMENTA) { inexistentes.push(nome); continue; }
            if (naLista.has(nome)) { jaTinha.push(nome); continue; }
            toolDefs.push({ name: t.name, description: t.description, parameters: t.parameters });
            naLista.add(nome);
            carregadas.push(nome);
            channelContext?.ferramentasCarregadas?.add(nome);
        }
        const i = toolDefs.findIndex(d => d.name === AgentLoop.CARREGAR_FERRAMENTA);
        if (i >= 0) {
            naLista.delete(AgentLoop.CARREGAR_FERRAMENTA);
            const novo = AgentLoop.definicaoDoCatalogo(registro, naLista, AgentLoop.temSkillsParaCarregar(this.skillLoader));
            if (novo) toolDefs[i] = novo; else toolDefs.splice(i, 1);
        }
        log.info(`[${this.ts()}] [TOOLS] carregar_ferramenta pedidas=${nomes.join(',') || '-'} carregadas=${carregadas.join(',') || '-'} ja_tinha=${jaTinha.join(',') || '-'} skills=${skills.length} inexistentes=${inexistentes.join(',') || '-'}`);
        const partes: string[] = [];
        if (carregadas.length) partes.push(`Carregadas: ${carregadas.join(', ')} — disponíveis a partir da sua próxima resposta.`);
        if (jaTinha.length) partes.push(`Já estavam disponíveis: ${jaTinha.join(', ')}.`);
        if (inexistentes.length) partes.push(`Não existem: ${inexistentes.join(', ')} — use os nomes do catálogo ou da lista de habilidades.`);
        const texto = partes.join(' ');
        if (skills.length) return `${texto ? `${texto}\n\n` : ''}${skills.join('\n\n')}`;
        return texto || 'Nenhum nome de ferramenta informado.';
    }

    /**
     * ADR-061: se o agente está diante de um resultado cortado, a ferramenta que lê o resto entra na lista. Num pedido de "rodar
     * comando" ela ficava só no catálogo, e o modelo repetia o comando em vez de carregá-la (teste real, 24/12/2026).
     */
    private porLeitorDeResultadoNaLista(mensagens: LLMMessage[], toolDefs: ToolDefinition[], channelContext?: ChannelContext): void {
        if (toolDefs.some(d => d.name === 'read_document') || !this.registroDoTurno(channelContext).has('read_document')) return;
        if (mensagens.some(m => mandaLerResultado(m.content ?? ''))) this.carregarFerramentas(['read_document'], toolDefs, channelContext);
    }

    // ── LLM call with fallback ─────────────────────────────────────────────────

    private async callLLMWithFallback(messages: LLMMessage[], toolDefs: ToolDefinition[], chatProfile: ModelProfile, signal?: AbortSignal, phase: string = 'loop'): Promise<LLMResult> {
        const dinamico = computeDynamicTimeout(messages);
        const { approxTokens, totalChars, scaleMs } = dinamico;
        let timeoutMs = dinamico.timeoutMs;
        log.info(`[${this.ts()}] [TIMEOUT] Dynamic: ${Math.round(timeoutMs / 1000)}s (tokens≈${approxTokens}, chars=${totalChars}, scale=${Math.round(scaleMs / 1000)}s, clamp=[45-420]s)`);
        // ADR-024 (etapa 5): o prazo também respeita o TRABALHO medido deste modelo neste tipo de chamada (tokens ÷ velocidade
        // medida) — só ESTENDE: um modelo local lento (~38 tokens/s) não é cortado pelo prazo calibrado na nuvem. Sem limite de
        // tokens aqui: a resposta do agente varia demais (metade < 750 tokens, 5% > 13 mil — escrever um arquivo grande é
        // legítimo); contra travamento seguem a inatividade da conexão e o prazo do objetivo.
        // Sem histórico deste modelo no tipo, o ponto de partida declarado (ADR-024, decisão 2): sem ele, um modelo local cortado
        // sempre aos ~210 s nunca formaria o próprio orçamento (validação real com o modelo local, 21/10/2026).
        const medido = typeof this.providerFactory.orcamentoPeloTrabalho === 'function'
            ? this.providerFactory.orcamentoPeloTrabalho(chatProfile?.model, await this.providerFactory.raciocinioDaFuncao?.(chatProfile?.category, chatProfile?.model, chatProfile?.provider), `AgentLoop:${phase}`, totalChars, { pontoDePartida: true })
            : null;
        if (medido && medido.prazoMs > timeoutMs) {
            log.info(`[${this.ts()}] [TIMEOUT] pelo trabalho medido: ${medido.tokens} tokens (${medido.origem === 'historico' ? `histórico, n=${medido.amostras}` : 'ponto de partida declarado — sem histórico deste modelo'}) a ${medido.geracao.toFixed(1)} tok/s (modelo=${medido.modelo}) → ${Math.round(medido.prazoMs / 1000)}s (era ${Math.round(timeoutMs / 1000)}s)`);
            timeoutMs = medido.prazoMs;
        }

        const callStart = Date.now();
        try {
            const result = await generationQueue.add(
                () => this.providerFactory.chatWithFallback(messages, toolDefs, chatProfile?.provider, timeoutMs, signal, chatProfile?.model, { funcao: chatProfile?.category, diag: { component: 'AgentLoop', role: chatProfile?.category, phase, respostaDaConversa: true } }),
                { priority: TaskPriority.INTERACTIVE }
            );

            this.pushMetric(result, timeoutMs, totalChars, approxTokens, chatProfile?.model);

            if (result.status === 'timeout' || result.status === 'error') {
                const elapsed = Date.now() - callStart;
                const last = result.attempts[result.attempts.length - 1];
                log.warn(`[TIMEOUT-DETAIL] status=${result.status} promptSize=${totalChars} estimatedTokens=${approxTokens} timeoutUsed=${Math.round(timeoutMs / 1000)}s elapsed=${Math.round(elapsed / 1000)}s provider=${last?.provider || 'unknown'} model=${last?.model || 'unknown'} attempts=${result.attempts.length}`);
            }

            return result;
        } catch (error) {
            const elapsed = Date.now() - callStart;
            log.error(`Unexpected error in LLM call: ${errorMessage(error)}.`);
            log.warn(`[TIMEOUT-DETAIL] status=error promptSize=${totalChars} estimatedTokens=${approxTokens} timeoutUsed=${Math.round(timeoutMs / 1000)}s elapsed=${Math.round(elapsed / 1000)}s provider=unknown model=unknown`);
            const errorResult: LLMResult = {
                status: 'error',
                content: '',
                fallbackReason: 'error',
                fallbackMessage: 'Erro inesperado ao processar sua mensagem.',
                attempts: [{ provider: 'unknown', model: 'unknown', duration: elapsed, status: 'error', errorMessage: errorMessage(error) }]
            };
            this.pushMetric(errorResult, timeoutMs, totalChars, approxTokens, chatProfile?.model);
            return errorResult;
        }
    }

    // ── Tool-first fast path ────────────────────────────────────────────────────

    /**
     * Goal-Driven Evidence Resolution (Semantic-First):
     * Resolves a missing required tool parameter by querying evidence providers (memory)
     * and performing semantic extraction via ProviderFactory LLM capabilities.
     * 
     * Never Guess Principle: Returns the extracted structured value if supported by evidence,
     * or null if provider is unavailable, evidence is absent, or value is ambiguous.
     */
    private async resolveMissingParameterFromEvidence(
        paramName: string,
        paramSchema?: { type?: string; description?: string; enum?: string[] },
        intentContext?: string
    ): Promise<unknown | null> {
        try {
            if (!this.providerFactory) {
                log.info(`[${this.ts()}] [EVIDENCE-RESOLUTION] ProviderFactory unavailable — returning null (Never Guess)`);
                return null;
            }

            // Campanha 069 (09/10/2026): a evidência é (1) TODAS as preferências salvas, da fonte única
            // (MemoryManager.getPreferences), e (2) os nós de memória mais próximos do PEDIDO do usuário mais a descrição
            // do parâmetro. Antes a busca usava só "nome + descrição do parâmetro" ("city Nome da cidade") e descartava
            // tudo abaixo de fusedScore 0,50 — a preferência "Clima padrão: <cidade>" podia nem chegar ao extrator. Quem
            // decide se a evidência sustenta um valor é o LLM abaixo (que devolve null quando não sustenta), não um corte
            // numérico de similaridade.
            const cleanDesc = (paramSchema?.description || '').replace(/[?!.,;:]/g, '');
            const searchQuery = `${intentContext ?? ''} ${paramName} ${cleanDesc}`.trim();

            const preferencias = this.memory.getPreferences();
            // ADR-015: a "memória do pedido" é a mesma consulta da validação de suficiência (fonte única).
            const rows = this.memory.memoriaProximaDoPedido(searchQuery, 5);

            const evidencia = [
                ...preferencias.map(p => `• [preferência salva] ${p.name}: ${p.content}`),
                ...rows.map(descreverNoDaMemoria),
            ];
            if (evidencia.length === 0) return null;

            const evidenceText = evidencia.join('\n');

            // Semantic Extraction via ProviderFactory (Semantic-First, Zero Regex)
            const promptMessages: LLMMessage[] = [
                {
                    role: 'system',
                    content: 'You are an evidence extraction engine. Your task is to extract the EXACT value for a missing parameter from the provided evidence text.\n'
                        + 'CRITICAL RULE (NEVER GUESS): Return JSON format `{"value": "..."}` ONLY if the evidence text explicitly supports a valid value matching the parameter schema.\n'
                        + 'If the evidence text is ambiguous, missing, or does not clearly state the parameter value, return `{"value": null}`.\n'
                        + 'Do NOT invent, complete, or assume any value. Do NOT output any text outside the JSON object.'
                },
                {
                    role: 'user',
                    content: `Parameter Name: "${paramName}"\n`
                        + `Expected Type: "${paramSchema?.type || 'string'}"\n`
                        + `Description: "${paramSchema?.description || ''}"\n`
                        + (paramSchema?.enum ? `Allowed Enum Values: ${JSON.stringify(paramSchema.enum)}\n` : '')
                        + (intentContext ? `User Context: "${intentContext}"\n` : '')
                        + `\nEvidence Text:\n${evidenceText}`
                }
            ];

            const llmResult = await this.providerFactory.chatWithFallback(promptMessages, undefined, undefined, 8000, undefined, undefined, { diag: { component: 'AgentLoop', phase: 'evidence-check' } });
            if (llmResult.status !== 'success' || !llmResult.content) return null;

            // Safe Structured JSON Parsing & Schema Validation
            let raw = llmResult.content.trim().replace(/^```json\s*|\s*```$/g, '');
            const jsonMatch = raw.match(/\{[\s\S]*"value"[\s\S]*\}/);
            if (jsonMatch) raw = jsonMatch[0];

            let parsed: { value?: unknown };
            try {
                parsed = JSON.parse(raw);
            } catch {
                return null;
            }

            const val = parsed.value;
            if (val === null || val === undefined) return null;

            // Schema Enum Validation
            if (paramSchema?.enum && Array.isArray(paramSchema.enum)) {
                if (!paramSchema.enum.includes(String(val))) {
                    log.warn(`[${this.ts()}] [EVIDENCE-RESOLUTION] Extracted value "${val}" not in allowed enum: ${JSON.stringify(paramSchema.enum)}`);
                    return null;
                }
            }

            // Type Check Verification
            if (paramSchema?.type === 'number') {
                const num = Number(val);
                return isNaN(num) ? null : num;
            } else if (paramSchema?.type === 'boolean') {
                if (typeof val === 'boolean') return val;
                if (val === 'true' || val === '1') return true;
                if (val === 'false' || val === '0') return false;
                return null;
            }

            return String(val).trim();
        } catch (err) {
            log.warn(`[${this.ts()}] [EVIDENCE-RESOLUTION] Parameter resolution failed (non-fatal): ${errorMessage(err)}`);
        }
        return null;
    }

    /**
     * Executes a tool directly without spinning up the LLM cognition loop.
     * Returns the tool output as the final response, or null to fall back to the full loop.
     *
     * FSM transitions on success: TOOL_REQUESTED → EXECUTING_TOOL → TOOL_COMPLETED → FINAL_READY.
     * On failure (tool not found or tool error): returns null with no FSM changes so the
     * cognition loop can continue normally from THINKING state.
     */
    // Tools whose output is already a user-ready string — fast path allowed.
    // All other tools produce raw data and require LLM synthesis.
    private static readonly FAST_PATH_ALLOWED = new Set(['weather', 'send_audio', 'send_document', 'send_image', 'schedule']);

    private async toolFirstFastPath(
        conversationId: string,
        userText: string,
        intentDecision: IntentDecision,
        channelContext: ChannelContext | undefined,
        trace: ExecutionTrace,
        move: (event: AgentFSMEvent, meta?: Record<string, unknown>) => void
    ): Promise<string | ProcessedResult | null> {
        const toolName = intentDecision.toolName!;

        if (!AgentLoop.FAST_PATH_ALLOWED.has(toolName)) {
            log.info(`[FAST-PATH] Tool "${toolName}" requires LLM synthesis — falling back to cognition loop`);
            return null;
        }

        const tool = this.ferramentaDoTurno(toolName, channelContext);

        if (!tool) {
            log.warn(`[FAST-PATH] Tool "${toolName}" not registered — falling back`);
            return null;
        }

        let toolArgs: Record<string, unknown> = intentDecision.toolParams ?? {};

        // Declarative Goal-Driven Evidence Resolution:
        // Inspect tool.parameters.required and resolve any missing parameters from evidence providers before execution.
        const toolSchema = (tool as unknown as { parameters?: { required?: string[]; properties?: Record<string, { type?: string; description?: string; enum?: string[] }> } }).parameters;
        const requiredParams: string[] = Array.isArray(toolSchema?.required) ? toolSchema.required : [];
        const props = toolSchema?.properties ?? {};

        for (const paramName of requiredParams) {
            if (toolArgs[paramName] === undefined || toolArgs[paramName] === null) {
                const paramProp = props[paramName];
                const resolvedValue = await this.resolveMissingParameterFromEvidence(paramName, paramProp, userText);
                if (resolvedValue !== null) {
                    toolArgs = { ...toolArgs, [paramName]: resolvedValue };
                    log.info(`[${this.ts()}] [FAST-PATH] Required parameter "${paramName}" for tool "${toolName}" resolved from evidence: "${resolvedValue}"`);
                } else {
                    log.info(`[${this.ts()}] [FAST-PATH] Required parameter "${paramName}" missing for "${toolName}" — falling back to cognition loop`);
                    return null;
                }
            }
        }

        // ADR-005 (emenda de 05/08/2026): único despacho de tool pedida pelo modelo que NÃO passa
        // pelo ProactiveRecovery — onde o gate agora vive. Sem esta checagem, o atalho tool-first
        // seria a porta de saída que anula a proteção dos outros caminhos. Aqui não há transação
        // a criar: o atalho existe para ser barato, e devolver null faz o turno seguir pelo fluxo
        // completo, que sabe pedir autorização direito.
        if (ToolRegistry.requiresAuthorization(toolName, toolArgs)) {
            log.info(`[${this.ts()}] [FAST-PATH] "${toolName}" exige autorização — saindo do atalho para o fluxo com gate`);
            return null;
        }

        // 19/11/2026: o atalho também passa pela validação do esquema (campo obrigatório, enum, campo desconhecido) — antes
        // só o ProactiveRecovery validava, e um campo que a ferramenta não tem chegava a ela e era ignorado sem aviso.
        const erroDosArgumentos = validateToolArgs(tool as unknown as { parameters?: unknown }, toolArgs);
        if (erroDosArgumentos) {
            log.info(`[${this.ts()}] [FAST-PATH] "${toolName}" recusado pelo esquema (${erroDosArgumentos}) — caindo no loop de cognição`);
            return null;
        }

        log.info(`[${this.ts()}] [FAST-PATH] Tool-first "${toolName}" args=${JSON.stringify(semSigilosos(toolName, toolArgs))}`);

        if (typeof (tool as unknown as ContextAwareTool).setContext === 'function' && channelContext) {
            (tool as unknown as ContextAwareTool).setContext(channelContext.chatId || '', channelContext.channel, channelContext.userId);
        }

        const toolResult = await tool.execute(toolArgs);

        if (!toolResult.success) {
            // ADR-011 §9: fast path registra a falha antes de cair no loop de cognição,
            // para que subToolFailures descreva todas as falhas ocorridas, não só as
            // registradas pelos outros dois dispatches. FSM permanece em THINKING.
            traceManager.addStep(trace, 'tool_call',   { tool: toolName, input: toolArgs });
            traceManager.addStep(trace, 'tool_result', resultadoNoRastro(toolName, toolResult));
            log.warn(`[FAST-PATH] Tool "${toolName}" failed (${toolResult.error}) — falling back`);
            return null; // FSM stays in THINKING — loop proceeds normally
        }

        log.info(`[${this.ts()}] [FAST-PATH] Tool "${toolName}" succeeded (${toolResult.output.length} chars)`);

        // Commit FSM transitions only after confirmed success
        move('TOOL_REQUESTED', { step: 1, tool: toolName, mode: 'fast_path' });
        move('TOOL_COMPLETED', { step: 1, tool: toolName, success: true });

        traceManager.addStep(trace, 'tool_call',   { tool: toolName, input: toolArgs });
        traceManager.addStep(trace, 'tool_result', resultadoNoRastro(toolName, toolResult));
        this.registrarAlteracao(conversationId, toolResult);
        this.decisionMemory.recordFromLoop(toolName, true, 0, userText);
        this.skillLearner.recordPattern(toolName, true, 0, intentDecision.topicSlug);

        this.getTurnState(conversationId).lastToolExecution = {
            toolName,
            toolOutput: toolResult.output,
            intent: intentDecision.intent,
            category: intentDecision.category,
        };

        const finalText = toolResult.output;

        move('FINAL_READY', { step: 1, reason: 'tool_fast_path' });
        traceManager.completeTrace(trace, 'completed', finalText);
        this.persistTrace(trace, 1, 'completed', finalText, channelContext);

        return { text: await this.commitResponse(finalText, userText, trace, conversationId, undefined, 0, channelContext) };
    }

    /**
     * ARCH-019 (S25, Incremento 1): "Structured turn diagnostics" extraído de `runWithTools()`
     * sem mudar lógica. Bloco puramente de LEITURA — computa métricas derivadas do turno
     * inteiro e emite um único log `[TURN-DIAGNOSTICS]`; não muta nenhum estado do chamador,
     * por isso não precisa de nenhum valor de retorno (diferente dos handlers extraídos em
     * ARCH-020/S24, que sempre precisavam devolver estado atualizado).
     */
    private logTurnDiagnostics(input: TurnDiagnosticsInput): void {
        const {
            stepCount, executionMode, maxSteps, decisionCtx, getContextChars, initialContextChars,
            toolTypeCallCount, groupCallCount, cycleHistory, maxSameToolCalls: MAX_SAME_TOOL_CALLS,
            totalToolCalls, consecutiveToolFailures, toolFailureCount, totalThinkingChars,
            guardsTriggered, dedupAbortTool, memoryFirstInjected, toolFailureHintInjected,
            toolFailureHintFirstStep, toolSuccessHintInjected, toolSuccessHintFirstStep,
            observerFeedbackInjected, observerFeedbackFirstStep, reflectionHintInjected,
            intentCategory,
        } = input;

        const finalContextChars = getContextChars();
        const finalGrowthRatio  = initialContextChars > 0 ? finalContextChars / initialContextChars : 1;
        const maxSameToolCalls  = toolTypeCallCount.size > 0 ? Math.max(...toolTypeCallCount.values()) : 0;
        const maxGroupCalls     = groupCallCount.size   > 0 ? Math.max(...groupCallCount.values())    : 0;

        // ── Sprint 3.5A: Decision Impact Telemetry ──────────────────────────
        const externalSearchTools = new Set(['web_search', 'web_navigate', 'weather']);

        // eligible = condition was met; injected = hint was actually pushed to loopMessages
        // eligible=true + injected=false → regression/bug
        const memoryFirstEligible = decisionCtx.requiresMemoryFirst;

        // compliance: was the hint followed? (derived from cycleHistory with step info)
        const step1Entries       = cycleHistory.filter(h => h.step === 1);
        const step1HasMemory     = step1Entries.some(h => h.tool === 'memory_search');
        const step1HasExternal   = step1Entries.some(h => externalSearchTools.has(h.tool));
        const memoryFirstFollowed =
            memoryFirstInjected && step1HasMemory && !step1HasExternal;

        // toolFailureHint: followed if the failing tool wasn't called again after hint step
        const toolFailureHintFollowed = toolFailureHintInjected && toolFailureHintFirstStep !== null
            ? !cycleHistory.some(h => h.step > toolFailureHintFirstStep! && h.status === 'error')
            : false;

        // toolSuccessHint: followed if the flagged tool wasn't called again after hint step
        const toolSuccessHintFollowed = toolSuccessHintInjected && toolSuccessHintFirstStep !== null
            ? (() => {
                const hintedTool = Object.entries(decisionCtx.toolSuccessRates)
                    .find(([, rate]) => rate < 0.4)?.[0];
                return hintedTool
                    ? !cycleHistory.some(h => h.step > toolSuccessHintFirstStep! && h.tool === hintedTool)
                    : false;
            })()
            : false;

        // observerFeedback: followed if no new tool failures in steps after hint
        const observerFeedbackFollowed = observerFeedbackInjected && observerFeedbackFirstStep !== null
            ? !cycleHistory.some(h => h.step > observerFeedbackFirstStep! && h.status === 'error')
            : false;

        // reflectionHint (ReflectionMemory.buildContextHint): injetado uma única vez, antes
        // do step 1 — não tem "primeiro passo" dinâmico como os outros hints. "Seguido" aqui
        // significa: o turno não terminou em erro de ferramenta nem em bloqueio de commit
        // (mesma semântica de observerFeedbackFollowed, adaptada por não ter step de início).
        // S0.5 (roadmap de aprendizado): esta é a peça que faltava no mecanismo de
        // hint-compliance já existente — sem isso não há como medir se o conhecimento
        // recuperado da ReflectionMemory está de fato influenciando o turno.
        const reflectionHintFollowed = reflectionHintInjected
            ? !cycleHistory.some(h => h.status === 'error')
            : false;

        // hint compliance rate across all injected hints this turn
        let totalHintsInjected = 0;
        let totalHintsFollowed = 0;
        if (memoryFirstEligible)        { totalHintsInjected++; if (memoryFirstFollowed)    totalHintsFollowed++; }
        if (toolFailureHintInjected)    { totalHintsInjected++; if (toolFailureHintFollowed) totalHintsFollowed++; }
        if (toolSuccessHintInjected)    { totalHintsInjected++; if (toolSuccessHintFollowed) totalHintsFollowed++; }
        if (observerFeedbackInjected)   { totalHintsInjected++; if (observerFeedbackFollowed) totalHintsFollowed++; }
        if (reflectionHintInjected)     { totalHintsInjected++; if (reflectionHintFollowed)   totalHintsFollowed++; }
        const hintComplianceRate = totalHintsInjected > 0
            ? (totalHintsFollowed / totalHintsInjected).toFixed(2)
            : 'n/a';

        // knowledge-decision gap: memory available but LLM used only external tools
        const externalCallCount = cycleHistory.filter(h => externalSearchTools.has(h.tool)).length;
        const memoryCallCount   = cycleHistory.filter(h => h.tool === 'memory_search').length;
        const knowledgeDecisionGap =
            (decisionCtx.memoryConfidence !== 'none' || decisionCtx.requiresMemoryFirst) &&
            externalCallCount > 2 &&
            memoryCallCount === 0;

        // shadow enforcement candidates (would-have-triggered, no behavior change)
        // tool cooldown shadow: first tool with 2 consecutive failures in cycleHistory
        let shadowCooldown: { triggered: boolean; tool?: string; failures?: number; step?: number } = { triggered: false };
        {
            let consecutive = 0;
            let lastTool    = '';
            for (const entry of cycleHistory) {
                if (entry.status === 'error' && entry.tool === lastTool) {
                    consecutive++;
                    if (consecutive >= 2 && !shadowCooldown.triggered) {
                        shadowCooldown = { triggered: true, tool: entry.tool, failures: consecutive + 1, step: entry.step };
                    }
                } else {
                    consecutive = entry.status === 'error' ? 1 : 0;
                    lastTool    = entry.tool;
                }
            }
        }

        // dedup abort shadow: first tool that would reach MAX_SAME_TOOL_CALLS pela contagem BRUTA (todas as
        // chamadas). Desde a issue 052 a trava real só conta chamadas improdutivas — este shadow passa a
        // mostrar quando a regra ANTIGA teria encerrado o turno (mede o efeito da mudança).
        const shadowDedupTool = [...toolTypeCallCount.entries()]
            .find(([, count]) => count >= MAX_SAME_TOOL_CALLS);
        const shadowDedup = shadowDedupTool
            ? { triggered: true, tool: shadowDedupTool[0], calls: shadowDedupTool[1] }
            : { triggered: false };

        // memory-first shadow: enforcement would have changed step-1 behavior
        const shadowMemoryFirst = memoryFirstEligible && !memoryFirstFollowed;

        log.info(
            `[${this.ts()}] [TURN-DIAGNOSTICS]\n` +
            `  steps=${stepCount} mode=${executionMode} budget=${maxSteps}\n` +
            `  memory:\n` +
            `    confidence=${decisionCtx.memoryConfidence}\n` +
            `    requiresMemoryFirst=${decisionCtx.requiresMemoryFirst}\n` +
            `    hasHighRelevancePref=${decisionCtx.hasHighRelevancePreference}\n` +
            `  context:\n` +
            `    initialChars=${initialContextChars}\n` +
            `    currentChars=${finalContextChars}\n` +
            `    growthRatio=${finalGrowthRatio.toFixed(2)}\n` +
            `  tools:\n` +
            `    totalCalls=${totalToolCalls}\n` +
            `    sameToolCalls=${maxSameToolCalls}\n` +
            `    sameGroupCalls=${maxGroupCalls}\n` +
            `    consecutiveFailures=${consecutiveToolFailures}\n` +
            `    totalFailures=${toolFailureCount}\n` +
            `  reasoning:\n` +
            `    chars=${totalThinkingChars}\n` +
            `  safety:\n` +
            `    guardsTriggered=${guardsTriggered}\n` +
            `    abortReason=${dedupAbortTool || 'none'}\n` +
            `  decisionImpact:\n` +
            `    memoryFirst: eligible=${memoryFirstEligible} injected=${memoryFirstInjected} followed=${memoryFirstFollowed}\n` +
            `    toolFailureHint: injected=${toolFailureHintInjected} step=${toolFailureHintFirstStep ?? '-'} followed=${toolFailureHintFollowed}\n` +
            `    toolSuccessHint: injected=${toolSuccessHintInjected} step=${toolSuccessHintFirstStep ?? '-'} followed=${toolSuccessHintFollowed}\n` +
            `    observerFeedback: injected=${observerFeedbackInjected} step=${observerFeedbackFirstStep ?? '-'} followed=${observerFeedbackFollowed}\n` +
            `    reflectionHint: injected=${reflectionHintInjected} category=${intentCategory} followed=${reflectionHintFollowed}\n` +
            `    hintComplianceRate=${hintComplianceRate} (${totalHintsFollowed}/${totalHintsInjected})\n` +
            `    knowledgeDecisionGap=${knowledgeDecisionGap} (ext=${externalCallCount} mem=${memoryCallCount})\n` +
            `  shadowEnforcement:\n` +
            `    cooldown: triggered=${shadowCooldown.triggered}${shadowCooldown.triggered ? ` tool=${shadowCooldown.tool} failures=${shadowCooldown.failures} atStep=${shadowCooldown.step}` : ''}\n` +
            `    dedup: triggered=${shadowDedup.triggered}${shadowDedup.triggered ? ` tool=${shadowDedup.tool} calls=${shadowDedup.calls}` : ''}\n` +
            `    memoryFirst: wouldHaveChanged=${shadowMemoryFirst}`
        );
    }

    /**
     * ARCH-019 (S25, Incremento 2): "Delivery guard" extraído de `runWithTools()` sem mudar
     * lógica — se um arquivo foi escrito mas nunca enviado (ou um script gerado mas nunca
     * executado), reentra num mini-loop de LLM+tool-calling com uma instrução de entrega antes
     * de cair na síntese pós-loop. `stepCount` é o único valor mutável que precisa ser
     * devolvido explicitamente (o guard tem seu próprio laço `while` interno que o incrementa);
     * `cycleHistory`/`loopMessages` são mutados nas MESMAS referências recebidas, sem threading.
     */
    private async runDeliveryGuardPhase(
        conversationId: string,
        cycleHistory: Array<{ step: number; tool: string; input: string; status: string }>,
        loopMessages: LLMMessage[],
        toolDefs: ToolDefinition[],
        chatProfile: ModelProfile,
        turnSignal: AbortSignal,
        trace: ExecutionTrace,
        channelContext: ChannelContext | undefined,
        usedToolInputs: Set<string>,
        maxSteps: number,
        stepCount: number,
        move: (event: AgentFSMEvent, meta?: Record<string, unknown>) => void,
    ): Promise<DeliveryGuardResult> {
        // Delivery guard: if a file was written but never sent, the user received nothing.
        // Re-enter the loop with a delivery instruction before synthesis.
        //
        // Scripts (.py/.sh) are a special case: they aren't the deliverable, they're the
        // MEANS to produce one (e.g. a python-pptx generator script). Telling the agent to
        // `send_document` an unexecuted generator script is wrong — the file the user asked
        // for doesn't exist yet. Evidence: 2026-07-02 audit log, goal "gerar slides editáveis" —
        // the agent wrote tmp/gerar_slides_senac.py and workspace/gen_pptx.py in two separate
        // turns, never executed either, and both times ran out of step budget before this guard
        // could even fire (see the `stepCount < maxSteps` note below).
        // DELIVERABLE_EXTENSIONS agora vive em planning/inferExpectedExtensions.ts (ARCH-026) —
        // mesmo módulo que já centraliza SOURCE_SCRIPT_EXTENSIONS logo abaixo.
        // Fonte única com RiskAnalyzer/resolveArtifactPathFromEvidence (Sprint F2, revisão de
        // código pós-piloto R1-R7) — antes esta lista local (['.py','.sh']) e o blocklist
        // SOURCE_SCRIPT_EXTENSIONS de inferExpectedExtensions.ts divergiam sobre '.js'/'.ts',
        // fazendo o mesmo tipo de arquivo ser tratado como deliverable aqui e como script-fonte
        // (nunca deliverable) lá.
        const EXECUTABLE_SCRIPT_EXTENSIONS = [...SOURCE_SCRIPT_EXTENSIONS];
        const wroteFile = cycleHistory.some(h => h.tool === 'write' && h.status === 'success');
        // 'deferred' conta como já tratado: um send_document adiado para pós-validação (FIX E
        // acima) já está registrado para entrega via channelContext — sem isso, este guard
        // reinjetaria "[ENTREGA PENDENTE]" por cima de um arquivo que já ia ser entregue.
        const sentFile = cycleHistory.some(h => (h.tool === 'send_document' || h.tool === 'send_audio' || h.tool === 'send_image') && (h.status === 'success' || h.status === 'deferred'));
        const writtenFilePaths = cycleHistory
            .filter(h => h.tool === 'write' && h.status === 'success')
            .map(h => { try { return (JSON.parse(h.input) as Record<string, string>).path || ''; } catch { return ''; } });
        // A .html write has a PENDING (unresolved) conversion when cycleHistory proves an
        // explicit `html2pdf.sh` attempt against that exact path failed, with no later success
        // for the same path. Evidence: 2026-07-05 audit log, goal "capacidades_newclaw.html" —
        // `bash scripts/html2pdf.sh` failed (WSL/bash unavailable on this Windows machine),
        // SAFETY-GUARD capped further exec_command retries, and this guard's own message then
        // told the agent it could send the raw `.html` directly — delivering an unconverted
        // slide deck the active skill (html-pdf-converter) explicitly forbids sending via
        // send_document. Scoped ONLY to html2pdf.sh (the one conversion command the skill
        // mandates), matched against the exact write path (not just basename) since that string
        // is already available from the same `write` call args — no new tracking added.
        const htmlConversionPending = (htmlPath: string): boolean => {
            const isHtml2pdfAttempt = (h: { tool: string; input: string }) =>
                h.tool === 'exec_command' && h.input.includes(htmlPath) && h.input.toLowerCase().includes('html2pdf');
            let lastFailureIdx = -1;
            for (let i = 0; i < cycleHistory.length; i++) {
                if (isHtml2pdfAttempt(cycleHistory[i]) && cycleHistory[i].status === 'error') lastFailureIdx = i;
            }
            if (lastFailureIdx === -1) return false;
            return !cycleHistory.some((h, idx) => idx > lastFailureIdx && isHtml2pdfAttempt(h) && h.status === 'success');
        };
        const writtenPaths = writtenFilePaths
            .filter(p => DELIVERABLE_EXTENSIONS.some(ext => p.toLowerCase().endsWith(ext)))
            .filter(p => !(p.toLowerCase().endsWith('.html') && htmlConversionPending(p)));
        const writtenScriptPaths = writtenFilePaths
            .filter(p => EXECUTABLE_SCRIPT_EXTENSIONS.some(ext => p.toLowerCase().endsWith(ext)));
        // A script counts as "already executed" if any successful exec_command in this cycle
        // referenced its basename — good enough since exec_command commands are shell strings,
        // not structured paths.
        const executedScriptPaths = writtenScriptPaths.filter(scriptPath => {
            const base = scriptPath.split(/[\\/]/).pop() || scriptPath;
            return cycleHistory.some(h => h.tool === 'exec_command' && h.status === 'success' && h.input.includes(base));
        });
        const unexecutedScriptPaths = writtenScriptPaths.filter(p => !executedScriptPaths.includes(p));

        // Extra budget dedicated to this guard: the failure this fixes is precisely "ran out
        // of steps right after writing the file" (direct/conversation mode caps maxSteps=4),
        // so gating re-entry on remaining main-loop budget defeats the guard's own purpose.
        const deliveryStepCap = maxSteps + 2;

        if (wroteFile && !sentFile && (writtenPaths.length > 0 || unexecutedScriptPaths.length > 0) && stepCount < deliveryStepCap) {
            const guardMessage = unexecutedScriptPaths.length > 0
                ? `[EXECUÇÃO PENDENTE] Você criou o script ${unexecutedScriptPaths.join(', ')} mas ainda NÃO o executou. O usuário ainda NÃO recebeu nenhum arquivo. USE exec_command para RODAR o script AGORA (ex: python <script> ou bash <script>), depois entregue o arquivo gerado por ele com send_document. A tarefa SÓ está concluída quando o arquivo final for gerado e enviado.`
                : `[ENTREGA PENDENTE] Você criou o(s) arquivo(s): ${writtenPaths.join(', ')}\nO usuário ainda NÃO recebeu nada. USE send_document para entregar AGORA. Para arquivos .html, você pode enviá-los diretamente com send_document ou converter para PDF com bash scripts/html2pdf.sh antes. A tarefa SÓ está concluída quando o arquivo for enviado.`;
            log.info(`[${this.ts()}] [DELIVERY-GUARD] ${unexecutedScriptPaths.length > 0 ? 'Script created but not executed' : 'File created but not sent'} — re-entering loop: ${(unexecutedScriptPaths.length > 0 ? unexecutedScriptPaths : writtenPaths).join(', ')}`);
            loopMessages.push({ role: 'system', content: guardMessage });
            const capacidade = await AgentLoop.tetoDoPrompt(this.providerFactory, chatProfile.model);
            // Re-enter the main loop for delivery/execution steps
            while (stepCount < deliveryStepCap) {
                stepCount++;
                log.info(`[${this.ts()}] [DELIVERY] Step ${stepCount}...`);
                move('LLM_REQUEST', { step: stepCount, phase: 'delivery' });
                const deliveryResponse = await this.callLLMWithFallback(loopMessages, toolDefs, chatProfile, turnSignal, 'delivery-guard');
                move('LLM_RESPONSE', { step: stepCount, phase: 'delivery', status: deliveryResponse.status });

                if (deliveryResponse.status === 'cancelled') { move('CANCEL', { step: stepCount }); /* removed: this.activeTurns.delete(conversationId); */ return { earlyReturn: true, result: { text: 'Operação cancelada.' } }; }
                if (deliveryResponse.status === 'timeout' || deliveryResponse.status === 'error') break;

                loopMessages.push({ role: 'assistant', content: deliveryResponse.toolCalls?.length ? AgentLoop.textoJuntoDaChamada(deliveryResponse.content ?? '', capacidade) : deliveryResponse.content, toolCalls: deliveryResponse.toolCalls });

                if (deliveryResponse.toolCalls && deliveryResponse.toolCalls.length > 0) {
                    for (const toolCall of deliveryResponse.toolCalls) {
                        const tool = this.ferramentaDoTurno(toolCall.name, channelContext);
                        if (!tool) {
                            loopMessages.push({ role: 'tool', content: AgentLoop.avisoDeFerramentaInexistente(toolCall.name), tool_call_id: toolCall.id });
                            continue;
                        }
                        if (typeof (tool as unknown as ContextAwareTool).setContext === 'function' && channelContext) {
                            (tool as unknown as ContextAwareTool).setContext(channelContext.chatId || '', channelContext.channel, channelContext.userId);
                        }
                        move('TOOL_REQUESTED', { step: stepCount, tool: toolCall.name, mode: 'delivery' });
                        const result = await this.proactiveRecovery.execute(toolCall.name, toolCall.arguments, (n) => this.ferramentaDoTurno(n, channelContext) as import('./ProactiveRecovery').ToolExecutorLike | undefined, usedToolInputs, turnSignal);
                        if (result.recovered && result.recoveryNote) {
                            const kind = result.mutationKind ?? 'arg_mutation';
                            log.info(`[MUTATION] tool_mutation:\n  tool: ${result.originalToolName ?? toolCall.name}\n  kind: ${kind}\n  original: ${JSON.stringify(semSigilosos(result.originalToolName ?? toolCall.name, result.originalArgs ?? {}))}\n  modified: ${JSON.stringify(semSigilosos(result.finalToolName, result.finalArgs))}`);
                        }
                        log.info(`[${this.ts()}] [DELIVERY] ${result.finalToolName} -> ${result.result.success ? '✓' : '✗'}`);
                        loopMessages.push({ role: 'tool', content: toolResultForModel(result.result), tool_call_id: toolCall.id });
                        cycleHistory.push({ step: stepCount, tool: toolCall.name, input: JSON.stringify(toolCall.arguments), status: result.result.success ? 'success' : 'error' });
                        // No registro do turno, como os outros caminhos: sem isto o juiz e a resposta final não viam o que rodou aqui.
                        traceManager.addStep(trace, 'tool_call', { tool: result.finalToolName, input: result.finalArgs ?? toolCall.arguments });
                        traceManager.addStep(trace, 'tool_result', resultadoNoRastro(result.finalToolName, result.result));
                        this.registrarAlteracao(conversationId, result.result);
                        // Mesmo fix dos caminhos nativo/json_action acima — este é justamente o
                        // caminho que despacha send_audio/send_document/send_image/send_video
                        // (terminalTools abaixo), então é o mais relevante dos três para o gap
                        // real observado (texto do send_audio nunca persistido em lugar nenhum).
                        if (result.result.success && channelContext) {
                            await this.sessionContext?.getSessionManager().recordToolCall(
                                { channel: channelContext.channel, userId: channelContext.userId ?? conversationId },
                                result.finalToolName,
                                JSON.stringify(result.finalArgs ?? toolCall.arguments),
                            ).catch(() => {});
                        }
                        if (ToolRegistry.endsTurn(toolCall.name, result.result)) {
                            move('TOOL_COMPLETED', { step: stepCount, tool: toolCall.name, success: true });
                            move('FINAL_READY', { step: stepCount, tool: toolCall.name, terminal: true });
                            // CORREÇÃO 1: notifica GoalExecutionLoop que DELIVERY-GUARD entregou
                            // um artefato diretamente. Sem este callback, sentArtifacts nunca é
                            // atualizado e o SemanticValidator pode marcar outcome=partial antes
                            // que S10 execute, causando reentregas redundantes nos ciclos seguintes.
                            if (toolCall.name === 'send_document') {
                                const finalArgs = (result.finalArgs ?? toolCall.arguments) as Record<string, unknown>;
                                const deliveredPath = String(finalArgs['file_path'] ?? finalArgs['path'] ?? '');
                                if (deliveredPath) channelContext?.deliveryTracking?.onArtifactDelivered?.(deliveredPath);
                            }
                            traceManager.completeTrace(trace, 'completed', result.result.output);
                            this.persistTrace(trace, stepCount, 'completed', result.result.output, channelContext);
                            return { earlyReturn: true, result: result.result.output };
                        }
                        move('TOOL_COMPLETED', { step: stepCount, tool: toolCall.name, success: result.result.success });
                    }
                    continue;
                }
                // No tool calls — model gave up, break out
                break;
            }
        }
        return { earlyReturn: false, stepCount };
    }

    /**
     * ARCH-019 (S25, Incremento 3): "Post-loop synthesis" + "Fallback" extraído de
     * `runWithTools()` sem mudar lógica — é a cauda final do método, sempre termina em
     * `return`, nunca em `continue`/`break` (por isso não precisa do discriminated union usado
     * nos outros incrementos: todo caminho aqui já é um "earlyReturn" na prática, incluindo os
     * de cancelamento). Chamado do orquestrador como a última coisa dentro do `try`, logo
     * antes do `catch(fsmError)`/`finally` (que continuam em `runWithTools()`, nunca movidos —
     * precisam envolver TODAS as fases, não só esta).
     */
    private async runSynthesisAndFallbackPhase(
        conversationId: string,
        userText: string,
        cycleHistory: Array<{ step: number; tool: string; input: string; status: string }>,
        loopMessages: LLMMessage[],
        lastBestContent: string,
        dedupAbort: boolean,
        dedupAbortTool: string,
        chatProfile: ModelProfile,
        turnSignal: AbortSignal,
        trace: ExecutionTrace,
        channelContext: ChannelContext | undefined,
        stepCount: number,
        maxSteps: number,
        toolFailureCount: number,
        move: (event: AgentFSMEvent, meta?: Record<string, unknown>) => void,
        requiresReasoning: boolean,
        lastBestContentAntesDaAcao = false,
    ): Promise<string | ProcessedResult> {
        let pediuFerramenta = '';
        // Post-loop synthesis
        const executedToolsInLastStep = cycleHistory.length > 0;
        // Turno encerrado por trava de segurança (`dedupAbort`): o último texto do LLM é, por
        // construção, a narração de uma ação que NÃO chegou a continuar — nunca uma conclusão.
        // Sem este `!dedupAbort`, a síntese honesta de interrupção (dedupSynthesisBody, abaixo) era
        // pulada sempre que essa narração tinha mais de 100 caracteres.
        // Achado B (18/12/2026): mesma regra para o texto que acompanhou uma chamada de ferramenta — narração de antes
        // da ação. Sem o `!lastBestContentAntesDaAcao`, "…Adicionarei as 6 novas músicas:" (208 caracteres) pulava a
        // síntese e saiu como resposta final, mesmo com o juiz de qualidade reprovando.
        const hasGoodContent = !dedupAbort && !lastBestContentAntesDaAcao && lastBestContent && lastBestContent.length > 100;

        if (executedToolsInLastStep && !hasGoodContent) {
            // Direct delivery bypass for single evidence provider tools (weather, crypto_analysis).
            // DIRECT_DELIVERABLE_TOOLS só autoriza que a TOOL é capaz de produzir texto pronto —
            // nunca que o TURNO dispensa interpretação. Essa segunda autoridade é
            // `requiresReasoning`, decidida pelo UnifiedIntentRouter e apenas consumida aqui
            // (parâmetro, sem recalcular/rechamar route() — ver campanha "Response Contract /
            // Synthesis Authority", Sprint 8). Fonte única em `core/ToolRegistry.ts` — o mesmo
            // conjunto passou a ser consultado por `GoalExecutionLoop.buildResult()` (14/08/2026).
            const successfulExecutions = cycleHistory.filter(h => h.status === 'success');
            const isSingleDirectDelivery =
                successfulExecutions.length === 1 &&
                DIRECT_DELIVERABLE_TOOLS.includes(successfulExecutions[0].tool) &&
                requiresReasoning === false;

            if (isSingleDirectDelivery) {
                const targetTool = successfulExecutions[0].tool;
                const turnState = this.getTurnState(conversationId);
                const directOutput = turnState.lastToolExecution?.toolOutput
                    ?? loopMessages.findLast(m => m.role === 'tool')?.content;

                if (typeof directOutput === 'string' && directOutput.trim().length > 0) {
                    log.info(`[${this.ts()}] [SYNTHESIS-BYPASS] Direct delivery of ${targetTool} result (${directOutput.length} chars)`);
                    move('FINAL_READY', { step: stepCount, reason: 'direct_deliverable_tool_bypass' });
                    traceManager.completeTrace(trace, 'completed', directOutput);
                    this.persistTrace(trace, stepCount, 'completed', directOutput, channelContext);
                    return directOutput;
                }
            }

            log.info(`[${this.ts()}] [SYNTHESIS] Tools executed but response is stale/brief (${lastBestContent?.length || 0} chars). Generating post-action synthesis...`);
            move('SYNTHESIS_REQUIRED', { step: stepCount, tools: cycleHistory.length });

            const toolSummary = cycleHistory.map(h => `• ${h.tool}: ${h.status}`).join('\n');
            const dedupSynthesisBody = (() => {
                const successTools = cycleHistory.filter(h => h.status === 'success').map(h => h.tool);
                const failedTools  = cycleHistory.filter(h => h.status === 'error').map(h => h.tool);
                const successLine  = successTools.length > 0 ? `Ferramentas que FUNCIONARAM: ${successTools.join(', ')}` : '';
                const failLine     = failedTools.length  > 0 ? `Ferramentas que FALHARAM: ${failedTools.join(', ')}` : '';
                return (
                    `O trabalho parou antes do fim: a ferramenta "${dedupAbortTool}" foi chamada repetidamente. Isto é só para você; não vai na resposta.\n\n` +
                    `Resultado real das ações executadas:\n${toolSummary}\n\n` +
                    (successLine ? `${successLine}\n` : '') +
                    (failLine    ? `${failLine}\n`    : '') +
                    `\nIMPORTANTE: NÃO invente falhas para ferramentas listadas como "success" acima.\n` +
                    `Responda ao pedido com o que foi obtido, começando pelo que interessa ao usuário. Se faltou alguma parte do pedido, ` +
                    `diga qual em uma frase, em palavras comuns, e o que pode ser feito a seguir. Não escreva um relatório da execução: ` +
                    `nada de lista de passos feitos, nomes de ferramentas, repetição, limite ou arquivos de controle. Seja direto e honesto.`
                );
            })();
            // Distinguish info-retrieval tools from file-operation tools so the synthesis
            // instruction is context-appropriate: "present the data" vs "confirm changes".
            const INFO_TOOLS = new Set([
                'web_search', 'web_navigate', 'weather', 'crypto_analysis', 'memory_search', 'api_request',
                'read', 'read_document', 'list_workspace', 'analyze_workspace_groups',
            ]);
            const isInfoRetrieval = cycleHistory.length > 0 && cycleHistory.every(h => INFO_TOOLS.has(h.tool));
            const reachedMaxSteps = stepCount >= maxSteps;
            const budgetNotice = reachedMaxSteps
                ? `\n\nATENÇÃO AO LIMITE DE PASSOS: O orçamento de passos deste turno foi esgotado (${stepCount}/${maxSteps} passos executados). Se a solicitação do usuário envolvia checagens, testes ou execuções que NÃO aparecem na lista de ferramentas executadas acima, declare explicitamente ao usuário que elas NÃO foram executadas (por exemplo: se você apenas leu um script ou arquivo, diga que leu as informações, mas NÃO afirme que executou a checagem ou o script).`
                : '';
            // For info-retrieval, always present collected data — even when dedup aborted.
            // dedupSynthesisBody is reserved for file/command loops where "how to proceed" makes sense.
            const infoRetrievalSynthesisBody = (() => {
                const failedTools = cycleHistory.filter(h => h.status === 'error');
                const base = `Você consultou as seguintes fontes:\n${toolSummary}\n\nApresente os dados/resultados das fontes que FUNCIONARAM diretamente ao usuário, como se estivesse respondendo uma pergunta. Não descreva o que você fez — apresente os dados em si.`;
                // O ramo de dedup abaixo já proibia inventar FALHA ("NÃO invente falhas para
                // ferramentas listadas como success"). Faltava a proibição simétrica exatamente
                // onde o risco é inventar DADO: este ramo é o único que existe para apresentar
                // valores vindos de fonte externa. Incidente 08/08/2026 (River): crypto_analysis
                // devolveu "Preço: $2,8 | 24h: -6,62% | MCap: $54.87M" e estava PRESENTE no
                // contexto da síntese (primeira tool message, dentro do budget) — a resposta
                // entregue ao usuário foi "$0,7834 | alta de 5,2% | ~$95 milhões", os quatro
                // números fabricados. Depois foram gravados em arquivo e citados, no turno
                // seguinte, como "registros internos de cotações" (ver RFC-006).
                const noFabrication =
                    `\n\nREGRA ABSOLUTA — NÃO FABRIQUE DADO: todo número, preço, percentual, data ` +
                    `ou nome próprio da sua resposta precisa aparecer LITERALMENTE no resultado de ` +
                    `ferramenta acima. Não estime, não arredonde de memória, não complete o que ` +
                    `faltou com valor plausível. Se o dado pedido não estiver nos resultados, diga ` +
                    `explicitamente que não foi obtido — uma resposta incompleta e honesta é ` +
                    `correta; um valor inventado é um erro grave.\n\n` +
                    `REGRA ABSOLUTA — NÃO NARRE TENDÊNCIA SEM DADO HISTÓRICO: uma cotação/preço ` +
                    `pontual (valor atual, sem série temporal) não sustenta frases como "vinha ` +
                    `subindo", "fechou a semana em alta/baixa", "consolidando" ou qualquer leitura ` +
                    `de tendência — isso é interpretação de mercado que o resultado da ferramenta ` +
                    `não contém, mesmo que soe plausível. Apresente o valor puro. Só descreva ` +
                    `tendência se o resultado da ferramenta tiver explicitamente múltiplos pontos ` +
                    `no tempo (ex: variação 24h/7d já vinda pronta da tool).`;
                if (failedTools.length === 0) return base + budgetNotice + noFabrication;
                return base + budgetNotice + ` Para as fontes que falharam, explique brevemente o motivo. NÃO peça ao usuário para repetir ou especificar novamente o que já foi solicitado.` + noFabrication;
            })();
            const synthesisBody = isInfoRetrieval
                ? infoRetrievalSynthesisBody
                : dedupAbort
                    ? dedupSynthesisBody
                    : `Você executou as seguintes ações:\n${toolSummary}\n\nConfirme ao usuário O QUE foi realizado, com detalhes específicos. Não diga "vou fazer" — você JÁ fez.\n\nREGRA ABSOLUTA — NÃO AFIRME AÇÕES NÃO EXECUTADAS: Se uma ação não consta como executada com sucesso acima, NÃO afirme que ela foi feita.${budgetNotice}`;

            // Síntese com o system, o pedido e TODOS os resultados do turno (sem as idas e vindas do laço).
            // Usa o perfil 'execution' (MODEL_EXECUTION; sem configuração, herda o modelo do chat — issue 068) em vez
            // de chatProfile para síntese: permite um modelo próprio para contexto grande, onde um modelo de chat pode
            // produzir só thinking sem content (chain-of-thought vazando para o usuário).
            const synthesisProfile = this.profileRegistry.getProfileByCategory('execution') ?? chatProfile;
            const _synthLastUser = loopMessages.findLast(m => m.role === 'user');
            const synthInstrucao = `SÍNTESE FINAL OBRIGATÓRIA — RESPONDA EM TEXTO PURO (NÃO use JSON, NÃO use formato action/thought):\n\n${synthesisBody}\n\n${FERRAMENTAS_ENCERRADAS}\n\nResponda DIRETAMENTE em linguagem natural.`;
            const synthToolMessages = AgentLoop.resultadosParaSintese(trace, loopMessages,
                await AgentLoop.tetoDoPrompt(this.providerFactory, synthesisProfile.model)
                - (loopMessages[0]?.content?.length ?? 0) - (_synthLastUser?.content?.length ?? 0) - synthInstrucao.length);
            const synthMessages: LLMMessage[] = [
                loopMessages[0],
                ...(_synthLastUser ? [_synthLastUser] : []),
                ...synthToolMessages,
                {
                    role: 'system' as const,
                    content: synthInstrucao,
                },
            ];

            move('LLM_REQUEST', { step: stepCount, phase: 'synthesis' });
            log.info(`[${this.ts()}] [SYNTHESIS] Trimmed context: ${loopMessages.length} → ${synthMessages.length} messages`);
            // Campanha "Ollama API error: 404" (Fase 3, S264): esta chamada não logava qual perfil
            // usava antes de tentar — a causa raiz real (par model/provider inconsistente vindo de
            // 'execution', não da categoria da chamada principal) ficava invisível nos logs até
            // rastrear o código. getProfileByCategory() já invalida o par impossível antes de
            // devolver (ver ModelProfileRegistry.sanitizeProfile) — este log é só para tornar
            // visível QUAL perfil (o de execution, ou o fallback pra chatProfile) foi de fato usado.
            log.info(`[${this.ts()}] [SYNTHESIS] profile: category=${synthesisProfile.category} model=${synthesisProfile.model} provider=${synthesisProfile.provider ?? '(herdado)'}`);
            const synthesisResponse = await this.callLLMWithFallback(synthMessages, [], synthesisProfile, turnSignal, 'synthesis');
            move('LLM_RESPONSE', { step: stepCount, phase: 'synthesis', status: synthesisResponse.status });
            if (synthesisResponse.status === 'cancelled') {
                move('CANCEL', { step: stepCount, phase: 'synthesis' });
                // removed: this.activeTurns.delete(conversationId);
                return { text: 'Operação cancelada.' };
            }
            const rawSynthesis = synthesisResponse.content || '';

            let synthesisText = extractText(rawSynthesis);
            if (!synthesisText || synthesisText.length < 20) {
                synthesisText = extractFinalText(synthesisResponse, parseLLMResponse(rawSynthesis));
            }
            if ((!synthesisText || synthesisText.length < 20) && !ehMensagemInterna(rawSynthesis)) {
                synthesisText = rawSynthesis
                    .replace(/^\s*\{[\s\S]*\}\s*$/, '')
                    .replace(/```[\s\S]*?```/g, '')
                    .trim();
            }

            if (synthesisText && synthesisText.length > 10) {
                log.info(`[${this.ts()}] [SYNTHESIS] Success: ${synthesisText.length} chars extracted from ${rawSynthesis.length} chars raw`);
                move('FINAL_READY', { step: stepCount, reason: 'synthesis' });
                traceManager.completeTrace(trace, 'completed', synthesisText);
                this.persistTrace(trace, stepCount, 'completed', synthesisText, channelContext);
                return await this.commitResponse(synthesisText, userText, trace, conversationId, turnSignal, toolFailureCount, channelContext);
            }

            pediuFerramenta = avisoDeFerramentaNaSintese(synthesisResponse);
            log.warn(`[${this.ts()}] [SYNTHESIS] Failed to extract useful text (raw=${rawSynthesis.length}, extracted=${synthesisText?.length || 0}, toolCalls=${synthesisResponse.toolCalls?.length ?? 0})`);
        }

        // Síntese depois da ação falhou: a narração de antes da ação ainda não é a resposta — tenta a síntese de
        // finalização abaixo; se ela também vier vazia, sai o estado factual (buildNoSynthesisNotice), nunca a narração.
        if (lastBestContent && !dedupAbort && !lastBestContentAntesDaAcao) {
            move('FINAL_READY', { step: stepCount, reason: 'last_best_content' });
            traceManager.completeTrace(trace, 'completed', lastBestContent);
            this.persistTrace(trace, stepCount, 'completed', lastBestContent, channelContext);
            return await this.commitResponse(lastBestContent, userText, trace, conversationId, turnSignal, toolFailureCount, channelContext);
        }

        log.info(`[${this.ts()}] [FALLBACK] Generating final synthesis...`);
        move('SYNTHESIS_REQUIRED', { step: stepCount, reason: 'fallback' });
        // Mesma regra da síntese acima: todos os resultados do turno, não só o último.
        const _fbLastUser = loopMessages.findLast(m => m.role === 'user');
        const fbResultados = AgentLoop.resultadosParaSintese(trace, loopMessages,
            await AgentLoop.tetoDoPrompt(this.providerFactory, chatProfile.model)
            - (loopMessages[0]?.content?.length ?? 0) - (_fbLastUser?.content?.length ?? 0) - 1000);
        const fallbackSynthMessages: LLMMessage[] = [
            loopMessages[0],
            ...(_fbLastUser ? [_fbLastUser] : []),
            ...fbResultados,
            {
                role: 'system' as const,
                content: `FINALIZAÇÃO OBRIGATÓRIA — RESPONDA EM TEXTO PURO (NÃO use JSON): ${pediuFerramenta}${FERRAMENTAS_ENCERRADAS} Forneça uma resposta honesta agora. Se não obteve dados suficientes, admita a limitação claramente. Responda diretamente em linguagem natural.`,
            },
        ];
        move('LLM_REQUEST', { step: stepCount, phase: 'fallback' });
        log.info(`[${this.ts()}] [FALLBACK] Trimmed context: ${loopMessages.length} → ${fallbackSynthMessages.length} messages`);
        const finalResponse = await this.callLLMWithFallback(fallbackSynthMessages, [], chatProfile, turnSignal, 'fallback-synthesis');
        move('LLM_RESPONSE', { step: stepCount, phase: 'fallback', status: finalResponse.status });
        if (finalResponse.status === 'cancelled') {
            move('CANCEL', { step: stepCount, phase: 'fallback' });
            // removed: this.activeTurns.delete(conversationId);
            return { text: 'Operação cancelada.' };
        }
        const rawFinal = finalResponse.content || '';

        let text = extractText(rawFinal);
        if (!text || text.length < 20) {
            text = extractFinalText(finalResponse, parseLLMResponse(rawFinal));
        }
        let semResposta = false;
        // If the final synthesis call also returned nothing useful, fall back to the
        // best content seen during the turn rather than sending a generic error.
        if (dedupAbort && (!text || text === 'Desculpe, não consegui gerar uma resposta. Pode reformular a pergunta?')) {
            log.warn(`[${this.ts()}] [FALLBACK] Turno interrompido por trava (${dedupAbortTool}) e a síntese falhou — relatando só o estado factual: ${resumoPorFerramenta(cycleHistory)}`);
            text = buildInterruptionNotice(cycleHistory);
            semResposta = true;
        } else if ((!text || text === 'Desculpe, não consegui gerar uma resposta. Pode reformular a pergunta?') && (lastBestContentAntesDaAcao || !lastBestContent) && cycleHistory.length > 0) {
            log.warn(`[${this.ts()}] [FALLBACK] Síntese vazia e nenhum texto depois da ação — relatando só o estado factual`);
            text = buildNoSynthesisNotice(cycleHistory);
            semResposta = true;
        } else if ((!text || text === 'Desculpe, não consegui gerar uma resposta. Pode reformular a pergunta?') && lastBestContent) {
            log.warn(`[${this.ts()}] [FALLBACK] Final synthesis empty — using lastBestContent (${lastBestContent.length} chars)`);
            text = lastBestContent;
        }

        move('FINAL_READY', { step: stepCount, reason: stepCount >= maxSteps ? 'max_iterations' : 'fallback' });
        traceManager.completeTrace(trace, stepCount >= maxSteps ? 'max_iterations' : 'completed', text);
        this.persistTrace(trace, stepCount, stepCount >= maxSteps ? 'max_iterations' : 'completed', text, channelContext);
        // removed: this.activeTurns.delete(conversationId);

        const saida = await this.commitResponse(text, userText, trace, conversationId, turnSignal, toolFailureCount, channelContext);
        if (semResposta) this.getTurnState(conversationId).naoConcluido = 'sem_resposta';
        return saida;
    }

    /**
     * ARCH-019 (S25, Incremento 4): "JSON-action tool execution" extraído de `runWithTools()`
     * sem mudar lógica — caminho alternativo ao tool-calling nativo (modelos sem suporte a
     * function-calling expressam a ação pretendida como um blob JSON no texto da resposta,
     * parseado em `atomicData` antes desta chamada). Réplica funcional do caminho nativo
     * (mesmos guards de dedup/loop/falhas consecutivas). O protocolo pede UMA ação por passo, mas o
     * modelo pode mandar uma lista (VPS, 23/12/2026): cada item passa por `dispatchSingleJsonAction()`,
     * na ordem, com o portão de autorização de sempre. Ver `JsonActionDispatchResult` para o retorno.
     */
    private async runJsonActionDispatch(
        atomicData: ReturnType<typeof parseLLMResponse>,
        stepCount: number,
        channelContext: ChannelContext | undefined,
        conversationId: string,
        userText: string,
        intentDecision: IntentDecision,
        trace: ExecutionTrace,
        turnSignal: AbortSignal,
        usedToolInputs: Set<string>,
        blockedKeyCount: Map<string, number>,
        editPathCount: Map<string, number>,
        toolTypeCallCount: Map<string, number>,
        sameToolTracker: SameToolLoopTracker,
        groupCallCount: Map<string, number>,
        cycleHistory: Array<{ step: number; tool: string; input: string; status: string }>,
        loopMessages: LLMMessage[],
        dedupAbort: boolean,
        dedupAbortTool: string,
        consecutiveToolFailures: number,
        guardsTriggered: number,
        totalToolCalls: number,
        toolFailureCount: number,
        MAX_SAME_TOOL_CALLS: number,
        MAX_GROUP_CALLS: number,
        MAX_CONSECUTIVE_TOOL_FAILURES: number,
        move: (event: AgentFSMEvent, meta?: Record<string, unknown>) => void,
    ): Promise<JsonActionDispatchResult> {
        const acoes = atomicData?.actions ?? (atomicData?.action ? [atomicData.action] : []);
        let ultimo: JsonActionDispatchResult = {
            action: 'fallThrough', dedupAbort, dedupAbortTool, consecutiveToolFailures, guardsTriggered, totalToolCalls, toolFailureCount,
        };
        const entregasDoLote: string[] = [];
        const estado = this.getTurnState(conversationId);
        for (let i = 0; i < acoes.length; i++) {
            // O usuário parou o turno durante a ação anterior: as que faltam não rodam (a chamada seguinte encerra o turno).
            if (turnSignal.aborted) { ultimo = { ...ultimo, action: 'continueLoop' }; break; }
            const depois = acoes.slice(i + 1).map(a => a.name ?? '');
            estado.acoesDepoisDesta = depois;
            const antesDaAcao = loopMessages.length;
            ultimo = await this.dispatchSingleJsonAction(
                { ...atomicData, action: acoes[i] }, stepCount, channelContext, conversationId, userText, intentDecision, trace, turnSignal, usedToolInputs, blockedKeyCount, editPathCount, toolTypeCallCount, sameToolTracker, groupCallCount, cycleHistory, loopMessages, dedupAbort, dedupAbortTool, consecutiveToolFailures, guardsTriggered, totalToolCalls, toolFailureCount, MAX_SAME_TOOL_CALLS, MAX_GROUP_CALLS, MAX_CONSECUTIVE_TOOL_FAILURES, move,
            );
            if (ultimo.action === 'earlyReturn') return ultimo;
            // A ação em JSON não tem id de chamada: o resultado leva o nome da ferramenta que o modelo pediu (S584).
            for (const m of loopMessages.slice(antesDaAcao)) if (m.role === 'tool' && !m.tool_call_id) m.ferramenta = acoes[i].name;
            ({ dedupAbort, dedupAbortTool, consecutiveToolFailures, guardsTriggered, totalToolCalls, toolFailureCount } = ultimo);
            if (ultimo.terminalOutput !== undefined) entregasDoLote.push(ultimo.terminalOutput);
            if (ultimo.action === 'breakLoop') {
                if (depois.length > 0) loopMessages.push({ role: 'system', content: `[NÃO EXECUTADAS] Pedidas na mesma lista, depois da interrupção: ${depois.join(', ')}.` });
                break;
            }
        }
        estado.acoesDepoisDesta = undefined;
        const textoFinal = this.textoQueFechaOTurno(entregasDoLote, acoes.length, stepCount, cycleHistory, trace, channelContext, move);
        return textoFinal !== null ? { action: 'earlyReturn', result: textoFinal } : ultimo;
    }

    /** Uma ação do protocolo em JSON — a única do passo ou um item da lista. */
    private async dispatchSingleJsonAction(
        atomicData: ReturnType<typeof parseLLMResponse>,
        stepCount: number,
        channelContext: ChannelContext | undefined,
        conversationId: string,
        userText: string,
        intentDecision: IntentDecision,
        trace: ExecutionTrace,
        turnSignal: AbortSignal,
        usedToolInputs: Set<string>,
        blockedKeyCount: Map<string, number>,
        editPathCount: Map<string, number>,
        toolTypeCallCount: Map<string, number>,
        sameToolTracker: SameToolLoopTracker,
        groupCallCount: Map<string, number>,
        cycleHistory: Array<{ step: number; tool: string; input: string; status: string }>,
        loopMessages: LLMMessage[],
        dedupAbort: boolean,
        dedupAbortTool: string,
        consecutiveToolFailures: number,
        guardsTriggered: number,
        totalToolCalls: number,
        toolFailureCount: number,
        MAX_SAME_TOOL_CALLS: number,
        MAX_GROUP_CALLS: number,
        MAX_CONSECUTIVE_TOOL_FAILURES: number,
        move: (event: AgentFSMEvent, meta?: Record<string, unknown>) => void,
    ): Promise<JsonActionDispatchResult> {
        const fallThrough = (): JsonActionDispatchResult => ({
            action: 'fallThrough', dedupAbort, dedupAbortTool, consecutiveToolFailures,
            guardsTriggered, totalToolCalls, toolFailureCount,
        });

        // JSON-action tool execution
        if (atomicData?.action?.type === 'tool' && atomicData.action.name) {
            const toolName = atomicData.action.name;
            const inputKey = computeToolInputKey(toolName, atomicData.action.input || {});

            // ADR-021: meta-ferramenta também pelo protocolo de ação em JSON (modelos sem tool-calling nativo).
            if (toolName === AgentLoop.CARREGAR_FERRAMENTA) {
                const lista = this.ferramentasDoTurno.get(conversationId);
                const texto = lista
                    ? this.carregarFerramentas((atomicData.action.input as Record<string, unknown> | undefined)?.nomes, lista, channelContext)
                    : 'A lista de ferramentas deste turno não está disponível.';
                loopMessages.push({ role: 'tool', content: texto });
                cycleHistory.push({ step: stepCount, tool: toolName, input: JSON.stringify(atomicData.action.input ?? {}), status: 'success' });
                return { action: 'continueLoop', dedupAbort, dedupAbortTool, consecutiveToolFailures, guardsTriggered, totalToolCalls, toolFailureCount };
            }

            // ADR-005 §9: a memória do turno recomeça vazia depois de uma pausa para aprovação; a da etapa está no objetivo.
            const jaAprovada = this.acaoJaAprovada(channelContext, inputKey, cycleHistory);
            if (jaAprovada || usedToolInputs.has(inputKey)) {
                const blockCount = (blockedKeyCount.get(inputKey) ?? 0) + 1;
                blockedKeyCount.set(inputKey, blockCount);
                log.warn(`[${this.ts()}] [ATOMIC-TOOL] Blocked repeated call: ${toolName} (block #${blockCount})`);
                const atomicBlockedMsg = jaAprovada && blockCount === 1
                    ? textoDaAcaoJaExecutada(jaAprovada)
                    : toolName === 'read'
                    ? `[BLOQUEADO] "read" já foi executado para este arquivo. O conteúdo JÁ ESTÁ disponível no histórico desta conversa — NÃO releia. Próximo passo obrigatório: use exec_command para processar o arquivo, write para salvar resultado, ou responda diretamente ao usuário com base no conteúdo já lido.`
                    : `[BLOQUEADO] "${toolName}" já foi executado com estes argumentos (bloqueio #${blockCount}). NÃO repita — use uma estratégia diferente ou responda com o que já sabe.`;
                loopMessages.push({
                    role: 'system',
                    content: atomicBlockedMsg,
                });
                if (blockCount >= 3) {
                    loopMessages.push({
                        role: 'system',
                        content: `[CRÍTICO] A ferramenta "${toolName}" foi bloqueada ${blockCount} vezes seguidas. Forneça a melhor resposta possível com as informações que você já tem.`,
                    });
                    dedupAbort = true;
                    dedupAbortTool = toolName;
                    return { action: 'breakLoop', dedupAbort, dedupAbortTool, consecutiveToolFailures, guardsTriggered, totalToolCalls, toolFailureCount };
                }
                return { action: 'continueLoop', dedupAbort, dedupAbortTool, consecutiveToolFailures, guardsTriggered, totalToolCalls, toolFailureCount };
            }

            const tool = this.ferramentaDoTurno(toolName, channelContext);
            if (tool) {
                // Issue 066: toda saída depois do TOOL_REQUESTED passa por TOOL_COMPLETED, também a chamada barrada — senão a próxima
                // transição (outra ferramenta da lista ou a próxima chamada ao modelo) é inválida e aborta o turno.
                const barrada = (action: 'continueLoop' | 'breakLoop'): JsonActionDispatchResult => {
                    move('TOOL_COMPLETED', { step: stepCount, tool: toolName, success: false, blocked: true });
                    return { action, dedupAbort, dedupAbortTool, consecutiveToolFailures, guardsTriggered, totalToolCalls, toolFailureCount };
                };
                move('TOOL_REQUESTED', { step: stepCount, tool: toolName, mode: 'json_action' });
                if (typeof (tool as unknown as ContextAwareTool).setContext === 'function' && channelContext) {
                    (tool as unknown as ContextAwareTool).setContext(
                        channelContext.chatId || '',
                        channelContext.channel,
                        channelContext.userId
                    );
                }

                // Guard: bloqueia edit repetido no mesmo arquivo (previne append-loop)
                if (toolName === 'edit') {
                    const ep = typeof atomicData.action.input?.path === 'string' ? atomicData.action.input.path : undefined;
                    if (ep) {
                        const ec = (editPathCount.get(ep) ?? 0) + 1;
                        editPathCount.set(ep, ec);
                        if (ec > 4) {
                            log.warn(`[${this.ts()}] [EDIT-LOOP] Blocked atomic edit #${ec} to "${ep}" — use write to rewrite`);
                            loopMessages.push({ role: 'system', content: `[BLOQUEADO] "edit" foi chamado ${ec} vezes no arquivo "${ep}" neste turno. Use "write" com o conteúdo completo.` });
                            if (ec >= 7) {
                                dedupAbort = true;
                                dedupAbortTool = toolName;
                                return barrada('breakLoop');
                            }
                            return barrada('continueLoop');
                        }
                    }
                }

                if (toolName === 'send_document' && channelContext?.deliveryTracking?.deferSendDocument) {
                    loopMessages.push({ role: 'tool', content: this.adiarDocumento(atomicData.action.input || {}, stepCount, channelContext, trace, cycleHistory) });
                    usedToolInputs.add(inputKey);
                    return barrada('continueLoop');
                }

                // Mesmo guard do caminho de tool-calling nativo (linha ~1645): send_audio
                // não tem file_path estável, então não pode reusar o dedup de send_document.
                // Sem isso, um step "agentloop" que já entregou áudio e é re-executado do
                // zero por um replan reenviaria áudio de novo também quando o modelo usa o
                // protocolo JSON de ação em vez de tool-calling nativo.
                if (toolName === 'send_audio' && channelContext?.deliveryTracking?.isAudioAlreadySent?.()) {
                    log.info(`[${this.ts()}] [AGENTLOOP-SEND] tool=send_audio decision=skip reason=already_delivered_this_goal path=json_action`);
                    loopMessages.push({
                        role: 'tool',
                        content: `[JÁ ENVIADO] O áudio deste pedido já foi entregue ao usuário anteriormente. Não gere nem envie outro áudio. Se não há mais tarefas pendentes, conclua com uma resposta final em texto.`,
                    });
                    return barrada('continueLoop');
                }

                if (toolName === 'send_audio' && channelContext?.deliveryTracking?.deferSendAudio) {
                    const audioArgs = atomicData.action.input || {};
                    log.info(`[${this.ts()}] [AGENTLOOP-SEND] tool=send_audio deferred=true reason=goal_execution_policy path=json_action`);
                    channelContext.deliveryTracking.deferSendAudio(audioArgs);
                    this.recordDeferredDeliveryInTrace(
                        trace,
                        'send_audio',
                        audioArgs,
                        'Envio de áudio registrado: o áudio será entregue ao usuário logo após a validação do objetivo (ainda não enviado).',
                    );
                    loopMessages.push({
                        role: 'tool',
                        content: MENSAGEM_DO_AUDIO_ADIADO,
                    });
                    cycleHistory.push({ step: stepCount, tool: 'send_audio', input: JSON.stringify(audioArgs), status: 'deferred' });
                    usedToolInputs.add(inputKey);
                    return barrada('continueLoop');
                }

                // ADR-005/ADR-028: mesmo portão do tool-calling nativo — pede autorização com botões, em vez de deixar a
                // chamada cair na recusa do ProactiveRecovery.
                if (ToolRegistry.requiresAuthorization(toolName, atomicData.action.input || {})) {
                    return { action: 'earlyReturn', result: this.pedirAutorizacao(conversationId, toolName, atomicData.action.input || {}, userText, intentDecision, stepCount, trace, move) };
                }

                const toolStartTime = Date.now();
                const atomicRecovery = await this.proactiveRecovery.execute(
                    toolName, atomicData.action.input || {},
                    (n) => this.ferramentaDoTurno(n, channelContext) as import('./ProactiveRecovery').ToolExecutorLike | undefined,
                    usedToolInputs,
                    turnSignal,
                );
                const result = atomicRecovery.result;
                const resolvedToolName = atomicRecovery.finalToolName;
                const resolvedArgs = atomicRecovery.finalArgs;
                const toolDuration = Date.now() - toolStartTime;
                if (toolName === 'send_audio' && result.success) {
                    channelContext?.deliveryTracking?.onArtifactDelivered?.('__send_audio_delivered__');
                }

                if (atomicRecovery.recovered && atomicRecovery.recoveryNote) {
                    const origTool = atomicRecovery.originalToolName ?? toolName;
                    const kind = atomicRecovery.mutationKind ?? 'arg_mutation';
                    log.info(
                        `[MUTATION] tool_mutation:\n  tool: ${origTool}\n  kind: ${kind}\n` +
                        `  original: ${JSON.stringify(semSigilosos(origTool, atomicRecovery.originalArgs ?? {}))}\n` +
                        `  modified: ${JSON.stringify(semSigilosos(resolvedToolName, resolvedArgs))}`
                    );
                    loopMessages.push({
                        role: 'system',
                        content: kind === 'fallback_tool'
                            ? `[RECUPERAÇÃO AUTOMÁTICA] A ferramenta "${origTool}" falhou e foi substituída por "${resolvedToolName}". ${atomicRecovery.recoveryNote}`
                            : `[RECUPERAÇÃO AUTOMÁTICA] Os argumentos da ferramenta "${resolvedToolName}" foram ajustados automaticamente. ${atomicRecovery.recoveryNote}`,
                    });
                } else if (atomicRecovery.recoveryNote) {
                    log.info(`[${this.ts()}] ${atomicRecovery.recoveryNote}`);
                }
                log.info(`[${this.ts()}] [ATOMIC-TOOL] ${resolvedToolName} -> ${result.success ? '✓' : '✗'}`, result.error ? `ERROR: ${result.error}` : trechoSemCredenciais(result.output || '', 200));

                traceManager.addStep(trace, 'tool_call', { tool: resolvedToolName, input: resolvedArgs });
                // ADR-011: `error` viaja junto do `success`. Numa falha o `output` é string VAZIA
                // (as tools retornam `{ success: false, output: '', error }`), então gravar só
                // `output` registrava QUE falhou e perdia o PORQUÊ — e o GoalExecutionLoop, sem o
                // motivo, acabava reusando a resposta ao usuário como se fosse erro.
                traceManager.addStep(trace, 'tool_result', resultadoNoRastro(resolvedToolName, result));
                this.registrarAlteracao(conversationId, result);
                this.decisionMemory.recordFromLoop(resolvedToolName, result.success, toolDuration, userText);
                this.skillLearner.recordPattern(resolvedToolName, result.success, toolDuration, intentDecision.topicSlug);

                cycleHistory.push({ step: stepCount, tool: resolvedToolName, input: JSON.stringify(resolvedArgs), status: result.success ? 'success' : 'error' });
                loopMessages.push({ role: 'tool', content: toolResultForModel(result) });
                // Mesmo fix do caminho de tool-calling nativo acima (ver comentário lá) —
                // path json_action é a 2ª cópia do mesmo dispatch, precisa do mesmo registro.
                if (result.success && channelContext) {
                    await this.sessionContext?.getSessionManager().recordToolCall(
                        { channel: channelContext.channel, userId: channelContext.userId ?? conversationId },
                        resolvedToolName,
                        JSON.stringify(resolvedArgs),
                    ).catch(() => {});
                }

                if (!result.success) {
                    toolFailureCount++;
                    // Mesma correção do caminho de tool-calling nativo acima: sem o texto real do
                    // erro (result.error), o LLM só via "tente uma abordagem diferente" e adivinhava
                    // variações de frase às cegas em vez de corrigir a causa real da falha.
                    const atomicReason = motivoDaFalhaParaOModelo(result);
                    loopMessages.push({
                        role: 'system',
                        content: `[FALHA] A ferramenta "${resolvedToolName}" falhou: ${atomicReason}. Corrija a causa indicada antes de tentar de novo — não repita a mesma chamada sem mudar o que a causou.`
                    });
                }

                totalToolCalls++;

                // Generic loop detector (JSON-action path): mesma regra do caminho nativo (issue 052) —
                // só chamadas improdutivas contam (SameToolLoopTracker).
                const atomicToolTypeCount = (toolTypeCallCount.get(resolvedToolName) ?? 0) + 1;
                toolTypeCallCount.set(resolvedToolName, atomicToolTypeCount);
                const atomicUnproductive = sameToolTracker.record(resolvedToolName, result.success, String(result.success ? (result.output ?? '') : (result.error ?? result.output ?? '')));
                if (atomicUnproductive >= MAX_SAME_TOOL_CALLS && !dedupAbort) {
                    log.warn(
                        `[${this.ts()}] [SAFETY-GUARD] type=tool_loop reason=same_tool_limit ` +
                        `value=${atomicUnproductive} threshold=${MAX_SAME_TOOL_CALLS} tool=${resolvedToolName} calls=${atomicToolTypeCount}`
                    );
                    loopMessages.push({
                        role: 'system',
                        content: `[LOOP DETECTADO] A ferramenta "${resolvedToolName}" falhou ou repetiu o mesmo resultado ${atomicUnproductive} vezes neste turno. ` +
                            `Não chame mais ferramentas. Isto é só para você, não conte ao usuário; se faltou alguma parte do pedido, diga qual em palavras comuns. Use os dados já obtidos ou as informações da memória para responder agora.`,
                    });
                    dedupAbort = true;
                    dedupAbortTool = `${resolvedToolName}:loop`;
                    guardsTriggered++;
                }

                // Group loop + consecutive failures (JSON-action path).
                const atomicGroup = TOOL_GROUP_REGISTRY[resolvedToolName];
                if (atomicGroup) {
                    const agCount = (groupCallCount.get(atomicGroup) ?? 0) + 1;
                    groupCallCount.set(atomicGroup, agCount);
                    const agSemNovidade = sameToolTracker.recordGroup(atomicGroup, resolvedToolName, resolvedArgs.action, result.success, String(result.output ?? ''));
                    if (agSemNovidade >= MAX_GROUP_CALLS && !dedupAbort) {
                        log.warn(
                            `[${this.ts()}] [SAFETY-GUARD] type=tool_group_loop reason=group_limit ` +
                            `value=${agSemNovidade} threshold=${MAX_GROUP_CALLS} group=${atomicGroup} calls=${agCount}`
                        );
                        loopMessages.push({
                            role: 'system',
                            content: `[LOOP DE GRUPO] ${agSemNovidade} chamadas do grupo "${atomicGroup}" falharam ou não trouxeram nada novo. Responda com os dados disponíveis.`,
                        });
                        dedupAbort = true;
                        dedupAbortTool = `group:${atomicGroup}:loop`;
                        guardsTriggered++;
                    }
                }
                if (result.success) {
                    consecutiveToolFailures = 0;
                } else {
                    consecutiveToolFailures++;
                    if (consecutiveToolFailures >= MAX_CONSECUTIVE_TOOL_FAILURES && !dedupAbort) {
                        log.warn(
                            `[${this.ts()}] [SAFETY-GUARD] type=consecutive_failures reason=failure_limit ` +
                            `value=${consecutiveToolFailures} threshold=${MAX_CONSECUTIVE_TOOL_FAILURES}`
                        );
                        loopMessages.push({
                            role: 'system',
                            content: `[FALHAS CONSECUTIVAS] ${consecutiveToolFailures} ferramentas falharam seguidas. Responda ao usuário com honestidade sobre essa limitação.`,
                        });
                        dedupAbort = true;
                        dedupAbortTool = 'consecutive_failures';
                        guardsTriggered++;
                    }
                }

                if (ToolRegistry.endsTurn(toolName, result)) {
                    log.info(`[${this.ts()}] [TASK-FSM] Terminal atomic tool "${toolName}" succeeded — continuing list before closing turn`);
                    move('TOOL_COMPLETED', { step: stepCount, tool: toolName, success: true });
                    return { action: 'continueLoop', terminalOutput: result.output, dedupAbort, dedupAbortTool, consecutiveToolFailures, guardsTriggered, totalToolCalls, toolFailureCount };
                }

                if (result.success && !isReadOnlyExecCommand(toolName, atomicData.action?.input as Record<string, unknown> || {})) {
                    this.getTurnState(conversationId).lastToolExecution = { toolName, toolOutput: result.output, intent: intentDecision.intent, category: intentDecision.category };
                    void this.tryValidateTool(userText, intentDecision.intent, intentDecision.category, toolName, result.output, loopMessages, trace.id, conversationId, undefined, atomicData.action?.input);
                }

                move('TOOL_COMPLETED', { step: stepCount, tool: toolName, success: result.success });
                return { action: 'continueLoop', dedupAbort, dedupAbortTool, consecutiveToolFailures, guardsTriggered, totalToolCalls, toolFailureCount };
            }
            // Antes: o passo passava em silêncio e o modelo não sabia que nada tinha rodado.
            loopMessages.push({ role: 'system', content: AgentLoop.avisoDeFerramentaInexistente(toolName) });
            return { action: 'continueLoop', dedupAbort, dedupAbortTool, consecutiveToolFailures, guardsTriggered, totalToolCalls, toolFailureCount };
        }
        return fallThrough();
    }

    /**
     * Depois de todas as chamadas do passo (lote nativo ou lista em JSON): a entrega fecha o turno? Devolve o texto final, ou
     * `null` para o laço seguir.
     *
     * Issue 046 (23/09/2026, achado ao vivo): o atalho abaixo (`endsTurn()` — ADR-007)
     * é uma otimização legítima QUANDO a ferramenta de entrega é a única coisa que
     * aconteceu no batch ("não há nada a dizer além do conteúdo", doc de
     * `ToolRegistry.endsTurn()`). Mas o mesmo batch pode conter OUTRA tool não-terminal
     * (ex: `weather`) cujo resultado o usuário está esperando — reproduzido ao vivo:
     * usuário perguntou a previsão do tempo, o modelo chamou `weather` (sucesso, dado
     * real) E `send_document` (entrega de um PDF de um pedido anterior) no MESMO batch;
     * `send_document`, sendo terminal, encerrava o turno com só o recibo do PDF —
     * a previsão do tempo, já obtida com sucesso, nunca chegava a virar resposta.
     *
     * `otherToolCallsThisBatch` (via `cycleHistory`, já preenchido por TODA chamada de
     * tool, `step === stepCount` escopa à chamada atual) detecta essa condição sem
     * reimplementar nada — se existir qualquer chamada não-terminal neste mesmo batch,
     * o atalho não se aplica: o loop continua para uma síntese normal (LLM compõe a
     * resposta incorporando os dois resultados), preservando o comportamento original
     * (atalho intacto) para o caso comum de um único `send_document`/`send_audio`.
     *
     * Revisão de 23/12/2026: o atalho também exige que TODAS as chamadas do passo tenham entregue. Com uma entrega falha,
     * barrada ou de nome inexistente, o turno fechava com o texto da que deu certo e o usuário não sabia da outra.
     */
    private textoQueFechaOTurno(
        entregasDoLote: string[],
        chamadasDoPasso: number,
        stepCount: number,
        cycleHistory: Array<{ step: number; tool: string; input: string; status: string }>,
        trace: ExecutionTrace,
        channelContext: ChannelContext | undefined,
        move: (event: AgentFSMEvent, meta?: Record<string, unknown>) => void,
    ): string | null {
        if (entregasDoLote.length === 0) return null;
        const otherToolCallsThisBatch = cycleHistory.some(
            h => h.step === stepCount && !ToolRegistry.isTerminalDelivery(h.tool)
        );
        if (otherToolCallsThisBatch) {
            log.info(`[${this.ts()}] [TASK-FSM] Terminal tool succeeded mas há outra tool não-terminal no mesmo batch — síntese normal em vez do atalho (issue 046)`);
            return null;
        }
        if (entregasDoLote.length < chamadasDoPasso) {
            log.info(`[${this.ts()}] [TASK-FSM] ${entregasDoLote.length} de ${chamadasDoPasso} entregas do passo deram certo — o modelo escreve a resposta com o que faltou`);
            return null;
        }
        const entregue = [...new Set(entregasDoLote)].join('\n\n');
        log.info(`[${this.ts()}] [TASK-FSM] Terminal batch done → task DONE, returning result`);
        move('FINAL_READY', { step: stepCount, terminal: true });
        traceManager.completeTrace(trace, 'completed', entregue);
        this.persistTrace(trace, stepCount, 'completed', entregue, channelContext);
        return entregue;
    }

    /**
     * Dentro de um objetivo, o `send_document` é registrado e sai depois da validação. Um lugar só para o tool-calling nativo e o
     * protocolo em JSON: no JSON o arquivo saía na hora e, se a etapa parasse para pedir uma aprovação, rodava de novo e o
     * enviava outra vez (revisão de 23/12/2026). Devolve o texto para o modelo.
     */
    private adiarDocumento(
        args: Record<string, unknown>,
        stepCount: number,
        channelContext: ChannelContext | undefined,
        trace: ExecutionTrace,
        cycleHistory: Array<{ step: number; tool: string; input: string; status: string }>,
    ): string {
        const filePath = String(args.file_path ?? args.path ?? '(unknown)');
        const alreadyRegistered = channelContext?.deliveryTracking?.isDeferredArtifact?.(filePath) ?? false;
        log.info(
            `[${this.ts()}] [AGENTLOOP-SEND]` +
            ` deferred=true` +
            ` reason=goal_execution_policy` +
            ` file_path="${filePath}"` +
            ` already_registered=${alreadyRegistered}`
        );
        if (!alreadyRegistered) {
            channelContext?.deliveryTracking?.deferSendDocument?.(args);
        }
        // Mensagem semanticamente neutra: não instrui o LLM a "continuar trabalhando"
        // pois isso causava loop de re-chamadas ao send_document.
        // O envio acontece DEPOIS desta resposta (após a validação do objetivo) — a resposta não pode dizer "enviei".
        // Juízes de grounding, 15/10/2026 (5 comentários em 2 goals): "criados e enviados!" sem nenhum envio nas
        // evidências → não avaliável/reprovado → o passo era refeito.
        const comoDizer = 'Na resposta ao usuário, diga que o arquivo será enviado em seguida — ele ainda NÃO foi enviado.';
        const deferMsg = alreadyRegistered
            ? `[DIFERIDO-DEDUP] O documento "${filePath}" já foi registrado para entrega. Não reenvie este artefato. ${comoDizer} Se não há outras tarefas pendentes, conclua com uma resposta final ao usuário.`
            : `[DIFERIDO] Documento "${filePath}" registrado para entrega após validação. Não reenvie este artefato. ${comoDizer} Continue apenas se ainda existirem tarefas pendentes não relacionadas à entrega deste arquivo.`;
        // O registro do envio é um FATO desta execução — entra no rastro como resultado de ferramenta, e por ele chega ao
        // juiz de grounding como evidência (evidencesFromTrace). Antes, só o agente sabia: o juiz não via envio nenhum.
        this.recordDeferredDeliveryInTrace(
            trace,
            'send_document',
            args,
            `Envio de "${filePath}" registrado: o arquivo será entregue ao usuário logo após a validação do objetivo (ainda não enviado).`,
        );
        // FIX E (docs/analises-arquiteturais/INVESTIGACAO_TOOL_DEDUP_2026-07-13.md): este branch nunca
        // escrevia em cycleHistory, deixando o DELIVERY-GUARD (abaixo, no fim do
        // loop) cego a um defer bem-sucedido — ele recalcula `sentFile` só a
        // partir de cycleHistory, então via achar `wroteFile && !sentFile` e
        // reinjetar "[ENTREGA PENDENTE] ... USE send_document AGORA" por cima de
        // um arquivo que já tinha sido corretamente registrado para entrega.
        // status:'deferred' (não 'success') propositalmente — alinha com o que
        // channelContext.deliveryTracking.isDeferredArtifact já sabe, sem se passar por um envio
        // confirmado de verdade.
        cycleHistory.push({ step: stepCount, tool: 'send_document', input: JSON.stringify(args), status: 'deferred' });
        return deferMsg;
    }

    /** Fato para o modelo: a ferramenta pedida não existe neste turno (nome errado, ou fora das permitidas — ADR-056). */
    private static avisoDeFerramentaInexistente(nome: string): string {
        return `[FALHA] A ferramenta "${nome}" não existe neste turno: nada foi executado. Use uma ferramenta da sua lista ou responda com o que já tem.`;
    }

    /**
     * ARCH-019 (S25, Incremento 5): dispatch de tool-calling nativo, extraído de
     * `runWithTools()` sem mudar lógica. Ver `NativeToolCallDispatchResult` para o desenho do
     * retorno — o `for` interno sobre `toolCalls` nunca cruza a fronteira do método.
     */
    private async runNativeToolCallDispatch(
        toolCalls: ToolCall[] | undefined,
        stepCount: number,
        channelContext: ChannelContext | undefined,
        conversationId: string,
        userText: string,
        intentDecision: IntentDecision,
        trace: ExecutionTrace,
        turnSignal: AbortSignal,
        usedToolInputs: Set<string>,
        usedToolOutputs: Map<string, string>,
        blockedKeyCount: Map<string, number>,
        failedReadFilenames: Set<string>,
        binaryReadFilenames: Set<string>,
        editPathCount: Map<string, number>,
        toolTypeCallCount: Map<string, number>,
        sameToolTracker: SameToolLoopTracker,
        groupCallCount: Map<string, number>,
        cycleHistory: Array<{ step: number; tool: string; input: string; status: string }>,
        loopMessages: LLMMessage[],
        decisionCtx: DecisionContext,
        dedupAbort: boolean,
        dedupAbortTool: string,
        maxSteps: number,
        totalToolCalls: number,
        consecutiveToolFailures: number,
        guardsTriggered: number,
        toolFailureCount: number,
        MAX_SAME_TOOL_CALLS: number,
        MAX_GROUP_CALLS: number,
        MAX_CONSECUTIVE_TOOL_FAILURES: number,
        move: (event: AgentFSMEvent, meta?: Record<string, unknown>) => void,
    ): Promise<NativeToolCallDispatchResult> {
        const fallThrough = (): NativeToolCallDispatchResult => ({
            action: 'fallThrough', dedupAbort, dedupAbortTool, maxSteps, totalToolCalls,
            consecutiveToolFailures, guardsTriggered, toolFailureCount,
        });

        if (toolCalls && toolCalls.length > 0) {
            // Tracks the successful terminal tools in this batch.
            // We intentionally do NOT return inside the for loop so that all
            // send_document / send_audio calls in a single batch are executed
            // before the turn ends (fixes the "only index.html sent" bug).
            const entregasDoLote: string[] = [];

            for (const [indice, toolCall] of toolCalls.entries()) {
                if (turnSignal.aborted) break;
                this.getTurnState(conversationId).acoesDepoisDesta = toolCalls.slice(indice + 1).map(t => t.name);
                const singleResult = await this.dispatchSingleNativeToolCall(
                    toolCall, stepCount, channelContext, conversationId, userText, intentDecision, trace,
                    turnSignal, usedToolInputs, usedToolOutputs, blockedKeyCount, failedReadFilenames,
                    binaryReadFilenames, editPathCount, toolTypeCallCount, sameToolTracker, groupCallCount, cycleHistory,
                    loopMessages, decisionCtx, dedupAbort, dedupAbortTool, maxSteps, totalToolCalls,
                    consecutiveToolFailures, guardsTriggered, toolFailureCount,
                    MAX_SAME_TOOL_CALLS, MAX_GROUP_CALLS, MAX_CONSECUTIVE_TOOL_FAILURES, move,
                );
                if (singleResult.action === "earlyReturn") return singleResult;
                dedupAbort = singleResult.dedupAbort;
                dedupAbortTool = singleResult.dedupAbortTool;
                maxSteps = singleResult.maxSteps;
                totalToolCalls = singleResult.totalToolCalls;
                consecutiveToolFailures = singleResult.consecutiveToolFailures;
                guardsTriggered = singleResult.guardsTriggered;
                toolFailureCount = singleResult.toolFailureCount;
                if (singleResult.terminalOutput !== undefined) entregasDoLote.push(singleResult.terminalOutput);
                if (singleResult.action === "breakFor") break;
            }

            this.getTurnState(conversationId).acoesDepoisDesta = undefined;
            const textoFinal = this.textoQueFechaOTurno(entregasDoLote, toolCalls.length, stepCount, cycleHistory, trace, channelContext, move);
            if (textoFinal !== null) return { action: 'earlyReturn', result: textoFinal };

            return {
                action: 'continueLoop', dedupAbort, dedupAbortTool, maxSteps, totalToolCalls,
                consecutiveToolFailures, guardsTriggered, toolFailureCount,
            };
        }
        return fallThrough();
    }

    /**
     * ADR-005 §9: o registro do pedido já aprovado para esta mesma chamada, se o resultado dele ainda vale. Deixa de valer
     * quando algo deste turno pode tê-lo mudado (o que veio antes do turno já foi conferido ao montar a lista).
     */
    private acaoJaAprovada(channelContext: ChannelContext | undefined, inputKey: string, cycleHistory: Array<{ tool: string; input: string; status: string }>): AcaoJaExecutada | undefined {
        const acao = channelContext?.acoesJaAprovadas?.find(a => a.inputKey === inputKey);
        if (!acao) return undefined;
        // Chamada sem argumentos fica no histórico com `input` ausente.
        const mudou = cycleHistory.some(c => c.status === 'success' && (acao.repetiuIgual
            ? mudaArquivos(c.tool)
            : podeMudarOAmbiente(c.tool, (JSON.parse(c.input || '{}') ?? {}) as Record<string, unknown>)));
        if (mudou) return undefined;
        log.info(`[${this.ts()}] [PEDIDO-JA-APROVADO] tool=${acao.tool} pedido=${acao.pedidoId ?? 'sem_id'} — o resultado guardado é devolvido, sem novo pedido`);
        return acao;
    }

    /**
     * ARCH-019 (S25, Incremento 5, sub-decomposição): 1ª metade do antigo `if (tool) {...}` —
     * checagem de perigo (auth pendente), guard de edit-loop, despacho real via
     * `proactiveRecovery.execute`, e todo o registro/telemetria/upgrade de step budget.
     * Extraído sem mudar lógica.
     */
    /**
     * Cria a transação de autorização e devolve o pedido com os botões. Comum ao tool-calling nativo e ao protocolo de
     * ação em JSON (ADR-028, code-review: antes, o JSON caía na recusa do ProactiveRecovery — sem transação nem botões).
     */
    private pedirAutorizacao(
        conversationId: string,
        toolName: string,
        args: Record<string, unknown>,
        userText: string,
        intentDecision: IntentDecision,
        stepCount: number,
        trace: ExecutionTrace,
        move: (event: AgentFSMEvent, meta?: Record<string, unknown>) => void,
    ): ProcessedResult {
        log.warn(`[${this.ts()}] [AUTH] Dangerous tool BLOCKED: ${toolName}. Waiting for human approval.`);

        // Pedidas junto com esta, depois dela: o turno para aqui, então não rodam — nem se a autorização vier.
        const estadoDoTurno = this.getTurnState(conversationId);
        const naoExecutadas = estadoDoTurno.acoesDepoisDesta ?? [];
        estadoDoTurno.acoesDepoisDesta = undefined;
        let txnId: string | undefined;
        if (this.workflowEngine) {
            // Novo fluxo: cria transaction com ID estruturado.
            // Canais com workflowCallback (Telegram, WhatsApp, Discord, Signal) rotearão o callback
            // diretamente ao WorkflowEngine — sem passar pelo LLM pipeline.
            const alteracoesAntes = this.getTurnState(conversationId).alteracoes;
            const resultadosAntes = AgentLoop.evidencesFromTrace(trace).map(e => ({ ferramenta: e.tool, ...(e.input ? { argumentos: e.input } : {}), resultado: e.output, ...(e.falhou ? { falhou: e.falhou } : {}) }));
            const ctx: ContinuationContext = {
                workflow: this.inferWorkflowName(intentDecision.intent, toolName),
                step: toolName,
                userGoal: userText.slice(0, 200),
                activeResources: this.extractResourceNames(semSigilosos(toolName, args)),
                alternativeTools: this.findSafeAlternatives(toolName),
                ...(alteracoesAntes?.length ? { alteracoesAntes: [...alteracoesAntes] } : {}),
                ...(naoExecutadas.length ? { naoExecutadas } : {}),
                ...(resultadosAntes.length ? { resultadosAntes } : {}),
            };
            const txn = this.workflowEngine.createTransaction(conversationId, toolName, args, ctx);
            txnId = txn.id;
        }
        // Registra no authManager para: (1) guardar hasPendingAuth nos fast-paths,
        // (2) permitir removePending() no resumeFromWorkflow() após resolução.
        // txnId é armazenado para habilitar aprovação por texto ("sim") como fallback.
        this.authManager.addPending(conversationId, toolName, args, txnId);

        move('AUTH_REQUIRED', { step: stepCount, tool: toolName, txnId });
        const authReq = this.authManager.formatRequest(toolName, args, txnId);
        const aviso = naoExecutadas.length ? `\n\nAinda não feito, estava depois desta ação: ${naoExecutadas.map(n => `\`${n}\``).join(', ')}.` : '';
        return { text: authReq.text + aviso, options: authReq.options };
    }

    private async executeAndRecordNativeToolCall(
        toolCall: ToolCall,
        toolName: string,
        stepCount: number,
        channelContext: ChannelContext | undefined,
        conversationId: string,
        userText: string,
        intentDecision: IntentDecision,
        trace: ExecutionTrace,
        turnSignal: AbortSignal,
        usedToolInputs: Set<string>,
        usedToolOutputs: Map<string, string>,
        cycleHistory: Array<{ step: number; tool: string; input: string; status: string }>,
        loopMessages: LLMMessage[],
        decisionCtx: DecisionContext,
        editPathCount: Map<string, number>,
        maxSteps: number,
        totalToolCalls: number,
        dedupAbort: boolean,
        dedupAbortTool: string,
        move: (event: AgentFSMEvent, meta?: Record<string, unknown>) => void,
    ): Promise<ExecuteAndRecordResult> {
        // ADR-005: a pergunta é do ToolRegistry, não deste caminho de execução — o
        // GoalExecutionLoop faz exatamente a mesma, com a mesma resposta.
        const isDangerous = ToolRegistry.requiresAuthorization(toolName, toolCall.arguments);
        if (isDangerous) {
            return { action: 'earlyReturn', result: this.pedirAutorizacao(conversationId, toolName, toolCall.arguments, userText, intentDecision, stepCount, trace, move) };
        }

        // Guard: bloqueia edit repetido no mesmo arquivo (previne append-loop)
        if (toolName === 'edit') {
            const ep = typeof toolCall.arguments?.path === 'string' ? toolCall.arguments.path : undefined;
            if (ep) {
                const ec = (editPathCount.get(ep) ?? 0) + 1;
                editPathCount.set(ep, ec);
                if (ec > 4) {
                    log.warn(`[${this.ts()}] [EDIT-LOOP] Blocked edit #${ec} to "${ep}" — use write to rewrite`);
                    loopMessages.push({
                        role: 'tool',
                        content: `[BLOQUEADO] "edit" foi chamado ${ec} vezes no mesmo arquivo "${ep}" neste turno. Esta chamada foi bloqueada para evitar corrupção de arquivo por append-loop. Use "write" com o conteúdo completo se precisar reescrever o arquivo inteiro.`,
                        tool_call_id: toolCall.id,
                    });
                    if (ec >= 7) {
                        loopMessages.push({ role: 'system', content: `[CRÍTICO] "edit" foi chamado ${ec} vezes no arquivo "${ep}". Não chame mais ferramentas. Isto é só para você, não conte ao usuário; se faltou alguma parte do pedido, diga qual em palavras comuns. Responda ao usuário com o que foi feito até aqui.` });
                        dedupAbort = true;
                        dedupAbortTool = toolName;
                        return { action: 'breakFor', dedupAbort, dedupAbortTool };
                    }
                    return { action: 'continueFor', dedupAbort, dedupAbortTool };
                }
            }
        }

        const toolStartTime = Date.now();
        const recovery = await this.proactiveRecovery.execute(
            toolName, toolCall.arguments,
            (n) => this.ferramentaDoTurno(n, channelContext) as import('./ProactiveRecovery').ToolExecutorLike | undefined,
            usedToolInputs,
            turnSignal,
        );
        const result = recovery.result;
        const resolvedToolName = recovery.finalToolName;
        const resolvedArgs = recovery.finalArgs;
        const toolDuration = Date.now() - toolStartTime;

        if (recovery.recovered && recovery.recoveryNote) {
            const origTool = recovery.originalToolName ?? toolName;
            const kind = recovery.mutationKind ?? 'arg_mutation';
            log.info(
                `[MUTATION] tool_mutation:\n  tool: ${origTool}\n  kind: ${kind}\n` +
                `  original: ${JSON.stringify(semSigilosos(origTool, recovery.originalArgs ?? {}))}\n` +
                `  modified: ${JSON.stringify(semSigilosos(resolvedToolName, resolvedArgs))}`
            );
            loopMessages.push({
                role: 'system',
                content: kind === 'fallback_tool'
                    ? `[RECUPERAÇÃO AUTOMÁTICA] A ferramenta "${origTool}" falhou e foi substituída por "${resolvedToolName}" com argumentos adaptados. ${recovery.recoveryNote}`
                    : `[RECUPERAÇÃO AUTOMÁTICA] Os argumentos da ferramenta "${resolvedToolName}" foram ajustados automaticamente para funcionar. ${recovery.recoveryNote}`,
            });
        } else if (recovery.recoveryNote) {
            log.info(`[${this.ts()}] ${recovery.recoveryNote}`);
        }
        // Utility score: generic keyword-overlap heuristic — observability only.
        // Collect data here; do not use for control flow until patterns emerge.
        const utilityScore = result.success
            ? computeToolUtilityScore(userText, result.output)
            : 0;
        log.info(
            `[${this.ts()}] [TOOL] ${resolvedToolName} -> ${result.success ? '✓' : '✗'} ` +
            `utility=${utilityScore.toFixed(2)}`,
            result.error ? `ERROR: ${result.error}` : (result.output || '').slice(0, 200)
        );

        traceManager.addStep(trace, 'tool_call', { tool: resolvedToolName, input: resolvedArgs });
        // ADR-011 — mesma razão do caminho json_action acima: sem `error`, o trace registra a
        // falha e perde o motivo, que só existe em `ToolResult.error`.
        traceManager.addStep(trace, 'tool_result', resultadoNoRastro(resolvedToolName, result));
        this.registrarAlteracao(conversationId, result);
        this.decisionMemory.recordFromLoop(resolvedToolName, result.success, toolDuration, userText);
        this.skillLearner.recordPattern(resolvedToolName, result.success, toolDuration, intentDecision.topicSlug);

        cycleHistory.push({ step: stepCount, tool: resolvedToolName, input: JSON.stringify(resolvedArgs), status: result.success ? 'success' : 'error' });
        loopMessages.push({ role: 'tool', content: toolResultForModel(result), tool_call_id: toolCall.id });
        if (result.success) usedToolOutputs.set(computeToolInputKey(toolName, toolCall.arguments), result.output.slice(0, 2000));
        // Persiste args de tool calls bem-sucedidas no transcript (mesmo padrão já
        // usado por GoalExecutionLoop.ts, que sempre teve isso — AgentLoop nunca
        // teve, então turnos roteados por aqui perdiam permanentemente os argumentos
        // de qualquer tool call assim que o turno terminava (cycleHistory é local ao
        // método, descartado no return). Caso real: send_audio recebe o texto do
        // áudio só via toolArgs — sem isso, "qual foi o texto que você usou?" nunca
        // tem como ser respondido, mesmo o áudio tendo sido gerado com sucesso.
        if (result.success && channelContext) {
            await this.sessionContext?.getSessionManager().recordToolCall(
                { channel: channelContext.channel, userId: channelContext.userId ?? conversationId },
                resolvedToolName,
                JSON.stringify(resolvedArgs),
            ).catch(() => {});
        }

        // Evidence-driven budget upgrade: a turn classified as lightweight
        // (conversation/direct, maxSteps=4) can still turn into real file-producing
        // work once it actually calls `write`/`exec_command` — the upfront text-only
        // classification has no way to know a "refinamento" will need edit + convert
        // + send. Evidence: 2026-07-05 audit log, goal_1783288862838_1muu1 follow-up
        // "máximo 10 linhas por slide" — routed as refinement_of_recent_goal →
        // agentloop → conversation/direct (budget 4+2). The turn spent its entire
        // budget re-editing excel_class.md and only wrote a conversion script
        // (scripts/gen_excel_pptx.py) in the very last allowed step — never executed
        // it, never sent anything — then got blocked as a hallucination (final text
        // said "vou recriar..." while no new PPTX existed). Same upgrade pattern as
        // requiresPlanning above — reacts to observed tool use, not to a new
        // classification signal.
        if (result.success && (resolvedToolName === 'write' || resolvedToolName === 'exec_command') &&
            maxSteps < (STEP_BUDGETS.tool ?? 10)) {
            const upgraded = STEP_BUDGETS.tool ?? 10;
            log.info(`[${this.ts()}] [STEP-BUDGET] real file work detected (${resolvedToolName}) → upgrading ${maxSteps} → ${upgraded}`);
            maxSteps = upgraded;
            decisionCtx.extendedStepBudget = upgraded;
        }

        totalToolCalls++;

        return { action: 'proceed', result, resolvedToolName, resolvedArgs, maxSteps, totalToolCalls };
    }

    /**
     * ARCH-019 (S25, Incremento 5, sub-decomposição): 2ª metade do antigo `if (tool) {...}` —
     * detectores de loop/grupo/falhas-consecutivas, diretiva pós-leitura, mensagens de falha
     * por categoria, e o tratamento de tool terminal (send_audio/send_document/send_image/
     * send_video). Recebe `result`/`resolvedToolName`/`resolvedArgs` já resolvidos por
     * `executeAndRecordNativeToolCall()`. Extraído sem mudar lógica.
     */
    private applyPostToolCallGuardsAndFinalize(
        toolCall: ToolCall,
        toolName: string,
        result: ToolResult,
        resolvedToolName: string,
        resolvedArgs: Record<string, unknown>,
        stepCount: number,
        channelContext: ChannelContext | undefined,
        conversationId: string,
        userText: string,
        intentDecision: IntentDecision,
        trace: ExecutionTrace,
        loopMessages: LLMMessage[],
        cycleHistory: Array<{ step: number; tool: string; input: string; status: string }>,
        toolTypeCallCount: Map<string, number>,
        sameToolTracker: SameToolLoopTracker,
        groupCallCount: Map<string, number>,
        failedReadFilenames: Set<string>,
        binaryReadFilenames: Set<string>,
        dedupAbort: boolean,
        dedupAbortTool: string,
        maxSteps: number,
        totalToolCalls: number,
        consecutiveToolFailures: number,
        guardsTriggered: number,
        toolFailureCount: number,
        MAX_SAME_TOOL_CALLS: number,
        MAX_GROUP_CALLS: number,
        MAX_CONSECUTIVE_TOOL_FAILURES: number,
        move: (event: AgentFSMEvent, meta?: Record<string, unknown>) => void,
    ): SingleToolCallDispatchResult {
        // Generic loop detector (issue 052): conta só chamadas IMPRODUTIVAS da mesma ferramenta — falha ou
        // saída idêntica a uma anterior — ver SameToolLoopTracker. Substitui a contagem por nome + a exceção
        // info_batch (que só valia para ferramentas de informação): chamadas que trazem informação nova não
        // são loop, em nenhuma ferramenta. toolTypeCallCount continua contando tudo, para o diagnóstico.
        const toolTypeCount = (toolTypeCallCount.get(resolvedToolName) ?? 0) + 1;
        toolTypeCallCount.set(resolvedToolName, toolTypeCount);
        const unproductiveCount = sameToolTracker.record(resolvedToolName, result.success, String(result.success ? (result.output ?? '') : (result.error ?? result.output ?? '')));
        if (unproductiveCount >= MAX_SAME_TOOL_CALLS && !dedupAbort) {
            log.warn(
                `[${this.ts()}] [SAFETY-GUARD] type=tool_loop reason=same_tool_limit ` +
                `value=${unproductiveCount} threshold=${MAX_SAME_TOOL_CALLS} tool=${resolvedToolName} calls=${toolTypeCount}`
            );
            loopMessages.push({
                role: 'system',
                content: `[LOOP DETECTADO] A ferramenta "${resolvedToolName}" falhou ou repetiu o mesmo resultado ${unproductiveCount} vezes neste turno. ` +
                    `Não chame mais ferramentas. Isto é só para você, não conte ao usuário; se faltou alguma parte do pedido, diga qual em palavras comuns. Use os dados já obtidos ou as informações da memória para responder agora.`,
            });
            dedupAbort = true;
            dedupAbortTool = `${resolvedToolName}:loop`;
            guardsTriggered++;
        }

        // Related-tool group detector: catches alternation (e.g. web_search ↔ web_navigate).
        const toolGroup = TOOL_GROUP_REGISTRY[resolvedToolName];
        if (toolGroup) {
            const gCount = (groupCallCount.get(toolGroup) ?? 0) + 1;
            groupCallCount.set(toolGroup, gCount);
            const gSemNovidade = sameToolTracker.recordGroup(toolGroup, resolvedToolName, resolvedArgs.action, result.success, String(result.output ?? ''));
            if (gSemNovidade >= MAX_GROUP_CALLS && !dedupAbort) {
                log.warn(
                    `[${this.ts()}] [SAFETY-GUARD] type=tool_group_loop reason=group_limit ` +
                    `value=${gSemNovidade} threshold=${MAX_GROUP_CALLS} group=${toolGroup} calls=${gCount}`
                );
                loopMessages.push({
                    role: 'system',
                    content: `[LOOP DE GRUPO] ${gSemNovidade} chamadas do grupo de ferramentas "${toolGroup}" falharam ou não trouxeram nada novo neste turno. ` +
                        `Interrompendo. Responda com os dados já obtidos.`,
                });
                dedupAbort = true;
                dedupAbortTool = `group:${toolGroup}:loop`;
                guardsTriggered++;
            }
        }

        // Consecutive failure detector: resets on any success.
        if (result.success) {
            consecutiveToolFailures = 0;
        } else {
            consecutiveToolFailures++;
            if (consecutiveToolFailures >= MAX_CONSECUTIVE_TOOL_FAILURES && !dedupAbort) {
                log.warn(
                    `[${this.ts()}] [SAFETY-GUARD] type=consecutive_failures reason=failure_limit ` +
                    `value=${consecutiveToolFailures} threshold=${MAX_CONSECUTIVE_TOOL_FAILURES}`
                );
                loopMessages.push({
                    role: 'system',
                    content: `[FALHAS CONSECUTIVAS] ${consecutiveToolFailures} ferramentas falharam seguidas. ` +
                        `Não foi possível obter dados confiáveis após múltiplas tentativas. Responda ao usuário com honestidade sobre essa limitação.`,
                });
                dedupAbort = true;
                dedupAbortTool = 'consecutive_failures';
                guardsTriggered++;
            }
        }

        // After a successful read, inject a directive to prevent re-reading in this turn.
        // ARTIFACT-DRIFT FIX: mensagem escrita para NÃO proibir releitura em turnos futuros
        // (arquivo pode ser modificado por steps subsequentes do GoalExecutionLoop).
        if (result.success && resolvedToolName === 'read') {
            loopMessages.push({
                role: 'system',
                content:
                    `[LEITURA CONCLUÍDA] O arquivo foi lido com sucesso (${result.output.length} chars). ` +
                    `O conteúdo está disponível neste turno.\n` +
                    `Se o arquivo for modificado (write/edit) em um passo futuro, releia-o antes de usá-lo novamente.\n` +
                    `PRÓXIMO PASSO: use "exec_command" para processar, "write" para salvar, ou responda ao usuário.`,
            });
        }

        if (!result.success) {
            toolFailureCount++;
            const errorText = result.error ?? result.output ?? '';
            const isReadNotFound = resolvedToolName === 'read' && /não encontrado|not found/i.test(errorText);
            const isBinaryRead = resolvedToolName === 'read' && /arquivos binários|binary.*não podem|cannot.*binary/i.test(errorText);
            if (isReadNotFound) {
                const pathArg = String(resolvedArgs.path || '');
                const filename = pathArg.replace(/\\/g, '/').split('/').pop() || '';
                if (filename) failedReadFilenames.add(filename);
                loopMessages.push({
                    role: 'system',
                    content: `[ARQUIVO INEXISTENTE] "${filename || pathArg}" não existe no workspace. Para criá-lo, use a ferramenta "write" com o conteúdo completo. NÃO tente "read" novamente antes de criar o arquivo com "write".`,
                });
            } else if (isBinaryRead) {
                const pathArg = String(resolvedArgs.path || '');
                const filename = pathArg.replace(/\\/g, '/').split('/').pop() || '';
                if (filename) binaryReadFilenames.add(filename);
                // Regra 11 do AGENTS.md: o fato e, se houver, a ferramenta do próprio NewClaw que lê o formato.
                const leitor = ferramentaQueLe(filename || pathArg);
                loopMessages.push({
                    role: 'system',
                    content: `[ARQUIVO BINÁRIO] "${filename || pathArg}" não pode ser lido com "read".${leitor ? ` Para extrair o conteúdo, use ${leitor}.` : ''} NÃO tente "read" neste arquivo novamente.`,
                });
            } else if (resolvedToolName === 'exec_command' && /no such file or directory/i.test(errorText)) {
                // Path não existe — sugere explorar o workspace antes de adivinhar caminhos
                loopMessages.push({
                    role: 'system',
                    content: `[PATH INEXISTENTE] O caminho informado não existe. NÃO repita o mesmo comando. Use "list_workspace" para descobrir a estrutura real do workspace antes de prosseguir.`,
                });
            } else {
                // errorText é computado acima (result.error ?? result.output ?? '') mas até aqui
                // nunca chegava ao LLM nos casos fora dos 3 padrões especiais acima — a mensagem
                // genérica ("tente uma abordagem diferente") não informa POR QUE a tool falhou,
                // fazendo o LLM adivinhar variações de frase às cegas em vez de corrigir a causa
                // real (ex: argumento obrigatório ausente, dependência não instalada).
                const reason = motivoDaFalhaParaOModelo(result);
                loopMessages.push({
                    role: 'system',
                    content: `[FALHA] A ferramenta "${resolvedToolName}" falhou: ${reason}. Corrija a causa indicada antes de tentar de novo — não repita a mesma chamada sem mudar o que a causou.`
                });
            }
        }

        if (result.success && !ToolRegistry.isTerminalDelivery(toolName) && !isReadOnlyExecCommand(toolName, toolCall.arguments)) {
            this.getTurnState(conversationId).lastToolExecution = { toolName, toolOutput: result.output, intent: intentDecision.intent, category: intentDecision.category };
            void this.tryValidateTool(userText, intentDecision.intent, intentDecision.category, toolName, result.output, loopMessages, trace.id, conversationId, undefined, toolCall.arguments);
        }
        if (toolName === 'send_audio' && result.success) {
            channelContext?.deliveryTracking?.onArtifactDelivered?.('__send_audio_delivered__');
        }
        if (ToolRegistry.endsTurn(toolName, result)) {
            log.info(`[${this.ts()}] [TASK-FSM] Terminal tool "${toolName}" succeeded — continuing batch before closing turn`);
            move('TOOL_COMPLETED', { step: stepCount, tool: toolName, success: true });
            // process remaining toolCalls in this batch (e.g. multiple send_document)
            return {
                action: 'continueFor', terminalOutput: result.output, dedupAbort, dedupAbortTool, maxSteps,
                totalToolCalls, consecutiveToolFailures, guardsTriggered, toolFailureCount,
            };
        }
        move('TOOL_COMPLETED', { step: stepCount, tool: toolName, success: result.success });
        return {
            action: 'continueFor', dedupAbort, dedupAbortTool, maxSteps, totalToolCalls,
            consecutiveToolFailures, guardsTriggered, toolFailureCount,
        };
    }

    /**
     * ARCH-019 (S25, Incremento 5, sub-decomposição): processa UMA `toolCall` do batch — o
     * corpo do `for` interno de `runNativeToolCallDispatch()`. Guards de pré-voo (read-blocked/
     * dedup/send_document-defer/send_audio-already-sent) ficam inline aqui; a execução real é
     * delegada a `executeAndRecordNativeToolCall()` + `applyPostToolCallGuardsAndFinalize()`.
     */
    private async dispatchSingleNativeToolCall(
        toolCall: ToolCall,
        stepCount: number,
        channelContext: ChannelContext | undefined,
        conversationId: string,
        userText: string,
        intentDecision: IntentDecision,
        trace: ExecutionTrace,
        turnSignal: AbortSignal,
        usedToolInputs: Set<string>,
        usedToolOutputs: Map<string, string>,
        blockedKeyCount: Map<string, number>,
        failedReadFilenames: Set<string>,
        binaryReadFilenames: Set<string>,
        editPathCount: Map<string, number>,
        toolTypeCallCount: Map<string, number>,
        sameToolTracker: SameToolLoopTracker,
        groupCallCount: Map<string, number>,
        cycleHistory: Array<{ step: number; tool: string; input: string; status: string }>,
        loopMessages: LLMMessage[],
        decisionCtx: DecisionContext,
        dedupAbort: boolean,
        dedupAbortTool: string,
        maxSteps: number,
        totalToolCalls: number,
        consecutiveToolFailures: number,
        guardsTriggered: number,
        toolFailureCount: number,
        MAX_SAME_TOOL_CALLS: number,
        MAX_GROUP_CALLS: number,
        MAX_CONSECUTIVE_TOOL_FAILURES: number,
        move: (event: AgentFSMEvent, meta?: Record<string, unknown>) => void,
    ): Promise<SingleToolCallDispatchResult> {
        const passthrough = (): SingleToolCallDispatchResult => ({
            action: 'continueFor', dedupAbort, dedupAbortTool, maxSteps, totalToolCalls,
            consecutiveToolFailures, guardsTriggered, toolFailureCount,
        });

        const toolName = toolCall.name;
        const inputKey = computeToolInputKey(toolName, toolCall.arguments);

        // Block read attempts on filenames already confirmed as non-existent,
        // regardless of path format (absolute, relative, workspace-prefixed, etc.)
        if (toolName === 'read') {
            const pathArg = String(toolCall.arguments?.path || '');
            const filename = pathArg.replace(/\\/g, '/').split('/').pop() || '';
            if (filename && failedReadFilenames.has(filename)) {
                log.warn(`[${this.ts()}] [READ-NOTFOUND-BLOCK] Blocked read of absent file: ${filename}`);
                loopMessages.push({
                    role: 'tool',
                    content: `[BLOQUEADO] O arquivo "${filename}" já foi confirmado como INEXISTENTE no workspace. Use a ferramenta "write" para criar o arquivo com o conteúdo completo antes de tentar lê-lo.`,
                    tool_call_id: toolCall.id,
                });
                loopMessages.push({
                    role: 'system',
                    content: `⚠️ "${filename}" NÃO EXISTE no workspace. Ação obrigatória: use "write" com o conteúdo completo para criá-lo. NÃO tente "read" antes de criar o arquivo.`,
                });
                return passthrough();
            }
            if (filename && binaryReadFilenames.has(filename)) {
                log.warn(`[${this.ts()}] [BINARY-READ-BLOCK] Blocked repeated read of binary file: ${filename}`);
                // Regra 11 do AGENTS.md: o fato e, se houver, a ferramenta do próprio NewClaw que lê o formato — nunca programas
                // externos que podem não existir (antes: "use exec_command com python-pptx, pandoc, pdftotext").
                const leitor = ferramentaQueLe(filename);
                loopMessages.push({
                    role: 'tool',
                    content: `[BLOQUEADO] "${filename}" é um arquivo binário — "read" não consegue processá-lo.${leitor ? ` Para extrair o conteúdo, use ${leitor}.` : ''}`,
                    tool_call_id: toolCall.id,
                });
                loopMessages.push({
                    role: 'system',
                    content: `⚠️ NÃO chame "read" em "${filename}" novamente.${leitor ? ` Use ${leitor}.` : ''}`,
                });
                return passthrough();
            }
        }

        // ADR-005 §9: a memória do turno recomeça vazia depois de uma pausa para aprovação; a da etapa está no objetivo.
        const jaAprovada = this.acaoJaAprovada(channelContext, inputKey, cycleHistory);
        if (jaAprovada || usedToolInputs.has(inputKey)) {
            const blockCount = (blockedKeyCount.get(inputKey) ?? 0) + 1;
            blockedKeyCount.set(inputKey, blockCount);
            log.warn(`[${this.ts()}] [TOOL-DEDUP] Blocked repeated native call: ${toolName} (block #${blockCount})`);
            const cachedOutput = usedToolOutputs.get(inputKey);
            const contentHint = toolName === 'read' && cachedOutput
                ? `\n\n— Início do conteúdo já lido —\n${cachedOutput.slice(0, 600)}\n— (conteúdo completo disponível no histórico) —`
                : '';
            const dedupBlockedMsg = jaAprovada && blockCount === 1
                ? textoDaAcaoJaExecutada(jaAprovada)
                : toolName === 'read'
                ? `[BLOQUEADO] "read" já foi executado para este arquivo. Use este conteúdo diretamente — NÃO releia.${contentHint}\n\nPróximo passo obrigatório: use exec_command para processar o arquivo, write para salvar resultado, ou responda diretamente ao usuário com base no conteúdo já lido.`
                : `[BLOQUEADO] "${toolName}" já foi executado com estes argumentos. Esta chamada foi bloqueada. NÃO repita esta ferramenta com os mesmos argumentos — use uma estratégia diferente ou responda com o que já sabe.`;
            loopMessages.push({
                role: 'tool',
                content: dedupBlockedMsg,
                tool_call_id: toolCall.id,
            });
            if (blockCount >= 3) {
                loopMessages.push({
                    role: 'system',
                    content: `[CRÍTICO] A ferramenta "${toolName}" foi bloqueada ${blockCount} vezes seguidas. Não chame mais ferramentas. Isto é só para você, não conte ao usuário; se faltou alguma parte do pedido, diga qual em palavras comuns. Forneça a melhor resposta possível com as informações que você já tem.`,
                });
                dedupAbort = true;
                dedupAbortTool = toolName;
                return {
                    action: 'breakFor', dedupAbort, dedupAbortTool, maxSteps, totalToolCalls,
                    consecutiveToolFailures, guardsTriggered, toolFailureCount,
                };
            }
            return passthrough();
        }

        // ADR-021: meta-ferramenta — o agente pede ferramentas que existem mas não vieram completas neste turno.
        if (toolName === AgentLoop.CARREGAR_FERRAMENTA) {
            const lista = this.ferramentasDoTurno.get(conversationId);
            const texto = lista
                ? this.carregarFerramentas(toolCall.arguments?.nomes, lista, channelContext)
                : 'A lista de ferramentas deste turno não está disponível.';
            loopMessages.push({ role: 'tool', content: texto, tool_call_id: toolCall.id });
            cycleHistory.push({ step: stepCount, tool: toolName, input: JSON.stringify(toolCall.arguments ?? {}), status: 'success' });
            usedToolInputs.add(inputKey);
            return passthrough();
        }

        // FIX C: quando em contexto de goal-execution, adiar send_document para pós-validação
        if (toolName === 'send_document' && channelContext?.deliveryTracking?.deferSendDocument) {
            loopMessages.push({ role: 'tool', content: this.adiarDocumento(toolCall.arguments ?? {}, stepCount, channelContext, trace, cycleHistory), tool_call_id: toolCall.id });
            usedToolInputs.add(inputKey);
            return passthrough();
        }

        // send_audio não tem file_path estável (cada chamada gera um mp3/ogg com
        // timestamp único), então não pode usar o dedup por path de send_document
        // acima. Sem este guard, um step "agentloop" que já entregou áudio com
        // sucesso e é re-executado do zero por um replan (ex: SemanticValidator
        // rejeitando o texto final por mismatch) gera e envia um NOVO áudio a cada
        // tentativa — o TTS/upload já aconteceu de verdade, não há como "desfazer".
        // Evidência: 2026-07-05, goal_1783269002590_inaml — 4 áudios enviados em
        // sequência pelo mesmo pedido do usuário.
        if (toolName === 'send_audio' && channelContext?.deliveryTracking?.isAudioAlreadySent?.()) {
            log.info(`[${this.ts()}] [AGENTLOOP-SEND] tool=send_audio decision=skip reason=already_delivered_this_goal`);
            loopMessages.push({
                role: 'tool',
                content: `[JÁ ENVIADO] O áudio deste pedido já foi entregue ao usuário anteriormente. Não gere nem envie outro áudio. Se não há mais tarefas pendentes, conclua com uma resposta final em texto.`,
                tool_call_id: toolCall.id,
            });
            usedToolInputs.add(inputKey);
            return passthrough();
        }

        // ADR-056, RD-4: o adiamento do áudio também respeita as ferramentas permitidas do turno.
        if (toolName === 'send_audio' && channelContext?.deliveryTracking?.deferSendAudio && this.ferramentaDoTurno(toolName, channelContext)) {
            const audioArgs = toolCall.arguments ?? {};
            log.info(`[${this.ts()}] [AGENTLOOP-SEND] tool=send_audio deferred=true reason=goal_execution_policy`);
            channelContext.deliveryTracking.deferSendAudio(audioArgs);
            this.recordDeferredDeliveryInTrace(
                trace,
                'send_audio',
                audioArgs,
                'Envio de áudio registrado: o áudio será entregue ao usuário logo após a validação do objetivo (ainda não enviado).',
            );
            loopMessages.push({
                role: 'tool',
                content: MENSAGEM_DO_AUDIO_ADIADO,
                tool_call_id: toolCall.id,
            });
            cycleHistory.push({ step: stepCount, tool: 'send_audio', input: JSON.stringify(audioArgs), status: 'deferred' });
            usedToolInputs.add(inputKey);
            return passthrough();
        }

        const tool = this.ferramentaDoTurno(toolName, channelContext);
        if (!tool) {
            loopMessages.push({ role: 'tool', content: AgentLoop.avisoDeFerramentaInexistente(toolName), tool_call_id: toolCall.id });
            return passthrough();
        }
        move('TOOL_REQUESTED', { step: stepCount, tool: toolName, mode: 'native' });
        if (typeof (tool as unknown as ContextAwareTool).setContext === 'function' && channelContext) {
            (tool as unknown as ContextAwareTool).setContext(
                channelContext.chatId || '',
                channelContext.channel,
                channelContext.userId
            );
        }

        const execResult = await this.executeAndRecordNativeToolCall(
            toolCall, toolName, stepCount, channelContext, conversationId, userText, intentDecision,
            trace, turnSignal, usedToolInputs, usedToolOutputs, cycleHistory, loopMessages, decisionCtx,
            editPathCount, maxSteps, totalToolCalls, dedupAbort, dedupAbortTool, move,
        );
        if (execResult.action === 'earlyReturn') return execResult;
        if (execResult.action !== 'proceed') {
            // Issue 066 (07/10/2026): toda chamada que entrou em EXECUTING_TOOL precisa voltar a THINKING, inclusive
            // quando uma proteção a bloqueia (aqui: continueFor/breakFor). Produção, goal ENADE: o modelo devolveu 9
            // tool calls num lote; a 5ª foi barrada pelo [EDIT-LOOP] ("Blocked edit #5") e saiu sem TOOL_COMPLETED; a
            // 6ª pediu EXECUTING_TOOL --TOOL_REQUESTED--> e a FSM abortou o turno — 9 min de trabalho jogados fora e o
            // goal abandonado. Ponto único: vale para qualquer proteção que bloqueie, atual ou futura.
            move('TOOL_COMPLETED', { step: stepCount, tool: toolName, success: false, blocked: true });
            return {
                action: execResult.action, dedupAbort: execResult.dedupAbort, dedupAbortTool: execResult.dedupAbortTool,
                maxSteps, totalToolCalls, consecutiveToolFailures, guardsTriggered, toolFailureCount,
            };
        }

        return this.applyPostToolCallGuardsAndFinalize(
            toolCall, toolName, execResult.result, execResult.resolvedToolName, execResult.resolvedArgs,
            stepCount, channelContext, conversationId, userText, intentDecision, trace, loopMessages,
            cycleHistory, toolTypeCallCount, sameToolTracker, groupCallCount, failedReadFilenames, binaryReadFilenames,
            dedupAbort, dedupAbortTool, execResult.maxSteps, execResult.totalToolCalls,
            consecutiveToolFailures, guardsTriggered, toolFailureCount,
            MAX_SAME_TOOL_CALLS, MAX_GROUP_CALLS, MAX_CONSECUTIVE_TOOL_FAILURES, move,
        );
    }

    /**
     * ARCH-019 (S25, Incremento 6): fase de setup do turno, extraída de `runWithTools()` sem
     * mudar lógica — roteamento de intenção, fast-paths (auth por texto, greeting, current-time,
     * tool-first), sessão/DecisionContext e orçamento de steps. Chamado de DENTRO do `try` do
     * chamador (ver nota em `RunWithToolsLoopState` sobre por que `trace`/`move`/`turnSignal`
     * são recebidos já criados, não inicializados aqui).
     */
    private async setupTurn(
        conversationId: string,
        userText: string,
        channelContext: ChannelContext | undefined,
        trace: ExecutionTrace,
        move: (event: AgentFSMEvent, meta?: Record<string, unknown>) => void,
        memoryFirstInjected: boolean,
    ): Promise<RunWithToolsSetupResult> {
        move('START_TURN');

        // recentMessages (quando presente) permite ao UnifiedIntentRouter classificar mensagens
        // curtas/elípticas ("continue", "isso", "faça") considerando a conversa recente em vez
        // de classificar o texto isolado — ver RouterContext em UnifiedIntentRouter.ts e a
        // origem do dado em MessageBus.processMessageCore (microauditoria de continuidade
        // conversacional, 08/07/2026). Passos sintéticos sem conversa real (goal step, scheduler)
        // não preenchem este campo — não são elípticos, não precisam de contexto.
        const intentDecision: IntentDecision = await this.intentRouter.route(userText, {
            sessionId: conversationId,
            recentMessages: channelContext?.recentMessages,
        });

        traceManager.addStep(trace, 'intent_classification', {
            intent: intentDecision.intent,
            category: intentDecision.category,
            executionMode: intentDecision.executionMode,
            confidence: intentDecision.confidence,
            source: intentDecision.source,
            modelCategory: intentDecision.modelCategory,
            riskLevel: intentDecision.riskLevel,
            cognitiveLoad: intentDecision.cognitiveLoad,
            requiresTools: intentDecision.requiresTools,
            requiresMemory: intentDecision.requiresMemory,
            requiresReasoning: intentDecision.requiresReasoning,
        });
        log.info(`[${this.ts()}] [UNIFIED-ROUTER] intent=${intentDecision.intent} mode=${intentDecision.executionMode} category=${intentDecision.category} confidence=${intentDecision.confidence} source=${intentDecision.source} model=${intentDecision.modelCategory}`);
        this.getTurnState(conversationId).exigeFerramenta = intentDecision.requiresTools;

        // Fast-paths must not fire when there is a pending auth action — the auth check handles those turns.
        const hasPendingAuth = !!this.authManager.getPending(conversationId);

        // ── Text-based auth approval fallback ───────────────────────────────
        // When buttons fail to render (e.g. Telegram HTML parse errors), the user may type
        // "sim" or "cancelar" as plain text. Intercept these before the LLM loop to avoid
        // the model misinterpreting the response and generating a second auth request.
        if (hasPendingAuth && this.workflowEngine) {
            const trimmed = userText.trim();
            const isApproval = /^(sim|sim[,.]?\s*(pode|ok|autorizado|confirmado|faça|faz)|yes|ok|pode|autoriza)\b/i.test(trimmed) && trimmed.length < 40;
            const isRejection = /^(não|nao|n\b|cancel[ar]?|cancela|não\s+pode|nope|recusa)\b/i.test(trimmed) && trimmed.length < 40;

            if (isApproval || isRejection) {
                const pending = this.authManager.getPending(conversationId);
                if (pending?.txnId) {
                    const decision: AuthDecision = isApproval ? 'approved' : 'rejected';
                    log.info(`[${this.ts()}] [AUTH-TEXT] Text-based ${decision} for txn=${pending.txnId}`);
                    const wfResult = await this.workflowEngine.resume(
                        pending.txnId,
                        decision,
                        (name) => this.ferramentaDoTurno(name, channelContext)
                    );
                    if (wfResult) {
                        move('FINAL_READY', { decision, txnId: pending.txnId });
                        return { action: 'earlyReturn', result: await this.resumeFromWorkflow(conversationId, wfResult) };
                    }
                    this.esquecerAutorizacao(pending.txnId);
                    if (soRespondeAoPedido(trimmed)) {
                        move('FINAL_READY', { decision, txnId: pending.txnId });
                        return { action: 'earlyReturn', result: MENSAGEM_PEDIDO_FECHADO };
                    }
                }
            }
        }

        if (!hasPendingAuth && intentDecision.terminalAction && intentDecision.executionMode === 'direct' && intentDecision.category === 'greeting') {
            log.info(`[${this.ts()}] [FAST-PATH] Greeting detected — skipping LLM`);
            move('FINAL_READY');
            traceManager.completeTrace(trace, 'completed', 'Greeting fast path');
            const greetings = ['Olá! 👋', 'Oi! Como posso ajudar?', 'E aí! 🚀', 'Olá! Tô aqui! 💪', 'Opa! Bora? 😊'];
            return { action: 'earlyReturn', result: greetings[Math.floor(Math.random() * greetings.length)] };
        }

        // ── Current-time fast path ──
        // Node.js já tem o relógio — não precisa de tool nem de mais interpretação quando o LLM
        // (única autoridade semântica — ver UnifiedIntentRouter, campanha "Autoridade da
        // Classificação") já declarou toolName='current_time' na própria classificação
        // (buildClassificationMessages/llmClassify) — nunca decidido por regex aqui.
        //
        // requiresReasoning === false: sem este guard, "que horas são e me lembra de comprar
        // leite às 15h" responderia só a hora, descartando silenciosamente a segunda instrução —
        // é o LLM quem já precisa ter avaliado que o pedido inteiro é só a hora/data (mesmo
        // toolBridge de buildClassificationMessages que rege 'weather'). intentDecision já foi
        // calculado por setupTurn() — só consumido aqui, nunca recalculado.
        if (
            !hasPendingAuth &&
            intentDecision.toolName === 'current_time' &&
            intentDecision.executionMode === 'direct' &&
            intentDecision.requiresReasoning === false
        ) {
            const now = new Date();
            const timeStr = now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
            const dateStr = now.toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
            const reply = `🕐 ${timeStr} — ${dateStr}`;
            log.info(`[${this.ts()}] [FAST-PATH] current_time direct answer`);
            move('FINAL_READY');
            traceManager.completeTrace(trace, 'completed', reply);
            this.persistTrace(trace, 1, 'completed', reply, channelContext);
            return { action: 'earlyReturn', result: reply };
        }

        // ── Tool-first fast path ──
        // Tool declarada pelo próprio LLM na classificação (toolName/toolParams — ver
        // UnifiedIntentRouter.llmClassify/buildClassificationMessages) bypassa o loop de
        // cognição. Falls back ao loop completo quando a tool falta ou retorna erro.
        //
        // requiresReasoning === false é a autoridade adicional exigida pela campanha "Response
        // Contract / Synthesis Authority": a allowlist FAST_PATH_ALLOWED (dentro de
        // toolFirstFastPath) só autoriza que ESTA tool seja capaz de produzir texto pronto —
        // nunca autoriza, sozinha, que o TURNO dispense interpretação. Quem decide isso é sempre
        // o LLM (campanha "Autoridade da Classificação" — determinismo nunca mais decide
        // toolName/requiresReasoning a partir do texto bruto). O valor já vem pronto do Router —
        // não recalculado aqui.
        if (intentDecision.executionMode === 'tool' && intentDecision.toolName && intentDecision.confidence >= 0.85 && intentDecision.requiresReasoning === false) {
            const fastResult = await this.toolFirstFastPath(conversationId, userText, intentDecision, channelContext, trace, move);
            if (fastResult !== null) {
                // removed: this.activeTurns.delete(conversationId);
                return { action: 'earlyReturn', result: fastResult };
            }
            log.info(`[${this.ts()}] [FAST-PATH] Tool fast path fell back to cognition loop`);
        }

        this.classificationMemory.store(userText, intentDecision.modelCategory, intentDecision.confidence);
        this.getTurnState(conversationId).lastToolExecution = null;

        let skillContext = intentDecision.skillContext ?? '';

        // S3c: "Que tipo de problema geral tende a acontecer neste tipo de pedido?"
        // findCategoryHints() agrega pela categoria inteira (não mais fragmentada por
        // ferramenta) e inclui fallback para registros legados com a categoria
        // smuggled em `pattern` — corrige o caso documentado no S16 (20 registros/30%
        // falha agregada retornando vazio por fragmentação de GROUP BY).
        const reflectionHint = this.reflectionMemory.findCategoryHints(intentDecision.category);
        const reflectionHintInjected = reflectionHint.length > 0;
        if (reflectionHint) {
            skillContext = skillContext ? `${skillContext}\n\n${reflectionHint}` : reflectionHint;
        }
        const diretivaDeInformacao = AgentLoop.diretivaDoPedidoDeInformacao(intentDecision, channelContext);
        // No começo: o bloco [HABILIDADES] é cortado pelo fim quando passa do teto (blocoDeSkillsNoLimite).
        if (diretivaDeInformacao) {
            skillContext = skillContext ? `${diretivaDeInformacao}\n\n${skillContext}` : diretivaDeInformacao;
        }

        // ADR-059 (decisão da operadora, 17/12/2026): nenhuma skill entra mais por palavra casada no texto do turno. O agente
        // recebe a lista de títulos (nome + para que serve, descrição cortada e declarada), fixa no começo do contexto, e
        // carrega o corpo da que servir com `carregar_ferramenta` — o corpo chega como resultado de ferramenta, no fim.
        // Antes (`discoverSkills(manualSkills, userText)`): no passo de health-check do Navidrome entravam 6 corpos, 4 fora do
        // assunto (duas de PowerPoint, instalação no Windows, "Pedido de Áudio"), em toda volta do laço.
        const indice = indiceDeSkills(this.skillLoader.loadAll());

        const toolDefs: ToolDefinition[] = this.filtrarPelaOrigemDoTurno(this.buildToolDefs(intentDecision, channelContext?.ferramentasCarregadas), channelContext);
        // ADR-021: a lista do turno, para `carregar_ferramenta` poder acrescentar ferramentas no meio do turno.
        this.ferramentasDoTurno.set(conversationId, toolDefs);
        // Sem `carregar_ferramenta` na lista (turno de responsabilidade sem ferramenta permitida, ADR-056 RD-4), a lista de
        // títulos não serve: não haveria como carregar.
        const podeCarregar = toolDefs.some(d => d.name === AgentLoop.CARREGAR_FERRAMENTA);
        const listaDeTitulos = indice.texto && podeCarregar
            ? `[HABILIDADES DISPONÍVEIS — só os títulos]\nSe uma skill desta lista serve para a tarefa, carregue o texto dela com ` +
              `${AgentLoop.CARREGAR_FERRAMENTA} (nomes: ["nome-da-skill"]) ANTES de seguir; na dúvida, carregue. Sem skill que sirva, siga sem.\n${indice.texto}`
            : '';
        log.info(`[SKILLS-INDICE] listadas=${indice.listadas} chars=${listaDeTitulos.length} fora_outro_sistema=${indice.fora.length}` +
            (indice.fora.length ? ` (${indice.fora.join(', ')})` : '') + (indice.texto && !podeCarregar ? ' (fora deste turno: sem carregar_ferramenta)' : ''));
        // ADR-059, incremento 4: no passo de um goal, o texto das skills que o planejador escolheu, logo depois da lista — fixo
        // durante o plano inteiro (cacheável). Sem corte: quem escolheu foi o planejador (o teto de 500 do [HABILIDADES] não vale).
        const skillsDoObjetivo = this.blocoDasSkillsDoObjetivo(channelContext, toolDefs);
        const indiceDeSkillsDoTurno = [listaDeTitulos, skillsDoObjetivo].filter(Boolean).join('\n\n');

        // O override do roteador vale só para ESTE turno. Antes, `resolveProfile()` devolvia a
        // referência do perfil guardado no registry e estas linhas escreviam nele: quando o perfil
        // resolvido era o de visão e a intenção era `execution`, o perfil de visão ganhava
        // category='execution' e sumia do registry — o sistema ficava cego para imagens até
        // reiniciar (incidente de 04/08/2026; RFC-004 Princípio 1, cobertura S196). Hoje o registry
        // devolve cópia; o objeto local abaixo deixa explícito que a troca é por turno.
        // resolveTextProfile / getTextProfileByCategory (e não as versões genéricas): este turno
        // envia SOMENTE texto ao modelo — imagens já foram convertidas em descrição pela ingestão.
        // Ver o bloco "Perfil para chamadas que enviam SOMENTE TEXTO" em ModelProfileRegistry.
        const resolvedProfile = await this.profileRegistry.resolveTextProfile(userText);
        let chatProfile: ModelProfile = { ...resolvedProfile };
        if (intentDecision.modelCategory && intentDecision.confidence >= 0.8) {
            const intentProfile = this.profileRegistry.getTextProfileByCategory(intentDecision.modelCategory);
            if (intentProfile) {
                chatProfile = { ...chatProfile, model: intentProfile.model, category: intentProfile.category };
                log.info(`[${this.ts()}] [UNIFIED-ROUTER] Overriding model: ${intentDecision.modelCategory} → ${intentProfile.model}`);
            }
        }

        if (!this.sessionContext) {
            log.error('sessionContext not set — session pipeline is mandatory.');
            return { action: 'earlyReturn', result: '⚠️ Sessão indisponível no momento. Tente novamente em alguns instantes.' };
        }

        // Derive context tier from intent: heavier categories need more context.
        type ContextTierType = import('../loop/ContextBuilder').ContextTier;
        const FULL_TIER_CATEGORIES = new Set(['creation', 'system_operation', 'data_analysis', 'destructive', 'memory_operation']);
        const NORMAL_TIER_CATEGORIES = new Set(['information', 'audio', 'vision']);
        const contextTier: ContextTierType =
            FULL_TIER_CATEGORIES.has(intentDecision.category) ? 'full' :
            NORMAL_TIER_CATEGORIES.has(intentDecision.category) ? 'normal' :
            'minimal';
        log.info(`[${this.ts()}] [CONTEXT-TIER] category=${intentDecision.category} → tier=${contextTier}`);

        // BUG REAL (log 2026-07-08, suplemento PowerPoint, sessão web:powerpoint-addin-...):
        // channel estava hardcoded como 'telegram' independente do canal real da conversa.
        // SessionManager chaveia sessões por `${channel}:${userId}` (SessionManager.ts:193) —
        // MessageBus grava com o channel real (ex.: "web"), mas aqui a leitura ia para uma
        // chave diferente ("telegram:<mesmoUserId>"), que nunca teve nada escrito. Resultado:
        // buildLLMMessages sempre via "0 recent msgs" para qualquer canal != telegram (web,
        // discord, signal, whatsapp) — o modelo perdia toda a transcript da conversa entre
        // turnos. Sintoma observado: usuário pediu para aplicar fundo branco, assistente
        // ofereceu rodar um script e perguntou "quer que eu execute agora?", usuário respondeu
        // "sim", e o modelo — sem ver a pergunta anterior no contexto — respondeu apenas
        // "Estou pronto. Como posso ajudar...", sem executar nada. Só passava despercebido no
        // Telegram porque lá o canal real também é 'telegram' (TelegramAdapter.ts), coincidindo
        // com o valor fixo. Fix: usar o canal real do turno, com 'telegram' como fallback apenas
        // quando não há ChannelContext (ex.: AgentController.ts scheduler, que já não propaga
        // contexto hoje).
        const sessionKey: SessionKey = { channel: channelContext?.channel ?? 'telegram', userId: conversationId };
        // A janela do modelo DESTE turno, medida (OllamaProvider.janelaEfetiva). Antes: sempre o num_ctx de 32.768 tokens
        // (~73,7 mil chars), também para modelos de nuvem com 1 milhão de tokens — o Ollama Cloud ignora o num_ctx (medido em
        // 15/10/2026: 108.294 tokens processados com num_ctx=32768). Sem medição: o num_ctx, como sempre. Medida ANTES do
        // contexto: o orçamento do histórico vem dela (ADR-051).
        const janela = await this.providerFactory.janelaMedida?.(chatProfile.model, chatProfile.provider).catch(() => undefined);
        const capacidadeDeContexto = janela ? caracteresQueCabem(janela.tokens) : AgentLoop.contextCapacityChars();
        const origemDaCapacidade = janela?.origem ?? 'padrão (num_ctx)';
        // Tudo o que vai em cada chamada: as mensagens, os argumentos das chamadas de ferramenta e as definições das ferramentas.
        // A lista é lida na hora: `carregar_ferramenta` acrescenta ferramentas no meio do turno.
        const tamanho = (defs: ToolDefinition[]) => defs.reduce((s, d) => s + JSON.stringify(d).length, 0);
        const ferramentasChars = tamanho(toolDefs);
        const pedidoNoTamanho = channelContext?.pedidoNoTamanho;
        const pedido = pedidoNoTamanho
            ? (outrosBlocos: number) => {
                const espaco = AgentLoop.espacoDoPedido(capacidadeDeContexto, outrosBlocos + ferramentasChars);
                const texto = pedidoNoTamanho(espaco, origemDaCapacidade);
                log.info(`[ORCAMENTO-ETAPA] model=${chatProfile.model || '(padrão)'} capacidade=${capacidadeDeContexto} outros_blocos=${outrosBlocos} ` +
                    `ferramentas=${ferramentasChars} espaco=${espaco} pedido=${texto.length} (antes de medir: ${userText.length})`);
                return texto;
            }
            : userText;
        const { messages: sessionMessages } = await this.sessionContext.buildLLMMessages(
            sessionKey,
            buildMasterPrompt(chatProfile.category),
            pedido,
            skillContext,
            contextTier,
            channelContext?.metadata,
            janela,
            indiceDeSkillsDoTurno,
            ferramentasChars,
        );
        const loopMessages = sessionMessages;
        // Context growth guard helpers — defined here so loopMessages is in scope.
        const mensagensChars = () => caracteresDasMensagens(loopMessages);
        const getContextChars = () => mensagensChars() + tamanho(toolDefs);
        const initialContextChars = getContextChars();
        log.info(`[${this.ts()}] [CONTEXT-CAPACITY] model=${chatProfile.model || '(padrão)'} capacidade=${capacidadeDeContexto} chars inicial=${initialContextChars} origem=${origemDaCapacidade}`);
        // ADR-021, critério da árvore (Fase 4, item 5), MEDIDO a cada turno: ela compensa quando o catálogo plano (mandado em toda
        // chamada) passa do tamanho de uma chamada — o custo de uma volta extra para abrir uma categoria. Os dois lados medidos aqui.
        const mensagensIniciais = mensagensChars();
        const catalogo = toolDefs.filter(d => d.name === AgentLoop.CARREGAR_FERRAMENTA);
        const completas = toolDefs.filter(d => d.name !== AgentLoop.CARREGAR_FERRAMENTA);
        const catalogoChars = tamanho(catalogo);
        log.info(
            `[${this.ts()}] [TOOLS-CATALOGO] completas=${completas.length} completas_chars=${tamanho(completas)} ` +
            `fora_da_lista=${this.tools.size - completas.length} catalogo_chars=${catalogoChars} contexto_chars=${mensagensIniciais} ` +
            `arvore_compensaria=${catalogoChars > mensagensIniciais}`
        );

        // ── DecisionContext ─────────────────────────────────────────────────
        // Build from all cognitive signals available after session context is ready.
        // Influences loop behaviour via hints and budget adjustment — never via tool removal.
        this.getTurnState(conversationId).pendingObserverFeedback = [];   // reset per-turn
        const ctxMetadata = this.sessionContext.getContextBuilder().getLastBuildMetadata();
        const memConf = computeMemoryConfidence(ctxMetadata, userText);

        const toolStatsArr = this.decisionMemory.getToolStats();
        const toolSuccessRates: Record<string, number> = {};
        for (const s of toolStatsArr) toolSuccessRates[s.toolName] = s.successRate;

        const decisionCtx: DecisionContext = {
            memoryConfidence:           memConf,
            hasHighRelevancePreference: ctxMetadata?.hasHighRelevancePreference ?? false,
            // ADR-059: sem bloco de memória automático, a confiança é sempre 'none'; o pedido que depende da memória recebe a dica de
            // buscar (memory_search), não o conteúdo.
            requiresMemoryFirst:        intentDecision.requiresMemory === true,
            extendedStepBudget:         null, // resolved after maxSteps is computed
            toolSuccessRates,
        };

        // Adaptive step budget: ceiling scales with execution complexity.
        // Falls back to hybrid budget for unknown modes.
        const executionMode = intentDecision?.executionMode ?? 'hybrid';
        let maxSteps = STEP_BUDGETS[executionMode] ?? STEP_BUDGETS.hybrid ?? 6;

        // requiresPlanning → upgrade to planner budget when router signals explicit planning need
        // and the current mode hasn't already allocated enough steps.
        if (intentDecision.requiresPlanning && maxSteps < (STEP_BUDGETS.planner ?? 15)) {
            const upgraded = STEP_BUDGETS.planner ?? 15;
            log.info(`[${this.ts()}] [STEP-BUDGET] requiresPlanning=true → upgrading ${maxSteps} → ${upgraded}`);
            maxSteps = upgraded;
            decisionCtx.extendedStepBudget = upgraded;
        }

        const stepCount = 0;
        log.info(
            `[${this.ts()}] [STEP-BUDGET] mode=${executionMode} maxSteps=${maxSteps} ` +
            `memoryConfidence=${decisionCtx.memoryConfidence} requiresMemoryFirst=${decisionCtx.requiresMemoryFirst}`
        );
        const hasUsedNativeTools = false;      // true once any native tool call executes
        const consecutiveNonProgressSteps = 0; // non-JSON, no-tool responses in a row
        const blockedKeyCount = new Map<string, number>(); // tracks repeated block attempts per inputKey
        const dedupAbort = false; // set true when TOOL-DEDUP limit reached — exits while and falls to post-loop synthesis
        const dedupAbortTool = ''; // tracks which tool caused the dedup abort
        const contextGuardWriteExtensionUsed = false; // one-shot: see context_growth guard below

        // Pre-loop: inject non-blocking hints derived from DecisionContext.
        // These orient the LLM without restricting its tool access.
        if (decisionCtx.requiresMemoryFirst) {
            const isHighConf = decisionCtx.memoryConfidence === 'high';
            loopMessages.push({
                role: 'system',
                content: decisionCtx.memoryConfidence === 'none'
                    ? '[COGNIÇÃO] Este pedido pode depender do que já está guardado na memória. Busque com memory_search ANTES de ferramentas externas: ela devolve títulos e o começo de cada item; abra (abrir: [ids]) só os que servirem.'
                    : isHighConf
                    ? '[COGNIÇÃO] Memória pessoal com alta confiança disponível. Avalie o bloco de memória ANTES de usar ferramentas externas. Ferramentas externas devem ser usadas apenas se a memória não tiver resposta completa.'
                    : '[COGNIÇÃO] Memória pessoal disponível, mas pode estar desatualizada para este domínio. Consulte a memória primeiro e valide com fontes externas se necessário.',
            });
            memoryFirstInjected = true;
        }

        return {
            action: 'proceed',
            state: {
                intentDecision, reflectionHintInjected, toolDefs, chatProfile, loopMessages,
                getContextChars, initialContextChars, capacidadeDeContexto, decisionCtx, executionMode, maxSteps, stepCount,
                hasUsedNativeTools, consecutiveNonProgressSteps, blockedKeyCount, dedupAbort,
                dedupAbortTool, contextGuardWriteExtensionUsed, memoryFirstInjected,
            },
        };
    }

    /**
     * ARCH-019 (S25, Incremento 6, corte final): "Context Growth Guard" extraído do topo do
     * `while` de `runWithTools()` sem mudar lógica — dois limites independentes (crescimento
     * relativo e absoluto de tamanho de contexto). `continueLoop` replica o `continue` que
     * existia no bloco original (aborta o turno, cai na síntese); `proceed` replica a queda
     * (com ou sem a extensão de +2 steps) para a chamada de LLM logo abaixo no `while`.
     */
    /**
     * Issue 052 (Sprint 2) — até quantos chars de contexto (todas as mensagens do turno) cabem na
     * janela do modelo com folga para a resposta. `OLLAMA_NUM_CTX` é o `num_ctx` que o OllamaProvider
     * envia em toda chamada (padrão 32.768 tokens); ~3 chars/token em pt-BR, a mesma conversão do teto
     * do juiz de grounding (`DECISION_PROMPT_MAX_CHARS`, motor único de validação); 25% da janela reservados
     * para a saída do modelo (que pode trazer o conteúdo inteiro de um `write`). Padrão: ~73,7 mil chars.
     */
    static contextCapacityChars(): number {
        // Padrão quando a janela do modelo não foi medida (setupTurn tenta medir antes — ProviderFactory.janelaMedida).
        const parsed = parseInt(process.env.OLLAMA_NUM_CTX || '32768', 10);
        const numCtx = Number.isFinite(parsed) && parsed > 0 ? parsed : 32768;
        return caracteresQueCabem(numCtx);   // a mesma conversão do teto do juiz (3 chars/token, 25% para a saída)
    }

    /**
     * Quantos caracteres o pedido de uma etapa pode ocupar: a capacidade medida, menos o que já está ocupado, menos um terço
     * para o trabalho da etapa (os resultados das ferramentas dela, antes de `checkContextGrowthGuard` mandar parar) — o mesmo
     * terço de `textoJuntoDaChamada`. Com o resto do contexto grande demais, o pedido ainda recebe um terço.
     */
    static espacoDoPedido(capacidade: number, ocupado: number): number {
        const terco = Math.floor(capacidade / 3);
        return Math.max(terco, capacidade - ocupado - terco);
    }

    private checkContextGrowthGuard(
        cycleHistory: Array<{ step: number; tool: string; input: string; status: string }>,
        userText: string,
        stepCount: number,
        dedupAbort: boolean,
        dedupAbortTool: string,
        maxSteps: number,
        contextGuardWriteExtensionUsed: boolean,
        guardsTriggered: number,
        getContextChars: () => number,
        initialContextChars: number,
        loopMessages: LLMMessage[],
        /** A capacidade do modelo deste turno, medida em setupTurn. Ausente: o num_ctx (contextCapacityChars). */
        capacidadeDeContexto?: number,
    ): ContextGrowthGuardResult {
        // Context Growth Guard (issue 052, Sprint 2) — UM limite, derivado da janela real do modelo.
        //
        // Antes: dois números sem derivação desde a 1ª versão (502dca9) — crescimento de 2,5× o contexto
        // inicial e +16.000 chars acrescentados (~4 mil tokens). Produção, 01–03/10/2026: 10 de 17
        // disparos de trava depois do S298 foram estes; os de absolute_limit com ~30 mil chars no total,
        // folgados numa janela de 32.768 tokens. O risco real que a trava evita é o contexto passar da
        // janela (`num_ctx`), onde o servidor descarta o início em silêncio — então o limite é ela.
        // A janela do modelo do turno, medida (nuvem: a janela informada; local: o num_ctx). Sem medição: o num_ctx.
        const currentContextChars = getContextChars();
        const capacity = capacidadeDeContexto ?? AgentLoop.contextCapacityChars();
        const contextGrowthRatio = initialContextChars > 0 ? currentContextChars / initialContextChars : 1;
        if (currentContextChars > capacity && stepCount > 1 && !dedupAbort) {
            const triggerReason = 'capacity_limit';
            log.warn(
                `[${this.ts()}] [SAFETY-GUARD] type=context_growth reason=${triggerReason} ` +
                `value=${currentContextChars} threshold=${capacity} ` +
                `initial=${initialContextChars} current=${currentContextChars} ratio=${contextGrowthRatio.toFixed(2)}`
            );
            // Context-aware abort message: when the last tool was 'read', the agent loaded
            // a file but performed no write/edit. Prevent the model from claiming write success.
            const lastToolInCycle = cycleHistory.length > 0
                ? cycleHistory[cycleHistory.length - 1].tool
                : null;
            // 'exec_command' deliberately excluded here: it's also the tool used for
            // read-only recon (e.g. `Get-ChildItem` to find the right file before reading
            // it), which is NOT evidence that the deliverable was edited. Evidence:
            // 2026-07-05 audit log, goal "máximo 10 linhas por slide" — 3 recon
            // `Get-ChildItem` calls (listing *.md/*.pptx) ran before the `read`, made
            // writeToolsUsedThisTurn true, and steered this guard into the generic
            // "responda com o que já tem" message instead of "OBRIGATÓRIO use
            // exec_command" — the turn ended describing a plan instead of executing it.
            // Same definition DELIVERY-GUARD already uses a few hundred lines below
            // (wroteFile checks only `tool === 'write'`) — 'edit' kept here too since,
            // unlike exec_command, it can only ever be a mutation, never a listing.
            const writeToolsUsedThisTurn = cycleHistory.some(h => h.tool === 'write' || h.tool === 'edit');
            // Adaptar a mensagem de abort ao intent do usuário:
            // - Análise/review: o read É a ação principal → instruir a apresentar a análise
            // - Escrita/geração: o read é preâmbulo → instruir a usar exec_command
            const isAnalysisAbort = ANALYSIS_INTENT_PATTERN.test(userText);
            const needsWriteNow = lastToolInCycle === 'read' && !writeToolsUsedThisTurn && !isAnalysisAbort;
            const ratioAbortMsg = (lastToolInCycle === 'read' && !writeToolsUsedThisTurn)
                ? isAnalysisAbort
                    ? '[CONTEXTO GRANDE] O arquivo foi lido com sucesso e está no contexto. ' +
                      'Agora forneça a análise/avaliação solicitada com base no conteúdo que você acabou de ler. ' +
                      'Responda com suas observações, sugestões de melhoria e avaliação da estrutura. ' +
                      'NÃO tente ler mais arquivos. NÃO use ferramentas. Responda AGORA com a análise.'
                    : '[CONTEXTO EXCESSIVO] O arquivo fonte foi carregado com sucesso e está disponível. ' +
                      'OBRIGATÓRIO: Use exec_command com um script Python COMPLETO E FUNCIONAL para gerar os arquivos de saída agora. ' +
                      'O script deve ler o arquivo de origem via open() e escrever todos os arquivos de saída necessários. ' +
                      'PROIBIDO: Afirmar que os arquivos foram criados sem ter executado exec_command. ' +
                      'PROIBIDO: Criar scripts placeholder com "pass" ou "# TODO" — escreva o código real. ' +
                      'NÃO leia mais arquivos no contexto. Processe TUDO via exec_command + Python.'
                : '[CONTEXTO EXCESSIVO] O contexto cresceu demais. Use os dados já obtidos para responder agora sem usar mais ferramentas.';
            loopMessages.push({
                role: 'system',
                content: ratioAbortMsg,
            });
            guardsTriggered++;

            // needsWriteNow tells the model "use exec_command AGORA", but post-loop
            // synthesis (below) is text-only and can never execute that instruction —
            // setting dedupAbort here would make the guard's own message a lie the model
            // has no way to act on. Evidence: 2026-07-05 audit log, 4 consecutive turns
            // (goal "máximo 10 linhas por slide") all hit ratio≈2.6-2.7 right after the
            // single `read` needed before editing, aborted before any write/exec_command
            // was attempted, and ended in either a hallucination-block or an honest
            // "vou ler e depois ajustar" that never got a chance to actually happen.
            // Fix: grant ONE extra real step (bounded, same +2 pattern as DELIVERY-GUARD's
            // deliveryStepCap) so the model can act on its own instruction. If context still
            // hasn't produced a write/exec_command after that, abort for real — one-shot via
            // contextGuardWriteExtensionUsed prevents this from looping indefinitely.
            //
            // IMPORTANT: do NOT `continue` here. This guard runs at the TOP of the while
            // loop body, before the LLM call below — `continue` jumps back to `while(...)`,
            // which re-enters the loop and hits this SAME check again immediately (nothing
            // changed: no LLM call happened, no tool ran), consuming the one-shot flag on
            // the very next iteration without ever reaching the LLM call. Evidence:
            // 2026-07-05 21:33 audit log — Step 3 granted the extension, Step 4 logged
            // right after with zero LLM/tool activity in between, hit ratio_limit again
            // (one-shot now used) and aborted for real. Falling through (no continue) lets
            // THIS iteration's LLM call run with the injected instruction, which is the
            // whole point of the extension.
            if (needsWriteNow && !contextGuardWriteExtensionUsed) {
                contextGuardWriteExtensionUsed = true;
                if (maxSteps < stepCount + 2) maxSteps = stepCount + 2;
                log.info(`[${this.ts()}] [SAFETY-GUARD] context_growth: granting one extra step to act on exec_command instruction (maxSteps→${maxSteps})`);
                // No `continue`/`dedupAbort` here — falls through to the LLM call below,
                // in this SAME iteration, so the model can actually act on the instruction.
            } else {
                dedupAbort = true;
                dedupAbortTool = `context_growth:${triggerReason}`;
                // Pula a próxima chamada LLM — evita que o modelo crie artefato stub sob
                // pressão de contexto (que o DELIVERY-GUARD enviaria). Cai na síntese.
                return { action: 'continueLoop', dedupAbort, dedupAbortTool, maxSteps, contextGuardWriteExtensionUsed, guardsTriggered };
            }
        }
        return { action: 'proceed', dedupAbort, dedupAbortTool, maxSteps, contextGuardWriteExtensionUsed, guardsTriggered };
    }

    // ── Core execution loop ────────────────────────────────────────────────────

    private async runWithTools(conversationId: string, userText: string, iteration: number, _userId?: string, channelContext?: ChannelContext, options?: { onStatus?: (event: SemanticStatusEvent) => void }): Promise<string | ProcessedResult> {
        const correlationId = channelContext?.correlationId;
        const turnLog = correlationId ? log.child({ cid: correlationId.slice(0, 8) }) : log;

        // Guard: reject truly concurrent turns for the same user.
        // Also clears stale entries left by unexpected throws (try/finally in run() covers new cases,
        // but this handles any pre-existing stuck state without requiring a server restart).
        if (iteration === 0 && this.activeTurns.has(conversationId)) {
            const startedAt = this.turnStartTimes.get(conversationId) || 0;
            if (!this.turnoAtivoNaoVencido(conversationId)) {
                log.warn(`[${this.ts()}] [AGENT] Stale turn cleared for ${conversationId} (started ${Math.round((Date.now() - startedAt) / 1000)}s ago)`);
                this.activeTurns.get(conversationId)?.abort();
                // removed: this.activeTurns.delete(conversationId);
                // removed: this.turnStartTimes.delete
            } else {
                log.warn(`[${this.ts()}] [AGENT] Concurrent turn rejected for ${conversationId}`);
                // S224: sinal estruturado (concurrentTurnRejected), não só o texto — quem chama
                // (ex: GoalExecutionLoop) precisa distinguir isto de uma resposta real sem
                // recorrer a comparação de string sobre prosa.
                return { text: 'Ainda estou processando sua mensagem anterior. Aguarde um momento.', concurrentTurnRejected: true };
            }
        }

        turnLog.info('turn_start', `Cycle ${iteration + 1}`, { conversationId });

                // status: 'success' | 'error' (execução normal de tool, ver ~linha 1973/2299/2641) |
        // 'deferred' (send_document adiado para pós-validação — FIX E, ~linha 1835; conta como
        // já tratado para o DELIVERY-GUARD, ~linha 2564, mas nunca como um envio confirmado).
        const cycleHistory: Array<{ step: number; tool: string; input: string; status: string }> = [];
        let lastBestContent = '';
        // Achado B (medição de 18/12/2026): o texto que veio na MESMA resposta de uma chamada de ferramenta é narração
        // de antes da ação ("…Adicionarei as 6 novas músicas à playlist:"), nunca conclusão. É fato de forma (havia
        // chamada de ferramenta), não de semântica — a síntese depois da ação decide o que dizer.
        let lastBestContentAntesDaAcao = false;
        let toolFailureCount = 0;
        const usedToolInputs = new Set<string>();
        const usedToolOutputs = new Map<string, string>(); // stores output of first successful call per inputKey
        // Track filenames confirmed absent from workspace so DEDUP can block path-variant retries
        const failedReadFilenames = new Set<string>();
        // Track binary filenames that failed with "cannot read as text" so retries are blocked early
        const binaryReadFilenames = new Set<string>();
        // Track how many times edit was called per file path to prevent append-loop corruption
        const editPathCount = new Map<string, number>();
        // Generic per-tool-type call counter: detects when the agent loops on the same tool
        // regardless of argument variation (which TOOL-DEDUP alone cannot catch).
        const toolTypeCallCount = new Map<string, number>();
        const sameToolTracker = new SameToolLoopTracker();
        const MAX_SAME_TOOL_CALLS = 4;

        // TOOL_GROUP_REGISTRY is defined at module level — use it directly.
        const groupCallCount = new Map<string, number>();
        const MAX_GROUP_CALLS = 6;

        // Consecutive failure tracker: resets on any success so persistent errors
        // (not isolated failures) trigger the abort.
        let consecutiveToolFailures = 0;
        const MAX_CONSECUTIVE_TOOL_FAILURES = 3;

        // getContextChars is defined after loopMessages (below) to avoid TDZ.
        // Diagnostic counters — accumulated across the turn, emitted in TURN-DIAGNOSTICS.
        let guardsTriggered    = 0;
        let totalThinkingChars = 0;  // sum of response.thinking lengths across all steps
        let totalToolCalls     = 0;

        // Sprint 3.5A — Decision Impact Telemetry (shadow mode, no enforcement)
        // Tracks whether hints were injected, eligible, and followed by the LLM.
        // Computed at end-of-turn from cycleHistory + injection flags.
        let memoryFirstInjected          = false;
        let observerFeedbackInjected     = false;
        let toolFailureHintInjected      = false;
        let toolSuccessHintInjected      = false;
        let toolFailureHintFirstStep: number | null  = null;
        let toolSuccessHintFirstStep: number | null  = null;
        let observerFeedbackFirstStep: number | null = null;

        const turnAbort = new AbortController();
        this.activeTurns.set(conversationId, turnAbort);
        this.turnStartTimes.set(conversationId, Date.now());
        const turnSignal = turnAbort.signal;

        const trace = traceManager.startTrace(conversationId, userText, correlationId);
        const fsm = new AgentFSM();
        const move = (event: AgentFSMEvent, meta?: Record<string, unknown>) => {
            // Throws on invalid transition — callers must be in the correct FSM state.
            // The try/catch below (wrapping the rest of runWithTools) handles cleanup.
            const transition = fsm.transition(event, meta);
            log.info(`[${this.ts()}] [AGENT-FSM] ${transition.from} --${event}--> ${transition.to}`);
            traceManager.addStep(trace, 'fsm_transition', transition);
            this.fsmHistoryStore.record(transition, trace.id, conversationId);

            const mapAgentFSMStateToSemanticStatus = (state: AgentFSMState): import('../shared/SemanticStatus').SemanticStatus => {
                switch (state) {
                    case 'IDLE': return 'idle';
                    case 'THINKING': return 'thinking';
                    case 'EXECUTING_TOOL': return 'executing_tool';
                    case 'SYNTHESIZING': return 'synthesizing';
                    case 'DONE': return 'done';
                    case 'ERROR': return 'error';
                    case 'TIMEOUT': return 'timeout';
                    case 'CANCELLED': return 'cancelled';
                }
                const _exhaustiveCheck: never = state;
                return _exhaustiveCheck;
            };

            const statusEvent: SemanticStatusEvent = {
                status: mapAgentFSMStateToSemanticStatus(transition.to),
                tool: meta?.tool as string | undefined
            };
            const currentState = this.activeTurnStates.get(conversationId);
            if (currentState) {
                currentState.semanticStatus = statusEvent;
            }
            if (options?.onStatus) {
                options.onStatus(statusEvent);
            }
        };

        try {
        const setupResult = await this.setupTurn(
            conversationId, userText, channelContext, trace, move, memoryFirstInjected,
        );
        if (setupResult.action === "earlyReturn") return setupResult.result;
        const {
            intentDecision, reflectionHintInjected, toolDefs, chatProfile, loopMessages,
            getContextChars, initialContextChars, capacidadeDeContexto, decisionCtx, executionMode, blockedKeyCount,
        } = setupResult.state;
        let maxSteps = setupResult.state.maxSteps;
        let stepCount = setupResult.state.stepCount;
        let hasUsedNativeTools = setupResult.state.hasUsedNativeTools;
        let consecutiveNonProgressSteps = setupResult.state.consecutiveNonProgressSteps;
        let dedupAbort = setupResult.state.dedupAbort;
        let dedupAbortTool = setupResult.state.dedupAbortTool;
        let contextGuardWriteExtensionUsed = setupResult.state.contextGuardWriteExtensionUsed;
        memoryFirstInjected = setupResult.state.memoryFirstInjected;

        while (stepCount < maxSteps && !dedupAbort) {
            stepCount++;
            log.info(`[${this.ts()}] [COGNITION] Step ${stepCount}...`);

            // Flush observer feedback from previous step (accumulated asynchronously).
            const turnState = this.getTurnState(conversationId);
            if (turnState.pendingObserverFeedback.length > 0) {
                for (const fb of turnState.pendingObserverFeedback) {
                    loopMessages.push({ role: 'system', content: fb });
                }
                if (!observerFeedbackInjected) {
                    observerFeedbackInjected = true;
                    observerFeedbackFirstStep = stepCount;
                }
                turnState.pendingObserverFeedback = [];
            }

            const contextGuardResult = this.checkContextGrowthGuard(
                cycleHistory, userText, stepCount, dedupAbort, dedupAbortTool, maxSteps,
                contextGuardWriteExtensionUsed, guardsTriggered, getContextChars, initialContextChars,
                loopMessages, capacidadeDeContexto,
            );
            dedupAbort = contextGuardResult.dedupAbort;
            dedupAbortTool = contextGuardResult.dedupAbortTool;
            maxSteps = contextGuardResult.maxSteps;
            contextGuardWriteExtensionUsed = contextGuardResult.contextGuardWriteExtensionUsed;
            guardsTriggered = contextGuardResult.guardsTriggered;
            if (contextGuardResult.action === "continueLoop") continue;

            if (toolFailureCount >= 2) {
                loopMessages.push({
                    role: 'system',
                    content: '[CRÍTICO] Múltiplas ferramentas falharam. PARE de tentar ferramentas. Responda AGORA declarando claramente a limitação de dados. Seja honesto e transparente: não invente tendências e não use linguagem vaga. Ofereça uma alternativa útil com base no que já sabemos.'
                });
                if (!toolFailureHintInjected) {
                    toolFailureHintInjected = true;
                    toolFailureHintFirstStep = stepCount;
                }
            }

            // DecisionMemory-guided hint: if a tool has a poor historical success rate
            // AND has already been called multiple times this turn, suggest alternatives.
            // Generic: works for any tool, not just web_search.
            if (stepCount > 1) {
                for (const [toolName, rate] of Object.entries(decisionCtx.toolSuccessRates)) {
                    const callsThisTurn = cycleHistory.filter(h => h.tool === toolName).length;
                    // ADR-059: sem bloco automático a confiança é sempre 'none'; vale o pedido que depende da memória.
                    if (rate < 0.4 && callsThisTurn >= 2 && (decisionCtx.memoryConfidence !== 'none' || decisionCtx.requiresMemoryFirst)) {
                        loopMessages.push({
                            role: 'system',
                            content: `[COGNIÇÃO] "${toolName}" tem taxa de sucesso histórica de ${(rate * 100).toFixed(0)}% e já foi chamado ${callsThisTurn}x neste turno. Considere usar dados de memória ou uma abordagem diferente.`,
                        });
                        if (!toolSuccessHintInjected) {
                            toolSuccessHintInjected = true;
                            toolSuccessHintFirstStep = stepCount;
                        }
                        break; // one hint at a time to avoid noise
                    }
                }
            }

            this.porLeitorDeResultadoNaLista(loopMessages, toolDefs, channelContext);
            move('LLM_REQUEST', { step: stepCount });
            const response = await this.callLLMWithFallback(loopMessages, toolDefs, chatProfile, turnSignal);
            move('LLM_RESPONSE', { step: stepCount, status: response.status });

            if (response.thinking && response.thinking.trim().length > 0) {
                this.getTurnState(conversationId).cognitiveWorkspace.add(stepCount, response.thinking.trim(), 'reasoning');
                totalThinkingChars += response.thinking.trim().length;
            }

            traceManager.addStep(trace, 'decision', {
                thought: parseLLMResponse(response.content || '')?.thought,
                step: stepCount,
                iteration
            });

            if (response.status === 'cancelled') {
                log.info(`[${this.ts()}] [AGENT-FSM] Turn cancelled at step ${stepCount}`);
                move('CANCEL', { step: stepCount });
                traceManager.completeTrace(trace, 'cancelled', 'Operação cancelada.');
                // removed: this.activeTurns.delete(conversationId);
                return { text: 'Operação cancelada.' };
            }

            if (response.status === 'timeout') {
                log.warn(`[${this.ts()}] [FALLBACK] Provider timeout at step ${stepCount}`);
                move('TIMEOUT', { step: stepCount });
                // If tools ran successfully before the timeout, report what was accomplished
                const successfulWrites = cycleHistory.filter(h => h.tool === 'write' && h.status === 'success');
                let timeoutMsg = response.fallbackMessage || 'O modelo demorou mais que o esperado. Tente novamente em alguns instantes.';
                if (successfulWrites.length > 0) {
                    const filePaths = [...new Set(successfulWrites.map(h => {
                        try { return (JSON.parse(h.input) as Record<string, unknown>).path as string; } catch { return null; }
                    }).filter(Boolean))];
                    if (filePaths.length > 0) {
                        timeoutMsg = `O modelo demorou mais que o esperado ao finalizar. O arquivo foi criado parcialmente em: ${filePaths.join(', ')} — você pode pedir para continuar.`;
                    }
                }
                this.getTurnState(conversationId).providerFailure = { status: 'timeout', reason: response.fallbackReason };
                traceManager.completeTrace(trace, 'timeout', timeoutMsg);
                this.persistTrace(trace, stepCount, 'timeout', timeoutMsg, channelContext);
                // removed: this.activeTurns.delete(conversationId);
                return timeoutMsg;
            }

            if (response.status === 'error') {
                log.warn(`[${this.ts()}] [FALLBACK] Provider error at step ${stepCount}: ${response.fallbackReason}`);
                move('FAIL', { step: stepCount, status: response.status });
                this.getTurnState(conversationId).providerFailure = { status: 'error', reason: response.fallbackReason };
                traceManager.completeTrace(trace, 'error', response.fallbackMessage);
                this.persistTrace(trace, stepCount, 'error', response.fallbackMessage || 'Error', channelContext);
                // removed: this.activeTurns.delete(conversationId);
                return response.fallbackMessage || 'Erro ao processar sua mensagem.';
            }

            this.protocolParser.setProviderContext(
                response.attempts?.[0]?.provider || 'unknown',
                response.attempts?.[0]?.model || 'unknown'
            );

            // Detect native tool calls BEFORE strictParse so the parser can skip
            // content-format validation when the model already communicated via toolCalls[].
            // (e.g. kimi-k2.6 puts its reasoning in the thinking field, not JSON protocol)
            const hasNativeToolCalls = (response.toolCalls?.length ?? 0) > 0;

            const structured = this.protocolParser.strictParse(response.content || '', hasNativeToolCalls, response.interrupted);
            const atomicData = parseLLMResponse(response.content || '');
            const finalText = extractFinalText(response, atomicData);

            // Only store deliverable responses as lastBestContent.
            // Protocol violations (planning/protocolViolation) contain raw protocol
            // artifacts that must not be delivered to the user if the loop exits early.
            const isProtocolViolation = structured?.metadata?.protocolViolation === true;
            const isDegenerated = structured?.metadata?.degenerated === true;
            if (finalText.length > 0 && !isProtocolViolation && !isDegenerated) {
                lastBestContent = finalText;
                lastBestContentAntesDaAcao = AgentLoop.respostaVeioComAcao(hasNativeToolCalls, structured?.type, atomicData);
            }

            if (isDegenerated) {
                log.warn(`[${this.ts()}] [DEGENERATION-GUARD] Resposta degenerada descartada (reason=${String(structured?.metadata?.degenerationReason ?? 'unknown')}, len=${response.content?.length ?? 0})`);
            } else {
                loopMessages.push({ role: 'assistant', content: hasNativeToolCalls ? AgentLoop.textoJuntoDaChamada(response.content ?? '', capacidadeDeContexto) : response.content, toolCalls: response.toolCalls });
            }

            const wantsTool = structured?.type === 'tool_call' || (atomicData?.action?.type === 'tool' && atomicData?.action?.name);

            // Track when the model demonstrates native tool capability.
            if (hasNativeToolCalls) {
                hasUsedNativeTools = true;
                consecutiveNonProgressSteps = 0;
            }

            // Protocol violation recovery — only when there are NO native tool calls to execute.
            // Native tool calls must always execute regardless of content format.
            if (structured?.metadata?.protocolViolation && structured?.type === 'planning' && !hasNativeToolCalls) {
                consecutiveNonProgressSteps++;

                // Generic signal 1: model already used native tools and now has a plain-text answer.
                // Applies to any model that uses toolCalls[] natively instead of JSON protocol.
                // Skip when recoveryNeeded=true: content is a timeout fragment, not a real final answer.
                if (hasUsedNativeTools && finalText.length > 30 && !structured?.metadata?.recoveryNeeded) {
                    log.info(`[${this.ts()}] [PROTOCOL-EXIT] Native-tool model → plain-text final answer (step ${stepCount}, len=${finalText.length})`);
                    move('FINAL_READY', { step: stepCount, reason: 'native_tool_final' });
                    traceManager.completeTrace(trace, 'completed', finalText);
                    this.persistTrace(trace, stepCount, 'completed', finalText, channelContext);
                    return { text: finalText };
                }

                // Generic signal 2: model received 2 recovery prompts and still didn't produce JSON.
                // Accept best available content rather than spinning indefinitely.
                if (consecutiveNonProgressSteps >= 2 && lastBestContent.length > 0 && !lastBestContentAntesDaAcao) {
                    log.info(`[${this.ts()}] [PROTOCOL-EXIT] ${consecutiveNonProgressSteps} non-progress steps → using best content (len=${lastBestContent.length})`);
                    move('FINAL_READY', { step: stepCount, reason: 'non_progress_limit' });
                    traceManager.completeTrace(trace, 'completed', lastBestContent);
                    this.persistTrace(trace, stepCount, 'completed', lastBestContent, channelContext);
                    return { text: lastBestContent };
                }
                // Achado B, code-review (18/12/2026): o único texto é a narração de antes da ação. Sem esta saída, as respostas
                // vazias seguintes não trocam a flag e o laço gastava os passos restantes só com o prompt de recuperação. A
                // síntese depois do laço (runSynthesisAndFallbackPhase) já trata esse caso.
                if (consecutiveNonProgressSteps >= 2 && lastBestContentAntesDaAcao) {
                    log.info(`[${this.ts()}] [PROTOCOL-EXIT] ${consecutiveNonProgressSteps} non-progress steps e só há narração de antes da ação → síntese`);
                    break;
                }

                if (consecutiveNonProgressSteps >= 2 && isDegenerated) {
                    const fallbackDegenerado = 'Não consegui gerar uma resposta válida nesta tentativa porque o modelo produziu uma saída corrompida. Pode tentar novamente?';
                    log.warn(`[${this.ts()}] [DEGENERATION-EXIT] ${consecutiveNonProgressSteps} passos sem progresso após saída degenerada — encerrando com aviso limpo`);
                    move('FINAL_READY', { step: stepCount, reason: 'degenerated_output_abort' });
                    traceManager.completeTrace(trace, 'error', fallbackDegenerado);
                    this.persistTrace(trace, stepCount, 'error', fallbackDegenerado, channelContext);
                    return { text: fallbackDegenerado };
                }

                loopMessages.push({
                    role: 'system',
                    content: isDegenerated
                        ? 'Sua resposta anterior ficou corrompida/repetitiva e foi descartada. Responda agora de forma curta, direta e objetiva ao usuário, sem repetir textos anteriores.'
                        : this.protocolParser.getRecoveryPrompt(),
                });
                continue;
            }

            consecutiveNonProgressSteps = 0;

            const isExplicitlyComplete = structured?.isComplete === true;
            const isExplicitlyIncomplete = structured?.isComplete === false;
            const isFinalAnswer = structured?.type === 'final_answer';

            if ((isFinalAnswer || isExplicitlyComplete) && !isExplicitlyIncomplete && !wantsTool && !hasNativeToolCalls) {
                move('FINAL_READY', { step: stepCount, reason: isFinalAnswer ? 'final_answer' : 'is_complete' });
                traceManager.completeTrace(trace, 'completed', finalText);
                this.persistTrace(trace, stepCount, 'completed', finalText, channelContext);
                return { text: await this.commitResponse(finalText, userText, trace, conversationId, turnSignal, toolFailureCount, channelContext) };
            }

            const nativeDispatchResult = await this.runNativeToolCallDispatch(
                response.toolCalls, stepCount, channelContext, conversationId, userText, intentDecision,
                trace, turnSignal, usedToolInputs, usedToolOutputs, blockedKeyCount, failedReadFilenames,
                binaryReadFilenames, editPathCount, toolTypeCallCount, sameToolTracker, groupCallCount, cycleHistory,
                loopMessages, decisionCtx, dedupAbort, dedupAbortTool, maxSteps, totalToolCalls,
                consecutiveToolFailures, guardsTriggered, toolFailureCount,
                MAX_SAME_TOOL_CALLS, MAX_GROUP_CALLS, MAX_CONSECUTIVE_TOOL_FAILURES, move,
            );
            if (nativeDispatchResult.action === "earlyReturn") return nativeDispatchResult.result;
            dedupAbort = nativeDispatchResult.dedupAbort;
            dedupAbortTool = nativeDispatchResult.dedupAbortTool;
            maxSteps = nativeDispatchResult.maxSteps;
            totalToolCalls = nativeDispatchResult.totalToolCalls;
            consecutiveToolFailures = nativeDispatchResult.consecutiveToolFailures;
            guardsTriggered = nativeDispatchResult.guardsTriggered;
            toolFailureCount = nativeDispatchResult.toolFailureCount;
            if (nativeDispatchResult.action === "continueLoop") continue;

            // Protocol-Based Early Exit
            const hasNoToolsRequested = !response.toolCalls?.length && !wantsTool;
            const isStructuredPlanning = structured?.type === 'planning';

            if (hasNoToolsRequested && !isExplicitlyIncomplete && !isStructuredPlanning) {
                if (finalText.length > 0) {
                    log.info(`[${this.ts()}] [PROTOCOL-EXIT] No tools, structured complete — returning content (step ${stepCount}, type=${structured?.type})`);
                    move('FINAL_READY', { step: stepCount, reason: 'no_tools_requested' });
                    traceManager.completeTrace(trace, 'completed', finalText);
                    this.persistTrace(trace, stepCount, 'completed', finalText, channelContext);
                    return await this.commitResponse(finalText, userText, trace, conversationId, turnSignal, toolFailureCount, channelContext);
                }
            }

            const jsonActionResult = await this.runJsonActionDispatch(
                atomicData, stepCount, channelContext, conversationId, userText, intentDecision,
                trace, turnSignal, usedToolInputs, blockedKeyCount, editPathCount, toolTypeCallCount, sameToolTracker,
                groupCallCount, cycleHistory, loopMessages, dedupAbort, dedupAbortTool,
                consecutiveToolFailures, guardsTriggered, totalToolCalls, toolFailureCount,
                MAX_SAME_TOOL_CALLS, MAX_GROUP_CALLS, MAX_CONSECUTIVE_TOOL_FAILURES, move,
            );
            if (jsonActionResult.action === "earlyReturn") return jsonActionResult.result;
            dedupAbort = jsonActionResult.dedupAbort;
            dedupAbortTool = jsonActionResult.dedupAbortTool;
            consecutiveToolFailures = jsonActionResult.consecutiveToolFailures;
            guardsTriggered = jsonActionResult.guardsTriggered;
            totalToolCalls = jsonActionResult.totalToolCalls;
            toolFailureCount = jsonActionResult.toolFailureCount;
            if (jsonActionResult.action === "continueLoop") continue;
            if (jsonActionResult.action === "breakLoop") break;

            if (stepCount >= maxSteps) {
                log.warn(`[${this.ts()}] [STEP-LIMIT] step=${stepCount + 1} action=force_response`);
                break;
            }
        }

        this.logTurnDiagnostics({
            stepCount, executionMode, maxSteps, decisionCtx, getContextChars, initialContextChars,
            toolTypeCallCount, groupCallCount, cycleHistory, maxSameToolCalls: MAX_SAME_TOOL_CALLS,
            totalToolCalls, consecutiveToolFailures, toolFailureCount, totalThinkingChars,
            guardsTriggered, dedupAbortTool, memoryFirstInjected, toolFailureHintInjected,
            toolFailureHintFirstStep, toolSuccessHintInjected, toolSuccessHintFirstStep,
            observerFeedbackInjected, observerFeedbackFirstStep, reflectionHintInjected,
            intentCategory: intentDecision.category,
        });

        const deliveryGuardResult = await this.runDeliveryGuardPhase(
            conversationId, cycleHistory, loopMessages, toolDefs, chatProfile, turnSignal,
            trace, channelContext, usedToolInputs, maxSteps, stepCount, move,
        );
        if (deliveryGuardResult.earlyReturn) return deliveryGuardResult.result;
        stepCount = deliveryGuardResult.stepCount;

        return await this.runSynthesisAndFallbackPhase(
            conversationId, userText, cycleHistory, loopMessages, lastBestContent, dedupAbort,
            dedupAbortTool, chatProfile, turnSignal, trace, channelContext, stepCount, maxSteps,
            toolFailureCount, move, intentDecision.requiresReasoning, lastBestContentAntesDaAcao,
        );

        } catch (fsmError) {
            // Only FSM violations (invalid transitions) reach here — all other errors are handled
            // inside the loop and returned normally. Close the trace so it doesn't leak in the Map.
            if (trace.status === 'running') {
                log.error(`[${this.ts()}] [FSM-ERROR] Invalid FSM state — aborting turn: ${errorMessage(fsmError)}`);
                // Sprint 0.8 (achado L06, Sprint 0.7 Gate A): esta limpeza precisa da mesma
                // proteção do finally logo abaixo — sem o try/catch aqui, uma falha em
                // completeTrace()/persistTrace() (ex: listener SSE do dashboard lançando ao
                // escrever numa conexão já fechada) substitui fsmError pelo erro de limpeza
                // antes mesmo de `throw fsmError` ser alcançado, mascarando a causa real do
                // erro. Comprovado com teste dinâmico real (S83).
                try {
                    traceManager.completeTrace(trace, 'error', 'Erro interno de estado');
                    this.persistTrace(trace, 0, 'error', 'Erro interno de estado', channelContext);
                } catch (cleanupError) {
                    log.warn(`[${this.ts()}] [TRACE-CLEANUP-FAILED] trace=${trace.id} ${errorMessage(cleanupError)}`);
                }
            }
            throw fsmError;
        } finally {
            // Sprint 0.6, Front C: rede de segurança do lifecycle do trace. O catch acima só
            // intercepta EXCEÇÕES (fsmError) — mas vários `return` normais dentro do try (ex:
            // "sessionContext not set", pedido de autorização needs_auth, cancelamentos em
            // fases de delivery/síntese/fallback) não passam por nenhum dos completeTrace(...)
            // já existentes acima, deixando o trace ativo no Map para sempre (achado "Unbounded
            // active trace memory leak" já autodiagnosticado pelo AuditorService). Se o catch já
            // fechou o trace (exceção real), completeTrace() já removeu do Map ativo — o guard
            // getActiveTrace() abaixo simplesmente não dispara de novo (sem dupla finalização).
            // Nunca deixa uma falha de limpeza mascarar a exceção causal original: erro aqui só
            // é logado, nunca relançado.
            try {
                if (traceManager.getActiveTrace(trace.id)) {
                    const closedByCancel = turnSignal.aborted;
                    // 'completed' (não 'error'): por construção, só chegamos aqui quando a
                    // função saiu por um `return` normal sem exceção — o turno produziu uma
                    // resposta válida (ex: pedido de autorização, mensagem de indisponibilidade),
                    // não um erro. Rotular como 'error' seria telemetria falsa. 'cancelled'
                    // quando o turnSignal foi abortado, mesmo critério já usado no único
                    // cancelamento hoje tratado corretamente (linha ~1569 desta função).
                    const status = closedByCancel ? 'cancelled' : 'completed';
                    const note = closedByCancel
                        ? 'Operação cancelada.'
                        : 'Turno concluído (fechado pela rede de segurança do lifecycle — ver Sprint 0.6 Front C).';
                    traceManager.completeTrace(trace, status, note);
                    if (!closedByCancel) {
                        this.persistTrace(trace, 0, status, note, channelContext);
                    }
                }
            } catch (cleanupError) {
                log.warn(`[${this.ts()}] [TRACE-CLEANUP-FAILED] trace=${trace.id} ${errorMessage(cleanupError)}`);
            }
        }
    }
}
