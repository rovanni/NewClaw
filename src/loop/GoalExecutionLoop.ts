/**
 * GoalExecutionLoop — Ciclo iterativo de execução orientada a objetivos.
 *
 * Fluxo por ciclo:
 *   plan → execute → observe → evaluate → (replan | complete | fail)
 *
 * Estratégia de execução de steps:
 *   - Steps com toolName explícito: executa a tool diretamente via ToolRegistry
 *   - Steps sem toolName: chama AgentLoop com prompt focado no step
 *
 * Bounded autonomy:
 *   - maxCycles: máximo de ciclos totais
 *   - retryBudget: por plano; só a repetição de uma etapa gasta (handlePartialOutcome)
 *   - replanBudget: por goal
 *   - Sem relógio (ADR-027): o objetivo só para por travamento (ciclos sem avanço, replanejamentos esgotados, silêncio do
 *     modelo, comando sem sinal), pelo usuário ("Parar" / /cancelar) ou ao concluir. O TTL do GoalStore.expireStale() vale
 *     só para goal PARADO à espera — nunca para o que está executando (estaExecutando).
 *   - Nenhum ciclo roda sem trigger explícito (user message ou auth callback)
 */

import { executarAguardandoComandos, executarNoPasso } from '../shared/turnCancellation';
import { intervaloDoRelatoMs, avaliarRelatoDeProgresso } from './relatoDeProgresso';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { createLogger } from '../shared/AppLogger';
import { argumentoComMarca, argumentosParaMostrar, linhaDaChamada, semSigilosos } from '../shared/argumentosDaChamada';
import { gravarEfeito } from '../shared/evaluatorFlightRecorder';
import { comecoEFim, limiteComum, mensagemNoLimite } from '../shared/orcamentoDeTexto';
import type { DecisaoDeConclusao } from '../validation/tipos/demaisTipos';
import { obterMotor } from '../validation/motorPadrao';
import { DECISION_PROMPT_MAX_CHARS } from '../core/providerTypes';
import { AgentLoop } from './AgentLoop';
import { traceManager } from '../core/ExecutionTrace';
import { buildLanguageDirective } from '../core/agentControllerSetup';
import { REGRA_DA_RESPOSTA_FALADA } from './agentPrompts';
import { GoalStore } from './GoalStore';
import { GoalPlanner } from './GoalPlanner';
import { GoalEvaluator } from './GoalEvaluator';
import { RiskAnalyzer } from './RiskAnalyzer';
import { CapabilityRegistry } from '../core/CapabilityRegistry';
import { ProactiveRecovery, ToolExecutorLike } from './ProactiveRecovery';
import { ToolRegistry, producesUserReadableText, TERMINAL_DELIVERY_TOOLS } from '../core/ToolRegistry';
import { etapaDaVez, etapaDeEntrega } from '../shared/etapaDaVez';
import { ReflectionMemory } from '../memory/ReflectionMemory';
import { CaseMemory } from '../memory/CaseMemory';
import { OperationalKnowledge, currentPlatform } from '../memory/OperationalKnowledge';
import type { SkillLearner } from './SkillLearner';
import { MIN_ACOES_BEM_SUCEDIDAS, coletarSegredos, mascarar, modoDeAprendizado, montarTrajetoria } from './aprendizadoDeSkills';
import { permissionRegistry } from '../core/PermissionRegistry';
import { WorkflowEngine } from './WorkflowEngine';
import type { AcaoAprovada } from './WorkflowTypes';
import { AuthorizationManager } from './AuthorizationManager';
import { MemoryManager } from '../memory/MemoryManager';
import { MultiLayerRetriever } from '../memory/MultiLayerRetriever';
import { ProviderFactory, LLMMessage } from '../core/ProviderFactory';
import { Goal, PlanStep, GoalAttempt, GoalBlocker, GoalResult, GoalProgressUpdate, CycleResult, StepCognitiveContext, StepEvaluation, createEmptyStepCognitiveContext, SuccessCriterion, GoalProgressModel, ProgressComponent, AttemptOutcome } from './GoalTypes';
import { StepSemanticValidator, StepExecutionFacts } from './StepSemanticValidator';
import { GracefulDeliveryOrchestrator } from './GracefulDeliveryOrchestrator';
import { StrategyDiversityGuard, tentativaMudouOAmbiente } from '../shared/StrategyDiversityGuard';
import { resolvePath, commandExists } from '../utils/crossPlatform';
import { ensureDeliverySuccessCriteria, ensureResponseContractCriterion, AUTO_DELIVERY_CRITERION_IDS, trackPromisedDeliveryTools, detectAbandonedDeliveryTools, ensureDeliveryNotAbandonedCriterion, findResponseContractGap } from './planning/ensureDeliverySuccessCriteria';
import type { IntentCategory, ReferenciaDoResultado, SubToolExecution } from '../shared/domainTypes';
import { lerArquivoDeTexto } from '../shared/arquivoDeTexto';
import { guardarResultado, resultadoGuardado, resultadoVencido, TAMANHO_MINIMO_PARA_GUARDAR, type ResultadoGuardado } from '../memory/ResultadosDeFerramenta';
import { mascararSegredos, ocultarCredenciais } from '../shared/segredos';
import { computeToolInputKey } from '../shared/computeToolInputKey';
import { mudaArquivos, podeMudarOAmbiente } from '../tools/exec_command';
import { resolveInstallCommand } from './planning/resolveInstallCommand';
import { arquivosRecebidos, inferExpectedExtensions, isExpectedDeliverableFile } from './planning/inferExpectedExtensions';
import { MIN_DELIVERABLE_SIZE, resolveArtifactPathFromEvidence } from './planning/artifactContract';
import { GOAL_LIMITS } from './GoalLimits';
import { AcaoJaExecutada, avisoDoTrecho, comFimDoComando, fimDoComando, ChannelContext, ContextAwareTool, GroundingBlock, ProviderFailure } from './agentLoopTypes';
import type { EvidenceItem } from './ObserverValidator';
import type { SessionManager } from '../session/SessionManager';
import { parseSessionKey } from '../session/SessionKeyFactory';
import { errorMessage } from '../shared/errors';
import { agoraParaOPlanejador, horaLocalComFuso } from '../shared/horaLocal';

const log = createLogger('GoalExecutionLoop');

// Fallback quando nenhum critério "de conteúdo" (não auto-delivery) foi satisfeito — usado em
// validateGoalCompletion() E checado em buildResult() (mesma constante, não duplicar o literal)
// para preferir a saída real da última tool bem-sucedida quando disponível. Evidência real
// (05/07/2026, goal_1783273986121_ptyfp e goal_1783274167642_xqep6): usuário recebeu
// literalmente esta frase genérica como resposta a dois pedidos diferentes (análise de cripto
// com áudio, previsão do tempo com áudio) — nenhuma informação sobre o que foi de fato
// entregue, mesmo a tool (send_audio) já tendo retornado uma mensagem legível
// ("🔊 Áudio enviado com sucesso!").
const GENERIC_CRITERIA_SUMMARY = 'Todos os critérios do checklist foram satisfeitos.';

/** Ferramentas cujo resultado é o recibo de uma gravação, não um dado que o usuário pediu. */
const FERRAMENTAS_DE_REGISTRO: readonly string[] = ['write', 'edit', 'memory_write'];

// ── Limites de output de um GoalAttempt ──────────────────────────────────────
// Um attempt guarda output com DOIS propósitos distintos, e conflatá-los num único limite
// destrói um deles:
//
//  • EVIDÊNCIA — rastro de uma tool (exec_command, read, write): o planner e o validador leem
//    isso para raciocinar sobre o que aconteceu. Um excerto basta, e manter curto é o que
//    impede o registro do goal (e o prompt de validação) de crescer sem limite.
//
//  • ENTREGÁVEL — a resposta em prosa do AgentLoop (`toolName === 'agentloop'`): quando o goal
//    não produz arquivo, esse texto É a resposta ao usuário. Truncá-lo destrói o entregável
//    antes que qualquer camada abaixo tenha chance de entregá-lo.
//
// Evidência real (02/08/2026, goal_1785694336666_u96ic e goal_1785695904700_lt1jt): pergunta
// "Explique melhor scaffolding (andaime pedagógico)?" — o AgentLoop produziu a explicação, mas
// ela foi cortada em 300 chars ao virar attempt (`[VALIDATION-INPUT] attempts_chars=313` =
// "- agentloop: " + 300). A mesma pergunta pela rota direta (15:43, sem goal) devolveu 2448
// chars íntegros. O usuário reperguntou duas vezes em 32 minutos.
const ATTEMPT_OUTPUT_EVIDENCE_LIMIT = 300;
const ATTEMPT_OUTPUT_DELIVERABLE_LIMIT = 8000;
/** Orçamento (caracteres) dos resultados de ferramentas que o juiz de conclusão recebe: deixa folga para o resto do prompt (teto do motor: 60 mil). */
const ORCAMENTO_RESULTADOS_PARA_O_JUIZ = 30_000;
/** Um arquivo alterado até este tanto antes do objetivo ainda conta como feito por ele: o relógio do disco arredonda. */
const TOLERANCIA_DO_RELOGIO_DO_DISCO_MS = 2_000;
/** Orçamento (caracteres) do que outras etapas obtiveram, para o juiz de uma etapa que respondeu sem chamar nada. */
const ORCAMENTO_OBTIDO_ANTES = 6_000;
/** Orçamento (caracteres) do conteúdo dos artefatos em disco que o juiz de conclusão recebe, divididos entre eles. */
const ORCAMENTO_ARTEFATOS_PARA_O_JUIZ = 16_000;

/**
 * `ADR-011`: teto do erro de ferramenta guardado em `GoalAttempt.subToolFailures`. Erro de tool é
 * uma linha na esmagadora maioria dos casos, mas `api_request` embute o corpo inteiro da resposta
 * HTTP (`HTTP Error ${status}: ${data}`) — sem teto, um 500 com página de erro grande entraria no
 * goal persistido. Generoso o bastante para não cortar mensagem real de diagnóstico.
 */
const SUB_TOOL_ERROR_LIMIT = 500;

/**
 * Limite de armazenamento do output de um attempt, conforme o papel que ele cumpre.
 * Fonte única — usada nos dois pontos que gravam `GoalAttempt.output`, para que a regra não
 * volte a divergir entre eles.
 */
/** S529: o `text` de um send_audio que é só a referência à saída de uma etapa (`{{step_N.output}}`). */
const REFERENCIA_A_ETAPA = /^\{\{(step_\d+)\.output\}\}$/;

function attemptOutputLimit(toolName: string | undefined): number {
    // `send_audio` devolve o texto entregue (FERRAMENTAS_DE_ENTREGA §4): é entregável, não evidência. Com o corte de 300,
    // o texto final de um objetivo respondido em áudio saía "…Agora, a playlist" (VPS, 16/12/2026, S529).
    const nome = toolName ?? 'agentloop';
    return nome === 'agentloop' || nome === 'send_audio'
        ? ATTEMPT_OUTPUT_DELIVERABLE_LIMIT
        : ATTEMPT_OUTPUT_EVIDENCE_LIMIT;
}

/**
 * Quanto da saída de UMA tentativa o registro do goal guarda. A ação aprovada numa etapa do agente (ADR-005 §8) guarda o
 * mesmo que uma etapa do agente: é o resultado que a etapa vai ler ao rodar de novo, quando não há cópia no banco (ADR-061). Fonte única também para "o trecho guardado foi cortado?".
 */
function limiteGuardado(a: Pick<GoalAttempt, 'toolName' | 'acaoAprovada'>): number {
    return a.acaoAprovada ? ATTEMPT_OUTPUT_DELIVERABLE_LIMIT : attemptOutputLimit(a.toolName);
}

export type ProgressCallback = (update: GoalProgressUpdate) => Promise<void>;

/**
 * Estado cognitivo/de progresso de UMA execução de goal — criado localmente em `runLoop()`
 * (ponto de entrada compartilhado por `executeGoal`/`resumeGoal`) e propagado explicitamente
 * pela cadeia de chamadas, nunca guardado em campo de instância. Antes (Sprint 0.6, Front A),
 * `cognitiveContext`/`progressModel` eram campos `private` da classe — como `GoalExecutionLoop`
 * é singleton por processo, dois goals de sessões diferentes podiam ler/escrever o mesmo objeto
 * (concorrência real via `await`, ou vazamento sequencial garantido via `resumeGoal()`, que nunca
 * resetava os campos). Local a cada chamada elimina o compartilhamento por construção — não é
 * mais possível vazar entre goals, com ou sem reset disciplinado.
 */
interface GoalExecutionState {
    cognitiveContext: StepCognitiveContext;
    progressModel: GoalProgressModel | null;
    /** O canal desta execução — para a entrega dos artefatos prontos numa saída por falha (política O8 revista). */
    canal?: ChannelContext;
    /**
     * Campanha 09/10/2026: a saída COMPLETA de cada passo desta execução, por `${planGeneration}:${stepId}`. O
     * registro do goal guarda só um trecho (ATTEMPT_OUTPUT_EVIDENCE_LIMIT) para não crescer sem limite; quem
     * precisa do resultado inteiro de um passo anterior (a etapa do agente que consolida, o juiz) lê daqui, por
     * `resultadoDaTentativa`. Vive só durante a execução — depois de uma pausa ou reinício, vale o guardado no banco (ADR-061).
     */
    saidasCompletas?: Map<string, string>;
}

/** Chave de `GoalExecutionState.saidasCompletas`. */
function chaveDaSaida(planGeneration: number | undefined, stepId: string): string {
    return `${planGeneration ?? 0}:${stepId}`;
}

/**
 * ARCH-020 (S24): retorno compartilhado pelos 6 handlers de `cycleResult.outcome` extraídos do
 * switch de `runLoopInternal()`. `earlyReturn: true` replica um `return` que existia dentro do
 * case original; `earlyReturn: false` replica um `break` — `runLoopInternal()` retoma o loop com
 * os 3 valores devolvidos (todo handler devolve os 3, mesmo quando não muda `totalReplans`/
 * `priorFeedback`, para manter o unwrap no chamador uniforme entre os 6 handlers).
 */
type StepOutcomeHandled =
    | { earlyReturn: true; result: GoalResult }
    | { earlyReturn: false; goal: Goal; totalReplans: number; priorFeedback: string | undefined };

/**
 * ARCH-020 (S24, Incremento 2): retorno da fase de validação de conclusão de goal, extraída do
 * bloco `if (readyToValidate) {...}` de `runLoopInternal()`. `continueLoop` replica um
 * `continue` do bloco original; `earlyReturn` replica um `return`. Nenhum caminho dentro desse
 * bloco cai no switch de outcome — por isso não existe uma 3ª variante "proceed".
 */
type ValidationPhaseResult =
    | { action: 'earlyReturn'; result: GoalResult }
    | { action: 'continueLoop'; goal: Goal; totalReplans: number; priorFeedback: string | undefined };

/**
 * ARCH-020 (S24, Incremento 2): retorno da fase de execução do step pendente, extraída do
 * bloco `else` de `runLoopInternal()` (dispatch de `executeStep()` + validação semântica).
 * `proceedToSwitch` entrega o `cycleResult` já ajustado pela validação semântica (que pode
 * fazer downgrade para 'partial' ou escalar para 'blocked') para o switch de outcome, que
 * continua inline em `runLoopInternal()` — ver os 6 handlers `handle*Outcome` (Incremento 1).
 */
type StepExecutionPhaseResult =
    | { action: 'earlyReturn'; result: GoalResult }
    | { action: 'proceedToSwitch'; goal: Goal; cycleResult: CycleResult };

/**
 * Issue 057 (G3) — caminhos gravados com SUCESSO (write/edit) num trace de sub-turno. Pareia cada tool_result com a
 * tool_call imediatamente anterior, e só se for da mesma ferramenta (pareamento estrito de
 * AgentLoop.evidencesFromTrace — reaproveitar args de uma chamada não adjacente descreveria outro fato).
 */
export function writesFromTrace(steps: Array<{ type: string; data?: Record<string, any> }>): string[] {
    const out: string[] = [];
    for (let i = 0; i < steps.length; i++) {
        const r = steps[i];
        if (r.type !== 'tool_result' || r.data?.success !== true) continue;
        const tool = String(r.data?.tool ?? '');
        if (tool !== 'write' && tool !== 'edit') continue;
        let call: { type: string; data?: Record<string, any> } | undefined;
        for (let j = i - 1; j >= 0; j--) { if (steps[j].type === 'tool_call') { call = steps[j]; break; } }
        if (!call || call.data?.tool !== tool) continue;
        const input = (call.data?.input ?? {}) as Record<string, unknown>;
        const p = input.path ?? input.file_path;
        if (typeof p === 'string' && p.trim()) out.push(p.trim());
    }
    return out;
}

/**
 * Extrai a sequência cronológica das subchamadas de ferramenta de um trace de sub-turno
 * `agentloop`, pareando cada `tool_call` com seu `tool_result` via fila FIFO por ferramenta.
 * Chamadas sem `tool_result` correspondente permanecem `status: 'incomplete'`.
 */
export function subToolHistoryFromTrace(
    steps: Array<{ type: string; data?: Record<string, any> }>,
): SubToolExecution[] {
    const out: SubToolExecution[] = [];
    const pendingByTool = new Map<string, SubToolExecution[]>();
    const mudariam = new Set<SubToolExecution>();
    let seq = 0;

    for (const s of steps) {
        if (s.type === 'tool_call') {
            const tool = String(s.data?.tool ?? '').trim();
            if (!tool) continue;
            seq++;
            const entry: SubToolExecution = {
                seq,
                tool,
                inputKey: computeToolInputKey(tool, s.data?.input ?? {}),
                status: 'incomplete',
            };
            out.push(entry);
            if (podeMudarOAmbiente(tool, s.data?.input ?? {})) mudariam.add(entry);
            const queue = pendingByTool.get(tool) ?? [];
            queue.push(entry);
            pendingByTool.set(tool, queue);
            continue;
        }
        if (s.type === 'tool_result') {
            const tool = String(s.data?.tool ?? '').trim();
            if (!tool) continue;
            const queue = pendingByTool.get(tool);
            const entry = queue?.shift();
            if (!entry) continue;
            entry.status = s.data?.success === true ? 'ok' : 'error';
            if (entry.status === 'ok' && mudariam.has(entry)) entry.podeTerMudadoOAmbiente = true;
            const raw = s.data?.error;
            if (typeof raw === 'string' && raw.trim()) {
                entry.error = raw.slice(0, SUB_TOOL_ERROR_LIMIT);
            }
            if (s.data?.argumentosRecusados === true) {
                entry.argumentosRecusados = true;
            }
            if (s.data?.resultado) entry.resultado = s.data.resultado as ReferenciaDoResultado;
            else if (entry.status === 'ok' && typeof s.data?.output === 'string' && s.data.output) {
                const { texto } = ocultarCredenciais(mascararSegredos(s.data.output));
                entry.saida = texto.length > TAMANHO_MINIMO_PARA_GUARDAR
                    ? `${texto.slice(0, TAMANHO_MINIMO_PARA_GUARDAR)}… [só o começo: ${texto.length} caracteres ao todo, o resto não ficou guardado]`
                    : texto;
            }
            if (typeof s.data?.exitCode === 'number') entry.exitCode = s.data.exitCode;
        }
    }

    return out;
}

/** ADR-028 — o que as ferramentas de um sub-turno mudaram (`alteracao` gravada no tool_result do trace pelo AgentLoop). */
export function alteracoesFromTrace(steps: Array<{ type: string; data?: Record<string, any> }>): string[] {
    return steps
        .filter(s => s.type === 'tool_result' && s.data?.success === true && typeof s.data?.alteracao === 'string')
        .map(s => s.data!.alteracao as string);
}

/** O que um passo fez, para o recibo do objetivo (ADR-028). */
type FeitoNoPasso = Pick<GoalAttempt, 'alteracoes' | 'execucoes'>;

/** ADR-028 — o que rodou num sub-turno e pode ter mudado algo (`ToolResult.execucao` no rastro), tenha dado certo ou não. */
export function execucoesFromTrace(steps: Array<{ type: string; data?: Record<string, any> }>): string[] {
    return steps.filter(s => s.type === 'tool_result' && typeof s.data?.execucao === 'string').map(s => s.data!.execucao as string);
}

/**
 * O que este objetivo usou e não pode passar a outra conversa, inclusive nas ações de dentro das etapas do agente. O rastro
 * delas some quando o processo reinicia; a chave de cada chamada, com a marca do que foi digitado, fica gravada na tentativa.
 */
function segredosDoObjetivo(goal: Goal): string[] {
    const argumentos = goal.attempts.flatMap((t): unknown[] => {
        const passos = t.traceId ? traceManager.getTrace(t.traceId)?.steps : undefined;
        return [t.args, ...(t.subToolHistory ?? []).map(c => c.inputKey), ...(passos ?? []).filter(p => p.type === 'tool_call').map(p => p.data?.input)];
    });
    return coletarSegredos({ textos: [goal.userIntent, goal.objective], argumentos, env: process.env });
}

export class GoalExecutionLoop {
    private readonly evaluator: GoalEvaluator;
    private readonly riskAnalyzer: RiskAnalyzer;
    private readonly semanticValidator: StepSemanticValidator;
    private readonly gracefulDelivery = new GracefulDeliveryOrchestrator();
    private readonly capRegistry = CapabilityRegistry.getInstance();
    private readonly proactiveRecovery = new ProactiveRecovery();

    /** SessionManager opcional — usado para telemetria de compressão concorrente e artefatos. */
    private sessionManager: SessionManager | null = null;

    /** Injeta SessionManager após construção para evitar dependência circular. */
    setSessionManager(sm: SessionManager): void {
        this.sessionManager = sm;
    }

    /**
     * WorkflowEngine para o gate de ação perigosa do caminho de goal (ADR-005). Sem ele, um step
     * barrado não teria transação para o usuário aprovar — foi exatamente esse o defeito que
     * levou à remoção do pre-flight antigo (ver executeStep).
     */
    private workflowEngine: WorkflowEngine | null = null;
    private readonly authManager = new AuthorizationManager();

    setWorkflowEngine(engine: WorkflowEngine): void {
        this.workflowEngine = engine;
    }

    constructor(
        private readonly agentLoop: AgentLoop,
        private readonly goalStore: GoalStore,
        private readonly planner: GoalPlanner,
        private readonly reflectionMemory: ReflectionMemory,
        private readonly toolRegistry: typeof ToolRegistry,
        private readonly providerFactory: ProviderFactory,
        private readonly memory: MemoryManager,
        private readonly caseMemory: CaseMemory,
        /** M2 (RFC-001) — opcional: sem ela, captura simplesmente não acontece (fail-open). */
        private readonly operationalKnowledge?: OperationalKnowledge,
    ) {
        // RFC-003 Sprint C — Research: evaluator recebe operationalKnowledge para consultar
        // getTacticalCommand() (Sprint A) na classificação missing_tool, quando KNOWN_DEPS não
        // tem entrada — mesmo padrão de injeção opcional/fail-open já usado nesta classe.
        this.evaluator = new GoalEvaluator(operationalKnowledge);
        this.riskAnalyzer = new RiskAnalyzer(providerFactory, toolRegistry, reflectionMemory);
        this.semanticValidator = new StepSemanticValidator(providerFactory);
    }

    /**
     * ADR-017 — aprendizado de skills com o que funcionou. Opcional (fail-open, como operationalKnowledge): sem ele, nada é aprendido.
     * `avisar` entrega o aviso "aprendi algo novo" no mesmo canal/conversa do pedido.
     */
    private aprendizado?: { skillLearner: SkillLearner; avisar: (sessionKey: string, texto: string) => Promise<void>; diretivaDeIdioma?: string };

    setAprendizadoDeSkills(aprendizado: { skillLearner: SkillLearner; avisar: (sessionKey: string, texto: string) => Promise<void>; diretivaDeIdioma?: string }): void {
        this.aprendizado = aprendizado;
    }

    /** Entrega uma mensagem ao usuário no canal/conversa do pedido (ligado pelo AgentController ao MessageBus). */
    private avisarUsuario?: (sessionKey: string, texto: string, tipo?: 'progresso' | 'entrega') => Promise<void>;
    /** `tipo`: 'progresso' (padrão) é relato do trabalho em andamento; 'entrega' é mensagem de verdade (ADR-057: o lembrete). */
    setAvisoAoUsuario(avisar: (sessionKey: string, texto: string, tipo?: 'progresso' | 'entrega') => Promise<void>): void {
        this.avisarUsuario = avisar;
    }

    /**
     * ADR-057 (D4-b): o lembrete único de cada goal parado à espera do usuário. Em processo: um reinício perde o lembrete,
     * nunca a espera (a pergunta fica gravada no goal).
     */
    private readonly lembretesDaPergunta = new Map<string, ReturnType<typeof setTimeout>>();

    /**
     * Reenvia a MESMA pergunta (escrita pelo juiz, no idioma do usuário — nenhum texto fixo do sistema) uma vez, na metade da
     * janela de espera. A janela é a do goal parado (`LIMITE_DO_OBJETIVO_MIN`), que `runLoop` renova ao sair do laço; vencida,
     * o `expireStale` que já existe encerra o goal.
     */
    private agendarLembreteDaPergunta(goalId: string, pergunta: string): void {
        this.cancelarLembreteDaPergunta(goalId);
        if (!this.avisarUsuario) return;
        const timer = setTimeout(() => {
            this.lembretesDaPergunta.delete(goalId);
            const atual = this.goalStore.getById(goalId);
            if (!atual || atual.status !== 'blocked' || atual.perguntaPendente !== pergunta) return;
            log.info(`[FALTA-DO-USUARIO] goal=${goalId} lembrete único da pergunta enviado`);
            // Entrega, não relato: nenhum trabalho está rodando, e a pergunta precisa chegar como mensagem e entrar no histórico.
            this.avisarUsuario?.(atual.sessionKey, pergunta, 'entrega').catch(() => { /* lembrete nunca derruba nada */ });
        }, GOAL_LIMITS.MAX_GOAL_TTL_MS / 2);
        timer.unref?.();
        this.lembretesDaPergunta.set(goalId, timer);
    }

    private cancelarLembreteDaPergunta(goalId: string): void {
        const timer = this.lembretesDaPergunta.get(goalId);
        if (timer) clearTimeout(timer);
        this.lembretesDaPergunta.delete(goalId);
    }

    /** ADR-057, D8: o fim da espera de cada goal parado. Em processo: um reinício perde o aviso, nunca a retomada. */
    private readonly fimDaEspera = new Map<string, ReturnType<typeof setTimeout>>();

    /** O goal parou: a janela de espera conta a partir de agora e, quando ela acabar, a pessoa é avisada uma vez. */
    private abrirEspera(goalId: string): void {
        this.goalStore.update(goalId, { expiresAt: Date.now() + GOAL_LIMITS.MAX_GOAL_TTL_MS });
        this.agendarFimDaEspera(goalId);
    }

    private agendarFimDaEspera(goalId: string): void {
        this.cancelarFimDaEspera(goalId);
        const goal = this.goalStore.getById(goalId);
        if (!this.avisarUsuario || !goal || !(goal.pendingTxnId || goal.perguntaPendente)) return;
        // Acima do teto do setTimeout ele dispararia na hora: chega antes do fim, e `encerrarEspera` agenda o que falta.
        const timer = setTimeout(() => this.encerrarEspera(goalId), Math.min(Math.max(goal.expiresAt - Date.now(), 0) + 1000, 2 ** 31 - 1));
        timer.unref?.();
        this.fimDaEspera.set(goalId, timer);
    }

    private cancelarFimDaEspera(goalId: string): void {
        clearTimeout(this.fimDaEspera.get(goalId));
        this.fimDaEspera.delete(goalId);
    }

    /**
     * A janela acabou: encerra este goal (se uma mensagem já não o fez) e avisa que ele pode continuar. Cancelado, substituído,
     * já retomado ou com a ação aprovada rodando: nada a dizer.
     */
    private encerrarEspera(goalId: string): void {
        this.fimDaEspera.delete(goalId);
        try {
            this.goalStore.expireStale(id => id !== goalId || this.estaExecutando(id));
            const goal = this.goalStore.getById(goalId);
            if (goal?.status === 'blocked' && goal.expiresAt > Date.now()) return this.agendarFimDaEspera(goalId);
            if (goal?.status !== 'abandoned' || !goal.parada || goal.parada.retomadoEm) return;
            const pedido = goal.userIntent.replace(/\s+/g, ' ').trim();
            const texto = `⏸️ Parei de esperar ${goal.perguntaPendente ? 'a sua resposta' : 'a sua aprovação, e o pedido que eu tinha feito não vale mais'}.\n` +
                `Tarefa: «${pedido.length > 160 ? `${pedido.slice(0, 160)}…` : pedido}»\n` +
                'O que já foi feito está guardado. Para seguir de onde parou, é só me pedir para continuar.';
            log.info(`[ESPERA-ENCERRADA] goal=${goalId} venceu à espera — aviso enviado`);
            this.avisarUsuario?.(goal.sessionKey, texto, 'entrega').catch(() => { /* aviso nunca derruba nada */ });
        } catch (e) {
            log.warn(`[ESPERA-ENCERRADA] goal=${goalId}: ${errorMessage(e)}`);
        }
    }

    /**
     * ADR-057, emenda (D5): a pessoa pediu para continuar um goal que parou à espera de aprovação. O laço segue com o plano
     * gravado, sem planejador: etapa concluída não roda de novo, e a que falta faz um pedido de aprovação novo.
     */
    async continuarDoPlano(goal: Goal, channelContext: ChannelContext, onProgress?: ProgressCallback): Promise<GoalResult> {
        const pergunta = this.perguntaAntesDeContinuar(goal);
        if (pergunta) return this.esperarResposta(goal, pergunta);
        this.goalStore.update(goal.id, { status: 'executing' });
        return this.runLoop(this.goalStore.getById(goal.id)!, channelContext, onProgress, 0, 0);
    }

    /** O goal reaberto fica à espera desta resposta, que chega pelo caminho de sempre (`retomarComResposta`). */
    esperarResposta(goal: Goal, pergunta: string): GoalResult {
        this.goalStore.update(goal.id, { perguntaPendente: pergunta });
        this.agendarLembreteDaPergunta(goal.id, pergunta);
        this.abrirEspera(goal.id);
        return this.buildResult(this.goalStore.getById(goal.id)!, false, 0, 0, pergunta);
    }

    /** O que o plano gravado não tem como resolver sozinho antes de seguir; `undefined` = pode seguir. */
    private perguntaAntesDeContinuar(goal: Goal): string | undefined {
        const semValor = GoalExecutionLoop.etapasSemOValor(goal);
        if (semValor.length > 0) {
            return `Para continuar, preciso de novo do valor a digitar em: ${semValor.map(s => `«${s.description}»`).join(', ')}. ` +
                'Ele saiu do plano quando a espera acabou. Qual é?';
        }
        // Um passo de ferramenta não tem quem confira antes de repetir. Quando ele vai pedir aprovação, o pedido diz o que houve.
        const [passo] = this.getPendingSteps(goal.currentPlan);
        const acao = passo?.toolName ? GoalExecutionLoop.acaoSemResultado(goal, passo) : undefined;
        // ADR-005 §13: a pergunta ao portão é feita com os mesmos argumentos resolvidos que o passo vai usar.
        return passo && acao && !ToolRegistry.requiresAuthorization(passo.toolName!, this.resolveStepRefs(passo.toolArgs ?? {}, goal))
            ? `Sobre «${passo.description}»: ${acao.error}. Faço de novo ou sigo sem repetir?` : undefined;
    }

    /** As etapas por fazer cujo valor sigiloso saiu do plano quando o goal se encerrou (S564). */
    private static etapasSemOValor(goal: Goal): PlanStep[] {
        return goal.currentPlan.filter(s => s.status === 'pending' && s.toolName
            && argumentoComMarca(s.toolArgs ?? {}, ToolRegistry.get(s.toolName)?.argumentosSigilosos));
    }

    /**
     * A ação aprovada que começou e não teve resultado, enquanto a mesma ação não for executada com sucesso depois. Vale para o
     * objetivo inteiro: um replano ou outra etapa pode pedi-la de novo, até escrita de outro jeito. Com `step`, só a que é dele:
     * foi pedida nele ou é a mesma chamada.
     */
    private static acaoSemResultado(goal: Goal, step?: PlanStep): GoalAttempt | undefined {
        const chave = (a: GoalAttempt): string => computeToolInputKey(a.toolName, a.args ?? {});
        const doPasso = step?.toolName ? computeToolInputKey(step.toolName, step.toolArgs ?? {}) : undefined;
        return goal.attempts.findLast((a, i) => a.semResultado
            && (!step || (a.planStepId === step.id && (a.planGeneration ?? 0) === (goal.planGeneration ?? 0)) || chave(a) === doPasso)
            && !goal.attempts.slice(i + 1).some(d => d.result === 'success' && chave(d) === chave(a)));
    }

    /**
     * O que a pessoa precisa saber antes de aprovar: uma ação deste objetivo já começou uma vez e pode ter acontecido. Vale para o
     * pedido do passo de ferramenta e para o que o agente faz dentro da etapa dele. Se o pedido é outro, diz qual foi a ação.
     */
    private static avisoAntesDeAprovar(goal: Goal, pedido?: { tool: string; params: Record<string, unknown> }): string {
        const acao = GoalExecutionLoop.acaoSemResultado(goal);
        if (!acao) return '';
        const mesma = !!pedido && computeToolInputKey(acao.toolName, acao.args ?? {}) === computeToolInputKey(pedido.tool, pedido.params);
        // É parte do pedido: como nele, a credencial não aparece (ADR-005 §13).
        const qual = mesma ? '' : `antes deste pedido, nesta mesma tarefa, houve outra ação (${linhaDaChamada(acao.toolName, acao.args)}): `;
        return `⚠️ Atenção: ${qual}${acao.error}. Confira antes de aprovar${mesma ? ' de novo' : ''}.\n\n`;
    }

    /** ADR-057, emenda: por quanto tempo o goal ficou parado. O estado das coisas pode ter mudado; quem decide o que conferir é o agente. */
    private static fatoDaParada(goal: Goal): string {
        if (!goal.parada?.retomadoEm) return '';
        return `Este objetivo ficou parado, à espera do usuário, de ${horaLocalComFuso(new Date(goal.parada.desde))} até ${horaLocalComFuso(new Date(goal.parada.retomadoEm))}. ` +
            'O que foi obtido antes disso é daquele momento e pode ter mudado';
    }

    /**
     * ADR-057: a resposta do usuário à pergunta de um goal parado (`perguntaPendente`). O MESMO goal retoma com o histórico
     * (tentativas, artefatos, o que já funcionou): um replanejamento com a resposta como fato novo — mesmo tipo de bloqueio do
     * complemento (`user_supplement`, não é falha) — e o laço segue. Não gasta orçamento de replanejamento: quem destravou foi o
     * usuário.
     */
    async retomarComResposta(goal: Goal, channelContext: ChannelContext, resposta: string, onProgress?: ProgressCallback): Promise<GoalResult> {
        const pergunta = goal.perguntaPendente ?? '';
        this.cancelarLembreteDaPergunta(goal.id);
        this.cancelarFimDaEspera(goal.id);
        log.info(`[FALTA-DO-USUARIO] goal=${goal.id} retomando com a resposta do usuário (${resposta.length} chars)`);
        // A janela de espera recomeça: o replano abaixo roda antes do laço (fora do registro de execução), e a resposta pode ter
        // chegado no fim da janela — sem isto, o expireStale de outra mensagem abandonaria o goal no meio do replano.
        this.goalStore.update(goal.id, { status: 'replanning', perguntaPendente: undefined, expiresAt: Date.now() + GOAL_LIMITS.MAX_GOAL_TTL_MS });
        const blocker: GoalBlocker = {
            kind: 'user_supplement',
            description: (pergunta
                ? `O assistente parou esta tarefa e perguntou ao usuário: "${pergunta}". O usuário respondeu: "${resposta}".`
                : `Esta tarefa parou à espera de uma aprovação do usuário, que venceu sem resposta. Agora o usuário escreveu: "${resposta}".`)
                + ' Continue o objetivo a partir do que já foi feito (as tentativas anteriores continuam valendo), usando esta resposta.'
                + GoalExecutionLoop.fatosParaReplanejar(goal),
            suggestedActions: [],
            detectedAt: Date.now(),
        };
        this.goalStore.recordBlocker(goal.id, blocker);
        const atual = this.goalStore.getById(goal.id)!;
        const state: GoalExecutionState = {
            cognitiveContext: createEmptyStepCognitiveContext(),
            progressModel: this.buildInitialProgressModel(atual),
            canal: channelContext,
            saidasCompletas: new Map(),
        };
        const replanejado = await this.planWithSpiral(atual, blocker, blocker.description, 1, state, true);
        return this.runLoop(replanejado, channelContext, onProgress, 1, 1, blocker.description);
    }

    /** O que o planejador precisa saber de um goal que venceu à espera e foi reaberto; vazio para o que nunca venceu. */
    private static fatosParaReplanejar(goal: Goal): string {
        if (!goal.parada?.retomadoEm) return '';
        const semResultado = [GoalExecutionLoop.acaoSemResultado(goal)].filter(a => a !== undefined);
        const semValor = GoalExecutionLoop.etapasSemOValor(goal);
        return [
            `\n${GoalExecutionLoop.fatoDaParada(goal)}.`,
            ...semResultado.map(a => `${a.toolName} ${GoalExecutionLoop.argsParaMostrar(a)}: ${a.error}. Confira antes de repetir.`),
            ...semValor.map(s => `O valor a digitar em "${s.description}" não ficou guardado: use o que o usuário informar.`),
        ].join('\n');
    }

    /** Goals que um laço DESTE processo está executando agora — o TTL do GoalStore nunca os abandona (ADR-027). */
    private readonly emExecucao = new Set<string>();
    estaExecutando(goalId: string): boolean {
        return this.emExecucao.has(goalId);
    }

    /**
     * ADR-027: relato de progresso a cada `intervaloDoRelatoMs()` enquanto o objetivo roda — no lugar do aviso que o relógio
     * dava aos 30 min. Texto montado de fatos do goal (sem modelo). Devolve a função que para o relato.
     */
    private iniciarRelatoDeProgresso(goal: Goal): () => void {
        const intervalo = intervaloDoRelatoMs();
        if (!intervalo || !this.avisarUsuario) return () => { /* relato desligado */ };
        const inicio = Date.now();
        let desde = inicio;
        let ultimoPassoRelatado: string | undefined = undefined;
        const timer = setInterval(() => {
            const atual = this.goalStore.getById(goal.id);
            if (!atual || !this.emExecucao.has(goal.id)) return;
            const agora = Date.now();
            const { texto, houveNovidade, passoAtual } = avaliarRelatoDeProgresso(atual, inicio, desde, agora, ultimoPassoRelatado);
            if (!houveNovidade) {
                log.info(`[RELATO-PROGRESSO] goal=${goal.id} suprimido (sem avanço desde o último aviso)`);
                return;
            }
            ultimoPassoRelatado = passoAtual;
            desde = agora;
            log.info(`[RELATO-PROGRESSO] goal=${goal.id} há ${Math.round((agora - inicio) / 60_000)} min`);
            this.avisarUsuario?.(atual.sessionKey, texto).catch(() => { /* relato nunca derruba o trabalho */ });
        }, intervalo);
        timer.unref?.();
        return () => clearInterval(timer);
    }

    /**
     * Tudo o que se aprende com um goal VALIDADO como concluído — mesmo portão nos dois pontos de conclusão (antes eram chamadas
     * espelhadas à mão em cada um). Captura de Caso e de conhecimento operacional só gravam; o aprendizado de skill roda depois,
     * em segundo plano, fora do caminho da resposta. Nada aqui influencia o resultado deste goal.
     */
    /**
     * ADR-021 — "carregada fica carregada": o MESMO Set em todos os passos do goal, para uma ferramenta carregada pelo agente
     * (`carregar_ferramenta`) continuar na lista dos passos seguintes sem pedir de novo. Em processo, com teto pequeno (os goals
     * mais antigos saem primeiro); um reinício só custa pedir de novo.
     */
    private readonly ferramentasPorGoal = new Map<string, Set<string>>();

    private ferramentasCarregadasDoGoal(goalId: string): Set<string> {
        let s = this.ferramentasPorGoal.get(goalId);
        if (!s) {
            s = new Set<string>();
            this.ferramentasPorGoal.set(goalId, s);
            if (this.ferramentasPorGoal.size > 50) this.ferramentasPorGoal.delete(this.ferramentasPorGoal.keys().next().value as string);
        }
        return s;
    }

    /**
     * ADR-059, incremento 4: o que o plano adotado grava das skills escolhidas. O planejador disse (`skills`, mesmo `[]`) →
     * passa a valer; não disse (campo ausente: plano mínimo, plano de emergência) → ficam as do plano anterior.
     */
    static skillsDoPlanoAdotado(planResult: { skills?: string[] }): { skillsDoPlano?: string[] } {
        return planResult.skills ? { skillsDoPlano: planResult.skills } : {};
    }

    private registrarAprendizados(goalId: string): void {
        const goal = this.goalStore.getById(goalId);
        if (!goal) return;
        // S5 (modo sombra): captura Caso só se houver evidência de nível de goal (successCriteria met OU sentArtifacts real).
        // O objetivo do Caso é mostrado ao planejador de outras conversas: vai sem o que esta digitou numa página (S564).
        this.caseMemory.captureIfEligible({ ...goal, objective: mascarar(goal.objective, segredosDoObjetivo(goal)) });
        // M2 (RFC-001): `ADR-008` — usa `commandExists` de propósito, e não `probeCommand`. Aqui o colapso de "não consegui
        // verificar" para `false` é o lado SEGURO — o sistema deixa de aprender, que é o que a `ADR-003` já escolhia diante de dúvida.
        this.operationalKnowledge?.captureFromGoal(goal, commandExists);
        this.aprenderSkill(goal);
    }

    private aprenderSkill(goal: Goal): void {
        const a = this.aprendizado;
        if (!a || modoDeAprendizado() !== 'automatico') return;
        const trajetoria = montarTrajetoria(goal.attempts, (id) => traceManager.getTrace(id)?.steps);
        if (trajetoria.filter(x => x.ok).length < MIN_ACOES_BEM_SUCEDIDAS) return;
        void (async () => {
            const r = await a.skillLearner.aprenderComTrajetoria({
                goalId: goal.id,
                pedido: goal.userIntent,
                objetivo: goal.objective,
                plataforma: currentPlatform(),
                diretivaDeIdioma: a.diretivaDeIdioma,
                trajetoria,
                segredos: segredosDoObjetivo(goal),
            }, (pedido) => this.chamarLLMDeAprendizado(pedido, goal.id));
            if (r.aprendida) {
                try { await a.avisar(goal.sessionKey, r.aviso); }
                catch (e) { log.warn(`[SKILL-APRENDIZADO] goal=${goal.id} aviso não entregue: ${errorMessage(e)}`); }
            }
        })().catch(e => log.warn(`[SKILL-APRENDIZADO] goal=${goal.id} falhou: ${errorMessage(e)}`));
    }

    /** A chamada do aprendizado (ADR-017): modelo do planejador escolhido pelo usuário, prazo proporcional ao tamanho, rótulo próprio. */
    private async chamarLLMDeAprendizado(pedido: string, goalId: string): Promise<string | null> {
        const { timeoutMs } = this.providerFactory.getBudgetAuxiliar('validacao', pedido.length);
        const r = await this.providerFactory.chatWithFallback(
            [{ role: 'user', content: pedido }], undefined, undefined, timeoutMs, undefined, this.planner.getModel() || undefined,
            { funcao: 'plannerModel', reasoningIntensive: true, diag: { component: 'SkillLearner', role: 'skill_writer', phase: 'aprender_com_trajetoria', goalId } },
        );
        return r.status === 'success' && r.content ? r.content : null;
    }

    /** Forwards skill context to the planner before planning begins. */
    setSkillContext(context: string): void {
        this.planner.setSkillContext(context);
    }

    /** Propagates hot-reload model changes from the dashboard without restart. */
    updateInternalModels(plannerModel?: string, riskModel?: string): void {
        if (plannerModel) this.planner.setModel(plannerModel);
        if (riskModel)    this.riskAnalyzer.setModel(riskModel);
    }

    // ── Ponto de entrada principal ────────────────────────────────────────────

    async executeGoal(
        goal: Goal,
        channelContext: ChannelContext,
        onProgress?: ProgressCallback,
        intentCategory?: IntentCategory
    ): Promise<GoalResult> {
        log.info(`[GoalLoop] start goal=${goal.id} replanBudget=${goal.replanBudget}`);

        // RFC-002 (24/07): a consulta de similaridade de PROBLEMA + Applicability Gate que
        // rodava aqui em modo sombra (fire-and-forget, resultado nunca lido) foi substituída
        // pela consulta real dentro de GoalPlanner.plan() (CaseMemory.buildCaseEvidenceHint) —
        // mesmo método (findApplicableCasesShadow) por baixo, agora com resultado efetivamente
        // usado. Manter as duas rodaria a mesma busca semântica 2x por goal à toa.
        // S6.5a: reaproveita o mesmo gatilho (início de todo goal) para tentar recuperar, em
        // lote pequeno, Casos que ficaram sem embedding por falha do provider — sem scheduler
        // novo, sem bloquear a execução real (também fire-and-forget).
        void this.caseMemory.backfillMissingEmbeddings().catch(() => {});

        // NOTA (Sprint 0.6, Front A): o estado cognitivo/de progresso não é mais inicializado
        // aqui — `runLoop()` (chamado abaixo, ponto de entrada compartilhado com `resumeGoal()`)
        // cria um `GoalExecutionState` novo e local a cada chamada. Isso elimina por construção
        // o vazamento que existia quando `resumeGoal()` reusava o estado de instância sem resetar.

        // ── Q1: Contextualização ──────────────────────────────────────────
        // Enriquece o entendimento do objetivo com memória semântica antes de planejar
        const q1Context = await this.contextualize(goal, 1, undefined);

        // ── Capabilities summary — injetar no contexto do planner ──────────
        // Registry usa TTL por categoria; chamadas consecutivas são servidas do cache.
        const capSummary = await this.capRegistry.getCapabilitySummary();

        // ── Se for Construction, planeja o roadmap primeiro ──────────────────
        if (goal.isConstruction && (!goal.roadmap || goal.roadmap.length === 0)) {
            log.info(`[GoalLoop] goal=${goal.id} is classified as construction. Planning roadmap.`);
            await onProgress?.({
                goalId: goal.id,
                cycle: 0,
                event: 'replanning',
                message: 'Analisando o objetivo global e definindo o roadmap de desenvolvimento incremental...'
            });
            const roadmap = await this.planner.planRoadmap(goal, q1Context, capSummary);
            this.goalStore.update(goal.id, {
                roadmap,
                currentMilestoneIndex: 0
            });
            // Recarrega o goal atualizado do store
            goal = this.goalStore.getById(goal.id)!;

            await onProgress?.({
                goalId: goal.id,
                cycle: 0,
                event: 'replanning',
                message: `📍 *Roadmap de Construção Incremental Planejado:*\n\n${roadmap.map((m, i) => `*Marco ${i+1}:* ${m}`).join('\n')}`
            });
        }

        const activeMilestone = goal.isConstruction && goal.roadmap && goal.roadmap.length > 0
            ? goal.roadmap[goal.currentMilestoneIndex ?? 0]
            : undefined;

        // ── Planejamento inicial ───────────────────────────────────────────
        this.goalStore.update(goal.id, { status: 'replanning' });
        const planResult = await this.planner.plan(goal, q1Context ?? '', capSummary, activeMilestone);

        // S5 (modo sombra): consulta DIAGNÓSTICA — mede quantos Casos anteriores têm a mesma
        // assinatura de estratégia. Puramente observacional: o resultado NUNCA é usado para
        // alterar planResult.steps, o prompt já foi montado e enviado pelo planner acima.
        if (planResult.steps.length > 0) {
            const shadowCandidates = this.caseMemory.findSimilarShadow(planResult.steps);
            if (shadowCandidates.length > 0) {
                log.debug(
                    `[CASE-SHADOW-RECOVERY] goal=${goal.id} candidates=${shadowCandidates.length}` +
                    ` fingerprint="${StrategyDiversityGuard.fingerprint(planResult.steps)}"`
                );
            }
        }

        // Se o roadmap foi ajustado pelo planner durante o planejamento inicial
        goal = this.aplicarRoadmapAjustado(goal, planResult.adjustedRoadmap, 'initial planning');

        let rawPlan = planResult.steps;

        // ── Q2: Análise de Riscos (apenas planos complexos) ──────────────
        // Planos simples passam direto; Q2 só vale a latência em tarefas com
        // dependências entre steps (ex: exec cria arquivo → send_document envia)
        let initialPlan = rawPlan;
        if (this.isComplexPlan(rawPlan)) {
            const riskReport = await this.riskAnalyzer.analyze(goal, rawPlan, this.planner.getAvailableSkills());
            if (riskReport.blocked) {
                log.warn(`[GoalLoop] Q2 BLOCKED goal=${goal.id}: ${riskReport.blockReason}`);
                this.goalStore.setStatus(goal.id, 'failed');
                return this.buildResult(goal, false, 0, 0,
                    riskReport.blockReason ?? 'Plano inviável detectado antes da execução.');
            }
            initialPlan = riskReport.planAdjusted ? riskReport.adjustedPlan : rawPlan;
            if (riskReport.risks.length > 0) {
                log.info(`[GoalLoop] Q2 risks (initial): ${riskReport.risks.join(' | ')}`);
            }
            // Sprint 3.7B: BLOCK-HINTs do Q2 inicial → pré-injeta no GoalPlanner.
            // Se o plano inicial já tem exec_command com 100% de falha, avisa antes de executar.
            const initialBlockHints = riskReport.risks.filter(r => r.startsWith('[BLOCK-HINT]'));
            if (initialBlockHints.length > 0 && !(riskReport.skillHints && riskReport.skillHints.length > 0)) {
                const blockHintText =
                    `⚠️ RESTRIÇÕES DETECTADAS (padrões de falha histórica):\n` +
                    initialBlockHints.map(h => `- ${h.replace(/^\[BLOCK-HINT\]\s*/, '')}`).join('\n') +
                    `\n\nPrefer 'write' + 'send_document' diretamente, sem exec_command.`;
                log.info(`[GoalLoop] Q2 block-hints pre-injected (initial plan): ${initialBlockHints.length} hint(s)`);
                this.planner.setSkillContext(blockHintText);
            }
        } else {
            log.debug('[GoalLoop] Q2 skipped — simple plan');
        }

        this.logPlanAnalysis(goal.id, initialPlan, 'initial');

        // Critérios de sucesso calculados sobre o plano FINAL (pós Q2/RiskAnalyzer) — nunca
        // sobre o rawPlan pré-ajuste, que pode ter tools diferentes das que vão executar de
        // verdade. ensureDeliverySuccessCriteria garante determinsticamente um critério
        // tool_succeeded para send_document/send_audio quando presentes no plano final,
        // independente de o LLM ter lembrado de incluir isso em successCriteria.
        //
        // Campanha "O8": deliveryToolsEverPromised nasce aqui — nesta geração inicial nunca há
        // abandono possível (não existe geração anterior), mas a MESMA composição roda no
        // replan (runLoopInternal), onde uma promessa desta geração pode já ter sido derrubada.
        const promisedDeliveryTools = trackPromisedDeliveryTools(initialPlan, []);
        const abandonedDeliveryTools = detectAbandonedDeliveryTools(promisedDeliveryTools, initialPlan, goal.sentArtifacts ?? []);
        const initialCriteria = ensureDeliveryNotAbandonedCriterion(
            abandonedDeliveryTools,
            ensureResponseContractCriterion(
                intentCategory,
                ensureDeliverySuccessCriteria(initialPlan, planResult.successCriteria ?? []),
                initialPlan,
            ),
        );
        if (initialCriteria.length > 0) {
            log.info(`[GoalLoop] successCriteria stored: ${initialCriteria.map(c => `${c.id}(${c.check})`).join(', ')}`);
        }
        this.tracePlan(goal, 'initial', initialPlan, initialCriteria, planResult.successCriteria ?? [], intentCategory);

        // E2 (18/12/2026): a 1ª mensagem sai antes do trabalho, escrita por quem planejou. Sem aviso do planejador, nada sai.
        // Antes da rejeição do plano sem etapa de resposta (code-review, 18/12): o aviso fala do pedido, não do plano, e com
        // ele depois o replano deixava o usuário sem mensagem de novo.
        if (planResult.avisoDeInicio && this.avisarUsuario) {
            log.info(`[AVISO-DE-INICIO] goal=${goal.id} chars=${planResult.avisoDeInicio.length}`);
            this.avisarUsuario(goal.sessionKey, planResult.avisoDeInicio, 'progresso').catch(() => { /* aviso nunca derruba o trabalho */ });
        }

        if (this.rejectPlanWithoutAnswerStep(goal, initialPlan, initialCriteria)) {
            this.goalStore.update(goal.id, { successCriteria: initialCriteria, deliveryToolsEverPromised: promisedDeliveryTools });
            return this.runLoop(this.goalStore.getById(goal.id)!, channelContext, onProgress, 0, 0);
        }

        this.goalStore.update(goal.id, {
            currentPlan: initialPlan,
            status: 'executing',
            cycleFocus: planResult.strategy || undefined,
            successCriteria: initialCriteria,
            deliveryToolsEverPromised: promisedDeliveryTools,
            // ADR-059, incremento 4: as skills que o planejador escolheu vão em cada passo deste plano.
            ...GoalExecutionLoop.skillsDoPlanoAdotado(planResult),
        });
        const currentGoal = this.goalStore.getById(goal.id)!;

        return this.runLoop(currentGoal, channelContext, onProgress, 0, 0);
    }

    /**
     * Retoma execução após autorização aprovada via WorkflowEngine, sem replanejar. Passo de ferramenta: marca o step
     * bloqueado como concluído com o output do workflow e segue para o próximo. Etapa do agente: registra a ação aprovada
     * como fato da etapa e a roda de novo, para terminar a tarefa dela (ADR-005 §8).
     */
    async resumeGoal(
        goal: Goal,
        channelContext: ChannelContext,
        authStepOutput: string,
        onProgress?: ProgressCallback,
        authStepArtifactPaths?: string[],
        authStepAlteracao?: string,
        /**
         * ADR-047: a ação aprovada FALHOU (ou o despacho recusou os argumentos). Antes a retomada marcava o passo como
         * concluído com o output vazio e gravava sucesso na ReflectionMemory; agora a falha segue o caminho de qualquer passo
         * que falhou: tentativa 'failure', GoalEvaluator, bloqueio/replano.
         */
        falhaDaAcaoAprovada?: { error: string; argumentosRecusados?: true },
        /** ADR-005 §8: a chamada aprovada (ferramenta e argumentos), vinda da transação do WorkflowEngine. */
        acaoAprovada?: AcaoAprovada,
    ): Promise<GoalResult> {
        log.info(`[GoalLoop] resuming goal=${goal.id} after auth${falhaDaAcaoAprovada ? ' (a ação aprovada falhou)' : ''}`);
        // A espera acabou. O tratamento da falha, abaixo, replaneja fora do laço: com o prazo antigo, o objetivo venceria no meio.
        this.cancelarFimDaEspera(goal.id);
        this.goalStore.update(goal.id, { expiresAt: Date.now() + GOAL_LIMITS.MAX_GOAL_TTL_MS });

        const passoAguardando = etapaDaVez(goal.currentPlan);
        if (falhaDaAcaoAprovada && passoAguardando) {
            this.goalStore.update(goal.id, { status: 'executing', pendingTxnId: undefined, requiresAuth: false });
            this.goalStore.addAttempt(goal.id, {
                id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
                planStepId: passoAguardando.id,
                toolName: passoAguardando.toolName ?? 'agentloop',
                args: passoAguardando.toolArgs ?? {},
                result: 'failure',
                error: falhaDaAcaoAprovada.error,
                ...(acaoAprovada?.resultado ? { resultado: acaoAprovada.resultado } : {}),
                ...(acaoAprovada?.entradaAlterada ? { entradaAlterada: acaoAprovada.entradaAlterada } : {}),
                ...(acaoAprovada?.execucao ? { execucoes: [acaoAprovada.execucao] } : {}),
                durationMs: 0,
                executedAt: Date.now(),
                planGeneration: goal.planGeneration ?? 0,
                ...(falhaDaAcaoAprovada.argumentosRecusados ? { argumentosRecusados: true as const } : {}),
            });
            const atual = this.goalStore.getById(goal.id)!;
            // A tentativa deste passo nesta geração é o bloqueio de autorização (não rodou) e a que acabou de ser gravada:
            // nenhuma das duas é uma execução anterior. Sem tirá-las, o GoalEvaluator veria "mesma chamada já falhou" e
            // devolveria repeated_tool_call no lugar da classificação do erro real.
            const geracao = atual.planGeneration ?? 0;
            const semEstePasso = { ...atual, attempts: atual.attempts.filter(a => !(a.planStepId === passoAguardando.id && (a.planGeneration ?? 0) === geracao)) };
            const cycleResult = this.evaluator.evaluate(semEstePasso, passoAguardando, {
                success: false, output: '', error: falhaDaAcaoAprovada.error,
                ...(falhaDaAcaoAprovada.argumentosRecusados ? { argumentosRecusados: true as const } : {}),
            });
            const state: GoalExecutionState = {
                cognitiveContext: createEmptyStepCognitiveContext(),
                progressModel: this.buildInitialProgressModel(atual),
                canal: channelContext,
                saidasCompletas: new Map(),
            };
            const tratado = cycleResult.outcome === 'failed' || !cycleResult.blocker
                ? await this.handleFailedOutcome(atual, passoAguardando, cycleResult, 1, 0, state, onProgress)
                : await this.handleBlockedOutcome(atual, passoAguardando, cycleResult, 1, 0, undefined, state, onProgress);
            if (tratado.earlyReturn) return tratado.result;
            return this.runLoop(tratado.goal, channelContext, onProgress, 1, tratado.totalReplans, tratado.priorFeedback);
        }

        // Marca o step que estava aguardando auth como concluído. Modo 'add' (default)
        // corretamente: authStepOutput vem de uma execução real e distinta via WorkflowEngine
        // (GoalOrchestrator.resumeFromAuth), não de um executeStep() já rodado nesta passagem —
        // não é a mesma classe de duplicação do achado residual 2 (Sprint 0.8.2/0.8.3): o
        // attempt 'failure' anterior (bloqueio de permissão) e este 'success' (pós-aprovação)
        // representam duas execuções genuinamente distintas do step.
        const blockedStep = etapaDaVez(goal.currentPlan);
        // ADR-005 §8 (rodada SAFE da pergunta da Selic, 19/12/2026): numa etapa do agente (sem `toolName`), a ação aprovada
        // é UMA chamada que o modelo pediu no meio da etapa, não a etapa. Marcar a etapa concluída com a saída crua dessa
        // chamada pulava o resto do trabalho dela: a etapa final "apresentar a resposta ao usuário" pediu de novo o script,
        // foi aprovada e terminou "concluída" com a saída bruta do script no lugar da resposta — o juiz recusou, o replano
        // pediu a mesma aprovação uma terceira vez. Agora a ação aprovada fica registrada como fato DESTA etapa (ferramenta,
        // argumentos e saída) e a etapa roda de novo, vendo esse fato (`secaoDoPlanoParaEtapa`), para terminar a tarefa
        // dela. Passo com `toolName`: a ação aprovada É o passo — continua concluído com a saída, como antes.
        if (blockedStep && !blockedStep.toolName && acaoAprovada) {
            this.goalStore.addAttempt(goal.id, {
                id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
                planStepId: blockedStep.id,
                toolName: acaoAprovada.tool,
                args: acaoAprovada.args,
                result: 'success',
                output: authStepOutput.slice(0, limiteGuardado({ toolName: acaoAprovada.tool, acaoAprovada: true })),
                ...(acaoAprovada.resultado ? { resultado: acaoAprovada.resultado } : {}),
                ...(acaoAprovada.exitCode !== undefined ? { exitCode: acaoAprovada.exitCode } : {}),
                durationMs: 0,
                executedAt: Date.now(),
                producedArtifactPaths: authStepArtifactPaths,
                planGeneration: goal.planGeneration ?? 0,
                acaoAprovada: true,
                ...(acaoAprovada.pedidoId ? { pedidoId: acaoAprovada.pedidoId } : {}),
                ...(authStepAlteracao ? { alteracoes: [authStepAlteracao] } : {}),
                ...(acaoAprovada.execucao ? { execucoes: [acaoAprovada.execucao] } : {}),
            });
            log.info(`[GoalLoop] [ACAO-APROVADA] goal=${goal.id} step=${blockedStep.id} tool=${acaoAprovada.tool} outputLen=${authStepOutput.length} — a etapa do agente roda de novo com o resultado`);
        } else if (blockedStep) {
            this.markStepDone(goal, blockedStep, authStepOutput, 'add', authStepArtifactPaths, authStepAlteracao ? [authStepAlteracao] : undefined, acaoAprovada);
        }

        // requiresAuth: false — Sprint 0.11, ver nota no branch 'needs_auth' acima.
        this.goalStore.update(goal.id, { status: 'executing', pendingTxnId: undefined, requiresAuth: false });
        const currentGoal = this.goalStore.getById(goal.id)!;

        return this.runLoop(currentGoal, channelContext, onProgress, 0, 0);
    }

    // ── Detecção de complexidade ──────────────────────────────────────────────

    /**
     * Um plano é "complexo" quando tem dependências de artefato entre steps
     * (ex: exec_command cria arquivo → send_document envia)
     * ou quando tem 3+ steps. Nesses casos Q2 vale a latência extra.
     */
    private isComplexPlan(plan: PlanStep[]): boolean {
        if (plan.length >= 3) return true;
        const hasExec = plan.some(s => s.toolName === 'exec_command');
        const hasDelivery = plan.some(s => ['send_document', 'send_audio', 'write', 'edit'].includes(s.toolName ?? ''));
        return hasExec && hasDelivery;
    }

    // ── Accessor único de steps pendentes (ARCH-006) ───────────────────────────

    /**
     * Fonte única para "quais steps deste plano estão pendentes", opcionalmente
     * restrito a uma tool (ou lista de tools). Substitui os `.filter`/`.find`/`.some`
     * inline com `status === 'pending'` espalhados pelo arquivo — cada um recomputava
     * o mesmo predicado de forma independente, sem risco funcional individual, mas sem
     * fonte única do conceito "step pendente".
     */
    private getPendingSteps(plan: PlanStep[], toolName?: string | string[]): PlanStep[] {
        if (toolName === undefined) {
            return plan.filter(s => s.status === 'pending');
        }
        const names = Array.isArray(toolName) ? toolName : [toolName];
        return plan.filter(s => s.status === 'pending' && names.includes(s.toolName ?? ''));
    }

    // ── Helper espiral: Q1+Q2 envolvem cada replan ────────────────────────────

    /**
     * Executa Q1 (contextualização) + replan + Q2 (análise de riscos) para um ciclo.
     * Centraliza a lógica de replanejamento com espiral para evitar duplicação.
     */
    /**
     * @param forceQ2 - true quando chamado após Q4 falhar: Q2 sempre roda,
     *                  independente da complexidade do plano.
     */
    private async planWithSpiral(
        goal: Goal,
        blocker: GoalBlocker,
        priorFeedback: string | undefined,
        cycleNumber: number,
        state: GoalExecutionState,
        forceQ2 = false,
    ): Promise<Goal> {
        // Q1: Contextualização — memória + feedback do ciclo anterior
        const q1Context = await this.contextualize(goal, cycleNumber, priorFeedback);

        // Capabilities summary no replan — registry serve do cache (TTL por categoria).
        const capSummary = await this.capRegistry.getCapabilitySummary();

        const activeMilestone = goal.isConstruction && goal.roadmap && goal.roadmap.length > 0
            ? goal.roadmap[goal.currentMilestoneIndex ?? 0]
            : undefined;

        // Replan com contexto enriquecido (inclui progresso dimensional acumulado)
        const planResult = await this.planner.replan(goal, blocker, q1Context ?? '', capSummary, activeMilestone, state.progressModel ?? undefined);

        // Se o roadmap foi ajustado pelo planner durante o replanejamento
        goal = this.aplicarRoadmapAjustado(goal, planResult.adjustedRoadmap, 'replanning');

        let rawPlan = planResult.steps;

        // Fix 3: valida diversidade pós-geração — o LLM pode ignorar as restrições de diversidade
        // injetadas no prompt e gerar um fingerprint idêntico ao de um plano que já falhou.
        // Nesse caso, substituímos por um step agentloop com instrução explícita de abordagem nova
        // em vez de executar silenciosamente um plano que com certeza vai falhar de novo.
        const podeMudar = (s: PlanStep): boolean => !s.toolName || podeMudarOAmbiente(s.toolName, s.toolArgs ?? {});
        if (!StrategyDiversityGuard.isDiverse(rawPlan, goal, planResult.strategy, podeMudar)) {
            const violationFp = StrategyDiversityGuard.fingerprint(rawPlan);
            log.warn(
                `[DIVERSITY-VIOLATION] goal=${goal.id} cycle=${cycleNumber}` +
                ` fingerprint="${violationFp}"` +
                ` — LLM ignored diversity constraints; forcing free-form agentloop step`
            );
            this.goalStore.addStrategyTried(goal.id, `diversity_violation:${violationFp}`);
            goal = this.goalStore.getById(goal.id)!;
            // Este step não tem toolName → StrategyDiversityGuard.fingerprint() e o executor
            // tratam sua execução como 'agentloop' (o free-form catch-all). Incluir 'agentloop'
            // na lista "Não use" abaixo instruiria o step a proibir a própria ferramenta pela
            // qual ele inevitavelmente roda — uma autocontradição que o validador semântico
            // (Q4/SEMANTIC-MISMATCH) sempre detecta e derruba para 'blocked', queimando um ciclo
            // inteiro de replan sem chance de sucesso. Reproduzido ao vivo (auditoria 09/07,
            // ciclos 3 e 5): "a ferramenta executada foi a 'agentloop', que estava explicitamente
            // proibida no step".
            const exhaustedTools = StrategyDiversityGuard.extractExhaustedTools(goal)
                .filter(tool => tool !== 'agentloop');
            rawPlan = [{
                id: `step_diversity_fallback_${Date.now()}`,
                description: `[DIVERSIDADE FORÇADA] Estratégias anteriores com [${violationFp}] falharam. Use abordagem completamente diferente para: ${goal.objective.slice(0, 150)}${exhaustedTools.length > 0 ? `. Não use: ${exhaustedTools.join(', ')}` : ''}.`,
                status: 'pending' as const,
                fallbackSteps: [],
            }];
        }

        // P7: replan radical (zero overlap de tools) — mark SuccessCriteria como unverifiable
        // para forçar validação LLM completa no Q4 em vez de checklist desatualizado
        if (goal.successCriteria && goal.successCriteria.length > 0 && goal.currentPlan.length > 0) {
            const prevTools = new Set(goal.currentPlan.map(s => s.toolName ?? 'agentloop'));
            const newTools  = new Set(rawPlan.map(s => s.toolName ?? 'agentloop'));
            const hasOverlap = [...prevTools].some(t => newTools.has(t));

            if (!hasOverlap) {
                log.info(
                    `[GoalLoop] radical replan detected: goal=${goal.id}` +
                    ` prev_tools=[${[...prevTools].join(',')}]` +
                    ` new_tools=[${[...newTools].join(',')}]` +
                    ` — marking pending SuccessCriteria as unverifiable`
                );
                const updatedCriteria = goal.successCriteria.map(c =>
                    c.status === 'pending' ? { ...c, status: 'unverifiable' as const } : c
                );
                this.goalStore.update(goal.id, { successCriteria: updatedCriteria });
                goal = this.goalStore.getById(goal.id)!;
            }
        }

        // Q2: Análise de Riscos
        // Ativo quando: plano complexo (dependências entre steps)
        //           OU: forçado após Q4 falhar (objetivo não foi entregue)
        let finalPlan = rawPlan;
        if (forceQ2 || this.isComplexPlan(rawPlan)) {
            const riskReport = await this.riskAnalyzer.analyze(goal, rawPlan, this.planner.getAvailableSkills());
            if (riskReport.blocked) {
                // Replan também pode ser bloqueado — propaga como goal bloqueado para o loop
                log.warn(`[GoalLoop] Q2 BLOCKED replan goal=${goal.id}: ${riskReport.blockReason}`);
                this.goalStore.update(goal.id, {
                    status: 'replanning',
                    replanBudget: Math.max(0, goal.replanBudget - 1),
                });
                this.goalStore.addBlocker(goal.id, {
                    kind: 'environment_limit',
                    description: riskReport.blockReason ?? 'Plano bloqueado por análise de riscos',
                    suggestedActions: ['Usar abordagem alternativa sem as ferramentas bloqueadas'],
                    detectedAt: Date.now(),
                });
            }

            // CR#3: Plano rejeitado por args inválidos — força novo replan com feedback estruturado
            if (riskReport.planRejected) {
                log.warn(`[GoalLoop] Q2 plan rejected goal=${goal.id} — injecting structured feedback for next replan`);
                this.goalStore.addStrategyTried(goal.id, `plan_rejected: ${(riskReport.rejectionReason ?? '').slice(0, 100)}`);
                // Injeta o rejectionReason como blocker para alimentar o próximo ciclo Q1
                this.goalStore.addBlocker(goal.id, {
                    kind: 'goal_incomplete',
                    description: riskReport.rejectionReason ?? 'Plano rejeitado por argumentos inválidos',
                    suggestedActions: [
                        'Incluir argumentos obrigatórios: path para read/write, oldText+newText para edit, file_path para send_document',
                    ],
                    detectedAt: Date.now(),
                });
                // Devolve plano vazio para forçar novo ciclo de replanning no runLoop — mantendo os envios adiados
                // ainda pendentes (issue 065f).
                this.goalStore.update(goal.id, {
                    currentPlan: GoalExecutionLoop.pendingDeferredSends(goal.currentPlan, [], goal.sentArtifacts ?? []),
                    status: 'replanning',
                    replanBudget: Math.max(0, goal.replanBudget - 1),
                });
                return this.goalStore.getById(goal.id)!;
            }

            finalPlan = riskReport.planAdjusted ? riskReport.adjustedPlan : rawPlan;
            if (riskReport.risks.length > 0) {
                log.info(`[GoalLoop] Q2 risks (replan cycle=${cycleNumber} forced=${forceQ2}): ${riskReport.risks.join(' | ')}`);
            }
            // Sprint 3.7A: skill hints do Q2 → injeta skillContext no planner para o próximo replan
            // Isso garante que quando exec_command falha com uma ferramenta que tem skill cobrindo,
            // o GoalPlanner recebe as instruções da skill no próximo ciclo de replanning.
            // S6: injeta TODAS as skills detectadas (não só a primeira) e prefixa com instrução
            // explícita de AgentLoop — o modelo LLM tendia a interpretar o contexto da skill
            // como "script para exec_command" em vez de "instrução de comportamento sem toolName".
            if (riskReport.skillHints && riskReport.skillHints.length > 0) {
                const allHintTexts = riskReport.skillHints.map(h =>
                    `[SKILL: ${h.skillName}]\n` +
                    `⚠️ USE COMO INSTRUÇÃO DE COMPORTAMENTO: OMITA toolName neste step — NÃO use exec_command para invocar esta skill.\n` +
                    `O AgentLoop executará as instruções abaixo diretamente, sem subprocess:\n\n` +
                    h.skillContext
                ).join('\n\n---\n\n');
                const skillNames = riskReport.skillHints.map(h => h.skillName).join(', ');
                log.info(`[GoalLoop] Q2 skill context injected: skills=[${skillNames}] for next replan cycle=${cycleNumber}`);
                this.planner.setSkillContext(allHintTexts);
            }
            // Sprint 3.7B: BLOCK-HINTs do Q2 → injeta no GoalPlanner quando não há skill cobrindo.
            // Garante que exec_command com 100% de falha histórica gere instrução ativa no próximo plano.
            const blockHints = riskReport.risks.filter(r => r.startsWith('[BLOCK-HINT]'));
            if (blockHints.length > 0 && !(riskReport.skillHints && riskReport.skillHints.length > 0)) {
                const blockHintText =
                    `⚠️ RESTRIÇÕES DETECTADAS (padrões de falha histórica):\n` +
                    blockHints.map(h => `- ${h.replace(/^\[BLOCK-HINT\]\s*/, '')}`).join('\n') +
                    `\n\nNo próximo plano: use 'write' + 'send_document' diretamente, sem exec_command.`;
                log.info(`[GoalLoop] Q2 block-hints injected for next replan cycle=${cycleNumber}: ${blockHints.length} hint(s)`);
                this.planner.setSkillContext(blockHintText);
            }
        } else {
            log.debug(`[GoalLoop] Q2 skipped (replan cycle=${cycleNumber} — simple plan)`);
        }

        this.logPlanAnalysis(goal.id, finalPlan, 'replan');

        // Funde os critérios semânticos preservados (tudo que NÃO é auto-injetado de entrega —
        // sobrevive a replans por design, ver comentário histórico removido de executeGoal()) com
        // o que a LLM desta replan devolveu, depois recalcula os critérios de entrega do zero a
        // partir do plano FINAL deste ciclo. Isso garante que um replan legítimo que abandona
        // send_audio/send_document não deixe um critério de entrega "preso" exigindo uma tool que
        // a estratégia atual nem usa mais — sem apagar critérios semânticos legítimos do Goal.
        // Issue 065f: envios adiados do plano anterior que o plano novo não envia (e ainda não entregues) seguem no
        // plano — ANTES dos critérios, para a promessa de entrega não ser contada como abandonada.
        const enviosMantidos = GoalExecutionLoop.pendingDeferredSends(goal.currentPlan, finalPlan, goal.sentArtifacts ?? []);
        if (enviosMantidos.length > 0) {
            finalPlan = [...finalPlan, ...enviosMantidos];
            log.info(`[DELIVERY-CARRY] goal=${goal.id} carried="${enviosMantidos.map(s => String(s.toolArgs?.file_path ?? s.toolArgs?.path ?? '')).join(',')}" reason=pending_deferred_send_kept_across_replan`);
        }

        const mergedCriteria = GoalExecutionLoop.criteriosDoPlanoNovo(goal.successCriteria ?? [], planResult.successCriteria ?? [], 'replano', finalPlan);
        // Campanha "O8 — Contrato de Modalidade": send_document/send_audio pode sumir do plano
        // final SEM que nenhum critério restante force a passagem pelo validador LLM (achado real:
        // categorias fora de RESPONSE_CONTRACT_CATEGORIES, ex. system_operation/destructive, não têm
        // response_produced protegendo). deliveryToolsEverPromised acumula por geração (nunca
        // esquece uma promessa antiga); se a promessa não está no plano final E nada foi entregue
        // ainda, o GATE força o validador a reler userIntent antes de fechar achieved=true.
        const promisedDeliveryTools = trackPromisedDeliveryTools(finalPlan, goal.deliveryToolsEverPromised ?? []);
        const abandonedDeliveryTools = detectAbandonedDeliveryTools(promisedDeliveryTools, finalPlan, goal.sentArtifacts ?? []);
        const replanCriteria = ensureDeliveryNotAbandonedCriterion(
            abandonedDeliveryTools,
            ensureDeliverySuccessCriteria(finalPlan, mergedCriteria),
        );
        this.tracePlan(goal, 'replan', finalPlan, replanCriteria, planResult.successCriteria ?? [], undefined);
        if (this.rejectPlanWithoutAnswerStep(goal, finalPlan, replanCriteria)) {
            // Issue 065d: mesmo rejeitado, os critérios desta geração valem — em especial
            // `delivery_not_silently_abandoned`, o fato que avisa o validador de uma entrega prometida que sumiu
            // do plano. Retornar sem gravá-los escondia o envio perdido (goal ENADE, 06/10).
            this.goalStore.update(goal.id, { successCriteria: replanCriteria, deliveryToolsEverPromised: promisedDeliveryTools });
            return this.goalStore.getById(goal.id)!;
        }

        this.goalStore.update(goal.id, {
            currentPlan: finalPlan,
            status: 'executing',
            cycleFocus: planResult.strategy || undefined,
            // Restaura retryBudget ao valor inicial — cada novo plano começa com budget completo.
            // Sem este reset, retries consumidos no plano anterior reduzem artificialmente a
            // capacidade de recovery dos steps do novo plano.
            retryBudget: GOAL_LIMITS.MAX_RETRY_BUDGET,
            successCriteria: replanCriteria,
            deliveryToolsEverPromised: promisedDeliveryTools,
            // ADR-059, incremento 4: o replano pode trocar as skills; sem o campo, ficam as do plano anterior.
            ...GoalExecutionLoop.skillsDoPlanoAdotado(planResult),
            // Sprint de Provenance: currentPlan está sendo SUBSTITUÍDO inteiro aqui — os `id`s de
            // step da nova chamada de GoalPlanner podem colidir com os da geração anterior (o LLM
            // reusa "step_1"/"step_2" em toda chamada). Incrementar aqui, no único ponto real de
            // troca de estratégia (`planWithSpiral`, chamado por todo caminho de replan), marca a
            // fronteira que `buildResult()`/`resolveStepRefs()`/`updateLastAttempt()` precisam
            // para não confundir um attempt da estratégia abandonada com um da vigente.
            planGeneration: (goal.planGeneration ?? 0) + 1,
        });
        // Ao adotar novo plano: descarta componentes 'failed' e 'in_progress' do plano anterior
        // (tentativas fracassadas já descartadas), preserva apenas os 'completed'.
        // Recalcula overallPercent como: completed_anteriores / (completed + steps_pendentes_do_novo_plano)
        // para refletir o progresso real acumulado em relação ao trabalho total que ainda resta.
        if (state.progressModel) {
            state.progressModel.components = state.progressModel.components.filter(
                c => c.status === 'completed'
            );
            const completedCount = state.progressModel.components.length;
            const pendingCount = this.getPendingSteps(finalPlan).length;
            const totalWork = completedCount + pendingCount;
            state.progressModel.overallPercent = totalWork > 0
                ? Math.round((completedCount / totalWork) * 100)
                : 0;
            state.progressModel.updatedAt = Date.now();
        }
        return this.goalStore.getById(goal.id)!;
    }

    /**
     * Issue 059 — admissão do plano: com contrato de resposta declarado e nenhuma etapa capaz de
     * responder (`findResponseContractGap`), o plano não executa. Mesmo caminho do plano rejeitado
     * pelo Q2 (CR#3, planWithSpiral): o fato vira blocker — que o Planner lê em "Blockers anteriores" —,
     * o plano fica vazio e o loop segue para validação → replan. Não consome replanBudget aqui: o
     * replan que se segue já consome, como qualquer validação não cumprida.
     *
     * Goal de construção fica fora: marcos intermediários não precisam responder ao usuário.
     */
    private rejectPlanWithoutAnswerStep(goal: Goal, steps: PlanStep[], criteria: SuccessCriterion[]): boolean {
        if (goal.isConstruction) return false;
        const gap = findResponseContractGap(steps, criteria);
        if (!gap) return false;
        log.warn(`[GoalLoop] [PLAN-REJECTED] goal=${goal.id} reason=response_contract_without_answer_step tools=[${steps.map(s => s.toolName ?? 'agentloop').join(',')}]`);
        this.goalStore.addStrategyTried(goal.id, `plan_rejected: sem etapa de resposta [${steps.map(s => s.toolName ?? 'agentloop').join(',')}]`);
        this.goalStore.addBlocker(goal.id, {
            kind: 'goal_incomplete',
            description: gap,
            suggestedActions: ['Incluir uma etapa final sem toolName que responda ao usuário com os dados coletados'],
            detectedAt: Date.now(),
        });
        this.goalStore.update(goal.id, { currentPlan: GoalExecutionLoop.pendingDeferredSends(goal.currentPlan, [], goal.sentArtifacts ?? []), status: 'replanning' });
        return true;
    }

    // ── Loop de ciclos (compartilhado entre executeGoal e resumeGoal) ─────────

    private async runLoop(
        goal: Goal,
        channelContext: ChannelContext,
        onProgress: ProgressCallback | undefined,
        initialCycles: number,
        initialReplans: number,
        initialFeedback?: string,
    ): Promise<GoalResult> {
        // ADR-027: o objetivo não tem relógio — nada do que ele executa herda um prazo final (antes: executarComPrazo com o
        // expiresAt, que cortava chamadas, juízes e comandos no fim dos 30 min). Enquanto roda, ele está no registro de
        // execução (o TTL não o abandona) e relata o progresso.
        this.emExecucao.add(goal.id);
        this.cancelarFimDaEspera(goal.id);
        const pararRelato = this.iniciarRelatoDeProgresso(goal);
        try {
            return await this.runLoopDoObjetivo(goal, channelContext, onProgress, initialCycles, initialReplans, initialFeedback);
        } finally {
            pararRelato();
            this.emExecucao.delete(goal.id);
            // Saiu do laço sem terminar (ex.: parado à espera de autorização): a janela de espera conta a partir de AGORA — o
            // tempo que ele passou trabalhando não pode vencer a espera pelo usuário.
            const depois = this.goalStore.getById(goal.id);
            if (depois && !['completed', 'failed', 'abandoned'].includes(depois.status)) {
                this.abrirEspera(goal.id);
            }
        }
    }

    private async runLoopDoObjetivo(
        goal: Goal,
        channelContext: ChannelContext,
        onProgress: ProgressCallback | undefined,
        initialCycles: number,
        initialReplans: number,
        initialFeedback?: string,
    ): Promise<GoalResult> {
        // Telemetria: registra goal ativo para detectar compressão concorrente
        const { channel: goalChannel, userId: goalUserId } = parseSessionKey(goal.sessionKey);
        const goalSessionKey = { channel: goalChannel || 'unknown', userId: goalUserId || 'unknown' };
        this.sessionManager?.setActiveGoal(goalSessionKey, goal.id);

        // Estado cognitivo/de progresso local a ESTA chamada (Sprint 0.6, Front A) — criado aqui
        // porque `runLoop()` é o ponto de entrada compartilhado por `executeGoal` E `resumeGoal`,
        // então nenhum dos dois pode esquecer de inicializar (era exatamente o bug de
        // `resumeGoal()` antes desta correção). Nunca armazenado em `this.*` — não há como um
        // Goal B ler/escrever o estado de um Goal A. `progressModel` reconstruído via
        // `buildInitialProgressModel` (ARCH-008/S17) — vazio para goal novo, preenchido com
        // progresso real para goal retomado via `resumeGoal()`.
        const state: GoalExecutionState = {
            cognitiveContext: createEmptyStepCognitiveContext(),
            progressModel: this.buildInitialProgressModel(goal),
            canal: channelContext,
            saidasCompletas: new Map(),
        };

        try {
        return await this.runLoopInternal(goal, channelContext, onProgress, initialCycles, initialReplans, initialFeedback, state);
        } finally {
            this.sessionManager?.clearActiveGoal(goalSessionKey);
        }
    }

    // ── ARCH-020: handlers do switch(cycleResult.outcome) de runLoopInternal() ─────────────

    /**
     * ARCH-020: cada handler abaixo é um `case` do switch original de `runLoopInternal()`,
     * extraído sem mudar nenhuma lógica — mesmo espírito do discriminated union já usado em
     * `dispatchAgentloopStep()`/`finalizeStepAttempt()` (ARCH-022, S22). `earlyReturn: true`
     * replica um `return this.buildResult(...)` (ou `return {...goalResult, authOptions}`)
     * que existia dentro do case; `earlyReturn: false` replica um `break` — o loop de
     * `runLoopInternal()` segue para a checagem de TTL pós-switch com os 3 valores devolvidos.
     */
    private async handleSuccessOutcome(
        goal: Goal,
        step: PlanStep,
        cycleResult: CycleResult,
        totalCycles: number,
        totalReplans: number,
        priorFeedback: string | undefined,
        state: GoalExecutionState,
        sentArtifacts: Set<string>,
        trackArtifact: (fp: string) => void,
        writeTraceByPath: Map<string, { cycle: number; step: string; source: string }>,
        onProgress: ProgressCallback | undefined,
    ): Promise<StepOutcomeHandled> {
        // skipAttemptRecord=true: executeStep() já gravou o attempt real deste
        // ciclo (com o result correto, incluindo 'partial' de baixa confiança —
        // Sprint 0.8) antes de retornar cycleResult; ver comentário em markStepDone.
        this.markStepDone(goal, step, cycleResult.output ?? '', 'skip');
        // Issue 050: markStepDone grava o step como 'completed' no store, mas `goal` ainda é o objeto
        // de antes. A injeção de sends diferidos abaixo regrava `currentPlan` a partir dele — sem este
        // reload, devolvia o step a 'pending' e ele rodava DE NOVO (4 goals reais em set-out/2026, um
        // PDF entregue duas vezes). Mesmo reload que os outros três chamadores de markStepDone já fazem.
        goal = this.goalStore.getById(goal.id)!;
        this.updateCognitiveContext(step, cycleResult.output ?? '', state);
        this.updateProgressModel(step, 'completed', cycleResult.output, state);
        // Fix #2: registra artefatos enviados para evitar reenvio por deliverable_check
        if (step.toolName === 'send_document' && step.toolArgs?.file_path) {
            trackArtifact(String(step.toolArgs.file_path));
        }
        // FIX C + P3-DEDUP: injeta sends diferidos do AgentLoop como steps pendentes.
        // Deduplicação por identidade lógica: evita enviar duas vezes o mesmo artefato
        // (ex.: tmp/arquivo.md → arquivo.md) e substitui versões pendentes anteriores.
        if (cycleResult.deferredSends && cycleResult.deferredSends.length > 0) {
            const latestByLogicalKey = new Map<string, Record<string, unknown>>();
            const latestKeyOrder: string[] = [];
            for (const sendArgs of cycleResult.deferredSends) {
                const fp = String(sendArgs['file_path'] ?? sendArgs['path'] ?? '');
                const key = GoalExecutionLoop.logicalArtifactKey(fp) || JSON.stringify(sendArgs);
                if (!latestByLogicalKey.has(key)) latestKeyOrder.push(key);
                latestByLogicalKey.set(key, sendArgs);
            }
            const dedupedSends: typeof cycleResult.deferredSends = [];
            let skippedAlreadySent = 0;
            for (const key of latestKeyOrder) {
                const sendArgs = latestByLogicalKey.get(key)!;
                const fp = String(sendArgs['file_path'] ?? sendArgs['path'] ?? '');
                if (fp && GoalExecutionLoop.hasLogicalArtifact(sentArtifacts, fp)) {
                    skippedAlreadySent++;
                    log.info(
                        `[DELIVERY-DEDUP] artifact="${fp}"` +
                        ` reason=duplicate_in_plan_injection` +
                        ` existing_delivery=already_sent` +
                        ` decision=skip`
                    );
                } else {
                    dedupedSends.push(sendArgs);
                }
            }
            if (dedupedSends.length > 0) {
                const newSendSteps: PlanStep[] = dedupedSends.map((sendArgs, i) => ({
                    id: `step_deferred_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 5)}`,
                    description: `Enviar documento "${String(sendArgs['file_path'] ?? sendArgs['path'] ?? '(desconhecido)')}" ao usuário`,
                    resumoParaOUsuario: GoalExecutionLoop.resumoDoEnvioDeArquivo(sendArgs['file_path'] ?? sendArgs['path']),
                    toolName: 'send_document',
                    toolArgs: sendArgs,
                    status: 'pending' as const,
                    fallbackSteps: [],
                    originStepId: step.id,
                }));
                // RECONCILIAÇÃO: uma nova tentativa do MESMO pendingStep (retry após
                // SEMANTIC-MISMATCH/partial) ou de outro step após replan supera qualquer
                // send_document ainda pendente para a mesma origem ou mesmo artefato lógico.
                const supersededPaths: string[] = [];
                const planWithoutSameOrigin = goal.currentPlan.filter(s => {
                    const superseded = s.status === 'pending'
                        && s.toolName === 'send_document'
                        && s.originStepId === step.id;
                    if (superseded) supersededPaths.push(String(s.toolArgs?.file_path ?? s.toolArgs?.path ?? ''));
                    return !superseded;
                });
                const { remaining: planWithoutSuperseded, supersededPaths: supersededByArtifact } =
                    GoalExecutionLoop.filterSupersededByLogicalArtifact(planWithoutSameOrigin, newSendSteps);
                supersededPaths.push(...supersededByArtifact);
                if (supersededPaths.length > 0) {
                    log.info(
                        `[AGENTLOOP-SEND-SUPERSEDE] goal=${goal.id} step=${step.id}` +
                        ` superseded="${supersededPaths.join(',')}"` +
                        ` reason=same_origin_or_logical_artifact`
                    );
                }
                const updatedPlan = [...planWithoutSuperseded, ...newSendSteps];
                // Issue 065d: o envio adiado injetado no plano é uma PROMESSA de entrega — registrá-la em
                // deliveryToolsEverPromised como faz o planejamento. Sem isto, um replan que derrubasse a etapa de
                // envio não acionava `delivery_not_silently_abandoned`: produção, goal ENADE (06/10) — o .md foi
                // registrado para envio, o replan final trocou o plano e o goal concluiu sem enviar o arquivo.
                this.goalStore.update(goal.id, {
                    currentPlan: updatedPlan,
                    deliveryToolsEverPromised: trackPromisedDeliveryTools(updatedPlan, goal.deliveryToolsEverPromised ?? []),
                });
                goal = this.goalStore.getById(goal.id)!;
                log.info(
                    `[AGENTLOOP-SEND] goal=${goal.id} step=${step.id}` +
                    ` deferred_injected=${newSendSteps.length}` +
                    ` deferred_skipped=${cycleResult.deferredSends.length - dedupedSends.length}` +
                    ` superseded=${supersededPaths.length}` +
                    ` reason=goal_execution_policy`
                );
            } else {
                log.info(
                    `[AGENTLOOP-SEND] goal=${goal.id} step=${step.id}` +
                    ` deferred_injected=0` +
                    ` deferred_skipped=${skippedAlreadySent || cycleResult.deferredSends.length}` +
                    ` reason=all_duplicates`
                );
            }
            // REMOVIDO (02/07/2026): este loop chamava trackArtifact() pra TODO
            // deferredSend, marcando em sentArtifacts arquivos que só foram AGENDADOS
            // (ainda não enviados de verdade). Isso conflava "agendado" com "enviado" no
            // mesmo Set — o loop de execução dos sends diferidos (mais abaixo, "agora que
            // achieved=true") checa `sentArtifacts.has(filePath)` pra decidir se pula o
            // send como duplicata; como o arquivo já constava ali (marcado aqui, cedo
            // demais), o send real nunca rodava — goal reportava success=true e
            // "delivered=1" sem o arquivo ter saído de fato. Reproduzido ao vivo em
            // 02/07 (usuário: "faltou me enviar o arquivo!"). A proteção que este loop
            // pretendia dar (evitar deliverable_check reagendar um arquivo já agendado)
            // agora é feita corretamente no próprio deliverable_check, checando
            // send_document pendente no currentPlan — não mais poluindo sentArtifacts.
            // DELIVERY-GUARD (entrega direta do AgentLoop, fora do plano) continua
            // marcando sentArtifacts corretamente via callback onArtifactDelivered.
        }
        if (cycleResult.deferredAudio) {
            if (sentArtifacts.has('__send_audio_delivered__')) {
                log.info('[DELIVERY-DEDUP] artifact="__send_audio_delivered__" reason=duplicate_in_plan_injection decision=skip');
            } else {
                const newAudioStep: PlanStep = {
                    id: `step_deferred_audio_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
                    description: 'Enviar resposta em áudio ao usuário',
                    resumoParaOUsuario: 'Enviar a resposta em áudio',
                    toolName: 'send_audio',
                    toolArgs: cycleResult.deferredAudio,
                    status: 'pending',
                    fallbackSteps: [],
                    originStepId: step.id,
                };
                const { remaining: planWithoutOldAudio, supersededCount } =
                    GoalExecutionLoop.reconcileDeferredAudio(goal.currentPlan, newAudioStep);
                const updatedPlan = [...planWithoutOldAudio, newAudioStep];
                this.goalStore.update(goal.id, {
                    currentPlan: updatedPlan,
                });
                goal = this.goalStore.getById(goal.id)!;
                log.info(`[AGENTLOOP-SEND] goal=${goal.id} step=${step.id} tool=send_audio deferred_injected=1 superseded=${supersededCount} reason=goal_execution_policy`);
            }
        }
        // ITEM4: rastreia writes por path para detectar duplicatas entre ciclos
        if ((step.toolName === 'write' || step.toolName === 'edit') && step.toolArgs?.path) {
            const writePath = String(step.toolArgs.path);
            const source = step.toolName === 'write' ? 'planner' : 'planner';
            const prior = writeTraceByPath.get(writePath);
            if (prior) {
                log.warn(
                    `[DUPLICATE-WRITE-TRACE] goal=${goal.id}` +
                    ` cycle=${totalCycles} path="${writePath}"` +
                    ` step=${step.id} source=${source}` +
                    ` prev_cycle=${prior.cycle} prev_step=${prior.step}`
                );
            } else {
                log.info(
                    `[DUPLICATE-WRITE-TRACE] goal=${goal.id}` +
                    ` cycle=${totalCycles} path="${writePath}"` +
                    ` step=${step.id} source=${source} prev_cycle=none`
                );
            }
            writeTraceByPath.set(writePath, { cycle: totalCycles, step: step.id, source });
        }
        goal = this.goalStore.getById(goal.id)!;
        await onProgress?.({ goalId: goal.id, cycle: totalCycles, event: 'tool_completed' });
        return { earlyReturn: false, goal, totalReplans, priorFeedback };
    }

    private async handlePartialOutcome(
        goal: Goal,
        step: PlanStep,
        cycleResult: CycleResult,
        totalReplans: number,
        priorFeedback: string | undefined,
        state: GoalExecutionState,
        sentArtifacts: Set<string>,
        trackArtifact: (fp: string) => void,
    ): Promise<StepOutcomeHandled> {
        // Sprint 0.6, Front B: preserva o blocker já classificado por
        // GoalEvaluator.evaluate() para auditoria/replan futuro. Usa recordBlocker
        // (não addBlocker) de propósito — 'partial' é retryável, o goal continua
        // 'executing'; addBlocker forçaria status='blocked' incorretamente.
        if (cycleResult.blocker) {
            this.goalStore.recordBlocker(goal.id, cycleResult.blocker);
        }
        // Retryável — registra como 'in_progress' e gasta uma repetição. Único ponto que desconta o retryBudget (S558).
        this.updateProgressModel(step, 'in_progress', cycleResult.output, state);
        this.goalStore.update(goal.id, {
            retryBudget: Math.max(0, goal.retryBudget - 1),
        });
        goal = this.goalStore.getById(goal.id)!;
        // CORREÇÃO 2 (S10-PARTIAL), REMOVIDA em 17/08/2026: este bloco marcava em
        // sentArtifacts todo artefato presente em cycleResult.deferredSends quando o
        // outcome do step caía para 'partial' — mesma premissa que o histórico do teste S10
        // (S10_SentArtifacts_DeliveryGuard.test.ts) já documentou como incorreta e removeu do
        // caminho 'success' em 02/07/2026: deferredSends é populado por deferSendDocument()
        // (intercept de send_document sob reason=goal_execution_policy em AgentLoop.ts) — por
        // definição um artefato AGENDADO para envio controlado pós-validação, nunca um artefato
        // já ENTREGUE. O comentário original supunha que este bloco cobria "DELIVERY-GUARD
        // entregou mas o callback onArtifactDelivered falhou silenciosamente" — premissa
        // estruturalmente impossível: onArtifactDelivered (entrega real, ver AgentLoop.ts
        // "CORREÇÃO 1") é um callback inteiramente separado de deferSendDocument/deferredSends,
        // nunca alimenta esse array.
        //
        // Por só existir aqui (em 'partial', nunca corrigida junto com 'success' porque o regex
        // do teste S10 prendia o padrão de código exato do bloco antigo, não a classe do bug),
        // este gêmeo sobreviveu 1+ mês sem detecção e causou falha real de entrega (achado ao
        // vivo, goal_1786897254318_i6lzp, 16/08/2026, "qual o valor do dolar hoje?"): o primeiro
        // ciclo do step 'agentloop' escreveu e deferiu o envio do arquivo real
        // (tmp/cotacao_dolar.txt), mas teve outcome rebaixado para 'partial' por
        // SEMANTIC-MISMATCH; este bloco marcou o arquivo como "já enviado" antes de qualquer
        // envio real acontecer. Consequência em cascata: (1) o retry bem-sucedido do mesmo step
        // não reinjetou o send como pending step (dedup contra sentArtifacts); (2) no despacho
        // final, resolveArtifactPathFromEvidence() encontrou corretamente o path real em
        // goal.attempts, mas o próprio guard `!sentArtifacts.has(evidencePath)` bloqueou a
        // correção, por já constar como "enviado"; (3) sobrou apenas o send_document original do
        // plano, com o file_path não verificado que RiskAnalyzer inferiu de um step 'write'
        // irmão ainda não executado — esse arquivo nunca existiu no path esperado, e o goal
        // terminou success=false apesar do conteúdo já estar pronto e correto.
        return { earlyReturn: false, goal, totalReplans, priorFeedback };
    }

    private async handleNeedsAuthOutcome(
        goal: Goal,
        step: PlanStep,
        cycleResult: CycleResult,
        totalCycles: number,
        totalReplans: number,
        priorFeedback: string | undefined,
        onProgress: ProgressCallback | undefined,
    ): Promise<StepOutcomeHandled> {
        const txnId = cycleResult.authOptions
            ?.find(o => o.value?.startsWith('auth:'))
            ?.value?.split(':').slice(2).join(':');

        // DEVELOPER/GOD mode: auto-aprovar exec_command sem confirmação por chamada.
        // isDestructive() ainda bloqueia comandos perigosos em qualquer modo.
        // Com transação aberta, a ação não rodou e a pessoa precisa decidir: o portão que a criou já levou o modo em conta, e
        // apagar dado do usuário pede confirmação em todos (ADR-028). Marcar como feito diria que ela aconteceu.
        if (!txnId && permissionRegistry.can('auto_approve_exec')) {
            log.info(`[GoalLoop] needs_auth auto-approved (mode=${permissionRegistry.getMode()}) goal=${goal.id}`);
            // 'finalize': executeStep() já gravou um attempt 'failure' para este
            // step (o bloqueio de permissão que originou este outcome) — a
            // auto-aprovação resolve esse bloqueio no mesmo ciclo, sem uma segunda
            // execução real distinta. Corrige o attempt existente para 'success' em
            // vez de acrescentar um segundo, contraditório (Sprint 0.8.3, achado
            // residual 2).
            this.markStepDone(goal, step, cycleResult.output ?? '', 'finalize');
            goal = this.goalStore.getById(goal.id)!;
            return { earlyReturn: false, goal, totalReplans, priorFeedback };
        }

        // Pausa e aguarda confirmação do usuário
        // Sprint 0.8 (achados L02d/L12/L13): preserva o blocker já classificado por
        // GoalEvaluator — mesmo padrão dos branches 'partial'/'failed'/deferred send
        // corrigidos na Sprint 0.6. Só neste ramo SAFE, nunca no auto-aprovado acima:
        // ali a tool não foi de fato bloqueada.
        if (cycleResult.blocker) {
            this.goalStore.recordBlocker(goal.id, cycleResult.blocker);
        }
        await onProgress?.({ goalId: goal.id, cycle: totalCycles, event: 'blocked', message: 'Aguardando autorização' });
        // Sprint 0.11 (achado do Laboratório Cognitivo, newclaw-cortex/C1.5): `requiresAuth`
        // era setado 'false' em create() (GoalOrchestrator.ts) e NUNCA setado 'true' em
        // nenhum outro ponto do runtime — mesmo aqui, onde um `pendingTxnId` real é gravado
        // porque o goal está de fato aguardando autorização. `requires_auth` ficava sempre 0
        // no banco, dissociado de `pending_txn_id` (achado com dado real: 40/442 goals com
        // pendingTxnId e requires_auth=0). `requiresAuth` volta a `false` em resumeGoal()
        // (linha ~290) e em abortGoalFromAuth() (GoalOrchestrator.ts), os dois pontos que já
        // limpam `pendingTxnId`.
        this.goalStore.update(goal.id, {
            status: 'blocked',
            pendingTxnId: txnId,
            requiresAuth: true,
        });
        const aviso = GoalExecutionLoop.avisoAntesDeAprovar(goal, txnId ? this.workflowEngine?.getTransaction(txnId) : undefined);
        const goalResult = this.buildResult(goal, false, totalCycles, totalReplans,
            aviso + (cycleResult.output || 'Aguardando sua autorização para prosseguir.'));
        return { earlyReturn: true, result: { ...goalResult, authOptions: cycleResult.authOptions } };
    }

    private async handleNeedsDependencyOutcome(
        goal: Goal,
        step: PlanStep,
        cycleResult: CycleResult,
        totalCycles: number,
        totalReplans: number,
        priorFeedback: string | undefined,
        onProgress: ProgressCallback | undefined,
    ): Promise<StepOutcomeHandled> {
        // Sprint 0.8 (achados L02d/L12/L13): preserva o blocker 'missing_tool' que
        // motivou a injeção do step de instalação — mesmo padrão do branch 'blocked'.
        if (cycleResult.blocker) {
            this.goalStore.recordBlocker(goal.id, cycleResult.blocker);
        }
        const depInfo = cycleResult.depInfo!;
        const installKey = `install_dep_${depInfo.name}`;

        this.goalStore.addStrategyTried(goal.id, installKey);
        goal = this.goalStore.getById(goal.id)!;

        const installStepId = `install_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
        // Resolve o comando just-in-time, pela plataforma REAL detectada — nunca usa
        // depInfo.installCmd diretamente (histórico: sempre apt/Linux, executaria
        // "sudo apt install..." também num Windows). Sem comando seguro para este SO,
        // resolvedCommand fica undefined e o step cai no caminho manual/permission-gated
        // (toolName undefined) mesmo em modo DEVELOPER/GOD — nunca cria exec_command
        // vazio nem assume que a instalação ocorreu.
        const resolvedCommand = resolveInstallCommand(depInfo, this.capRegistry.getOSSync());
        const autoInstall = permissionRegistry.can('install_dependencies') && resolvedCommand !== undefined;
        const installStep: PlanStep = {
            id: installStepId,
            description: autoInstall
                ? `Instalar '${depInfo.name}' necessário para continuar: ${resolvedCommand}`
                : `Instalar '${depInfo.name}' necessário para continuar (sem comando automático seguro para este sistema operacional — ${depInfo.manualInstructions})`,
            // DEVELOPER/GOD com comando resolvido: toolName explícito → exec_command direto
            // (sem auth gate do WorkflowEngine). Sem comando resolvido (SO sem entrada
            // segura) OU modo SAFE: sem toolName → AgentLoop processa → WorkflowEngine
            // pede confirmação / orienta instalação manual.
            toolName: autoInstall ? 'exec_command' : undefined,
            toolArgs: autoInstall ? { command: resolvedCommand } : undefined,
            status: 'pending',
            fallbackSteps: [],
        };
        if (autoInstall) {
            log.info(`[GoalLoop] needs_dependency auto-install approved (mode=${permissionRegistry.getMode()}): ${depInfo.name}`);
        } else if (resolvedCommand === undefined) {
            log.info(`[GoalLoop] needs_dependency: sem comando de instalação seguro para este SO (dep=${depInfo.name}) — caminho manual/AgentLoop`);
        }

        // RFC-003 Sprint D — Validação: quando a instalação é automática E a entrada declara um
        // comando de verificação (depInfo.verifyCmd, hoje só populado para 'ffmpeg', nunca
        // adivinhado para as demais), injeta um step de verificação logo após o de instalação.
        // OperationalKnowledge.captureFromGoal() exige a evidência desse step (id prefixado
        // 'verify_', sucesso real) antes de creditar aprendizado — fecha a lacuna que o próprio
        // captureFromGoal() já documentava ("não é prova formal de causalidade"). Sem verifyCmd
        // declarado, nenhum step novo é injetado — comportamento idêntico ao anterior a esta Sprint.
        const verifyStepId = `verify_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
        const verifyStep: PlanStep | null = (autoInstall && depInfo.verifyCmd)
            ? {
                id: verifyStepId,
                description: `Verificar que '${depInfo.name}' foi instalado corretamente: ${depInfo.verifyCmd}`,
                toolName: 'exec_command',
                toolArgs: { command: depInfo.verifyCmd },
                status: 'pending',
                fallbackSteps: [],
            }
            : null;
        if (verifyStep) {
            log.info(`[GoalLoop] dep='${depInfo.name}' com verifyCmd declarado — injetando step de verificação=${verifyStepId}`);
        }

        // Reconstrói o plano: steps já concluídos + installStep + verifyStep (se houver) + step
        // que falhou + resto
        const updatedPlan: PlanStep[] = [
            ...goal.currentPlan.filter(s => s.status === 'completed'),
            installStep,
            ...(verifyStep ? [verifyStep] : []),
            step,
            ...this.getPendingSteps(goal.currentPlan).filter(s => s.id !== step.id),
        ];

        this.goalStore.update(goal.id, { currentPlan: updatedPlan });
        goal = this.goalStore.getById(goal.id)!;

        log.info(`[GoalLoop] dep='${depInfo.name}' missing — injected install step=${installStepId}`);
        await onProgress?.({
            goalId: goal.id,
            cycle: totalCycles,
            event: 'replanning',
            message: `Dependência '${depInfo.name}' não encontrada — vou instalar antes de continuar`,
        });
        return { earlyReturn: false, goal, totalReplans, priorFeedback };
    }

    private async handleBlockedOutcome(
        goal: Goal,
        step: PlanStep,
        cycleResult: CycleResult,
        totalCycles: number,
        totalReplans: number,
        priorFeedback: string | undefined,
        state: GoalExecutionState,
        onProgress: ProgressCallback | undefined,
    ): Promise<StepOutcomeHandled> {
        if (!cycleResult.blocker) return { earlyReturn: false, goal, totalReplans, priorFeedback };

        this.goalStore.addBlocker(goal.id, cycleResult.blocker);
        this.recordFailedStrategy(step, cycleResult.blocker.description, goal.id, state);
        this.updateProgressModel(step, 'failed', cycleResult.blocker.description, state);
        goal = this.goalStore.getById(goal.id)!;

        await onProgress?.({ goalId: goal.id, cycle: totalCycles, event: 'replanning', message: cycleResult.blocker.description });

        // ADR-047 (D1-a): recusa de argumento no despacho não é evidência sobre a ferramenta — nada rodou. Fica no goal
        // (attempt e blocker), não na ReflectionMemory: duas recusas bastavam para findHardConstraints acusar a ferramenta de
        // "falhou em 100%" para todos os goals seguintes. Vale também para a recusa repetida, que o GoalEvaluator classifica como
        // `repeated_tool_call` — por isso a decisão lê a marca da tentativa, não só o tipo do blocker.
        const tentativaDoPasso = goal.attempts.findLast(a => a.planStepId === step.id && a.toolName === (step.toolName ?? 'agentloop'));
        const recusadaNoDespacho = cycleResult.blocker.kind === 'invalid_args' || tentativaDoPasso?.argumentosRecusados === true;
        // Registra falha na ReflectionMemory para aprendizado futuro
        // S2a: failureType=cycleResult.blocker.kind — já é um BlockerKind tipado,
        // vindo direto do objeto blocker. Zero inferência: é o dado real do call site.
        if (!recusadaNoDespacho) this.reflectionMemory.record({
            userInput: goal.userIntent,
            intent: goal.objective.slice(0, 100),
            toolUsed: step.toolName ?? 'unknown',
            approved: false,
            reason: cycleResult.blocker.description,
            confidence: cycleResult.confidence,
            pattern: `tool_${step.toolName ?? cycleResult.blocker.kind}`,
            suggestedFix: cycleResult.blocker.suggestedActions[0],
            outcome: 'failure',
            failureType: cycleResult.blocker.kind,
        });

        // Verificar se ainda tem replan budget
        if (goal.replanBudget <= 0) {
            goal = await this.entregarProntosAntesDaFalha(goal, totalCycles, state);
            this.goalStore.setStatus(goal.id, 'failed');
            const explanation = this.gracefulDelivery.buildFailureMessage(goal, state.cognitiveContext);
            await onProgress?.({ goalId: goal.id, cycle: totalCycles, event: 'failed', message: explanation });
            return { earlyReturn: true, result: this.buildResult(goal, false, totalCycles, totalReplans, explanation, state.saidasCompletas) };
        }


        // Replan com Espiral (Q1 + Q2 envolvem cada replanejamento)
        this.goalStore.update(goal.id, {
            status: 'replanning',
            replanBudget: goal.replanBudget - 1,
        });
        this.goalStore.addStrategyTried(goal.id,
            step.description + (step.toolName ? ` via ${step.toolName}` : ''));

        priorFeedback = cycleResult.blocker?.description;
        goal = await this.planWithSpiral(goal, cycleResult.blocker!, priorFeedback, totalReplans + 1, state);
        totalReplans++;
        return { earlyReturn: false, goal, totalReplans, priorFeedback };
    }

    private async handleFailedOutcome(
        goal: Goal,
        step: PlanStep,
        cycleResult: CycleResult,
        totalCycles: number,
        totalReplans: number,
        state: GoalExecutionState,
        onProgress: ProgressCallback | undefined,
    ): Promise<StepOutcomeHandled> {
        // Sprint 0.6, Front B: preserva o blocker classificado por GoalEvaluator
        // antes desta falha ser tratada como terminal — sem isso, goal.blockers
        // ficava vazio mesmo em falhas definitivas (esgotamento de budget).
        if (cycleResult.blocker) {
            this.goalStore.recordBlocker(goal.id, cycleResult.blocker);
        }
        this.goalStore.setStatus(goal.id, 'failed');
        // Issue 055: recordBlocker gravou no store; a mensagem abaixo lê `goal.blockers` — sem reload,
        // um bloqueio registrado AGORA (falha na 1ª tentativa, sem retry antes) não aparecia nela.
        // Mesmo padrão da issue 050.
        goal = this.goalStore.getById(goal.id) ?? goal;
        this.recordFailedStrategy(step, cycleResult.output ?? 'step falhou', goal.id, state);
        this.updateProgressModel(step, 'failed', cycleResult.output, state);
        // cycleResult.output carrega o motivo específico quando existe (ex: dep install falhou →
        // instrução manual). Entra como FATO de entrada; quem compõe a mensagem é a autoridade única.
        goal = await this.entregarProntosAntesDaFalha(goal, totalCycles, state);
        const explanation = this.gracefulDelivery.buildFailureMessage(goal, state.cognitiveContext, cycleResult.output);
        await onProgress?.({ goalId: goal.id, cycle: totalCycles, event: 'failed', message: explanation });
        return { earlyReturn: true, result: this.buildResult(goal, false, totalCycles, totalReplans, explanation, state.saidasCompletas) };
    }

    // ── ARCH-020 (Incremento 2): fases do corpo pré-switch de runLoopInternal() ─────────────

    /**
     * ARCH-020 (S24, Incremento 2): dispara quando `readyToValidate` é true — todos os steps
     * pendentes já foram executados (ou só resta `send_document`). Roda `validateGoalCompletion()`
     * (checklist determinístico — incluindo o bypass estrutural, ARCH-018 — e, se necessário,
     * LLM) e delega para `runValidationAchievedPhase()` ou `runValidationNotAchievedPhase()`
     * conforme o resultado.
     */
    private async runValidationPhase(
        goal: Goal,
        totalCycles: number,
        totalReplans: number,
        priorFeedback: string | undefined,
        state: GoalExecutionState,
        channelContext: ChannelContext,
        onProgress: ProgressCallback | undefined,
        sentArtifacts: Set<string>,
        trackArtifact: (fp: string) => void,
        audioDeliveredKey: string,
        semProgressoNoUltimoReplano = false,
    ): Promise<ValidationPhaseResult> {
        // Todos os steps concluídos — LLM valida se o objetivo foi realmente atingido
        log.info(`[GoalLoop] goal=${goal.id} all steps completed — running LLM validation`);
        log.info(`[GOAL-LIFECYCLE] goal=${goal.id} session=${goal.sessionKey} state=validating cycle=${totalCycles} timestamp=${Date.now()}`);
        await onProgress?.({ goalId: goal.id, cycle: totalCycles, event: 'tool_completed', message: 'Validando conclusão...' });

        const activeMilestone = goal.isConstruction && goal.roadmap && goal.roadmap.length > 0
            ? goal.roadmap[goal.currentMilestoneIndex ?? 0]
            : undefined;

        // ARCH-018 (S18/reabertura): o bypass estrutural (goal cujo único trabalho restante é
        // despachar send_document para arquivo(s) que já existem no disco — o validador por LLM
        // nunca confirma "foi enviado" porque o envio só acontece DEPOIS de achieved=true, Fix
        // #1 acima; reproduzido ao vivo em 09/07, ver project_session_bugs_jul2026_ap) deixou de
        // ser um `if` solto aqui — agora é o critério `pending_send_verified_on_disk`
        // (auto-injetado por `ensureDeliverySuccessCriteria`, avaliado em `evaluateCriteria()`),
        // consultado como qualquer outro critério dentro de `validateGoalCompletion()`. Efeito
        // colateral desejado (não um bug): se o goal tiver OUTROS critérios ainda não
        // cumpridos, eles agora são considerados — antes, o bypass pulava
        // `validateGoalCompletion()` inteiro e os ignorava.
        const validation = await this.validateGoalCompletion(goal, activeMilestone, state);

        if (validation.achieved) {
            return this.runValidationAchievedPhase(
                goal, validation, totalCycles, totalReplans, priorFeedback, state, channelContext, onProgress,
                sentArtifacts, trackArtifact,
            );
        }
        return this.runValidationNotAchievedPhase(
            goal, validation, totalCycles, totalReplans, priorFeedback, state, onProgress, sentArtifacts, audioDeliveredKey,
            semProgressoNoUltimoReplano,
        );
    }

    /**
     * ARCH-020 (S24, Incremento 2): `validation.achieved === true` — ou avança para o próximo
     * marco de um goal de construção (continueLoop), ou despacha os `send_document` diferidos
     * e encerra o goal (earlyReturn). Extraído sem mudar lógica.
     */
    private async runValidationAchievedPhase(
        goal: Goal,
        validation: Awaited<ReturnType<typeof this.validateGoalCompletion>>,
        totalCycles: number,
        totalReplans: number,
        priorFeedback: string | undefined,
        state: GoalExecutionState,
        channelContext: ChannelContext,
        onProgress: ProgressCallback | undefined,
        sentArtifacts: Set<string>,
        trackArtifact: (fp: string) => void,
    ): Promise<ValidationPhaseResult> {
        if (goal.isConstruction && goal.roadmap && (goal.currentMilestoneIndex ?? 0) < goal.roadmap.length - 1) {
            const prevMilestone = goal.roadmap[goal.currentMilestoneIndex ?? 0];
            const nextIndex = (goal.currentMilestoneIndex ?? 0) + 1;
            const nextMilestone = goal.roadmap[nextIndex];
            log.info(`[GoalLoop] milestone ${goal.currentMilestoneIndex} achieved: "${prevMilestone}". Advancing to milestone ${nextIndex}: "${nextMilestone}"`);

            await onProgress?.({
                goalId: goal.id,
                cycle: totalCycles,
                event: 'replanning',
                message: `✅ *Marco Concluído:* ${prevMilestone}\n\n👉 *Próximo Marco:* ${nextMilestone}`
            });

            // Avança o marco e limpa o plano atual para forçar replanejamento para o novo marco — menos os envios adiados
            // ainda pendentes. Rodada 5 com o Qwen4 (18/12/2026): o plano zerado apagava o send_document adiado do marco
            // concluído (os adiados só rodam no fim do objetivo); de 3 arquivos pedidos, a pessoa recebeu 1 e a resposta
            // dizia 3. Mesmo mecanismo do replano (issue 065f).
            // O marco de origem vai junto: o arquivo do marco concluído não pode fechar o marco novo pelo atalho de disco.
            const enviosDoMarcoConcluido = GoalExecutionLoop.pendingDeferredSends(goal.currentPlan, [], goal.sentArtifacts ?? [])
                .map(s => ({ ...s, levadoDoMarco: s.levadoDoMarco ?? (goal.currentMilestoneIndex ?? 0) }));
            this.goalStore.update(goal.id, {
                currentMilestoneIndex: nextIndex,
                currentPlan: enviosDoMarcoConcluido,
                marcoIniciadoEm: Date.now(),
            });
            goal = this.goalStore.getById(goal.id)!;

            // Planeja os steps para o próximo marco
            const q1Context = await this.contextualize(goal, totalCycles, undefined);
            const capSummary = await this.capRegistry.getCapabilitySummary();

            const planResult = await this.planner.plan(goal, q1Context ?? '', capSummary, nextMilestone);

            // Permite atualizar o roadmap se o planner retornou um ajustado
            goal = this.aplicarRoadmapAjustado(goal, planResult.adjustedRoadmap, 'milestone planning transition');

            let initialPlan = planResult.steps;

            // Q2: Análise de Riscos para o novo plano
            if (this.isComplexPlan(initialPlan)) {
                const riskReport = await this.riskAnalyzer.analyze(goal, initialPlan, this.planner.getAvailableSkills());
                if (riskReport.blocked) {
                    log.warn(`[GoalLoop] Q2 BLOCKED milestone goal=${goal.id}: ${riskReport.blockReason}`);
                    this.goalStore.setStatus(goal.id, 'failed');
                    return {
                        action: 'earlyReturn',
                        result: this.buildResult(goal, false, totalCycles, totalReplans,
                            riskReport.blockReason ?? 'Plano inviável detectado para o marco.', state.saidasCompletas),
                    };
                }
                initialPlan = riskReport.planAdjusted ? riskReport.adjustedPlan : initialPlan;
            }

            const enviosMantidos = GoalExecutionLoop.pendingDeferredSends(enviosDoMarcoConcluido, initialPlan, goal.sentArtifacts ?? []);
            if (enviosMantidos.length > 0) {
                initialPlan = [...initialPlan, ...enviosMantidos];
                log.info(`[DELIVERY-CARRY] goal=${goal.id} carried="${enviosMantidos.map(s => String(s.toolArgs?.file_path ?? s.toolArgs?.path ?? (s.toolName === 'send_audio' ? '__send_audio__' : ''))).join(',')}" reason=pending_deferred_send_kept_across_milestone`);
            }

            // Code-review (18/12/2026): os critérios do marco novo. Antes ficavam os do marco anterior — já cumpridos — e o juiz
            // do marco novo os recebia como "cumprido" (blocoDosCriteriosDoPlano); os de entrega já cumpridos ainda podiam fechar
            // o marco novo pelo atalho sem LLM. Mesma composição do replano.
            const promessasDoMarco = trackPromisedDeliveryTools(initialPlan, goal.deliveryToolsEverPromised ?? []);
            const criteriosDoMarco = ensureDeliveryNotAbandonedCriterion(
                detectAbandonedDeliveryTools(promessasDoMarco, initialPlan, goal.sentArtifacts ?? []),
                ensureDeliverySuccessCriteria(initialPlan, GoalExecutionLoop.criteriosDoPlanoNovo(goal.successCriteria ?? [], planResult.successCriteria ?? [], 'marco_novo', initialPlan)),
            );
            log.info(`[GoalLoop] successCriteria do marco ${nextIndex}: ${criteriosDoMarco.map(c => `${c.id}(${c.check})`).join(', ') || '(nenhum)'}`);

            this.goalStore.update(goal.id, {
                currentPlan: initialPlan,
                status: 'executing',
                cycleFocus: planResult.strategy || undefined,
                successCriteria: criteriosDoMarco,
                deliveryToolsEverPromised: promessasDoMarco,
                // Plano novo, orçamento inteiro — o mesmo que o replano faz em planWithSpiral (S558).
                retryBudget: GOAL_LIMITS.MAX_RETRY_BUDGET,
                ...GoalExecutionLoop.skillsDoPlanoAdotado(planResult),
                // Sprint de Provenance: avanço de marco gera um plano inteiramente novo (nova
                // chamada de `GoalPlanner.plan()`), estruturalmente idêntico a um replan mesmo
                // sem passar por `planWithSpiral` — os `id`s de step do marco anterior podem
                // colidir com os do novo. Mesma razão do incremento em `planWithSpiral`.
                planGeneration: (goal.planGeneration ?? 0) + 1,
            });
            goal = this.goalStore.getById(goal.id)!;
            return { action: 'continueLoop', goal, totalReplans, priorFeedback };
        }

        // Fix #1 + P3-DEDUP: executa steps de send_document diferidos,
        // agora que achieved=true. Verifica sentArtifacts ANTES de executar
        // para garantir 1 artefato = 1 entrega mesmo após múltiplos replans.
        const deferredSends = this.getPendingSteps(goal.currentPlan, 'send_document');
        let failedSends = 0;
        for (const sendStep of deferredSends) {
            let filePath = String(sendStep.toolArgs?.file_path ?? sendStep.toolArgs?.path ?? '');
            // Correção estrutural (achado replan/pivot 2026-07-12, goals reais no
            // Windows: 09/07, 10/07 x2, 12/07 — mesma assinatura repetida): o plano
            // pode chegar aqui com um file_path desatualizado se a estratégia pivotou
            // no meio da execução (ex.: falha de "bash script.sh" sem WSL funcional
            // levou o agente a trocar de HTML/Reveal.js para geração de .pptx via
            // python-pptx) sem que o step de send_document já agendado fosse
            // atualizado. Resultado sem esta correção: "Objetivo validado" (o
            // artefato real existe e foi confirmado) mas a entrega falha com
            // "arquivo não encontrado" porque aponta para um nome que nunca existiu.
            // Corrige SOMENTE quando há exatamente 1 artefato real (confirmado pela
            // própria validação do goal, não um palpite por extensão) ainda não
            // enviado — evidência concreta, sem ambiguidade; caso contrário mantém o
            // comportamento antigo (falha com mensagem clara) em vez de adivinhar.
            if (filePath) {
                const { resolved: requestedResolved } = resolvePath(filePath);
                if (!fs.existsSync(requestedResolved)) {
                    const candidates = (validation.artifactPaths ?? [])
                        .filter(p => p !== filePath && !GoalExecutionLoop.hasLogicalArtifact(sentArtifacts, p) && fs.existsSync(resolvePath(p).resolved));
                    if (candidates.length === 1) {
                        log.warn(
                            `[SEND-PATH-CORRECTED] goal=${goal.id}` +
                            ` requested="${filePath}"` +
                            ` corrected="${candidates[0]}"` +
                            ` reason=requested_file_missing_single_validated_artifact_found`
                        );
                        sendStep.toolArgs = { ...sendStep.toolArgs, file_path: candidates[0] };
                        filePath = candidates[0];
                    } else {
                        // Achado real (goal_1785451137648_rf6nv, 30/07/2026): RiskAnalyzer pode
                        // inferir este file_path de um step 'write' IRMÃO no mesmo batch de plano
                        // (ver RiskAnalyzer.ts "file_path inferred from prior write") sem nunca
                        // confirmar que aquele write realmente rodou com sucesso — e este
                        // send_document, uma vez diferido, só é despachado bem depois, atravessando
                        // replans que podem ter abandonado aquele write sem executá-lo. O caso
                        // acima (validation.artifactPaths) já resolve quando a própria validação do
                        // goal aponta exatamente 1 artefato alternativo; quando isso não é
                        // suficiente (0 ou >1 candidatos), resolveArtifactPathFromEvidence() busca
                        // em goal.attempts reais (result='success', producedArtifactPaths
                        // verificados em disco) — mesma fonte de verdade que RiskAnalyzer já usa
                        // pra replan, só que consultada de novo aqui, no momento real do despacho,
                        // em vez de confiar numa inferência de tempo de planejamento que pode ter
                        // ficado obsoleta.
                        //
                        // Tenta primeiro COM a descrição do step (mais preciso quando o goal produz
                        // vários artefatos de tipos diferentes de verdade) — mas se isso não resolver,
                        // tenta de novo só com goal.userIntent (sem a descrição do step). Achado ao
                        // escrever o teste desta correção (S163): a PRÓPRIA descrição do step que
                        // falhou ("Enviar o documento...") pode carregar a mesma inferência de tipo
                        // equivocada que gerou o file_path errado em primeiro lugar (ex.: a palavra
                        // "documento" infere .docx via inferExpectedExtensions, mesmo quando o
                        // artefato real e correto é .txt) — nesse caso, a descrição do step é parte
                        // do problema, não deveria continuar restringindo a busca pela correção.
                        const evidencePath = resolveArtifactPathFromEvidence(goal, String(sendStep.description ?? ''))
                            ?? resolveArtifactPathFromEvidence(goal, '');
                        if (evidencePath && evidencePath !== filePath && !sentArtifacts.has(evidencePath) && fs.existsSync(resolvePath(evidencePath).resolved) && !GoalExecutionLoop.hasLogicalArtifact(sentArtifacts, evidencePath)) {
                            log.warn(
                                `[SEND-PATH-CORRECTED] goal=${goal.id}` +
                                ` requested="${filePath}"` +
                                ` corrected="${evidencePath}"` +
                                ` reason=requested_file_missing_evidence_based_fallback`
                            );
                            sendStep.toolArgs = { ...sendStep.toolArgs, file_path: evidencePath };
                            filePath = evidencePath;
                        }
                    }
                }
            }
            // Defesa em profundidade: skip se já enviado nesta sessão de goal (mesmo artefato lógico)
            if (filePath && GoalExecutionLoop.hasLogicalArtifact(sentArtifacts, filePath)) {
                log.info(
                    `[DELIVERY-DEDUP] goal=${goal.id}` +
                    ` artifact="${filePath}"` +
                    ` reason=already_sent_in_goal_session` +
                    ` existing_delivery=sent` +
                    ` decision=skip`
                );
                this.markStepDone(goal, sendStep, '[DEDUP] já entregue nesta sessão');
                goal = this.goalStore.getById(goal.id)!;
                continue;
            }
            const sendResult = await this.executeStep(goal, sendStep, channelContext, totalCycles, state);
            goal = this.goalStore.getById(goal.id)!;
            const sendOk = sendResult.outcome === 'success';
            log.info(
                `[DEFERRED-SEND] goal=${goal.id}` +
                ` artifact="${filePath}"` +
                ` result=${sendResult.outcome}`
            );
            if (sendOk) {
                this.markStepDone(goal, sendStep, sendResult.output ?? '', 'skip');
                goal = this.goalStore.getById(goal.id)!;
                if (filePath) {
                    trackArtifact(filePath);
                    log.info(`[DELIVERY-REGISTRY] artifact="${filePath}" goal=${goal.id} status=delivered`);
                }
            } else {
                failedSends++;
                // Sprint 0.6, Front B: preserva o blocker classificado por
                // GoalEvaluator dentro de executeStep() — causa raiz exata do
                // `blockers=[]` observado no goal real "ykpko" (Sprint 0.5): a
                // falha de um send_document diferido pós-validação nunca
                // propagava seu blocker.
                if (sendResult.blocker) {
                    this.goalStore.recordBlocker(goal.id, sendResult.blocker);
                    goal = this.goalStore.getById(goal.id)!;
                }
            }
        }
        // FIX #2: também executa o único send_audio pendente (adiado do AgentLoop ou do plano),
        // sempre após achieved=true e substituindo versões antigas.
        const deferredAudios = this.getPendingSteps(goal.currentPlan, 'send_audio');
        let hasAudioDelivery = false;
        if (deferredAudios.length > 0) {
            const audioDeliveredKey = '__send_audio_delivered__';
            for (let i = 0; i < deferredAudios.length - 1; i++) {
                this.markStepDone(goal, deferredAudios[i], '[DEDUP] substituído por áudio mais recente');
                goal = this.goalStore.getById(goal.id)!;
            }
            let latestAudioStep = deferredAudios[deferredAudios.length - 1];
            // D1 (16/12/2026): o áudio fala a MESMA resposta que o texto final mostra — a validada (respostaDoObjetivo).
            // O texto que o agente pôs no send_audio nunca passou pelo juiz (VPS, 16/12: o juiz recusou 2 de 16 afirmações
            // do texto e o áudio, outro texto, saiu inteiro). Sem resposta de etapa, fica o texto do próprio passo de áudio,
            // que também vira a mensagem escrita (S462). Voz e conversão para fala não mudam (send_audio, ADR-044).
            const textoAnterior = typeof latestAudioStep.toolArgs?.text === 'string' ? latestAudioStep.toolArgs.text : '';
            const resposta = GoalExecutionLoop.respostaDoObjetivo(goal, GoalExecutionLoop.etapaDoAudio(latestAudioStep), state.saidasCompletas)
                ?? GoalExecutionLoop.respostaDasConsultas(goal, validation.summary, state.saidasCompletas);
            log.info(`[RESPOSTA-UNICA] goal=${goal.id} step=${latestAudioStep.id} origem=${resposta ? 'resposta_validada' : 'texto_do_passo_de_audio'}` +
                ` chars=${(resposta ?? textoAnterior).length} texto_do_agente_chars=${textoAnterior.length} substituido=${!!resposta && resposta !== textoAnterior}`);
            if (resposta && resposta !== textoAnterior) {
                const comResposta: PlanStep = { ...latestAudioStep, toolArgs: { ...(latestAudioStep.toolArgs ?? {}), text: resposta } };
                this.goalStore.update(goal.id, { currentPlan: goal.currentPlan.map(s => (s.id === comResposta.id ? comResposta : s)) });
                goal = this.goalStore.getById(goal.id)!;
                latestAudioStep = comResposta;
            }
            if (sentArtifacts.has(audioDeliveredKey)) {
                log.info(`[DELIVERY-DEDUP] goal=${goal.id} artifact="${audioDeliveredKey}" reason=already_sent_in_goal_session decision=skip`);
                this.markStepDone(goal, latestAudioStep, '[DEDUP] áudio já entregue nesta sessão');
                goal = this.goalStore.getById(goal.id)!;
            } else {
                hasAudioDelivery = true;
                const audioResult = await this.executeStep(
                    goal, latestAudioStep, channelContext, totalCycles, state,
                    undefined, () => sentArtifacts.has(audioDeliveredKey),
                );
                goal = this.goalStore.getById(goal.id)!;
                const audioOk = audioResult.outcome === 'success';
                log.info(`[DEFERRED-SEND] goal=${goal.id} artifact="${audioDeliveredKey}" result=${audioResult.outcome}`);
                if (audioOk) {
                    this.markStepDone(goal, latestAudioStep, audioResult.output ?? '', 'skip');
                    goal = this.goalStore.getById(goal.id)!;
                    trackArtifact(audioDeliveredKey);
                    goal = this.goalStore.getById(goal.id)!;
                    log.info(`[DELIVERY-REGISTRY] artifact="${audioDeliveredKey}" goal=${goal.id} status=delivered`);
                } else {
                    failedSends++;
                    if (audioResult.blocker) {
                        this.goalStore.recordBlocker(goal.id, audioResult.blocker);
                        goal = this.goalStore.getById(goal.id)!;
                    }
                }
            }
        }
        const totalDeliveries = deferredSends.length + (hasAudioDelivery ? 1 : 0);
        // FIX #2: não marcar goal como completed se algum envio (documento ou áudio) falhou
        const allSendsOk = totalDeliveries === 0 || failedSends === 0;
        const deliveredArtifacts = deferredSends
            .filter((_, i) => i < deferredSends.length - failedSends)
            .map(s => String(s.toolArgs?.file_path ?? '(unknown)'));
        log.info(`[GOAL-COMPLETE-CHECK] goal=${goal.id} validation_ok=true all_sends_ok=${allSendsOk} deferred_sends=${totalDeliveries} failed_sends=${failedSends} final_state=${allSendsOk ? 'completed' : 'failed'}`);

        // FIX E: [DELIVERY-DECISION] — documenta a decisão de encerramento
        log.info(
            `[DELIVERY-DECISION] goal=${goal.id}` +
            ` artifact="${deliveredArtifacts.join(',') || '(none)'}"` +
            ` delivered=${allSendsOk}` +
            ` validation=true` +
            ` completed=${allSendsOk}` +
            ` continue_execution=false` +
            ` reason=${allSendsOk ? 'goal_satisfied' : 'send_failed'}`
        );
        // FIX F: [GOAL-SATISFACTION] — estado final de satisfação do objetivo
        log.info(
            `[GOAL-SATISFACTION] goal=${goal.id}` +
            ` achieved=true` +
            ` artifacts=${totalDeliveries}` +
            ` delivered=${totalDeliveries - failedSends}` +
            ` remaining_steps=0` +
            ` reason=${allSendsOk ? 'artifact_delivered' : 'delivery_failed'}`
        );

        if (!allSendsOk) {
            this.goalStore.setStatus(goal.id, 'failed');
            const deliveryNote = deferredSends.length === 0 && hasAudioDelivery
                ? 'Objetivo validado, mas o áudio não pôde ser entregue ao usuário.'
                : failedSends === totalDeliveries
                    ? 'Objetivo validado, mas nenhum arquivo pôde ser entregue ao usuário. Verifique o workspace.'
                    : `Objetivo validado, mas ${failedSends} de ${totalDeliveries} entrega(s) não foram concluídas.`;
            const bestContent = this.pickBestAvailableContent(goal, validation.summary, state.saidasCompletas);
            const sendErr = bestContent ? `${bestContent}\n\n(${deliveryNote})` : deliveryNote;
            return { action: 'earlyReturn', result: this.buildResult(goal, false, totalCycles, totalReplans, sendErr, state.saidasCompletas) };
        }
        // Sprint 4: após aprovação semântica pelo juiz e conclusão de entregas, persiste como 'met'
        // exclusivamente os critérios semânticos avaliados e aprovados nesta validação.
        if (validation.semanticallyMetCriteria && validation.semanticallyMetCriteria.length > 0) {
            const updatedCriteria = GoalExecutionLoop.aplicarCriteriosSemanticosAprovados(
                goal.successCriteria,
                validation.semanticallyMetCriteria,
            );
            this.goalStore.update(goal.id, { successCriteria: updatedCriteria });
        }
        // FIX E: encerra imediatamente — sem replan, sem novos ciclos
        this.goalStore.setStatus(goal.id, 'completed');
        goal = this.goalStore.getById(goal.id) ?? goal;
        log.info(`[GoalLoop] goal=${goal.id} validated as complete`);
        // Caso (S5), conhecimento operacional (M2) e skill (ADR-017) — goal já validado como concluído de verdade.
        this.registrarAprendizados(goal.id);
        return { action: 'earlyReturn', result: this.buildResult(goal, true, totalCycles, totalReplans, validation.summary, state.saidasCompletas) };
    }

    /**
     * ARCH-020 (S24, Incremento 2): `validation.achieved === false` — injeta send steps para
     * arquivos já no workspace (deliverable_check), concede um replan bonus se há progresso
     * substancial, ou falha/replan normal via espiral. Extraído sem mudar lógica.
     */
    /** ADR-057: goal parado à espera do usuário — ver o desvio em `runValidationNotAchievedPhase`. */
    private async pararEPerguntar(
        goal: Goal,
        falta: string,
        pergunta: string,
        totalCycles: number,
        totalReplans: number,
        state: GoalExecutionState,
        onProgress: ProgressCallback | undefined,
    ): Promise<ValidationPhaseResult> {
        log.info(`[FALTA-DO-USUARIO] goal=${goal.id} falta="${falta.slice(0, 160)}" — sem replanejar; pergunta ao usuário`);
        goal = await this.entregarProntosAntesDaFalha(goal, totalCycles, state);
        this.goalStore.recordBlocker(goal.id, {
            kind: 'context_insufficient',
            description: `Falta algo que só o usuário pode dar: ${falta}`,
            userSummary: falta,
            suggestedActions: ['Aguardar a resposta do usuário'],
            detectedAt: Date.now(),
        });
        this.goalStore.update(goal.id, { status: 'blocked', perguntaPendente: pergunta });
        goal = this.goalStore.getById(goal.id)!;
        log.info(`[GOAL-LIFECYCLE] goal=${goal.id} session=${goal.sessionKey} state=blocked reason="falta_do_usuario" cycle=${totalCycles} timestamp=${Date.now()}`);
        await onProgress?.({ goalId: goal.id, cycle: totalCycles, event: 'blocked', message: pergunta });
        this.agendarLembreteDaPergunta(goal.id, pergunta);
        return { action: 'earlyReturn', result: this.buildResult(goal, false, totalCycles, totalReplans, pergunta, state.saidasCompletas) };
    }

    /** O resultado final quando o goal foi abandonado enquanto o laço esperava (validação ou replanejamento); undefined = segue. */
    private resultadoSeAbandonado(goalId: string, totalCycles: number, totalReplans: number, state: GoalExecutionState): GoalResult | undefined {
        const atual = this.goalStore.getById(goalId);
        if (atual?.status !== 'abandoned') return undefined;
        const motivo = this.goalStore.consumeAbandonReason(goalId) ?? 'Goal interrompido: nova mensagem do usuário recebida durante a validação.';
        log.info(`[GoalLoop] goal=${goalId} foi abandonado durante a validação ou o replanejamento — saindo do loop (${motivo})`);
        const explicacao = this.gracefulDelivery.buildFailureMessage(atual, state.cognitiveContext, motivo);
        return this.buildResult(atual, false, totalCycles, totalReplans, explicacao, state.saidasCompletas);
    }

    private async runValidationNotAchievedPhase(
        goal: Goal,
        validation: Awaited<ReturnType<typeof this.validateGoalCompletion>>,
        totalCycles: number,
        totalReplans: number,
        priorFeedback: string | undefined,
        state: GoalExecutionState,
        onProgress: ProgressCallback | undefined,
        sentArtifacts: Set<string>,
        audioDeliveredKey: string,
        semProgressoNoUltimoReplano = false,
    ): Promise<ValidationPhaseResult> {
        // Cancelado durante a validação: a chamada abortada volta como "sem veredito", e isso não é um julgamento do objetivo.
        // Sai antes de registrar um bloqueio falso e de replanejar um pedido que o usuário mandou parar (VPS, 23/12/2026).
        const abandonado = this.resultadoSeAbandonado(goal.id, totalCycles, totalReplans, state);
        if (abandonado) return { action: 'earlyReturn', result: abandonado };
        // LLM diz que o objetivo ainda não foi atingido
        log.info(`[GoalLoop] goal=${goal.id} not yet complete: ${validation.reason}`);
        // ADR-057: com falta do usuário o goal não replaneja — o ciclo de vida dele ("blocked") é registrado em pararEPerguntar.
        if (!validation.faltaDoUsuario) {
            log.info(`[GOAL-LIFECYCLE] goal=${goal.id} session=${goal.sessionKey} state=replanning reason="${(validation.reason ?? '').slice(0, 100)}" cycle=${totalCycles} timestamp=${Date.now()}`);
        }
        // FIX F: [GOAL-SATISFACTION] — registra estado de não-satisfação para diagnóstico
        const pendingSendCount = this.getPendingSteps(goal.currentPlan).length;
        log.info(
            `[GOAL-SATISFACTION] goal=${goal.id}` +
            ` achieved=false` +
            ` artifacts=${goal.attempts.filter(a => a.result === 'success' && a.toolName === 'write').length}` +
            ` delivered=0` +
            ` remaining_steps=${pendingSendCount}` +
            ` reason=${(validation.reason ?? 'unknown').slice(0, 80)}`
        );
        // ADR-057: o que falta só o usuário pode dar (o juiz decidiu, pela evidência) — nenhum replanejamento muda isso. Para
        // aqui: entrega o que ficou pronto (D3), grava a pergunta no goal parado (D1) e a devolve. Sem replano, sem bônus.
        if (validation.faltaDoUsuario) {
            return this.pararEPerguntar(goal, validation.faltaDoUsuario, validation.perguntaAoUsuario || validation.faltaDoUsuario,
                totalCycles, totalReplans, state, onProgress);
        }

        await onProgress?.({ goalId: goal.id, cycle: totalCycles, event: 'replanning', message: validation.reason });

        // ── Item 2: Deliverable Check ──────────────────────────────
        // Antes de replanejar, verifica se já existe output no workspace.
        // Evita o cenário onde 3 arquivos .pptx existem mas o sistema
        // continua tentando regenerar em vez de enviar o que já tem.
        if (!goal.strategiesTried.includes('deliverable_check_done')) {
            const expectedExts = inferExpectedExtensions(goal.userIntent);
            if (expectedExts.length > 0) {
                const foundFiles = await this.checkDeliverables(expectedExts, goal.createdAt, arquivosRecebidos(goal.userIntent));
                // Fix #2: ignora arquivos já enviados nesta sessão de execução do goal
                // Fix S1: ignora arquivos menores que MIN_DELIVERABLE_SIZE — stubs/placeholders
                // não devem ser enviados ao usuário nem consumir replanBudget com sends inúteis.
                const substantiveFiles = foundFiles.filter(f => {
                    try {
                        return fs.statSync(f).size >= MIN_DELIVERABLE_SIZE;
                    } catch {
                        return false; // arquivo desapareceu — ignorar
                    }
                });
                const tinyFiles = foundFiles.length - substantiveFiles.length;
                if (tinyFiles > 0) {
                    log.warn(`[GoalLoop] deliverable_check: ${tinyFiles} arquivo(s) ignorado(s) por tamanho < ${MIN_DELIVERABLE_SIZE}B (placeholders)`);
                }
                // Exclui também arquivos que já têm um send_document PENDENTE no plano atual
                // (agendado mas ainda não executado) — sem isso, deliverable_check injetava um
                // segundo send step pro mesmo arquivo enquanto o primeiro ainda não tinha rodado.
                //
                // ARCH-005 (S16): `substantiveFiles` vem de `checkDeliverables()`, que retorna
                // paths ABSOLUTOS (path.join(workspaceDir, ...) na varredura de disco).
                // `sentArtifacts`/`toolArgs.file_path` guardam o path CRU como o LLM passou pro
                // `send_document` — que pode ser relativo (ex.: "aula.pptx"). Comparar os dois
                // direto por `.has()` sem normalizar fazia um arquivo JÁ ENTREGUE (via path
                // relativo) parecer "não entregue" aqui, sempre que checkDeliverables o
                // encontrasse pelo path absoluto — gerando um send_document duplicado do mesmo
                // arquivo. Resolve ambos os lados para a mesma representação (resolvePath(),
                // já usada por write/read/exec_command) antes de comparar.
                const sentArtifactsResolved = new Set(
                    [...sentArtifacts]
                        .filter(p => p.length > 0 && p !== audioDeliveredKey)
                        .map(p => resolvePath(p).resolved)
                );
                const pendingSendPaths = new Set(
                    this.getPendingSteps(goal.currentPlan, 'send_document')
                        .map(s => String(s.toolArgs?.file_path ?? s.toolArgs?.path ?? ''))
                        .filter(p => p.length > 0)
                        .map(p => resolvePath(p).resolved)
                );
                const unsentFiles = substantiveFiles.filter(f => !sentArtifactsResolved.has(f) && !pendingSendPaths.has(f));
                if (unsentFiles.length > 0) {
                    const skipped = substantiveFiles.length - unsentFiles.length;
                    log.info(`[GoalLoop] deliverable_check: ${unsentFiles.length} arquivo(s) no workspace${skipped > 0 ? ` (${skipped} já enviado(s) ignorado(s))` : ''} — injetando send steps`);
                    this.goalStore.addStrategyTried(goal.id, 'deliverable_check_done');
                    goal = this.goalStore.getById(goal.id)!;

                    const sendSteps: PlanStep[] = unsentFiles.slice(0, 2).map((filePath, i) => ({
                        id: `send_del_${Date.now()}_${i}`,
                        description: `Enviar ao usuário arquivo encontrado no workspace: ${filePath}`,
                        resumoParaOUsuario: GoalExecutionLoop.resumoDoEnvioDeArquivo(filePath),
                        toolName: 'send_document',
                        toolArgs: { file_path: filePath },
                        status: 'pending' as const,
                        fallbackSteps: [],
                    }));

                    const updatedPlan: PlanStep[] = [
                        ...goal.currentPlan.filter(s => s.status === 'completed'),
                        ...sendSteps,
                    ];
                    this.goalStore.update(goal.id, { currentPlan: updatedPlan, status: 'executing' });
                    goal = this.goalStore.getById(goal.id)!;
                    return { action: 'continueLoop', goal, totalReplans, priorFeedback };
                }
            }
        }

        if (goal.replanBudget <= 0) {
            // C: budget adaptativo — se há progresso substancial, concede +1 replan bonus
            // focalizado nos componentes pendentes em vez de reiniciar do zero.
            // Bug B v2: não concede bônus se o último replan já não teve progresso líquido.
            const progressPct = state.progressModel?.overallPercent ?? 0;
            const bonusGranted = progressPct >= 60 && totalReplans <= 1 && !semProgressoNoUltimoReplano;
            if (bonusGranted) {
                log.info(
                    `[ADAPTIVE-BUDGET] goal=${goal.id}` +
                    ` progress=${progressPct}% >= 60% — granting +1 bonus replan` +
                    ` cycle=${totalCycles}`
                );
                this.goalStore.update(goal.id, {
                    replanBudget: 1,
                    status: 'replanning',
                });
                goal = this.goalStore.getById(goal.id)!;
                // Blocker focado nos componentes pendentes do progressModel
                const pendingComponents = (state.progressModel?.components ?? [])
                    .filter(c => c.status !== 'completed')
                    .map(c => c.label)
                    .join('; ');
                const bonusBlocker: GoalBlocker = {
                    kind: 'goal_incomplete',
                    // Instrução IMPERATIVA para o LLM replanejador ("Complete APENAS...") — nunca
                    // apropriada como explicação ao usuário (issue 030).
                    description: `[BONUS REPLAN — ${progressPct}% concluído] Complete APENAS os componentes pendentes: ${pendingComponents || (validation.reason ?? 'componentes ainda não entregues')}`,
                    userSummary: `O objetivo foi concluído parcialmente (${progressPct}%). Itens pendentes: ${pendingComponents || (validation.reason ?? 'não especificados')}.`,
                    suggestedActions: ['Foque exclusivamente nos componentes pendentes — não replanejar o que já foi entregue'],
                    detectedAt: Date.now(),
                };
                this.goalStore.addBlocker(goal.id, bonusBlocker);
                this.goalStore.addStrategyTried(goal.id, `bonus_replan: progress=${progressPct}% pendentes=[${pendingComponents}]`);
                goal = await this.planWithSpiral(goal, bonusBlocker, validation.reason, totalReplans + 1, state, true);
                totalReplans++;
                return { action: 'continueLoop', goal, totalReplans, priorFeedback };
            }

            this.goalStore.setStatus(goal.id, 'failed');
            goal = await this.entregarProntosAntesDaFalha(goal, totalCycles, state);
            const explanation = this.gracefulDelivery.buildFailureMessage(goal, state.cognitiveContext, validation.reason);
            const graceful = this.gracefulDelivery.assess(goal, state.cognitiveContext);
            log.info(
                `[GOAL-LIFECYCLE] goal=${goal.id} session=${goal.sessionKey}` +
                ` state=failed reason="replan_budget_exhausted"` +
                ` graceful_delivery=${graceful.hasPartialContent}` +
                ` progress=${progressPct}%` +
                ` cycle=${totalCycles} timestamp=${Date.now()}`
            );
            await onProgress?.({ goalId: goal.id, cycle: totalCycles, event: 'failed', message: explanation });
            return { action: 'earlyReturn', result: this.buildResult(goal, false, totalCycles, totalReplans, explanation, state.saidasCompletas) };
        }

        const blocker: GoalBlocker = {
            kind: 'goal_incomplete',
            description: validation.reason ?? 'Objetivo não verificado como concluído pelo validador',
            suggestedActions: validation.suggestions ?? ['Verificar se o resultado foi entregue ao usuário'],
            detectedAt: Date.now(),
        };
        this.goalStore.addBlocker(goal.id, blocker);
        goal = this.goalStore.getById(goal.id)!;

        this.goalStore.update(goal.id, {
            status: 'replanning',
            replanBudget: goal.replanBudget - 1,
        });
        this.goalStore.addStrategyTried(goal.id,
            `completed all steps but goal_incomplete: ${(validation.reason ?? '').slice(0, 100)}`);

        // Q4 → Q1: feedback da validação alimenta o próximo ciclo espiral
        // forceQ2=true: se o objetivo não foi entregue, Q2 sempre revisa o plano
        priorFeedback = validation.reason;
        goal = await this.planWithSpiral(goal, blocker, priorFeedback, totalReplans + 1, state, true);
        totalReplans++;
        // ADR-027: sem checagem de expiração — o objetivo não para por tempo.
        return { action: 'continueLoop', goal, totalReplans, priorFeedback };
    }

    /**
     * ARCH-020 (S24, Incremento 2): dispara quando `readyToValidate` é false — despacha
     * `executeStep()` para o step pendente e roda a validação semântica pós-execução (que pode
     * fazer downgrade do outcome para 'partial' ou escalar para 'blocked'). Extraído sem mudar
     * lógica. Os 2 guards de saída antecipada (goal abandonado durante o step, artefato fonte
     * vazio para goal de modificação) viram `earlyReturn`; o caminho normal vira
     * `proceedToSwitch`, entregando o `cycleResult` (possivelmente ajustado) para o switch de
     * outcome que continua em `runLoopInternal()`.
     */
    private async runStepExecutionPhase(
        goal: Goal,
        pendingStep: PlanStep,
        totalCycles: number,
        totalReplans: number,
        state: GoalExecutionState,
        channelContext: ChannelContext,
        trackArtifact: (fp: string) => void,
        isAudioAlreadySent: () => boolean,
        onProgress: ProgressCallback | undefined,
    ): Promise<StepExecutionPhaseResult> {
        await onProgress?.({ goalId: goal.id, cycle: totalCycles, event: 'tool_executing', message: pendingStep.description });

        // H7: classificar se send_document está sendo executado antes da validação (step regular)
        if (pendingStep.toolName === 'send_document') {
            log.info(`[SEND-CLASSIFICATION] goal=${goal.id} step=${pendingStep.id} tool=send_document deferred=false reason=regular_plan_step`);
        }
        // ITEM5: rastrear origem do path em steps de escrita
        if ((pendingStep.toolName === 'write' || pendingStep.toolName === 'edit') && pendingStep.toolArgs?.path) {
            const source = totalReplans > 0 ? 'replanner' : 'planner';
            log.info(
                `[PATH-ORIGIN] goal=${goal.id} cycle=${totalCycles}` +
                ` path="${pendingStep.toolArgs.path}"` +
                ` source=${source} step=${pendingStep.id}`
            );
        }
        // H7: AgentLoop pode chamar send_document internamente sem proteção de deferred
        if (pendingStep.toolName === 'agentloop' || !pendingStep.toolName) {
            const hasPendingSends = this.getPendingSteps(goal.currentPlan, 'send_document').length > 0;
            log.info(
                `[SEND-ORDER] goal=${goal.id} step=${pendingStep.id}` +
                ` tool=${pendingStep.toolName ?? 'agentloop'} validation_done=false` +
                ` send_allowed=uncontrolled deferred_sends_pending=${hasPendingSends}`
            );
        }

        let cycleResult = await this.executeStep(
            goal, pendingStep, channelContext, totalCycles, state,
            // CORREÇÃO 1: passa callback para que DELIVERY-GUARD notifique sentArtifacts
            // diretamente, sem depender de S10 (que só executa em case 'success').
            (fp) => { if (fp) trackArtifact(fp); },
            isAudioAlreadySent,
        );

        // Recarrega o goal — pode ter sido abandonado durante o step (nova mensagem do usuário
        // OU cancelamento explícito via /cancelar — ver GoalOrchestrator.cancelActiveGoal, que
        // registra o motivo real via markAbandonReason() antes de mudar o status).
        goal = this.goalStore.getById(goal.id)!;
        if (goal.status === 'abandoned') {
            const abandonReason = this.goalStore.consumeAbandonReason(goal.id)
                ?? 'Goal interrompido: nova mensagem do usuário recebida durante execução.';
            log.info(`[GoalLoop] goal=${goal.id} foi abandonado durante execução do step — saindo do loop (${abandonReason})`);
            // issue 028: mesma autoridade única — cobre também /cancelar (GoalOrchestrator.cancelActiveGoal).
            const explanation = this.gracefulDelivery.buildFailureMessage(goal, state.cognitiveContext, abandonReason);
            return {
                action: 'earlyReturn',
                result: this.buildResult(goal, false, totalCycles, totalReplans, explanation, state.saidasCompletas),
            };
        }

        // FIX B: detectar arquivo vazio em step de leitura para goals de modificação.
        // Impede que o sistema replane com "usar memória como substituto" quando o artefato
        // fonte é um requisito real (o conteúdo precisa existir para ser modificado).
        if (
            (pendingStep.toolName === 'read' || pendingStep.toolName === 'read_document') &&
            cycleResult.outcome !== 'success'
        ) {
            const lastAttempt = goal.attempts.findLast(a => a.planStepId === pendingStep.id);
            const isEmptyArtifact = lastAttempt?.error?.includes('[ARQUIVO VAZIO]') ?? false;
            if (isEmptyArtifact && this.isModificationGoal(goal.userIntent)) {
                const requiredPath = String(pendingStep.toolArgs?.path ?? pendingStep.toolArgs?.filename ?? '(desconhecido)');
                log.warn(
                    `[ARTIFACT-DEPENDENCY] goal=${goal.id} required="${requiredPath}"` +
                    ` exists=true empty=true action=fail` +
                    ` reason="goal de modificação requer conteúdo real no arquivo fonte"`
                );
                const failMsg = `Arquivo fonte obrigatório "${requiredPath}" está vazio. ` +
                    `O objetivo requer modificar conteúdo existente — não é possível continuar sem o arquivo original.`;
                this.goalStore.setStatus(goal.id, 'failed');
                this.goalStore.addBlocker(goal.id, {
                    kind: 'required_artifact_missing',
                    description: failMsg,
                    suggestedActions: ['Verifique se o arquivo correto foi enviado ou criado antes de pedir modificações'],
                    detectedAt: Date.now(),
                });
                log.info(`[GOAL-LIFECYCLE] goal=${goal.id} session=${goal.sessionKey} state=failed reason="required_artifact_missing" cycle=${totalCycles} timestamp=${Date.now()}`);
                return { action: 'earlyReturn', result: this.buildResult(goal, false, totalCycles, totalReplans, failMsg, state.saidasCompletas) };
            }
        }

        // ── Validação semântica: mesmo após 'success' heurístico, verifica se o output
        // endereça a intenção do step (ex: crypto_analysis retornando ENA/BCH em vez de ZEC/Pi)
        // P6: cobre também steps agentloop (sem toolName) — output do AgentLoop também é validado
        if (cycleResult.outcome === 'success' && cycleResult.output) {
            // Issue 056 (F3): fatos estruturais da tentativa que acabou de ser gravada para este step.
            const lastAttempt = goal.attempts.findLast(a => a.planStepId === pendingStep.id);
            const stepFacts: StepExecutionFacts | undefined = lastAttempt ? GoalExecutionLoop.fatosDaEtapa(goal, lastAttempt) : undefined;
            const semanticValidation = await this.semanticValidator.validate(
                pendingStep,
                cycleResult.output,
                goal.userIntent,
                stepFacts,
            );
            if (semanticValidation.shouldDowngradeToPartial) {
                log.warn(
                    `[SEMANTIC-MISMATCH] goal=${goal.id} step=${pendingStep.id}` +
                    ` tool=${pendingStep.toolName} confidence=${semanticValidation.confidence.toFixed(2)}` +
                    ` reason="${(semanticValidation.reason ?? '').slice(0, 100)}"` +
                    ` action=downgrade_to_partial`
                );
                GoalExecutionLoop.adicionarEstrategiaFalhada(
                    state,
                    `${pendingStep.toolName ?? 'agentloop'} (step ${pendingStep.id}): output irrelevante para a intenção — ${semanticValidation.reason ?? 'mismatch'}`,
                );
                // P5: persiste na ReflectionMemory para que futuros goals evitem o mesmo padrão
                // S2a: outcome='partial' (não 'failure') — a ferramenta rodou e produziu
                // output real, só não endereçou a intenção do step. É exatamente o caso que
                // shouldDowngradeToPartial já nomeia; evidência objetiva, não interpretação.
                // failureType='semantic_mismatch' — BlockerKind já tem esse valor exato.
                this.reflectionMemory.record({
                    userInput: goal.userIntent.slice(0, 300),
                    intent: pendingStep.description.slice(0, 200),
                    toolUsed: pendingStep.toolName ?? 'agentloop',
                    toolOutput: cycleResult.output?.slice(0, 500),
                    approved: false,
                    reason: `Mismatch semântico: ${semanticValidation.reason ?? 'output não endereça a intenção do step'}`,
                    confidence: semanticValidation.confidence,
                    pattern: `tool_${pendingStep.toolName ?? 'agentloop'}`,
                    suggestedFix: `Use query/abordagem que retorne especificamente: ${pendingStep.description.slice(0, 100)}`,
                    outcome: 'partial',
                    failureType: 'semantic_mismatch',
                });
                // A: enriquece a descrição do step no plano para que a próxima tentativa
                // seja explicitamente guiada pelo motivo do mismatch.
                // Se a descrição já contém o marcador [ATENÇÃO —, o step já foi tentado com
                // o hint e voltou irrelevante — retry adicional é inútil; escala imediatamente
                // para 'blocked' para forçar replan com ferramenta diferente.
                const alreadyHinted = (pendingStep.description ?? '').includes('[ATENÇÃO —');
                // O motivo do validador vai INTEIRO (Informação Completa para Decidir). Antes: motivo cortado em 120 chars
                // ("…mas os fatos do sistema regist") e descrição+aviso cortados em 500 — num passo de descrição longa o
                // aviso sumia por completo, e o retry repetia o erro sem saber qual era (15/10/2026).
                const mismatchHint = ` [ATENÇÃO — tentativa anterior com ${pendingStep.toolName ?? 'agentloop'} retornou output irrelevante: ${semanticValidation.reason ?? 'mismatch'}. Use abordagem diferente que retorne especificamente o que o objetivo pede.]`;
                const enrichedPlan = goal.currentPlan.map(s =>
                    s.id === pendingStep.id
                        ? { ...s, description: s.description + mismatchHint }
                        : s
                );
                this.goalStore.update(goal.id, { currentPlan: enrichedPlan });
                goal = this.goalStore.getById(goal.id)!;
                // Sprint 0.8 (achados L10/L11/L14/L15): o GoalAttempt já persistido por
                // executeStep() (antes desta validação semântica rodar) continua com
                // result='success' — corrige para 'partial', alinhando com o que
                // ReflectionMemory.record({outcome:'partial', ...}) já registrava acima
                // para o mesmo evento.
                this.goalStore.downgradeLastAttemptToPartial(goal.id, pendingStep.id, {
                    motivo: semanticValidation.reason ?? 'o resultado não corresponde à intenção do passo',
                    confianca: semanticValidation.confidence,
                });
                goal = this.goalStore.getById(goal.id)!;
                // Retry só é útil quando o step NÃO tem toolName fixo (caminho 'agentloop'):
                // nesse caso o próximo ciclo chama o LLM de novo com a description enriquecida
                // acima, então o hint pode de fato mudar o resultado. Para steps com toolName
                // (exec_command, memory_search, ssh_exec, ...), executeStep() despacha
                // `resolveStepRefs(step.toolArgs, goal)` — resolve só {{step_N.output}}, nunca
                // regenera os args a partir da description — então o retry chamaria a MESMA
                // tool com os MESMOS args e reproduziria o MESMO mismatch, garantido.
                // Reproduzido ao vivo (auditoria, 17/07): um goal de inventário de host rodou
                // exec_command 2x idênticas ("hostname/OS/CPU" pedido, saída só com
                // vulnerabilidades de CPU as duas vezes) e memory_search 2x idênticas (mesma
                // query, mesmo resultado irrelevante as duas vezes) — cada retry queimou um
                // ciclo inteiro (dispatch + validação semântica via LLM) sem nenhuma chance de
                // resultado diferente, atrasando a escalada para replan (a única coisa que de
                // fato muda a abordagem, porque gera um plano novo do zero).
                const retryCanHelp = !pendingStep.toolName;
                if (goal.retryBudget > 0 && !alreadyHinted && retryCanHelp) {
                    // Primeira falha: retry com hint enriquecido
                    cycleResult = { ...cycleResult, outcome: 'partial' };
                } else {
                    // Segunda falha para o mesmo step (alreadyHinted) OU retryBudget esgotado:
                    // retry adicional seria inútil — escala para 'blocked' para replan com nova estratégia
                    log.warn(
                        `[SEMANTIC-MISMATCH] goal=${goal.id} step=${pendingStep.id}` +
                        ` retryBudget=${goal.retryBudget} alreadyHinted=${alreadyHinted}` +
                        ` retryCanHelp=${retryCanHelp}` +
                        ` — escalating to blocked for replan`
                    );
                    const isDirListing = pendingStep.toolName === 'read' && /📁|📄/.test(cycleResult.output ?? '');
                    const dirHint = isDirListing
                        ? ` Listagem do diretório retornada: ${(cycleResult.output ?? '').split('\n').slice(0, 10).join('; ')}`
                        : '';
                    // Quando alreadyHinted=true, pendingStep.description já carrega o
                    // mismatchHint embutido de um ciclo anterior (linha ~1010) — cortar em
                    // 100 chars sem remover o hint primeiro produz um blocker.description
                    // truncado no meio do marcador interno (ex: "...via send_audio. [AT'"),
                    // que GracefulDeliveryOrchestrator.buildFailureMessage() expõe ao usuário como
                    // texto quebrado. Remove o hint antes de truncar — mesma sub-string
                    // '[ATENÇÃO —' já usada em alreadyHinted acima, não é um padrão novo.
                    const cleanStepDesc = pendingStep.description.split(' [ATENÇÃO —')[0];
                    const retryOutcomeLabel = alreadyHinted
                        ? 'após 2 tentativas'
                        : (retryCanHelp ? 'após esgotar retryBudget' : 'sem chance de retry ajudar (ferramenta fixa, mesmos argumentos)');
                    cycleResult = {
                        ...cycleResult,
                        outcome: 'blocked',
                        blocker: {
                            kind: 'semantic_mismatch' as const,
                            toolName: pendingStep.toolName,
                            description: `Step '${cleanStepDesc.slice(0, 100)}' retornou output irrelevante ${retryOutcomeLabel}: ${semanticValidation.reason ?? 'mismatch semântico'}${dirHint}`,
                            // issue 030: versão sem jargão de replanejamento (retryOutcomeLabel,
                            // "ferramenta fixa, mesmos argumentos") — o motivo semântico sozinho já
                            // é uma frase legível, produzida pelo validador (LLM), não texto interno.
                            userSummary: `A etapa "${cleanStepDesc.slice(0, 100)}" não produziu o resultado esperado: ${semanticValidation.reason ?? 'o resultado não correspondia ao que foi pedido'}.`,
                            suggestedActions: isDirListing
                                ? [
                                    'Usar o path completo de um dos arquivos listados acima em vez do diretório',
                                    'Verificar nos ARQUIVOS ENVIADOS AO USUÁRIO o path exato do arquivo solicitado',
                                ]
                                : [
                                    'Usar tool diferente para este step',
                                    'Reformular a query com abordagem completamente alternativa',
                                ],
                            detectedAt: Date.now(),
                        },
                    };
                }
            } else if (semanticValidation.shouldPromoteToConfidentSuccess) {
                // ARCH-013 (S21/reabertura): contraparte positiva do downgrade acima — corrige
                // retroativamente um attempt 'partial' (heurística não-confiante) para 'success'
                // quando a validação semântica confirma relevância com confiança suficiente.
                // Substitui a antiga 2ª chamada de LLM (`escalateStepEvalToLLM`) sem adicionar
                // nenhuma chamada nova: `semanticValidator.validate()` já rodava aqui de qualquer
                // forma para todo step com outcome='success'.
                log.info(
                    `[SEMANTIC-PROMOTE] goal=${goal.id} step=${pendingStep.id}` +
                    ` tool=${pendingStep.toolName} confidence=${semanticValidation.confidence.toFixed(2)}` +
                    ` reason="${(semanticValidation.reason ?? '').slice(0, 100)}"` +
                    ` action=promote_to_confident_success`
                );
                this.goalStore.promoteLastAttemptToSuccess(goal.id, pendingStep.id);
            } else if (semanticValidation.result === 'mismatch') {
                log.info(
                    `[SEMANTIC-MISMATCH] goal=${goal.id} step=${pendingStep.id}` +
                    ` tool=${pendingStep.toolName} confidence=${semanticValidation.confidence.toFixed(2)}` +
                    ` reason="${(semanticValidation.reason ?? '').slice(0, 100)}"` +
                    ` action=log_only (below downgrade threshold)`
                );
                GoalExecutionLoop.adicionarEstrategiaFalhada(
                    state,
                    `${pendingStep.toolName ?? 'agentloop'}: possível mismatch semântico — ${semanticValidation.reason ?? 'output pode não ser relevante'}`,
                );
            }
        }

        return { action: 'proceedToSwitch', goal, cycleResult };
    }

    private async runLoopInternal(
        goal: Goal,
        channelContext: ChannelContext,
        onProgress: ProgressCallback | undefined,
        initialCycles: number,
        initialReplans: number,
        initialFeedback: string | undefined,
        state: GoalExecutionState,
    ): Promise<GoalResult> {
        let currentGoal = goal;
        let totalCycles = initialCycles;
        let totalReplans = initialReplans;
        // Feedback do Q4 → Q1: razão pela qual o objetivo não foi atingido no ciclo anterior
        let priorFeedback: string | undefined = initialFeedback;
        // Fix #2: rastreia caminhos de arquivo já enviados nesta sessão de execução.
        // Restaurado do GoalStore para sobreviver a restarts (Sprint 3 — cross-restart dedup).
        const sentArtifacts = new Set<string>(currentGoal.sentArtifacts ?? []);
        const trackArtifact = (fp: string) => {
            if (fp && !sentArtifacts.has(fp)) {
                sentArtifacts.add(fp);
                this.goalStore.update(currentGoal.id, { sentArtifacts: [...sentArtifacts] });
                // ADR-050: entregue; a retomada depois de um reinício não entrega de novo. A chave sentinela do áudio
                // (AUDIO_DELIVERED_KEY, "__...__") não é arquivo e não vai para o registro.
                if (!fp.startsWith('__')) channelContext.registroDoTurno?.arquivoEntregue(fp);
            }
        };
        // send_audio não tem file_path estável (cada chamada gera um mp3/ogg temporário com
        // timestamp único) — reusa o mesmo Set/coluna sent_artifacts de trackArtifact com uma
        // chave sentinela fixa em vez de criar um mecanismo de dedup paralelo. Evidência
        // (2026-07-05, goal_1783269002590_inaml): um step "agentloop" que já tinha enviado áudio
        // com sucesso era re-executado do zero a cada replan por mismatch semântico — nada
        // impedia o novo áudio de ser gerado e reenviado, pois o dedup existente só reconhece
        // send_document (chave = caminho do arquivo).
        const AUDIO_DELIVERED_KEY = '__send_audio_delivered__';
        const isAudioAlreadySent = () => sentArtifacts.has(AUDIO_DELIVERED_KEY);
        // H4/ITEM4: rastreia writes por path para detectar duplicate writes entre ciclos
        const writeTraceByPath = new Map<string, { cycle: number; step: string; source: string }>();

        // O limite conta só os ciclos SEM AVANÇO (passo que falhou, replanejamento, validação que não confirmou). Um passo que
        // termina com sucesso é trabalho feito, não tentativa gasta. Antes contava TODO ciclo: no reteste do GenOffice (16/10/2026)
        // um plano de 5 passos com 3 replanejamentos esgotou os 12 ciclos com os passos dando certo — o mesmo corte injusto do
        // relógio, por contagem. Proteção contra repetição sem fim continua: este limite, o orçamento próprio dos
        // replanejamentos e a detecção de replanos consecutivos sem progresso líquido (STALL_DETECTION_WINDOW) —
        // sem teto global sobre tarefas que progridem e sem relógio (ADR-027). `initialCycles` (retomada) entra como já gasto.
        let ciclosSemAvanco = initialCycles;
        let replanSemProgressoConsecutivo = 0;
        let ultimaAssinaturaProgressoNoReplano: string | null = null;
        let motivoInterrupcaoEstrutural: string | null = null;
        while (ciclosSemAvanco < GOAL_LIMITS.MAX_CYCLES) {
            totalCycles++;

            // Cancelamento (botão "Parar" / /cancelar): também no INÍCIO de cada ciclo. Antes só se olhava depois de um passo
            // executado; um cancelamento que chegava durante o planejamento ou a validação esperava o próximo passo inteiro.
            const noInicioDoCiclo = this.goalStore.getById(currentGoal.id);
            if (noInicioDoCiclo?.status === 'abandoned') {
                const motivo = this.goalStore.consumeAbandonReason(noInicioDoCiclo.id)
                    ?? 'Goal interrompido: cancelado pelo usuário.';
                log.info(`[GoalLoop] goal=${noInicioDoCiclo.id} foi abandonado antes do ciclo ${totalCycles} — saindo do loop (${motivo})`);
                const explicacao = this.gracefulDelivery.buildFailureMessage(noInicioDoCiclo, state.cognitiveContext, motivo);
                return this.buildResult(noInicioDoCiclo, false, totalCycles, totalReplans, explicacao, state.saidasCompletas);
            }

            await onProgress?.({
                goalId: currentGoal.id,
                cycle: totalCycles,
                event: 'cycle_start',
            });

            const pendingStep = etapaDaVez(currentGoal.currentPlan);

            // Fix #1 + UX Fase 3.2: considera o plano "pronto para validar" quando todos os steps
            // pendentes são entregas finais (send_document ou send_audio). A validação ocorre ANTES
            // da entrega — documentos e áudio só são enviados ao usuário após achieved=true.
            const readyToValidate = !pendingStep || etapaDeEntrega(pendingStep);

            if (readyToValidate) {
                const replansAntesValidacao = totalReplans;
                const validationResult = await this.runValidationPhase(
                    currentGoal, totalCycles, totalReplans, priorFeedback, state, channelContext, onProgress,
                    sentArtifacts, trackArtifact, AUDIO_DELIVERED_KEY, replanSemProgressoConsecutivo >= 1,
                );
                if (validationResult.action === 'earlyReturn') return validationResult.result;
                currentGoal = validationResult.goal;
                totalReplans = validationResult.totalReplans;
                priorFeedback = validationResult.priorFeedback;
                ciclosSemAvanco++;   // a validação não confirmou a conclusão: ciclo sem avanço
                if (totalReplans > replansAntesValidacao) {
                    const stallCheck = this.avaliarStallNoReplano(
                        currentGoal, state, sentArtifacts, totalCycles, totalReplans,
                        ultimaAssinaturaProgressoNoReplano, replanSemProgressoConsecutivo, priorFeedback,
                    );
                    ultimaAssinaturaProgressoNoReplano = stallCheck.assinaturaAtual;
                    replanSemProgressoConsecutivo = stallCheck.consecutivos;
                    priorFeedback = stallCheck.priorFeedback;
                    if (stallCheck.motivoStall) {
                        motivoInterrupcaoEstrutural = stallCheck.motivoStall;
                        break;
                    }
                }
                continue;
            }

            const replansAntesStep = totalReplans;

            const stepExecResult = await this.runStepExecutionPhase(
                currentGoal, pendingStep, totalCycles, totalReplans, state, channelContext,
                trackArtifact, isAudioAlreadySent, onProgress,
            );
            if (stepExecResult.action === 'earlyReturn') return stepExecResult.result;
            currentGoal = stepExecResult.goal;
            const cycleResult = stepExecResult.cycleResult;

            // ── Avaliar resultado ──────────────────────────────────────
            // ARCH-020 (S24): cada case do switch original virou um handler nomeado
            // (StepOutcomeHandled) — ver os 6 métodos `handle*Outcome` logo antes de
            // runLoopInternal(). Lógica idêntica, só movida.
            let outcomeHandled: StepOutcomeHandled;
            switch (cycleResult.outcome) {
                case 'success':
                    outcomeHandled = await this.handleSuccessOutcome(
                        currentGoal, pendingStep, cycleResult, totalCycles, totalReplans, priorFeedback,
                        state, sentArtifacts, trackArtifact, writeTraceByPath, onProgress,
                    );
                    break;
                case 'partial':
                    outcomeHandled = await this.handlePartialOutcome(
                        currentGoal, pendingStep, cycleResult, totalReplans, priorFeedback,
                        state, sentArtifacts, trackArtifact,
                    );
                    break;
                case 'needs_auth':
                    outcomeHandled = await this.handleNeedsAuthOutcome(
                        currentGoal, pendingStep, cycleResult, totalCycles, totalReplans, priorFeedback, onProgress,
                    );
                    break;
                case 'needs_dependency':
                    outcomeHandled = await this.handleNeedsDependencyOutcome(
                        currentGoal, pendingStep, cycleResult, totalCycles, totalReplans, priorFeedback, onProgress,
                    );
                    break;
                case 'blocked':
                    outcomeHandled = await this.handleBlockedOutcome(
                        currentGoal, pendingStep, cycleResult, totalCycles, totalReplans, priorFeedback, state, onProgress,
                    );
                    break;
                case 'failed':
                    outcomeHandled = await this.handleFailedOutcome(
                        currentGoal, pendingStep, cycleResult, totalCycles, totalReplans, state, onProgress,
                    );
                    break;
            }
            if (outcomeHandled.earlyReturn) return outcomeHandled.result;
            currentGoal = outcomeHandled.goal;
            totalReplans = outcomeHandled.totalReplans;
            priorFeedback = outcomeHandled.priorFeedback;
            // Avançou = o passo executado neste ciclo está CONCLUÍDO no plano atual (replanejado/falhou/não confirmado = não).
            const avancou = currentGoal.currentPlan.some(s => s.id === pendingStep.id && s.status === 'completed');
            if (!avancou) ciclosSemAvanco++;

            if (totalReplans > replansAntesStep) {
                const stallCheck = this.avaliarStallNoReplano(
                    currentGoal, state, sentArtifacts, totalCycles, totalReplans,
                    ultimaAssinaturaProgressoNoReplano, replanSemProgressoConsecutivo, priorFeedback,
                );
                ultimaAssinaturaProgressoNoReplano = stallCheck.assinaturaAtual;
                replanSemProgressoConsecutivo = stallCheck.consecutivos;
                priorFeedback = stallCheck.priorFeedback;
                if (stallCheck.motivoStall) {
                    motivoInterrupcaoEstrutural = stallCheck.motivoStall;
                    break;
                }
            }

            // Complemento do usuário chegado durante a execução (ver MessageBus.ts,
            // GoalOrchestrator.trySupplementActiveGoal) — roda DEPOIS do switch de outcome
            // acima, então o resultado real do step (sucesso/falha) já foi processado e
            // registrado normalmente (ReflectionMemory, progressModel, etc.) sem interferência;
            // o complemento nunca mascara nem substitui esse resultado, só soma um replan extra.
            // 'user_supplement' NÃO é uma falha — por isso usa recordBlocker() (não altera
            // status) em vez de addBlocker() (força 'blocked'), e não passa por
            // reflectionMemory.record()/recordFailedStrategy() como um blocker real passaria.
            const supplements = this.goalStore.consumeSupplements(currentGoal.id);
            if (supplements.length > 0 && currentGoal.replanBudget > 0) {
                const supplementBlocker: GoalBlocker = {
                    kind: 'user_supplement',
                    description: `O usuário enviou uma informação adicional enquanto esta tarefa já estava em andamento: "${supplements.join('\n')}". Avalie se isso muda o objetivo, adiciona um requisito, corrige algo, ou é só uma observação — ajuste o plano se for relevante; ignore se não afetar o que já está sendo feito.`,
                    suggestedActions: [],
                    detectedAt: Date.now(),
                };
                log.info(`[GoalLoop] goal=${currentGoal.id} incorporando complemento do usuário (${supplements.length} msg) — replan extra`);
                this.goalStore.recordBlocker(currentGoal.id, supplementBlocker);
                this.goalStore.update(currentGoal.id, { status: 'replanning', replanBudget: currentGoal.replanBudget - 1 });
                currentGoal = this.goalStore.getById(currentGoal.id)!;
                currentGoal = await this.planWithSpiral(currentGoal, supplementBlocker, priorFeedback, totalReplans + 1, state);
                totalReplans++;
                priorFeedback = supplementBlocker.description;
                replanSemProgressoConsecutivo = 0;
                ultimaAssinaturaProgressoNoReplano = null;
            } else if (supplements.length > 0) {
                // Sem replanBudget para um replan dedicado — não descarta: soma ao priorFeedback,
                // que Q1/contextualize() já injeta no contexto de qualquer chamada de LLM
                // seguinte (validação, próximo step), mesmo sem forçar uma replanejada completa.
                log.warn(`[GoalLoop] goal=${currentGoal.id} recebeu complemento mas replanBudget esgotado — anexando como feedback sem replan dedicado`);
                priorFeedback = `${priorFeedback ?? ''}\n[Complemento do usuário]: ${supplements.join('\n')}`.trim();
            }
            // ADR-027: sem checagem de TTL após o ciclo — o objetivo não para por tempo, só por travamento (acima: ciclos sem
            // avanço; replanejamentos esgotados) ou pelo usuário.
        }

        // Max cycles atingido — mas se todos os steps completaram, ainda roda a validação final.
        // Sem esta verificação, o goal falha mesmo quando o último step termina com sucesso
        // no mesmo ciclo em que MAX_CYCLES é atingido (a iteração de validação nunca roda).
        // Envio adiado pendente não é passo por fazer: só sai depois do veredito (mesma regra do readyToValidate). Com o envio
        // levado de um marco para o seguinte (S540), contá-lo deixava a validação final sem rodar (code-review de 18/12/2026).
        const allStepsDone = this.getPendingSteps(currentGoal.currentPlan).every(etapaDeEntrega);
        if (!motivoInterrupcaoEstrutural && allStepsDone) {
            log.info(`[GoalLoop] goal=${currentGoal.id} MAX_CYCLES=${GOAL_LIMITS.MAX_CYCLES} reached but all steps done — running final validation`);
            const activeMilestone = currentGoal.isConstruction && currentGoal.roadmap && currentGoal.roadmap.length > 0
                ? currentGoal.roadmap[currentGoal.currentMilestoneIndex ?? 0]
                : undefined;
            const validation = await this.validateGoalCompletion(currentGoal, activeMilestone, state);
            if (validation.achieved) {
                const isLastMilestone = !currentGoal.isConstruction || !currentGoal.roadmap || (currentGoal.currentMilestoneIndex ?? 0) === currentGoal.roadmap.length - 1;
                if (isLastMilestone && this.getPendingSteps(currentGoal.currentPlan).length > 0) {
                    // Sobraram só envios adiados: saem pelo mesmo caminho da conclusão normal (entrega, depois o resultado).
                    const fase = await this.runValidationAchievedPhase(
                        currentGoal, validation, totalCycles, totalReplans, priorFeedback, state, channelContext, onProgress,
                        sentArtifacts, trackArtifact,
                    );
                    if (fase.action === 'earlyReturn') return fase.result;
                    currentGoal = fase.goal;
                } else if (isLastMilestone) {
                    this.goalStore.setStatus(currentGoal.id, 'completed');
                    // Mesmo registro do outro ponto de conclusão (Caso, conhecimento operacional, skill).
                    this.registrarAprendizados(currentGoal.id);
                    return this.buildResult(currentGoal, true, totalCycles, totalReplans, validation.summary, state.saidasCompletas);
                } else {
                    log.warn(`[GoalLoop] goal=${currentGoal.id} completed step but ran out of cycles before final milestone`);
                }
            }
            log.info(`[GoalLoop] goal=${currentGoal.id} final validation failed at MAX_CYCLES: ${validation.reason}`);
        }
        // Cancelado na conferência final ou no último replanejamento: nada é entregue depois do cancelamento, e parar não é falha.
        const abandonadoNoFim = this.resultadoSeAbandonado(currentGoal.id, totalCycles, totalReplans, state);
        if (abandonadoNoFim) return abandonadoNoFim;
        // O motivo da saída é um FATO a registrar e a dizer: antes o goal ia para "failed" sem uma linha de log explicando
        // (teste real 16/10/2026: 22 min, 4 replanos, "executing → failed" com um passo ainda por fazer e nada dizendo por quê).
        const pendentes = this.getPendingSteps(currentGoal.currentPlan);
        const motivoDaSaida = motivoInterrupcaoEstrutural ?? (allStepsDone
            ? `Atingi o limite de ${GOAL_LIMITS.MAX_CYCLES} ciclos sem avanço (passos que falharam ou replanejamentos) e a conferência final não confirmou a conclusão.`
            : `Atingi o limite de ${GOAL_LIMITS.MAX_CYCLES} ciclos sem avanço (passos que falharam ou replanejamentos) com ${pendentes.length} passo(s) ainda por fazer` +
              (pendentes.length ? `: ${pendentes.map(s => `"${s.description.slice(0, 120)}"`).join('; ')}.` : '.'));
        if (motivoInterrupcaoEstrutural) {
            log.warn(`[GoalLoop] goal=${currentGoal.id} interrupção estrutural por falta de progresso (ciclos no total=${totalCycles}, semAvanco=${ciclosSemAvanco}) — replans=${totalReplans} → failed`);
        } else {
            log.warn(`[GoalLoop] goal=${currentGoal.id} MAX_CYCLES=${GOAL_LIMITS.MAX_CYCLES} ciclos sem avanço esgotados (ciclos no total=${totalCycles}) — replans=${totalReplans} pendentes=${pendentes.map(s => s.id).join(',') || 'nenhum'} → failed`);
        }
        currentGoal = await this.entregarProntosAntesDaFalha(currentGoal, totalCycles, state);
        this.goalStore.setStatus(currentGoal.id, 'failed');
        const explanation = this.gracefulDelivery.buildFailureMessage(currentGoal, state.cognitiveContext, motivoDaSaida);
        await onProgress?.({ goalId: currentGoal.id, cycle: totalCycles, event: 'failed', message: explanation });
        return this.buildResult(currentGoal, false, totalCycles, totalReplans, explanation, state.saidasCompletas);
    }

    // ── Execução de um step ───────────────────────────────────────────────────

    /**
     * ARCH-022: orquestrador enxuto — dispatch (tool direta OU agentloop) + pós-processamento
     * comum. Extraído de um único método de ~375 linhas sem mudar nenhuma lógica; ver os 4
     * métodos privados abaixo dele (`recordFailedAttempt`, `dispatchToolStep`,
     * `dispatchAgentloopStep`, `finalizeStepAttempt`) para onde cada pedaço foi.
     */
    private async executeStep(
        goal: Goal,
        step: PlanStep,
        channelContext: ChannelContext,
        cycle: number,
        state: GoalExecutionState,
        onArtifactDelivered?: (filePath: string) => void,
        isAudioAlreadySent?: () => boolean,
    ): Promise<CycleResult> {
        const startMs = Date.now();

        try {
            // NOTA: a verificação de authorizationScope foi removida daqui.
            // O motivo: quando esse check bloqueava um step, ele retornava `needs_auth`
            // sem criar uma transação no WorkflowEngine e sem `authOptions`, deixando
            // o goal permanentemente preso com `pendingTxnId = undefined` e nenhum
            // botão de autorização enviado ao usuário.
            //
            // ADR-005 (04/08/2026): a premissa que ficou no lugar — "a autorização real é gerida
            // pelo WorkflowEngine via AgentLoop" — não valia para step com `toolName` explícito,
            // que nunca passa pelo AgentLoop. Resultado reproduzido ao vivo em modo SAFE: um
            // `exec_command` planejado executava sem gate nenhum. O gate volta, agora sem o
            // defeito original: pergunta ao MESMO ponto que o AgentLoop
            // (`ToolRegistry.requiresAuthorization`) e cria a transação real, devolvendo
            // `authOptions` — é isso que o handler de `needs_auth` precisa para bloquear o goal
            // com `pendingTxnId` e dar ao usuário como aprovar (botão nos canais de mensageria,
            // rota no Dashboard, ou "sim" por texto via GoalOrchestrator).
            //
            // ADR-005 §13: as referências {{step_N.output}} são resolvidas ANTES do portão, uma vez só. O que ele julga, o
            // que a pessoa lê, o que a transação guarda e o que roda são os mesmos argumentos.
            const alterados: string[] = [];
            const argsDoPasso = step.toolName ? this.resolveStepRefs(step.toolArgs ?? {}, goal, state.saidasCompletas, alterados) : {};
            // Num campo próprio, nunca no `output`: ele é dado para o passo seguinte, e a frase iria parar no arquivo da pessoa.
            const entradaAlterada = alterados.length > 0 ? `este passo usou um texto diferente do original: ${alterados.join('; ')}` : undefined;
            if (entradaAlterada) {
                log.warn(`[STEP-REF-ALTERADO] goal=${goal.id} step=${step.id} tool=${step.toolName}: ${alterados.join('; ')}`);
            }
            if (step.toolName && this.workflowEngine
                && ToolRegistry.requiresAuthorization(step.toolName, argsDoPasso)) {
                const txn = this.workflowEngine.createTransaction(
                    goal.conversationId,
                    step.toolName,
                    argsDoPasso,
                    {
                        workflow: 'goal_step',
                        step: step.toolName,
                        userGoal: goal.userIntent.slice(0, 200),
                        ...(entradaAlterada ? { entradaAlterada } : {}),
                    },
                );
                const authReq = this.authManager.formatRequest(step.toolName, argsDoPasso, txn.id);
                const aviso = entradaAlterada ? `\n\nUm texto desta ação não é o original: ${alterados.join('; ')}.` : '';
                log.warn(`[GoalLoop] [AUTH] step=${step.id} tool=${step.toolName} BLOQUEADO — aguardando autorização txn=${txn.id} (mode=${permissionRegistry.getMode()})`);
                return {
                    outcome: 'needs_auth',
                    confidence: 0.9,
                    output: authReq.text + aviso,
                    authOptions: authReq.options,
                    blocker: {
                        kind: 'missing_permission',
                        toolName: step.toolName,
                        description: `'${step.toolName}' exige autorização do usuário no modo ${permissionRegistry.getMode()}`,
                        detectedAt: Date.now(),
                        suggestedActions: ['Aguardar decisão do usuário'],
                    },
                };
            }

            if (step.toolName) {
                const { toolResult, stepMutations } = await this.dispatchToolStep(goal, step, step.toolName, argsDoPasso, channelContext, isAudioAlreadySent);
                if (toolResult.success && toolResult.output) state.saidasCompletas?.set(chaveDaSaida(goal.planGeneration, step.id), toolResult.output);
                // Sprint 0.8: caminho de tool direta é determinístico, sem heurística — sempre confiável.
                return this.finalizeStepAttempt(goal, step, channelContext, cycle, startMs, toolResult, {
                    stepMutations,
                    entradaAlterada,
                    stepSuccessConfident: true,
                    deferredSendArgs: [],
                });
            }

            // FIX C: acumulador de sends diferidos capturados do AgentLoop.
            // Usa Map<filePath, args> para deduplicar por artefato desde a captura.
            // Evita que o LLM chame send_document N vezes para o mesmo arquivo.
            const deferredSendArgsMap = new Map<string, Record<string, unknown>>();
            const deferredSendArgs: Array<Record<string, unknown>> = []; // view do Map (populado em sync)
            const deferredAudioArgsRef: { current?: Record<string, unknown> } = {};

            const agentloopResult = await this.dispatchAgentloopStep(
                goal, step, channelContext, cycle, state, startMs,
                deferredSendArgsMap, deferredSendArgs, onArtifactDelivered, isAudioAlreadySent, deferredAudioArgsRef,
            );
            if (agentloopResult.earlyReturn) return agentloopResult.cycleResult;
            if (agentloopResult.toolResult.success && agentloopResult.toolResult.output) {
                state.saidasCompletas?.set(chaveDaSaida(goal.planGeneration, step.id), agentloopResult.toolResult.output);
            }

            return this.finalizeStepAttempt(goal, step, channelContext, cycle, startMs, agentloopResult.toolResult, {
                stepEvalForAttempt: agentloopResult.stepEvalForAttempt,
                stepSuccessConfident: agentloopResult.stepSuccessConfident,
                agentloopTraceId: agentloopResult.agentloopTraceId,
                agentloopSubToolCalls: agentloopResult.agentloopSubToolCalls,
                agentloopSubToolHistory: agentloopResult.agentloopSubToolHistory,
                agentloopSubToolFailures: agentloopResult.agentloopSubToolFailures,
                agentloopSubToolWrites: agentloopResult.agentloopSubToolWrites,
                agentloopFeito: agentloopResult.agentloopFeito,
                deferredSendArgs,
                deferredAudioArgs: deferredAudioArgsRef.current,
            });

        } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            this.recordFailedAttempt(goal, step, cycle, startMs, {
                error: errorMsg,
                toolName: step.toolName ?? 'unknown',
                args: step.toolArgs ?? {},
                // O turno do agente que parou com erro já pode ter rodado alguma coisa.
                ...(step.toolName ? {} : { feito: this.feitoNoPasso(goal, startMs) }),
            });
            const cycleResult = this.evaluator.evaluate(goal, step, { success: false, output: '', error: errorMsg });
            log.warn(`[GoalStep] goal=${goal.id} step=${step.id} tool=${step.toolName ?? 'unknown'} EXCEPTION durationMs=${Date.now() - startMs} error="${errorMsg.slice(0, 100)}"`);
            return cycleResult;
        }
    }

    /** O que o turno do agente DESTE passo fez. O rastro mais recente da conversa pode ser o do passo anterior: vale o que começou nele. */
    private feitoNoPasso(goal: Goal, startMs: number): FeitoNoPasso {
        const passos = traceManager.getRecentTraces(10).find(t => t.sessionId === goal.conversationId && t.startTime >= startMs)?.steps ?? [];
        const alteracoes = alteracoesFromTrace(passos);
        const execucoes = execucoesFromTrace(passos);
        return { ...(alteracoes.length ? { alteracoes } : {}), ...(execucoes.length ? { execucoes } : {}) };
    }

    /**
     * ARCH-022: constrói e persiste um `GoalAttempt` de falha — usado pelos 3 pontos de
     * `executeStep()` (guarda de step-name-as-path, catch de exceção) que registram uma
     * tentativa mal-sucedida ANTES de decidir o outcome. A decisão do outcome em si
     * (`evaluator.evaluate`, `needs_auth` direto, etc.) fica com o chamador, não aqui — os 4
     * blocos que o card ARCH-022 descrevia como "quase idênticos" discordam sobre isso: o guard
     * de auth (`needs_auth`) NUNCA chamava `evaluator.evaluate()` (retorna o outcome direto,
     * sem classificação de erro/retry), os outros 3 sempre chamavam. Forçar os 4 num único
     * helper que também decide o outcome teria mudado esse comportamento — por isso o guard de
     * auth constrói seu attempt inline (ver `dispatchAgentloopStep`), não usa este helper.
     */
    private recordFailedAttempt(
        goal: Goal,
        step: PlanStep,
        cycle: number,
        startMs: number,
        opts: { output?: string; error?: string; toolName?: string; args?: Record<string, unknown>; feito?: FeitoNoPasso; subToolWrites?: string[]; subToolHistory?: SubToolExecution[] },
    ): void {
        this.goalStore.addAttempt(goal.id, {
            id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
            planStepId: step.id,
            toolName: opts.toolName ?? 'agentloop',
            args: opts.args ?? {},
            result: 'failure',
            output: opts.output,
            error: opts.error,
            durationMs: Date.now() - startMs,
            executedAt: Date.now(),
            cycle,
            planGeneration: goal.planGeneration ?? 0,
            // ADR-028: passo que falhou (ou teve a resposta bloqueada) pode ter mudado dados antes — continua contado.
            ...opts.feito,
            ...(opts.subToolWrites?.length ? { subToolWrites: opts.subToolWrites } : {}),
            ...(opts.subToolHistory?.length ? { subToolHistory: opts.subToolHistory } : {}),
        });
    }

    /**
     * Issue 049 — política de recuperação de um step cuja resposta a barreira de groundedness bloqueou
     * (ADR-010 §10: "recuperação definida pela camada superior").
     *
     * O attempt vira 'failure' SEM output: a mensagem fixa de bloqueio nunca é produto do step (não pode
     * ser reaproveitada como entrega final nem como evidência de step posterior). O veredito vira FATO
     * na descrição do step — quais afirmações o juiz não confirmou —, não instrução de estratégia
     * (Princípio da Preservação do Raciocínio): o LLM do retry decide o que fazer com ele.
     *
     * Primeira vez: retry do mesmo step (outcome 'partial', consome retryBudget) — o caminho agentloop
     * regenera a resposta, então o fato pode mudar o resultado. Segunda vez (marcador presente) ou sem
     * retryBudget: 'blocked' com kind 'grounding_blocked', que leva ao replan. Mesmo desenho de dois
     * tempos do SEMANTIC-MISMATCH, com marcador próprio para os dois não se confundirem.
     *
     * Fora do escopo (etapa 2 da issue): ADR-010 §9 diz que UNVALIDATED é revalidável sem regerar a
     * resposta; aqui ele ainda regenera, como antes — só deixa de ser confundido com conteúdo ruim.
     */
    private handleGroundingBlock(
        goal: Goal,
        step: PlanStep,
        cycle: number,
        startMs: number,
        block: GroundingBlock,
        feito?: FeitoNoPasso,
    ): CycleResult {
        const MARKER = ' [VERIFICAÇÃO —';
        const description = step.description ?? '';
        const alreadyHinted = description.includes(MARKER);
        const cleanDesc = description.split(MARKER)[0].split(' [ATENÇÃO —')[0];

        this.recordFailedAttempt(goal, step, cycle, startMs, { error: `grounding_blocked:${block.state}`, feito });

        // Correção dirigida (14/10/2026): com o trecho da fonte que o juiz citou, o retry sabe o valor certo — não só o que estava errado.
        const claims = block.unconfirmedClaims.slice(0, 5)
            .map(c => `"${c.claim.slice(0, 160)}" (${c.verdict === 'NOT_SUPPORTED' ? 'os dados coletados contradizem' : 'os dados coletados não confirmam'}` +
                `${c.trecho ? ` — na fonte: "${c.trecho.slice(0, 160)}"` : ''})`)
            .join('; ');
        const omitted = block.unconfirmedClaims.length > 5 ? ` (+${block.unconfirmedClaims.length - 5})` : '';
        const fact = block.state === 'UNVALIDATED'
            ? 'a resposta anterior deste step não pôde ser verificada contra os dados coletados (o verificador não concluiu); nada nela foi considerado falso'
            : `na resposta anterior deste step, estas afirmações não foram confirmadas: ${claims}${omitted}. O verificador só confirma o que aparece nos resultados de ferramentas deste goal — informe os valores como aparecem nas fontes; conversão de fuso, unidade, conta ou contagem só com uma ferramenta, mostrando o valor original`;

        log.warn(
            `[GROUNDING-BLOCK] goal=${goal.id} step=${step.id} state=${block.state}` +
            ` unconfirmed=${block.unconfirmedClaims.length} retryBudget=${goal.retryBudget} alreadyHinted=${alreadyHinted}`
        );

        const blocker: GoalBlocker = {
            kind: 'grounding_blocked',
            toolName: step.toolName,
            description: `Step '${cleanDesc.slice(0, 100)}' teve a resposta bloqueada pela verificação contra os dados (${block.state})${alreadyHinted ? ' após 2 tentativas' : ''}: ${fact}.`,
            userSummary: block.state === 'UNVALIDATED'
                ? `Não foi possível verificar a tempo a resposta da etapa "${cleanDesc.slice(0, 100)}" contra os dados coletados.`
                : block.state === 'NOT_EVALUABLE'
                ? `As evidências coletadas na etapa "${cleanDesc.slice(0, 100)}" não foram suficientes para confirmar os detalhes da resposta.`
                : `A resposta da etapa "${cleanDesc.slice(0, 100)}" trazia afirmações que os dados coletados não confirmaram.`,
            suggestedActions: block.state === 'UNVALIDATED'
                ? ['A falha foi da verificação, não do conteúdo — o mesmo resultado pode ser obtido de novo']
                : block.state === 'NOT_EVALUABLE'
                ? ['Buscar mais detalhes ou usar comando com saída estruturada (--json)', 'Responder com menos detalhes inferidos']
                : ['Obter com ferramenta o dado que sustenta as afirmações não confirmadas', 'Responder só com o que os dados coletados mostram'],
            detectedAt: Date.now(),
        };

        // Gravador de voo (ADR-013): o que o goal fez com o bloqueio do juiz. Ligação com o julgamento por goal/step.
        const repete = goal.retryBudget > 0 && !alreadyHinted;
        gravarEfeito({
            avaliador: 'validacao_saida_contra_evidencia', contexto: { goalId: goal.id, stepId: step.id },
            efeito: repete ? 'goal_repete_step_com_aviso' : 'goal_bloqueado_vai_replanejar',
            detalhe: { estado: block.state, naoConfirmadas: block.unconfirmedClaims.length, retryBudget: goal.retryBudget, replanBudget: goal.replanBudget, msAteExpirar: goal.expiresAt - Date.now() },
        });
        if (repete) {
            const enrichedPlan = goal.currentPlan.map(s =>
                // Sem corte do texto montado: cada parte já tem teto (5 afirmações, 160 chars cada). O antigo `.slice(0, 1200)`
                // partia a dica no meio ("os dados coletados contradizem — na") e a mandava assim ao retry e ao juiz do passo,
                // que reclamou: "a intenção do passo está truncada no meio da marcação [VERIFICAÇÃO]" (15/10/2026).
                s.id === step.id ? { ...s, description: `${cleanDesc}${MARKER} ${fact}.]` } : s
            );
            this.goalStore.update(goal.id, { currentPlan: enrichedPlan });
            return { outcome: 'partial', confidence: 0.3, blocker };
        }
        return { outcome: 'blocked', confidence: 0.2, blocker };
    }

    /**
     * Issue 053 — o provedor de LLM não respondeu ao sub-turno de um step.
     *
     * Attempt 'failure' SEM output (a frase de indisponibilidade nunca é produto do step). Primeira vez
     * neste step: retry ('partial', consome retryBudget) — tolera uma falha passageira. Se o attempt
     * anterior DESTE step também foi falha de provedor: 'failed' com `environment_limit`, que encerra o
     * goal com a mensagem honesta. Replanejar não adianta: o planejador, o validador e o próximo step
     * dependem do mesmo provedor. `userMessage` (a frase do ProviderFactory, já voltada ao usuário) entra
     * como fato da mensagem de falha (`output` do CycleResult), nunca no attempt.
     */
    private handleProviderFailure(
        goal: Goal,
        step: PlanStep,
        cycle: number,
        startMs: number,
        failure: ProviderFailure,
        userMessage: string,
        feito?: FeitoNoPasso,
    ): CycleResult {
        const ERROR_PREFIX = 'provider_unavailable:';
        const previous = goal.attempts.findLast(a => a.planStepId === step.id);
        const repeated = previous?.result === 'failure' && (previous.error ?? '').startsWith(ERROR_PREFIX);

        this.recordFailedAttempt(goal, step, cycle, startMs, { error: `${ERROR_PREFIX}${failure.status}${failure.reason ? `:${failure.reason}` : ''}`, feito });
        log.warn(
            `[PROVIDER-FAILURE] goal=${goal.id} step=${step.id} status=${failure.status} reason=${failure.reason ?? '-'}` +
            ` repeated=${repeated} retryBudget=${goal.retryBudget}`
        );

        const blocker: GoalBlocker = {
            kind: 'environment_limit',
            toolName: step.toolName,
            description: `O provedor de LLM não respondeu ao step '${(step.description ?? '').split(' [')[0].slice(0, 100)}' (${failure.status}${failure.reason ? `, ${failure.reason}` : ''})${repeated ? ' pela segunda vez seguida' : ''}.`,
            // 'usage_limit' é o fato do ProviderFactory (HTTP 429), não interpretação deste texto: aí a causa é dita sem "ou".
            userSummary: failure.reason === 'usage_limit'
                ? 'O provedor de LLM recusou o pedido por limite de uso (HTTP 429) — o modelo não respondeu.'
                : failure.status === 'timeout'
                    ? 'O modelo de linguagem demorou demais para responder.'
                    : 'O modelo de linguagem não respondeu (serviço indisponível ou limite de uso atingido).',
            ...(failure.reason === 'usage_limit' ? { alerta: 'LIMITE DE USO DO PROVEDOR DE IA ATINGIDO' } : {}),
            suggestedActions: [failure.reason === 'usage_limit'
                ? 'Tentar de novo quando o limite de uso do provedor de LLM renovar'
                : 'Tentar de novo quando o provedor de LLM voltar a responder'],
            detectedAt: Date.now(),
        };

        if (!repeated && goal.retryBudget > 0) {
            return { outcome: 'partial', confidence: 0.2, blocker };
        }
        return { outcome: 'failed', confidence: 0.1, blocker, output: userMessage };
    }

    /**
     * ARCH-022: dispatch de step com `toolName` definido — via ToolRegistry + ProactiveRecovery.
     * Extraído do antigo bloco `if (step.toolName) { ... }` de `executeStep()`, sem mudança de
     * lógica.
     */
    private async dispatchToolStep(
        goal: Goal,
        step: PlanStep,
        toolName: string,
        /** Os argumentos do passo com as referências {{step_N.output}} já resolvidas — os mesmos que o portão julgou. */
        resolvedArgs: Record<string, unknown>,
        channelContext: ChannelContext,
        isAudioAlreadySent?: () => boolean,
    ): Promise<{
        toolResult: { success: boolean; output: string; error?: string; artifactPaths?: string[]; exitCode?: number };
        stepMutations?: import('./GoalTypes').ToolMutation[];
    }> {
        // Execução via ToolRegistry com ProactiveRecovery (mutação de args + fallback)
        const registered = this.toolRegistry.get(toolName);
        log.info(
            `[TOOL-DISPATCH] goal=${goal.id} step=${step.id}` +
            ` requested_tool=${toolName}` +
            ` resolved_tool=${registered ? toolName : 'none'}` +
            ` reason=${registered ? 'tool_found_in_registry' : 'tool_not_registered'}` +
            ` args_provided=${step.toolArgs !== undefined}`
        );
        if (toolName === 'send_audio' && isAudioAlreadySent?.()) {
            // Mesmo guard já usado no caminho agentloop (AgentLoop.ts, checks de
            // channelContext.isAudioAlreadySent() antes de chamar send_audio). Esse
            // dispatch direto (step.toolName vindo de um replan do GoalPlanner, sem
            // passar por agentloop) nunca consultava o mesmo sinal — permitindo que um
            // replan por falha em OUTRO step (ex.: extração de PPTX) reenviasse áudio
            // já entregue com sucesso em um ciclo anterior do mesmo goal.
            log.info(
                `[DELIVERY-DEDUP] goal=${goal.id} step=${step.id}` +
                ` artifact="__send_audio_delivered__"` +
                ` reason=already_sent_in_goal_session` +
                ` decision=skip`
            );
            // O reenvio é evitado, mas o CONTEÚDO não pode sumir: este output é o que chega ao
            // usuário quando o send_audio é o último step. Devolver aqui "reenvio evitado" fazia
            // a resposta final ser um diagnóstico interno do dedup — observado em execução real
            // (05/08/2026): o usuário recebeu 73 caracteres de telemetria e um .ogg de 450 KB,
            // sem nenhum texto do que havia sido explicado.
            // Ver docs/ARCHITECTURE/FERRAMENTAS_DE_ENTREGA.md.
            return { toolResult: { success: true, output: String(resolvedArgs['text'] ?? '') } };
        }
        if (!registered) {
            return { toolResult: { success: false, output: '', error: `command not found: ${toolName}` } };
        }
        const getTool = (name: string): ToolExecutorLike | undefined =>
            this.toolRegistry.get(name) as ToolExecutorLike | undefined;
        const toolInstance = registered;
        if (typeof (toolInstance as unknown as ContextAwareTool).setContext === 'function' && channelContext) {
            (toolInstance as unknown as ContextAwareTool).setContext(channelContext.chatId, channelContext.channel, channelContext.userId);
        }
        // ADR-025: um passo DIRETO do objetivo não tem um modelo para acompanhar um comando em segundo plano — aguarda o fim
        // (enquanto o comando trabalha; teto do objetivo e "Parar" continuam valendo).
        // ADR-061: o resultado tem este objetivo como dono, como o de uma etapa do agente.
        const recoveryResult = await executarNoPasso({ goalId: goal.id, stepId: step.id }, () => executarAguardandoComandos(() => this.proactiveRecovery.execute(
            toolName, resolvedArgs, getTool, new Set<string>(),
            undefined,
            { toolsTried: goal.toolsTried, userIntent: goal.userIntent },
        )));
        const toolResult = recoveryResult.result;
        let stepMutations: import('./GoalTypes').ToolMutation[] | undefined;
        if (recoveryResult.recovered) {
            const kind = recoveryResult.mutationKind ?? 'arg_mutation';
            log.info('RECOVERY_OUTCOME',
                `goal=${goal.id} step=${step.id}` +
                ` tool=${recoveryResult.originalToolName ?? toolName}` +
                ` final_tool=${recoveryResult.finalToolName}` +
                ` mutation_kind=${kind}` +
                ` step_passed=${recoveryResult.result.success}`
            );
        }
        if (recoveryResult.recovered && recoveryResult.recoveryNote) {
            const kind = recoveryResult.mutationKind ?? 'arg_mutation';
            log.info(
                `[MUTATION] tool_mutation:\n  tool: ${recoveryResult.originalToolName ?? toolName}\n  kind: ${kind}\n` +
                `  original: ${JSON.stringify(semSigilosos(recoveryResult.originalToolName ?? toolName, recoveryResult.originalArgs ?? {}))}\n` +
                `  modified: ${JSON.stringify(semSigilosos(recoveryResult.finalToolName, recoveryResult.finalArgs))}`
            );
            stepMutations = [{
                originalTool: recoveryResult.originalToolName ?? toolName,
                finalTool: recoveryResult.finalToolName,
                originalArgs: recoveryResult.originalArgs ?? resolvedArgs,
                finalArgs: recoveryResult.finalArgs,
                kind,
            }];
        }
        return { toolResult, stepMutations };
    }

    /**
     * ARCH-022: dispatch de step sem `toolName` — via AgentLoop (sub-turno livre). Extraído do
     * antigo bloco `else { ... }` de `executeStep()`, sem mudança de lógica. Retorna
     * `earlyReturn: true` quando um dos 2 guards de saída dispara (step-name-as-path, botões de
     * auth) — nesses 2 casos o chamador deve devolver `cycleResult` direto, sem passar por
     * `finalizeStepAttempt()` (o guard de auth em particular nunca passou por
     * `evaluator.evaluate()` — ver `recordFailedAttempt` para o porquê).
     */
    private async dispatchAgentloopStep(
        goal: Goal,
        step: PlanStep,
        channelContext: ChannelContext,
        cycle: number,
        state: GoalExecutionState,
        startMs: number,
        deferredSendArgsMap: Map<string, Record<string, unknown>>,
        deferredSendArgs: Array<Record<string, unknown>>,
        onArtifactDelivered?: (filePath: string) => void,
        isAudioAlreadySent?: () => boolean,
        deferredAudioArgsRef?: { current?: Record<string, unknown> },
    ): Promise<
        | { earlyReturn: true; cycleResult: CycleResult }
        | {
            earlyReturn: false;
            toolResult: { success: boolean; output: string; error?: string; artifactPaths?: string[] };
            stepEvalForAttempt?: { confidence: number; reason?: string };
            stepSuccessConfident: boolean;
            agentloopTraceId?: string;
            agentloopSubToolCalls?: string[];
            agentloopSubToolHistory?: SubToolExecution[];
            agentloopSubToolFailures?: Array<{ tool: string; error?: string }>;
            agentloopSubToolWrites?: string[];
            agentloopFeito?: FeitoNoPasso;
        }
    > {
        // Sem tool específica → chama AgentLoop com prompt focado no step
        // ADR-051: orçamento restante efetivo calculado a partir da janela medida do modelo.
        const modeloDaEtapa = process.env.MODEL_CHAT || undefined;
        const teto = typeof this.providerFactory.tetoDeEntrada === 'function'
            ? await this.providerFactory.tetoDeEntrada(modeloDaEtapa)
            : { chars: DECISION_PROMPT_MAX_CHARS, origem: 'padrão (janela do modelo não medida)' };
        const focusLine = goal.cycleFocus
            ? `\nFoco do ciclo: ${goal.cycleFocus}`
            : '';
        const targetFile = this.extractTargetFileFromStep(step, goal);
        const reflectionLine = targetFile
            ? `\n[REFLEXÃO] Arquivo alvo desta tarefa: ${targetFile}\nAntes de usar qualquer ferramenta, confirme que o arquivo corresponde ao alvo acima.`
            : '';
        // C2: detectar intenções que requerem ação observável com dados reais.
        // Se o step pede "mostrar", "listar", "apresentar", "enviar", etc.,
        // o AgentLoop DEVE usar uma ferramenta — não produzir narrativa.
        const OBSERVABLE_PATTERNS = [
            /\b(mostr[ae]r?|list[ae]r?|apresentar?|exibir?|visualizar?)\b/i,
            /\b(enviar?|exportar?|gerar? arquivo|mostrar? resultado)\b/i,
            /\b(apresente|liste|exiba|mostre|envie)\b/i,
        ];
        // S529 (17/12/2026): a etapa cuja saída É o `text` de um send_audio do plano só escreve a resposta — o envio é o
        // passo seguinte. Exigir ferramenta dela fazia o agente inventar um exec_command (E2E real: `Write-Output "..."`,
        // parado na aprovação do modo SAFE). Fato estrutural do plano, lido daqui; as palavras da descrição não decidem.
        // Só a etapa INSERIDA por sanitizePlanSteps (marca escreveOTextoDoAudio): uma etapa do planejador que alimenta o
        // áudio pode ter de buscar dados e continua obrigada a mostrar ferramenta (review de 17/12).
        const escreveTextoDoAudio = step.escreveOTextoDoAudio === true && (goal.currentPlan ?? []).some(s =>
            s.toolName === 'send_audio' && typeof s.toolArgs?.text === 'string' && s.toolArgs.text.trim() === `{{${step.id}.output}}`);
        const requiresObservableExecution = !escreveTextoDoAudio && OBSERVABLE_PATTERNS.some(p => p.test(step.description));
        if (requiresObservableExecution) {
            log.info(
                `[AGENTLOOP-EVIDENCE-CHECK]` +
                ` step=${step.id}` +
                ` task="${step.description.slice(0, 80)}"` +
                ` requires_tool=true` +
                ` reason=observable_action_in_step_description`
            );
        }
        // Diretiva injetada no prompt: previne resposta narrativa quando há ação real a executar.
        // Rodada SAFE da Selic (19/12/2026): a regra mandava "chame obrigatoriamente uma ferramenta" mesmo quando o dado
        // já estava nos resultados dos passos anteriores. As duas etapas que a receberam ("Com o resultado do step_3 …,
        // apresentar a resposta final" e "ENTREGA FINAL (obrigatória, sem tool …)") rodaram o script de novo e pararam
        // na aprovação — 3 pedidos para o mesmo comando; a etapa final sem a regra, na rodada seguinte, só escreveu a
        // resposta. A regra continua exigindo dado real; resultado já obtido conta como dado real.
        const evidenceDirective = requiresObservableExecution
            ? `\n\n[REGRA DE EXECUÇÃO] Esta tarefa exige dados reais. Se eles já estão nos resultados dos passos anteriores ou na ação aprovada desta etapa (abaixo) e nada feito depois os mudou, use-os — não execute de novo o que já rodou. Se faltam, ou se um passo posterior pode tê-los mudado, chame a ferramenta que os produz (list_workspace, read, exec_command, send_document, etc.) antes de responder. Nunca descreva um resultado que não esteja em nenhum dos dois.`
            : '';

        const respostaDirective = GoalExecutionLoop.etapaEscreveARespostaFinal(goal.currentPlan ?? [], step)
            ? GoalExecutionLoop.diretivaDaRespostaFinal(goal.userIntent || goal.objective)
            : '';
        const stepHeader = [
            `[GOAL STEP] ${this.sanitizeStepDescription(step.description)}`,
            `\nContexto do objetivo: ${goal.objective}`,
            focusLine,
            reflectionLine,
            evidenceDirective,
            respostaDirective,
        ].join('');
        const montarPedido = (chars: number, origem: string): string => {
            const cognitiveBlock = this.buildIncrementalExecutionContext(goal, step, state, Math.max(0, chars - stepHeader.length), origem);
            const semResultados = cognitiveBlock ? `${stepHeader}\n${cognitiveBlock}` : stepHeader;
            // Campanha 09/10/2026: os resultados INTEIROS dos passos anteriores e os passos que ainda virão. Antes, esta
            // etapa via 150–200 chars de cada resultado e refazia as consultas (goal de 08/10: "Top 10 losers" 2×,
            // Bitcoin de novo, memória gravada aqui e de novo no passo seguinte do plano).
            return semResultados + GoalExecutionLoop.secaoDoPlanoParaEtapa(goal, step, state, Math.max(0, chars - semResultados.length));
        };
        // Este texto vai ao roteador e aos juízes, que julgam o pedido sem o resto do contexto do agente. O agente recebe o pedido
        // remontado (`pedidoNoTamanho`), no espaço que sobra na janela do modelo do turno depois das instruções e ferramentas.
        const stepPrompt = montarPedido(teto.chars, teto.origem);
        const { channel: goalCh, userId: sessionUserId } = parseSessionKey(goal.sessionKey);
        const stepSessionKey = { channel: goalCh || 'unknown', userId: sessionUserId || goal.conversationId };
        this.sessionManager?.resetTurnToolCounts(stepSessionKey);
        // Evidência real de steps ANTERIORES do MESMO goal (mesma planGeneration) para o juiz de
        // groundedness (ADR-010 C1) — ver comentário de ChannelContext.priorStepEvidence
        // (agentLoopTypes.ts) para o achado real que motivou isto (goal_1786990038154_2uh8m,
        // 17/08/2026). Só entra aqui o que já é fato persistido (result==='success'), nunca uma
        // alegação — mesma fonte de verdade que resolveArtifactPathFromEvidence() já usa.
        const currentGeneration = goal.planGeneration ?? 0;
        // Rodada com o MuseGlimmer (23/12/2026): depois de um replano, o juiz não via o que o plano anterior tinha consultado, e
        // aprovou a umidade de uma cidade como se fosse a da outra. Entram também a ação aprovada DESTA etapa e os resultados das
        // estratégias anteriores — os mesmos que a etapa lê (`secaoDoPlanoParaEtapa`) —, menos os rascunhos de resposta.
        const doPlanoAtual = goal.attempts.filter(a => (a.planGeneration ?? 0) === currentGeneration && (a.planStepId !== step.id || a.acaoAprovada));
        const priorAttempts = [
            ...doPlanoAtual,
            ...GoalExecutionLoop.resultadosDeEstrategiasAnteriores(goal).filter(a => !a.respostaAoUsuario),
        ];
        const arquivosDoPlanoAtual = GoalExecutionLoop.producedArtifactPaths(doPlanoAtual);
        const priorStepEvidence: EvidenceItem[] = [
            ...priorAttempts
                .filter(a => a.result === 'success' && (a.output || fimDoComando(a.exitCode)))
                .map(a => ({
                    id: '',
                    tool: a.toolName,
                    input: (() => { try { return JSON.stringify(a.args ?? {}); } catch { return undefined; } })(),
                    // Campanha 09/10/2026: a saída inteira desta execução, quando existe (o registro guarda só um trecho).
                    // A ação aprovada divide o passo com a etapa que a pediu: a saída inteira guardada ali é a da etapa, não a dela.
                    // Resultado de estratégia anterior vai marcado: um valor velho não pode sustentar a resposta contra o novo (S248).
                    output: ((a.planGeneration ?? 0) === currentGeneration ? '' : `${GoalExecutionLoop.MARCA_DE_ESTRATEGIA_ANTERIOR}\n`)
                        + comFimDoComando(GoalExecutionLoop.resultadoDaTentativa(goal, a, state.saidasCompletas).texto, a.exitCode, a.entradaAlterada),
                    ...((a.planGeneration ?? 0) === currentGeneration ? {} : { deEstrategiaAnterior: true as const }),
                })),
            // Issue 065e: o CONTEÚDO ATUAL dos arquivos que etapas anteriores produziram. A saída de um attempt é
            // guardada cortada, e um arquivo gravado dentro de uma etapa do agente só deixa o caminho
            // (subToolWrites) — a resposta seguinte descrevia o arquivo e o juiz não o via. Goal ENADE (06/10):
            // "o banco contempla Máquina de Turing" REJEITADO, com 8 menções a Turing no .md de 38 KB que o juiz
            // não recebeu. O arquivo em disco é o fato; o teto do motor único (DECISION_PROMPT_MAX_CHARS) cuida do tamanho: o que não cabe é "não avaliável".
            ...GoalExecutionLoop.artifactContentEvidence(arquivosDoPlanoAtual),
            ...GoalExecutionLoop.artifactContentEvidence(GoalExecutionLoop.producedArtifactPaths(priorAttempts).filter(p => !arquivosDoPlanoAtual.includes(p)))
                .map(e => ({ ...e, deEstrategiaAnterior: true as const })),
        ].map((e, i) => ({ ...e, id: `G${i + 1}` }));
        // FIX C + P3-DEDUP: captura sends diferidos com deduplicação por file_path.
        // deferSendDocument só aceita um artefato por caminho único nesta execução.
        const goalChannelContext: ChannelContext = {
            ...channelContext,
            goalTrace: { goalId: goal.id, stepId: step.id, stepDescription: (step.description ?? '').slice(0, 120), planGeneration: currentGeneration, userRequest: goal.userIntent, ...(respostaDirective ? { respostaFinal: true } : {}) },
            ferramentasCarregadas: this.ferramentasCarregadasDoGoal(goal.id),
            // ADR-059, incremento 4: o texto das skills que o plano escolheu vai neste passo, sem nova escolha.
            skillsDoObjetivo: this.goalStore.getById(goal.id)?.skillsDoPlano ?? goal.skillsDoPlano ?? [],
            acoesJaAprovadas: GoalExecutionLoop.acoesJaAprovadasNaEtapa(this.goalStore.getById(goal.id) ?? goal, step.id),
            pedidoNoTamanho: montarPedido,
            priorStepEvidence,
            deliveryTracking: {
                deferSendDocument: (args) => {
                    const fp = String(args['file_path'] ?? args['path'] ?? '');
                    const key = GoalExecutionLoop.logicalArtifactKey(fp) || JSON.stringify(args);
                    if (deferredSendArgsMap.has(key)) {
                        const prev = deferredSendArgsMap.get(key)!;
                        const idx = deferredSendArgs.indexOf(prev);
                        if (idx !== -1) deferredSendArgs[idx] = args;
                        else deferredSendArgs.push(args);
                        deferredSendArgsMap.set(key, args);
                        log.info(
                            `[DELIVERY-DEDUP] artifact="${fp}"` +
                            ` reason=duplicate_defer_in_agentloop` +
                            ` existing_delivery=pending` +
                            ` decision=replace_pending`
                        );
                        if (fp) channelContext.registroDoTurno?.arquivoPronto(fp);
                        return;
                    }
                    deferredSendArgsMap.set(key, args);
                    deferredSendArgs.push(args);
                    log.info(`[DELIVERY-REGISTRY] artifact="${fp}" status=deferred_registered`);
                    // ADR-050: pronto e esperando a entrega; se um reinício cortar o turno, a retomada sabe que existe.
                    if (fp) channelContext.registroDoTurno?.arquivoPronto(fp);
                },
                isDeferredArtifact: (filePath: string) => {
                    const key = GoalExecutionLoop.logicalArtifactKey(filePath);
                    return (key ? deferredSendArgsMap.has(key) : false) || deferredSendArgsMap.has(filePath);
                },
                // CORREÇÃO 1: recebe notificação do DELIVERY-GUARD quando ele entrega
                // um artefato diretamente (sem passar pelo deferSendDocument).
                // Propaga para o caller (executeGoal) via onArtifactDelivered, que tem
                // acesso a sentArtifacts no escopo correto. Isso garante que o path
                // seja registrado antes que o SemanticValidator possa fazer downgrade
                // para 'partial', bloqueando S10 e causando reentregas redundantes.
                onArtifactDelivered: (filePath: string) => {
                    if (filePath) {
                        onArtifactDelivered?.(filePath);
                        log.info(
                            `[DELIVERY-GUARD-REGISTERED] goal=${goal.id}` +
                            ` artifact="${filePath}"` +
                            ` source=delivery_guard_callback`
                        );
                    }
                },
                deferSendAudio: (args) => {
                    if (deferredAudioArgsRef) deferredAudioArgsRef.current = args;
                    log.info('[DELIVERY-REGISTRY] artifact="__send_audio__" status=deferred_registered');
                },
                isAudioAlreadySent: () => isAudioAlreadySent?.() ?? false,
            },
        };
        // S223 originalmente chamava agentLoop.clearActiveTurn(goal.conversationId) aqui num
        // finally próprio — tornado redundante pelo S229: AgentLoop.run() agora garante esse
        // cleanup no seu PRÓPRIO finally, sempre, antes mesmo deste await resolver (sucesso ou
        // exceção). Nada aqui lê activeTurns depois da chamada (ver S229_AgentLoop_
        // RunFinallyClearsActiveTurn.test.ts e S223, reescrito para validar isto).
        // ADR-040: as chamadas do sub-turno saem no [LLM-CALL] com goal=/step= (medição de tokens por objetivo).
        const response: Awaited<ReturnType<AgentLoop['process']>> = await executarNoPasso({ goalId: goal.id, stepId: step.id }, async () => await this.agentLoop.process(
            goal.conversationId,
            stepPrompt,
            sessionUserId ?? goal.conversationId,
            goalChannelContext
        ));
        const text = typeof response === 'string' ? response : response.text;
        const respOptions = typeof response === 'string' ? undefined : response.options;

        // S224 (defesa em profundidade — a causa raiz da auto-colisão foi fechada pelo S229,
        // AgentLoop.run() garante cleanup no próprio finally; isto cobre o caso que continua
        // existindo depois disso: uma colisão legítima entre chamadores distintos — ex: o
        // Scheduler, que chama agentLoop.process() direto sem passar pela fila do MessageBus,
        // colidindo com um step interno de goal em andamento na mesma conversa). Fato estrutural
        // (concurrentTurnRejected), não comparação de string sobre o texto de "Ainda estou
        // processando..." — sem isto, o step era registrado como outcome=success e alimentava a
        // validação com um texto vazio de sentido, disparando um replan que não tinha chance de
        // progredir (o incidente River #2 gastou o replan_budget inteiro assim).
        if (typeof response !== 'string' && response.concurrentTurnRejected) {
            log.warn(`[GoalStep] step rejected as concurrent turn: goal=${goal.id} step=${step.id} — marking failure, not success`);
            const errorMsg = 'internal_concurrent_turn_rejected';
            this.recordFailedAttempt(goal, step, cycle, startMs, { output: text.slice(0, 300), error: errorMsg });
            return { earlyReturn: true, cycleResult: this.evaluator.evaluate(goal, step, { success: false, output: text, error: errorMsg }) };
        }

        // ADR-028: o que o sub-turno mudou, lido ANTES das demais saídas antecipadas (bloqueio, autorização) — nelas também
        // conta. Depois da recusa concorrente: aquela chamada não executou nada. Só o trace que começou NESTE passo: se o
        // sub-turno voltar sem trace próprio, o mais recente da conversa é o do passo anterior, e as mudanças dele contariam
        // duas vezes (code-review do PR #17).
        const feito = this.feitoNoPasso(goal, startMs);

        // Issue 049: a barreira de groundedness (ADR-010 C1) não autorizou a entrega — `text` é a
        // mensagem fixa de bloqueio, escrita para o usuário, não o produto do step. Antes disto ela
        // virava o output do attempt: o StepSemanticValidator (um segundo avaliador LLM) relia a prosa
        // e concluía "output irrelevante", e quando a heurística a aceitava como 'success' ela podia ser
        // entregue como resposta final (6 attempts reais assim, set-out/2026). A recuperação de um
        // bloqueio pertence a esta camada (ADR-010 §10): o veredito chega como fato e decide o rumo
        // aqui, sem passar pelo validador semântico.
        if (typeof response !== 'string' && response.groundingBlock) {
            return { earlyReturn: true, cycleResult: this.handleGroundingBlock(goal, step, cycle, startMs, response.groundingBlock, feito) };
        }

        // Issue 053: o provedor de LLM não respondeu (depois de toda a cadeia de fallback) e `text` é a
        // mensagem fixa de indisponibilidade. Antes ela virava o output do step com 'success' — com a
        // nuvem em HTTP 429, um goal queimou 12 ciclos e 5 replans em 1,3 s, cada step "concluído" com a
        // frase de indisponibilidade do ProviderFactory.
        if (typeof response !== 'string' && response.providerFailure) {
            return { earlyReturn: true, cycleResult: this.handleProviderFailure(goal, step, cycle, startMs, response.providerFailure, text, feito) };
        }

        // Sprint 0.10 (achado L22): correlaciona o attempt com o ExecutionTrace real do
        // sub-turno que acabou de rodar, sem duplicar seu conteúdo — só a referência
        // (traceId, para pivotar em agent_traces/dashboard) e a sequência de nomes de
        // tools chamadas (subToolCalls, decomposição mínima da "caixa-preta" agentloop
        // direto no histórico do goal). traceManager.getRecentTraces() é o mesmo
        // singleton que AgentLoop já usa para persistir/emitir os traces — reaproveitado
        // aqui, nenhum mecanismo novo. Busca pelo mais recente com o mesmo
        // conversationId (traces são unshift'ados, então o primeiro match já é o mais
        // recente); se nada for encontrado (ex: trace pruned do buffer de 50), os campos
        // ficam undefined — falha aberta, sem afetar o resultado do step.
        const relatedTrace = traceManager.getRecentTraces(10).find(t => t.sessionId === goal.conversationId);
        let agentloopTraceId: string | undefined;
        let agentloopSubToolCalls: string[] | undefined;
        let agentloopSubToolHistory: SubToolExecution[] | undefined;
        let agentloopSubToolFailures: Array<{ tool: string; error?: string }> | undefined;
        let agentloopSubToolWrites: string[] | undefined;
        if (relatedTrace) {
            agentloopTraceId = relatedTrace.id;
            agentloopSubToolCalls = relatedTrace.steps
                .filter(s => s.type === 'tool_call')
                .map(s => String(s.data?.tool ?? '').trim())
                .filter(Boolean);
            // ADR-011: o mesmo trace que já dá os NOMES do que foi tentado também sabe o que
            // FALHOU e por quê — `success` sempre esteve aqui, `error` passou a estar. Copiar
            // para o attempt é obrigatório, não redundante: o trace vive num buffer podável
            // (ver o comentário acima), e o attempt é o que persiste. A referência sozinha não
            // basta para um fato de que o goal depende.
            //
            // O erro vai como a ferramenta o escreveu. Truncado só para o goal persistido não
            // crescer sem limite — `api_request` embute o corpo da resposta HTTP no erro.
            agentloopSubToolFailures = relatedTrace.steps
                .filter(s => s.type === 'tool_result' && s.data?.success === false && s.data?.argumentosRecusados !== true)
                .map(s => {
                    const tool = String(s.data?.tool ?? '').trim();
                    const raw = s.data?.error;
                    const error = typeof raw === 'string' && raw.trim() ? raw.slice(0, SUB_TOOL_ERROR_LIMIT) : undefined;
                    return { tool, error };
                })
                .filter(f => f.tool);
            // Issue 057 (G3): caminhos gravados com SUCESSO pelo sub-turno (write/edit), pareando cada tool_result
            // com a tool_call imediatamente anterior da mesma ferramenta (mesmo pareamento estrito de
            // AgentLoop.evidencesFromTrace). Fato para o StepSemanticValidator — NÃO alimenta
            // producedArtifactPaths, que decide qual arquivo enviar (um script auxiliar competiria com a entrega).
            agentloopSubToolWrites = writesFromTrace(relatedTrace.steps);
            agentloopSubToolHistory = subToolHistoryFromTrace(relatedTrace.steps);
        }

        // Guarda de saída: step-name usado como path de arquivo (CR#5)
        const invalidPath = this.detectStepNameAsPath(text);
        if (invalidPath) {
            log.warn(`[GoalStep] step-name-as-path detected: "${invalidPath}" step=${step.id} — marking failure`);
            const errorMsg = `Path inválido na resposta: "${invalidPath}" é um identificador de step, não um arquivo.`;
            this.recordFailedAttempt(goal, step, cycle, startMs, { output: text.slice(0, 300), error: errorMsg, feito });
            return { earlyReturn: true, cycleResult: this.evaluator.evaluate(goal, step, { success: false, output: text, error: errorMsg }) };
        }

        // Se o AgentLoop retornou botões de auth, propaga como needs_auth
        const authOpts = respOptions?.filter(o => o.value?.startsWith('auth:'));
        if (authOpts && authOpts.length > 0) {
            // ADR-005 §8: se a aprovação vier, esta etapa roda de novo — e precisa saber o que este turno já gravou antes de
            // parar, para não repetir (memória criada, arquivo escrito). O histórico das chamadas diz se algo pode ter mudado
            // desde uma ação já aprovada (§9).
            this.recordFailedAttempt(goal, step, cycle, startMs, { output: text.slice(0, 300), feito, subToolWrites: agentloopSubToolWrites, subToolHistory: agentloopSubToolHistory });
            return { earlyReturn: true, cycleResult: { outcome: 'needs_auth' as const, confidence: 0.9, output: text, authOptions: authOpts } };
        }

        // ADR-011 incremento 2: heurística determinística usa fatos estruturais
        // (subToolFailures, comprimento da resposta) em vez de regex sobre prosa.
        const stepEval = this.evaluateAgentStepSuccess(step, text, agentloopSubToolFailures);
        // Nenhuma classificação por regex de prosa é confiante o bastante para ser
        // definitiva — `stepSuccessConfident` só é true quando subToolFailures está
        // vazio E a resposta é não-trivial (fato estrutural). A promoção de 'partial'
        // para 'success' confiante continua vindo de `StepSemanticValidator.
        // shouldPromoteToConfidentSuccess` em `runValidationPhase`.
        const stepSuccessConfident = stepEval.reason === 'no_tool_failures';
        const stepEvalForAttempt = { confidence: stepEval.confidence, reason: stepEval.reason };
        const toolResult = { success: stepEval.success, output: text };

        return { earlyReturn: false, toolResult, stepEvalForAttempt, stepSuccessConfident, agentloopTraceId, agentloopSubToolCalls, agentloopSubToolHistory, agentloopSubToolFailures, agentloopSubToolWrites, agentloopFeito: feito };
    }

    /**
     * ARCH-022: pós-processamento comum aos 2 caminhos de dispatch (tool direto e agentloop) —
     * registra o `GoalAttempt` real do ciclo (com toda a auditoria: mutations, evaluation,
     * trace, artefatos), alimenta SessionManager/toolsTried, avalia o outcome via GoalEvaluator,
     * e injeta os sends diferidos capturados durante um sub-turno agentloop (lista vazia no
     * caminho de tool direto). Extraído do antigo bloco final de `executeStep()`, sem mudança
     * de lógica.
     */
    private finalizeStepAttempt(
        goal: Goal,
        step: PlanStep,
        channelContext: ChannelContext,
        cycle: number,
        startMs: number,
        toolResult: { success: boolean; output: string; error?: string; artifactPaths?: string[]; alteracao?: string; execucao?: string; argumentosRecusados?: true; resultado?: ReferenciaDoResultado; exitCode?: number },
        opts: {
            stepMutations?: import('./GoalTypes').ToolMutation[];
            /** O que a entrada desta tentativa tinha de diferente do original (ADR-061). */
            entradaAlterada?: string;
            stepEvalForAttempt?: { confidence: number; reason?: string };
            stepSuccessConfident: boolean;
            agentloopTraceId?: string;
            agentloopSubToolCalls?: string[];
            agentloopSubToolHistory?: SubToolExecution[];
            agentloopSubToolFailures?: Array<{ tool: string; error?: string }>;
            agentloopSubToolWrites?: string[];
            agentloopFeito?: FeitoNoPasso;
            deferredSendArgs: Array<Record<string, unknown>>;
            deferredAudioArgs?: Record<string, unknown>;
        },
    ): CycleResult {
        const { stepMutations, stepEvalForAttempt, stepSuccessConfident, agentloopTraceId, agentloopSubToolCalls, agentloopSubToolHistory, agentloopSubToolFailures, agentloopSubToolWrites, deferredSendArgs } = opts;
        // ADR-028: passo de tool direta → a alteração do próprio resultado; passo do agente → as do sub-turno.
        const feito: FeitoNoPasso = opts.agentloopFeito ?? {
            ...(toolResult.success && toolResult.alteracao ? { alteracoes: [toolResult.alteracao] } : {}),
            ...(toolResult.execucao ? { execucoes: [toolResult.execucao] } : {}),
        };

        // ADR-061: o texto da etapa do agente não passa pela fronteira das ferramentas. Só o que não cabe no registro é guardado.
        const resultado = toolResult.resultado ?? (!step.toolName && (toolResult.output?.length ?? 0) > attemptOutputLimit(undefined)
            ? guardarResultado({ ferramenta: 'agentloop', pedido: step.description, texto: toolResult.output, conversa: goal.sessionKey, objetivo: goal.id }).referencia
            : undefined);

        // Registrar attempt com auditoria completa (cycle, mutations, evaluation)
        const attempt: GoalAttempt = {
            id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
            planStepId: step.id,
            toolName: step.toolName ?? 'agentloop',
            args: step.toolArgs ?? {},
            // Sprint 0.8 (achados L10/L11/L14/L15): 'success' só quando o resultado veio de
            // um sinal confiável (tool determinística, sinal explícito, ou LLM que de fato
            // confirmou) — caso contrário 'partial': a tarefa produziu output e não falhou
            // explicitamente, mas a conclusão não foi confirmada com confiança suficiente
            // para valer como evidência de sucesso (GoalEvaluator.ts:312 já trata 'partial'
            // como progresso equivalente a 'success', só não como prova de conclusão).
            result: !toolResult.success ? 'failure' : (stepSuccessConfident ? 'success' : 'partial'),
            output: toolResult.output?.slice(0, attemptOutputLimit(step.toolName)),
            ...(resultado ? { resultado } : {}),
            ...(toolResult.exitCode !== undefined ? { exitCode: toolResult.exitCode } : {}),
            error: toolResult.error,
            durationMs: Date.now() - startMs,
            executedAt: Date.now(),
            cycle,
            mutations: stepMutations,
            ...(opts.entradaAlterada ? { entradaAlterada: opts.entradaAlterada } : {}),
            evaluation: stepEvalForAttempt,
            traceId: agentloopTraceId,
            subToolCalls: agentloopSubToolCalls,
            subToolHistory: agentloopSubToolHistory,
            subToolFailures: agentloopSubToolFailures,
            subToolWrites: agentloopSubToolWrites,
            producedArtifactPaths: toolResult.artifactPaths,
            planGeneration: goal.planGeneration ?? 0,
            ...(GoalExecutionLoop.etapaEscreveARespostaFinal(goal.currentPlan ?? [], step) ? { respostaAoUsuario: true as const } : {}),
            ...feito,
            ...(toolResult.argumentosRecusados ? { argumentosRecusados: true as const } : {}),
        };
        this.goalStore.addAttempt(goal.id, attempt);

        // FIX #1: Alimenta SessionManager com resultado da tool para popular
        // activeFiles e deliveredArtifacts — habilita contexto cross-goal de artefatos.
        if (toolResult.success && step.toolName && this.sessionManager) {
            const stepSessionKey = {
                channel: channelContext.channel,
                userId: channelContext.userId ?? goal.conversationId,
            };
            this.sessionManager.recordToolCall(
                stepSessionKey,
                step.toolName,
                JSON.stringify(step.toolArgs ?? {}),
            ).catch(() => {});
        }

        if (step.toolName) {
            this.goalStore.addToolTried(goal.id, step.toolName);
        }

        const cycleResult = this.evaluator.evaluate(goal, step, toolResult);
        if (opts.deferredAudioArgs) {
            cycleResult.deferredAudio = opts.deferredAudioArgs;
        }
        // FIX C: propaga sends diferidos capturados do AgentLoop para o loop principal
        if (deferredSendArgs.length > 0) {
            cycleResult.deferredSends = deferredSendArgs;
            // S8: injeta pseudo-write attempts para artefatos criados pelo AgentLoop.
            // Writes feitos dentro do AgentLoop são invisíveis para goal.attempts (a camada
            // exterior só vê o step agentloop como attempt, não os writes internos).
            // Sem isso, checkClaimsAgainstEvidence derruba achieved=true com [UNVERIFIED-CLAIM]
            // mesmo quando o arquivo foi criado, DELIVERY-GUARD enviou e o usuário recebeu.
            for (const sendArgs of deferredSendArgs) {
                const fp = String(sendArgs['file_path'] ?? sendArgs['path'] ?? '');
                if (!fp) continue;
                // toolName='send_document', não 'write': deferredSendArgs só é populado por
                // deferSendDocument() (send_document interceptado dentro do AgentLoop) — o
                // pseudo-attempt original gravava 'write', mascarando esta entrega de um
                // consumidor que filtre goal.attempts por toolName==='send_document'
                // (achado ao validar a hipótese de captura única, 16/07/2026).
                this.goalStore.addAttempt(goal.id, {
                    id: `att_agentloop_write_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
                    planStepId: step.id,
                    toolName: 'send_document',
                    args: { file_path: fp },
                    result: 'success',
                    output: '[AGENTLOOP-WRITE] Arquivo gravado e entregue pelo AgentLoop',
                    durationMs: 0,
                    executedAt: Date.now(),
                    cycle,
                    producedArtifactPaths: [fp],
                    planGeneration: goal.planGeneration ?? 0,
                });
            }
        }
        const durationMs = Date.now() - startMs;
        log.info(`[GoalStep] goal=${goal.id} step=${step.id} tool=${step.toolName ?? 'agentloop'} outcome=${cycleResult.outcome} durationMs=${durationMs}${cycleResult.blocker ? ` blocker=${cycleResult.blocker.kind}` : ''}${deferredSendArgs.length > 0 ? ` deferred_sends=${deferredSendArgs.length}` : ''}`);
        return cycleResult;
    }

    // ── Step arg template resolution ─────────────────────────────────────────────

    /**
     * Resolve referências {{step_N.output}} nos toolArgs do step antes da execução.
     * O GoalPlanner pode gerar planos onde um step usa o output de step anterior como arg
     * (ex: write com content="{{step_1.output}}"). Sem resolução, o placeholder é escrito
     * literalmente — o arquivo gerado contém o texto "{{step_1.output}}" em vez do conteúdo real.
     * `alterados` recebe, numa frase cada, os textos usados que não são o original (credencial ocultada, parte perdida).
     */
    private resolveStepRefs(
        toolArgs: Record<string, unknown>,
        goal: Goal,
        saidasCompletas?: Map<string, string>,
        alterados: string[] = [],
    ): Record<string, unknown> {
        const STEP_REF = /\{\{(step_\d+)\.output\}\}/g;

        // Build map: planStepId → output do último attempt bem-sucedido (ou parcial — Sprint
        // 0.8: 'partial' significa que a tool rodou e produziu output real, só sem confirmação
        // confiável de conclusão; o texto produzido continua válido para referência por steps
        // seguintes independente da confiança na conclusão da tarefa).
        //
        // Sprint de Provenance: só candidatos da geração vigente entram no mapa — sem isso,
        // `{{step_1.output}}` escrito pelo LLM no plano ATUAL poderia resolver para o output de
        // um "step_1" de uma estratégia já abandonada (mesmo `planStepId`, geração diferente). O
        // FORMATO da referência (`step_N`) não muda — é o mesmo rótulo que o LLM escreveu no
        // JSON do plano vigente; só a fonte dos candidatos é restrita.
        //
        // Fechamento de compatibilidade (achado da Validação Holística): `planGeneration`
        // ausente (attempt legado, anterior à Sprint de Provenance) significa semanticamente
        // "geração 0" — nunca "sempre elegível". Tratar `undefined` como coringa universal
        // deixava um Goal legado (nascido em geração 0, sem essa chave nos attempts antigos)
        // parcialmente vulnerável à MESMA classe de bug que `planGeneration` existe para
        // eliminar: depois de um replan real (geração 0 → 1), os attempts antigos continuariam
        // "elegíveis" para a geração 1, sem nunca terem pertencido a ela. `?? 0` fecha essa
        // exceção sem exigir nenhuma migração de dados — goals legados nunca replanejados
        // continuam se comportando exatamente como antes (geração 0 contra geração 0).
        const currentGeneration = goal.planGeneration ?? 0;
        const stepOutputs = new Map<string, GoalAttempt>();
        for (const attempt of goal.attempts) {
            const sameGeneration = (attempt.planGeneration ?? 0) === currentGeneration;
            if ((attempt.result === 'success' || attempt.result === 'partial') && attempt.output && sameGeneration) {
                stepOutputs.set(attempt.planStepId, attempt);
            }
        }

        if (stepOutputs.size === 0) return toolArgs;

        const resolve = (v: unknown): unknown => {
            if (typeof v !== 'string') return v;
            if (!STEP_REF.test(v)) return v;
            STEP_REF.lastIndex = 0;
            // ADR-061: o conteúdo é o resultado inteiro, não os 300 caracteres do registro.
            const resolved = v.replace(STEP_REF, (_, stepId: string) => {
                const a = stepOutputs.get(stepId);
                if (!a) return '';
                const { texto, falta, ocultadas } = GoalExecutionLoop.saidaParaUsar(goal, a, saidasCompletas);
                const fatos = [
                    ocultadas ? `${ocultadas} credencial(is) trocada(s) por <CREDENCIAL_OCULTADA>` : '',
                    falta ? `só há ${texto.length} caracteres dele, e o resto não está disponível` : '',
                ].filter(Boolean);
                const frase = `no resultado de ${stepId}, ${fatos.join(', e ')}`;
                if (fatos.length > 0 && !alterados.includes(frase)) alterados.push(frase);
                return texto;
            });
            if (resolved !== v) {
                log.info(`[STEP-REF-RESOLVED] replaced "{{${v.match(/\{\{([^}]+)\}\}/)?.[1] ?? '?'}}}" with ${resolved.length} chars from prior step output`);
            }
            return resolved;
        };

        return Object.fromEntries(
            Object.entries(toolArgs).map(([k, v]) => [k, resolve(v)])
        );
    }

    // ── Step success evaluator (fatos estruturais) ─────────────────────────────

    /**
     * Avalia via fatos estruturais se a resposta do sub-turno AgentLoop indica sucesso.
     * Retorna StepEvaluation com confidence.
     *
     * ADR-011 incremento 2: as regex de prosa (`failurePattern`, `successPattern`) foram
     * removidas. Regex procurava tokens como "não consegui", "erro", "concluído" dentro da
     * resposta textual do AgentLoop — interpretação semântica por mecanismo determinístico,
     * violação direta de `RESPONSABILIDADE_ANTES_DO_MECANISMO.md`. O incidente River mostrou
     * o custo: resposta correta ("não foi possível obter o preço") classificada como falha,
     * 12 ciclos, 5 replans, ~11 minutos sem resposta ao usuário.
     *
     * O que fica: apenas sinais objetivos que não dependem de linguagem natural.
     * A pergunta semântica ("a resposta cumpre a intenção?") pertence ao
     * `StepSemanticValidator`, que roda depois para todo step com outcome==='success'.
     *
     * Ordem de precedência:
     *  1. Resposta VAZIA (só espaços) → success=false, conf=0.85
     *  2. subToolFailures undefined (attempts antigos, sem observação) → success=true,
     *     conf=0.70, não-confiante (fallback ao comportamento anterior — ADR-011 §5)
     *  3. subToolFailures com falhas reais → success=true, conf=0.55, não-confiante (o
     *     StepSemanticValidator decide se a resposta cumpre a intenção apesar da falha parcial)
     *  4. subToolFailures vazio (nenhuma falha observada) + resposta não vazia
     *     → success=true, conf=0.80, confiante (fato: ferramentas funcionaram,
     *     resposta produzida — StepSemanticValidator decide se endereça a intenção)
     */
    private evaluateAgentStepSuccess(
        step: PlanStep,
        response: string,
        subToolFailures?: Array<{ tool: string; error?: string }>,
    ): StepEvaluation {
        // 1. Resposta VAZIA — forma objetiva, não conteúdo.
        // Issue 058: era "< 15 chars", e resposta curta e CORRETA virava falha. 06/10/2026: "Quantos itens tem a
        // lista? Responda só o número" — a etapa respondeu "3" (certo), foi gravada como failure ('Erro em
        // unknown: 3'), e o goal girou 10 ciclos/4 replans (~10 min) até falhar. "3", "sim", "R$ 42" são respostas;
        // se uma resposta curta atende ou não é pergunta semântica — do StepSemanticValidator (ADR-011), que já trata
        // saída curta como 'unverifiable' sem rebaixar.
        if (response.trim().length === 0) {
            log.debug(`[GoalLoop] step-heuristic: empty response tool=${step.toolName ?? 'agentloop'}`);
            return { success: false, confidence: 0.85, reason: 'empty_response' };
        }

        // 2. Sem observação estrutural (goals persistidos antes de ADR-011, ou trace prunado)
        //    → conservador: assume progresso não-confiante, como o fallback anterior.
        //    ADR-011 §5: undefined = "não houve observação", nunca "nenhuma falha".
        if (subToolFailures === undefined) {
            log.debug(`[GoalLoop] step-heuristic: no structural observation (subToolFailures undefined) — assuming progress, unconfirmed tool=${step.toolName ?? 'agentloop'}`);
            return { success: true, confidence: 0.70, reason: 'no_structural_observation' };
        }

        // 3. Falhas estruturais: pelo menos uma ferramenta do sub-turno falhou. Isso é fato —
        //    mas "uma ferramenta falhou" não implica "o step falhou": o sub-turno pode ter
        //    chamado outra ferramenta que teve sucesso, e a resposta final pode já responder à
        //    intenção usando o dado dela. Decidir isso ("a resposta cumpre a intenção apesar da
        //    falha parcial?") é pergunta semântica — mesma fronteira do item 4 abaixo, mesmo
        //    dono (`StepSemanticValidator`, que roda logo em seguida para outcome!=='blocked').
        //    Retornar success=false aqui pularia esse dono e decidiria a pergunta semântica por
        //    fato estrutural — exatamente a lacuna que a própria ADR-011 (§8) deixou para um
        //    incremento seguinte ("evaluateAgentStepSuccess e GoalEvaluator decidirem sobre esse
        //    fato em vez de sobre prosa" — a decisão em si, não só o transporte do fato).
        //    Confidence mais baixa que o item 4 (0.55 vs 0.80) mantém `stepSuccessConfident`
        //    falso — `finalizeStepAttempt()` grava o attempt como 'partial', não 'success'
        //    confiante — e é exatamente esse 'partial' que a promoção ARCH-013
        //    (`shouldPromoteToConfidentSuccess`) já existe para confirmar quando o
        //    StepSemanticValidator concluir que a resposta é relevante.
        //    Evidência real (14/08/2026, goal_1786759490993_4ut0j — "incidente River #2"):
        //    crypto_analysis obteve o preço real da River (commit do próprio AgentLoop:
        //    valid=true, risk=0.10), web_search de confirmação falhou no mesmo sub-turno — o
        //    step foi marcado tool_error mesmo assim (blocker desc continha a própria tabela de
        //    preço correta), descartando o dado já obtido e disparando 2 replans que terminaram
        //    entregando um arquivo .txt em vez de responder à pergunta original.
        if (subToolFailures.length > 0) {
            const failedTools = subToolFailures.map(f => f.tool).join(', ');
            log.debug(`[GoalLoop] step-heuristic: structural tool failures [${failedTools}] — deferring to StepSemanticValidator tool=${step.toolName ?? 'agentloop'}`);
            return { success: true, confidence: 0.55, reason: 'partial_tool_failure' };
        }

        // 4. Nenhuma falha observada + resposta não-trivial → as ferramentas funcionaram
        //    e o agente produziu resposta. Se essa resposta cumpre a intenção do step é
        //    pergunta semântica — pertence ao StepSemanticValidator, não a esta função.
        log.debug(`[GoalLoop] step-heuristic: no tool failures, response produced — success tool=${step.toolName ?? 'agentloop'}`);
        return { success: true, confidence: 0.80, reason: 'no_tool_failures' };
    }

    // ── CR#5: Proteção contra step-name-as-path ───────────────────────────────

    /**
     * Remove tokens que parecem IDs de step da descrição antes de enviar ao AgentLoop.
     * Evita que "identificar_no_step_1" seja interpretado como argumento de ferramenta.
     */
    private sanitizeStepDescription(description: string): string {
        return description
            .replace(/\b(identificar|verificar|analisar|executar|criar|enviar)_no_step_\d+\b/gi, '')
            .replace(/\bARQUIVO_(ENCONTRADO|ATUAL|ALVO|TARGET)\b/gi, '')
            .replace(/\bstep_id[:=]\s*\S+/gi, '')
            .trim();
    }

    /**
     * Extrai o arquivo alvo do step para injetar como reflexão no prompt (CR#6).
     * Tenta toolArgs primeiro, depois padrão de extensão na description,
     * e como fallback o último write/edit registrado nas attempts do goal.
     */
    private extractTargetFileFromStep(step: PlanStep, goal: Goal): string | null {
        if (step.toolArgs?.path) return String(step.toolArgs.path);
        if (step.toolArgs?.file_path) return String(step.toolArgs.file_path);

        const fileMatch = step.description.match(/[\w\-/.]+\.(html|js|ts|py|json|css|md|txt|pptx|pdf)/i);
        if (fileMatch) return fileMatch[0];

        const lastWrite = [...goal.attempts]
            .reverse()
            .find(a => (a.toolName === 'write' || a.toolName === 'edit') && a.result === 'success');
        if (lastWrite?.args?.path) return String(lastWrite.args.path);

        return null;
    }

    /**
     * Guarda de saída: detecta quando o AgentLoop usou um nome de step como path de arquivo.
     * Retorna o token problemático se encontrado, null caso contrário.
     */
    private detectStepNameAsPath(agentResponse: string): string | null {
        const STEP_PATH_PATTERNS: RegExp[] = [
            /Arquivo não encontrado:[^\n]*\/(identificar_\w+)(?!\.[a-z]{2,4})/i,
            /Arquivo não encontrado:[^\n]*\/(ARQUIVO_[A-Z_]+)(?!\.[a-z]{2,4})/i,
            /Arquivo não encontrado:[^\n]*\/(step_\d+)(?!\.[a-z]{2,4})/i,
            /Arquivo não encontrado:[^\n]*\/(goal_\w+)(?!\.[a-z]{2,4})/i,
            /ENOENT[^\n]*\/(identificar_\w+)(?!\.[a-z]{2,4})/i,
        ];
        for (const pattern of STEP_PATH_PATTERNS) {
            const match = agentResponse.match(pattern);
            if (match?.[1]) return match[1];
        }
        return null;
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    /**
     * `attemptRecording` decide como o(s) `GoalAttempt`(s) deste step são conciliados —
     * Sprint 0.8.3, achado residual 2 (dupla gravação de `GoalAttempt` para uma única
     * execução lógica). Os 3 modos cobrem os 3 fluxos estruturalmente distintos que chegam
     * aqui:
     *   - 'add' (default): nenhum attempt real foi gravado para este step nesta passagem
     *     (dedup de envio diferido — o step foi pulado; `resumeGoal()` — a autorização foi
     *     processada por uma execução real e distinta via WorkflowEngine, fora deste loop).
     *     Grava um attempt novo, 'success'.
     *   - 'skip': `executeStep()` já gravou o attempt real deste step nesta mesma passagem
     *     (`case 'success':` do switch principal; envio diferido bem-sucedido). Não grava
     *     nada nesse `GoalAttempt` — só lê o que já existe para alimentar a ReflectionMemory
     *     de forma coerente (ver abaixo).
     *   - 'finalize': `executeStep()` já gravou um attempt 'failure' para este step nesta
     *     mesma passagem (sinal de bloqueio de permissão), e uma decisão imediata no mesmo
     *     ciclo (auto-aprovação `needs_auth` em modo DEVELOPER/GOD) resolve esse bloqueio sem
     *     que uma segunda execução real e distinta tenha ocorrido. Corrige o attempt existente
     *     para 'success' em vez de acrescentar um segundo, contraditório.
     */
    private markStepDone(
        goal: Goal,
        step: PlanStep,
        output: string,
        attemptRecording: 'add' | 'skip' | 'finalize' = 'add',
        producedArtifactPaths?: string[],
        alteracoes?: string[],
        /** A ação aprovada que É este passo: o registro leva só um trecho da saída, e a referência é o caminho para o resto. */
        acao?: AcaoAprovada,
    ): void {
        // Após instalação bem-sucedida de dependência, invalida tools + execution
        // para que o próximo replan detecte a ferramenta recém-instalada.
        if (step.id.startsWith('install_')) {
            this.capRegistry.invalidate('tools');
            this.capRegistry.invalidate('execution');
            log.info(`[GoalLoop] dep install step=${step.id} completed — capability cache invalidated`);
        }

        // outcome/confidence usados na ReflectionMemory logo abaixo — 'success'/0.9 por
        // padrão (attempt novo e genuinamente confirmado nos modos 'add'/'finalize'); no modo
        // 'skip', substituídos pelo resultado REAL já gravado por executeStep() (achado
        // residual 1, Sprint 0.8.3: ReflectionMemory precisa refletir o attempt real, não um
        // 'success'/0.9 fixo, senão um 'partial' de baixa confiança fica indistinguível de uma
        // conclusão confirmada para RiskAnalyzer/findToolFailures/findHardConstraints/
        // findCategoryHints).
        let reflectionOutcome: AttemptOutcome = 'success';
        let reflectionConfidence = 0.9;

        if (attemptRecording === 'add') {
            // Registra attempt de sucesso para que buildResult() encontre o output real
            // (sem isso, resumeGoal() marca o step como concluído mas goal.attempts fica vazio
            // e buildResult() cai no fallback genérico "Objetivo concluído.")
            this.goalStore.addAttempt(goal.id, {
                id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
                planStepId: step.id,
                toolName: step.toolName ?? 'agentloop',
                args: step.toolArgs ?? {},
                result: 'success',
                output: output.slice(0, attemptOutputLimit(step.toolName)),
                durationMs: 0,
                executedAt: Date.now(),
                producedArtifactPaths,
                planGeneration: goal.planGeneration ?? 0,
                ...(alteracoes?.length ? { alteracoes } : {}),
                ...(acao?.resultado ? { resultado: acao.resultado } : {}),
                ...(acao?.exitCode !== undefined ? { exitCode: acao.exitCode } : {}),
                ...(acao?.entradaAlterada ? { entradaAlterada: acao.entradaAlterada } : {}),
                ...(acao?.execucao ? { execucoes: [acao.execucao] } : {}),
            });
        } else if (attemptRecording === 'finalize') {
            this.goalStore.finalizeLastAttemptAsSuccess(goal.id, step.id, output);
        } else {
            const existing = goal.attempts.findLast(a => a.planStepId === step.id);
            if (existing) {
                reflectionOutcome = existing.result;
                reflectionConfidence = existing.evaluation?.confidence ?? 0.9;
            }
        }

        // ARCH-007: status='completed' é só o eixo de progressão do plano (não será
        // redespachado) — lastAttemptOutcome carrega a confiança REAL (reflectionOutcome já
        // resolvida acima, incluindo o caso 'skip' que lê o attempt de fato gravado por
        // executeStep()), tornando explícita a divergência que antes só existia dentro de
        // goal.attempts, invisível a partir do PlanStep.
        const updatedPlan = goal.currentPlan.map(s =>
            s.id === step.id
                ? { ...s, status: 'completed' as const, result: output.slice(0, 200), executedAt: Date.now(), lastAttemptOutcome: reflectionOutcome }
                : s
        );
        this.goalStore.update(goal.id, { currentPlan: updatedPlan });

        // Registra na ReflectionMemory.
        // IMPORTANTE: o pattern deve ser `tool_${toolName}` (sem sufixo _success) para que a
        // query de supressão em getFailurePatterns/getHardFailurePatterns encontre o registro
        // aprovado e descarte histórico de falhas obsoleto do mesmo tool.
        this.reflectionMemory.record({
            userInput: goal.userIntent,
            intent: goal.objective.slice(0, 100),
            toolUsed: step.toolName ?? 'agentloop',
            toolOutput: output.slice(0, 200),
            approved: reflectionOutcome !== 'failure',
            reason: reflectionOutcome === 'partial' ? 'step completed with low-confidence signal' : 'step completed successfully',
            confidence: reflectionConfidence,
            pattern: step.toolName ? `tool_${step.toolName}` : 'goal_step_success',
            outcome: reflectionOutcome,
        });
    }

    // ── Contexto cognitivo persistente (P15 → P16) ───────────────────────────

    /**
     * Deriva o contexto cognitivo diretamente de `goal.attempts` e `goal.strategiesTried`,
     * eliminando a dependência do StepCognitiveContext in-memory.
     *
     * Vantagem sobre buildPreviousStepsContext: sobrevive a restarts do processo,
     * pois tudo é derivado do estado persistido no GoalStore (SQLite).
     *
     * Mapeamento de toolName → categoria:
     *   file_read / read_document → filesRead
     *   write / edit              → filesModified
     *   send_document / audio     → generatedArtifacts
     *   exec_command              → executedCommands
     *   goal.strategiesTried      → failedStrategies
     *   attempt.discoveries       → discoveries (ProactiveRecovery + step)
     */
    /**
     * Campanha 09/10/2026 — o que a etapa do agente precisa saber do plano: os RESULTADOS INTEIROS dos passos já
     * feitos (mesma fonte que o juiz recebe) e os passos que ainda virão (para não antecipá-los).
     *
     * Princípio Informação Completa para Decidir: o dado que a etapa vai consolidar não é cortado por número fixo.
     * Se tudo não couber em `orcamentoChars`, a divisão é a de shared/orcamentoDeTexto (a mesma do juiz) e o corte
     * fica declarado no texto. Num goal retomado após reinício, só o trecho guardado existe — também declarado.
     */
    /**
     * S2 (10/10/2026) — o que o juiz de CONCLUSÃO recebe de resultados. Os juízes relataram, no campo "faltou", resultados
     * "truncados": o registro do goal guarda só 300 caracteres da saída de uma ferramenta (e 200 do resultado do passo), e o juiz
     * os recebia assim, sem aviso. Aqui: a saída completa desta execução quando existe (`saidasCompletas`), dividida pela mesma
     * regra do resto do sistema (`limiteComum`), e QUALQUER corte declarado no texto — o do orçamento e o do registro
     * (Informação Completa para Decidir: nunca cortar em silêncio).
     *
     * 18/11/2026 (goal_1795025275187_fhknb, "toda segunda-feira às 9h"): entram também as tentativas que o juiz do passo
     * REBAIXOU para `partial` — a ferramenta rodou e o efeito ficou no sistema (`schedule` criou uma tarefa diária) —,
     * com o veredito dele. Antes só os sucessos entravam: o juiz de conclusão via dois `memory_write`, aprovava, e a resposta
     * dizia "toda segunda-feira" com a tarefa diária errada ativa. E a descrição do passo só vale na mesma geração do plano:
     * os ids se repetem a cada replanejamento ("step_1"), e o `memory_write` da geração anterior saía rotulado com a
     * descrição do passo novo ("Confirmar a persistência do agendamento semanal") — a mesma alegação falsa que o juiz repetiu.
     *
     * Rodada 5 com o Qwen4 (18/12/2026): entram também os argumentos de cada chamada, como o juiz de etapa já recebe
     * (`secaoDoPlanoParaEtapa`). O juiz via a descrição do passo e a saída "6 arquivo(s) copiado(s)", nunca o comando — um
     * `xcopy` para uma pasta nova `playlists/Favoritas/` —, aprovou "adicionei à playlist Favoritas.m3u" e escreveu isso
     * para a pessoa; o `.m3u` estava intacto. O que foi feito é parte do objeto julgado, não só o que a ferramenta respondeu.
     */
    static resultadosParaOJuiz(goal: Goal, state: GoalExecutionState, orcamentoChars: number): { passos: string; ferramentas: string } {
        const executadas = goal.attempts
            .filter(a => a.result === 'success' || a.result === 'partial')
            .map(a => {
                // A ação aprovada divide o `planStepId` com a etapa do agente que a pediu: a saída inteira guardada para esse
                // passo é a resposta da etapa, não a do comando. A dela está inteira no registro (`limiteGuardado`).
                const { texto, falta } = GoalExecutionLoop.resultadoDaTentativa(goal, a, state.saidasCompletas);
                // O validador já lê o arquivo gravado do disco (bloco de artefatos): repetir o conteúdo aqui tirava espaço das
                // saídas (code-review de 18/12/2026).
                return { a, texto, falta, args: GoalExecutionLoop.argsParaMostrar(a) };
            });
        const CABECALHO_POR_ITEM = 120;
        // Argumentos e saídas dividem o mesmo orçamento, pela mesma regra (code-review de 18/12/2026): um `write` de 40 KB
        // descontado à parte zerava todas as saídas e ainda passava do teto.
        const limite = limiteComum([...executadas.map(x => x.texto.length), ...executadas.map(x => x.args.length)], orcamentoChars - executadas.length * CABECALHO_POR_ITEM);
        // O que a etapa do agente consultou por dentro só aparecia como o texto final dela, e o juiz concluía que nada tinha sido
        // consultado (24/12/2026: resposta certa reprovada, um replano e um pedido de aprovação à toa). Fica com o espaço que
        // sobra: não encolhe nenhum resultado que já ia.
        const ocupado = executadas.reduce((s, x) => s + CABECALHO_POR_ITEM + Math.min(x.texto.length, limite) + Math.min(x.args.length, limite), 0);
        const porDentro = GoalExecutionLoop.consultasDasEtapas(goal, executadas.map(x => x.a), orcamentoChars - ocupado);
        const geracaoAtual = goal.planGeneration ?? 0;
        const descricaoDoPasso = (a: GoalAttempt): string => (a.planGeneration ?? 0) === geracaoAtual
            ? goal.currentPlan.find(p => p.id === a.planStepId)?.description ?? ''
            : '';
        const ferramentas = executadas.map(({ a, texto, falta, args: argsInteiros }) => {
            const args = argsInteiros.length > limite
                ? `${argsInteiros.slice(0, limite)}… [argumentos cortados para caber: mostrando ${limite} de ${argsInteiros.length} caracteres]`
                : argsInteiros;
            const cortado = texto.length > limite;
            const corpo = texto ? (cortado ? comecoEFim(texto, limite) : texto) : '(sem output)';
            const notas = [
                a.result === 'partial'
                    ? (a.vereditoDoPasso
                        ? `o juiz do passo acusou que este resultado NÃO corresponde ao pedido (confiança ${a.vereditoDoPasso.confianca.toFixed(2)}): ${a.vereditoDoPasso.motivo} — a ferramenta rodou, e o efeito dela continua no sistema`
                        : 'resultado não confirmado')
                    : '',
                (a.planGeneration ?? 0) !== geracaoAtual ? 'de uma estratégia anterior do plano' : '',
                falta === 'perdido' ? `só os primeiros ${texto.length} caracteres ficaram guardados — o resto não está disponível` : '',
                cortado ? `cortado para caber: mostrando ${limite} de ${texto.length} caracteres` : '',
                a.exitCode === 0 ? 'exit code: 0' : '',
                a.entradaAlterada ?? '',
            ].filter(Boolean);
            const passo = descricaoDoPasso(a);
            return `- ${a.toolName}${args ? ` ${args}` : ''}${passo ? ` (passo: ${passo.slice(0, 120)})` : ''}${notas.length ? ` [${notas.join('; ')}]` : ''}: ${corpo}`
                + (porDentro.get(a) ?? []).map(c => `\n  ↳ chamada feita dentro desta etapa: ${c}`).join('');
        }).join('\n');
        const passos = goal.currentPlan.filter(p => p.status === 'completed').map(p => `- ${p.description}`).join('\n');
        return { passos, ferramentas };
    }

    /**
     * As chamadas que cada etapa do agente fez por dentro, com o que voltou, no espaço dado. A mesma chamada repetida na etapa
     * entra uma vez, a última. O que não coube é dito, e a chamada continua à vista: "consultou e não coube" não é "não consultou".
     */
    static consultasDasEtapas(goal: Goal, etapas: GoalAttempt[], espaco: number): Map<GoalAttempt, string[]> {
        const CABECALHO = 120;
        const CHAMADA_MAX = 300;
        const todos = etapas.filter(a => a.toolName === 'agentloop').flatMap(a => {
            const ultimas = new Map<string, SubToolExecution>();
            for (const s of a.subToolHistory ?? []) {
                if (s.status === 'incomplete' || s.argumentosRecusados) continue;
                ultimas.delete(s.inputKey);
                ultimas.set(s.inputKey, s);
            }
            return [...ultimas.values()].map(s => {
                const doBanco = resultadoGuardado(s.resultado, goal.sessionKey);
                // Argumentos longos viram um código na chave: o pedido guardado com o resultado diz quais eram.
                const chamada = doBanco ? `${s.tool} ${doBanco.pedido}` : s.inputKey.startsWith(`${s.tool}:h:`) ? `${s.tool} (argumentos longos, não registrados)` : s.inputKey.replace(`${s.tool}:`, `${s.tool} `);
                return { a, s, chamada: comecoEFim(chamada, CHAMADA_MAX), texto: s.status === 'error' ? s.error ?? '' : doBanco?.texto.slice(0, doBanco.mostrado) ?? s.saida ?? '', inteiro: doBanco?.tamanho };
            });
        });
        // As mais novas têm a vez: numa etapa com dezenas de chamadas, só a lista delas já passaria do espaço.
        let livre = espaco;
        let primeira = todos.length;
        while (primeira > 0 && livre - CABECALHO - todos[primeira - 1].chamada.length >= 0) livre -= CABECALHO + todos[--primeira].chamada.length;
        const itens = todos.slice(primeira);
        const limite = limiteComum(itens.map(i => i.texto.length), livre);
        const saida = new Map<GoalAttempt, string[]>();
        for (const a of new Set(todos.slice(0, primeira).map(i => i.a))) {
            saida.set(a, [`(${todos.slice(0, primeira).filter(i => i.a === a).length} chamada(s) anterior(es) não couberam aqui)`]);
        }
        for (const { a, s, chamada, texto, inteiro } of itens) {
            const total = inteiro ?? texto.length;
            const mostrado = Math.min(texto.length, limite);
            const notas = [
                s.status === 'error' ? 'falhou' : '',
                mostrado < total ? `mostrando ${mostrado} de ${total} caracteres` : '',
                !texto ? (s.status === 'ok' && s.resultado ? 'o resultado não está mais guardado' : 'sem texto registrado') : '',
                fimDoComando(s.exitCode) ? `exit code: ${s.exitCode}` : '',
            ].filter(Boolean);
            const linha = `${chamada}${notas.length ? ` [${notas.join('; ')}]` : ''}${mostrado > 0 ? `: ${comecoEFim(texto, limite)}` : ''}`;
            saida.set(a, [...(saida.get(a) ?? []), linha]);
        }
        return saida;
    }

    /** O que as outras etapas obtiveram, para julgar a que respondeu sem chamar nada: os mesmos resultados que ela recebeu. */
    private static obtidoAntesDaEtapa(goal: Goal, ultima: GoalAttempt): string[] {
        const geracao = ultima.planGeneration ?? 0;
        const outras = [
            ...GoalExecutionLoop.resultadosDeEstrategiasAnteriores(goal).filter(a => !a.respostaAoUsuario),
            ...goal.attempts.filter(a => (a.planGeneration ?? 0) === geracao && a.planStepId !== ultima.planStepId && (a.result === 'success' || a.result === 'partial')),
        ];
        const diretas = outras.filter(a => a.toolName !== 'agentloop').map(a => {
            const { texto, falta } = GoalExecutionLoop.resultadoDaTentativa(goal, a);
            const anterior = (a.planGeneration ?? 0) === geracao ? '' : `${GoalExecutionLoop.MARCA_DE_ESTRATEGIA_ANTERIOR} `;
            return { chamada: `${anterior}${a.toolName} ${GoalExecutionLoop.argsParaMostrar(a).slice(0, 300)}`.trim(), texto: comFimDoComando(texto, a.exitCode, a.entradaAlterada), falta };
        });
        const cabecalhos = diretas.reduce((n, d) => n + d.chamada.length + 60, 0);
        const limite = Math.max(0, limiteComum(diretas.map(d => d.texto.length), Math.floor(ORCAMENTO_OBTIDO_ANTES / 2) - cabecalhos));
        const linhas = diretas.map(d => `  - ${d.chamada}${d.falta || d.texto.length > limite ? ' [só um trecho]' : ''}: ${comecoEFim(d.texto, limite)}`);
        const resto = ORCAMENTO_OBTIDO_ANTES - linhas.reduce((n, l) => n + l.length, 0);
        return [...linhas, ...[...GoalExecutionLoop.consultasDasEtapas(goal, outras, resto)].flatMap(([a, cs]) =>
            cs.map(c => `  - ${(a.planGeneration ?? 0) === geracao ? '' : `${GoalExecutionLoop.MARCA_DE_ESTRATEGIA_ANTERIOR} `}${c}`))];
    }

    /** ADR-061: o resultado desta tentativa guardado no banco. `undefined`: sem referência, vencido, ou sem banco (teste). */
    private static resultadoDoBanco(goal: Goal, a: GoalAttempt): ResultadoGuardado | undefined {
        return resultadoGuardado(a.resultado, goal.sessionKey);
    }

    /**
     * O resultado de uma tentativa, como quem a executou o viu. Durante a execução, está em `saidasCompletas`; depois de uma
     * pausa ou de um reinício, vem do banco, no mesmo tamanho que tinha (ADR-061); sem os dois, é o trecho do registro.
     * `falta`: ausente = o texto é o resultado inteiro; `guardado` = o inteiro está no banco; `perdido` = o resto se perdeu.
     * `ocultadas`: quantas credenciais foram trocadas ao guardar (só quando o texto vem do banco).
     */
    static resultadoDaTentativa(goal: Goal, a: GoalAttempt, saidasCompletas?: Map<string, string>): { texto: string; falta?: 'guardado' | 'perdido'; ocultadas?: number } {
        // A ação aprovada divide o `planStepId` com a etapa do agente que a pediu: a saída guardada para o passo é a da etapa.
        const completa = a.acaoAprovada ? undefined : saidasCompletas?.get(chaveDaSaida(a.planGeneration, a.planStepId));
        if (completa !== undefined) return { texto: completa };
        const trecho = a.output ?? '';
        const doBanco = trecho.length >= limiteGuardado(a) ? GoalExecutionLoop.resultadoDoBanco(goal, a) : undefined;
        if (doBanco) {
            return { texto: mensagemNoLimite(doBanco.texto, doBanco.mostrado), ...(doBanco.mostrado < doBanco.tamanho || !doBanco.completo ? { falta: 'guardado' as const } : {}), ...(doBanco.ocultadas > 0 ? { ocultadas: doBanco.ocultadas } : {}) };
        }
        return { texto: trecho, ...(trecho.length >= limiteGuardado(a) ? { falta: 'perdido' as const } : {}) };
    }

    /**
     * O resultado inteiro de uma tentativa, para quem vai usá-lo como dado (o argumento de outro passo, um critério conferido
     * no texto), e não para mostrá-lo a um modelo: sem o limite de exibição da ferramenta. `falta`: o texto não é tudo.
     */
    private static saidaParaUsar(goal: Goal, a: GoalAttempt, saidasCompletas?: Map<string, string>): { texto: string; falta: boolean; ocultadas?: number } {
        const doBanco = GoalExecutionLoop.resultadoDoBanco(goal, a);
        if (doBanco && doBanco.mostrado < doBanco.tamanho) return { texto: doBanco.texto, falta: !doBanco.completo, ocultadas: doBanco.ocultadas };
        const { texto, falta, ocultadas } = GoalExecutionLoop.resultadoDaTentativa(goal, a, saidasCompletas);
        return { texto, falta: falta !== undefined, ocultadas };
    }

    static readonly MARCA_DE_ESTRATEGIA_ANTERIOR = '[obtido antes de o plano mudar — se um resultado sem esta marca disser outra coisa sobre o mesmo dado, vale o outro]';

    /**
     * O que as estratégias ANTERIORES do objetivo já obtiveram, uma vez cada (a última execução da mesma chamada), sem o que a
     * estratégia atual refez. Os ids de passo se repetem a cada replano ("step_1"): por isso a etapa só olhava a geração atual —
     * e, depois de um replano "responda com os dados já coletados", não recebia dado nenhum (MuseGlimmer, 23/12/2026: "Curitiba:
     * valor não registrado", com a consulta feita). Aqui a chave é a chamada (ferramenta + argumentos), não o id do passo.
     */
    static resultadosDeEstrategiasAnteriores(goal: Goal): GoalAttempt[] {
        const geracao = goal.planGeneration ?? 0;
        // Sem exigir saída: um comando que deu certo calado (`cat a >> b`) também foi executado — e sumir daqui fazia repeti-lo.
        const comResultado = goal.attempts.filter(a => a.result === 'success' || a.result === 'partial');
        const chave = (a: GoalAttempt): string => a.toolName === 'agentloop'
            ? `agentloop:${chaveDaSaida(a.planGeneration, a.planStepId)}`
            : computeToolInputKey(a.toolName, a.args ?? {});
        const refeitas = new Set(comResultado.filter(a => (a.planGeneration ?? 0) === geracao).map(chave));
        const ultimas = new Map<string, GoalAttempt>();
        for (const a of comResultado) {
            const k = chave(a);
            if ((a.planGeneration ?? 0) === geracao || refeitas.has(k)) continue;
            ultimas.delete(k);
            ultimas.set(k, a);
        }
        return [...ultimas.values()];
    }

    private static argsParaMostrar(a: GoalAttempt): string {
        return argumentosParaMostrar(a.toolName, a.args);
    }

    /**
     * ADR-005 §9: as chamadas que a pessoa já aprovou nesta etapa, deram certo e cujo resultado ainda vale — a memória que a
     * pausa para aprovação apaga do turno. Sai da lista a que foi seguida de algo que pode ter mudado o resultado: aí repetir
     * é uma chamada nova, com o seu próprio pedido.
     */
    static acoesJaAprovadasNaEtapa(goal: Goal, stepId: string): AcaoJaExecutada[] {
        const geracao = goal.planGeneration ?? 0;
        const vigentes = new Map<string, AcaoJaExecutada>();
        const ultimaSaida = new Map<string, string>();
        for (const a of goal.attempts) {
            const gravouArquivo = (a.subToolWrites?.length ?? 0) > 0 || mudaArquivos(a.toolName) || (a.subToolHistory ?? []).some(s => s.status === 'ok' && mudaArquivos(s.tool));
            if (tentativaMudouOAmbiente(a)) {
                for (const [chave, v] of vigentes) if (gravouArquivo || !v.repetiuIgual) vigentes.delete(chave);
            }
            if (!a.acaoAprovada || a.result !== 'success' || a.planStepId !== stepId || (a.planGeneration ?? 0) !== geracao) continue;
            const inputKey = computeToolInputKey(a.toolName, a.args ?? {});
            const { texto: output, falta } = GoalExecutionLoop.resultadoDaTentativa(goal, a);
            const soTrecho = falta !== undefined;
            vigentes.set(inputKey, {
                inputKey, tool: a.toolName, output, soTrecho, executadaEm: a.executedAt,
                ...(falta === 'guardado' && a.resultado ? { resultado: a.resultado } : {}),
                ...(a.pedidoId ? { pedidoId: a.pedidoId } : {}),
                // Trecho igual não prova saída igual: a diferença pode estar depois do corte.
                repetiuIgual: !soTrecho && ultimaSaida.get(inputKey) === output,
            });
            ultimaSaida.set(inputKey, output);
        }
        return [...vigentes.values()];
    }

    /**
     * O que a etapa executou, para o juiz do passo. ADR-005 §9: a etapa que parou para pedir aprovação responde num turno
     * novo; o que ela fez antes de parar e a própria ação aprovada estão em tentativas anteriores da mesma etapa, e contam.
     */
    static fatosDaEtapa(goal: Goal, ultima: GoalAttempt): StepExecutionFacts {
        const daEtapa = goal.attempts.filter(a => a.planStepId === ultima.planStepId && (a.planGeneration ?? 0) === (ultima.planGeneration ?? 0));
        const aprovadas = daEtapa.filter(a => a.acaoAprovada && a.result === 'success');
        // O turno que parou no pedido é a tentativa do agente logo antes da ação aprovada, ou a de antes de o objetivo ser retomado.
        const parados = daEtapa.filter((a, i) => a.toolName === 'agentloop' && a.result === 'failure'
            && (daEtapa[i + 1]?.acaoAprovada || a.executedAt < (goal.parada?.retomadoEm ?? 0)));
        const feitasAntes = parados.flatMap(a => (a.subToolHistory ?? []).filter(s => s.status !== 'incomplete' && !s.argumentosRecusados));
        // Sem registro de arquivos (ex.: step agentloop) é "não registrado", não "nenhum" (Nunca Adivinhar).
        const arquivos = [
            ...parados.map(a => a.subToolWrites), ...aprovadas.map(a => a.producedArtifactPaths), ultima.producedArtifactPaths ?? ultima.subToolWrites,
        ].filter((x): x is string[] => x !== undefined);
        const toolsCalled = [
            ...feitasAntes.map(s => s.tool), ...aprovadas.map(a => a.toolName),
            ...(ultima.subToolCalls ?? (ultima.toolName && ultima.toolName !== 'agentloop' ? [ultima.toolName] : [])),
        ];
        const obtidoAntes = toolsCalled.length === 0 ? GoalExecutionLoop.obtidoAntesDaEtapa(goal, ultima) : [];
        return {
            toolsCalled,
            ...(obtidoAntes.length > 0 ? { obtidoAntes } : {}),
            toolsFailed: [...feitasAntes.filter(s => s.status === 'error').map(s => s.tool), ...(ultima.subToolFailures ?? []).map(f => f.tool)],
            artifacts: arquivos.length > 0 ? arquivos.flat() : undefined,
            ...(aprovadas.length > 0 ? { acoesAprovadas: aprovadas.map(a => {
                const { texto, falta } = GoalExecutionLoop.resultadoDaTentativa(goal, a);
                return { chamada: `${a.toolName} ${GoalExecutionLoop.argsParaMostrar(a)}`.trim(), saida: comFimDoComando(texto, a.exitCode, a.entradaAlterada), soTrecho: falta !== undefined };
            }) } : {}),
        };
    }

    static secaoDoPlanoParaEtapa(goal: Goal, currentStep: PlanStep, state: GoalExecutionState, orcamentoChars: number): string {
        const geracao = goal.planGeneration ?? 0;
        const retomado = goal.parada?.retomadoEm !== undefined;
        // Último attempt com resultado de cada passo desta geração do plano (sem o passo atual).
        const porPasso = new Map<string, GoalAttempt>();
        // ADR-005 §8: a chamada que a pessoa aprovou DENTRO desta etapa já rodou — a etapa roda de novo para terminar a
        // tarefa dela, e precisa ver o que rodou e o que voltou. Sem isto, ela pedia a mesma aprovação outra vez.
        const aprovadasNestaEtapa: GoalAttempt[] = [];
        // O que esta etapa já gravou no turno que parou para pedir a aprovação — ao rodar de novo, não repetir.
        const feitoAntesDaAprovacao: string[] = [];
        // A ação aprovada de um passo ANTERIOR continua sendo resultado dele: a etapa que a pediu terminou com o próprio
        // texto (a última tentativa), e a saída do comando não pode sumir para os passos seguintes.
        const aprovadasPorPasso = new Map<string, GoalAttempt[]>();
        for (const a of goal.attempts) {
            if ((a.planGeneration ?? 0) !== geracao) continue;
            if (a.planStepId === currentStep.id) {
                if (a.acaoAprovada && a.result === 'success') aprovadasNestaEtapa.push(a);
                else if (a.result === 'failure') {
                    for (const x of a.alteracoes ?? []) feitoAntesDaAprovacao.push(x);
                    for (const w of a.subToolWrites ?? []) feitoAntesDaAprovacao.push(`arquivo gravado: ${w}`);
                    for (const s of a.subToolHistory ?? []) {
                        if (s.status !== 'ok') continue;
                        if (s.resultado) {
                            feitoAntesDaAprovacao.push(resultadoVencido(s.resultado, goal.sessionKey)
                                ? `${s.inputKey} — o resultado guardado venceu e foi apagado`
                                : `${s.inputKey} — resultado guardado (${s.resultado.tamanho} caracteres): leia com read_document, filename="${s.resultado.id}"`);
                        } else if (retomado) {
                            feitoAntesDaAprovacao.push(`${s.inputKey}${s.saida ? ` — resultado: ${s.saida}` : ''}`);
                        }
                    }
                }
                continue;
            }
            if (a.acaoAprovada) {
                if (a.result === 'success') aprovadasPorPasso.set(a.planStepId, [...(aprovadasPorPasso.get(a.planStepId) ?? []), a]);
                continue;
            }
            if (a.result === 'success' || a.result === 'partial') porPasso.set(a.planStepId, a);
        }
        const feitos = goal.currentPlan
            .filter(s => porPasso.has(s.id))
            .map(s => {
                const a = porPasso.get(s.id)!;
                // O registro guarda só um trecho: o corte só é declarado quando o trecho atingiu esse limite. Antes a nota saía
                // sempre que a execução não tinha a saída inteira — toda retomada depois de uma aprovação —, e um resultado
                // de 276 caracteres, inteiro, chegava à etapa seguinte como "o resultado completo não está mais disponível";
                // a etapa rodou o script de novo (rodada SAFE da Selic, 19/12/2026). Mesma regra do juiz (`resultadosParaOJuiz`).
                return { passo: s, attempt: a, ...GoalExecutionLoop.resultadoDaTentativa(goal, a, state.saidasCompletas), args: GoalExecutionLoop.argsParaMostrar(a) };
            });
        const idxAtual = goal.currentPlan.findIndex(s => s.id === currentStep.id);
        const seguintes = goal.currentPlan.filter((s, i) => i > idxAtual && s.status !== 'completed');
        const anteriores = GoalExecutionLoop.resultadosDeEstrategiasAnteriores(goal)
            .map(a => ({ a, ...GoalExecutionLoop.resultadoDaTentativa(goal, a, state.saidasCompletas), args: GoalExecutionLoop.argsParaMostrar(a) }));
        const semResultado = GoalExecutionLoop.acaoSemResultado(goal);
        if (feitos.length === 0 && seguintes.length === 0 && aprovadasNestaEtapa.length === 0 && anteriores.length === 0 && !retomado) return '';

        const CABECALHO_POR_ITEM = 220, AVISO_DO_TRECHO = 400;
        const aprovadasAnteriores = feitos.flatMap(f => aprovadasPorPasso.get(f.passo.id) ?? []);
        // Lido uma vez: o tamanho entra no orçamento e o texto, no bloco.
        const lidoDaAprovada = new Map([...aprovadasAnteriores, ...aprovadasNestaEtapa].map(a => [a, GoalExecutionLoop.resultadoDaTentativa(goal, a)] as const));
        const comAviso = [...feitos.map(f => f.attempt), ...anteriores.map(x => x.a), ...lidoDaAprovada.keys()].filter(a => a.resultado).length;
        const limite = limiteComum([...[...feitos, ...anteriores].flatMap(x => [x.texto.length, x.args.length]),
            ...[...aprovadasAnteriores, ...aprovadasNestaEtapa].flatMap(a => [lidoDaAprovada.get(a)!.texto.length, GoalExecutionLoop.argsParaMostrar(a).length])],
            orcamentoChars - (feitos.length + aprovadasAnteriores.length + aprovadasNestaEtapa.length + anteriores.length) * CABECALHO_POR_ITEM - comAviso * AVISO_DO_TRECHO - 600);
        // Os argumentos contam no orçamento como a saída: um comando aprovado com um script de 40 mil caracteres passava da janela.
        const notaDosArgs = (args: string): string => (args.length > limite ? `argumentos cortados: mostrando ${limite} de ${args.length} caracteres` : '');
        // O que falta do resultado: sem a cópia no banco, a etapa só pode ficar sabendo que se perdeu.
        type Lido = { texto: string; falta?: 'guardado' | 'perdido' };
        const notasDoResultado = ({ texto, falta }: Lido, a: GoalAttempt): string[] => [
            falta === 'perdido' ? `só os primeiros ${texto.length} caracteres ficaram guardados — o resto ${resultadoVencido(a.resultado, goal.sessionKey) ? 'venceu e foi apagado' : 'não está disponível'}` : '',
            texto.length > limite ? `cortado para caber: mostrando ${limite} de ${texto.length} caracteres` : '',
        ];
        /** O resultado como a etapa o vê e, depois do trecho, como ler o que ficou de fora. */
        const corpoDoResultado = (a: GoalAttempt, { texto, falta }: Lido): string[] => [
            comecoEFim(texto, limite) || '(sem output)',
            ...(a.resultado && (falta === 'guardado' || texto.length > limite) ? [avisoDoTrecho(Math.min(texto.length, limite), a.resultado)] : []),
        ];
        const blocoDaAprovada = (a: GoalAttempt): string[] => {
            const args = GoalExecutionLoop.argsParaMostrar(a);
            const lido = lidoDaAprovada.get(a)!;
            const notas = [
                ...notasDoResultado(lido, a),
                a.exitCode === 0 ? 'exit code: 0' : '',
                a.entradaAlterada ?? '',
                notaDosArgs(args),
            ].filter(Boolean);
            return [`\n--- ${a.toolName}${args ? ` ${args.slice(0, limite)}` : ''}${notas.length ? ` [${notas.join('; ')}]` : ''}`,
                ...corpoDoResultado(a, lido)];
        };
        const linhas: string[] = [];
        if (retomado) linhas.push(`\n\n[${GoalExecutionLoop.fatoDaParada(goal)}: confira de novo só o que esta etapa precisa que esteja atual]`);
        if (anteriores.length > 0) {
            linhas.push('\n\n[O QUE JÁ FOI EXECUTADO ANTES DE O PLANO MUDAR — aconteceu de verdade: use os dados que ainda valem (se um resultado do plano atual disser outra coisa sobre o mesmo dado, vale o do plano atual), confira neles os valores citados no pedido desta etapa e não repita o que já foi alterado]');
            for (const x of anteriores) {
                const notas = [
                    x.a.respostaAoUsuario ? 'rascunho de resposta que não concluiu o objetivo — não é fonte de dados' : '',
                    x.a.result === 'partial' ? `resultado não confirmado${x.a.vereditoDoPasso ? `: ${x.a.vereditoDoPasso.motivo}` : ''}` : '',
                    ...notasDoResultado(x, x.a),
                    x.a.exitCode === 0 ? 'exit code: 0' : '',
                    x.a.entradaAlterada ?? '',
                    notaDosArgs(x.args),
                ].filter(Boolean);
                linhas.push(`\n--- ${x.a.toolName}${x.args ? ` ${x.args.slice(0, limite)}` : ''}${notas.length ? ` [${notas.join('; ')}]` : ''}`, ...corpoDoResultado(x.a, x));
            }
            linhas.push('\n[FIM DO QUE FOI EXECUTADO ANTES]');
        }
        if (feitos.length > 0) {
            linhas.push('\n\n[RESULTADOS DOS PASSOS ANTERIORES DESTE OBJETIVO — dados já obtidos; use-os e só busque de novo o que faltar]');
            for (const f of feitos) {
                const notas = [
                    f.attempt.result === 'partial' ? 'resultado não confirmado' : '',
                    ...notasDoResultado(f, f.attempt),
                    f.attempt.exitCode === 0 ? 'exit code: 0' : '',
                    f.attempt.entradaAlterada ?? '',
                    notaDosArgs(f.args),
                ].filter(Boolean);
                linhas.push(`\n--- ${f.passo.id} · ${f.passo.toolName ?? 'agentloop'}${f.args ? ` ${f.args.slice(0, limite)}` : ''} — ${f.passo.description}${notas.length ? ` [${notas.join('; ')}]` : ''}`);
                linhas.push(...corpoDoResultado(f.attempt, f));
                const aprovadas = aprovadasPorPasso.get(f.passo.id) ?? [];
                if (aprovadas.length > 0) {
                    linhas.push(`  [ação aprovada pelo usuário e executada no ${f.passo.id}]`);
                    for (const a of aprovadas) linhas.push(...blocoDaAprovada(a));
                }
            }
            linhas.push('\n[FIM DOS RESULTADOS ANTERIORES]');
        }
        if (semResultado) {
            linhas.push(`\n[AÇÃO DESTE OBJETIVO QUE COMEÇOU E NÃO TEVE RESULTADO REGISTRADO — confira o que existe antes de repetir]`,
                `\n--- ${semResultado.toolName} ${GoalExecutionLoop.argsParaMostrar(semResultado).slice(0, limite)}: ${semResultado.error}`);
        }
        const antesDaAprovacao = feitoAntesDaAprovacao.map(x => `  • ${x}`);
        if (aprovadasNestaEtapa.length > 0) {
            linhas.push('\n[AÇÃO DESTA ETAPA JÁ APROVADA PELO USUÁRIO E EXECUTADA — não a repita; use o resultado abaixo para concluir a tarefa desta etapa]');
            for (const a of aprovadasNestaEtapa) linhas.push(...blocoDaAprovada(a));
            if (feitoAntesDaAprovacao.length > 0) {
                linhas.push('\nAntes de pedir a aprovação, esta etapa já tinha feito (não repita):', ...antesDaAprovacao);
            }
            linhas.push('\n[FIM DA AÇÃO APROVADA]');
        } else if (retomado && antesDaAprovacao.length > 0) {
            linhas.push('\n[O QUE ESTA ETAPA JÁ TINHA FEITO ANTES DE O OBJETIVO PARAR — não repita]', ...antesDaAprovacao);
        }
        if (seguintes.length > 0) {
            linhas.push('\n[PRÓXIMOS PASSOS DO PLANO — serão executados depois desta etapa; não os faça agora]');
            for (const s of seguintes) linhas.push(`  • ${s.id} · ${s.toolName ?? 'agentloop'} — ${s.description}`);
        }
        return linhas.join('\n');
    }

    private buildIncrementalExecutionContext(
        goal: Goal,
        currentStep: PlanStep,
        state: GoalExecutionState,
        orcamentoMaximo?: number,
        origemTeto?: string,
    ): string {
        const attempts = goal.attempts;

        // ── Derivar categorias a partir de goal.attempts ─────────────────────
        // hash?: extraído do header do read_tool "[Arquivo: ... | hash=<sha1>]"
        const filesRead: Array<{ path: string; summary?: string; hash?: string }> = [];
        const filesModified: string[] = [];
        const generatedArtifacts: string[] = [];
        const executedCommands: string[] = [];
        const discoveries: string[] = [];

        const seenPaths = new Set<string>();

        for (const attempt of attempts) {
            if (attempt.result === 'failure') continue; // só attempts bem-sucedidos para contexto positivo

            const pathArg = String(attempt.args['path'] ?? attempt.args['file_path'] ?? '');

            // ARTIFACT-DRIFT FIX: incluir 'read' na detecção (antes só file_read/read_document)
            if (['read', 'file_read', 'read_document'].includes(attempt.toolName)) {
                if (pathArg && !seenPaths.has(`read:${pathArg}`)) {
                    seenPaths.add(`read:${pathArg}`);
                    // Extrai hash do header "[Arquivo: ... | hash=<sha1>]"
                    const hashMatch = attempt.output?.match(/\|\s*hash=([a-f0-9]{8,12})/i);
                    filesRead.push({
                        path: pathArg,
                        summary: attempt.output?.slice(0, 100).replace(/\n/g, ' '),
                        hash: hashMatch?.[1],
                    });
                }
            } else if (['write', 'edit'].includes(attempt.toolName)) {
                if (pathArg && !seenPaths.has(`mod:${pathArg}`)) {
                    seenPaths.add(`mod:${pathArg}`);
                    filesModified.push(pathArg);
                }
            } else if (['send_document', 'send_audio'].includes(attempt.toolName)) {
                if (pathArg && !seenPaths.has(`art:${pathArg}`)) {
                    seenPaths.add(`art:${pathArg}`);
                    generatedArtifacts.push(pathArg);
                }
            } else if (attempt.toolName === 'exec_command') {
                const cmd = String(attempt.args['command'] ?? '');
                if (cmd && !executedCommands.includes(cmd.slice(0, 120))) {
                    executedCommands.push(cmd.slice(0, 120));
                }
            }

            // Descobertas anotadas explicitamente (campo novo do GoalAttempt)
            if (attempt.discoveries?.length) {
                for (const d of attempt.discoveries) {
                    if (!discoveries.includes(d)) discoveries.push(d);
                }
            }
        }

        // ── Montar bloco de contexto ──────────────────────────────────────────
        // Passos concluídos e seus resultados: ver secaoDoPlanoParaEtapa (fonte única, resultados inteiros).
        const lines: string[] = ['[CONTEXTO COGNITIVO — leia antes de executar]'];

        if (goal.isConstruction && goal.roadmap && goal.roadmap.length > 0) {
            lines.push('\n🚧 MODO CONSTRUÇÃO INCREMENTAL ATIVO 🚧');
            lines.push('Roadmap do projeto:');
            for (let i = 0; i < goal.roadmap.length; i++) {
                const marker = i === goal.currentMilestoneIndex ? '👉' : (i < (goal.currentMilestoneIndex ?? 0) ? '✓' : ' ');
                lines.push(`  ${marker} Marco ${i + 1}: ${goal.roadmap[i]}`);
            }
            const activeMilestone = goal.roadmap[goal.currentMilestoneIndex ?? 0];
            lines.push(`\nFoco atual (MARCO ${ (goal.currentMilestoneIndex ?? 0) + 1 }): ${activeMilestone}`);
        }

        if (goal.cycleFocus) {
            lines.push(`\nFoco do ciclo atual: ${goal.cycleFocus}`);
        }

        // D: GoalProgressModel — visão dimensional do progresso para o AgentLoop
        // Elimina re-discovery e orienta o agente para o que ainda falta
        if (state.progressModel && state.progressModel.components.length > 0) {
            const pm = state.progressModel;
            const pending = pm.components.filter(c => c.status !== 'completed');
            const done = pm.components.filter(c => c.status === 'completed');
            if (done.length > 0 || pending.length > 0) {
                lines.push(`\nProgresso do objetivo (${pm.overallPercent}% concluído):`);
                for (const c of done) {
                    lines.push(`  ✓ ${c.label}${c.evidence ? ` — ${c.evidence.slice(0, 60)}` : ''}`);
                }
                for (const c of pending) {
                    const icon = c.status === 'failed' ? '✗' : '○';
                    lines.push(`  ${icon} ${c.label} — PENDENTE`);
                }
                if (pending.length > 0) {
                    lines.push(`  ⚑ Foco: complete ${pending.map(c => c.label).join(', ')}`);
                }
            }
        }

        // ARTIFACT-DRIFT FIX: separa arquivos lidos-e-depois-modificados (stale) dos apenas lidos
        const staleFiles = filesRead.filter(f => filesModified.includes(f.path));
        const freshReadFiles = filesRead.filter(f => !filesModified.includes(f.path));

        // [ARTIFACT-STATE]: compara hash do momento da leitura com hash atual em disco
        for (const stale of staleFiles) {
            try {
                const current = lerArquivoDeTexto(stale.path).texto;
                const diskHash = crypto.createHash('sha1').update(current).digest('hex').slice(0, 12);
                const matches = stale.hash ? stale.hash === diskHash : null;
                log.info(
                    `[ARTIFACT-STATE] goal=${goal.id}` +
                    ` path="${stale.path}"` +
                    ` disk_hash=${diskHash}` +
                    ` context_hash=${stale.hash ?? '(unknown)'}` +
                    ` matches=${matches ?? 'unknown'}`
                );
            } catch {
                log.warn(`[ARTIFACT-STATE] goal=${goal.id} path="${stale.path}" readable=false`);
            }
        }

        if (staleFiles.length > 0) {
            lines.push('\n⚠️ ARQUIVOS MODIFICADOS APÓS LEITURA — REQUERE RELEITURA ANTES DE USAR:');
            for (const f of staleFiles) {
                lines.push(`  ⚠️ ${f.path} — conteúdo em cache pode estar DESATUALIZADO. Releia antes de qualquer modificação.`);
            }
        }

        if (freshReadFiles.length > 0) {
            lines.push('\nArquivos já lidos neste ciclo (válidos enquanto não modificados):');
            for (const f of freshReadFiles.slice(-8)) {
                lines.push(`  • ${f.path}${f.summary ? ` — ${f.summary}` : ''}`);
            }
        }

        if (filesModified.length > 0) {
            lines.push('\nArquivos modificados nesta sessão:');
            for (const f of filesModified.slice(-5)) {
                lines.push(`  • ${f}`);
            }
        }

        if (generatedArtifacts.length > 0) {
            lines.push('\nArtefatos já gerados (verificar antes de regenerar):');
            for (const a of generatedArtifacts.slice(-5)) {
                lines.push(`  • ${a}`);
            }
        }

        if (goal.strategiesTried.length > 0) {
            lines.push('\nEstratégias que falharam (NÃO repetir):');
            for (const f of goal.strategiesTried.slice(-4)) {
                lines.push(`  ✗ ${f}`);
            }
        }

        if (executedCommands.length > 0) {
            lines.push('\nComandos executados com sucesso:');
            for (const c of executedCommands.slice(-5)) {
                lines.push(`  $ ${c}`);
            }
        }

        if (discoveries.length > 0) {
            lines.push('\nDescobertas automáticas (recovery / mutations):');
            for (const d of discoveries.slice(-4)) {
                lines.push(`  ℹ ${d}`);
            }
        }

        // Log de observabilidade: mede reuso de contexto
        const ctxItems = filesRead.length + filesModified.length + generatedArtifacts.length + executedCommands.length;
        if (ctxItems > 0) {
            log.debug(`[GoalLoop] ctx_reuse goal=${goal.id} step=${currentStep.id} reads=${filesRead.length} mods=${filesModified.length} artifacts=${generatedArtifacts.length} cmds=${executedCommands.length} strategies=${goal.strategiesTried.length}`);
        }

        if (lines.length === 1) return '';

        lines.push('\n[FIM DO CONTEXTO COGNITIVO]');
        const fullBlock = lines.join('\n');
        if (orcamentoMaximo === undefined || fullBlock.length <= orcamentoMaximo) {
            return fullBlock;
        }
        if (orcamentoMaximo <= 0) return '';
        const template = (mantidos: number) =>
            `\n...[contexto cognitivo cortado pelo sistema: exibindo primeiros ${mantidos} de ${fullBlock.length} caracteres — teto derivado de ${origemTeto ?? 'janela medida'}]\n[FIM DO CONTEXTO COGNITIVO]`;
        const maxRodape = template(fullBlock.length).length;
        if (orcamentoMaximo < maxRodape) return '';
        const mantidos = orcamentoMaximo - maxRodape;
        return fullBlock.slice(0, mantidos) + template(mantidos);
    }

    /**
     * Atualiza o cognitiveContext com os resultados de um step concluído.
     * Extrai via pattern matching: arquivos lidos, comandos, artefatos.
     */
    private updateCognitiveContext(step: PlanStep, output: string, state: GoalExecutionState): void {
        const ctx = state.cognitiveContext;
        const text = output.slice(0, 800);

        // ARTIFACT-DRIFT FIX: incluir 'read' no rastreamento (antes só file_read/read_document)
        if (['read', 'file_read', 'read_document'].includes(step.toolName ?? '')) {
            const pathArg = step.toolArgs?.path ?? step.toolArgs?.file_path;
            if (typeof pathArg === 'string' && pathArg) {
                const alreadyTracked = ctx.filesRead.some(f => f.path === pathArg);
                if (!alreadyTracked) {
                    const summary = text.slice(0, 100).replace(/\n/g, ' ');
                    const hashMatch = output.match(/\|\s*hash=([a-f0-9]{8,12})/i);
                    ctx.filesRead.push({ path: pathArg, summary: summary || undefined, hash: hashMatch?.[1] });
                }
            }
        }

        // Arquivos modificados (write/edit): invalidar entrada de filesRead para forçar releitura
        if (step.toolName === 'write' || step.toolName === 'edit') {
            const pathArg = step.toolArgs?.path ?? step.toolArgs?.file_path;
            if (typeof pathArg === 'string' && pathArg) {
                if (!ctx.filesModified.includes(pathArg)) {
                    ctx.filesModified.push(pathArg);
                }
                // ARTIFACT-DRIFT FIX: remove da lista "já lidos" — o conteúdo em cache está desatualizado
                const prevRead = ctx.filesRead.find(f => f.path === pathArg);
                if (prevRead) {
                    ctx.filesRead = ctx.filesRead.filter(f => f.path !== pathArg);
                    log.info(`[ARTIFACT-STATE] goal=(cognitiveContext) path="${pathArg}" invalidated=true context_hash=${prevRead.hash ?? '(unknown)'}`);
                }
            }
        }

        // Artefatos gerados (send_document, arquivos com extensão conhecida no output)
        if (step.toolName === 'send_document' || step.toolName === 'send_audio') {
            const pathArg = step.toolArgs?.path ?? step.toolArgs?.file_path;
            if (typeof pathArg === 'string' && pathArg && !ctx.generatedArtifacts.includes(pathArg)) {
                ctx.generatedArtifacts.push(pathArg);
            }
        }

        // Extrai caminhos de arquivos mencionados no output (ex: "criou /workspace/foo.pdf")
        const artifactMatches = text.matchAll(/(?:criou|gerou|salvo|saved|created?|written?)\s+[`'"]?(\/?[\w./\\-]+\.\w{2,5})[`'"]?/gi);
        for (const m of artifactMatches) {
            if (!ctx.generatedArtifacts.includes(m[1])) {
                ctx.generatedArtifacts.push(m[1]);
            }
        }

        // Comandos executados
        if (step.toolName === 'exec_command') {
            const cmd = step.toolArgs?.command;
            if (typeof cmd === 'string' && cmd && !ctx.executedCommands.includes(cmd)) {
                ctx.executedCommands.push(cmd.slice(0, 120));
            }
        }

        // Outputs importantes (sucesso com conteúdo útil)
        if (text.length > 30) {
            const shortOutput = text.slice(0, 200).replace(/\n+/g, ' ');
            ctx.importantOutputs.push(shortOutput);
            // Limitar a 6 outputs
            if (ctx.importantOutputs.length > 6) ctx.importantOutputs.shift();
        }

        // Leitura de arquivos via exec_command (cat, head, etc.)
        if (step.toolName === 'exec_command') {
            const catMatch = (step.toolArgs?.command as string | undefined)?.match(/\bcat\s+([^\s|;&]+)/);
            if (catMatch?.[1] && !ctx.filesRead.some(f => f.path === catMatch[1])) {
                ctx.filesRead.push({ path: catMatch[1] });
            }
        }
    }

    /**
     * ARCH-008 (S17/reabertura, 2026-07-19): reconstrói o `GoalProgressModel` de um goal que já
     * tem histórico real (`goal.currentPlan`/`goal.attempts`) — usado por `runLoop()` na
     * inicialização de `state`, para que `resumeGoal()` (chamado por
     * `GoalOrchestrator.resumeFromAuth()` toda vez que uma ação perigosa é aprovada) não zere a
     * barra de progresso de um goal que já tem steps concluídos. Antes desta correção,
     * `state.progressModel` sempre nascia `{components: [], overallPercent: 0}` — correto para
     * `executeGoal()` (goal novo), mas incorreto para `resumeGoal()` (mesmo goal, retomado).
     *
     * Deriva de `PlanStep.status`/`PlanStep.lastAttemptOutcome` (ARCH-007, S13 — sinal
     * restart-safe já persistido por step) em vez de re-escanear `goal.attempts` manualmente
     * (o desenho original de julho fazia isso; `lastAttemptOutcome` já resolve a mesma pergunta,
     * reescanear seria uma 2ª fonte da mesma informação). Fórmula de `overallPercent` espelha a
     * já usada em `adoptNewPlan` (linha ~574): `completed / (completed + pendentes do plano
     * atual)` — percentual do plano inteiro, não só dos componentes já tocados (diferente de
     * `updateProgressModel`, que soma incrementalmente só o que já foi processado nesta rodada).
     *
     * Para `executeGoal()` (plano todo `pending`, sem `lastAttemptOutcome`): `components=[]`,
     * `overallPercent=0` — idêntico ao literal fixo que existia antes desta correção, zero
     * mudança nesse caminho.
     */
    private buildInitialProgressModel(goal: Goal): GoalProgressModel {
        const components: ProgressComponent[] = [];
        for (const step of goal.currentPlan) {
            if (step.status === 'completed') {
                components.push({
                    id: `step_${step.id}`,
                    label: step.description.slice(0, 100),
                    status: 'completed',
                    completedAt: step.executedAt,
                });
            } else if (step.status === 'pending' && step.lastAttemptOutcome) {
                components.push({
                    id: `step_${step.id}`,
                    label: step.description.slice(0, 100),
                    status: 'in_progress',
                });
            }
        }
        const completedCount = components.filter(c => c.status === 'completed').length;
        const pendingCount = this.getPendingSteps(goal.currentPlan).length;
        const totalWork = completedCount + pendingCount;
        return {
            goalId: goal.id,
            components,
            overallPercent: totalWork > 0 ? Math.round((completedCount / totalWork) * 100) : 0,
            updatedAt: Date.now(),
        };
    }

    /**
     * Atualiza o GoalProgressModel com o resultado de um step.
     * Permite rastrear o progresso por componente, não só binário sucesso/falha.
     */
    private updateProgressModel(
        step: PlanStep,
        status: ProgressComponent['status'],
        evidence: string | undefined,
        state: GoalExecutionState,
    ): void {
        if (!state.progressModel) return;

        const componentId = `step_${step.id}`;
        const existing = state.progressModel.components.find(c => c.id === componentId);

        if (existing) {
            existing.status = status;
            existing.evidence = evidence?.slice(0, 200);
            if (status === 'completed') existing.completedAt = Date.now();
        } else {
            state.progressModel.components.push({
                id: componentId,
                label: step.description.slice(0, 100),
                status,
                evidence: evidence?.slice(0, 200),
                completedAt: status === 'completed' ? Date.now() : undefined,
            });
        }

        const total = state.progressModel.components.length;
        const done = state.progressModel.components.filter(c => c.status === 'completed').length;
        state.progressModel.overallPercent = total > 0 ? Math.round((done / total) * 100) : 0;
        state.progressModel.updatedAt = Date.now();
    }

    /**
     * Q1 — Contextualização espiral: enriquece o entendimento do objetivo antes de cada
     * ciclo de planejamento, consultando memória semântica e padrões de reflexão.
     * (Inlined de GoalContextualizer para reduzir fragmentação.)
     */
    private async contextualize(goal: Goal, cycleNumber: number, priorFeedback?: string): Promise<string> {
        // ADR-046 (teste real, 30/11/2026): sem o instante atual, "Me avisa amanhã às 15h30" virou um passo `exec_command`
        // com Python só para descobrir a data de amanhã — parado pelo modo SAFE. O relógio é fato medido: vai primeiro.
        const parts: string[] = [agoraParaOPlanejador()];

        // Feedback do ciclo anterior (Q4 → Q1) e complementos do usuário têm prioridade antes de
        // blocos de memória para que PromptComposer.enforceMemoryBudget() não os corte no fim.
        if (priorFeedback && cycleNumber > 1) {
            parts.push(
                `Análise do ciclo ${cycleNumber - 1} (o que não funcionou):\n` +
                `${priorFeedback}\n` +
                `→ Ajuste a estratégia para resolver especificamente este problema.`
            );
        }

        // Memória semântica relevante ao objetivo
        try {
            const nodes = await this.memory.semanticSearch(goal.userIntent, 3);
            const relevant = nodes.filter(n => n.content && n.content.trim().length > 10);

            // Complementa a busca semântica pura (só embedding, limit=3) com a camada de
            // KEYWORD do MultiLayerRetriever — a mesma que o ContextBuilder já usa dentro dos
            // turnos do AgentLoop. Evidência real (05/07/2026): uma preferência de cidade padrão
            // para previsão do tempo ("sempre que perguntar sem informar a cidade, considere
            // [cidade padrão]") tinha score alto via camada KEYWORD quando o AgentLoop consultava
            // o contexto do step de send_audio — mas o PLANNER nunca via essa preferência,
            // porque contextualize() só fazia semanticSearch (puro embedding, sem boost de
            // keyword, sem tier de preferência). Resultado: o step de "weather" foi planejado
            // sem cidade, e a previsão saiu para uma cidade errada em vez do padrão salvo pelo
            // usuário.
            const alreadyIncluded = new Set(relevant.map(n => n.id));
            let keywordRelevant: Array<{ id: string; type: string; content: string }> = [];
            try {
                const retriever = new MultiLayerRetriever(this.memory.getDatabase());
                const keywordCandidateIds = retriever.keywordSearch(goal.userIntent, 5)
                    .filter(c => !alreadyIncluded.has(c.nodeId))
                    .slice(0, 3)
                    .map(c => c.nodeId);
                if (keywordCandidateIds.length > 0) {
                    const placeholders = keywordCandidateIds.map(() => '?').join(',');
                    const rows = this.memory.getDatabase().prepare(
                        `SELECT id, type, content FROM memory_nodes WHERE id IN (${placeholders}) AND (lifecycle_state IS NULL OR lifecycle_state = 'ACTIVE')`
                    ).all(...keywordCandidateIds) as Array<{ id: string; type: string; content: string }>;
                    keywordRelevant = rows.filter(r => r.content && r.content.trim().length > 10);
                }
            } catch (err) {
                log.warn('[GoalLoop] Q1 keyword memory search error:', String(err));
            }

            const allRelevant = [...relevant, ...keywordRelevant];
            if (allRelevant.length > 0) {
                const lines = allRelevant.map(n => {
                    /**
                     * COMPATIBILIDADE LEGADA
                     *
                     * Remove prefixos de paths absolutos de outros ambientes
                     * que ficaram gravados na memória persistida do sistema.
                     *
                     * Exemplo de dado afetado:
                     *   "mantém a pasta /home/X/Y/workspace/arquivos para..."
                     *   → "mantém a pasta arquivos para..."
                     *
                     * Objetivo: impedir que o LLM aprenda a gerar paths absolutos
                     * da VPS a partir de memórias antigas, causando geração de
                     * caminhos inválidos no ambiente atual.
                     *
                     * Meta de longo prazo: migrar memórias persistidas para
                     * conterem apenas caminhos relativos ou nomes de arquivo.
                     *
                     * QUANDO REMOVER:
                     * Quando todos os nós de memória relevantes já contiverem
                     * apenas caminhos relativos ou não contiverem paths.
                     */
                    const content = String(n.content).replace(
                        /\/(?:home|Users)\/[^\s/]+\/[^\s/]+\/workspace\/([^\s,;'")\]]*)/g,
                        '$1'
                    );
                    return `- [${n.type}] ${content.slice(0, 150)}`;
                });
                parts.push(`Contexto da memória (relevante ao objetivo):\n${lines.join('\n')}`);
            }
        } catch (err) {
            log.warn('[GoalLoop] Q1 memory search error:', String(err));
        }

        // ADR-059, incremento 4: saiu daqui a "descoberta" de skills por gatilho no pedido (Sprint 3.7A / ADR-040), que dizia
        // ao planejador "as instruções delas já estão no contexto". O planejador recebe a lista de títulos e escolhe ele mesmo
        // (campo `skills` do plano); o texto das escolhidas vai em cada passo.

        // Padrões de falha conhecidos (tools já tentadas) — ARCH-006: findToolFailures()
        // agrega por tool_used real (não por `pattern` livre), então falhas do mesmo tool
        // gravadas sob patterns diferentes somam num único sinal em vez de se fragmentarem.
        const failureHints = goal.toolsTried
            .map(t => this.reflectionMemory.findToolFailures(t))
            .filter(Boolean);
        if (failureHints.length > 0) {
            parts.push(`Histórico de execuções com ferramentas já usadas:\n${failureHints.join('\n')}`);
        }

        // Artefatos entregues em goals anteriores da mesma sessão (P1.1)
        // Permite que o GoalPlanner saiba que um arquivo já foi entregue ao usuário
        // e não tente re-gerar ou re-ler de um path incorreto.
        try {
            if (this.sessionManager && goal.sessionKey) {
                const { channel: ch, userId: uid } = parseSessionKey(goal.sessionKey);
                const deliveredBlock = this.sessionManager.getDeliveredArtifactsBlock(
                    { channel: ch || 'unknown', userId: uid || 'unknown' }
                );
                if (deliveredBlock) {
                    parts.push(deliveredBlock);
                }
            }
        } catch (err) {
            log.warn('[GoalLoop] Q1 delivered artifacts error:', String(err));
        }

        // Fallback persistente para o bloco acima: SessionManager.deliveredArtifacts é um Map
        // em memória, apagado por cleanupInactiveSessions após só 10-15min sem atividade. Um
        // usuário que pausa a conversa por mais tempo que isso e volta pedindo para editar "o
        // que você me mandou" perde esse contexto — o planner cai de volta a explorar o
        // workspace inteiro (compartilhado por TODOS os goals/temas já executados, de qualquer
        // sessão) sem nenhum sinal de qual arquivo é o certo. Reproduzido ao vivo (09/07,
        // gap de 22min entre 18:44 e 19:06): usuário pediu para tornar editável "esse que
        // mandou" (aula_ipv4_vs_ipv6.md) e recebeu de volta um arquivo sobre "DHCP e IP Manual"
        // — tema de um goal antigo completamente não relacionado, só por ordem alfabética do
        // workspace. goal.sentArtifacts é persistido em SQLite por goal (sobrevive a esse
        // cleanup e a reinícios do processo) — consultamos os goals recentes da MESMA sessão
        // como fonte complementar, sempre presente independente do estado da memória.
        try {
            if (goal.sessionKey) {
                const recentGoals = this.goalStore.getRecentBySession(goal.sessionKey, 5)
                    .filter(g => g.id !== goal.id && g.sentArtifacts && g.sentArtifacts.length > 0);
                const paths = new Set<string>();
                for (const g of recentGoals) for (const p of g.sentArtifacts ?? []) paths.add(p);
                if (paths.size > 0) {
                    parts.push(
                        `ARQUIVOS ENTREGUES EM GOALS ANTERIORES DESTA SESSÃO (persistente — use estes paths exatos ao referenciar "o arquivo que você me mandou"):\n` +
                        [...paths].map(p => `- ${p}`).join('\n')
                    );
                }
            }
        } catch (err) {
            log.warn('[GoalLoop] Q1 recent-session sentArtifacts error:', String(err));
        }

        // Estado atual do workspace — paths criados/modificados neste goal.
        // Injetado em plan() e replan() para garantir consistência de paths entre ciclos.
        // Sem este bloco o replanner não sabe que landing-page/index.html existe e cria
        // index.html na raiz, gerando path drift.
        // Rodada com o Qwen4 (18/12/2026): a lista vinha só de `write`/`edit` diretos com sucesso; o README escrito dentro de
        // uma etapa do agente (marco 4) não aparecia, e o ajuste do roteiro criou o marco 6 "Garantir que o README.md exista"
        // (~3 min a mais). Mesma fonte da evidência do juiz (producedArtifactPaths: inclui o que a etapa do agente escreveu),
        // com as tentativas parciais — a escrita aconteceu — e só o que existe em disco agora (fato medido, não alegação).
        const priorWrittenPaths = GoalExecutionLoop.producedArtifactPaths(goal.attempts, { incluirParciais: true })
            .filter(p => { try { return fs.existsSync(resolvePath(p).resolved); } catch { return false; } });
        if (priorWrittenPaths.length > 0) {
            const unique = [...new Set(priorWrittenPaths)];
            parts.push(
                `ESTADO ATUAL DO WORKSPACE\n\nArquivos já criados/modificados neste goal:\n` +
                unique.map(p => `  - ${p}`).join('\n') +
                `\n\nIMPORTANTE: mantenha estes caminhos exatos. Não recrie os arquivos em ` +
                `diretórios diferentes. Continue a partir desta estrutura.`
            );
        }

        const context = parts.join('\n\n');
        if (context) {
            log.info(`[GoalLoop] Q1 cycle=${cycleNumber} context_len=${context.length}`);
        }
        return context;
    }

    /**
     * Registra uma estratégia que falhou para evitar repetição nos próximos steps.
     * Persiste em goalStore.strategiesTried (SQLite) para sobreviver a restarts.
     * O cognitiveContext.failedStrategies é mantido como cache in-memory (compatibilidade).
     */
    private recordFailedStrategy(step: PlanStep, reason: string, goalId: string | undefined, state: GoalExecutionState): void {
        const strategy = step.toolName
            ? `${step.toolName}: ${step.description.slice(0, 80)}`
            : step.description.slice(0, 100);
        const entry = `${strategy} — ${reason.slice(0, 80)}`;

        // Persiste no GoalStore (durável, read-by buildIncrementalExecutionContext)
        if (goalId) {
            this.goalStore.addStrategyTried(goalId, entry);
        }

        // Cache in-memory para a sessão atual (compatibilidade com código legado)
        GoalExecutionLoop.adicionarEstrategiaFalhada(state, entry);
    }

    private static adicionarEstrategiaFalhada(state: GoalExecutionState, entry: string): void {
        if (!state.cognitiveContext.failedStrategies.includes(entry)) {
            state.cognitiveContext.failedStrategies.push(entry);
            if (state.cognitiveContext.failedStrategies.length > 6) {
                state.cognitiveContext.failedStrategies.shift();
            }
        }
    }

    /**
     * Assinatura estrutural objetiva de progresso (zero hash de saída textual livre e zero
     * dependência de `step.id` mutável em `progressModel.components`).
     * Captura entregas, artefatos verificados, escritas em disco, mutações ADR-028,
     * marcos, critérios satisfeitos e chamadas DISTINTAS que deram certo: num objetivo de consulta, o avanço é a informação
     * nova, e ela não deixa arquivo. Repetir a mesma chamada não conta, mesmo que a saída varie.
     */
    static assinaturaDeProgresso(goal: Goal, _state: GoalExecutionState, sentArtifacts: Set<string>): string {
        const sent = sentArtifacts.size;
        const produced = new Set(GoalExecutionLoop.producedArtifactPaths(goal.attempts)).size;
        const writes = new Set(goal.attempts.flatMap(a => a.subToolWrites ?? [])).size;
        const alteracoes = new Set(goal.attempts.flatMap(a => a.alteracoes ?? [])).size;
        const chamadasComExito = new Set(goal.attempts.flatMap(a => [
            ...(a.result === 'success' && a.toolName !== 'agentloop' ? [computeToolInputKey(a.toolName, a.args ?? {})] : []),
            ...(a.subToolHistory ?? []).filter(s => s.status === 'ok').map(s => s.inputKey),
        ])).size;
        const milestone = goal.currentMilestoneIndex ?? 0;
        const criteriaMet = (goal.successCriteria ?? [])
            .filter(c => c.status === 'met')
            .map(c => c.id)
            .sort()
            .join(',');
        return `${sent}|${produced}|${writes}|${alteracoes}|${chamadasComExito}|${milestone}|${criteriaMet}`;
    }

    private avaliarStallNoReplano(
        goal: Goal,
        state: GoalExecutionState,
        sentArtifacts: Set<string>,
        totalCycles: number,
        totalReplans: number,
        ultimaAssinatura: string | null,
        consecutivosAntes: number,
        priorFeedback: string | undefined,
    ): { assinaturaAtual: string; consecutivos: number; priorFeedback: string | undefined; motivoStall?: string } {
        const assinaturaAtual = GoalExecutionLoop.assinaturaDeProgresso(goal, state, sentArtifacts);
        const consecutivos = ultimaAssinatura !== null && assinaturaAtual === ultimaAssinatura
            ? consecutivosAntes + 1
            : 0;
        if (consecutivos >= GOAL_LIMITS.STALL_DETECTION_WINDOW) {
            const motivoStall = `Interrompido após ${consecutivos} replanejamentos consecutivos sem progresso líquido (ciclos=${totalCycles}, replans=${totalReplans}).`;
            log.warn(`[GoalLoop] STALL-DETECTED goal=${goal.id} ${motivoStall}`);
            return { assinaturaAtual, consecutivos, priorFeedback, motivoStall };
        }
        const notaStall = consecutivos >= 1 && !priorFeedback?.includes('[AVISO DE PROGRESSO]:')
            ? `${priorFeedback ? `${priorFeedback}\n` : ''}[AVISO DE PROGRESSO]: O replanejamento anterior não produziu progresso líquido. Mude de abordagem ou ferramenta para destravar o objetivo.`
            : priorFeedback;
        return { assinaturaAtual, consecutivos, priorFeedback: notaStall };
    }

    /**
     * Pergunta ao LLM se o objetivo foi realmente atingido após todos os steps concluírem.
     * Fallback conservador: assume achieved=true em caso de erro (evita loop infinito).
     */
    /**
     * Avalia cada critério do checklist deterministicamente contra os attempts do goal.
     * Retorna os critérios com status atualizado e um indicador global:
     *   - 'all_met'       → todos cumpridos, sem precisar de LLM
     *   - 'some_pending'  → pelo menos 1 pendente que não pôde ser determinado
     *   - 'clearly_unmet' → pelo menos 1 critério visivelmente não cumprido
     */
    private evaluateCriteria(goal: Goal, saidasCompletas?: Map<string, string>): {
        result: 'all_met' | 'some_pending' | 'clearly_unmet';
        updated: SuccessCriterion[];
        metCount: number;
        summary: string;
    } {
        if (!goal.successCriteria || goal.successCriteria.length === 0) {
            return { result: 'some_pending', updated: [], metCount: 0, summary: '' };
        }

        const updated: SuccessCriterion[] = goal.successCriteria.map(c => ({ ...c }));
        // Os critérios são do marco atual: as tentativas de marcos anteriores não os cumprem (um `send_document` do marco 1
        // fechava o critério de entrega do marco 2 antes de o marco 2 enviar nada; code-review de 18/12/2026).
        const desdeOMarco = goal.marcoIniciadoEm ?? 0;
        const successAttempts = goal.attempts.filter(a => a.result === 'success' && a.executedAt >= desdeOMarco);

        for (const criterion of updated) {
            if (criterion.status === 'met') continue; // já confirmado anteriormente

            const relevant = criterion.tool
                ? successAttempts.filter(a => a.toolName === criterion.tool)
                : successAttempts;

            switch (criterion.check) {
                case 'tool_succeeded': {
                    // ARCH-012: um send_document bem-sucedido de QUALQUER arquivo não prova que o
                    // arquivo CERTO foi entregue — mesma checagem de tipo que já existe em
                    // checkClaimsAgainstEvidence (fechando o bug de 09/07, .py aceito no lugar de
                    // .pptx) precisa valer aqui também, senão este caminho mais rápido (roda ANTES
                    // do LLM validador) esconde o mesmo problema que a checagem lenta pega.
                    const typeMatched = criterion.tool === 'send_document'
                        ? relevant.filter(a => isExpectedDeliverableFile(
                            goal.userIntent,
                            String(a.args?.['file_path'] ?? a.args?.['path'] ?? ''),
                        ))
                        : relevant;
                    if (typeMatched.length > 0) {
                        criterion.status = 'met';
                        criterion.metAt = Date.now();
                        criterion.evidence = typeMatched[typeMatched.length - 1].output?.slice(0, 120);
                    } else {
                        criterion.status = 'unverifiable';
                    }
                    break;
                }
                case 'output_contains': {
                    const valor = criterion.value ?? '';
                    const texto = relevant.map(a => GoalExecutionLoop.saidaParaUsar(goal, a, saidasCompletas).texto).find(t => t.includes(valor));
                    if (texto !== undefined) {
                        criterion.status = 'met';
                        criterion.metAt = Date.now();
                        // O trecho onde o valor aparece: num resultado longo, o começo não o mostraria.
                        const onde = Math.max(0, texto.indexOf(valor) - 40);
                        criterion.evidence = texto.slice(onde, onde + 120);
                    } else if (relevant.length > 0) {
                        // Há attempts mas nenhum contém o valor esperado — critério não cumprido
                        criterion.status = 'unverifiable'; // aguarda mais execução
                    } else {
                        criterion.status = 'unverifiable';
                    }
                    break;
                }
                case 'output_not_contains': {
                    // Precisa de pelo menos um attempt com output para avaliar
                    const withOutput = relevant.filter(a => a.output && a.output.trim().length > 0);
                    if (withOutput.length > 0) {
                        // Ausência só se afirma sobre o texto inteiro: o que se perdeu pode conter o valor.
                        const { texto, falta } = GoalExecutionLoop.saidaParaUsar(goal, withOutput[withOutput.length - 1], saidasCompletas);
                        if (!falta && !texto.includes(criterion.value ?? '')) {
                            criterion.status = 'met';
                            criterion.metAt = Date.now();
                            criterion.evidence = `"${criterion.value}" não encontrado no output`;
                        } else {
                            criterion.status = 'unverifiable'; // ainda presente, ou não dá para saber
                        }
                    } else {
                        criterion.status = 'unverifiable';
                    }
                    break;
                }
                case 'file_exists': {
                    // exec_command com output não-vazio = arquivo encontrado
                    const found = relevant.find(a => a.output && a.output.trim().length > 0);
                    if (found) {
                        criterion.status = 'met';
                        criterion.metAt = Date.now();
                        criterion.evidence = found.output?.slice(0, 80);
                    } else {
                        criterion.status = 'unverifiable';
                    }
                    break;
                }
                case 'pending_send_verified_on_disk': {
                    // ARCH-018 (S18/reabertura): mesma lógica que vivia como `structuralBypass`
                    // solto em `runValidationPhase` — checagem DIRETA de disco (`fs.statSync`),
                    // não depende de nenhum `GoalAttempt`. Existe pra fechar o deadlock histórico
                    // (goal cujo único trabalho restante é reenviar um arquivo que já existia
                    // ANTES do goal começar, sem nenhum `write`/`exec_command` como evidência —
                    // `file_exists`/`tool_succeeded` nunca teriam attempt pra consultar).
                    //
                    // Achado real (issue 037/039, 2026-09-22, goal_1790086129179_0dv0c): este
                    // bypass é uma pergunta ESTRUTURAL ("o arquivo existe, com tipo/tamanho
                    // esperado?") — legítima por determinismo. Mas o cenário que ele resolve
                    // (ARCH-018) pressupõe goal SEM histórico de reprovação: nada tinha rodado
                    // ainda quando o bypass foi desenhado. Sem essa guarda, ele também disparava
                    // quando o arquivo FOI escrito no mesmo goal e o validador LLM já tinha
                    // avaliado esse exato conteúdo como NÃO atendendo ao pedido (`achieved=false`,
                    // 2 ciclos antes) — "o artefato satisfaz a intenção do usuário?" é pergunta
                    // semântica (RESPONSABILIDADE_ANTES_DO_MECANISMO.md), e este checker de disco
                    // não tem — nem deveria ter — evidência para respondê-la. `goal.blockers` já
                    // carrega essa evidência (reprovações anteriores, sejam elas semânticas ou
                    // técnicas); em vez de criar um avaliador novo, o bypass passa a checar essa
                    // evidência já existente (regra de evidência: corrige o fluxo de informação,
                    // não soma outro avaliador). Qualquer blocker prévio no goal desativa o atalho
                    // e cai para o caminho normal (LLM validator) — mais conservador do que o
                    // necessário no caso raro de um blocker não relacionado ao artefato, mas nunca
                    // erra para o lado de pular uma reprovação semântica real.
                    // Envio levado de um marco concluído (S540) fica de fora: o arquivo é do marco anterior e não prova o
                    // trabalho do atual. Sem envio do próprio marco, o atalho não vale e o juiz decide (code-review 18/12/2026).
                    const pendingSendSteps = this.getPendingSteps(goal.currentPlan, 'send_document').filter(s => s.levadoDoMarco === undefined);
                    const hasPriorBlocker = goal.blockers.length > 0;
                    // Quando este goal executou com sucesso uma tool produtora de artefato
                    // (ex: exec_command/ssh_exec/write), um arquivo antigo no workspace cujo
                    // mtime antecede goal.createdAt NÃO foi gerado por este goal — bloquear
                    // o bypass impede despachar um arquivo errado de outra sessão sem passar
                    // pelo validador para escolher o artefato realmente gerado nesta execução.
                    const hasProducerAttempt = goal.attempts.some(a =>
                        a.result === 'success' &&
                        (a.toolName === 'exec_command' || a.toolName === 'ssh_exec' || a.toolName === 'write')
                    );
                    let staleAfterProducer = false;
                    const allVerified = !hasPriorBlocker && pendingSendSteps.length > 0 && pendingSendSteps.every(s => {
                        const fp = String(s.toolArgs?.file_path ?? s.toolArgs?.path ?? '');
                        if (!fp) return false;
                        if (!isExpectedDeliverableFile(goal.userIntent, fp)) return false;
                        try {
                            const { resolved } = resolvePath(fp);
                            const st = fs.statSync(resolved);
                            if (st.size < MIN_DELIVERABLE_SIZE) return false;
                            if (
                                hasProducerAttempt &&
                                typeof goal.createdAt === 'number' &&
                                st.mtimeMs < goal.createdAt - TOLERANCIA_DO_RELOGIO_DO_DISCO_MS
                            ) {
                                staleAfterProducer = true;
                                return false;
                            }
                            return true;
                        } catch {
                            return false;
                        }
                    });
                    if (allVerified) {
                        const artifactList = pendingSendSteps
                            .map(s => String(s.toolArgs?.file_path ?? s.toolArgs?.path ?? ''))
                            .join(',');
                        log.info(
                            `[VALIDATION-BYPASS] goal=${goal.id}` +
                            ` reason=only_pending_is_verified_send_document` +
                            ` artifacts="${artifactList}"`
                        );
                        criterion.status = 'met';
                        criterion.metAt = Date.now();
                        criterion.evidence = artifactList.slice(0, 120);
                        // Achado real de etapa 4 (2026-07-19): o critério irmão
                        // `tool_succeeded`/`send_document` (injetado por ensureDeliverySuccessCriteria
                        // sempre que send_document está no plano) NUNCA pode ficar 'met' antes deste
                        // bypass — o envio é diferido até achieved=true (Fix #1), então nenhum
                        // attempt de send_document existe ainda para satisfazê-lo. Sem esta correção,
                        // `allMet` abaixo nunca fecha (fica travado em "some_pending"), caindo pro
                        // validador LLM, que corretamente vê que nada foi enviado ainda e replaneja —
                        // confirmado ao vivo: replan real desnecessário antes deste fix. O bypass
                        // estrutural também satisfaz esse critério irmão, mesma evidência.
                        const siblingDelivery = updated.find(c =>
                            c.check === 'tool_succeeded' && c.tool === 'send_document' && c.status !== 'met'
                        );
                        if (siblingDelivery) {
                            siblingDelivery.status = 'met';
                            siblingDelivery.metAt = Date.now();
                            siblingDelivery.evidence = artifactList.slice(0, 120);
                        }
                    } else {
                        if (hasPriorBlocker) {
                            log.info(
                                `[VALIDATION-BYPASS-SKIPPED] goal=${goal.id}` +
                                ` reason=prior_blocker_exists` +
                                ` blockers=${goal.blockers.length}`
                            );
                        } else if (staleAfterProducer) {
                            log.info(
                                `[VALIDATION-BYPASS-SKIPPED] goal=${goal.id}` +
                                ` reason=stale_artifact_after_producer`
                            );
                        }
                        criterion.status = 'unverifiable';
                    }
                    break;
                }
                case 'response_produced': {
                    // Sprint de Response Contract: GATE estrutural, não checagem de qualidade.
                    // Este critério NUNCA fica 'met' aqui, de propósito — nenhum algoritmo
                    // determinístico decide se "existe uma resposta adequada", isso é uma
                    // pergunta semântica (RESPONSABILIDADE_ANTES_DO_MECANISMO.md: "determinismo
                    // valida existência, LLM interpreta significado"). Permanecer 'unverifiable'
                    // aqui é o que impede `allMet` (abaixo) de fechar `achieved=true` sozinho
                    // quando o Planner declarou esta promessa — força a passagem pelo validador
                    // LLM (`validateGoalCompletion`, Caminho 2), que já pergunta em prosa se o
                    // entregável esperado foi produzido. Nenhum branch de disco/output/regex
                    // decide isso aqui — a ausência de lógica é a implementação correta.
                    criterion.status = 'unverifiable';
                    break;
                }
                case 'delivery_not_silently_abandoned': {
                    // Campanha "O8 — Contrato de Modalidade": mesmo GATE estrutural de
                    // 'response_produced' acima, para a promessa de ARTEFATO. Só existe quando
                    // detectAbandonedDeliveryTools() já observou promessa-anterior + ausência-atual
                    // + nada-entregue (todos fatos estruturais, decididos na injeção do critério,
                    // não aqui). Se "isso é abandono legítimo ou falha" é pergunta semântica —
                    // permanece 'unverifiable' de propósito, força validateGoalCompletion() (LLM)
                    // a decidir, com o fato explícito no prompt (ver responseContractBlock-irmão).
                    criterion.status = 'unverifiable';
                    break;
                }
            }
        }

        const metCount = updated.filter(c => c.status === 'met').length;
        const allMet = metCount === updated.length;
        const metLabels = updated
            .map(c => `${c.id}:${c.status === 'met' ? '✅' : '⏳'}`)
            .join(' ');

        log.info(`[GoalLoop] criteria evaluation: ${metLabels} (${metCount}/${updated.length} met)`);

        // Critérios auto-injetados por ensureDeliverySuccessCriteria (AUTO_DELIVERY_CRITERION_IDS)
        // têm description = rótulo interno de auditoria ("Entrega confirmada via send_audio"),
        // nunca prosa pra usuário. Esse summary vira overrideOutput em buildResult() — que tem
        // prioridade sobre o output real da tool (ex: "🔊 Áudio enviado com sucesso!") — então,
        // sem filtrar, o rótulo interno vaza verbatim como resposta final ao usuário quando o
        // único critério satisfeito é um de entrega automática. Evidência real: 2026-07-05,
        // goal_1783272571191_4y62y — usuário recebeu literalmente "Entrega confirmada via
        // send_audio" como resposta a um pedido de análise de cripto.
        const AUTO_DELIVERY_IDS = new Set(Object.values(AUTO_DELIVERY_CRITERION_IDS) as string[]);
        return {
            result: allMet ? 'all_met' : 'some_pending',
            updated,
            metCount,
            summary: updated
                .filter(c => c.status === 'met' && !AUTO_DELIVERY_IDS.has(c.id))
                .map(c => c.description)
                .join('; '),
        };
    }

    /**
     * Compõe uma resposta final melhor que a confirmação genérica da tool quando o goal teve
     * fricção real (blockers) antes da entrega determinística ser confirmada. NUNCA decide
     * `achieved` — isso já foi provado deterministicamente pelo caller (tool_succeeded real,
     * ver ensureDeliverySuccessCriteria.ts). Esta função só melhora a PROSA da resposta final.
     * Falha suave por design: qualquer erro, timeout, ou resposta vazia faz o caller manter o
     * summary genérico já usado hoje — sem risco de regressão, só oportunidade perdida.
     */
    private async composeDeliverySummaryAfterFriction(
        goal: Goal,
        activeMilestone: string | undefined,
        state: GoalExecutionState,
    ): Promise<string | undefined> {
        // S2 (10/10/2026): o juiz recebe os resultados INTEIROS desta execução (não 300/200 caracteres sem aviso); o corte, quando
        // inevitável, é declarado. Mesma fonte do que a etapa do agente recebe (secaoDoPlanoParaEtapa).
        const { passos: stepsContext, ferramentas: attemptsContext } = GoalExecutionLoop.resultadosParaOJuiz(goal, state, ORCAMENTO_RESULTADOS_PARA_O_JUIZ);
        const blockersContext = goal.blockers
            .map(b => `- ${b.kind}: ${b.description}`)
            .join('\n');
        const validationTarget = activeMilestone
            ? `MARCO ATUAL: ${activeMilestone} (Objetivo Global: ${goal.objective})`
            : `OBJETIVO: ${goal.objective}`;

        const prompt = `A entrega deste objetivo já foi CONFIRMADA (uma ferramenta de entrega real, como send_document/send_audio, teve sucesso comprovado — isso não está em questão). Sua única tarefa é compor a MENSAGEM FINAL para o usuário, em texto simples (não JSON, sem markdown de código), curta e direta.

${validationTarget}
INTENÇÃO ORIGINAL DO USUÁRIO: ${goal.userIntent}

DIFICULDADES REAIS ENCONTRADAS NO CAMINHO (confirmadas, não hipotéticas):
${blockersContext || '(nenhuma)'}

STEPS CONCLUÍDOS:
${stepsContext || '(nenhum)'}

RESULTADOS DAS FERRAMENTAS:
${attemptsContext || '(nenhum)'}

Se a intenção original pedia uma explicação condicional (ex: "se não conseguir X, explique o motivo") e X de fato não foi alcançado, inclua essa explicação na mensagem. Não invente nada que não esteja nas dificuldades/steps acima. Responda só com o texto da mensagem final, nada mais.${goal.modalidade === 'fala' ? `

${REGRA_DA_RESPOSTA_FALADA}` : ''}`;

        try {
            const llmResult = await this.providerFactory.chatWithFallback(
                [{ role: 'user', content: prompt }] as LLMMessage[],
                undefined,
                undefined,
                30_000,
                undefined,
                undefined,
                { diag: { component: 'GoalExecutionLoop', phase: 'delivery-summary', goalId: goal.id, respostaDaConversa: true } },
            );
            if (llmResult.status !== 'success' || !llmResult.content?.trim()) return undefined;
            return llmResult.content.trim();
        } catch (err) {
            log.warn(`[GoalLoop] composeDeliverySummaryAfterFriction falhou (mantendo summary genérico): ${String(err)}`);
            return undefined;
        }
    }

    /**
     * Os critérios de um plano novo (replano ou marco novo), antes de recalcular os de entrega (`ensureDeliverySuccessCriteria`).
     * Os de entrega do plano anterior saem sempre: são refeitos sobre o plano novo. Os do planejador valem para o plano que os
     * declarou. Code-review (18/12/2026): o merge só acrescentava id que ainda não existia, e o prompt dá "c1" de exemplo —
     * o c1 do plano abandonado ficava e o c1 novo sumia sem log.
     *  - replano com critérios próprios: os do planejador anterior são trocados pelos novos; sem critérios novos, ficam —
     *    menos os que ainda não foram cumpridos e dependem de uma ferramenta que o plano novo não usa. Rodada 5 com o
     *    Qwen4 (18/12/2026): o plano novo editava o arquivo da playlist e o juiz seguia recebendo "chamadas ao servidor…
     *    [api_request: não verificável]", de um plano abandonado. Fato de forma (o nome da ferramenta está ou não no
     *    plano), o mesmo que `ensureDeliverySuccessCriteria` usa para os de entrega. O já cumprido fica: é fato.
     *  - marco novo: os do planejador anterior saem sempre — eram do marco concluído.
     * Os automáticos que não são de entrega (contrato de resposta, desvio estrutural) ficam: são do pedido, não do plano.
     */
    static criteriosDoPlanoNovo(
        anteriores: readonly SuccessCriterion[],
        doPlanejador: readonly SuccessCriterion[],
        quando: 'replano' | 'marco_novo',
        planoNovo: readonly PlanStep[],
    ): SuccessCriterion[] {
        const automaticos = new Set<string>(Object.values(AUTO_DELIVERY_CRITERION_IDS));
        const deEntrega = new Set<string>([
            AUTO_DELIVERY_CRITERION_IDS.send_document,
            AUTO_DELIVERY_CRITERION_IDS.send_audio,
            AUTO_DELIVERY_CRITERION_IDS.delivery_not_abandoned,
        ]);
        const trocaOsDoPlanejador = quando === 'marco_novo' || doPlanejador.length > 0;
        const ferramentasDoPlano = new Set(planoNovo.map(s => s.toolName).filter((t): t is string => !!t));
        // Passo do agente (sem toolName, ou 'agentloop'): ele escolhe as ferramentas ao executar — as do plano não são
        // conhecidas, e nada sai por esse motivo (code-review de 18/12/2026; Nunca Adivinhar).
        const ferramentasConhecidas = planoNovo.every(s => !!s.toolName && s.toolName !== 'agentloop');
        const aindaSeAplica = (c: SuccessCriterion) => !c.tool || c.status === 'met' || !ferramentasConhecidas || ferramentasDoPlano.has(c.tool);
        const mantidos = anteriores.filter(c => !deEntrega.has(c.id)
            && (automaticos.has(c.id) || (!trocaOsDoPlanejador && aindaSeAplica(c))));
        const resultado = [...mantidos];
        for (const c of doPlanejador) {
            if (!resultado.some(existing => existing.id === c.id)) resultado.push(c);
        }
        return resultado;
    }

    /** Todos os critérios são os automáticos (ids de `AUTO_DELIVERY_CRITERION_IDS`), nenhum escrito pelo planejador. */
    static soCriteriosAutomaticos(criterios: readonly SuccessCriterion[]): boolean {
        const automaticos = new Set<string>(Object.values(AUTO_DELIVERY_CRITERION_IDS));
        return criterios.every(c => automaticos.has(c.id));
    }

    /**
     * O roadmap que o planejador ajustou, aplicado sem quebrar o índice do marco atual. O prompt pede só os marcos que
     * FALTAM, a partir do atual; os concluídos (antes de `currentMilestoneIndex`) ficam como estão e o índice continua
     * apontando para o primeiro dos novos. Antes (até 18/12/2026 nunca chegou aqui: o plano descartava o campo) o laço
     * trocava a lista inteira — um roadmap mais curto deixaria o índice fora dela. Fora de construção, nada muda.
     */
    static roadmapAjustado(goal: Pick<Goal, 'isConstruction' | 'roadmap' | 'currentMilestoneIndex'>, ajustado: string[] | undefined): string[] | undefined {
        if (!goal.isConstruction) return undefined;
        let novos = (ajustado ?? []).map(m => String(m).trim()).filter(m => m.length > 0);
        const concluidos = (goal.roadmap ?? []).slice(0, goal.currentMilestoneIndex ?? 0);
        // Code-review (18/12/2026): o modelo pode devolver a lista inteira (o prompt antigo pedia isso). Fato de forma: se
        // ela começa pelos mesmos textos dos marcos concluídos, esse começo sai — senão eles entrariam duas vezes e o
        // índice apontaria para um marco já feito.
        if (concluidos.length > 0 && concluidos.every((m, i) => novos[i] === m.trim())) novos = novos.slice(concluidos.length);
        if (novos.length === 0) return undefined;
        // Code-review (18/12/2026): o marco atual fica em primeiro. Os passos que vieram na mesma resposta foram planejados
        // para ele; outro marco no lugar dele seria julgado sobre passos que não eram seus. Integridade entre plano e
        // marco, não estratégia: o planejador continua reordenando os que vêm depois. Comparação por texto exato (forma).
        const atual = goal.roadmap?.[goal.currentMilestoneIndex ?? 0]?.trim();
        if (atual) novos = [atual, ...novos.filter(m => m !== atual)];
        const roadmap = [...concluidos, ...novos];
        const igual = roadmap.length === (goal.roadmap ?? []).length && roadmap.every((m, i) => m === goal.roadmap![i].trim());
        return igual ? undefined : roadmap;
    }

    private aplicarRoadmapAjustado(goal: Goal, ajustado: string[] | undefined, quando: string): Goal {
        const roadmap = GoalExecutionLoop.roadmapAjustado(goal, ajustado);
        if (!roadmap) return goal;
        log.info(`[GoalLoop] roadmap adjusted during ${quando}: ${goal.roadmap?.length ?? 0} → ${roadmap.length} marcos (atual=${goal.currentMilestoneIndex ?? 0}).`);
        this.goalStore.update(goal.id, { roadmap });
        return this.goalStore.getById(goal.id)!;
    }

    /**
     * Os critérios que o planejador escreveu, com o resultado da checagem determinística, para o juiz de conclusão ponderar
     * (Evidence Provider: fato, não decisão). Os automáticos já têm bloco próprio (contrato de resposta, entrega
     * abandonada) ou são a entrega comprovada. Vazio quando o planejador não escreveu nenhum.
     */
    static blocoDosCriteriosDoPlano(criterios: readonly SuccessCriterion[]): string {
        const automaticos = new Set<string>(Object.values(AUTO_DELIVERY_CRITERION_IDS));
        const doPlano = criterios.filter(c => !automaticos.has(c.id));
        if (doPlano.length === 0) return '';
        const estado = (c: SuccessCriterion) => c.status === 'met' ? 'cumprido' : c.status === 'unverifiable' ? 'não verificável por checagem' : 'não cumprido';
        const checagem = (c: SuccessCriterion) => `${c.check}${c.tool ? ` ${c.tool}` : ''}${c.value ? ` "${c.value}"` : ''}`;
        return '\n- CRITÉRIOS QUE O PLANO DECLAROU (checagem determinística, só o que ela vê — você decide se o pedido foi atendido): ' +
            doPlano.map(c => `${c.description} [${checagem(c)}: ${estado(c)}]`).join('; ') + '.';
    }

    /**
     * Atualiza de forma idempotente exclusivamente os critérios semânticos (`response_produced` e
     * `delivery_not_silently_abandoned`) efetivamente avaliados e aprovados pelo juiz de conclusão.
     * Critérios determinísticos ou não avaliados permanecem intactos.
     */
    static aplicarCriteriosSemanticosAprovados(
        criteria: SuccessCriterion[],
        approved: ReadonlyArray<{ id: string; evidence: string }>,
        now = Date.now(),
    ): SuccessCriterion[] {
        if (!approved.length || !criteria.length) return criteria;
        const byId = new Map(approved.map(a => [a.id, a.evidence]));
        const SEMANTIC_GATE_CHECKS = new Set<SuccessCriterion['check']>(['response_produced', 'delivery_not_silently_abandoned']);
        return criteria.map(c => {
            if (!SEMANTIC_GATE_CHECKS.has(c.check)) return c;
            const evidence = byId.get(c.id);
            if (!evidence) return c;
            if (c.status === 'met') return c;
            return {
                ...c,
                status: 'met',
                metAt: now,
                evidence,
            };
        });
    }

    private async validateGoalCompletion(goal: Goal, activeMilestone: string | undefined, state: GoalExecutionState): Promise<{
        achieved: boolean;
        summary?: string;
        reason?: string;
        suggestions?: string[];
        /** ADR-057: o juiz decidiu que o que falta só o usuário pode dar. */
        faltaDoUsuario?: string;
        perguntaAoUsuario?: string;
        artifactPaths?: string[];
        /** Critérios semânticos efetivamente avaliados e aprovados pelo juiz nesta validação. */
        semanticallyMetCriteria?: Array<{ id: string; evidence: string }>;
    }> {
        // ── 1. Verificação determinística via checklist (sem LLM) ─────────────────
        const criteriaEval = this.evaluateCriteria(goal, state.saidasCompletas);
        // 18/12/2026 (decisão da operadora): o atalho "tudo cumprido → concluído sem o juiz" vale só para os critérios
        // automáticos de entrega (a entrega comprovada). Os do planejador ("exec_command rodou", "arquivo existe") não
        // provam que o pedido foi atendido: vão ao juiz como fato (blocoDosCriteriosDoPlano).
        if (criteriaEval.result === 'all_met' && criteriaEval.metCount > 0 && GoalExecutionLoop.soCriteriosAutomaticos(criteriaEval.updated)) {
            // Persiste o estado atualizado dos critérios no store
            this.goalStore.update(goal.id, { successCriteria: criteriaEval.updated });
            log.info(`[GoalLoop] LLM validation: todos os critérios cumpridos — achieved=true sem LLM`);
            let summary = criteriaEval.summary || GENERIC_CRITERIA_SUMMARY;
            // Achado real (verify 26/07/2026, goal_1785101055539_4xk5g): pedido pedia explicação
            // condicional ("se não conseguir gerar o PDF, explique o motivo"); o motivo real foi
            // até verificado num ciclo anterior (blocker registrado), mas como o único critério
            // satisfeito foi a entrega automática, summary caiu no genérico e a resposta final
            // virou só a confirmação bruta da tool ("Documento anexado") — sem a explicação
            // pedida. `achieved` continua 100% determinístico (linha acima, inalterado) — só a
            // PROSA é melhorada aqui, e só quando não há nenhum conteúdo real no summary e houve
            // fricção real (blockers) no caminho. Falha suave por design: qualquer erro/timeout/
            // desacordo do LLM mantém o summary genérico atual — sem risco de regressão.
            if (summary === GENERIC_CRITERIA_SUMMARY && goal.blockers.length > 0) {
                const composed = await this.composeDeliverySummaryAfterFriction(goal, activeMilestone, state);
                if (composed) summary = composed;
            }
            return { achieved: true, summary };
        }
        // Persiste atualizações parciais (critérios recém-marcados como met)
        if (criteriaEval.updated.length > 0) {
            this.goalStore.update(goal.id, { successCriteria: criteriaEval.updated });
        }

        // S2 (10/10/2026): resultados INTEIROS desta execução, com qualquer corte declarado (ver resultadosParaOJuiz).
        const { passos: stepsContext, ferramentas: attemptsContext } = GoalExecutionLoop.resultadosParaOJuiz(goal, state, ORCAMENTO_RESULTADOS_PARA_O_JUIZ);

        const validationTarget = activeMilestone
            ? `MARCO ATUAL A SER VALIDADO: ${activeMilestone}\n(Objetivo Global do Projeto: ${goal.objective})`
            : `OBJETIVO: ${goal.objective}`;

        // FIX D: lê o conteúdo real dos artefatos produzidos para injetar no prompt do validador
        const writtenPaths = GoalExecutionLoop.producedArtifactPaths(goal.attempts);
        const artifactLines: string[] = [];
        const existingArtifactPaths: string[] = [];
        // S2 (10/10/2026): os artefatos dividem um orçamento comum (mesma regra do resto do sistema) em vez de um corte fixo de 2000
        // caracteres por arquivo, e o corte — quando houver — é declarado com os números ("o corte é do sistema, não do dado").
        const lidos: Array<{ rawPath: string; filePath: string; content: string; hash: string }> = [];
        for (const rawPath of writtenPaths) {
            const { resolved: filePath } = resolvePath(rawPath);
            try {
                const content = lerArquivoDeTexto(filePath).texto;
                const hash = crypto.createHash('sha1').update(content).digest('hex').slice(0, 12);
                lidos.push({ rawPath, filePath, content, hash });
            } catch {
                log.warn(`[VALIDATION-ARTIFACT] goal=${goal.id} path="${filePath}" included=false readable=false`);
            }
        }
        const limiteDosArtefatos = limiteComum(lidos.map(l => l.content.length), ORCAMENTO_ARTEFATOS_PARA_O_JUIZ - lidos.length * 200);
        for (const { rawPath, filePath, content, hash } of lidos) {
            const truncated = content.length > limiteDosArtefatos
                ? `${content.slice(0, limiteDosArtefatos)}\n[… trecho: primeiros ${limiteDosArtefatos} de ${content.length} caracteres — o corte é do sistema, não do dado]`
                : content;
            log.info(
                `[VALIDATION-ARTIFACT] goal=${goal.id}` +
                ` path="${filePath}" chars=${content.length} hash=${hash} included=true`
            );
            artifactLines.push(`--- ARQUIVO: ${filePath} (${content.length} chars, hash=${hash}) ---\n${truncated}`);
            existingArtifactPaths.push(rawPath); // formato bruto — mesma convenção de toolArgs.file_path/sentArtifacts
        }
        const artifactBlock = artifactLines.length > 0
            ? `\nCONTEÚDO REAL DOS ARTEFATOS EM DISCO:\n${artifactLines.join('\n\n')}`
            : '';

        // L-M2 cobriu checkClaimsAgainstEvidence (aceitar a claim), mas não o PROMPT do
        // validador em si: quando step_fallback→agentloop entrega via write+send_document
        // internamente, isso vira uma única tentativa opaca toolName='agentloop' em
        // goal.attempts — invisível para stepsContext/attemptsContext/artifactBlock acima.
        // Sem este bloco, o validador só enxerga os steps do ciclo/replan atual e escreve um
        // "summary" que ignora a entrega real (evidência real: goal_1783430280404_xk7ht,
        // 07/07 — resumo final falou só em "markdown lido e validado", nunca mencionando o
        // .pptx que já tinha sido enviado pelo agentloop dois ciclos antes).
        const deliveredArtifactLines: string[] = [];
        for (const rawPath of goal.sentArtifacts ?? []) {
            if (rawPath === '__send_audio_delivered__') continue; // sentinela de dedup, não é arquivo
            const { resolved: filePath } = resolvePath(rawPath);
            try {
                const stat = fs.statSync(filePath);
                deliveredArtifactLines.push(`- ${filePath} (${stat.size} bytes, já entregue ao usuário nesta sessão)`);
            } catch {
                // arquivo listado como entregue mas não encontrado em disco — não afirmar entrega
            }
        }
        const deliveredArtifactsBlock = deliveredArtifactLines.length > 0
            ? `\nARTEFATOS JÁ ENTREGUES AO USUÁRIO NESTA SESSÃO DESTE OBJETIVO (não recrie nem ignore isto no resumo):\n${deliveredArtifactLines.join('\n')}`
            : '';

        // B: injeta GoalProgressModel no prompt de validação — o LLM sabe o que foi e não foi entregue
        const progressBlock = state.progressModel && state.progressModel.components.length > 0
            ? (() => {
                const pm = state.progressModel!;
                const compLines = pm.components.map(c => {
                    const icon = c.status === 'completed' ? '✓' : c.status === 'failed' ? '✗' : '○';
                    return `  ${icon} ${c.label}${c.evidence ? ` — ${c.evidence.slice(0, 80)}` : ''}`;
                });
                return `\nPROGRESSO POR COMPONENTE (${pm.overallPercent}% concluído):\n${compLines.join('\n')}\n`;
            })()
            : '';

        // Sprint de Response Contract: fato estrutural para o validador ponderar — não decide
        // nada aqui, só informa que o Planner declarou esta promessa (Evidence Provider Pattern:
        // fornece evidência ao LLM, não substitui o julgamento dele). Presença deste critério em
        // `goal.successCriteria` é o único gatilho — nenhuma checagem de texto/idioma/tamanho.
        const hasResponseContract = (goal.successCriteria ?? []).some(c => c.check === 'response_produced');
        const responseContractBlock = hasResponseContract
            ? '\n- CONTRATO DE RESPOSTA: o plano deste objetivo declarou que uma resposta em texto, endereçando a pergunta do usuário, é parte obrigatória da conclusão — não basta ter coletado dados ou executado side-effects (ex: memory_write) sem apresentá-los. Se os attempts acima produziram apenas dados brutos, recibos de side-effect, ou nenhuma resposta legível ao usuário, reprove.'
            : '';

        // Campanha "O8 — Contrato de Modalidade": mesmo padrão do bloco acima, para o lado
        // ARTEFATO. Fato estrutural (ver detectAbandonedDeliveryTools/evaluateCriteria,
        // case 'delivery_not_silently_abandoned') — não afirma que houve falha, só informa que
        // uma promessa de entrega anterior não está mais na estratégia atual e nada foi entregue;
        // se é abandono legítimo (dependência ausente, já explicado ao usuário) ou entrega
        // esquecida é julgamento do próprio validador, com a intenção original disponível acima.
        const hasAbandonedDeliveryContract = (goal.successCriteria ?? []).some(c => c.check === 'delivery_not_silently_abandoned');
        const abandonedDeliveryBlock = hasAbandonedDeliveryContract
            ? '\n- POSSÍVEL ENTREGA ABANDONADA: em uma geração anterior deste plano, o sistema previu enviar um documento e/ou áudio ao usuário (send_document/send_audio); a estratégia atual não prevê mais isso, e nenhum artefato correspondente foi entregue nesta sessão. Releia a INTENÇÃO ORIGINAL DO USUÁRIO: se ela pedia explicitamente um arquivo/documento/áudio, verifique se essa mudança de estratégia foi explicada ao usuário (ex: no "summary"/reason de um blocker anterior) ou se a entrega simplesmente ficou faltando. Se ficou faltando e não há explicação, reprove.'
            : '';

        // S529 (17/12/2026): os envios que ainda estão no plano só acontecem DEPOIS deste veredito (readyToValidate) — fato do
        // plano para o juiz ponderar. Sem ele, o juiz reprovou "não há evidência de que o áudio foi enviado" (E2E real) e o
        // replano gerou um segundo áudio por exec_command. O juiz continua decidindo; o bloco só diz o que vem depois.
        const entregasDepois = (goal.currentPlan ?? []).filter(s => s.status === 'pending' && (s.toolName === 'send_audio' || s.toolName === 'send_document'));
        const entregasDepoisBlock = entregasDepois.length > 0
            ? '\n- ENTREGAS DEPOIS DESTE VEREDITO (fato do plano): ' +
              entregasDepois.map(s => s.toolName !== 'send_audio'
                  ? `send_document — ${String(s.toolArgs?.file_path ?? '(arquivo)')}`
                  : GoalExecutionLoop.etapaDoAudio(s)
                      ? 'send_audio — fala, palavra por palavra, a resposta final em texto que você está julgando'
                      : `send_audio — fala este texto, escrito sem passar por você: «${String(s.toolArgs?.text ?? '')}»`).join('; ') +
              '. Elas só são executadas se você aprovar, por isso ainda não há resultado delas acima: a falta desse resultado não é falta de entrega. Julgue o conteúdo que elas vão entregar.'
            : '';

        // H2 observabilidade: registra o input exato enviado ao validador LLM
        // S4: dedup — o mesmo arquivo pode aparecer em múltiplas tentativas bem-sucedidas
        // (ex: write + exec_command no mesmo path). Sem dedup, o log VALIDATION-INPUT
        // lista o mesmo artefato duas vezes e confunde análises de auditoria.
        const artifactsInAttempts = [...new Set(
            goal.attempts
                .filter(a => a.result === 'success' && ['write', 'edit', 'exec_command'].includes(a.toolName))
                .map(a => String(a.args['path'] ?? a.args['file_path'] ?? ''))
                .filter(Boolean)
        )];
        log.info(
            `[VALIDATION-INPUT] goal=${goal.id}` +
            ` files="${artifactsInAttempts.join(',') || '(none)'}"`  +
            ` steps_chars=${stepsContext.length}` +
            ` attempts_chars=${attemptsContext.length}` +
            ` total_chars=${stepsContext.length + attemptsContext.length}`
        );
        // H8: snapshot do arquivo em disco no momento da validação — prova que o validador
        // está avaliando o mesmo artefato que foi escrito (detecta cache/leitura antecipada)
        const uniqueArtifacts = [...new Set(artifactsInAttempts)];
        for (const rawArtifact of uniqueArtifacts) {
            const { resolved: filePath } = resolvePath(rawArtifact);
            try {
                const stat = fs.statSync(filePath);
                const content = lerArquivoDeTexto(filePath).texto;
                const hash = crypto.createHash('sha1').update(content).digest('hex').slice(0, 12);
                log.info(
                    `[VALIDATION-FILE] goal=${goal.id}` +
                    ` path="${filePath}"` +
                    ` size=${content.length}` +
                    ` mtime=${stat.mtimeMs}` +
                    ` hash=${hash}`
                );
            } catch {
                log.warn(`[VALIDATION-FILE] goal=${goal.id} path="${filePath}" readable=false`);
            }
        }

        try {
            // Troca M6 (ADR-014, 09/10/2026): quem julga é o motor único, tipo `conclusao_do_objetivo` — pergunta, regras de
            // interpretação, entradas, prazo, modelo e registro no gravador de voo são do descritor e do motor. Sem veredito
            // (modelo fora, prazo, saída inválida): o adaptador devolve achieved=false — Outcome Integrity (S5.5a).
            const { adaptado: parsed, deveBloquear, veredito, desfecho } = await obterMotor(this.providerFactory).validar<DecisaoDeConclusao>('conclusao_do_objetivo', {
                pedido: goal.userIntent,
                alvo: validationTarget,
                resultados: `PASSOS EXECUTADOS:\n${stepsContext || '(nenhum)'}\n\nRESULTADOS DAS FERRAMENTAS:\n${attemptsContext || '(nenhum)'}`,
                artefatos: `${artifactBlock}${deliveredArtifactsBlock}`.trim() || undefined,
                contratos: `${progressBlock}${responseContractBlock}${abandonedDeliveryBlock}${entregasDepoisBlock}${GoalExecutionLoop.blocoDosCriteriosDoPlano(criteriaEval.updated)}`.trim() || undefined,
                // ADR-032: `resposta_ao_usuario` pode ser a mensagem final; vai no idioma da instalação, a mesma diretiva do AgentLoop.
                idioma: buildLanguageDirective(process.env.APP_LANG || 'pt-BR'),
                // ADR-048: pedido falado → `resposta_ao_usuario` também é escrita para o ouvido. Ausente no pedido escrito.
                modalidade: goal.modalidade === 'fala' ? REGRA_DA_RESPOSTA_FALADA : undefined,
            }, { goalId: goal.id, phase: 'conclusao' });
            if (deveBloquear) {   // política do tipo: sem veredito não é sucesso
                log.warn(`[OUTCOME-INTEGRITY] goal=${goal.id} validator_sem_veredito="${veredito.naoAvaliavelPorque ?? 'n/d'}" — tratando como NÃO verificado (achieved=false), não como sucesso`);
                // A mensagem distingue a falha pelo desfecho estruturado do motor (nunca pelo texto).
                const reason = desfecho === 'erro'
                    ? 'Erro técnico durante a validação de conclusão — objetivo não pôde ser confirmado como concluído.'
                    : desfecho === 'saida_invalida'
                        ? `A resposta do LLM de validação não pôde ser usada (${veredito.naoAvaliavelPorque ?? 'fora do formato'}) — objetivo não pôde ser confirmado como concluído.`
                        : 'Validação técnica indisponível (chamada ao LLM de validação falhou) — objetivo não pôde ser confirmado como concluído.';
                return { achieved: false, reason };
            }
            log.info(`[GoalLoop] LLM validation: achieved=${parsed.achieved}${parsed.reason ? ` reason="${parsed.reason}"` : ''}`);
            // H2 observabilidade: resultado do validador com métricas de contexto.
            // Soma sentArtifacts — do contrário este contador fica em 0 sempre que a entrega
            // aconteceu via agentloop (toolName='agentloop' opaco), mesmo com artefato real
            // no disco e já enviado (ver deliveredArtifactsBlock acima).
            const artifactCount = goal.attempts.filter(a => a.result === 'success' && ['write', 'send_document'].includes(a.toolName)).length
                + (goal.sentArtifacts ?? []).filter(a => a !== '__send_audio_delivered__').length;
            log.info(
                `[VALIDATION] goal=${goal.id}` +
                ` achieved=${parsed.achieved}` +
                ` reason="${(parsed.reason ?? parsed.summary ?? '').slice(0, 120)}"` +
                ` content_chars=${attemptsContext.length}` +
                ` artifact_count=${artifactCount}`
            );
            // C6: registrar razão de conclusão com evidências de suporte
            const successToolsList = goal.attempts
                .filter(a => a.result === 'success')
                .map(a => a.toolName)
                .filter((v, i, arr) => arr.indexOf(v) === i)
                .join(',');
            log.info(
                `[GOAL-COMPLETION-REASON]` +
                ` goal=${goal.id}` +
                ` achieved=${Boolean(parsed.achieved)}` +
                ` reason="${(parsed.reason ?? parsed.summary ?? '').slice(0, 100)}"` +
                ` supporting_tools="${successToolsList.slice(0, 120)}"`
            );

            // C1/C5: verificação de evidência pós-LLM (anti-alucinação).
            // Se o LLM afirma achieved=true com claims observáveis ("foi apresentado",
            // "foi enviado", etc.), verifica se existe attempt correspondente em goal.attempts.
            // Funciona para qualquer tool — não hardcoded para casos específicos.
            // Campanha 09/10/2026 — fato ESTRUTURAL no lugar da regex "foi criado/gerado" (removida, ver
            // checkClaimsAgainstEvidence): o plano previu gravar um arquivo (passo `write`) e nenhuma gravação
            // bem-sucedida existe — nem direta, nem dentro de uma etapa do agente. Pergunta objetiva (houve ou não um
            // attempt de write), não leitura da prosa do validador.
            if (parsed.achieved) {
                const gravacaoFaltando = GoalExecutionLoop.gravacaoPrevistaSemEvidencia(goal);
                if (gravacaoFaltando) {
                    log.warn(`[PLANNED-WRITE-MISSING] goal=${goal.id} step=${gravacaoFaltando.id} llm_said=achieved_true decision=override_to_false`);
                    return {
                        achieved: false,
                        reason: `O plano previu gravar um arquivo ("${gravacaoFaltando.description.slice(0, 120)}"), mas nenhuma gravação foi executada com sucesso.`,
                        suggestions: ['Execute a gravação prevista (write) antes de concluir'],
                    };
                }
            }

            if (parsed.achieved) {
                const evidenceCheck = this.checkClaimsAgainstEvidence(
                    goal,
                    parsed.summary ?? parsed.reason ?? ''
                );
                log.info(
                    `[GOAL-EVIDENCE-SUMMARY]` +
                    ` goal=${goal.id}` +
                    ` claims_detected=${evidenceCheck.claimsChecked}` +
                    ` evidence_found=${evidenceCheck.satisfied ? evidenceCheck.claimsChecked : Math.max(0, evidenceCheck.claimsChecked - 1)}` +
                    ` missing_evidence=${evidenceCheck.satisfied ? 'none' : (evidenceCheck.missingTool ?? 'unknown')}` +
                    ` decision=${evidenceCheck.satisfied ? 'accept' : 'reject'}`
                );
                if (!evidenceCheck.satisfied) {
                    log.warn(
                        `[UNVERIFIED-CLAIM]` +
                        ` goal=${goal.id}` +
                        ` claim="${evidenceCheck.claim}"` +
                        ` missing_evidence="${evidenceCheck.missingTool}"` +
                        ` llm_said=achieved_true` +
                        ` decision=override_to_false`
                    );
                    return {
                        achieved: false,
                        reason: `Alegação não comprovada: "${evidenceCheck.claim}" — nenhum attempt de "${evidenceCheck.missingTool}" foi encontrado no histórico de execução.`,
                        suggestions: [
                            `Execute "${evidenceCheck.missingTool}" para produzir os dados antes de afirmar resultado`,
                        ],
                    };
                }
            }

            const semanticallyMetCriteria: Array<{ id: string; evidence: string }> = [];
            if (parsed.achieved) {
                if (hasResponseContract) {
                    const respostaEvidencia = (this.pickBestAvailableContent(goal, parsed.summary, state.saidasCompletas) || parsed.summary || '').trim();
                    if (respostaEvidencia.length > 0) {
                        for (const c of goal.successCriteria ?? []) {
                            if (c.check === 'response_produced' && c.status !== 'met') {
                                semanticallyMetCriteria.push({ id: c.id, evidence: respostaEvidencia.slice(0, 200) });
                            }
                        }
                    }
                }
                if (hasAbandonedDeliveryContract) {
                    const abandonedEvidencia = (parsed.reason || parsed.summary || 'Validação semântica aprovou a conclusão sem entrega abandonada indevidamente.').trim();
                    for (const c of goal.successCriteria ?? []) {
                        if (c.check === 'delivery_not_silently_abandoned' && c.status !== 'met') {
                            semanticallyMetCriteria.push({ id: c.id, evidence: abandonedEvidencia.slice(0, 200) });
                        }
                    }
                }
            }

            return {
                achieved: Boolean(parsed.achieved),
                summary: parsed.summary,
                reason: parsed.reason,
                suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : undefined,
                artifactPaths: existingArtifactPaths,
                ...(semanticallyMetCriteria.length > 0 ? { semanticallyMetCriteria } : {}),
                ...(!parsed.achieved && parsed.faltaDoUsuario
                    ? { faltaDoUsuario: parsed.faltaDoUsuario, perguntaAoUsuario: parsed.perguntaAoUsuario } : {}),
            };
        } catch (err) {
            // S5.5a (Outcome Integrity): exceção técnica não tratada durante a validação (rede,
            // parsing inesperado, etc.) não é evidência de sucesso — antes assumia achieved=true
            // aqui. Mesma reação de caller já comprovada segura pelo caminho de SyntaxError acima.
            log.warn(`[OUTCOME-INTEGRITY] goal=${goal.id} validator_exception="${String(err)}" — tratando como NÃO verificado (achieved=false), não como sucesso`);
            return {
                achieved: false,
                reason: 'Erro técnico durante a validação de conclusão — objetivo não pôde ser confirmado como concluído.',
            };
        }
    }

    /**
     * C1/C5 — Anti-alucinação: verifica se afirmações no texto do LLM têm evidência operacional.
     *
     * Detecta padrões de claim ("foi apresentado", "foi enviado", etc.) e verifica se
     * existe um GoalAttempt bem-sucedido com a ferramenta correspondente.
     * Genérico — funciona para qualquer tool registrada no sistema.
     *
     * Não usa regras hardcoded para ferramentas específicas — o mapeamento é baseado
     * em categorias de ação (apresentação, entrega, exportação, criação, organização).
     */
    /**
     * Campanha 09/10/2026 — o passo `write` do plano atual que não tem NENHUMA gravação bem-sucedida como evidência
     * (attempt `write` direto, ou `write` dentro de uma etapa do agente — subToolCalls/subToolWrites). `null` quando
     * o plano não prevê gravação ou ela aconteceu. Estrutural: só olha attempts, nunca texto.
     */
    static gravacaoPrevistaSemEvidencia(goal: Goal): PlanStep | null {
        const passoDeGravacao = goal.currentPlan.find(s => s.toolName === 'write');
        if (!passoDeGravacao) return null;
        const houveGravacao = goal.attempts.some(a => a.result === 'success' && (
            a.toolName === 'write'
            || (a.subToolCalls ?? []).includes('write')
            || (a.subToolWrites ?? []).length > 0
        ));
        return houveGravacao ? null : passoDeGravacao;
    }

    private checkClaimsAgainstEvidence(
        goal: Goal,
        llmSummary: string,
    ): { satisfied: boolean; claimsChecked: number; claim?: string; missingTool?: string } {
        // Mapeamento genérico: padrão de alegação → ferramentas que devem ter sido executadas.
        // "requireNonEmptyOutput": só conta como evidência se a ferramenta retornou dados reais.
        const CLAIM_RULES: Array<{
            pattern: RegExp;
            label: string;
            requiredTools: string[];
            requireNonEmptyOutput?: boolean;
        }> = [
            {
                // "foi apresentado / foi exibido / foi mostrado / foi listado"
                pattern: /foi\s+(apresentad[ao]|exibid[ao]|mostrad[ao]|listado|visualizad[ao])\b/i,
                label: 'apresentação/listagem de dados reais',
                requiredTools: ['list_workspace', 'read', 'read_document', 'exec_command', 'organize_workspace'],
                requireNonEmptyOutput: true,
            },
            // Issue 061 (06/10/2026): a regra "foi enviado/entregue" → exige send_document/send_audio foi REMOVIDA.
            // Regex sobre a prosa do validador não distingue "a resposta foi entregue" (texto) de "o arquivo foi
            // enviado" (artefato) — pergunta semântica (RESPONSABILIDADE_ANTES_DO_MECANISMO). Produção: 5 overrides
            // de goals que NÃO pediam arquivo (4tvad, q7r69 expirou, yifr9 gerou e enviou um .md não pedido, 3nasb,
            // a0mxc falhou), 0 verdadeiros; ao vivo: p5ood e o2k8y. Toda entrega PREVISTA pelo plano já é cobrada
            // por critério estrutural (tool_succeeded(send_*) + isExpectedDeliverableFile, delivery_not_silently_
            // abandoned, pending_send_verified_on_disk), e o validador recebe a lista do que foi entregue.
            {
                // "foi exportado / foi convertido"
                pattern: /foi\s+(exportad[ao]|convertid[ao])\b/i,
                label: 'exportação ou conversão',
                requiredTools: ['exec_command', 'write', 'send_document'],
            },
            {
                // "foi organizado / foi reorganizado"
                // write é evidência válida: criar/estruturar arquivos já é "organizar"
                pattern: /foi\s+(organizad[ao]|reorganizad[ao])\b/i,
                label: 'organização de arquivos',
                requiredTools: ['organize_workspace', 'exec_command', 'write'],
            },
            // Campanha 09/10/2026: a regra "foi criado/gerado" → exige write/exec_command foi REMOVIDA, pelo mesmo motivo
            // da issue 061. A prosa do validador diz "foi gerada uma explicação" sobre TEXTO; a regex lia como arquivo
            // e derrubava a aprovação. Produção: 5 overrides, 0 verdadeiros — o9yw2, x2s6c e 0q9n6 (arquivo criado e
            // entregue; concluíram segundos depois), guufa (arquivo criado dentro do agente; o goal terminou em FALHA
            // após 5 replans) e, em 09/10, uma resposta pronta em 3 min 51 s que virou 11 min de replans para gravar e
            // enviar um arquivo que ninguém pediu. Arquivo pedido é cobrado por critério estrutural do plano
            // (isExpectedDeliverableFile, tool_succeeded(write/send_*)); o validador recebe o histórico de execução.
        ];

        const successfulAttempts = goal.attempts.filter(a => a.result === 'success');
        // L-M2: quando step_fallback→agentloop executa write+send_document internamente,
        // os attempts ficam com toolName='agentloop' — invisível para o evidence checker.
        // goal.sentArtifacts é populado pelo DELIVERY-GUARD callback durante a execução
        // do agentloop, sendo prova direta de que write+send_document aconteceram.
        const hasRegisteredDelivery = (goal.sentArtifacts ?? []).length > 0;
        const DELIVERY_TOOLS = new Set(['write', 'exec_command', 'send_document', 'send_audio']);
        let claimsChecked = 0;

        // "Algo foi enviado" não é o mesmo que "o que foi pedido foi enviado". Exige que o
        // artefato de fato enviado via send_document tenha a extensão esperada pelo pedido
        // original, em vez de aceitar qualquer arquivo que tenha passado por
        // send_document/sentArtifacts na execução do goal. Reproduzido ao vivo em 09/07: um
        // script .py (código-fonte, não executado ainda) foi enviado por engano via callback do
        // DELIVERY-GUARD, e o evidence-checker aceitava isso como prova de "PPTX editável
        // enviado" só porque sentArtifacts não estava vazio — mesma classe de bug que a
        // fabricação de um .md de "resumo de entrega" em vez do arquivo pedido (goal_incomplete
        // → decoy) — ver project_session_bugs_jul2026_ap. ARCH-012: extraído para
        // isExpectedDeliverableFile() (planning/inferExpectedExtensions.ts) — a mesma checagem
        // agora também vale em evaluateCriteria()/structuralBypass, que antes não a tinham.
        const expectedExts = inferExpectedExtensions(goal.userIntent); // só para o log abaixo
        const matchesExpectedType = (filePath: string): boolean =>
            isExpectedDeliverableFile(goal.userIntent, filePath);

        for (const rule of CLAIM_RULES) {
            if (!rule.pattern.test(llmSummary)) continue;
            claimsChecked++;
            const isDeliveryClaim = rule.requiredTools.includes('send_document') || rule.requiredTools.includes('send_audio');

            const evidenceAttempt = successfulAttempts.find(a => {
                // Um attempt toolName='agentloop' é uma caixa-preta pra este checker — o
                // step_1 write() do incidente de 29-30/07/2026 (goal_1785377727278_guufa)
                // rodou DENTRO do sub-turno do AgentLoop (não como tool direto do plano) e por
                // isso nunca batia contra rule.requiredTools, mesmo com o arquivo já criado e
                // subToolCalls=['write',...] no mesmo attempt (ver GoalStep, linha ~2255).
                // Mesma classe de bug que a S8 (comentário acima) já cobriu para send_document
                // via deferredSendArgs — generalizado aqui para qualquer tool interna do
                // AgentLoop, não só entregas.
                const toolMatches = rule.requiredTools.includes(a.toolName)
                    || (a.toolName === 'agentloop' && (a.subToolCalls ?? []).some(t => rule.requiredTools.includes(t)));
                if (!toolMatches) return false;
                if (rule.requireNonEmptyOutput) {
                    return (a.output ?? '').trim().length > 10;
                }
                if (isDeliveryClaim && a.toolName === 'send_document') {
                    const fp = String(a.args?.['file_path'] ?? a.args?.['path'] ?? '');
                    return matchesExpectedType(fp);
                }
                return true;
            });

            if (!evidenceAttempt) {
                // L-M2: se agentloop registrou entrega via DELIVERY-GUARD e a claim requer
                // uma tool de entrega (write, send_document, exec_command), aceitar como evidência —
                // mas só se algum dos artefatos registrados bater com o tipo esperado, quando
                // a claim é especificamente de envio (ver comentário acima).
                // Isso cobre o padrão step_fallback→agentloop que entrega internamente.
                if (hasRegisteredDelivery && rule.requiredTools.some(t => DELIVERY_TOOLS.has(t))) {
                    const registeredArtifacts = goal.sentArtifacts ?? [];
                    const registeredTypeOk = !isDeliveryClaim || registeredArtifacts.some(matchesExpectedType);
                    if (registeredTypeOk) {
                        log.info(
                            `[VALIDATION-EVIDENCE]` +
                            ` claim="${rule.label}"` +
                            ` evidence_found="agentloop_delivery"` +
                            ` registered_artifacts="${registeredArtifacts.join(',')}"` +
                            ` decision=accept`
                        );
                        continue;
                    }
                    log.warn(
                        `[VALIDATION-EVIDENCE]` +
                        ` claim="${rule.label}"` +
                        ` registered_artifacts="${registeredArtifacts.join(',')}"` +
                        ` expected_ext="${expectedExts.join('|')}"` +
                        ` decision=reject_artifact_type_mismatch`
                    );
                    // Não aceita — o artefato registrado não é do tipo pedido. Cai para os
                    // checks abaixo (step pendente que ainda vai satisfazer / falha real).
                }

                // Step pendente que satisfará esta claim já está no plano — não bloquear.
                // Evita deadlock onde readyToValidate=true (só send_document pendente) mas
                // a evidência ainda não existe porque o step ainda não foi despachado.
                const hasPendingEvidence = this.getPendingSteps(goal.currentPlan, rule.requiredTools).length > 0;
                if (hasPendingEvidence) {
                    log.info(
                        `[VALIDATION-EVIDENCE]` +
                        ` claim="${rule.label}"` +
                        ` pending_step_satisfies=true` +
                        ` decision=accept`
                    );
                    continue;
                }
                return { satisfied: false, claimsChecked, claim: rule.label, missingTool: rule.requiredTools[0] };
            }

            log.info(
                `[VALIDATION-EVIDENCE]` +
                ` claim="${rule.label}"` +
                ` required_tool="${rule.requiredTools.join('|')}"` +
                ` evidence_found="${evidenceAttempt.toolName}"` +
                ` decision=accept`
            );
        }

        return { satisfied: true, claimsChecked };
    }

    // ── Deliverable Check helpers (Item 2) ───────────────────────────────────

    /**
     * H6: registra análise do plano gerado — detecta writes duplicados para o mesmo path.
     */
    private logPlanAnalysis(goalId: string, plan: PlanStep[], phase: 'initial' | 'replan'): void {
        const writeSteps = plan.filter(s => s.toolName === 'write' || s.toolName === 'edit');
        const writePaths = writeSteps
            .map(s => String(s.toolArgs?.path ?? ''))
            .filter(Boolean);
        const uniquePaths = new Set(writePaths);
        const hasDuplicates = writePaths.length > uniquePaths.size;
        const duplicatePaths = writePaths.filter((p, i) => writePaths.indexOf(p) !== i);
        log.info(
            `[PLAN-ANALYSIS] goal=${goalId} phase=${phase} total_steps=${plan.length}` +
            ` writes=${writeSteps.length} unique_paths=${uniquePaths.size}` +
            ` duplicate_paths=${hasDuplicates}` +
            (hasDuplicates ? ` duplicates="${duplicatePaths.join(',')}"` : '')
        );
    }

    /**
     * Retorna true quando o intent descreve modificação de conteúdo existente.
     * Usado pelo FIX B para bloquear knowledge substitution quando o artefato fonte está vazio.
     */
    private isModificationGoal(userIntent: string): boolean {
        return /\b(modificar|modific|editar|edi[tç]|reorganizar|reorgani[zs]|corrigir|corrij|atualizar|atuali[zs]|converter|convert|dividir|divid|reformular|reformul|melhorar|melhore?|ajustar|ajust|reescrever|reescrev|revisar|revis)\b/i
            .test(userIntent);
    }

    /**
     * Busca arquivos criados APÓS o início do goal com as extensões esperadas.
     * goalCreatedAt garante que arquivos pré-existentes no workspace não sejam
     * enviados como entregáveis do goal atual (ex: imagens promocionais do sistema).
     */
    private async checkDeliverables(extensions: string[], goalCreatedAt: number, recebidos: ReadonlySet<string>): Promise<string[]> {
        // S9: scan nativo Node.js em vez de exec_command + find.
        // Motivo: exec_command pode estar indisponível e, quando disponível, retorna caminhos
        // relativos ao CWD do shell (diferente do CWD do Node.js) — fs.statSync falha com ENOENT
        // e todos os arquivos aparecem como < 200B mesmo tendo 8KB+ de conteúdo real.
        const workspaceDir = process.env.WORKSPACE_DIR || path.join(process.cwd(), 'workspace');
        // A tolerância da outra conferência de arquivo do laço (`hasProducerAttempt`): cobre a precisão do relógio do disco. Era
        // 1 min, e alcançava o vídeo mandado sem legenda numa mensagem e pedido na seguinte ("corte os 10 primeiros segundos").
        const cutoff = goalCreatedAt - TOLERANCIA_DO_RELOGIO_DO_DISCO_MS;
        const found: string[] = [];

        const scan = (dir: string, depth: number) => {
            if (depth > 4 || found.length >= 5) return;
            try {
                for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                    if (found.length >= 5) break;
                    const fullPath = path.join(dir, entry.name);
                    if (entry.isDirectory()) {
                        scan(fullPath, depth + 1);
                    } else if (extensions.some(ext => entry.name.endsWith(ext))) {
                        try {
                            const alteradoEm = fs.statSync(fullPath).mtimeMs;
                            // O arquivo que a pessoa enviou chega logo antes do objetivo, às vezes dentro da tolerância acima: sem isto,
                            // o vídeo a cortar era "achado" como resultado e devolvido a ela. Editado depois, volta a contar.
                            if (recebidos.has(entry.name) && alteradoEm <= goalCreatedAt) continue;
                            // O workspace pode ficar dentro de /tmp (comum no Linux): a segunda varredura passa por ele de novo, e o mesmo
                            // arquivo, achado duas vezes, era enviado duas vezes.
                            if (alteradoEm >= cutoff && !found.includes(fullPath)) {
                                found.push(fullPath);
                            }
                        } catch { /* arquivo desapareceu — ignorar */ }
                    }
                }
            } catch { /* diretório inacessível — ignorar */ }
        };

        scan(path.resolve(workspaceDir), 0);
        if (found.length < 5) scan(path.resolve('/tmp'), 0);
        return found;
    }

    /**
     * Extrai o melhor texto de resposta já disponível — conteúdo real antes de resumo sobre ele.
     * Compartilhado por `buildResult()` (caminho de sucesso) e pelo ramo de falha de envio
     * diferido em `runValidationAchievedPhase()` (achado 15/08/2026, ver abaixo): as duas
     * perguntas são a mesma ("qual é o melhor texto que já temos?"), só o que cada chamador faz
     * com a resposta diverge — extraído para não duplicar a precedência em dois lugares.
     *
     * Sprint de Provenance: `planStepId` sozinho não é único entre gerações de plano (o LLM reusa
     * "step_1"/"step_2" em toda chamada de GoalPlanner, inclusive em replans) — um attempt
     * bem-sucedido de uma estratégia já abandonada não pode vencer aqui só por ter sido inserido
     * depois no array. A chave de junção correta é `(planGeneration, planStepId)`; aqui só a
     * geração importa, pois a ordem cronológica dentro da geração vigente continua sendo o
     * desempate correto (não é substituída, é restringida antes).
     *
     * Fechamento de compatibilidade (achado da Validação Holística): `attempt.planGeneration ===
     * undefined` (attempt legado, anterior à Sprint de Provenance) significa semanticamente
     * "geração 0", não "sempre elegível" — um Goal legado que sofre um replan real (geração 0 → 1)
     * não pode ter seus attempts antigos ainda concorrendo pela geração 1. `?? 0` fecha essa
     * exceção sem exigir migração: um Goal legado NUNCA replanejado continua comparando 0 contra
     * 0, comportamento idêntico a antes.
     *
     * `lastSuccess.output` só é seguro para entrega direta quando veio de um step 'agentloop'
     * (toolName='agentloop' — texto já sintetizado pelo próprio LLM) ou de uma tool na allowlist
     * `DIRECT_DELIVERABLE_TOOLS` (weather, crypto_analysis — prosa/tabela finais por design).
     * Qualquer outra tool (web_navigate, web_search, list_workspace, read, ...) devolve um dump
     * operacional pensado para o LLM ler e sintetizar, nunca para o usuário ler direto — mesma
     * distinção que `AgentLoop.runSynthesisAndFallbackPhase()` já aplica antes de fazer bypass de
     * síntese. Evidência real, 14/08/2026, goal_1786759205879_fmpwq: resposta final foi o texto de
     * diagnóstico de `web_navigate` ("Busca em navegador texto: ... Resultados encontrados: 0"),
     * não uma resposta.
     *
     * `fallbackText` (validation.summary ou overrideOutput, conforme o chamador) só vence quando
     * NÃO há conteúdo real seguro para entrega direta, e nunca quando é o resumo genérico
     * (`GENERIC_CRITERIA_SUMMARY` — sem informação nenhuma sobre o que foi entregue).
     *
     * Achado real (17/08/2026, goal_1786989885813_kik5n, "Qual o valor do River agora,
     * criptomoeda?"): o step 'agentloop' já tinha produzido a resposta completa e correta
     * ("Aqui está o valor atual da River... 💰 Preço atual $2,69..."), mas o goal tinha um SEGUNDO
     * step depois dele — 'memory_write', persistindo o preço para reuso futuro (checklist de
     * venda). Como a busca original pegava literalmente o ÚLTIMO attempt bem-sucedido de QUALQUER
     * tool (sem checar segurança antes de escolher QUAL), `lastSuccess` virava o `memory_write`
     * (não está na allowlist), a entrega direta ficava indisponível, e o resumo do validador — a
     * mesma frase de "recibo de operação" que este método existe para evitar — vencia. A busca
     * agora já filtra por segurança-para-entrega-crua NO PRÓPRIO find(): pula qualquer step de
     * bookkeeping (memory_write, memory_admin, schedule, ...) posterior ao conteúdo real, em vez
     * de desistir assim que o ÚLTIMO attempt no array não for seguro.
     */
    private pickBestAvailableContent(goal: Goal, fallbackText: string | undefined, saidasCompletas?: Map<string, string>): string | undefined {
        const currentGeneration = goal.planGeneration ?? 0;
        const audio = (goal.currentPlan ?? []).findLast(s => s.toolName === 'send_audio');
        // D1 (16/12/2026): a resposta é a validada; o áudio fala essa mesma resposta (ver a entrega do áudio adiado).
        // Áudio já entregue: o texto é EXATAMENTE o falado, guardado inteiro no próprio passo (review de 17/12) — e não
        // uma nova escolha que poderia cair em outra etapa.
        const textoFalado = audio?.status === 'completed' && typeof audio.toolArgs?.text === 'string'
            && !REFERENCIA_A_ETAPA.test(audio.toolArgs.text.trim()) ? audio.toolArgs.text : undefined;
        if (textoFalado && (goal.sentArtifacts ?? []).includes('__send_audio_delivered__')) return textoFalado;
        // Antes a última tentativa legível era o próprio send_audio — entregue POR ÚLTIMO desde o 8625888 — e o texto
        // final virava a cópia guardada dele, cortada em 300 caracteres.
        const resposta = GoalExecutionLoop.respostaDoObjetivo(goal, audio ? GoalExecutionLoop.etapaDoAudio(audio) : undefined, saidasCompletas);
        if (resposta) return resposta;
        // Sem resposta de etapa (ex.: plano só com send_audio): o texto falado é a resposta (S462), inteiro.
        const falado = [...goal.attempts].reverse()
            .find(a => a.result === 'success' && (a.planGeneration ?? 0) === currentGeneration && a.toolName === 'send_audio');
        const hasGenericSummary = fallbackText === GENERIC_CRITERIA_SUMMARY;
        // Por último, sem resposta escrita para o conjunto: os textos prontos que existem, todos, em vez de só o último passo.
        return (falado?.output || undefined) ?? ((!hasGenericSummary ? fallbackText : undefined) || undefined)
            ?? GoalExecutionLoop.respostaDasConsultas(goal, fallbackText, saidasCompletas);
    }

    /**
     * D1 da operadora (16/12/2026): UMA resposta por objetivo, a que passou pelo juiz — o texto e o áudio derivam dela.
     * Fonte única, usada por quem escreve a mensagem final (`pickBestAvailableContent`) e por quem entrega o áudio adiado.
     *
     * 1. A etapa do áudio (a que o pediu, ou a que o `text` referencia), na geração vigente: a tentativa APROVADA mais
     *    recente, ou senão a última não reprovada — é o texto que o juiz daquele turno liberou (review de 17/12: senão um
     *    passo posterior, ex. um relatório, virava a fala).
     * 2. Sem etapa do áudio (ou sem saída dela): a última tentativa aprovada da geração vigente de uma etapa que produz texto para o usuário
     *    (`producesUserReadableText`): é a regra de sempre da mensagem final (S175/S247). Na etapa do agente, essa saída já
     *    é a resposta que o juiz de grounding liberou (a original, a parcial revalidada, ou a original com o aviso do que
     *    não foi confirmado) — nunca o texto que o agente pôs no `send_audio`, que nenhum juiz viu.
     *    Quando essa última é uma ferramenta de texto pronto (weather), ela só é a resposta se for TODO o resultado do plano:
     *    várias do mesmo tipo vão juntas; havendo também um dado que não é texto para o usuário (a saída de um comando), não há
     *    resposta de etapa. Rodada com o Qwen4 (23/12/2026): três consultas feitas e a mensagem final só trazia a última cidade.
     * 3. Nada: `undefined` (Nunca Adivinhar) — quem chama decide o que fazer sem resposta de etapa.
     */
    /**
     * E3 (18/12/2026): a etapa do agente depois da qual o plano só tem entregas (send_audio/send_document) — a saída dela é a
     * resposta que o usuário lê (pickBestAvailableContent). Fato estrutural do plano; a descrição da etapa não decide.
     */
    static etapaEscreveARespostaFinal(plano: readonly PlanStep[], etapa: PlanStep): boolean {
        if (etapa.toolName && etapa.toolName !== 'agentloop') return false;
        const i = plano.findIndex(s => s.id === etapa.id);
        if (i < 0) return false;
        return plano.slice(i + 1).every(s => !!s.toolName && TERMINAL_DELIVERY_TOOLS.includes(s.toolName));
    }

    /**
     * E3: a instrução da etapa que escreve a resposta final. Caso real (17/12): a pergunta "como faço para…" só foi
     * respondida no 3º bloco, depois de contagens de conferência ("direto no banco da VM"). O estilo segue as preferências
     * do usuário; aqui só a ordem e o que fica de fora.
     */
    static diretivaDaRespostaFinal(pedido: string, max = 600): string {
        // Code-review (18/12/2026): corte declarado, com o tamanho (Informação Completa para Decidir: nunca cortar sem dizer).
        const limpo = pedido.replace(/\s+/g, ' ').trim();
        const citado = limpo.length > max ? `${limpo.slice(0, max)}…» (pedido cortado aqui: ${max} de ${limpo.length} caracteres)` : `${limpo}»`;
        return `\n\n[RESPOSTA AO USUÁRIO] O que você escrever nesta etapa é a resposta que o usuário vai ler. Comece respondendo ` +
            `diretamente ao pedido dele: «${citado}. Depois, só o que ele precisa saber ` +
            `ou decidir. Detalhes de como você conferiu (comandos, consultas, bancos, hosts, nomes de ferramentas, memória) não ` +
            `entram, a menos que ele tenha pedido.`;
    }

    static respostaDoObjetivo(goal: Goal, etapaDoAudio?: string, saidasCompletas?: Map<string, string>): string | undefined {
        const geracao = goal.planGeneration ?? 0;
        const daGeracao = [...goal.attempts].reverse().filter(a => (a.planGeneration ?? 0) === geracao);
        // Review de 17/12: a etapa do áudio vem antes de qualquer outra — aprovada, ou senão a sua última saída não reprovada.
        // Escolher a última aprovada de QUALQUER etapa fazia o áudio de um resumo (etapa `partial`) falar o relatório
        // completo de um passo posterior (S529.19).
        if (etapaDoAudio) {
            const doPasso = daGeracao.filter(a => a.planStepId === etapaDoAudio && producesUserReadableText(a.toolName));
            const escolhida = doPasso.find(a => a.result === 'success') ?? (doPasso[0]?.result !== 'failure' ? doPasso[0] : undefined);
            if (escolhida) return GoalExecutionLoop.textoInteiro(escolhida, saidasCompletas, goal);
        }
        const aprovada = daGeracao.find(a => a.result === 'success' && producesUserReadableText(a.toolName));
        if (!aprovada) return undefined;
        if (aprovada.toolName === 'agentloop') return GoalExecutionLoop.textoInteiro(aprovada, saidasCompletas, goal);
        const dados = GoalExecutionLoop.dadosObtidos(daGeracao);
        // Um resultado não confirmado também impede: sairia só o texto dos outros, sem dizer que falta um.
        return dados.every(a => a.result === 'success' && producesUserReadableText(a.toolName)) ? GoalExecutionLoop.textosProntos(dados, saidasCompletas, goal) : undefined;
    }

    /**
     * A última execução de cada passo que trouxe um dado, na ordem do plano executado. Fora: entregas e o que só alterou algo
     * (recibo da ADR-028, arquivo gravado) — a operação de registro depois do conteúdo não muda a resposta (S247).
     */
    private static dadosObtidos(maisRecentePrimeiro: readonly GoalAttempt[]): GoalAttempt[] {
        const vistos = new Set<string>();
        return maisRecentePrimeiro.filter(a => {
            if (a.result === 'failure' || !a.output?.trim() || a.alteracoes?.length
                || TERMINAL_DELIVERY_TOOLS.includes(a.toolName) || FERRAMENTAS_DE_REGISTRO.includes(a.toolName)) return false;
            const passo = a.planStepId ?? a.id;
            return !vistos.has(passo) && !!vistos.add(passo);
        }).reverse();
    }

    /**
     * O plano consultou coisas de tipos diferentes e nenhuma etapa escreveu a resposta: a que o validador redigiu, ou os textos
     * prontos que existem. Sem texto pronto nenhum, `undefined`: o áudio segue com o texto do próprio passo, como sempre.
     */
    static respostaDasConsultas(goal: Goal, redigida: string | undefined, saidasCompletas?: Map<string, string>): string | undefined {
        const geracao = goal.planGeneration ?? 0;
        const prontos = GoalExecutionLoop.textosProntos(
            GoalExecutionLoop.dadosObtidos([...goal.attempts].reverse().filter(a => (a.planGeneration ?? 0) === geracao)), saidasCompletas, goal);
        return prontos === undefined ? undefined : (redigida !== GENERIC_CRITERIA_SUMMARY && redigida?.trim()) || prontos;
    }

    private static textosProntos(dados: readonly GoalAttempt[], saidasCompletas?: Map<string, string>, goal?: Goal): string | undefined {
        const textos = dados.filter(a => a.result === 'success' && producesUserReadableText(a.toolName))
            .map(a => GoalExecutionLoop.textoInteiro(a, saidasCompletas, goal)).filter((t): t is string => !!t);
        return [...new Set(textos)].join('\n\n') || undefined;
    }

    /**
     * S531 (D2): o resumo, para o relato de progresso, de um envio de arquivo que o próprio laço injeta no plano. Só o nome do
     * arquivo: o caminho inteiro é detalhe interno (pasta do workspace, usuário do sistema).
     */
    static resumoDoEnvioDeArquivo(caminho: unknown): string {
        const nome = typeof caminho === 'string' ? path.basename(caminho.replace(/\\/g, '/')) : '';
        return nome ? `Enviar o arquivo "${nome}"` : 'Enviar o arquivo';
    }

    /** A etapa que escreve o texto de um áudio: a que o pediu (entrega adiada do AgentLoop) ou a que o texto referencia. */
    static etapaDoAudio(audio: PlanStep): string | undefined {
        if (audio.originStepId) return audio.originStepId;
        const texto = typeof audio.toolArgs?.text === 'string' ? audio.toolArgs.text.trim() : '';
        return REFERENCIA_A_ETAPA.exec(texto)?.[1];
    }

    /**
     * A resposta INTEIRA de uma tentativa. O registro do goal guarda só o começo da saída (`attemptOutputLimit`, para não
     * crescer sem limite); a saída inteira vive em `saidasCompletas` durante a execução. Ela só vale se o trecho guardado
     * for o começo dela (é o mesmo `toolResult.output`, cortado) — senão é de outra tentativa do mesmo passo.
     * Depois de uma pausa ou de um reinício, ela vem do banco (ADR-061). Sem nenhuma das duas e com o trecho no limite, o corte é declarado no próprio texto — que vai igual para a mensagem e para o áudio (Nunca Adivinhar).
     */
    private static textoInteiro(a: GoalAttempt, saidasCompletas?: Map<string, string>, goal?: Goal): string | undefined {
        const guardado = a.output ?? '';
        const inteira = saidasCompletas?.get(chaveDaSaida(a.planGeneration, a.planStepId));
        if (inteira && inteira.startsWith(guardado)) return inteira;
        const limite = limiteGuardado(a);
        if (guardado.length >= limite) {
            const doBanco = goal ? GoalExecutionLoop.resultadoDoBanco(goal, a) : undefined;
            if (doBanco?.completo) return doBanco.texto;
            return `${guardado}\n\n⚠️ Esta resposta passava de ${limite} caracteres e só os primeiros ${limite} ficaram guardados; o restante não está disponível.`;
        }
        return guardado || undefined;
    }

    /**
     * Fonte única (issue 065e) de "quais arquivos estas tentativas produziram": `write`/`edit` diretos com sucesso E os
     * gravados por sub-tools dentro de uma etapa do agente (`subToolWrites`, issue 057 G3). Consumidores: o validador
     * de conclusão (FIX D) e a evidência do juiz de grounding (priorStepEvidence) — antes o FIX D só via os diretos.
     * Caminhos brutos, como o agente os passou (mesma convenção de toolArgs.file_path/sentArtifacts).
     */
    /**
     * Issue 065f — envios adiados que ainda devem acontecer quando o plano é trocado. No goal, `send_document` é ADIADO
     * e vira etapa pendente do plano (é o próprio agente que decidiu enviar; só a ORDEM foi adiada). Um replan, ou um
     * plano rejeitado, trocava o plano inteiro e a etapa sumia: produção, goal ENADE 06/10 e 07/10 — o .md pronto
     * nunca foi enviado. O aviso ao validador (`delivery_not_silently_abandoned`, 065d) chegou a ele em 07/10 e ele
     * aprovou mesmo assim. Aqui é fato estrutural, sem interpretação: etapa `send_document` PENDENTE no plano anterior,
     * cujo arquivo o plano novo não envia e que ainda não foi entregue → segue no plano novo.
     */
    /**
     * Política O8 revista (decisão da operadora, 04/11/2026): numa saída por FALHA, o que já ficou pronto é entregue antes
     * da mensagem de falha — e a mensagem (GracefulDeliveryOrchestrator) passa a dizer "Consegui gerar e enviar: X. Porém
     * não finalizei o restante", porque lê `sentArtifacts`. Antes os envios adiados só saíam depois de o objetivo ser
     * validado, e um passo de conferência que falhava depois escondia o trabalho pronto (goal qejk6, 04/11: 14 módulos e o
     * .zip no disco, resposta "Não consegui completar").
     *
     * "Já validado" é fato estrutural, sem interpretação: o envio foi ADIADO pelo agente (`originStepId`, não um envio que o
     * planejador previu), a etapa de origem terminou com SUCESSO na geração vigente do plano (o validador do passo aprovou),
     * o arquivo existe no disco e ainda não foi entregue. Cancelamento pelo usuário não passa por aqui (ele pediu para parar).
     */
    private async entregarProntosAntesDaFalha(goal: Goal, totalCycles: number, state: GoalExecutionState): Promise<Goal> {
        if (!state.canal) return goal;
        const geracao = goal.planGeneration ?? 0;
        const jaEntregues = new Set(goal.sentArtifacts ?? []);
        const caminho = (s: PlanStep) => String(s.toolArgs?.file_path ?? s.toolArgs?.path ?? '');
        const prontos = this.getPendingSteps(goal.currentPlan, 'send_document').filter(s => {
            const fp = caminho(s);
            return !!s.originStepId && !!fp && !jaEntregues.has(fp) && fs.existsSync(resolvePath(fp).resolved)
                && goal.attempts.some(a => a.planStepId === s.originStepId && a.result === 'success' && (a.planGeneration ?? 0) === geracao);
        });
        for (const passo of prontos) {
            const fp = caminho(passo);
            const r = await this.executeStep(goal, passo, state.canal, totalCycles, state);
            goal = this.goalStore.getById(goal.id)!;
            log.info(`[O8-ENTREGA-PARCIAL] goal=${goal.id} artifact="${fp}" result=${r.outcome}`);
            if (r.outcome === 'success') {
                this.markStepDone(goal, passo, r.output ?? '', 'skip');
                const atuais = this.goalStore.getById(goal.id)!.sentArtifacts ?? [];
                if (!atuais.includes(fp)) this.goalStore.update(goal.id, { sentArtifacts: [...atuais, fp] });
                goal = this.goalStore.getById(goal.id)!;
            }
        }
        return goal;
    }

    private static readonly STAGING_DIRS = new Set(['', '.', 'tmp', 'temp', 'scratch', 'drafts', 'out', 'output']);

    /**
     * Identidade lógica de um artefato para deduplicação de entregas:
     * - Arquivos na raiz do workspace ou em diretórios de staging diretos (tmp, temp, scratch, drafts, out, output)
     *   compartilham a chave `staging:<basename>` (ex.: tmp/relatorio.md e relatorio.md são o mesmo artefato lógico).
     * - Arquivos em subpastas semânticas (ex.: cliente_a/relatorio.md vs cliente_b/relatorio.md, tmp/a/x.md vs tmp/b/x.md)
     *   ou fora do workspace mantêm a identidade por caminho completo normalizado (`path:<resolved>`), evitando colisões.
     */
    static logicalArtifactKey(rawPath: string): string {
        const trimmed = (rawPath ?? '').trim();
        if (!trimmed) return '';
        if (/^__[a-z0-9_]+__$/i.test(trimmed)) return trimmed;
        const resolved = resolvePath(trimmed).resolved;
        const workspaceRoot = resolvePath('.').resolved;
        const rel = path.relative(workspaceRoot, resolved).replace(/\\/g, '/');
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            const lastSlash = rel.lastIndexOf('/');
            const dir = lastSlash === -1 ? '' : rel.slice(0, lastSlash).toLowerCase();
            const base = (lastSlash === -1 ? rel : rel.slice(lastSlash + 1)).toLowerCase();
            if (GoalExecutionLoop.STAGING_DIRS.has(dir)) {
                return `staging:${base}`;
            }
        }
        const normalized = resolved.replace(/\\/g, '/');
        return `path:${process.platform === 'win32' ? normalized.toLowerCase() : normalized}`;
    }

    static hasLogicalArtifact(artifacts: Iterable<string>, rawPath: string): boolean {
        const target = GoalExecutionLoop.logicalArtifactKey(rawPath);
        if (!target) return false;
        const targetIsSentinel = /^__[a-z0-9_]+__$/i.test(rawPath.trim());
        for (const item of artifacts) {
            if (!item) continue;
            if (/^__[a-z0-9_]+__$/i.test(item) && !targetIsSentinel) continue;
            if (GoalExecutionLoop.logicalArtifactKey(item) === target) return true;
        }
        return false;
    }

    static filterSupersededByLogicalArtifact(plan: PlanStep[], newSendSteps: PlanStep[]): { remaining: PlanStep[]; supersededPaths: string[] } {
        const newKeys = new Set(
            newSendSteps
                .map(s => GoalExecutionLoop.logicalArtifactKey(String(s.toolArgs?.file_path ?? s.toolArgs?.path ?? '')))
                .filter(Boolean)
        );
        if (newKeys.size === 0) return { remaining: plan, supersededPaths: [] };
        const supersededPaths: string[] = [];
        const remaining = plan.filter(s => {
            if (s.status !== 'pending' || s.toolName !== 'send_document') return true;
            const fp = String(s.toolArgs?.file_path ?? s.toolArgs?.path ?? '');
            const key = GoalExecutionLoop.logicalArtifactKey(fp);
            if (key && newKeys.has(key)) {
                supersededPaths.push(fp);
                return false;
            }
            return true;
        });
        return { remaining, supersededPaths };
    }

    static pendingDeferredSends(previousPlan: PlanStep[], newPlan: PlanStep[], sentArtifacts: readonly string[]): PlanStep[] {
        const key = (s: PlanStep) => {
            const raw = String(s.toolArgs?.file_path ?? s.toolArgs?.path ?? '');
            return raw ? GoalExecutionLoop.logicalArtifactKey(raw) : '';
        };
        const jaNoPlanoNovo = new Set(newPlan.filter(s => s.toolName === 'send_document').map(key).filter(Boolean));
        const entregues = new Set(sentArtifacts.map(p => GoalExecutionLoop.logicalArtifactKey(p)).filter(Boolean));
        // Só o envio ADIADO pelo agente (injetado com `originStepId` — a etapa que decidiu enviar). Um send_document
        // que o PLANEJADOR pôs no plano é estratégia, e o planejador pode trocá-la: produção, 07/10 12:37 — o envio
        // planejado de um arquivo de nome antigo (questoes_..._tc_so.md, de 06/10) foi mantido num replan enquanto o
        // agente gravava o arquivo do dia com outro nome — risco de enviar o arquivo de ontem (issue 065f, ajuste).
        const candidates = previousPlan.filter(s => s.toolName === 'send_document' && s.status === 'pending' && !!s.originStepId
            && key(s) !== '' && !jaNoPlanoNovo.has(key(s)) && !entregues.has(key(s)));
        // Mantém apenas a versão mais recente (última) de cada artefato lógico ainda pendente.
        const seen = new Set<string>();
        const dedupedReversed: PlanStep[] = [];
        for (let i = candidates.length - 1; i >= 0; i--) {
            const k = key(candidates[i]);
            if (seen.has(k)) continue;
            seen.add(k);
            dedupedReversed.push(candidates[i]);
        }
        const docs = dedupedReversed.reverse();

        // UX Fase 3.2: preserva também o send_audio adiado mais recente (se ainda não entregue
        // e se o plano novo não trouxe um novo send_audio).
        const audioJaNoPlano = newPlan.some(s => s.toolName === 'send_audio');
        const audioJaEntregue = sentArtifacts.includes('__send_audio_delivered__');
        if (!audioJaNoPlano && !audioJaEntregue) {
            const pendingAudios = previousPlan.filter(s => s.toolName === 'send_audio' && s.status === 'pending' && !!s.originStepId);
            if (pendingAudios.length > 0) {
                return [...docs, pendingAudios[pendingAudios.length - 1]];
            }
        }
        return docs;
    }

    /**
     * Remove steps `send_audio` ainda `pending` (independentemente de `originStepId`),
     * preservando steps `completed`, para que um replan ou nova chamada substitua o áudio
     * pendente anterior pela versão mais recente.
     */
    static reconcileDeferredAudio(plan: PlanStep[], _newAudioStep?: PlanStep): { remaining: PlanStep[]; supersededCount: number } {
        let supersededCount = 0;
        const remaining = plan.filter(s => {
            if (s.status === 'pending' && s.toolName === 'send_audio') {
                supersededCount++;
                return false;
            }
            return true;
        });
        return { remaining, supersededCount };
    }

    static producedArtifactPaths(attempts: GoalAttempt[], opcoes: { incluirParciais?: boolean } = {}): string[] {
        const paths: string[] = [];
        for (const a of attempts) {
            if (a.result === 'failure' || (a.result === 'partial' && !opcoes.incluirParciais)) continue;
            if (['write', 'edit'].includes(a.toolName)) paths.push(String(a.args?.['path'] ?? a.args?.['file_path'] ?? ''));
            if (a.toolName === 'agentloop') paths.push(...(a.subToolWrites ?? []));
        }
        return [...new Set(paths.filter(Boolean))];
    }

    /**
     * Issue 065e — evidência com o conteúdo ATUAL de cada arquivo em disco (o fato, não a alegação). Binário (contém
     * byte 0 — checagem de formato, não de conteúdo) entra como fato de existência e tamanho; ilegível ou ausente fica de
     * fora (nunca inventar conteúdo). Nunca lança.
     */
    static artifactContentEvidence(rawPaths: string[]): EvidenceItem[] {
        const out: EvidenceItem[] = [];
        for (const rawPath of rawPaths) {
            try {
                const { resolved } = resolvePath(rawPath);
                const buf = fs.readFileSync(resolved);
                const output = buf.includes(0)
                    ? `[arquivo binário, ${buf.length} bytes — conteúdo não textual]`
                    : buf.toString('utf-8');
                out.push({ id: '', tool: 'arquivo_gerado', input: JSON.stringify({ path: rawPath }), output });
            } catch { /* ausente ou ilegível: sem evidência, nunca conteúdo inventado */ }
        }
        return out;
    }

    /**
     * `[PLAN-TRACE]` (S-E, issue 048) — só fatos: o que o plano contém e de onde veio cada critério.
     * Existe para responder "por que este passo/critério existe se o usuário não o pediu?": o plano
     * não carrega origem por passo (`PlanStep` não tem esse campo), mas a origem de cada CRITÉRIO é
     * observável sem heurística — ele estava na lista devolvida pelo Planner (`planner`) ou foi
     * acrescentado por uma função determinística (`auto`, ids reservados `auto_*`). Nunca lança.
     */
    private tracePlan(
        goal: Goal,
        phase: 'initial' | 'replan',
        steps: PlanStep[],
        criteria: SuccessCriterion[],
        plannerCriteria: SuccessCriterion[],
        intentCategory: IntentCategory | undefined,
    ): void {
        try {
            const fromPlanner = new Set(plannerCriteria.map(c => c.id));
            log.info('[PLAN-TRACE] ' + JSON.stringify({
                v: 1,
                goalId: goal.id,
                phase,
                generation: goal.planGeneration ?? 0,
                intentCategory: intentCategory ?? null,
                intentChars: (goal.userIntent ?? '').length,
                steps: steps.map(s => ({ id: s.id, tool: s.toolName ?? 'agentloop', description: (s.description ?? '').slice(0, 120) })),
                criteria: criteria.map(c => ({ id: c.id, check: c.check, source: fromPlanner.has(c.id) ? 'planner' : 'auto' })),
            }));
        } catch { /* observabilidade nunca pode afetar a execução */ }
    }

    private buildResult(
        goal: Goal,
        success: boolean,
        totalCycles: number,
        totalReplans: number,
        overrideOutput?: string,
        /** A saída inteira de cada passo desta execução (`GoalExecutionState.saidasCompletas`) — a resposta canônica sai inteira. */
        saidasCompletas?: Map<string, string>,
    ): GoalResult {
        // Fallback extra: resultado armazenado no plan step (via markStepDone)
        const lastCompletedStep = goal.currentPlan.findLast(s => s.status === 'completed');
        // GENERIC_CRITERIA_SUMMARY não carrega nenhuma informação sobre o que foi entregue —
        // quando validateGoalCompletion cai nesse fallback (nenhum critério "de conteúdo" restou
        // após filtrar os de auto-delivery), prefira a saída real da última tool bem-sucedida
        // (ex: "🔊 Áudio enviado com sucesso!") em vez de repetir a frase genérica ao usuário.
        // Evidência real: 2026-07-05, goal_1783273986121_ptyfp e goal_1783274167642_xqep6.
        const hasGenericSummary = overrideOutput === GENERIC_CRITERIA_SUMMARY;

        // ── Resumo é nota de acompanhamento, nunca substituto do entregável ──────────────
        // `overrideOutput`, num goal bem-sucedido, é `validation.summary` — e o prompt do
        // validador pede literalmente "resumo do que foi feito e entregue". É uma DESCRIÇÃO do
        // entregável, não o entregável.
        //
        // Isso é correto quando existe entrega separada: o arquivo já foi enviado por
        // `send_document`/`send_audio` e o texto da mensagem é só a nota que o acompanha — aí um
        // resumo em prosa é melhor que o output cru da tool ("Documento anexado").
        //
        // É destrutivo quando NÃO existe entrega separada: sem artefato, o texto produzido É a
        // resposta, e um resumo sobre ele apaga a resposta. Evidência real (02/08/2026,
        // goal_1785694336666_u96ic): à pergunta "Explique melhor scaffolding?" o usuário recebeu
        // "A explicação sobre scaffolding foi fornecida com sucesso..." em vez da explicação —
        // com `artifact_count=0` registrado no próprio log da validação. Repetiu a pergunta duas
        // vezes em 32 minutos; só obteve a resposta quando a mensagem seguinte escapou pela rota
        // AgentLoop, fora do goal.
        //
        // Terceira ocorrência desta mesma classe: 2026-07-05 vazou "Entrega confirmada via
        // send_audio" (corrigido filtrando AUTO_DELIVERY_IDS) e GENERIC_CRITERIA_SUMMARY
        // (corrigido pelo caso especial logo acima). As duas correções trataram a STRING que
        // vazou; a regra estrutural — um resumo tem prioridade sobre o conteúdo — seguia intacta.
        // Esta condição é a regra; os casos especiais anteriores viram consequência dela.
        //
        // Também remove um vazamento de idioma: o entregável vem do AgentLoop, que recebe
        // `buildLanguageDirective(config.language)` no system prompt, enquanto o prompt do
        // validador é fixo em pt-BR e não recebe diretiva nenhuma — para um usuário en-US/es-ES,
        // preferir o resumo entregava a mensagem final no idioma errado.
        // O áudio NÃO é entrega separada do texto: o que foi falado É a resposta, e quem não pode ouvir precisa dela escrita
        // (FERRAMENTAS_DE_ENTREGA). A sentinela contava como arquivo e o parecer do avaliador virava a mensagem — "Objetivo
        // concluído: obtida a cotação… A resposta final foi entregue ao usuário" (River, VPS, 17–19/10; issue 066 D-a; S462).
        const hasSeparateDelivery = (goal.sentArtifacts ?? []).some(a => a !== '__send_audio_delivered__');
        // Numa falha, `overrideOutput` é a explicação do que deu errado (GracefulDeliveryOrchestrator,
        // blockReason, erro de envio) — continua tendo prioridade, como sempre teve.
        // S529 (17/12/2026): com áudio entregue, o texto é a resposta que ele falou — nunca o parecer, nem com um arquivo
        // junto. E2E real: um .mp3 anexado fez o parecer virar a mensagem (311 chars) e o áudio falar outra coisa (507).
        const audioEntregue = (goal.sentArtifacts ?? []).includes('__send_audio_delivered__');
        const summaryIsCoverNote = !success || (hasSeparateDelivery && !audioEntregue);

        // Usa || para tratar string vazia como ausente (exec_command com outputLen=0)
        const textoFinal = (summaryIsCoverNote && !hasGenericSummary ? overrideOutput : undefined)
            ?? this.pickBestAvailableContent(goal, overrideOutput, saidasCompletas)
            ?? lastCompletedStep?.result
            ?? (success ? overrideOutput ?? 'Tarefa concluída com sucesso.' : this.gracefulDelivery.buildFailureMessage(goal));
        // ADR-028: o que os passos mudaram (fato gravado em cada attempt), junto de qualquer mensagem final do objetivo —
        // o consolidador escreve prosa, a lista é o recibo.
        // Lidas do store: o `goal` recebido pode ser um retrato anterior aos últimos attempts gravados.
        const atual = this.goalStore?.getById?.(goal.id) ?? goal;
        // Parado à espera da pessoa (aprovação ou pergunta), o objetivo ainda não terminou.
        const finalOutput = AgentLoop.reciboDoObjetivo(textoFinal, atual.attempts, !success && !atual.pendingTxnId && !atual.perguntaPendente);

        // H1 observabilidade: resultado final estruturado para correlacionar com [USER-MESSAGE]
        log.info(
            `[GOAL-RESULT] goal=${goal.id} success=${success}` +
            ` cycles=${totalCycles} replans=${totalReplans} attempts=${goal.attempts.length}` +
            ` strategies=${goal.strategiesTried.length}` +
            ` summary="${(overrideOutput ?? '').slice(0, 100)}"`
        );

        // ── Goal Audit Summary — log estruturado único para forense ──────────
        // Uma linha que responde: "o que aconteceu neste goal?"
        const durationMs = goal.completedAt
            ? goal.completedAt - goal.createdAt
            : Date.now() - goal.createdAt;
        const toolsUsed = [...new Set(goal.attempts.map(a => a.toolName))].join(',');
        const blockerKinds = goal.blockers.map(b => b.kind).join(',');
        const lastError = goal.attempts.findLast(a => a.result === 'failure')?.error?.slice(0, 100) ?? '';
        log.info(
            `[GoalAudit] id=${goal.id} success=${success}` +
            ` cycles=${totalCycles} replans=${totalReplans} attempts=${goal.attempts.length}` +
            ` tools=[${toolsUsed || 'none'}] blockers=[${blockerKinds || 'none'}]` +
            ` durationMs=${durationMs}` +
            (goal.cycleFocus ? ` focus="${goal.cycleFocus}"` : '') +
            (lastError ? ` lastError="${lastError}"` : '') +
            ` intent="${goal.userIntent.slice(0, 80)}"`
        );

        return {
            goal,
            success,
            finalOutput,
            totalCycles,
            totalAttempts: goal.attempts.length,
            totalReplans,
        };
    }
}
